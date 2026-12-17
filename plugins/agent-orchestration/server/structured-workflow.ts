import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { PaseoAgent, PaseoAgentHandle } from "@getpaseo/client";
import type { Member } from "../shared/contracts.js";
import { z } from "zod";
import {
  findWorkflowNode,
  type ExecutionNode,
  type WorkflowNode,
} from "../shared/workflow-definition.js";
import { legacyDecision, parseDecision, type InputNode } from "../shared/approval.js";
import {
  canonicalWorkspace,
  errorText,
  memberSummary,
  findAgentTurn,
  type Execution,
  TurnUnavailableError,
  piWorkspaceSandbox,
  untilAbort,
} from "./execution.js";
import type { WorkflowStore } from "./workflow-store.js";

type CreateAgent = Extract<WorkflowNode, { kind: "create-agent" }>;
type AgentTurn = Extract<WorkflowNode, { kind: "agent-turn" }>;
type Condition = Extract<WorkflowNode, { kind: "condition" }>["condition"];

class WriterStillActive extends Error {}
export class WorkflowRejected extends Error {}

function rejected(node: WorkflowNode, entry: ExecutionNode) {
  return node.kind === "approval" && entry.decision === false && node.onReject !== "continue";
}

export class StructuredWorkflow {
  private readonly active = new Map<string, ExecutionNode>();
  private readonly wake = new Map<string, () => void>();
  private stopping = false;
  private readonly nodes = new Map<string, ExecutionNode>();
  private readonly branchTasks = new Set<Promise<unknown>>();
  private readonly agents = new Map<string, Promise<PaseoAgentHandle>>();
  private readonly workspace: Promise<string>;
  private writes = Promise.resolve();
  private execution?: Promise<void>;

  constructor(
    private readonly ctx: Execution,
    private readonly store: WorkflowStore,
  ) {
    for (const entry of (ctx.run.execution ??= [])) {
      this.nodes.set(entry.key, entry);
      if (entry.kind === "approval" && entry.decision === false && entry.status === "done") {
        const node = findWorkflowNode(ctx.run.definition!.nodes, entry.nodeId);
        if (node && rejected(node, entry)) this.stopping = true;
      }
      // An older client may have staged the answer before writing its output.
      if (entry.kind === "approval" && entry.status === "waiting") entry.answer = undefined;
    }
    this.workspace = canonicalWorkspace(ctx.parent.cwd);
    void this.workspace.catch(() => {});
  }

  private enqueueWrite(action: () => Promise<void>) {
    const write = this.writes.then(action);
    this.writes = write.catch(() => {});
    return write;
  }

  checkpoint() {
    return this.enqueueWrite(() => this.store.save(this.ctx.parent.id, this.ctx.run)).then(() =>
      this.ctx.publish(),
    );
  }

  private entry(
    key: string,
    node:
      | Pick<WorkflowNode, "id" | "label" | "kind">
      | {
          id: string;
          label: string;
          kind: "shared-directory";
        },
  ) {
    let current = this.nodes.get(key);
    if (!current) {
      current = { key, nodeId: node.id, label: node.label, kind: node.kind, status: "queued" };
      this.nodes.set(key, current);
      this.ctx.run.execution!.push(current);
    }
    return current;
  }

  async finish(agentId: string, value: unknown, turnId?: string | null) {
    const entry = this.active.get(agentId);
    if (!entry || !turnId || !(await this.ownsTurn(entry, this.ctx.ref(agentId), turnId))) {
      throw new Error("No workflow result is expected from this Agent turn.");
    }
    this.ctx.signal.throwIfAborted();
    if (
      this.active.get(agentId) !== entry ||
      (entry.turnId !== undefined && entry.turnId !== turnId)
    )
      throw new Error("The workflow is waiting for another Agent turn.");
    entry.result = z.json().parse(value);
    await this.checkpoint();
  }

  private assertRunning() {
    if (this.ctx.run.status !== "running" || this.stopping || this.ctx.signal.aborted)
      throw new Error("This workflow is no longer running.");
  }

  private input(key: string) {
    const entry = this.nodes.get(key);
    const nodes = this.ctx.run.definition!.nodes;
    const node = entry && findWorkflowNode(nodes, entry.nodeId);
    if (!entry || (node?.kind !== "user-input" && node?.kind !== "approval"))
      throw new Error("This workflow input does not exist.");
    return { entry, node, nodes };
  }

  async answer(key: string, value: string, revisions?: Record<string, string>) {
    await this.enqueueWrite(async () => {
      this.assertRunning();
      const { run, parent } = this.ctx;
      const { entry, node, nodes } = this.input(key);
      const decision = node.kind === "approval" ? parseDecision(node, value) : undefined;
      const answer = decision ? JSON.stringify(decision) : value;
      if (entry.status === "done" && entry.answer === answer) return;
      if (entry.status !== "waiting" || (entry.answer !== undefined && entry.answer !== answer))
        throw new Error("This workflow input is no longer waiting.");
      const declined =
        node.kind === "user-input"
          ? legacyDecision(nodes, node)?.reject === answer
          : decision?.approved === false;
      const finished: ExecutionNode = {
        ...entry,
        status: "done",
        answer,
        decision: decision?.approved,
      };
      // Keep pending answers out of every other branch's checkpoint until both
      // the result file and the completed step have been committed.
      await this.store.commitInput({
        owner: parent.id,
        run: {
          ...run,
          execution: run.execution!.map((item) => (item === entry ? finished : item)),
        },
        output: node.output,
        answer,
        files: declined ? [] : (node.inputs ?? []),
        revisions,
        assertCurrent: () => this.assertRunning(),
        onCommit: () => {
          Object.assign(entry, finished);
          if (rejected(node, entry)) this.stopping = true;
        },
      });
      this.wake.get(key)?.();
      this.ctx.publish();
    });
  }

  execute() {
    return (this.execution ??= this.executeDefinition());
  }

  private async executeDefinition() {
    if (this.stopping) throw new WorkflowRejected();
    const { run } = this.ctx;
    const entry = this.entry("shared-directory", {
      id: "shared-directory",
      label: "Create shared directory",
      kind: "shared-directory",
    });
    try {
      if (entry.status !== "done") {
        entry.status = "running";
        await this.checkpoint();
        run.sharedDirectory = await this.store.createSharedDirectory(run.id);
        entry.status = "done";
        await this.checkpoint();
      }
    } catch (error) {
      entry.status = "failed";
      entry.error = errorText(error);
      throw error;
    }
    await this.sequence(run.definition!.nodes, "");
  }

  async settle() {
    await this.execution?.catch(() => undefined);
    await Promise.all(this.branchTasks);
    await this.writes;
  }

  async stop() {
    await this.settle();
    const workspace = await this.workspace;
    const { run } = this.ctx;
    const errors: string[] = [];
    for (const entry of this.nodes.values()) {
      if (entry.kind !== "agent-turn" || entry.status === "done" || !entry.agentId) continue;
      try {
        const owner = run.id + ":" + entry.key;
        const owns = await this.store.owns(workspace, owner);
        if (!owns && !entry.attempt) continue;
        await this.closeTurn(entry, this.ctx.ref(entry.agentId), owns);
        if (owns) await this.store.release(workspace, owner);
      } catch (error) {
        errors.push(errorText(error));
      }
    }
    if (errors.length) throw new Error([...new Set(errors)].join("\n"));
  }

  private async sequence(nodes: WorkflowNode[], scope: string) {
    for (const node of nodes) {
      this.ctx.signal.throwIfAborted();
      await this.executeNode(node, scope);
    }
  }

  private async parallel(branches: WorkflowNode[][], scope: string) {
    const tasks = branches.map((branch) => this.sequence(branch, scope));
    const settled = Promise.allSettled(tasks);
    this.branchTasks.add(settled);
    void settled.then(() => this.branchTasks.delete(settled));
    await Promise.all(tasks);
  }

  private async executeNode(node: WorkflowNode, scope: string) {
    const entry = this.entry(scope + node.id, node);
    if (rejected(node, entry)) throw new WorkflowRejected();
    if (entry.status === "done") return;
    const wasRunning = Boolean(entry.attempt);
    entry.error = undefined;
    try {
      if (node.kind !== "user-input" && node.kind !== "approval") {
        entry.status = "running";
        await this.checkpoint();
      }
      switch (node.kind) {
        case "end":
          // The runner commits success with this step still running before removing any files.
          if (node.cleanupSharedDirectory) return;
          break;
        case "create-agent":
          await this.createAgent(entry, node);
          break;
        case "agent-turn":
          await this.turn(entry, node, scope, wasRunning);
          break;
        case "approval":
        case "user-input":
          return await this.userInput(entry, node);
        case "parallel":
          await this.parallel(node.branches, scope);
          break;
        case "condition":
          await this.condition(entry, node, scope);
          break;
        case "loop":
          await this.loop(entry, node, scope);
          break;
      }
      this.ctx.signal.throwIfAborted();
      entry.status = "done";
      await this.checkpoint();
    } catch (error) {
      if (error instanceof WorkflowRejected) throw error;
      if (!this.ctx.signal.aborted) {
        entry.status = "failed";
        entry.error = errorText(error);
        const member = this.ctx.run.members.find((item) => item.agentId === entry.agentId);
        if (node.kind === "agent-turn" && member) {
          member.status = "failed";
          member.error = entry.error;
        }
        await this.checkpoint();
      }
      throw error;
    }
  }

  private async condition(
    entry: ExecutionNode,
    node: Extract<WorkflowNode, { kind: "condition" }>,
    scope: string,
  ) {
    if (entry.decision === undefined) {
      entry.decision = await this.matches(node.condition);
      await this.checkpoint();
    }
    await this.sequence(entry.decision ? node.whenTrue : node.otherwise, scope);
  }

  private async matches(condition: Condition) {
    const text = await this.store.read(this.ctx.run.id, condition.file);
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = text.trim();
    }
    for (const key of condition.key?.split(".") ?? [])
      value =
        value !== null && typeof value === "object" && Object.hasOwn(value, key)
          ? (value as Record<string, unknown>)[key]
          : undefined;
    return isDeepStrictEqual(value, condition.equals);
  }

  private async loop(
    entry: ExecutionNode,
    node: Extract<WorkflowNode, { kind: "loop" }>,
    scope: string,
  ) {
    for (let iteration = entry.iteration ?? 1; iteration <= node.maxIterations; iteration++) {
      if (entry.iteration !== iteration) {
        entry.iteration = iteration;
        entry.decision = undefined;
        await this.checkpoint();
      }
      await this.sequence(node.body, scope + node.id + ":" + iteration + "/");
      if (entry.decision === undefined) {
        entry.decision = await this.matches(node.until);
        await this.checkpoint();
      }
      if (entry.decision) return;
    }
    await this.sequence(node.onLimit, scope);
  }

  private async userInput(entry: ExecutionNode, node: InputNode) {
    // Only a plain text response from an older run can be resumed without
    // checking review file versions. New submissions persist as done in one step.
    entry.status = "waiting";
    entry.question = node.question;
    if (node.kind === "user-input" && !node.inputs?.length && entry.answer !== undefined)
      return this.answer(entry.key, entry.answer);
    entry.answer = undefined;
    await this.checkpoint();
    if (entry.answer === undefined) {
      const signal = this.ctx.signal;
      let onAbort: () => void = () => {};
      try {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) return reject(signal.reason);
          onAbort = () => reject(signal.reason);
          this.wake.set(entry.key, resolve);
          signal.addEventListener("abort", onAbort, { once: true });
        });
      } finally {
        signal.removeEventListener("abort", onAbort);
        this.wake.delete(entry.key);
      }
    }
    this.ctx.signal.throwIfAborted();
    if (rejected(node, entry)) throw new WorkflowRejected();
  }

  private async createAgent(entry: ExecutionNode, node: CreateAgent) {
    if (entry.agentId) return;
    const handle = await this.ctx.create(node.label, {
      key: entry.key,
      provider: node.provider,
      type: node.profile,
      model: node.model,
      thinking: node.thinking,
      readOnly: node.access === "read-only",
      structured: true,
    });
    const info = (await handle.refresh())?.agent;
    if (!info) throw new Error("The created Agent is unavailable.");
    entry.agentId = handle.id;
    this.agents.set(handle.id, Promise.resolve(handle));
    this.ctx.run.members.push({
      id: node.label,
      agentId: handle.id,
      provider: info.provider,
      model: info.model ?? undefined,
      thinking: info.thinkingOptionId ?? undefined,
      directory: info.cwd,
      phase: -1,
      status: "waiting",
    });
    await this.checkpoint();
  }

  private agentEntry(id: string, scope: string) {
    for (;;) {
      const entry = this.nodes.get(scope + id);
      if (entry?.agentId) return entry;
      if (!scope) break;
      scope = scope.slice(0, scope.lastIndexOf("/", scope.length - 2) + 1);
    }
    throw new Error("Create the configured Agent before this turn: " + id);
  }

  private async missingOutputs(node: AgentTurn) {
    const missing: string[] = [];
    for (const output of node.outputs ?? []) {
      try {
        await this.store.read(this.ctx.run.id, output);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        missing.push(output);
      }
    }
    return missing;
  }

  private isReadOnly(agent: PaseoAgent) {
    if (agent.provider === "codex")
      return (
        agent.options?.sandbox_mode === "read-only" && agent.options?.approval_policy === "never"
      );
    return (
      agent.provider === "pi" &&
      piWorkspaceSandbox &&
      agent.labels["agent-orchestration/access"] === "read-only"
    );
  }

  private async recoverWriter(owner: string) {
    const separator = owner.indexOf(":");
    if (separator === -1) return false;
    const runId = owner.slice(0, separator);
    const key = owner.slice(separator + 1);
    if (this.ctx.runIsExecuting?.(runId)) return false;
    const previous = await this.store.load(runId);
    if (!previous || !["canceled", "failed"].includes(previous.run.status)) return false;
    const entry = previous.run.execution?.find((node) => node.key === key);
    if (entry?.kind !== "agent-turn" || !entry.agentId || this.ctx.runIsExecuting?.(runId))
      return false;
    try {
      await this.closeTurn(entry, this.ctx.ref(entry.agentId), true, runId);
      return true;
    } catch (error) {
      if (error instanceof WriterStillActive) return false;
      throw error;
    }
  }

  private async acquireWriter(entry: ExecutionNode, workspace: string, owner: string) {
    await this.checkpoint();
    while (!(await this.store.acquire(workspace, owner, (old) => this.recoverWriter(old)))) {
      if (entry.status !== "queued") {
        entry.status = "queued";
        await this.checkpoint();
      }
      await delay(400, undefined, { signal: this.ctx.signal });
    }
  }

  private turnHeader(entry: ExecutionNode, runId = this.ctx.run.id) {
    return "Workflow run " + runId + ", node " + entry.key + ".";
  }

  private async recordedTurn(
    entry: ExecutionNode,
    agent: PaseoAgentHandle,
    runId = this.ctx.run.id,
  ) {
    if (entry.turnId !== undefined) return entry.turnId;
    if (!entry.attempt) return undefined;
    return findAgentTurn(agent, (item) => {
      if (entry.messageId)
        return item.clientMessageId === entry.messageId || item.messageId === entry.messageId;
      return item.text.startsWith(this.turnHeader(entry, runId) + "\n\n");
    });
  }

  private async ownsTurn(
    entry: ExecutionNode,
    agent: PaseoAgentHandle,
    turnId: string,
    runId?: string,
  ) {
    return (await this.recordedTurn(entry, agent, runId)) === turnId;
  }

  private async closeTurn(
    entry: ExecutionNode,
    agent: PaseoAgentHandle,
    ownsWriter: boolean,
    runId = this.ctx.run.id,
  ) {
    const snapshot = (await agent.refresh())?.agent;
    const turnId = snapshot?.activeTurn?.turnId;
    if (turnId) {
      if (await this.ownsTurn(entry, agent, turnId, runId)) await agent.closeSession(turnId);
      else if (ownsWriter)
        throw new WriterStillActive("The Agent has another active turn. Let it finish and retry.");
    } else if (ownsWriter && snapshot?.status !== "closed") {
      await agent.closeSession(null);
    }
    if (ownsWriter && (await this.store.agentProcessAlive(agent.id)))
      throw new WriterStillActive(
        "A previous Agent process is still holding the workspace writer lock.",
      );
  }

  private turnPrompt(entry: ExecutionNode, node: AgentTurn, recovering: boolean) {
    const { ctx } = this;
    const recovery = ctx.run.recovery;
    return [
      this.turnHeader(entry),
      "Read and publish metadata in this run with workflow_read_artifact and workflow_write_artifact.",
      "The run's shared directory is " +
        ctx.run.sharedDirectory +
        ". Project code belongs in your existing workspace.",
      node.inputs?.length ? "Inputs: " + node.inputs.join(", ") : "",
      node.outputs?.length ? "Required output files: " + node.outputs.join(", ") : "",
      recovering
        ? "Resume the interrupted task in this same conversation. Check its history, the workspace diff and existing artifacts, then complete the remaining work."
        : "",
      "Call workflow_finish with your result, or end with a short summary.",
      node.prompt,
      recovery?.status === "retrying" && recovery.node === entry.key
        ? "Recovery guidance from AI. Follow the original task and artifact contract.\nCause: " +
          recovery.cause +
          "\nRetry guidance: " +
          recovery.guidance
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  private async waitForRecordedTurn(entry: ExecutionNode, agent: PaseoAgentHandle, member: Member) {
    const turnId = await this.recordedTurn(entry, agent);
    if (!turnId) return false;
    entry.turnId = turnId;
    try {
      const reply = await this.ctx.turn(
        agent,
        null,
        member,
        () => entry.result !== undefined,
        turnId,
      );
      entry.result ??= reply;
      return true;
    } catch (error) {
      if (error instanceof TurnUnavailableError) return false;
      throw error;
    }
  }

  private async runAttempt(
    entry: ExecutionNode,
    node: AgentTurn,
    agent: PaseoAgentHandle,
    member: Member,
    recovering: boolean,
  ) {
    const { ctx } = this;
    ctx.signal.throwIfAborted();
    entry.status = "running";
    const snapshot = (await agent.refresh())?.agent;
    if (!snapshot) throw new Error("Could not inspect the original Agent.");
    if (recovering && (await this.waitForRecordedTurn(entry, agent, member))) {
      await this.checkpoint();
      return;
    }

    if (snapshot.activeTurn || snapshot.status === "running" || snapshot.status === "initializing")
      throw new Error("The Agent has another active turn. Let it finish and retry.");
    if (entry.result !== undefined && (await this.missingOutputs(node)).length === 0) return;
    entry.result = undefined;
    if (snapshot.status === "closed") {
      while (await this.store.agentProcessAlive(agent.id)) {
        entry.status = "queued";
        await this.checkpoint();
        await delay(500, undefined, { signal: ctx.signal });
      }
      entry.status = "running";
    }
    entry.attempt = (entry.attempt ?? 0) + 1;
    const messageId = (entry.messageId = randomUUID());
    entry.turnId = undefined;
    await this.checkpoint();
    ctx.signal.throwIfAborted();
    // Let admission settle before cleanup, even if the workflow is stopped meanwhile.
    const turnId = await agent.startTurn(this.turnPrompt(entry, node, recovering), { messageId });
    entry.turnId = turnId;
    await this.checkpoint();
    const reply = await ctx.turn(agent, null, member, () => entry.result !== undefined, turnId);
    entry.result ??= reply;
    await this.checkpoint();
  }

  private async turn(entry: ExecutionNode, node: AgentTurn, scope: string, recovering: boolean) {
    const { ctx } = this;
    // Bind recovery and artifacts to the original Paseo Agent.
    const agentId = this.agentEntry(node.agent, scope).agentId!;
    const agent = await (this.agents.get(agentId) ?? Promise.resolve(ctx.ref(agentId)));
    entry.agentId = agentId;
    const before = (await agent.refresh())?.agent;
    if (!before || before.archivedAt) throw new Error("The original Agent session is unavailable.");
    for (const input of node.inputs ?? []) await this.store.read(ctx.run.id, input);
    const readOnly = this.isReadOnly(before);
    const workspace = await this.workspace;
    const owner = ctx.run.id + ":" + entry.key;
    const member = ctx.run.members.find((item) => item.agentId === agentId)!;
    if (!readOnly) await this.acquireWriter(entry, workspace, owner);
    let safeToRelease = false;
    while (this.active.has(agentId)) await delay(100, undefined, { signal: ctx.signal });
    ctx.signal.throwIfAborted();
    this.active.set(agentId, entry);
    member.status = "running";
    member.error = undefined;
    try {
      await this.runAttempt(entry, node, agent, member, recovering);
      if (!readOnly) {
        await untilAbort(this.closeTurn(entry, agent, true), ctx.signal);
        safeToRelease = true;
      }
      const missing = await this.missingOutputs(node);
      if (missing.length)
        throw new Error(
          "The Agent did not publish its required workflow artifacts: " + missing.join(", "),
        );
      member.status = "done";
      member.result = { summary: memberSummary(entry.result) };
      await this.checkpoint();
    } catch (error) {
      if (!readOnly && !ctx.signal.aborted && !safeToRelease) {
        safeToRelease = await untilAbort(this.closeTurn(entry, agent, true), ctx.signal).then(
          () => true,
          () => false,
        );
      }
      throw error;
    } finally {
      this.active.delete(agentId);
      if (!readOnly && safeToRelease) await this.store.release(workspace, owner);
    }
  }
}
