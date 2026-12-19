import { isAbsolute } from "node:path";
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  isBunnyChild,
  type Assignment,
  type AttentionItem,
  type AttentionState,
  type BunnyEvent,
  type CreatedWorkspace,
  type Decision,
  type DecisionKind,
  type DecisionOption,
  type DecisionParseStatus,
  type DecisionRisk,
  type DecisionStatus,
  type FleetView,
  type Role,
  type Space,
  type WorkspaceOptions,
} from "../shared/contracts.js";
import { fleet, watchFleet, withWorkspaceFolder } from "./workspaces.js";
import { Ledger } from "./ledger.js";
import { assignmentPrompt } from "./prompts.js";
import { codexDecisionAdapter, type ProviderDecisionEvent } from "./decision-adapter.js";
import { listModels, workerConfig } from "./worker.js";

const segmentNote = "新的规划片段";
const startTimeout = 120_000;
const decisionPublishRetryBase = 1_000;
const decisionPublishRetryMax = 30_000;
const decisionPublishRetryAttempts = 5;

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

interface DecisionServiceInput {
  workspaceId?: string;
  spaceId?: string;
  assignmentId?: string;
  agentId?: string;
  provider?: string;
  providerRequestId?: string;
  kind: DecisionKind;
  title: string;
  summary?: string;
  subject: string;
  args?: Record<string, unknown>;
  risk?: { level?: DecisionRisk["level"]; reasons?: string[]; source?: string };
  options?: DecisionOption[];
  parseStatus?: DecisionParseStatus;
  expiresAt?: string;
  idempotencyKey?: string;
}

interface DecisionBinding {
  child: boolean;
  workspaceId: string;
  spaceId: string;
  assignmentId?: string;
  agentId?: string;
  coordinatorAgentId: string;
}

const TIMELINE_DATA_BUDGET = 60 * 1024;

function timelineDecisionData(item: Decision) {
  const decision = item.decision
    ? {
        optionId: item.decision.optionId,
        note: item.decision.note.slice(0, 2000),
        decidedBy: item.decision.decidedBy,
        decidedAt: item.decision.decidedAt,
        source: item.decision.source,
        idempotencyKey: item.decision.idempotencyKey,
      }
    : null;
  let data = {
    title: item.title.slice(0, 500),
    summary: item.summary.slice(0, 4000),
    kind: item.kind,
    status: item.status,
    risk: {
      level: item.risk.level,
      reasons: item.risk.reasons.slice(0, 10).map((reason) => reason.slice(0, 300)),
      source: item.risk.source.slice(0, 200),
    },
    options: item.options.slice(0, 20).map((option) => ({
      id: option.id.slice(0, 120),
      kind: option.kind.slice(0, 40),
      label: option.label.slice(0, 200),
      scopePreview: option.scopePreview.slice(0, 500),
    })),
    parseStatus: item.parseStatus,
    decision,
  };
  if (Buffer.byteLength(JSON.stringify(data), "utf8") > TIMELINE_DATA_BUDGET) {
    data = {
      ...data,
      summary: data.summary.slice(0, 1000),
      risk: { ...data.risk, reasons: data.risk.reasons.slice(0, 5) },
      options: data.options.map((option) => ({
        id: option.id.slice(0, 80),
        kind: option.kind.slice(0, 30),
        label: option.label.slice(0, 80),
        scopePreview: option.scopePreview.slice(0, 120),
      })),
    };
  }
  if (Buffer.byteLength(JSON.stringify(data), "utf8") > TIMELINE_DATA_BUDGET) {
    data = { ...data, summary: data.summary.slice(0, 500), options: data.options.slice(0, 5) };
  }
  return data;
}

export class BunnyService {
  private readonly resultWrites = new OrderedWrites();
  private readonly decisionNotifications = new OrderedWrites();
  private readonly chiefChanges = new OrderedWrites();
  private readonly workspaceCreates = new OrderedWrites();
  private readonly needsReopen = new Set<string>();
  private readonly recovering = new Set<string>();
  private readonly launching = new Set<string>();
  private readonly pendingChanges = new Map<string, ReturnType<typeof setTimeout>>();
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private recoveryDue = Infinity;
  private decisionExpiryTimer?: ReturnType<typeof setTimeout>;
  private readonly decisionPublishTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly decisionPublishAttempts = new Map<string, number>();
  private paseo?: PaseoApi;
  private disposed = false;
  constructor(private readonly ledger: Ledger) {}

  dispose() {
    this.disposed = true;
    for (const timer of this.pendingChanges.values()) clearTimeout(timer);
    this.pendingChanges.clear();
    this.needsReopen.clear();
    clearTimeout(this.recoveryTimer);
    clearTimeout(this.decisionExpiryTimer);
    for (const timer of this.decisionPublishTimers.values()) clearTimeout(timer);
    this.decisionPublishTimers.clear();
    this.decisionPublishAttempts.clear();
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
    this.paseo = paseo;
    // Recovery may wait on another agent. Stream the saved view immediately,
    // then let ledger change events update any recovered tasks.
    void this.settle(paseo).catch((error) => console.error("Bunny recovery failed", error));
    await watchFleet(
      paseo,
      this.ledger,
      push,
      signal,
      (id) => this.expireDecisions(paseo, id),
      async (_id, expired) => this.publishExpiredDecisions(paseo, expired),
    );
  }

  async locate(spaceId: string) {
    const found = await this.ledger.locateSpace(spaceId);
    if (!found) throw new Error("Unknown space.");
    return found;
  }

  async fleet(paseo: PaseoApi): Promise<FleetView> {
    this.paseo = paseo;
    return fleet(
      paseo,
      this.ledger,
      undefined,
      (id) => this.expireDecisions(paseo, id),
      async (_id, expired) => this.publishExpiredDecisions(paseo, expired),
    );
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
    this.paseo = paseo;
    const workspace = await paseo.workspaces.ref(workspaceId).refresh();
    if (!workspace?.workspaceDirectory || workspace.archivingAt)
      throw new Error("工作区不可用或已归档，历史记录仅供查看。");
    return workspace.workspaceDirectory;
  }

  private async freshView(paseo: PaseoApi, workspaceId: string) {
    await this.retryPendingPublications(paseo, workspaceId);
    const publish = async (expired: Decision[]) => {
      await this.publishExpiredDecisions(paseo, expired);
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      const view = await this.ledger.view(workspaceId, publish);
      const due = view.decisions.some(
        (item) =>
          item.status === "pending" &&
          item.expiresAt !== null &&
          Date.parse(item.expiresAt) <= Date.now(),
      );
      if (!due) return view;
      await this.expireDecisions(paseo, workspaceId);
    }
    return this.ledger.readView(workspaceId);
  }

  async view(workspaceId: string) {
    if (this.paseo) return this.freshView(this.paseo, workspaceId);
    return this.ledger.view(workspaceId);
  }

  async createDecision(paseo: PaseoApi, actorId: string, input: DecisionServiceInput) {
    const snapshot = await paseo.agents.ref(actorId).refresh();
    const agent = snapshot?.agent;
    if (!agent || agent.archivedAt) throw new Error("主管会话不可用。");
    const binding = isBunnyChild(agent)
      ? await this.childDecisionBinding(agent, input)
      : await this.chiefDecisionBinding(paseo, agent, input);
    await this.workspaceDirectory(paseo, binding.workspaceId);
    const created = await this.ledger.createDecision(binding.workspaceId, {
      spaceId: binding.spaceId,
      assignmentId: binding.assignmentId,
      agentId: binding.agentId ?? null,
      provider: input.provider ?? agent.provider ?? "bunny",
      providerRequestId: input.providerRequestId,
      kind: input.kind,
      title: input.title,
      summary: input.summary,
      subject: input.subject,
      args: input.args,
      risk: input.risk,
      options: input.options,
      parseStatus: input.parseStatus,
      expiresAt: input.expiresAt,
      idempotencyKey: input.idempotencyKey,
      createdBy: actorId,
      source: binding.child ? "child" : "chief",
    });
    await this.notifyDecision(paseo, binding.coordinatorAgentId, created);
    const view = await this.freshView(paseo, binding.workspaceId);
    await this.scheduleDecisionExpiry(paseo);
    return view.decisions.find((item) => item.id === created.id) ?? created;
  }

  async createDecisionFromProvider(paseo: PaseoApi, actorId: string, event: ProviderDecisionEvent) {
    return this.createDecision(paseo, actorId, codexDecisionAdapter.toDecisionInput(event));
  }

  private async childDecisionBinding(
    agent: PaseoAgent,
    input: DecisionServiceInput,
  ): Promise<DecisionBinding> {
    const bound = agent.metadata?.["bunny.assignment"];
    if (typeof bound !== "string") throw new Error("Missing assignment id.");
    if (input.assignmentId && input.assignmentId !== bound)
      throw new Error("子代理只能为自身绑定的任务请求确认。");
    const located = await this.ledger.locateAssignment(bound);
    if (!located) throw new Error("Unknown assignment.");
    if (input.workspaceId && input.workspaceId !== located.workspaceId)
      throw new Error("事项与目标工作区不一致，请重新选择。");
    if (input.spaceId && input.spaceId !== located.spaceId)
      throw new Error("事项与目标工作区不一致，请重新选择。");
    return {
      child: true,
      workspaceId: located.workspaceId,
      spaceId: located.spaceId,
      assignmentId: bound,
      agentId: agent.id,
      coordinatorAgentId: located.assignment.coordinatorAgentId,
    };
  }

  private async chiefDecisionBinding(
    paseo: PaseoApi,
    agent: PaseoAgent,
    input: DecisionServiceInput,
  ): Promise<DecisionBinding> {
    if (!input.spaceId) throw new Error("Missing space id.");
    const located = await this.locate(input.spaceId);
    if (input.workspaceId && input.workspaceId !== located.workspaceId)
      throw new Error("事项与目标工作区不一致，请重新选择。");
    const binding: DecisionBinding = {
      child: false,
      workspaceId: located.workspaceId,
      spaceId: input.spaceId,
      assignmentId: input.assignmentId,
      agentId: input.agentId ?? agent.id,
      coordinatorAgentId: agent.id,
    };
    if (!input.assignmentId) return binding;
    const view = await this.freshView(paseo, located.workspaceId);
    const task = view.assignments.find(
      (item) => item.id === input.assignmentId && item.spaceId === input.spaceId,
    );
    if (!task) throw new Error("Unknown assignment in this space.");
    binding.coordinatorAgentId = task.coordinatorAgentId;
    binding.agentId = input.agentId ?? task.agentId ?? agent.id;
    return binding;
  }

  private async decisionTargets(item: Decision) {
    const targets = new Set<string>();
    if (item.assignmentId) {
      const located = await this.ledger.locateAssignment(item.assignmentId);
      if (located) targets.add(located.assignment.coordinatorAgentId);
    }
    if (item.agentId) targets.add(item.agentId);
    return [...targets];
  }

  private async targetArchived(paseo: PaseoApi, target: string) {
    try {
      const snapshot = await paseo.agents.ref(target).refresh();
      return Boolean(snapshot?.agent?.archivedAt);
    } catch {
      return false;
    }
  }

  private async appendDecisionTimeline(paseo: PaseoApi, item: Decision, targets: string[]) {
    let ok = true;
    for (const target of targets) {
      try {
        await paseo.agents.ref(target).timeline.append({
          type: "plugin",
          id: item.id,
          kind: "bunny-decision",
          version: 1,
          data: timelineDecisionData(item),
        });
      } catch (error) {
        const archived =
          (await this.targetArchived(paseo, target)) ||
          (error instanceof Error && /archived|archiving|agent deleted/i.test(error.message));
        if (archived) continue;
        ok = false;
        console.error("Could not display Bunny decision", item.id, target, error);
      }
    }
    return ok;
  }

  private async notifyDecision(paseo: PaseoApi, coordinatorAgentId: string, item: Decision) {
    await this.freshView(paseo, item.workspaceId);
    await this.decisionNotifications.run(item.id, async () => {
      try {
        const view = await this.ledger.readView(item.workspaceId);
        const current = view.decisions.find((entry) => entry.id === item.id) ?? item;
        const pending = view.attention.filter(
          (attention) => attention.decisionId === item.id && !attention.lastNotifiedAt,
        );
        const needsPublish = current.lastPublishedStatus !== current.status;
        if (!pending.length && !needsPublish) return;
        if (needsPublish) {
          const targets = [
            ...new Set([coordinatorAgentId, ...(await this.decisionTargets(current))]),
          ];
          const ok = await this.appendDecisionTimeline(paseo, current, targets);
          if (!ok) {
            this.scheduleDecisionPublishRetry(paseo, item.workspaceId, item.id);
            return;
          }
          await this.ledger.markDecisionPublished(item.workspaceId, item.id, current.status);
          this.decisionPublishAttempts.delete(item.id);
        }
        for (const attention of pending) {
          await this.ledger.markNotified(item.workspaceId, attention.id);
        }
      } catch (error) {
        // Notification is best-effort; the committed decision remains recoverable.
        console.error("Could not display Bunny decision", item.id, error);
      }
    });
  }

  private async publishDecisionStatus(paseo: PaseoApi, item: Decision) {
    return this.decisionNotifications.run(item.id, async () => {
      const targets = await this.decisionTargets(item);
      if (!targets.length) {
        await this.ledger.markDecisionPublished(item.workspaceId, item.id, item.status);
        this.decisionPublishAttempts.delete(item.id);
        return true;
      }
      const ok = await this.appendDecisionTimeline(paseo, item, targets);
      if (!ok) {
        this.scheduleDecisionPublishRetry(paseo, item.workspaceId, item.id);
        return false;
      }
      await this.ledger.markDecisionPublished(item.workspaceId, item.id, item.status);
      this.decisionPublishAttempts.delete(item.id);
      return true;
    });
  }

  private async retryPendingPublications(
    paseo: PaseoApi,
    workspaceId?: string,
    includeInitialPending = false,
  ) {
    let failed = false;
    const ids = workspaceId ? [workspaceId] : await this.ledger.workspaceIds();
    for (const id of ids) {
      const view = await this.ledger.readView(id);
      for (const item of view.decisions) {
        const initialPending = item.status === "pending" && item.lastPublishedStatus === null;
        if (initialPending && !includeInitialPending) continue;
        if (item.lastPublishedStatus === item.status) {
          this.decisionPublishAttempts.delete(item.id);
          continue;
        }
        const attention = initialPending
          ? view.attention.filter((entry) => entry.decisionId === item.id && !entry.lastNotifiedAt)
          : [];
        const ok = await this.publishDecisionStatus(paseo, item);
        if (!ok) {
          failed = true;
          continue;
        }
        for (const entry of attention) {
          await this.ledger.markNotified(item.workspaceId, entry.id);
        }
      }
    }
    return failed;
  }

  private async retryDecisionPublication(paseo: PaseoApi, workspaceId: string, decisionId: string) {
    const view = await this.ledger.readView(workspaceId);
    const item = view.decisions.find((entry) => entry.id === decisionId);
    if (!item) {
      this.decisionPublishAttempts.delete(decisionId);
      return;
    }
    const initialPending = item.status === "pending" && item.lastPublishedStatus === null;
    if (item.lastPublishedStatus === item.status) {
      this.decisionPublishAttempts.delete(decisionId);
      return;
    }
    const attention = initialPending
      ? view.attention.filter((entry) => entry.decisionId === item.id && !entry.lastNotifiedAt)
      : [];
    const ok = await this.publishDecisionStatus(paseo, item);
    if (!ok) return;
    for (const entry of attention) {
      await this.ledger.markNotified(item.workspaceId, entry.id);
    }
  }

  private scheduleDecisionPublishRetry(paseo: PaseoApi, workspaceId: string, decisionId: string) {
    if (this.disposed || this.decisionPublishTimers.has(decisionId)) return;
    const attempt = this.decisionPublishAttempts.get(decisionId) ?? 0;
    if (attempt >= decisionPublishRetryAttempts) return;
    this.paseo = paseo;
    const delay = Math.min(decisionPublishRetryMax, decisionPublishRetryBase * 2 ** attempt);
    this.decisionPublishAttempts.set(decisionId, attempt + 1);
    const timer = setTimeout(() => {
      if (this.decisionPublishTimers.get(decisionId) === timer) {
        this.decisionPublishTimers.delete(decisionId);
      }
      void this.retryDecisionPublication(paseo, workspaceId, decisionId).catch((error) =>
        console.error("Bunny decision publish retry failed", error),
      );
    }, delay);
    timer.unref?.();
    this.decisionPublishTimers.set(decisionId, timer);
  }

  private async publishExpiredDecisions(paseo: PaseoApi, expired: Decision[]) {
    for (const item of expired) await this.publishDecisionStatus(paseo, item);
  }

  private async expireDecisions(paseo: PaseoApi, workspaceId?: string) {
    this.paseo = paseo;
    await this.retryPendingPublications(paseo, workspaceId);
    const ids = workspaceId ? [workspaceId] : await this.ledger.workspaceIds();
    for (const id of ids) {
      const expired = await this.ledger.expireDueDecisions(id);
      await this.publishExpiredDecisions(paseo, expired);
    }
  }

  private async scheduleDecisionExpiry(paseo: PaseoApi) {
    if (this.disposed) return;
    this.paseo = paseo;
    clearTimeout(this.decisionExpiryTimer);
    this.decisionExpiryTimer = undefined;
    const next = await this.ledger.nextDecisionExpiry();
    if (next === undefined) return;
    const delay = Math.min(2_147_483_647, Math.max(1, next - Date.now()));
    const timer = setTimeout(() => {
      if (this.decisionExpiryTimer === timer) this.decisionExpiryTimer = undefined;
      void this.expireDecisions(paseo)
        .then(() => this.scheduleDecisionExpiry(paseo))
        .catch((error) => console.error("Bunny decision expiry failed", error));
    }, delay);
    timer.unref?.();
    this.decisionExpiryTimer = timer;
  }

  async listDecisions(
    paseo: PaseoApi,
    filter: {
      workspaceId?: string;
      spaceId?: string;
      assignmentId?: string;
      agentId?: string;
      status?: DecisionStatus;
    } = {},
  ) {
    await this.expireDecisions(paseo, filter.workspaceId);
    const decisions = filter.workspaceId
      ? (await this.freshView(paseo, filter.workspaceId)).decisions
      : (await this.fleet(paseo)).workspaces.flatMap((workspace) => workspace.decisions);
    return decisions.filter(
      (item) =>
        (!filter.spaceId || item.spaceId === filter.spaceId) &&
        (!filter.assignmentId || item.assignmentId === filter.assignmentId) &&
        (!filter.agentId || item.agentId === filter.agentId) &&
        (!filter.status || item.status === filter.status),
    );
  }

  async respondDecision(
    paseo: PaseoApi,
    input: {
      workspaceId: string;
      decisionId: string;
      optionId: string;
      note?: string;
      decidedBy?: string;
      source?: string;
      idempotencyKey?: string;
    },
  ) {
    const result = await this.ledger.respondDecision(input.workspaceId, input.decisionId, {
      optionId: input.optionId,
      note: input.note,
      decidedBy: input.decidedBy ?? "user",
      source: input.source ?? "panel",
      idempotencyKey: input.idempotencyKey,
    });
    await this.publishDecisionStatus(paseo, result.decision);
    await this.scheduleDecisionExpiry(paseo);
    return result;
  }

  async cancelDecision(
    paseo: PaseoApi,
    input: {
      workspaceId: string;
      decisionId: string;
      actor?: string;
      source?: string;
      reason?: string;
      idempotencyKey?: string;
    },
  ) {
    const result = await this.ledger.cancelDecision(input.workspaceId, input.decisionId, {
      actor: input.actor ?? "user",
      source: input.source ?? "panel",
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
    });
    await this.publishDecisionStatus(paseo, result.decision);
    await this.scheduleDecisionExpiry(paseo);
    return result;
  }

  async expireDecision(
    paseo: PaseoApi,
    input: {
      workspaceId: string;
      decisionId: string;
      actor?: string;
      source?: string;
      reason?: string;
      idempotencyKey?: string;
    },
  ) {
    const result = await this.ledger.expireDecision(input.workspaceId, input.decisionId, {
      actor: input.actor ?? "system",
      source: input.source ?? "expiry",
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
    });
    await this.publishDecisionStatus(paseo, result.decision);
    await this.scheduleDecisionExpiry(paseo);
    return result;
  }

  async listAttention(
    paseo: PaseoApi,
    filter: {
      workspaceId?: string;
      spaceId?: string;
      decisionId?: string;
      state?: AttentionState;
      unackedOnly?: boolean;
    } = {},
  ) {
    await this.expireDecisions(paseo, filter.workspaceId);
    const attention: AttentionItem[] = filter.workspaceId
      ? (await this.freshView(paseo, filter.workspaceId)).attention
      : (await this.fleet(paseo)).workspaces.flatMap((workspace) => workspace.attention);
    return attention.filter(
      (item) =>
        (!filter.spaceId || item.spaceId === filter.spaceId) &&
        (!filter.decisionId || item.decisionId === filter.decisionId) &&
        (!filter.state || item.state === filter.state) &&
        (!filter.unackedOnly || !item.ackedAt),
    );
  }

  async ackAttention(
    paseo: PaseoApi,
    input: {
      workspaceId: string;
      attentionId: string;
      ackedBy?: string;
      source?: string;
    },
  ) {
    void paseo;
    return this.ledger.ackAttention(input.workspaceId, input.attentionId, {
      ackedBy: input.ackedBy ?? "user",
      source: input.source ?? "panel",
    });
  }

  async reviewBatch(
    paseo: PaseoApi,
    input: {
      workspaceId: string;
      decisionIds: string[];
      action: "approve" | "reject";
      note?: string;
      decidedBy?: string;
      source?: string;
      idempotencyKey?: string;
    },
  ) {
    const result = await this.ledger.reviewBatch(input.workspaceId, {
      decisionIds: input.decisionIds,
      action: input.action,
      note: input.note,
      decidedBy: input.decidedBy ?? "user",
      source: input.source ?? "batch",
      idempotencyKey: input.idempotencyKey,
    });
    for (const item of result.decisions) await this.publishDecisionStatus(paseo, item);
    await this.scheduleDecisionExpiry(paseo);
    return result;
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

  async readContext(paseo: PaseoApi, workspaceId: string, spaceId: string) {
    const view = await this.freshView(paseo, workspaceId);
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
    const view = await this.freshView(paseo, workspaceId);
    if (input.model === "inherit") {
      return this.ledger.setWorkerModel(workspaceId, spaceId, { provider: null, model: null });
    }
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
    const view = await this.freshView(paseo, input.workspaceId);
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
    if (this.disposed) return;
    this.paseo = paseo;
    await this.expireDecisions(paseo);
    await this.scheduleDecisionExpiry(paseo);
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
    this.paseo = paseo;
    const snap = await paseo.agents.ref(agentId).refresh();
    if (!snap?.agent || snap.agent.archivedAt) throw new Error("主管会话不可用。");
    if (isBunnyChild(snap.agent)) throw new Error("子代理不能代替主管，请回到原会话操作。");
    return snap.agent;
  }
}
