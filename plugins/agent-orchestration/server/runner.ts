import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import { execCommand } from "@getpaseo/plugin/server";
import {
  PythonWorkflow,
  readScript,
  readWorkflowSourceFile,
  saveScript,
  scriptDigest,
  workflowFiles,
} from "./workflow.js";
import { workerConfig } from "./worker-config.js";
import { LiveSwarm } from "./swarm.js";
import { StructuredWorkflow } from "./structured-workflow.js";
import { WorkflowStore } from "./workflow-store.js";
import { parseWorkflowSource, type ExecutionNode } from "../shared/workflow-definition.js";
import { type Execution, type WorkerConfig, untilAbort } from "./execution.js";
import type {
  BoardPost,
  Member,
  Mode,
  ReplaceWorkflowReview,
  Result,
  Run,
  WorkflowOpenSource,
} from "../shared/contracts.js";
import {
  expandAssignments,
  planningPrompt,
  readPlan,
  readResult,
  readWorkflowSource,
  type Assignment,
} from "./planning.js";

const maxPosts = 40;
const turnTimeout = 30 * 60 * 1000;
const permissionPoll = 1000;
const activeStatuses = new Set<Run["status"]>(["planning", "approval", "running"]);

interface State {
  run: Run;
  parent: PaseoAgent;
  paseo: PaseoApi;
  abort: AbortController;
  active: Map<string, PaseoAgentHandle>;
  isolated: Set<string>;
  job?: Promise<void>;
  stop?: Promise<void>;
  swarm?: LiveSwarm;
  workflow?: PythonWorkflow;
  structured?: StructuredWorkflow;
  phase?: {
    work: Map<string, { member: Member; assignment: Assignment; handle?: PaseoAgentHandle }>;
    pending: Map<string, BoardPost[]>;
    running: Map<string, Promise<void>>;
    context: string;
  };
}

export class Orchestration {
  private stopping = false;
  private states = new Map<string, State>();
  private watchers = new Map<string, Set<(run: Run | null) => void>>();
  private restoring?: Promise<void>;
  private readonly store: WorkflowStore;

  constructor(private readonly dataDirectory?: string) {
    this.store = new WorkflowStore(
      dataDirectory ?? mkdtempSync(join(tmpdir(), "paseo-workflows-")),
    );
  }

  restore(paseo: PaseoApi) {
    return (this.restoring ??= this.restoreSaved(paseo));
  }

  private async restoreSaved(paseo: PaseoApi) {
    const latest = new Map(
      (await this.store.records()).map((record) => [record.owner, record.run]),
    );
    await Promise.all(
      [...latest].map(async ([id, run]) => {
        if (this.states.has(id) || this.stopping) return;
        const parent = (await paseo.agents.ref(id).refresh())?.agent;
        if (!parent || this.states.has(id) || this.stopping) return;
        const state: State = {
          run,
          parent,
          paseo,
          abort: new AbortController(),
          active: new Map(),
          isolated: new Set(),
        };
        this.states.set(id, state);
        if (run.mode === "workflow" && run.status === "approval") {
          state.workflow = new PythonWorkflow(this.execution(state), run.args);
        } else if (run.status === "running" && run.definition && !parent.archivedAt) {
          state.structured = new StructuredWorkflow(this.execution(state), this.store);
          this.start(state, () => this.runStructured(state));
        } else if (run.definition && (run.status === "failed" || run.status === "canceled")) {
          state.structured = new StructuredWorkflow(this.execution(state), this.store);
          await state.structured.stop().catch((error: unknown) => {
            run.error = [run.error, errorText(error)].filter(Boolean).join("\n");
          });
          await state.structured.checkpoint();
        } else if (run.status === "running") {
          run.status = "failed";
          run.error =
            "The process was interrupted. Run the saved Python source again to start a new run.";
          await this.store.save(id, run);
        }
        this.publish(state);
      }),
    );
  }

  private currentReview(agentId: string, runId: string, digest: string) {
    const state = this.get(agentId, runId);
    if (state.run.status !== "approval" || state.run.digest !== digest)
      throw new Error("The workflow review has changed. Read the latest draft and try again.");
    return state;
  }

  async revise(agentId: string, runId: string, digest: string, script: string, args?: Run["args"]) {
    this.currentReview(agentId, runId, digest);
    await this.propose(agentId, script, args, false);
  }

  async requestEdit(
    agentId: string,
    {
      runId,
      digest,
      script,
      instruction,
    }: {
      runId: string;
      digest: string;
      script?: string;
      instruction: string;
    },
  ) {
    const state = this.currentReview(agentId, runId, digest);
    if (script !== undefined && script !== state.run.script)
      await this.revise(agentId, runId, digest, script);
    this.currentReview(agentId, runId, state.run.digest!);
    await state.paseo.agents.ref(agentId).send(
      `Edit the Paseo workflow draft for run ${runId}. Call workflow_get_draft to read the current source and base version first. Use workflow_propose with the returned base and the updated definition or Python. Preserve unrelated edits and keep this as a draft for user review. Do not approve or execute it.

${instruction}`,
      { activeTurnBehavior: "queue" },
    );
  }

  workflowDraft(agentId: string) {
    const run = this.states.get(agentId)?.run;
    if (run?.mode !== "workflow" || !run.script || !run.digest)
      throw new Error("No workflow source is available in this conversation.");
    return {
      base: { runId: run.id, digest: run.digest },
      status: run.status,
      task: run.request,
      script: run.script,
      definition: run.definition,
      args: run.args,
    };
  }

  async submitAgentWorkflow(
    agentId: string,
    input: {
      task: string;
      script: string;
      args?: Run["args"];
      base?: { runId: string; digest: string };
    },
    paseo: PaseoApi,
  ) {
    const current = this.inspect(agentId);
    if (input.base) {
      const { runId, digest } = input.base;
      if (current?.mode !== "workflow" || current.id !== runId || current.digest !== digest)
        throw new Error(
          "The workflow draft changed. Call workflow_get_draft before proposing an edit.",
        );
      if (current.status === "approval")
        return this.revise(agentId, runId, digest, input.script, input.args);
      if (!["done", "failed", "canceled"].includes(current.status))
        throw new Error("This workflow is executing. Edit its definition after it finishes.");
      return this.launch(
        agentId,
        {
          mode: "workflow",
          request: current.request,
          script: input.script,
          args: input.args ?? current.args,
          forceReview: true,
        },
        paseo,
        true,
      );
    }
    if (current?.mode === "workflow" && current.status === "planning")
      return this.propose(agentId, input.script, input.args, false);
    if (current?.mode === "workflow" && current.status === "approval")
      throw new Error("Call workflow_get_draft and include its base to edit this workflow.");
    return this.launch(
      agentId,
      {
        mode: "workflow",
        request: input.task,
        script: input.script,
        args: input.args,
        forceReview: true,
      },
      paseo,
      true,
    );
  }

  async workflowFiles(
    agentId: string,
    directory: string,
    paseo: PaseoApi,
    sourceDirectory?: string,
  ) {
    const parent = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (!parent || parent.archivedAt) throw new Error("Open a workspace agent to browse files.");
    return workflowFiles(parent.cwd, directory, sourceDirectory);
  }

  async workflowHistory(agentId: string) {
    const records = await this.store.records();
    return records
      .filter(({ owner, run }) => owner === agentId && run.mode === "workflow" && run.script)
      .slice(-20)
      .toReversed()
      .map(({ run }) => ({
        runId: run.id,
        request: run.request,
        path: run.path,
        status: run.status,
        startedAt: run.startedAt,
      }));
  }

  private async readWorkflow(agentId: string, source: WorkflowOpenSource, paseo: PaseoApi) {
    if (source.kind === "history") {
      const entry = await this.store.load(source.runId);
      if (entry?.owner !== agentId || entry.run.mode !== "workflow" || !entry.run.script)
        throw new Error("This workflow is unavailable in this conversation.");
      const { request, script, path, args } = entry.run;
      return { request, script, path, args };
    }
    const parent = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (!parent || parent.archivedAt) throw new Error("Open a workspace agent to browse files.");
    const loaded = await readWorkflowSourceFile(parent.cwd, source.path, source.sourceDirectory);
    return { request: "Open " + loaded.path, ...loaded };
  }

  async openWorkflow(
    agentId: string,
    source: WorkflowOpenSource,
    review: ReplaceWorkflowReview | undefined,
    paseo: PaseoApi,
  ) {
    await this.restore(paseo);
    const selected = await this.readWorkflow(agentId, source, paseo);
    const definition = parseWorkflowSource(selected.script);
    if (definition && !this.dataDirectory)
      throw new Error("Update the Paseo daemon to run structured workflows.");
    let replacement: Pick<ReplaceWorkflowReview, "runId" | "digest"> | undefined;
    if (review) {
      const current = this.currentReview(agentId, review.runId, review.digest);
      replacement = { runId: review.runId, digest: review.digest };
      if (review.script !== undefined && review.script !== current.run.script) {
        await this.revise(agentId, review.runId, review.digest, review.script);
        replacement.digest = scriptDigest(review.script);
      }
    }
    await this.launch(
      agentId,
      { mode: "workflow", ...selected, forceReview: true, replaceReview: replacement },
      paseo,
      true,
    );
  }

  answer(agentId: string, runId: string, node: string, answer: string) {
    const { structured } = this.get(agentId, runId);
    if (!structured) throw new Error("This is not a structured workflow.");
    return structured.answer(node, answer);
  }

  private artifactRun(agentId: string, runId?: string) {
    const run =
      runId === undefined
        ? [...this.states.values()].find(
            ({ run: candidate }) =>
              candidate.mode === "workflow" &&
              candidate.status === "running" &&
              candidate.members.some((member) => member.agentId === agentId),
          )?.run
        : this.get(agentId, runId).run;
    if (!run?.sharedDirectory) throw new Error("No shared directory is available for this run.");
    return run.id;
  }

  agentProcessFile(agentId: string) {
    return this.store.agentProcessFile(agentId);
  }

  artifacts(agentId: string, runId?: string) {
    return this.store.list(this.artifactRun(agentId, runId));
  }

  readArtifact(agentId: string, name: string, runId?: string) {
    return this.store.read(this.artifactRun(agentId, runId), name);
  }

  writeArtifact(agentId: string, name: string, content: string, runId?: string) {
    return this.store.write(this.artifactRun(agentId, runId), name, content);
  }

  observe(agentId: string, emit: (run: Run | null) => void, signal: AbortSignal) {
    if (signal.aborted) return;
    const watchers = this.watchers.get(agentId) ?? new Set();
    this.watchers.set(agentId, watchers);
    watchers.add(emit);
    signal.addEventListener(
      "abort",
      () => {
        watchers.delete(emit);
        if (!watchers.size) this.watchers.delete(agentId);
      },
      { once: true },
    );
    emit(this.inspect(agentId));
  }

  private async initialize(
    agentId: string,
    mode: Mode,
    request: string,
    paseo: PaseoApi,
    replacement?: Pick<ReplaceWorkflowReview, "runId" | "digest">,
  ) {
    await this.restore(paseo);
    const previous = this.states.get(agentId);
    if (previous && !activeStatuses.has(previous.run.status)) {
      await previous.stop;
      await previous.job;
    }
    this.assertAvailable(agentId, replacement);
    const parent = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (!parent || parent.archivedAt || parent.providerUnavailable) {
      throw new Error("Open an available parent agent before starting orchestration.");
    }
    this.assertAvailable(agentId, replacement);
    const state: State = {
      run: {
        id: randomUUID(),
        startedAt: Date.now(),
        mode,
        request,
        status: "planning",
        members: [],
        posts: [],
      },
      parent,
      paseo,
      abort: new AbortController(),
      active: new Map(),
      isolated: new Set(),
    };
    this.states.set(agentId, state);
    return state;
  }

  async prepare(agentId: string, mode: Mode, request: string, paseo: PaseoApi) {
    const state = await this.initialize(agentId, mode, request, paseo);
    this.publish(state);
    this.start(state, async () => {
      const planner = await this.create(state, "Planner", "planner");
      state.run.plannerId = planner.id;
      this.publish(state);
      const reply = await this.turn(state, planner, planningPrompt(mode, request));
      state.run.plan = readPlan(reply, mode);
      state.run.status = "approval";
      this.publish(state);
    });
  }

  inspect(agentId: string) {
    const own = this.states.get(agentId);
    if (own) return own.run;
    for (const { run } of this.states.values()) {
      if (run.coordinator && run.members.some((member) => member.agentId === agentId)) return run;
    }
    return null;
  }

  async launch(
    agentId: string,
    input: {
      mode: Mode;
      request: string;
      script?: string;
      args?: Run["args"];
      forceReview?: true;
      path?: string;
      replaceReview?: Pick<ReplaceWorkflowReview, "runId" | "digest">;
    },
    paseo: PaseoApi,
    fromAgent = false,
  ) {
    const state = await this.initialize(
      agentId,
      input.mode,
      input.request,
      paseo,
      input.replaceReview,
    );
    const ctx = this.execution(state);
    const sendUserRequest = (text: string) =>
      paseo.agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
    state.run.coordinator = agentId;
    try {
      if (input.mode === "swarm") {
        state.run.status = "running";
        state.swarm = new LiveSwarm(ctx);
        if (!fromAgent)
          await sendUserRequest(
            "Coordinate a live Paseo swarm for the following task. Call swarm_add on the Paseo tool server to assign named workers with distinct briefs. Honor any requested provider, saved agent profile or model for each member using the corresponding swarm_add fields. For Pi, use provider: pi. Omit model unless a particular model is requested. The board is shared within this swarm. Independent verifiers and the idle monitor are provided. Use swarm_read_board, swarm_post, swarm_remove and swarm_model as the task evolves. End this turn while workers run. When verified, call swarm_finish and report to the user.\n\n" +
              "[Paseo swarm " +
              state.run.id +
              "]\n" +
              input.request,
          );
      } else {
        state.run.logs = [];
        state.run.phases = [];
        state.run.args = input.args;
        state.run.path = input.path;
        state.workflow = new PythonWorkflow(ctx, input.args);
        const saved = /^(?:run\s+)?(?:"([^"]+\.py)"|'([^']+\.py)'|([^\s]+\.py))$/i.exec(
          input.request.trim(),
        );
        if (input.script !== undefined)
          await this.propose(agentId, input.script, undefined, !input.forceReview);
        else if (saved) {
          state.run.path = saved[1] ?? saved[2] ?? saved[3];
          await this.propose(agentId, await readScript(state.parent.cwd, state.run.path!));
        } else if (!fromAgent) {
          await sendUserRequest(
            "[Paseo workflow " +
              state.run.id +
              '] Design a workflow for this task. Call workflow_propose with a structured definition unless the user requests free-form Python or needs a Python-only capability. The user will review and edit your draft before running it. If the tool is unavailable, return a single fenced Python block, using await workflow(r"""JSON definition""") for a structured draft. ' +
              workflowInstructions +
              "\n\n" +
              input.request,
          );
        }
      }
      state.abort.signal.throwIfAborted();
      this.publish(state);
    } catch (error) {
      if (!state.abort.signal.aborted) {
        state.run.status = "failed";
        state.run.error = errorText(error);
        this.publish(state);
      }
      throw error;
    }
  }

  async propose(agentId: string, script: string, args?: Run["args"], autoApprove = true) {
    const state = this.states.get(agentId);
    if (!state?.workflow || !["planning", "approval"].includes(state.run.status))
      throw new Error("No workflow is awaiting a script.");
    if (!script.trim() || Buffer.byteLength(script) > 256000)
      throw new Error("Submit a Python script under 256 KB.");
    const definition = parseWorkflowSource(script);
    if (definition && !this.dataDirectory)
      throw new Error("Update the Paseo daemon to run structured workflows.");
    state.run.definition = definition;
    state.run.script = script;
    if (args) {
      state.run.args = args;
      state.workflow.setArgs(args);
    }
    state.run.digest = scriptDigest(script);
    const digest = state.run.digest;
    state.run.status = "approval";
    await this.store.save(agentId, state.run);
    this.publish(state);
    if (!autoApprove) return;
    const key = "agent-orchestration/allow-" + digest;
    const workspace = state.parent.workspaceId
      ? state.paseo.workspaces.ref(state.parent.workspaceId)
      : undefined;
    const allowed =
      state.parent.metadata?.[key] === true ||
      (await workspace?.refresh())?.metadata?.[key] === true;
    if (allowed && state.run.status === "approval" && state.run.digest === digest)
      await this.approve(agentId, state.run.id, digest);
  }

  async save(
    agentId: string,
    runId: string,
    digest: string,
    path: string,
    destinationDirectory?: string,
  ) {
    const state = this.get(agentId, runId);
    if (!state.run.script || state.run.digest !== digest)
      throw new Error("Review the current script before saving.");
    const savedPath = await saveScript(
      state.parent.cwd,
      path,
      state.run.script,
      destinationDirectory,
    );
    if (state.run.digest === digest) {
      state.run.path = savedPath;
      await this.store.save(agentId, state.run);
    }
    this.publish(state);
    return savedPath;
  }

  swarmFor(agentId: string, owner = false) {
    for (const state of this.states.values()) {
      if (!state.swarm || state.run.status !== "running") continue;
      const name = state.swarm.identity(agentId);
      if (name && (!owner || name === "coordinator")) return { swarm: state.swarm, name };
    }
    throw new Error(
      owner
        ? "Only the active swarm coordinator can do this."
        : "This agent does not belong to a live swarm.",
    );
  }

  async workflowResult(agentId: string, value: unknown) {
    for (const state of this.states.values()) {
      if (
        (state.workflow || state.structured) &&
        state.run.status === "running" &&
        state.run.members.some((m) => m.agentId === agentId)
      )
        return (state.structured ?? state.workflow!).finish(agentId, value);
    }
    throw new Error("No workflow turn is waiting for this agent.");
  }

  async stopParent(agentId: string) {
    const state = this.states.get(agentId);
    if (state && activeStatuses.has(state.run.status)) await this.cancel(agentId, state.run.id);
  }

  async finishSwarm(agentId: string, summary: string, success = true) {
    const { swarm } = this.swarmFor(agentId, true);
    const state = this.states.get(agentId)!;
    swarm.finish(summary, success);
    if (!success) {
      state.abort.abort();
      await this.stopWorkers(state);
    }
  }

  async parentTurnEnded(agentId: string, turnId: string | null, failure?: string) {
    const state = this.states.get(agentId);
    if (!state) return;
    if (state.swarm && !failure) return state.swarm.coordinatorIdle();
    const awaitingCoordinator = () =>
      state.swarm
        ? state.run.status === "running" && !state.run.members.some((m) => m.kind === "worker")
        : Boolean(state.workflow) && state.run.status === "planning";
    if (!turnId || !awaitingCoordinator()) return;
    const page = await state.paseo.agents
      .ref(agentId)
      .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const items = page.entries
      .filter((entry) => entry.turnId === turnId)
      .map((entry) => entry.item);
    if (
      !items.some(
        (item) =>
          item.type === "user_message" &&
          item.text.includes(`[Paseo ${state.run.mode} ${state.run.id}]`),
      )
    )
      return;
    if (!awaitingCoordinator() || this.states.get(agentId) !== state) return;
    if (failure) {
      state.run.status = "failed";
      state.run.error = errorText(failure);
      this.publish(state);
      return;
    }
    const output = items
      .flatMap((item) => (item.type === "assistant_message" ? [item.text] : []))
      .join("\n");
    const source = readWorkflowSource(output);
    if (source) await this.propose(agentId, source, undefined, false);
    else {
      state.run.status = "failed";
      state.run.error =
        "The coordinator finished without providing a Python script. See its reply for details.";
      this.publish(state);
    }
  }

  private execution(state: State): Execution {
    const parent = state.paseo.agents.ref(state.parent.id);
    return {
      run: state.run,
      parent: state.parent,
      signal: state.abort.signal,
      publish: () => this.publish(state),
      ref: (id) => state.paseo.agents.ref(id),
      create: (title, config) => this.create(state, title, "worker", config),
      retire: async (worker) => {
        const id = worker.workspaceId;
        if (id && worker.cwd && state.isolated.has(id)) {
          const git = (args: string[], cwd: string) =>
            execCommand("git", args, { cwd, signal: state.abort.signal });
          if (
            (
              await git(["status", "--porcelain", "--untracked-files=all"], worker.cwd)
            ).stdout.trim()
          )
            throw new Error("This working copy has changes. Land them before removing its member.");
          const head = (await git(["rev-parse", "HEAD"], worker.cwd)).stdout.trim();
          try {
            await git(["merge-base", "--is-ancestor", head, "HEAD"], state.parent.cwd);
          } catch {
            throw new Error(
              "Land this member's commits in the coordinator checkout before removal.",
            );
          }
          const result = await state.paseo.workspaces.ref(id).archive();
          if (result.error) throw new Error(result.error);
          state.isolated.delete(id);
        } else await worker.archive();
      },
      turn: (worker, prompt, member, hasSubmittedResult) =>
        this.turn(state, worker, prompt, member, hasSubmittedResult),
      notify: (text, sender) =>
        parent.send(text, { sourceAgentId: sender ?? parent.id, activeTurnBehavior: "queue" }),
      history: async () => {
        let page = await parent.timeline.refetch({ direction: "tail", limit: 100 });
        const pages = [page.entries];
        while (page.hasOlder && page.startCursor) {
          state.abort.signal.throwIfAborted();
          page = await parent.timeline.refetch({
            direction: "before",
            cursor: page.startCursor,
            limit: 100,
          });
          pages.unshift(page.entries);
        }
        return pages.flat();
      },
    };
  }

  async approve(
    agentId: string,
    runId: string,
    digest?: string,
    remember?: "conversation" | "workspace",
  ) {
    const state = this.get(agentId, runId);
    const workflow = state.workflow;
    if (workflow) {
      if (state.run.status !== "approval" || !digest || digest !== state.run.digest)
        throw new Error("Review the current script before approving it.");
      if (remember) {
        if (remember === "workspace" && !state.parent.workspaceId)
          throw new Error("This conversation has no workspace.");
        const owner =
          remember === "workspace"
            ? state.paseo.workspaces.ref(state.parent.workspaceId!)
            : state.paseo.agents.ref(agentId);
        await owner.setMetadata({ ["agent-orchestration/allow-" + digest]: true });
        if (state.run.status !== "approval" || digest !== state.run.digest)
          throw new Error("The reviewed script is no longer waiting for approval.");
      }
      state.run.status = "running";
      await this.store.save(agentId, state.run);
      this.publish(state);
      if (state.run.definition) {
        state.structured = new StructuredWorkflow(this.execution(state), this.store);
        this.start(state, () => this.runStructured(state));
        return;
      }
      this.start(state, async () => {
        const directory: ExecutionNode = {
          key: "shared-directory",
          nodeId: "shared-directory",
          kind: "shared-directory",
          label: "Create shared directory",
          status: "running",
        };
        state.run.execution = [directory];
        this.publish(state);
        try {
          state.run.sharedDirectory = await this.store.createSharedDirectory(state.run.id);
          directory.status = "done";
          await this.store.save(agentId, state.run);
          this.publish(state);
          await workflow.execute();
        } catch (error) {
          if (!state.abort.signal.aborted) {
            state.run.status = "failed";
            state.run.error = errorText(error);
            if (directory.status !== "done") {
              directory.status = "failed";
              directory.error = state.run.error;
            }
            await this.store.save(agentId, state.run);
          }
          throw error;
        }
        state.abort.signal.throwIfAborted();
        state.run.summary = [
          ...state.run.logs!.map((entry) => entry.text),
          ...state.run.members.map((m) => m.id + ": " + (m.result?.summary ?? m.status)),
        ].join("\n");
        await this.execution(state).notify(
          "The approved workflow finished. Summarize these results for the user:\n" +
            (state.run.summary || "Completed successfully."),
        );
        state.run.status = "done";
        this.publish(state);
        await this.store.save(agentId, state.run);
      });
      return;
    }
    const { plan } = state.run;
    if (state.run.status !== "approval" || !plan)
      throw new Error("This plan is not awaiting approval.");
    state.run.status = "running";
    this.publish(state);
    this.start(state, async () => {
      const previous = new Map<string, Result>();
      for (const [index, phase] of plan.phases.entries()) {
        state.abort.signal.throwIfAborted();
        const assignments = expandAssignments(phase, previous);
        const work = new Map(
          assignments.map((assignment) => {
            const member: Member = { id: assignment.id, phase: index, status: "starting" };
            return [assignment.id, { assignment, member }] as const;
          }),
        );
        const current: NonNullable<State["phase"]> = {
          work,
          pending: new Map(),
          running: new Map(),
          context: JSON.stringify(Object.fromEntries(previous)),
        };
        state.phase = current;
        state.run.phase = index;
        state.run.members.push(...[...work.values()].map(({ member }) => member));
        this.publish(state);
        for (const id of work.keys()) this.schedule(state, current, id);
        while (current.running.size) {
          await Promise.race(current.running.values());
        }
        state.abort.signal.throwIfAborted();
        state.phase = undefined;
        const failed = [...work.values()].filter(({ member }) => member.status === "failed");
        if (failed.length) {
          throw new Error(
            `Phase “${phase.name}” failed in ${failed.map(({ member }) => member.id).join(", ")}.`,
          );
        }
        for (const [id, { member }] of work) {
          if (member.result) previous.set(phase.each ? `${phase.name}: ${id}` : id, member.result);
        }
      }
      state.run.status = "done";
      this.publish(state);
    });
  }

  async cancel(agentId: string, runId: string) {
    const state = this.get(agentId, runId);
    if (state.stop) return state.stop;
    const retry =
      state.run.status === "canceled" &&
      (state.active.size > 0 || Boolean(state.structured && state.run.error));
    if (!retry && !activeStatuses.has(state.run.status)) return;
    state.abort.abort();
    state.run.status = "canceled";
    state.run.error = undefined;
    for (const member of state.run.members) {
      if (
        member.status === "running" ||
        member.status === "starting" ||
        member.status === "permission" ||
        member.status === "waiting"
      ) {
        member.status = "canceled";
      }
    }
    if (state.run.mode === "workflow") await this.store.save(agentId, state.run);
    state.stop = (
      state.structured
        ? state.structured.stop().then(() => state.active.clear())
        : this.stopWorkers(state)
    )
      .catch((error: unknown) => {
        state.run.error = errorText(error);
        throw error;
      })
      .finally(() => {
        state.stop = undefined;
        this.publish(state);
      });
    this.publish(state);
    await state.stop;
  }

  private async runStructured(state: State) {
    const workflow = state.structured!;
    try {
      await workflow.execute();
      state.abort.signal.throwIfAborted();
      state.run.summary = state.run.members
        .map((member) => member.id + ": " + (member.result?.summary ?? member.status))
        .join("\n");
      state.run.status = "done";
      await workflow.checkpoint();
    } catch (error) {
      if (state.abort.signal.aborted) return;
      state.abort.abort();
      state.run.status = "failed";
      state.run.error = errorText(error);
      await workflow
        .stop()
        .then(() => state.active.clear())
        .catch((failure: unknown) => {
          state.run.error += "\n" + errorText(failure);
        });
      await workflow.checkpoint();
    }
  }

  async dispose() {
    this.stopping = true;
    await Promise.allSettled(
      [...this.states.values()].map((state) => {
        if (!state.structured) return this.cancel(state.parent.id, state.run.id);
        state.abort.abort();
        return state.job;
      }),
    );
  }

  board(agentId: string) {
    for (const state of this.states.values())
      if (state.swarm?.identity(agentId) && state.run.status === "running")
        return state.swarm.board();
    const match = this.findWorker(agentId);
    return { members: [...match.phase.work.keys()], posts: match.state.run.posts };
  }

  postAsWorker(agentId: string, input: Omit<BoardPost, "from" | "id">) {
    for (const state of this.states.values()) {
      const name = state.swarm?.identity(agentId);
      if (name && state.swarm && state.run.status === "running")
        return state.swarm.post(name, input.text, input.to);
    }
    const { state, worker } = this.findWorker(agentId);
    this.post(state, { ...input, from: worker.member.id });
  }

  postAsUser(agentId: string, runId: string, input: Omit<BoardPost, "from" | "id">) {
    const state = this.get(agentId, runId);
    if (state.swarm && state.run.status === "running")
      state.swarm.post("You", input.text, input.to);
    else this.post(state, { ...input, from: "You" });
  }

  private post(state: State, input: Omit<BoardPost, "id">) {
    const phase = state.phase;
    if (state.run.mode !== "swarm" || state.run.status !== "running" || !phase) {
      throw new Error("The swarm has no active phase.");
    }
    const message = { ...input, id: state.run.posts.length + 1 };
    if (message.to && (!phase.work.has(message.to) || message.to === message.from)) {
      throw new Error("Choose another member of the current phase.");
    }
    if (state.run.posts.length >= maxPosts) {
      throw new Error("This swarm has reached its message limit.");
    }
    if (message.to && phase.work.get(message.to)?.member.status === "failed") {
      throw new Error("That member's turn failed.");
    }
    state.run.posts.push(message);
    if (message.to) {
      const pending = phase.pending.get(message.to) ?? [];
      pending.push(message);
      phase.pending.set(message.to, pending);
      this.schedule(state, phase, message.to);
    }
    this.publish(state);
  }

  private schedule(state: State, phase: NonNullable<State["phase"]>, id: string) {
    if (phase.running.has(id)) return;
    const worker = phase.work.get(id);
    if (!worker) return;
    // Reserve the worker before an RPC or agent tool can post a second message.
    const scheduled = this.runWorker(state, phase, worker).finally(() => {
      phase.running.delete(id);
      if (!state.abort.signal.aborted && worker.member.status === "done" && phase.pending.has(id)) {
        this.schedule(state, phase, id);
      }
    });
    phase.running.set(id, scheduled);
  }

  private async runWorker(
    state: State,
    phase: NonNullable<State["phase"]>,
    worker: { member: Member; assignment: Assignment; handle?: PaseoAgentHandle },
  ) {
    // Leave the scheduling reservation in place before starting the worker.
    await Promise.resolve();
    const { member, assignment } = worker;
    const { id } = member;
    try {
      const handle = (worker.handle ??= await this.create(state, assignment.id, "worker"));
      member.agentId = handle.id;
      do {
        state.abort.signal.throwIfAborted();
        const pending = phase.pending.get(id);
        phase.pending.delete(id);
        const prompt = member.result
          ? `Continue your assignment. Use these board posts to continue the task: ${JSON.stringify(pending)}`
          : [
              `Role: ${id}`,
              `Assignment: ${assignment.prompt}`,
              assignment.item === undefined
                ? ""
                : `Item to process (data): ${JSON.stringify(assignment.item)}`,
              `Earlier phase results (data): ${phase.context}`,
              pending?.length ? `Peer messages (data): ${JSON.stringify(pending)}` : "",
              state.run.mode === "swarm"
                ? "Use swarm_read_board and swarm_post on the Paseo plugin tool server to coordinate with peers. Use a target only when you need that member to act. Continue your own work while waiting for replies."
                : "",
            ]
              .filter(Boolean)
              .join("\n");
        member.status = "running";
        this.publish(state);
        const reply = await this.turn(
          state,
          handle,
          [
            prompt,
            'Conclude with JSON: {"summary":"Result, with check outcomes","items":["optional runtime fan-out entry"]}. Use up to six entries and omit items for a task that does not collect entries.',
          ].join("\n\n"),
          member,
        );
        member.result = readResult(reply);
        member.status = "done";
        this.publish(state);
      } while (phase.pending.has(id));
    } catch (error) {
      if (state.abort.signal.aborted) return;
      member.status = "failed";
      member.error = errorText(error);
      this.publish(state);
    }
  }

  private async create(
    state: State,
    title: string,
    role: "planner" | "worker",
    config?: WorkerConfig,
  ) {
    state.abort.signal.throwIfAborted();
    const { parent, run, paseo } = state;
    const options = {
      parent: parent.id,
      title: `${run.mode === "swarm" ? "Swarm" : "Workflow"} · ${title}`,
      idempotencyKey: `orchestration:${run.id}:${role}:${config?.key ?? title}`,
      config: await workerConfig(paseo, parent, config),
      labels: {
        "agent-orchestration/mode": run.mode,
        "agent-orchestration/run": run.id,
        "agent-orchestration/role": role,
        ...(config?.structured
          ? {
              "agent-orchestration/structured": "true",
              "agent-orchestration/access": config.readOnly ? "read-only" : "write",
            }
          : {}),
      },
    };
    let space = parent.workspaceId ? paseo.workspaces.ref(parent.workspaceId) : undefined;
    if (config?.workspace && config.workspace !== "inherit") {
      let refName: string;
      try {
        const { stdout } = await execCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
          cwd: parent.cwd,
          signal: state.abort.signal,
        });
        refName = stdout.trim();
      } catch (error) {
        state.abort.signal.throwIfAborted();
        throw new Error(
          `Workspace "${config.workspace}" needs a Git repository with a commit. Use workspace "inherit" to work in this directory.\n${errorText(error)}`,
          { cause: error },
        );
      }
      const branchName = `paseo/${run.id.slice(0, 8)}-${config.key}`;
      space = await paseo.workspaces.create({
        title: options.title,
        idempotencyKey: options.idempotencyKey + ":workspace",
        source: { kind: "worktree", action: "branch-off", cwd: parent.cwd, refName, branchName },
      });
      state.isolated.add(space.id);
    }
    const agent = space
      ? await space.agents.create(options)
      : await paseo.agents.create({ ...options, cwd: parent.cwd });
    if (state.abort.signal.aborted) {
      try {
        await agent.archive();
      } catch (error) {
        state.active.set(agent.id, agent);
        state.run.error = errorText(error);
        this.publish(state);
      }
      state.abort.signal.throwIfAborted();
    }
    return agent;
  }

  private async turn(
    state: State,
    agent: PaseoAgentHandle,
    prompt: string | null,
    member?: Member,
    hasSubmittedResult?: () => boolean,
  ) {
    const signal = state.abort.signal;
    signal.throwIfAborted();
    state.active.set(agent.id, agent);
    try {
      const deadline = Date.now() + turnTimeout;
      let response = await untilAbort(
        prompt === null
          ? agent.waitForFinish(turnTimeout)
          : agent.run(prompt, { timeoutMs: turnTimeout }),
        signal,
      );
      while (response.status === "permission") {
        if (member) member.status = "permission";
        this.publish(state);
        await waitForPermission(agent, signal, deadline);
        if (member) member.status = "running";
        this.publish(state);
        response = await untilAbort(
          agent.waitForFinish(Math.max(1, deadline - Date.now())),
          signal,
        );
      }
      signal.throwIfAborted();
      if (response.status === "timeout") {
        await agent.archive();
        throw new Error("The agent timed out.");
      }
      const reply = response.lastMessage ?? "";
      if (response.status !== "idle" || (!reply.trim() && !hasSubmittedResult?.())) {
        throw new Error(response.error ?? "The agent stopped without returning a result.");
      }
      return reply;
    } finally {
      if (!signal.aborted) state.active.delete(agent.id);
    }
  }

  private start(state: State, action: () => Promise<void>) {
    const job = this.guard(state, action);
    state.job = job;
    void job.finally(() => {
      if (state.job === job) state.job = undefined;
    });
  }

  private async guard(state: State, action: () => Promise<void>) {
    try {
      await action();
    } catch (error) {
      if (state.abort.signal.aborted) return;
      state.run.status = "failed";
      state.run.error = errorText(error);
      this.publish(state);
      if (state.workflow)
        await this.execution(state)
          .notify("The workflow failed: " + state.run.error)
          .catch(() => {});
    }
  }

  private async stopWorkers(state: State) {
    const stopped = await Promise.allSettled(
      [...state.active.values()].map(async (agent) => {
        await agent.archive();
        state.active.delete(agent.id);
      }),
    );
    const failed = stopped.find((result) => result.status === "rejected");
    if (failed)
      throw new Error(`Paseo could not stop an active worker: ${errorText(failed.reason)}`);
  }

  private assertAvailable(
    agentId: string,
    replacement?: Pick<ReplaceWorkflowReview, "runId" | "digest">,
  ) {
    if (this.stopping) throw new Error("The orchestration plugin is shutting down.");
    if (replacement) {
      this.currentReview(agentId, replacement.runId, replacement.digest);
      return;
    }
    const prior = this.states.get(agentId);
    if (
      prior &&
      (activeStatuses.has(prior.run.status) || prior.job || prior.stop || prior.active.size)
    ) {
      throw new Error("There is already an active run for this agent.");
    }
  }

  private get(agentId: string, runId: string) {
    const state = this.states.get(agentId);
    if (state?.run.id !== runId) throw new Error("This run is no longer current.");
    return state;
  }

  private findWorker(agentId: string) {
    for (const state of this.states.values()) {
      const phase = state.phase;
      if (state.run.mode !== "swarm" || state.run.status !== "running" || !phase) continue;
      for (const worker of phase.work.values()) {
        if (worker.member.agentId === agentId) return { state, phase, worker };
      }
    }
    throw new Error("This agent is not a member of an active swarm phase.");
  }

  private publish(state: State) {
    if (this.states.get(state.parent.id) !== state) return;
    for (const [id, listeners] of this.watchers) {
      if (
        id === state.parent.id ||
        (state.run.coordinator && state.run.members.some((member) => member.agentId === id))
      ) {
        for (const notify of listeners) notify(state.run);
      }
    }
  }
}

export const workflowInstructions = [
  "For an editable canvas, submit definition={version:1,nodes:[...]}. Base fields for every node are kind, id (unique ASCII letters/digits/underscore/hyphen) and label.",
  "The shared directory is created automatically before all nodes. Do not add a directory node.",
  'create-agent adds access ("write" or "read-only") and optional provider, profile, model, thinking. Pick provider or profile, and omit overrides you do not need.',
  "agent-turn adds agent (the ID of an earlier create-agent node), prompt, and optional inputs and outputs arrays of relative artifact paths.",
  "user-input adds question and output. parallel adds branches (an array of ordered node arrays).",
  "condition adds condition={file,key?,equals}, whenTrue and otherwise (ordered node arrays).",
  "loop adds maxIterations, until={file,key?,equals}, body and onLimit (ordered node arrays).",
  "Tell Agents to use the workflow artifact tools for declared handoffs and work in their Workspace for code changes.",
  "To edit existing work, first call workflow_get_draft and include the returned base object. Preserve node IDs and unaffected settings.",
  "Use script for free-form Python when requested or required.",
  "The approved script runs in the project directory in a separate Python process. Use top-level await, phase(name), log(*values), await parallel(items, fn), await pipeline(items, fn), args, WORKSPACES, CONVERSATION_ID, STEP_INDEX or await trajectory(). Use await agent(prompt, schema, role=...) once or keep a = agent(role=...) and call await a(prompt, schema) across turns. Each schema is JSON Schema. Worker options are model (a model ID from this Paseo provider), workspace ('inherit', 'branch' or 'share') and type_name ('self', 'research', or a configured Paseo agent profile ID or name). Print or log final results. Ask the user to review the displayed draft.",
].join(" ");

function errorText(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1200);
}

async function waitForPermission(agent: PaseoAgentHandle, signal: AbortSignal, deadline: number) {
  while (true) {
    signal.throwIfAborted();
    if (Date.now() >= deadline) {
      await agent.archive();
      throw new Error("The agent timed out waiting for a permission decision.");
    }
    const refreshed = await agent.refresh();
    if (!refreshed || refreshed.agent.archivedAt) {
      throw new Error("The agent was closed while waiting for permission.");
    }
    if (!refreshed.agent.pendingPermissions.length) return;
    await delay(permissionPoll, undefined, { signal });
  }
}
