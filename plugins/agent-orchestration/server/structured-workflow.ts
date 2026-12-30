import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { PaseoAgent, PaseoAgentHandle } from "@getpaseo/client";
import {
  pendingRetry,
  type Member,
  type Run,
  type WorkflowOptimization,
} from "../shared/contracts.js";
import { z } from "zod";
import {
  checkParallelOutputs,
  checkParallelWrite,
  findWorkflowNode,
  overlaps,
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
  AgentTurnFailure,
  TurnUnavailableError,
  piWorkspaceSandbox,
  untilAbort,
} from "./execution.js";
import { PublicationFailure, type WorkflowStore } from "./workflow-store.js";
import { preflightFailureMessage } from "./preflight.js";
import { switchableProviderFailure } from "./provider-failure.js";

type CreateAgent = Extract<WorkflowNode, { kind: "create-agent" }>;
type AgentTurn = Extract<WorkflowNode, { kind: "agent-turn" }>;
function fieldAt(value: unknown, path?: string): unknown {
  for (const key of path?.split(".") ?? []) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

type Condition = Extract<WorkflowNode, { kind: "condition" }>["condition"];

class WriterStillActive extends Error {}
export class WorkflowRejected extends Error {}

// Keep provider failures distinct from storage, writer cleanup and parallel sibling errors.
export class AgentStepFailure extends Error {
  constructor(
    readonly step: ExecutionNode,
    cause: unknown,
  ) {
    super(errorText(cause), { cause });
  }
}

export function syncRecoveryTarget(run: Run, entry: ExecutionNode | undefined) {
  const { recovery } = run;
  if (!recovery || entry?.key !== recovery.node) return;
  if (entry.status === "done" && recovery.status === "retrying") recovery.status = "done";
  if (entry.status === "failed" && recovery.status === "done") {
    recovery.status = "failed";
    recovery.error = entry.error;
  }
}

function rejected(node: WorkflowNode, entry: ExecutionNode) {
  return node.kind === "approval" && entry.decision === false && node.onReject !== "continue";
}

export class StructuredWorkflow {
  // A null entry reserves the Agent through completion without accepting more tool calls.
  private readonly active = new Map<string, ExecutionNode | null>();
  private readonly turnFailures = new Map<string, Map<string, AgentTurnFailure>>();
  private readonly wake = new Map<string, () => void>();
  private releaseRetry?: () => void;
  private readonly retryCommitted = new Promise<void>((resolve) => {
    this.releaseRetry = resolve;
  });
  private stopping = false;
  private readonly nodes = new Map<string, ExecutionNode>();
  private readonly branchTasks = new Map<
    Promise<unknown>,
    { branches: WorkflowNode[][]; scope: string }
  >();
  // Parent nodes rethrow the same error. Count each independent branch failure once.
  readonly failures = new Set<unknown>();
  private readonly agents = new Map<string, Promise<PaseoAgentHandle>>();
  private readonly workspace: Promise<string>;
  private writes = Promise.resolve();
  private readonly publication = new AbortController();
  private execution?: Promise<void>;
  private cleanup?: Promise<void>;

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

  get rejected() {
    return this.stopping;
  }

  private enqueueWrite<T>(action: () => Promise<T>) {
    const write = this.writes.then(() => {
      this.publication.signal.throwIfAborted();
      return action();
    });
    this.writes = write.then(
      () => undefined,
      (error: unknown) => {
        // The tool caller can catch its error or remain idle at an approval.
        // Wake the runner independently so it stops all branches and turns.
        if (error instanceof PublicationFailure) this.publication.abort(error);
      },
    );
    return write;
  }

  checkpoint() {
    return this.enqueueWrite(() => this.store.save(this.ctx.parent.id, this.ctx.run)).then(() =>
      this.ctx.publish(),
    );
  }

  serializeWrite(action: () => Promise<void>) {
    return this.enqueueWrite(action);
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

  recordTurnFailure(agentId: string, turnId: string, error: AgentTurnFailure) {
    this.turnFailures.get(agentId)?.set(turnId, error);
  }

  turnFailure(agentId: string, turnId: string) {
    return this.turnFailures.get(agentId)?.get(turnId);
  }

  async ownsActiveTurn(agentId: string, turnId: string) {
    const entry = this.active.get(agentId);
    return Boolean(
      entry &&
      entry.stoppedTurnId !== turnId &&
      !this.ctx.signal.aborted &&
      (await this.ownsTurn(entry, this.ctx.ref(agentId), turnId)) &&
      this.active.get(agentId) === entry &&
      !this.ctx.signal.aborted,
    );
  }

  private checkArtifact(entry: ExecutionNode, path: string) {
    // A worker can publish extra metadata. Check its actual path in every enclosing parallel.
    for (const { branches, scope } of this.branchTasks.values()) {
      const own = branches.find((branch) => findWorkflowNode(branch, entry.nodeId));
      if (!own) continue;
      for (const branch of branches) {
        if (branch === own) continue;
        const extraOutputs: string[] = [];
        for (const step of this.nodes.values()) {
          if (
            step.extraOutputs &&
            step.key.startsWith(scope) &&
            findWorkflowNode(branch, step.nodeId)
          )
            extraOutputs.push(...step.extraOutputs);
        }
        checkParallelWrite(this.remainingNodes(branch, scope, true), path, extraOutputs);
      }
    }
    // Conditions read the file, while the review page reads the recorded answer.
    // Only another human submission or an explicit user edit can replace it.
    for (const step of this.nodes.values()) {
      if (step.status !== "done" || step.answer === undefined) continue;
      const input = findWorkflowNode(this.ctx.run.definition!.nodes, step.nodeId);
      if (
        (input?.kind === "approval" || input?.kind === "user-input") &&
        overlaps(input.output, path)
      )
        throw new Error("Cannot overwrite a submitted workflow answer: " + path);
    }
  }

  private async workerTurn(
    agentId: string,
    turnId?: string | null,
    signal?: AbortSignal,
    path?: string,
  ) {
    signal?.throwIfAborted();
    this.assertRunning();
    const entry = this.active.get(agentId);
    const messageId = entry?.messageId;
    const { recovery } = this.ctx.run;
    if (
      !entry ||
      !turnId ||
      pendingRetry(this.ctx.run, entry) ||
      (recovery?.status === "retrying" &&
        recovery.node === entry.key &&
        recovery.retryMessageId &&
        recovery.retryMessageId !== messageId) ||
      !(await this.ownsTurn(entry, this.ctx.ref(agentId), turnId))
    ) {
      throw new Error("No workflow result is expected from this Agent turn.");
    }
    // A lookup or a staged file write can outlive this key, message or turn.
    const assertCurrent = () => {
      signal?.throwIfAborted();
      this.assertRunning();
      if (
        this.active.get(agentId) !== entry ||
        entry.messageId !== messageId ||
        entry.stoppedTurnId === turnId ||
        (entry.turnId !== undefined && entry.turnId !== turnId)
      )
        throw new Error("The workflow is waiting for another Agent turn.");
      if (path) this.checkArtifact(entry, path);
    };
    return { entry, turnId, assertCurrent };
  }

  async writeArtifact(
    agentId: string,
    name: string,
    contents: string,
    turnId?: string | null,
    signal?: AbortSignal,
  ) {
    const { entry, assertCurrent } = await this.workerTurn(agentId, turnId, signal, name);
    return this.enqueueWrite(async () => {
      assertCurrent();
      const { run, parent } = this.ctx;
      const node = findWorkflowNode(run.definition!.nodes, entry.nodeId);
      if (
        !this.branchTasks.size ||
        (node?.kind === "agent-turn" && node.outputs?.includes(name)) ||
        entry.extraOutputs?.includes(name)
      )
        return this.store.write(run.id, name, contents, undefined, assertCurrent);

      // Record a first publication with its execution key before a sibling can claim it.
      const extraOutputs = [...(entry.extraOutputs ?? []), name];
      const published = { ...entry, extraOutputs };
      return this.store.commitArtifact(
        {
          owner: parent.id,
          run: {
            ...run,
            execution: run.execution!.map((step) => (step === entry ? published : step)),
          },
          output: name,
          key: entry.key,
          assertCurrent,
          onCommit: () => {
            entry.extraOutputs = extraOutputs;
          },
        },
        contents,
      );
    });
  }

  async finish(agentId: string, value: unknown, turnId?: string | null, signal?: AbortSignal) {
    const current = await this.workerTurn(agentId, turnId, signal);
    await this.enqueueWrite(async () => {
      current.assertCurrent();
      const { run, parent } = this.ctx;
      const receipt = { turnId: current.turnId, result: z.json().parse(value) };
      const submitted = { ...current.entry, ...receipt };
      // Other checkpoints must never pick up a rejected submission.
      await this.store.save(
        parent.id,
        {
          ...run,
          execution: run.execution!.map((step) => (step === current.entry ? submitted : step)),
        },
        current.assertCurrent,
      );
      Object.assign(current.entry, receipt);
      this.ctx.publish();
    });
  }

  private assertRunning() {
    if (this.ctx.run.status !== "running" || this.stopping)
      throw new Error("This workflow is no longer running.");
    this.ctx.signal.throwIfAborted();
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
        key,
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
    this.execution ??= this.executeDefinition();
    return untilAbort(this.execution, this.publication.signal);
  }

  // A finished subtree needs no further conflict checks, but its published
  // outputs still belong to that branch while a parallel sibling is pending.
  private completedOutputs(node: WorkflowNode, scope: string): WorkflowNode[] {
    const outputs: WorkflowNode[] = [];
    for (const step of this.nodes.values()) {
      if (step.status !== "done" || !step.key.startsWith(scope)) continue;
      const source = findWorkflowNode([node], step.nodeId);
      if (source?.kind === "agent-turn") outputs.push(source);
      // A submitted answer owns its output, but no longer reads the review materials.
      if (
        step.answer !== undefined &&
        (source?.kind === "user-input" || source?.kind === "approval")
      )
        outputs.push({ ...source, inputs: undefined });
    }
    return outputs;
  }

  private remainingNodes(nodes: WorkflowNode[], scope: string, parallel = false): WorkflowNode[] {
    return nodes.flatMap((node): WorkflowNode[] => {
      const entry = this.nodes.get(scope + node.id);
      if (!entry) return [node];
      if (entry.status === "done") return parallel ? this.completedOutputs(node, scope) : [];
      if (node.kind === "parallel")
        return [
          {
            ...node,
            branches: node.branches.map((branch) => this.remainingNodes(branch, scope, true)),
          },
        ];
      if (node.kind === "condition" && entry.decision !== undefined)
        return this.remainingNodes(
          entry.decision ? node.whenTrue : node.otherwise,
          scope,
          parallel,
        );
      if (node.kind === "loop") {
        if (entry.decision === true) return parallel ? this.completedOutputs(node, scope) : [];
        // A future iteration has no saved decisions. Keep its full set of possible writes.
        if (entry.iteration === node.maxIterations) {
          const body =
            entry.decision === false
              ? []
              : this.remainingNodes(
                  node.body,
                  scope + node.id + ":" + entry.iteration + "/",
                  parallel,
                );
          const prior = parallel ? this.completedOutputs(node, scope) : [];
          return [...prior, ...body, ...this.remainingNodes(node.onLimit, scope, parallel)];
        }
      }
      return [node];
    });
  }

  private async executeDefinition() {
    if (this.stopping) throw new WorkflowRejected();
    const { run } = this.ctx;
    checkParallelOutputs(this.remainingNodes(run.definition!.nodes, ""));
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
    if (this.ctx.preflight) {
      const preflight = await this.ctx.preflight();
      run.preflight = preflight;
      await this.checkpoint();
      if (preflight.status !== "passed") throw new Error(preflightFailureMessage(preflight));
    }
    await this.sequence(run.definition!.nodes, "");
  }

  async settle() {
    await this.execution?.catch(() => undefined);
    await Promise.all(this.branchTasks.keys());
    await this.writes;
  }

  stop() {
    // Failure and user cancellation can both request cleanup of the same attempt.
    return (this.cleanup ??= this.stopTurns().catch((error) => {
      this.cleanup = undefined;
      throw error;
    }));
  }

  private async stopTurns() {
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
    this.branchTasks.set(settled, { branches, scope });
    void settled.then(() => this.branchTasks.delete(settled));
    await Promise.all(tasks);
  }

  // A stopped sibling's old turn can be unavailable. Looking it up immediately
  // would abort the retry and alternate the two failed branches indefinitely.
  private async waitForParallelRetry(entry: ExecutionNode) {
    const { recovery } = this.ctx.run;
    if (
      recovery?.status !== "retrying" ||
      recovery.node === entry.key ||
      !entry.interrupted ||
      !entry.turnId ||
      entry.stoppedTurnId !== entry.turnId
    )
      return;
    const target = this.nodes.get(recovery.node);
    if (!target) return;
    for (const { branches, scope } of this.branchTasks.values()) {
      if (!target.key.startsWith(scope) || !entry.key.startsWith(scope)) continue;
      const own = branches.find((branch) => findWorkflowNode(branch, entry.nodeId));
      if (
        own &&
        branches.some((branch) => branch !== own && findWorkflowNode(branch, target.nodeId))
      ) {
        await untilAbort(this.retryCommitted, this.ctx.signal);
        return;
      }
    }
  }

  private checkFailedTurn(entry: ExecutionNode) {
    if (
      entry.kind === "agent-turn" &&
      entry.status === "failed" &&
      !pendingRetry(this.ctx.run, entry)
    )
      throw new Error(entry.error ?? "Check the failed Agent step before retrying.");
  }

  // Inspect and new observers can read the live run while a save is still in flight.
  commitSuccess(summary: string, optimization?: WorkflowOptimization, delivery?: Run["delivery"]) {
    return this.enqueueWrite(async () => {
      const { run, parent } = this.ctx;
      this.assertRunning();
      await this.store.save(parent.id, {
        ...run,
        status: "done",
        summary,
        ...(optimization ? { optimization } : {}),
        ...(delivery ? { delivery } : {}),
      });
      this.assertRunning();
      run.summary = summary;
      if (optimization) run.optimization = optimization;
      if (delivery) run.delivery = delivery;
      run.status = "done";
      this.ctx.publish();
    });
  }

  private async complete(entry: ExecutionNode, outcome?: AgentTurn["outcome"]) {
    await this.enqueueWrite(async () => {
      this.assertRunning();
      const { run, parent } = this.ctx;
      const finished: ExecutionNode = { ...entry, status: "done", interrupted: undefined };
      const member =
        entry.kind === "agent-turn" && run.members.find((item) => item.agentId === entry.agentId);
      const completedMember = member && {
        ...member,
        status: "done" as const,
        interrupted: undefined,
        result: { summary: memberSummary(entry.result) },
      };
      const snapshot = {
        ...run,
        ...(outcome ? { outcome } : {}),
        members: completedMember
          ? run.members.map((item) => (item === member ? completedMember : item))
          : run.members,
        execution: run.execution!.map((step) => (step === entry ? finished : step)),
        recovery: run.recovery && { ...run.recovery },
      };
      syncRecoveryTarget(snapshot, finished);
      await this.store.save(parent.id, snapshot);
      this.assertRunning();
      entry.status = "done";
      entry.interrupted = undefined;
      if (outcome) run.outcome = outcome;
      if (completedMember) Object.assign(member, completedMember);
      syncRecoveryTarget(run, entry);
      if (run.recovery?.node === entry.key) this.releaseRetry?.();
      this.ctx.publish();
    });
  }

  private async executeNode(node: WorkflowNode, scope: string) {
    const entry = this.entry(scope + node.id, node);
    if (rejected(node, entry)) throw new WorkflowRejected();
    if (entry.status === "done") return;
    this.checkFailedTurn(entry);
    entry.error = undefined;
    try {
      if (node.kind !== "user-input" && node.kind !== "approval") {
        entry.status = "running";
        await this.checkpoint();
      }
      switch (node.kind) {
        case "end":
          // The runner commits success with this step still running before removing any files.
          if (node.cleanupSharedDirectory && !this.ctx.run.outcome) return;
          break;
        case "create-agent":
          await this.createAgent(entry, node);
          break;
        case "agent-turn":
          await this.waitForParallelRetry(entry);
          return await this.turn(entry, node, scope);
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
      await this.complete(entry);
    } catch (error) {
      if (error instanceof WorkflowRejected) throw error;
      if (!this.ctx.signal.aborted) {
        this.recordFailure(entry, error);
        await this.checkpoint();
      } else if (this.independentFailure(error)) {
        // An in-flight read can still return its own failure during sibling shutdown.
        // The runner saves these failures together after all branches settle.
        this.recordFailure(entry, error);
      } else if (this.failures.has(this.ctx.signal.reason)) {
        entry.interrupted = true;
      }
      throw error;
    }
  }

  private independentFailure(error: unknown) {
    const { run, signal } = this.ctx;
    return (
      run.status === "running" &&
      this.failures.has(signal.reason) &&
      error !== signal.reason &&
      !(error instanceof Error && error.cause === signal.reason)
    );
  }

  private recordFailure(entry: ExecutionNode, error: unknown) {
    this.failures.add(error);
    entry.status = "failed";
    entry.error = errorText(error);
    entry.failedAt = Date.now();
    const { recovery, members } = this.ctx.run;
    if (recovery?.node === entry.key && recovery.status === "retrying") {
      recovery.status = "failed";
      recovery.error = entry.error;
    }
    const member = members.find((item) => item.agentId === entry.agentId);
    if (entry.kind === "agent-turn" && member) {
      member.status = "failed";
      member.error = entry.error;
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
    return (
      isDeepStrictEqual(fieldAt(value, condition.key), condition.equals) &&
      (condition.requiredText ?? []).every((key) => {
        const field = fieldAt(value, key);
        return typeof field === "string" && field.trim().length > 0;
      })
    );
  }

  private async loop(
    entry: ExecutionNode,
    node: Extract<WorkflowNode, { kind: "loop" }>,
    scope: string,
  ) {
    const limit = node.maxIterations === "unlimited" ? Infinity : node.maxIterations;
    for (let iteration = entry.iteration ?? 1; iteration <= limit; iteration++) {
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
      // Leave the negative decision checkpointed through backoff so recovery never replays a turn.
      if (limit === Infinity)
        await delay(Math.min(60_000, 500 * 2 ** (iteration - 1)), undefined, {
          signal: this.ctx.signal,
        });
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
    this.ctx.onNodeWaiting?.(entry);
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
    entry.activeTarget = "primary";
    entry.activeConfig = {
      provider: info.provider,
      profile: node.profile,
      model: info.model ?? node.model,
      thinking: info.thinkingOptionId ?? node.thinking,
    };
    this.agents.set(handle.id, Promise.resolve(handle));
    this.ctx.run.members.push({
      id: node.label,
      agentId: handle.id,
      provider: info.provider,
      profile: node.profile,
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

  private async missingOutputs(entry: ExecutionNode, node: AgentTurn) {
    const missing: string[] = [];
    for (const output of node.outputs ?? []) {
      if (!(await this.store.hasNewOutput(this.ctx.run.id, output, entry.outputBaseline?.[output])))
        missing.push(output);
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
    try {
      return await findAgentTurn(agent, (item) => {
        if (entry.messageId)
          return item.clientMessageId === entry.messageId || item.messageId === entry.messageId;
        return item.text.startsWith(this.turnHeader(entry, runId) + "\n\n");
      });
    } catch (error) {
      entry.reconcile = {
        kind: "turn",
        status: "unknown",
        message: "Could not verify the original Agent turn history.",
        at: Date.now(),
      };
      throw new TurnUnavailableError(
        "Could not verify the turn history. Check the original Agent. " + errorText(error),
      );
    }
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
      if (await this.ownsTurn(entry, agent, turnId, runId)) {
        // A cancellation caused by our own shutdown is not a user stop.
        entry.stoppedTurnId = turnId;
        await agent.closeSession(turnId);
      } else if (ownsWriter)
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
    const owner = findWorkflowNode(ctx.run.definition!.nodes, node.agent);
    const optimization = ctx.run.autoOptimize
      ? ctx.optimizationContext?.({ nodeId: node.id, agentId: node.agent })
      : undefined;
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
      optimization ?? "",
      owner?.kind === "create-agent" && owner.access === "read-only"
        ? "Your read-only access applies to this Agent only. Do not test writes or infer whether later Agents can write from your sandbox. Leave write checks to the assigned writer."
        : "",
      node.prompt,
      recovery?.status === "retrying" && recovery.node === entry.key
        ? [
            recovery.cause
              ? "Recovery guidance from AI. Follow the original task and artifact contract. Keep valid outputs and publish only missing or incomplete files."
              : "Manual retry requested by the user. Follow the original task and artifact contract. Keep valid outputs and publish only missing or incomplete files.",
            recovery.cause ? "Cause: " + recovery.cause : "",
            recovery.guidance ? "Retry guidance: " + recovery.guidance : "",
          ]
            .filter(Boolean)
            .join("\n")
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  private async waitForRecordedTurn(
    entry: ExecutionNode,
    node: AgentTurn,
    agent: PaseoAgentHandle,
    member: Member,
  ) {
    const turnId = await this.recordedTurn(entry, agent);
    if (!turnId) {
      if (
        !entry.attempt &&
        !entry.messageId &&
        entry.result !== undefined &&
        !(await this.missingOutputs(entry, node)).length
      ) {
        entry.reconcile = {
          kind: "turn",
          status: "unknown",
          message: "Could not verify the terminal state of the turn that saved this result.",
          at: Date.now(),
        };
        await this.checkpoint().catch(() => undefined);
      }
      throw new Error("Could not verify the previous turn. Check the Agent before retrying.");
    }
    entry.turnId = turnId;
    await this.checkpoint();
    this.ctx.signal.throwIfAborted();
    try {
      const reply = await this.ctx.turn(
        agent,
        null,
        member,
        () => entry.result !== undefined,
        turnId,
      );
      if (entry.result === undefined) entry.result = reply;
    } catch (error) {
      if (error instanceof WorkflowRejected && entry.stoppedTurnId === turnId)
        throw new Error(
          "The workflow stopped parallel turn " + turnId + ". Check its work before retrying.",
          { cause: error },
        );
      if (
        error instanceof TurnUnavailableError ||
        /Check the original Agent|Could not verify/i.test(errorText(error))
      ) {
        entry.reconcile = {
          kind: "turn",
          status: "unknown",
          message: errorText(error),
          at: Date.now(),
        };
        await this.checkpoint().catch(() => undefined);
      }
      if (error instanceof AgentTurnFailure) throw new AgentStepFailure(entry, error);
      // workflow_finish can precede the terminal event. Its value alone cannot
      // prove success or authorize downstream steps and End cleanup.
      throw error;
    }
    entry.reconcile = undefined;
    await this.checkpoint();
  }

  private async inspectWorker(agent: PaseoAgentHandle) {
    const snapshot = (await agent.refresh())?.agent;
    if (!snapshot || snapshot.archivedAt) throw new Error("Could not inspect the original Agent.");
    await this.ctx.verifyWorker?.(snapshot);
    return snapshot;
  }

  private async runAttempt(
    entry: ExecutionNode,
    node: AgentTurn,
    agent: PaseoAgentHandle,
    member: Member,
    fresh = false,
  ) {
    // Legacy snapshots can contain a submitted result without an attempt counter.
    const recovering =
      !fresh && Boolean(entry.attempt || entry.turnId || entry.result !== undefined);
    const { ctx } = this;
    ctx.signal.throwIfAborted();
    entry.status = "running";
    const snapshot = await this.inspectWorker(agent);
    if (recovering && member.directory && snapshot.cwd !== member.directory) {
      const [original, current] = await Promise.all([
        realpath(member.directory),
        realpath(snapshot.cwd),
      ]);
      if (original !== current)
        throw new Error("The Agent is no longer in its original workspace.");
    }
    const retry = pendingRetry(ctx.run, entry);
    if (recovering && !retry) return this.waitForRecordedTurn(entry, node, agent, member);

    if (snapshot.activeTurn || snapshot.status === "running" || snapshot.status === "initializing")
      throw new Error("The Agent has another active turn. Let it finish and retry.");
    if (snapshot.status === "closed") {
      while (await this.store.agentProcessAlive(agent.id)) {
        entry.status = "queued";
        await this.checkpoint();
        await delay(500, undefined, { signal: ctx.signal });
      }
      entry.status = "running";
    }
    if (!recovering && node.outputs?.length && !entry.outputBaseline)
      entry.outputBaseline = await this.outputBaseline(node.outputs);
    await this.dispatch(entry, node, agent, retry);
    await this.waitForRecordedTurn(entry, node, agent, member);
  }

  // Take one baseline per execution key, never per attempt. Retries can keep
  // this iteration's partial outputs but cannot inherit another step's files.
  private async outputBaseline(outputs: string[]) {
    const versions: [string, string][] = [];
    for (const name of outputs) {
      const version = await this.store.outputVersion(this.ctx.run.id, name);
      if (version) versions.push([name, version]);
    }
    return Object.fromEntries(versions);
  }

  private async dispatch(
    entry: ExecutionNode,
    node: AgentTurn,
    agent: PaseoAgentHandle,
    retry: boolean,
  ) {
    const { ctx } = this;
    ctx.signal.throwIfAborted();
    // Older reservations stored the pending message directly on the step.
    const reserved = retry ? (ctx.run.recovery?.retryMessageId ?? entry.messageId) : undefined;
    const messageId = reserved ?? randomUUID();
    const start = async () => agent.startTurn(this.turnPrompt(entry, node, retry), { messageId });
    const { admission } = await this.enqueueWrite(async () => {
      ctx.signal.throwIfAborted();
      // Other checkpoints must keep the last receipt until the new message is durable.
      const pending: ExecutionNode = {
        ...entry,
        attempt: (entry.attempt ?? 0) + 1,
        messageId,
        result: undefined,
        turnId: undefined,
        stoppedTurnId: undefined,
        interrupted: undefined,
        failedAt: undefined,
      };
      await this.store.save(ctx.parent.id, {
        ...ctx.run,
        execution: ctx.run.execution!.map((step) => (step === entry ? pending : step)),
      });
      if (ctx.signal.aborted && retry && ctx.run.status === "running") {
        // Disposal has no cancellation checkpoint. Admission has not started,
        // so keep the receipt we still own and never replay the pending message.
        const recovery = ctx.run.recovery!;
        this.recordFailure(entry, recovery.previousError);
        recovery.error = "Retry interrupted before dispatch.";
        ctx.run.status = "failed";
        ctx.run.error = recovery.previousError;
        await this.store.save(ctx.parent.id, ctx.run);
      }
      ctx.signal.throwIfAborted();
      Object.assign(entry, pending);
      // Start before exposing the pending attempt. Await the receipt outside
      // the write queue so a tool called during admission can checkpoint.
      return { admission: start() };
    });
    ctx.publish();
    // Admission can succeed even when its receipt is lost. Resolve the original
    // message on the timeline before making any decision about its outcome.
    try {
      entry.turnId = await admission;
    } catch (error) {
      ctx.signal.throwIfAborted();
      entry.turnId = await this.recordedTurn(entry, agent);
      if (!entry.turnId) {
        entry.reconcile = {
          kind: "turn",
          status: "unknown",
          message: "Could not verify whether the original Agent turn was admitted.",
          at: Date.now(),
        };
        throw new Error(
          "Could not verify admission. Check the original Agent before retrying. " +
            errorText(error),
          { cause: error },
        );
      }
    }
  }

  // eslint-disable-next-line complexity
  private async turn(entry: ExecutionNode, node: AgentTurn, scope: string) {
    const { ctx } = this;
    const createEntry = this.agentEntry(node.agent, scope);
    const owner = ctx.run.id + ":" + entry.key;
    const workspace = await this.workspace;
    let lockHeld = false;
    let reservedAgent: string | undefined;
    let fresh = false;
    try {
      for (;;) {
        const target = entry.activeTarget ?? "primary";
        const agentId = target === "backup" ? createEntry.backupAgentId : createEntry.agentId;
        if (!agentId)
          throw new Error("Create the configured Agent before this turn: " + node.agent);
        if (entry.agentId && entry.agentId !== agentId)
          throw new Error("The original Agent no longer matches this step.");
        const agent = await (this.agents.get(agentId) ?? Promise.resolve(ctx.ref(agentId)));
        entry.agentId = agentId;
        const before = (await agent.refresh())?.agent;
        if (!before || before.archivedAt)
          throw new Error("The original Agent session is unavailable.");
        entry.activeTarget = target;
        entry.activeConfig ??= {
          provider: before.provider,
          model: before.model ?? undefined,
          thinking: before.thinkingOptionId ?? undefined,
        };
        for (const input of node.inputs ?? []) await this.store.read(ctx.run.id, input);
        const readOnly = this.isReadOnly(before);
        if (!readOnly && !lockHeld) {
          await this.acquireWriter(entry, workspace, owner);
          lockHeld = true;
        }
        const member = ctx.run.members.find((item) => item.agentId === agentId)!;
        while (this.active.has(agentId)) await delay(100, undefined, { signal: ctx.signal });
        ctx.signal.throwIfAborted();
        this.active.set(agentId, entry);
        reservedAgent = agentId;
        // A fast failure hook may arrive before startTurn returns its receipt.
        this.turnFailures.set(agentId, new Map());
        member.status = "running";
        member.error = undefined;
        let attemptError: unknown;
        let stopped = false;
        try {
          const result = await this.runTurnBusiness(entry, node, agent, member, readOnly, fresh);
          stopped = result.stopped;
          attemptError = result.error;
        } finally {
          this.active.set(agentId, null);
          this.turnFailures.delete(agentId);
        }
        if (attemptError === undefined) {
          if (lockHeld) await this.store.release(workspace, owner);
          await this.complete(entry, node.outcome);
          return;
        }
        const switchReason = switchableProviderFailure(attemptError);
        const createNode = findWorkflowNode(ctx.run.definition!.nodes, createEntry.nodeId);
        const backup = createNode?.kind === "create-agent" ? createNode.backup : undefined;
        const resultUnknown =
          entry.reconcile?.status === "unknown" ||
          attemptError instanceof TurnUnavailableError ||
          (attemptError instanceof Error && /TurnUnavailableError/i.test(attemptError.name));
        const remainingOutputs =
          entry.result !== undefined
            ? await this.missingOutputs(entry, node).catch(() => undefined)
            : undefined;
        const alreadySucceeded =
          entry.result !== undefined &&
          (remainingOutputs === undefined || remainingOutputs.length === 0);
        if (
          !ctx.signal.aborted &&
          target === "primary" &&
          backup &&
          !entry.switches?.some((item) => item.role === "backup") &&
          switchReason &&
          !resultUnknown &&
          !alreadySucceeded
        ) {
          // Confirm the original attempt can no longer continue writing before switching.
          try {
            await this.confirmOriginalStopped(entry, agent, readOnly);
          } catch (stopError) {
            throw new Error(
              "Cannot switch to the backup Agent because the original attempt could not be stopped: " +
                errorText(stopError),
              { cause: stopError },
            );
          }
          if (readOnly && lockHeld) {
            await this.store.release(workspace, owner);
            lockHeld = false;
          }
          const backupId = await this.activateBackup(
            createEntry,
            createNode as CreateAgent,
            entry,
            errorText(attemptError),
          );
          entry.activeTarget = "backup";
          entry.agentId = backupId;
          entry.backupAgentId = backupId;
          entry.switchReason = switchReason;
          entry.turnId = undefined;
          entry.messageId = undefined;
          entry.stoppedTurnId = undefined;
          entry.result = undefined;
          entry.error = undefined;
          entry.interrupted = undefined;
          entry.failedAt = undefined;
          entry.reconcile = undefined;
          await this.checkpoint();
          this.active.delete(agentId);
          reservedAgent = undefined;
          fresh = true;
          continue;
        }
        if (lockHeld && (stopped || readOnly)) {
          await this.store.release(workspace, owner);
          lockHeld = false;
        }
        if (target === "backup" && switchReason) {
          const message =
            `Both the primary and backup Agents are unavailable for ${node.label}. ` +
            `Primary: ${entry.switchReason ?? "unavailable"}. Backup: ${errorText(attemptError)}`;
          const blocked = new Error(message, { cause: attemptError });
          this.recordFailure(entry, blocked);
          throw blocked;
        }
        throw attemptError;
      }
    } finally {
      // Keep the Agent reserved through completion. If shutdown was not confirmed,
      // stopTurns must recheck the writer before releasing its persistent lock.
      if (reservedAgent) this.active.delete(reservedAgent);
    }
  }

  // eslint-disable-next-line complexity
  private async runTurnBusiness(
    entry: ExecutionNode,
    node: AgentTurn,
    agent: PaseoAgentHandle,
    member: Member,
    readOnly: boolean,
    fresh: boolean,
  ): Promise<{ stopped: boolean; error?: unknown }> {
    let stopped = false;
    let closeAttempted = false;
    try {
      const closeNeedsReconcile =
        entry.close?.status === "failed" || entry.close?.status === "unknown";
      const existingComplete =
        entry.result !== undefined &&
        (!node.outputs?.length || (await this.missingOutputs(entry, node)).length === 0);
      if (existingComplete && closeNeedsReconcile) {
        // This attempt already passed business verification and only its close
        // state remained unresolved. Never dispatch or close a turn whose terminal
        // state was not confirmed.
        closeAttempted = true;
        const closed = await this.closeWriter(entry, agent, readOnly);
        if (!closed.ended) throw closed.error;
        stopped = true;
        entry.reconcile = undefined;
      } else {
        await this.runAttempt(entry, node, agent, member, fresh);
        const missing = await this.missingOutputs(entry, node);
        if (missing.length)
          throw new AgentStepFailure(
            entry,
            "The Agent did not publish its required workflow artifacts: " + missing.join(", "),
          );
        if (!readOnly) {
          closeAttempted = true;
          const closed = await this.closeWriter(entry, agent, readOnly);
          if (!closed.ended) throw closed.error;
          stopped = true;
        } else {
          entry.close = { status: "closed", at: Date.now() };
          entry.reconcile = undefined;
        }
      }
      return { stopped };
    } catch (error) {
      const unknownTurn =
        error instanceof TurnUnavailableError ||
        (error instanceof Error && /TurnUnavailableError/i.test(error.name)) ||
        entry.reconcile?.status === "unknown";
      if (!readOnly && !this.ctx.signal.aborted && !stopped && !closeAttempted && !unknownTurn) {
        stopped = await untilAbort(this.closeTurn(entry, agent, true), this.ctx.signal).then(
          () => true,
          () => false,
        );
      }
      return { stopped, error };
    }
  }

  private async closeWriter(
    entry: ExecutionNode,
    agent: PaseoAgentHandle,
    readOnly: boolean,
  ): Promise<{ ended: true } | { ended: false; error: unknown }> {
    if (readOnly) {
      entry.close = { status: "closed", at: Date.now() };
      entry.reconcile = undefined;
      return { ended: true };
    }
    try {
      await untilAbort(this.closeTurn(entry, agent, true), this.ctx.signal);
      entry.close = { status: "closed", at: Date.now() };
      entry.reconcile = undefined;
      return { ended: true };
    } catch (error) {
      const message = errorText(error);
      let snapshot: PaseoAgent | undefined;
      let inspectFailed = false;
      try {
        snapshot = (await agent.refresh())?.agent;
      } catch {
        inspectFailed = true;
      }
      let ended = false;
      if (
        !inspectFailed &&
        snapshot &&
        !snapshot.activeTurn &&
        snapshot.status !== "running" &&
        snapshot.status !== "initializing"
      ) {
        try {
          ended = !(await this.store.agentProcessAlive(agent.id));
        } catch {
          ended = false;
        }
      }
      if (ended) {
        // The business result and artifacts are confirmed and no writer process
        // remains; record the close failure separately and reuse the result.
        entry.close = { status: "failed", message, at: Date.now() };
        entry.reconcile = undefined;
        return { ended: true };
      }
      entry.close = {
        status: inspectFailed || !snapshot ? "unknown" : "failed",
        message,
        at: Date.now(),
      };
      entry.reconcile = {
        kind: "turn",
        status: "unknown",
        message:
          "Could not confirm the Agent session closed after its result was saved: " + message,
        at: Date.now(),
      };
      return { ended: false, error };
    }
  }

  private async confirmOriginalStopped(
    entry: ExecutionNode,
    agent: PaseoAgentHandle,
    readOnly: boolean,
  ) {
    const snapshot = (await agent.refresh())?.agent;
    if (!snapshot) throw new Error("The original Agent session is unavailable.");
    if (snapshot.activeTurn) {
      if (await this.ownsTurn(entry, agent, snapshot.activeTurn.turnId)) {
        entry.stoppedTurnId = snapshot.activeTurn.turnId;
        await agent.closeSession(snapshot.activeTurn.turnId);
      } else {
        throw new Error("The original Agent has another active turn.");
      }
    }
    const after = (await agent.refresh())?.agent;
    if (!after) throw new Error("The original Agent session is unavailable.");
    if (after.activeTurn) throw new Error("The original Agent turn is still active.");
    if (after.status === "running" || after.status === "initializing")
      throw new Error("The original Agent is still running.");
    if (!readOnly && (await this.store.agentProcessAlive(agent.id)))
      throw new Error("The original Agent process is still active.");
  }

  // eslint-disable-next-line complexity
  private async activateBackup(
    createEntry: ExecutionNode,
    createNode: CreateAgent,
    turnEntry: ExecutionNode,
    failure: string,
  ) {
    let agentId = createEntry.backupAgentId;
    const backup = createNode.backup!;
    if (!agentId) {
      const handle = await this.ctx.create(createNode.label + " (backup)", {
        key: createEntry.key,
        provider: backup.provider,
        type: backup.profile,
        model: backup.model,
        thinking: backup.thinking,
        readOnly: createNode.access === "read-only",
        structured: true,
        generation: 2,
      });
      const info = (await handle.refresh())?.agent;
      if (!info) throw new Error("The backup Agent is unavailable.");
      agentId = handle.id;
      createEntry.backupAgentId = agentId;
      this.agents.set(agentId, Promise.resolve(handle));
      this.ctx.run.members.push({
        id: createNode.label + " (backup)",
        agentId,
        provider: info.provider,
        profile: backup.profile,
        model: info.model ?? undefined,
        thinking: info.thinkingOptionId ?? undefined,
        directory: info.cwd,
        phase: -1,
        status: "waiting",
      });
    }
    const info = (await this.ctx.ref(agentId).refresh())?.agent;
    const primaryMember = this.ctx.run.members.find(
      (item) => item.agentId === turnEntry.agentId && !item.id.endsWith(" (backup)"),
    );
    if (primaryMember) {
      primaryMember.status = "retired";
      primaryMember.error = "Switched to backup Agent: " + failure.slice(0, 500);
    }
    const reason = switchableProviderFailure(failure) ?? failure;
    turnEntry.switches ??= [];
    turnEntry.switches.push({
      at: Date.now(),
      reason,
      role: "backup",
      agentId,
      provider: info?.provider,
      profile: backup.profile,
      model: info?.model ?? backup.model,
      thinking: info?.thinkingOptionId ?? backup.thinking,
    });
    turnEntry.activeConfig = {
      provider: info?.provider ?? backup.provider,
      profile: backup.profile,
      model: info?.model ?? backup.model,
      thinking: info?.thinkingOptionId ?? backup.thinking,
    };
    return agentId;
  }
}
