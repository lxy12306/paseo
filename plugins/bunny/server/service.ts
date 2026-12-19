import { isAbsolute } from "node:path";
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  isBunnyChild,
  type Assignment,
  type BunnyEvent,
  type CreatedWorkspace,
  type FleetView,
  type Role,
  type Space,
  type WorkspaceOptions,
} from "../shared/contracts.js";
import { fleet, watchFleet, withWorkspaceFolder } from "./workspaces.js";
import { Ledger } from "./ledger.js";
import { assignmentPrompt } from "./prompts.js";
import { listModels, workerConfig } from "./worker.js";

const segmentNote = "新的规划片段";
const startTimeout = 120_000;

function stillWorking(agent: PaseoAgent) {
  return (
    agent.status === "initializing" ||
    agent.status === "running" ||
    agent.activeTurn ||
    agent.nextTurnPending ||
    agent.pendingPermissions.length > 0 ||
    (agent.waitingOn ?? 0) > 0 ||
    (agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0) > 0
  );
}

// Keep writes for one conversation or one result in order, without blocking other agents.
class OrderedWrites {
  private readonly pending = new Map<string, Promise<unknown>>();

  async run<T>(id: string, write: () => Promise<T>) {
    const prior = this.pending.get(id) ?? Promise.resolve();
    const next = prior.then(write, write);
    this.pending.set(id, next);
    try {
      return await next;
    } finally {
      if (this.pending.get(id) === next) this.pending.delete(id);
    }
  }
}

async function appendResult(paseo: PaseoApi, task: Assignment) {
  try {
    await paseo.agents.ref(task.coordinatorAgentId).timeline.append({
      type: "plugin",
      id: task.id,
      kind: "bunny-result",
      version: 1,
      data: {
        title: task.title,
        status: task.status,
        summary: task.summary,
        error: task.error?.slice(0, 4000) ?? null,
      },
    });
  } catch (error) {
    // A failed display update must never undo a committed report.
    console.error("Could not display Bunny result", task.id, error);
  }
}

export class BunnyService {
  private readonly resultWrites = new OrderedWrites();
  private readonly chiefChanges = new OrderedWrites();
  private readonly workspaceCreates = new OrderedWrites();
  private readonly needsReopen = new Set<string>();
  private readonly recovering = new Set<string>();
  private readonly launching = new Set<string>();
  private readonly pendingChanges = new Map<string, ReturnType<typeof setTimeout>>();
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private recoveryDue = Infinity;
  private disposed = false;
  constructor(private readonly ledger: Ledger) {}

  dispose() {
    this.disposed = true;
    for (const timer of this.pendingChanges.values()) clearTimeout(timer);
    this.pendingChanges.clear();
    this.needsReopen.clear();
    clearTimeout(this.recoveryTimer);
  }

  private publishResult(paseo: PaseoApi, task: Assignment | undefined) {
    if (!task) return;
    return this.resultWrites.run(task.id, () => appendResult(paseo, task));
  }

  enable(paseo: PaseoApi, agentId: string, enabled: boolean) {
    return this.chiefChanges.run(agentId, () => this.setEnabled(paseo, agentId, enabled));
  }

  private async setEnabled(paseo: PaseoApi, agentId: string, enabled: boolean) {
    const handle = paseo.agents.ref(agentId);
    const agent = (await handle.refresh())?.agent;
    if (!agent || agent.archivedAt) throw new Error("此会话不可用。");
    if (enabled && isBunnyChild(agent)) {
      throw new Error("子代理不能设为主管，请在原会话中启用 Bunny。");
    }
    if ((agent.metadata?.["bunny.enabled"] === true) === enabled) {
      return { enabled, reloaded: false, needsReopen: this.needsReopen.has(agentId) };
    }
    if (enabled && agent.workspaceId) await this.ensureSegment(agent.workspaceId);
    await handle.setMetadata({ "bunny.enabled": enabled || null });
    // Some desktop releases only have reload(), which interrupts active turns.
    // Their next natural session open will pick up the metadata instead.
    this.sessionOpened(agentId);
    if (typeof handle.closeSession !== "function") {
      if (agent.status !== "closed") this.needsReopen.add(agentId);
    } else {
      await this.tryApply(handle);
    }
    return { enabled, reloaded: false, needsReopen: this.needsReopen.has(agentId) };
  }

  sessionOpened(agentId: string) {
    this.needsReopen.delete(agentId);
    clearTimeout(this.pendingChanges.get(agentId));
    this.pendingChanges.delete(agentId);
  }

  private async tryApply(handle: PaseoAgentHandle) {
    try {
      await this.applyWhenIdle(handle);
    } catch {
      // Metadata has already been saved. Ask for a natural reopen instead of
      // rejecting activation after it committed or interrupting a newer turn.
      if (!this.disposed) this.needsReopen.add(handle.id);
    }
  }

  private async applyWhenIdle(handle: PaseoAgentHandle) {
    this.sessionOpened(handle.id);
    const agent = (await handle.refresh())?.agent;
    if (this.disposed || !agent || agent.archivedAt || agent.status === "closed") return;
    // Passive daemon heartbeats survive a provider session close.
    if (!stillWorking(agent)) {
      try {
        // Atomically require an idle turn. The next prompt reopens with the new tools.
        await handle.closeSession(null);
        return;
      } catch (error) {
        const latest = (await handle.refresh())?.agent;
        if (!latest || latest.status === "closed") return;
        if (!stillWorking(latest)) throw error;
      }
    }
    if (this.disposed) return;
    const timer = setTimeout(() => {
      void this.chiefChanges.run(handle.id, async () => {
        if (this.pendingChanges.get(handle.id) === timer) await this.tryApply(handle);
      });
    }, 2000);
    timer.unref();
    this.pendingChanges.set(handle.id, timer);
  }

  private checkAt(paseo: PaseoApi, deadline: number) {
    if (this.disposed || deadline >= this.recoveryDue) return;
    clearTimeout(this.recoveryTimer);
    this.recoveryDue = deadline;
    this.recoveryTimer = setTimeout(
      () => {
        this.recoveryDue = Infinity;
        void this.settle(paseo).catch((error) => console.error("Bunny recovery failed", error));
      },
      Math.max(1, deadline - Date.now()),
    );
    this.recoveryTimer.unref();
  }

  async watch(paseo: PaseoApi, push: (event: BunnyEvent) => Promise<void>, signal: AbortSignal) {
    if (signal.aborted) return;
    // Recovery may wait on another agent. Stream the saved view immediately,
    // then let ledger change events update any recovered tasks.
    void this.settle(paseo).catch((error) => console.error("Bunny recovery failed", error));
    await watchFleet(paseo, this.ledger, push, signal);
  }

  async locate(spaceId: string) {
    const found = await this.ledger.locateSpace(spaceId);
    if (!found) throw new Error("Unknown space.");
    return found;
  }

  async fleet(paseo: PaseoApi): Promise<FleetView> {
    return fleet(paseo, this.ledger);
  }

  async createWorkspace(
    paseo: PaseoApi,
    agentId: string,
    { title, directory, worktree }: WorkspaceOptions,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<CreatedWorkspace> {
    signal?.throwIfAborted();
    await this.parent(paseo, agentId);
    signal?.throwIfAborted();
    if (directory && worktree) throw new Error("请选择目录或 worktree 中的一种。");
    if (directory && !isAbsolute(directory) && !directory.startsWith("~/"))
      throw new Error("请填写主机上已有目录的绝对路径，或留空创建独立工作区。");
    const idempotencyKey = `bunny:workspace:${agentId}:${requestId}`;
    const workspace = worktree
      ? await this.createWorktreeWorkspace(paseo, title, worktree, idempotencyKey, signal)
      : await this.createDirectoryWorkspace(paseo, title, directory, idempotencyKey, signal);
    return {
      workspaceId: workspace.id,
      name: workspace.current()?.title || workspace.name || title,
      directory: workspace.directory,
    };
  }

  private async createWorktreeWorkspace(
    paseo: PaseoApi,
    title: string,
    worktree: NonNullable<WorkspaceOptions["worktree"]>,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    const source = await paseo.workspaces.ref(worktree.workspaceId).refresh();
    signal?.throwIfAborted();
    const cwd = source?.workspaceDirectory;
    if (!source || source.archivingAt || !cwd)
      throw new Error("来源工作区不可用或已归档，请选择其他来源工作区。");
    return paseo.workspaces.create({
      title,
      source: {
        kind: "worktree",
        cwd,
        ...(worktree.action ? { action: worktree.action } : {}),
        ...(worktree.refName ? { refName: worktree.refName } : {}),
        ...(worktree.branchName ? { branchName: worktree.branchName } : {}),
        ...(worktree.worktreeSlug ? { worktreeSlug: worktree.worktreeSlug } : {}),
      },
      idempotencyKey,
    });
  }

  private async createDirectoryWorkspace(
    paseo: PaseoApi,
    title: string,
    directory: string | undefined,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) {
    const submit = (folder: string) =>
      paseo.workspaces.create({
        title,
        source: { kind: "directory", path: folder },
        idempotencyKey,
      });
    signal?.throwIfAborted();
    // A cancelled allocation must finish cleanup before a retry can reuse it.
    return directory
      ? submit(directory)
      : this.workspaceCreates.run(idempotencyKey, () =>
          withWorkspaceFolder(idempotencyKey, signal, submit),
        );
  }

  async workspaceDirectory(paseo: PaseoApi, workspaceId: string) {
    const workspace = await paseo.workspaces.ref(workspaceId).refresh();
    if (!workspace?.workspaceDirectory || workspace.archivingAt)
      throw new Error("工作区不可用或已归档，历史记录仅供查看。");
    return workspace.workspaceDirectory;
  }

  view(workspaceId: string) {
    return this.ledger.view(workspaceId);
  }

  async createSpace(
    paseo: PaseoApi,
    workspaceId: string,
    input: { name: string; goal: string; projects?: string[]; requestId?: string },
  ) {
    await this.workspaceDirectory(paseo, workspaceId);
    return this.ledger.createSpace(workspaceId, input);
  }

  updateSpace(
    workspaceId: string,
    spaceId: string,
    patch: { name?: string; goal?: string; projects?: string[]; status?: "active" | "done" },
  ) {
    if (
      patch.name === undefined &&
      patch.goal === undefined &&
      patch.projects === undefined &&
      patch.status === undefined
    ) {
      throw new Error("Name, goal, projects, or status is required.");
    }
    return this.ledger.updateSpace(workspaceId, spaceId, patch);
  }

  async setLongTask(
    paseo: PaseoApi,
    workspaceId: string,
    spaceId: string,
    assignmentId: string | null,
  ) {
    await this.workspaceDirectory(paseo, workspaceId);
    return this.ledger.setLongTask(workspaceId, spaceId, assignmentId);
  }

  async cleanup(
    paseo: PaseoApi,
    workspaceId: string,
    input: { spaceId?: string; agentId: string },
  ) {
    await this.parent(paseo, input.agentId);
    await this.workspaceDirectory(paseo, workspaceId);
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    return this.ledger.cleanup(workspaceId, { spaceId: input.spaceId, cutoff });
  }

  async readContext(workspaceId: string, spaceId: string) {
    const view = await this.ledger.view(workspaceId);
    const found = view.spaces.find((item) => item.id === spaceId);
    if (!found) throw new Error("Unknown space.");
    return { revision: found.revision, context: found.context };
  }

  writeContext(workspaceId: string, spaceId: string, revision: number, context: string) {
    return this.ledger.writeContext(workspaceId, spaceId, revision, context);
  }

  async setWorkerModel(
    workspaceId: string,
    spaceId: string,
    input: { provider?: string; model: string },
    cwd: string,
    fallbackProvider: string,
    paseo: PaseoApi,
  ) {
    if (input.model === "inherit") {
      return this.ledger.setWorkerModel(workspaceId, spaceId, { provider: null, model: null });
    }
    const view = await this.ledger.view(workspaceId);
    const found = view.spaces.find((item) => item.id === spaceId);
    if (!found) throw new Error("Unknown space.");
    const provider = input.provider ?? found.workerProvider ?? fallbackProvider;
    const models = await listModels(paseo, provider, cwd);
    if (!models.some((item) => item.id === input.model)) {
      throw new Error(`Provider "${provider}" does not offer model "${input.model}".`);
    }
    return this.ledger.setWorkerModel(workspaceId, spaceId, { provider, model: input.model });
  }

  async models(paseo: PaseoApi, provider: string, cwd: string) {
    return listModels(paseo, provider, cwd);
  }

  async createAssignment(
    paseo: PaseoApi,
    input: {
      workspaceId?: string;
      coordinatorAgentId: string;
      spaceId: string;
      title: string;
      brief: string;
      role?: Role;
      provider?: string;
      model?: string;
      profile?: string;
    },
  ) {
    const parent = await this.parent(paseo, input.coordinatorAgentId);
    const located = await this.locate(input.spaceId);
    const workspaceId = located.workspaceId;
    if (input.workspaceId !== undefined && input.workspaceId !== workspaceId)
      throw new Error("事项与目标工作区不一致，请重新选择。");
    const found = located.space;
    const cwd = await this.workspaceDirectory(paseo, workspaceId);
    const role = input.role ?? "worker";
    const task = await this.ledger.createAssignment(workspaceId, {
      spaceId: found.id,
      title: input.title,
      brief: input.brief,
      role,
      coordinatorAgentId: input.coordinatorAgentId,
    });
    return this.launchAssignment(paseo, {
      coordinatorAgentId: input.coordinatorAgentId,
      parent,
      space: found,
      workspaceId,
      task,
      cwd,
      provider: input.provider,
      model: input.model,
      profile: input.profile,
    });
  }

  async retry(
    paseo: PaseoApi,
    input: { workspaceId: string; agentId: string; assignmentId: string },
  ) {
    const parent = await this.parent(paseo, input.agentId);
    const view = await this.ledger.view(input.workspaceId);
    const existing = view.assignments.find((item) => item.id === input.assignmentId);
    if (!existing) throw new Error("Unknown assignment.");
    const space = view.spaces.find((item) => item.id === existing.spaceId);
    if (!space) throw new Error("Unknown space.");
    const cwd = await this.workspaceDirectory(paseo, input.workspaceId);
    const task = await this.ledger.prepareRetry(input.workspaceId, input.assignmentId);
    return this.launchAssignment(paseo, {
      coordinatorAgentId: input.agentId,
      parent,
      space,
      workspaceId: input.workspaceId,
      task,
      cwd,
    });
  }

  private async launchAssignment(
    paseo: PaseoApi,
    input: {
      coordinatorAgentId: string;
      parent: PaseoAgent;
      space: Space;
      workspaceId: string;
      task: Assignment;
      cwd: string;
      provider?: string;
      model?: string;
      profile?: string;
    },
  ) {
    const { task, space, workspaceId, cwd } = input;
    this.launching.add(task.id);
    try {
      const worker = await workerConfig(paseo, input.parent, {
        role: task.role,
        provider: input.provider,
        model: input.model,
        profile: input.profile,
        spaceProvider: space.workerProvider,
        spaceModel: space.workerModel,
        cwd,
      });
      const spaceHandle = paseo.workspaces.ref(workspaceId);
      const child = await spaceHandle.agents.create({
        parent: input.coordinatorAgentId,
        title: `Bunny · ${space.name} · ${task.title}`,
        idempotencyKey: `bunny:${task.id}:${task.attempt ?? 0}`,
        config: worker.config,
        labels: {
          "bunny/role": task.role,
          "bunny/space": space.id,
          "bunny/assignment": task.id,
        },
        metadata: {
          "bunny.role": task.role,
          "bunny.space": space.id,
          "bunny.assignment": task.id,
          "bunny.attempt": task.attempt ?? 0,
        },
      });
      const running = await this.ledger.attachAgent(task.id, {
        id: child.id,
        provider: worker.provider,
        model: worker.model,
      });
      await child.send(assignmentPrompt(space, task));
      return running;
    } catch (error) {
      await this.finish(
        paseo,
        task.id,
        "failed",
        error instanceof Error ? error.message : "The assignment could not start.",
      );
      throw error;
    } finally {
      this.launching.delete(task.id);
    }
  }

  async summarize(
    paseo: PaseoApi,
    callerId: string,
    input: { assignmentId: string; summary: string; paths?: string[]; success?: boolean },
  ) {
    const task = await this.ledger.summarize(input.assignmentId, {
      callerId,
      summary: input.summary,
      success: input.success,
      paths: input.paths ?? [],
    });
    await this.publishResult(paseo, task);
    return task;
  }

  async newSegment(paseo: PaseoApi, workspaceId: string, agentId: string, note?: string) {
    await this.parent(paseo, agentId);
    await this.workspaceDirectory(paseo, workspaceId);
    return this.ledger.newSegment(workspaceId, note?.trim() || segmentNote);
  }

  ensureSegment(workspaceId: string) {
    return this.ledger.ensureSegment(workspaceId, segmentNote);
  }

  async resume(
    paseo: PaseoApi,
    assignmentId: string,
    turnId?: string | null,
    source?: { agentId?: string; attempt?: number },
  ) {
    await this.publishResult(
      paseo,
      await this.ledger.resume(assignmentId, turnId, undefined, source),
    );
  }

  async turnEnded(
    paseo: PaseoApi,
    assignmentId: string,
    outcome: PluginTurnOutcome,
    turnId?: string | null,
    agentId?: string,
    attempt?: number,
  ) {
    if (outcome.kind === "canceled" && agentId) {
      // Interrupt-and-send cancels the previous turn while the next one is reserved.
      const snapshot = await paseo.agents
        .ref(agentId)
        .refresh()
        .catch(() => null);
      const agent = snapshot?.agent;
      if (
        !agent ||
        agent.nextTurnPending ||
        (agent.activeTurn && agent.activeTurn.turnId !== turnId)
      ) {
        this.checkAt(paseo, Date.now() + 2000);
        return;
      }
    }
    const status = outcome.kind === "completed" ? "needs_summary" : outcome.kind;
    let error: string | null = null;
    if (outcome.kind === "failed") error = outcome.error.message;
    if (outcome.kind === "canceled") error = outcome.reason;
    await this.finish(
      paseo,
      assignmentId,
      status,
      error,
      undefined,
      turnId,
      agentId || attempt !== undefined ? { agentId, attempt } : undefined,
    );
  }

  async settle(paseo: PaseoApi) {
    for (const task of await this.ledger.openAssignments()) {
      if (this.disposed) return;
      if (this.launching.has(task.id) || this.recovering.has(task.id)) continue;
      const deadline = Date.parse(task.updatedAt) + startTimeout;
      if (!task.agentId) {
        if (Date.now() < deadline) this.checkAt(paseo, deadline);
        else await this.finish(paseo, task.id, "failed", "The assignment never started.", task);
        continue;
      }
      this.recovering.add(task.id);
      try {
        const child = paseo.agents.ref(task.agentId);
        const agent = (await child.refresh())?.agent;
        if (!agent || agent.archivedAt) {
          await this.finish(paseo, task.id, "canceled", "The agent is no longer available.", task);
        } else if (agent.status === "error") {
          await this.finish(paseo, task.id, "failed", agent.lastError ?? "The agent failed.", task);
        } else if (stillWorking(agent)) {
          if (agent.activeTurn && agent.activeTurn.turnId !== task.turnId)
            await this.publishResult(
              paseo,
              await this.ledger.resume(task.id, agent.activeTurn.turnId, task),
            );
        } else if (agent.lastUserMessageAt) {
          await this.recoverTurn(paseo, task, child);
        } else if (Date.now() < deadline) {
          this.checkAt(paseo, deadline);
        } else {
          await this.finish(
            paseo,
            task.id,
            "failed",
            "The agent never received its assignment.",
            task,
          );
        }
      } catch (error) {
        console.error("Could not check Bunny assignment", task.id, error);
        this.checkAt(paseo, Date.now() + 30_000);
      } finally {
        this.recovering.delete(task.id);
      }
    }
  }

  private async recoverTurn(paseo: PaseoApi, task: Assignment, child: PaseoAgentHandle) {
    // There may have been another prompt while the plugin was offline.
    const tail = await child.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const turnId = tail.entries.findLast((entry) => entry.turnId)?.turnId ?? task.turnId;
    if (turnId && (task.status !== "needs_summary" || turnId !== task.turnId)) {
      const result = await child.waitForFinish(1000, turnId);
      if (
        result.status === "timeout" ||
        result.status === "permission" ||
        (result.final && stillWorking(result.final))
      ) {
        this.checkAt(paseo, Date.now() + 30_000);
        return;
      }
      if (result.status === "error" && !result.turnUnavailable) {
        // The SDK represents a canceled turn as an error with this specific message.
        const canceled = result.error === "The requested Agent turn was canceled.";
        await this.finish(
          paseo,
          task.id,
          canceled ? "canceled" : "failed",
          result.error,
          task,
          turnId,
        );
        return;
      }
    }
    await this.finish(paseo, task.id, "needs_summary", null, task, turnId);
  }

  async finish(
    paseo: PaseoApi,
    assignmentId: string,
    status: "failed" | "canceled" | "needs_summary",
    error: string | null,
    expected?: Assignment,
    turnId?: string | null,
    source?: { agentId?: string; attempt?: number },
  ) {
    await this.publishResult(
      paseo,
      await this.ledger.finish(assignmentId, status, error, expected, turnId, source),
    );
  }

  private async parent(paseo: PaseoApi, agentId: string) {
    const snap = await paseo.agents.ref(agentId).refresh();
    if (!snap?.agent || snap.agent.archivedAt) throw new Error("主管会话不可用。");
    if (isBunnyChild(snap.agent)) throw new Error("子代理不能代替主管，请回到原会话操作。");
    return snap.agent;
  }
}
