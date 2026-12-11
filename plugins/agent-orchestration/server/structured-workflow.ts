import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { PaseoAgent, PaseoAgentHandle } from "@getpaseo/client";
import type { Member } from "../shared/contracts.js";
import { z } from "zod";
import type { ExecutionNode, WorkflowNode } from "../shared/workflow-definition.js";
import {
  canonicalWorkspace,
  errorText,
  type Execution,
  piWorkspaceSandbox,
  untilAbort,
} from "./execution.js";
import type { WorkflowStore } from "./workflow-store.js";

type CreateAgent = Extract<WorkflowNode, { kind: "create-agent" }>;
type AgentTurn = Extract<WorkflowNode, { kind: "agent-turn" }>;
type Condition = Extract<WorkflowNode, { kind: "condition" }>["condition"];

export class StructuredWorkflow {
  private readonly active = new Map<string, ExecutionNode>();
  private readonly wake = new Map<string, () => void>();
  private readonly answerWrites = new Map<string, Promise<void>>();
  private readonly nodes = new Map<string, ExecutionNode>();
  private readonly agents = new Map<string, Promise<PaseoAgentHandle>>();
  private readonly workspace: Promise<string>;
  private writes = Promise.resolve();

  constructor(
    private readonly ctx: Execution,
    private readonly store: WorkflowStore,
  ) {
    for (const entry of (ctx.run.execution ??= [])) this.nodes.set(entry.key, entry);
    this.workspace = canonicalWorkspace(ctx.parent.cwd);
    void this.workspace.catch(() => {});
  }

  checkpoint() {
    const snapshot = structuredClone(this.ctx.run);
    const write = this.writes.then(() => this.store.save(this.ctx.parent.id, snapshot));
    this.writes = write.catch(() => {});
    return write.then(() => this.ctx.publish());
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

  async finish(agentId: string, value: unknown) {
    const entry = this.active.get(agentId);
    if (!entry) throw new Error("No workflow turn is waiting for this agent.");
    entry.result = z.json().parse(value);
    await this.checkpoint();
  }

  async answer(key: string, value: string) {
    this.ctx.signal.throwIfAborted();
    const entry = this.nodes.get(key);
    if (entry?.kind !== "user-input") throw new Error("This workflow input does not exist.");
    if (entry.answer !== undefined) {
      if (entry.answer === value) return this.answerWrites.get(key);
      throw new Error("This workflow input already has an answer.");
    }
    if (entry.status !== "waiting") throw new Error("This workflow input is not waiting.");
    entry.answer = value;
    const saved = this.checkpoint();
    this.answerWrites.set(key, saved);
    try {
      await saved;
      this.wake.get(key)?.();
    } catch (error) {
      entry.answer = undefined;
      throw error;
    } finally {
      this.answerWrites.delete(key);
    }
  }

  async execute() {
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

  async stop() {
    const workspace = await this.workspace;
    const { run } = this.ctx;
    for (const entry of this.nodes.values()) {
      if (entry.kind !== "agent-turn" || entry.status === "done" || !entry.agentId) continue;
      const owner = run.id + ":" + entry.key;
      const owns = await this.store.owns(workspace, owner);
      if (!owns && !entry.attempt) continue;
      const agent = this.ctx.ref(entry.agentId);
      await agent.closeSession();
      if (owns) {
        if (await this.store.agentProcessAlive(entry.agentId))
          throw new Error("A previous Agent process is still holding the workspace writer lock.");
        await this.store.release(workspace, owner);
      }
    }
  }

  private async sequence(nodes: WorkflowNode[], scope: string) {
    for (const node of nodes) {
      this.ctx.signal.throwIfAborted();
      await this.executeNode(node, scope);
    }
  }

  private async executeNode(node: WorkflowNode, scope: string) {
    const entry = this.entry(scope + node.id, node);
    if (entry.status === "done") return;
    const wasRunning = Boolean(entry.attempt);
    try {
      if (node.kind !== "user-input") {
        entry.status = "running";
        await this.checkpoint();
      }
      switch (node.kind) {
        case "create-agent":
          await this.createAgent(entry, node);
          break;
        case "agent-turn":
          await this.turn(entry, node, scope, wasRunning);
          break;
        case "user-input":
          await this.userInput(entry, node);
          break;
        case "parallel":
          await Promise.all(node.branches.map((branch) => this.sequence(branch, scope)));
          break;
        case "condition":
          if (entry.decision === undefined) {
            entry.decision = await this.matches(node.condition);
            await this.checkpoint();
          }
          await this.sequence(entry.decision ? node.whenTrue : node.otherwise, scope);
          break;
        case "loop":
          await this.loop(entry, node, scope);
          break;
      }
      this.ctx.signal.throwIfAborted();
      entry.status = "done";
      await this.checkpoint();
    } catch (error) {
      if (!this.ctx.signal.aborted) {
        entry.status = "failed";
        entry.error = errorText(error);
        await this.checkpoint();
      }
      throw error;
    }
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

  private async userInput(
    entry: ExecutionNode,
    node: Extract<WorkflowNode, { kind: "user-input" }>,
  ) {
    entry.status = "waiting";
    entry.question = node.question;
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
    await this.answerWrites.get(entry.key);
    this.ctx.signal.throwIfAborted();
    await this.store.write(this.ctx.run.id, node.output, entry.answer!);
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

  private async hasOutputs(node: AgentTurn) {
    try {
      for (const output of node.outputs ?? []) await this.store.read(this.ctx.run.id, output);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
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

  private async acquireWriter(entry: ExecutionNode, workspace: string, owner: string) {
    while (!(await this.store.acquire(workspace, owner))) {
      if (entry.status !== "queued") {
        entry.status = "queued";
        await this.checkpoint();
      }
      await delay(400, undefined, { signal: this.ctx.signal });
    }
  }

  private async closeWriter(agent: PaseoAgentHandle) {
    await untilAbort(agent.closeSession(), this.ctx.signal);
    if (await this.store.agentProcessAlive(agent.id))
      throw new Error("A previous Agent process is still holding the workspace writer lock.");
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
    const outstanding = snapshot.status === "running" || snapshot.status === "initializing";
    const instruction = [
      "Workflow run " + ctx.run.id + ", node " + entry.key + ".",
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
    ]
      .filter(Boolean)
      .join("\n\n");
    let reply: string | undefined;
    if (outstanding) {
      if (!recovering) throw new Error("The Agent already has another active turn.");
      reply = await ctx.turn(agent, null, member, () => entry.result !== undefined);
    } else if (entry.result === undefined || !(await this.hasOutputs(node))) {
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
      await this.checkpoint();
      reply = await ctx.turn(agent, instruction, member, () => entry.result !== undefined);
    }
    entry.result ??= reply ?? "";
    await this.checkpoint();
  }

  private async turn(entry: ExecutionNode, node: AgentTurn, scope: string, recovering: boolean) {
    const { ctx } = this;
    // Bind recovery and artifacts to the original Paseo Agent.
    const agentId = this.agentEntry(node.agent, scope).agentId!;
    const agent = await (this.agents.get(agentId) ?? Promise.resolve(ctx.ref(agentId)));
    const before = (await agent.refresh())?.agent;
    if (!before || before.archivedAt) throw new Error("The original Agent session is unavailable.");
    entry.agentId = agentId;
    for (const input of node.inputs ?? []) await this.store.read(ctx.run.id, input);
    const readOnly = this.isReadOnly(before);
    const workspace = await this.workspace;
    const owner = ctx.run.id + ":" + entry.key;
    const member = ctx.run.members.find((item) => item.agentId === agentId)!;
    if (!readOnly) await this.acquireWriter(entry, workspace, owner);
    let safeToRelease = false;
    while (this.active.has(agentId)) await delay(100, undefined, { signal: ctx.signal });
    this.active.set(agentId, entry);
    try {
      await this.runAttempt(entry, node, agent, member, recovering);
      if (!readOnly) {
        await this.closeWriter(agent);
        safeToRelease = true;
      }
      if (!(await this.hasOutputs(node)))
        throw new Error("The Agent did not publish its required workflow artifacts.");
      member.status = "done";
      member.result = {
        summary: typeof entry.result === "string" ? entry.result : JSON.stringify(entry.result),
      };
      await this.checkpoint();
    } catch (error) {
      if (!readOnly && !ctx.signal.aborted && !safeToRelease) {
        safeToRelease = await this.closeWriter(agent).then(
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
