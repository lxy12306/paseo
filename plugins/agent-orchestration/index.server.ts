import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  answerInput,
  approve,
  cancel,
  deleteSharedDirectory,
  diagnoseWorkflow,
  retryWorkflowWithAi,
  retryOptimization,
  retryVersionPublication,
  listArtifacts,
  listWorkflowFiles,
  listWorkflowHistory,
  openWorkflow,
  readArtifact,
  rerunWorkflow,
  reviseWorkflow,
  requestWorkflowEdit,
  writeArtifact,
  inspect,
  listRuns,
  configureAutoApproval,
  revokeAutoApproval,
  retryDraftSnapshot,
  launch,
  observeRun,
  observeWorkspaceWorkflows,
  postInput,
  prepare,
  save,
  sendPost,
  swarmMember,
  swarmBudget,
  swarmEvidence,
  swarmReadBoardInput,
  listPolicies,
  getPolicy,
  savePolicy,
  deletePolicy,
  providerUsage,
  setBudget,
  readWorkflowManagement,
  readWorkflowHistoryPage,
  readWorkflowDocument,
  openWorkflowDocument,
  readWorkflowManagementState,
  writeWorkflowManagementState,
  setWorkflowFavorite,
  previewWorkflowFileAction,
  applyWorkflowFileAction,
  observeWorkflowManagement,
} from "./shared/contracts.js";
import { Orchestration, workflowInstructions } from "./server/runner.js";
import { canonicalWorkspace, piWorkspaceSandbox } from "./server/execution.js";
import { workflowWorkerTools } from "./server/worker-config.js";
import { artifactPath, workflowDefinition, workflowSource } from "./shared/workflow-definition.js";

function runListEntries(runs: Awaited<ReturnType<Orchestration["listRuns"]>>) {
  const entries = [];
  for (const { run: _run, ...entry } of runs) entries.push(entry);
  return entries;
}

export default function contribute(server: PluginServerContext) {
  const orchestration = new Orchestration(server.dataDirectory);
  server.onReady?.((paseo) => orchestration.restoreBunnyRequests(paseo));
  server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    if (agent.metadata["bunny.workflowRequest"])
      await orchestration.acceptBunnyRequest(agent.id, paseo);
  });

  const readBoard = defineAgentTool({
    name: "swarm_read_board",
    description:
      "Read the shared swarm board, briefs, reviews and current roster. Use sinceSeq/limit to page large boards.",
    input: swarmReadBoardInput,
    execute(input, { agent }) {
      const board = orchestration.board(agent.id, input);
      return { text: JSON.stringify(board) };
    },
  });
  const post = defineAgentTool({
    name: "swarm_post",
    description:
      "Post to the public swarm board. Address @name, @group, @coordinator or @all to wake recipients. Explicit recipients go in to.",
    input: postInput,
    execute(input, { agent }) {
      orchestration.postAsWorker(agent.id, input);
      return { text: "Posted to the board." };
    },
  });

  const startSwarm = defineAgentTool({
    name: "swarm_start",
    description:
      "Become the coordinator of a live swarm for the user's task. Then add named workers. Verifiers and an idle monitor are automatic. Pass policy as a saved policy ID or name to apply a master/worker policy.",
    input: z.object({ task: z.string().min(1), policy: z.string().min(1).optional() }),
    async execute({ task, policy }, { paseo, agent }) {
      const resolved = policy ? await orchestration.resolvePolicy(policy) : undefined;
      if (policy && !resolved) throw new Error(`Swarm policy "${policy}" was not found.`);
      await orchestration.launch(
        agent.id,
        { mode: "swarm", request: task, policyId: resolved?.id },
        paseo,
        true,
      );
      return { text: "Swarm ready. Use swarm_add to assign the work." };
    },
  });
  const add = defineAgentTool({
    name: "swarm_add",
    description:
      "Coordinator: add a named worker or verifier with a brief. To use another agent provider, pass provider (for example pi) or a saved Paseo agent profile name or ID as profile. Pass model to pick a model ID from that provider, or omit it to use the provider default or profile model. With no provider or profile, inherit the coordinator's provider and model. Omit workspace for read-only tasks and plain directories. Use workspace branch for overlapping edits in a committed Git repository. Pass idempotencyKey to make retries safe.",
    input: swarmMember,
    async execute(input, { agent }) {
      const { swarm } = orchestration.swarmFor(agent.id, true);
      const board = swarm.add(input);
      await swarm.flush();
      return { text: JSON.stringify(board) };
    },
  });
  const remove = defineAgentTool({
    name: "swarm_remove",
    description: "Coordinator: retire a member. Land or preserve its changes first.",
    input: z.object({ name: z.string() }),
    async execute({ name }, { agent }) {
      await orchestration.swarmFor(agent.id, true).swarm.remove(name);
      return { text: "Member retired." };
    },
  });
  const model = defineAgentTool({
    name: "swarm_model",
    description:
      "Coordinator: switch a waiting member to another model within that member's provider and keep its conversation.",
    input: z.object({ name: z.string(), model: z.string().min(1) }),
    async execute(input, { agent }) {
      await orchestration.swarmFor(agent.id, true).swarm.setModel(input.name, input.model);
      return { text: "Model changed." };
    },
  });
  const review = defineAgentTool({
    name: "swarm_review",
    description:
      "Verifier: report whether the current work passed independent review and testing. Include structured evidence (checks, diffRef, commitRef, ciRef) when possible; policies can require it. Send required fixes to their authors with swarm_post.",
    input: z.object({
      approved: z.boolean(),
      details: z.string().min(1),
      evidence: swarmEvidence.optional(),
    }),
    async execute({ approved, details, evidence }, { agent }) {
      const { swarm, name } = orchestration.swarmFor(agent.id);
      swarm.review(name, approved, details, evidence);
      await swarm.flush();
      return { text: "Review recorded." };
    },
  });
  const finish = defineAgentTool({
    name: "swarm_finish",
    description:
      "Coordinator: sign off after independent verification, or report why the swarm could not complete the task.",
    input: z.object({ summary: z.string().min(1), success: z.boolean().optional() }),
    async execute(input, { agent }) {
      await orchestration.finishSwarm(agent.id, input.summary, input.success);
      return { text: "Report the outcome to the user in this conversation." };
    },
  });
  const budgetTool = defineAgentTool({
    name: "swarm_budget",
    description:
      "Coordinator: replace the live swarm budget. Raising the budget resumes paused work.",
    input: z.object({ budget: swarmBudget }),
    async execute({ budget }, { agent }) {
      const run = orchestration.inspect(agent.id);
      if (!run) throw new Error("No swarm run is available.");
      await orchestration.setSwarmBudget(agent.id, run.id, budget);
      return { text: "Swarm budget updated." };
    },
  });
  const draft = defineAgentTool({
    name: "workflow_get_draft",
    description:
      "Read the latest workflow in this conversation, including manual edits, the Python source and the base version required when proposing a revision.",
    input: z.object({}),
    async execute(_input, { agent, paseo }) {
      await orchestration.restore(paseo);
      return { text: JSON.stringify(orchestration.workflowDraft(agent.id)) };
    },
  });
  const propose = defineAgentTool({
    name: "workflow_propose",
    description:
      "Create or edit a workflow draft for user review. Supply a structured definition or free-form Python source. " +
      workflowInstructions,
    input: z.object({
      task: z.string().min(1),
      definition: z
        .object({
          version: z.literal(1),
          autoOptimize: z.boolean().optional(),
          nodes: z.array(z.record(z.string(), z.json())),
        })
        .optional(),
      script: z.string().min(1).max(256000).optional(),
      base: z.object({ runId: z.string(), digest: z.string() }).optional(),
      args: z.record(z.string(), z.json()).optional(),
    }),
    async execute({ task, script, definition, base, args }, { agent, paseo }) {
      if (Boolean(script) === Boolean(definition))
        throw new Error("Provide either a workflow definition or Python source.");
      const source = definition ? workflowSource(workflowDefinition.parse(definition)) : script!;
      await orchestration.restore(paseo);
      await orchestration.submitAgentWorkflow(
        agent.id,
        { task, script: source, args, base },
        paseo,
      );
      return { text: "Draft saved for review in Orchestration." };
    },
  });
  const runFile = defineAgentTool({
    name: "workflow_run_file",
    description:
      "Load a saved project Python workflow, show its exact contents and request user approval.",
    input: z.object({ path: z.string().min(1), args: z.record(z.string(), z.json()).optional() }),
    async execute(input, { agent, paseo }) {
      await orchestration.launch(
        agent.id,
        { mode: "workflow", request: 'Run "' + input.path + '"', args: input.args },
        paseo,
        true,
      );
      return { text: "Script ready for user approval." };
    },
  });
  const result = defineAgentTool({
    name: workflowWorkerTools.finish,
    description:
      "Submit this turn's JSON result against the schema supplied by the workflow. Correct validation errors and resubmit.",
    input: z.object({ value: z.json() }),
    async execute({ value }, { agent, signal }) {
      await orchestration.workflowResult(agent.id, value, agent.turnId, signal);
      return { text: "Result accepted. End this turn." };
    },
  });
  const readShared = defineAgentTool({
    name: workflowWorkerTools.read,
    description: "Read a metadata artifact in this workflow's shared directory.",
    input: z.object({ path: artifactPath }),
    async execute({ path }, { agent }) {
      return { text: await orchestration.readArtifact(agent.id, path) };
    },
  });
  const writeShared = defineAgentTool({
    name: workflowWorkerTools.write,
    description: "Publish metadata to this workflow's shared directory. Use relative paths.",
    input: z.object({ path: artifactPath, contents: z.string().max(1_000_000) }),
    async execute({ path, contents }, { agent, signal }) {
      await orchestration.writeArtifact(agent.id, path, contents, { turnId: agent.turnId, signal });
      return { text: "Artifact saved." };
    },
  });
  server.addHook("agent.open.before", async ({ request }) => {
    if (request.reason === "import" || request.purpose === "history") return request;
    const child = request.labels["agent-orchestration/role"];
    if (child === "planner") return request;
    let tools = [
      startSwarm,
      readBoard,
      post,
      add,
      remove,
      model,
      finish,
      budgetTool,
      draft,
      propose,
      runFile,
    ];
    if (child === "optimizer") tools = [result, readShared];
    else if (child === "worker")
      tools =
        request.labels["agent-orchestration/mode"] === "swarm"
          ? [readBoard, post, review]
          : [result, readShared, writeShared];
    let env = request.env;
    let wrap = request.wrap;
    if (
      (request.labels["agent-orchestration/structured"] === "true" || child === "optimizer") &&
      request.provider === "pi"
    ) {
      env = {
        ...env,
        PASEO_WORKFLOW_PROCESS_FILE: await orchestration.agentProcessFile(request.agentId),
      };
      if (request.labels["agent-orchestration/access"] === "read-only" && piWorkspaceSandbox) {
        if (wrap) throw new Error("This Pi Agent already has a launch wrapper.");
        const workspace = await canonicalWorkspace(request.cwd);
        const profile =
          "(version 1) (allow default) (deny file-write* (subpath " +
          JSON.stringify(workspace) +
          "))";
        wrap = ["/usr/bin/sandbox-exec", "-p", profile];
      }
    }
    return { ...request, env, wrap, tools: [...request.tools, ...tools] };
  });
  server.addHook("agent.archive.after", async ({ agent }) => orchestration.stopParent(agent.id));
  server.addHook("agent.turn.after", async ({ agent, outcome, turnId }) => {
    if (outcome.kind === "canceled") await orchestration.stopParent(agent.id, turnId);
    else
      await orchestration.parentTurnEnded(
        agent.id,
        turnId,
        outcome.kind === "failed" ? outcome.error : undefined,
      );
  });
  server.handle(listPolicies, async () => ({
    policies: await orchestration.listPolicies(),
  }));
  server.handle(getPolicy, async ({ id }) => ({
    policy: (await orchestration.getPolicy(id)) ?? null,
  }));
  server.handle(savePolicy, async ({ policy, expectedRevision }) => ({
    policy: await orchestration.savePolicy(policy, expectedRevision),
  }));
  server.handle(deletePolicy, async ({ id, expectedRevision }) => {
    await orchestration.deletePolicy(id, expectedRevision);
    return {};
  });
  server.handle(providerUsage, (_input, { paseo }) => orchestration.providerUsage(paseo));
  server.handle(setBudget, async ({ agentId, runId, budget: nextBudget }) => {
    await orchestration.setSwarmBudget(agentId, runId, nextBudget);
    return {};
  });
  server.handle(launch, async ({ agentId, ...input }, { paseo }) => {
    await orchestration.launch(agentId, input, paseo);
    return {};
  });
  server.handle(inspect, async ({ agentId, runId }, { paseo }) => {
    await orchestration.restore(paseo);
    return { run: orchestration.inspect(agentId, runId) };
  });
  server.handle(listRuns, async ({ agentId }) => ({
    runs: (await orchestration.listRuns(agentId)).map(({ run: _run, ...entry }) => entry),
  }));
  server.handle(configureAutoApproval, async ({ agentId, runId, ...input }) =>
    orchestration.configureAutoApproval(agentId, runId, input),
  );
  server.handle(revokeAutoApproval, async ({ agentId, runId }) =>
    orchestration.revokeAutoApproval(agentId, runId),
  );
  server.handle(retryDraftSnapshot, async ({ agentId, runId }) =>
    orchestration.retryDraftSnapshot(agentId, runId),
  );
  server.handle(reviseWorkflow, async ({ agentId, runId, digest, script }) => {
    await orchestration.revise(agentId, runId, digest, script);
    return {};
  });
  server.handle(requestWorkflowEdit, async ({ agentId, ...request }) => {
    await orchestration.requestEdit(agentId, request);
    return {};
  });
  server.handle(diagnoseWorkflow, async ({ agentId, runId }, { paseo }) => {
    await orchestration.restore(paseo);
    await orchestration.diagnoseFailure(agentId, runId);
    return {};
  });
  server.handle(retryWorkflowWithAi, async ({ agentId, runId, skipDiagnosis }, { paseo }) => {
    await orchestration.restore(paseo);
    await orchestration.retryWithAi(agentId, runId, { skipDiagnosis });
    return {};
  });
  server.handle(retryOptimization, async ({ agentId, runId }, { paseo }) => {
    await orchestration.restore(paseo);
    await orchestration.retryOptimization(agentId, runId);
    return {};
  });
  server.handle(
    retryVersionPublication,
    async ({ agentId, runId, destinationDirectory, originalSourceOnly }, { paseo }) => {
      await orchestration.restore(paseo);
      await orchestration.retryVersionPublication(
        agentId,
        runId,
        destinationDirectory,
        originalSourceOnly,
      );
      return {};
    },
  );
  server.handle(answerInput, async ({ agentId, runId, node, answer, revisions }) => {
    await orchestration.answer(agentId, runId, node, answer, revisions);
    return {};
  });
  server.handle(readWorkflowManagement, ({ agentId }, { paseo }) =>
    orchestration.workflowManagement(agentId, paseo),
  );
  server.handle(readWorkflowHistoryPage, ({ agentId, templateKey, cursor, limit }, { paseo }) =>
    orchestration.workflowHistoryPageManaged(agentId, paseo, { templateKey, cursor, limit }),
  );
  server.handle(readWorkflowDocument, ({ agentId, source, documentId }, { paseo }) =>
    orchestration.readManagedWorkflowDocument(agentId, source, documentId, paseo),
  );
  server.handle(
    openWorkflowDocument,
    ({ agentId, source, documentId, expectedRevision }, { paseo }) =>
      orchestration.openManagedWorkflowDocument(
        agentId,
        source,
        documentId,
        paseo,
        expectedRevision,
      ),
  );
  server.handle(readWorkflowManagementState, async ({ agentId }, { paseo }) => ({
    state: await orchestration.readWorkflowManagementState(agentId, paseo),
  }));
  server.handle(writeWorkflowManagementState, async ({ agentId, ...input }, { paseo }) => ({
    state: await orchestration.writeWorkflowManagementState(agentId, paseo, input),
  }));
  server.handle(setWorkflowFavorite, async ({ agentId, ...input }, { paseo }) => ({
    state: await orchestration.setWorkflowFavoriteManaged(agentId, paseo, input),
  }));
  server.handle(previewWorkflowFileAction, ({ agentId, ...input }, { paseo }) =>
    orchestration.previewManagedWorkflowFile(agentId, paseo, input),
  );
  server.handle(applyWorkflowFileAction, ({ agentId, ...input }, { paseo }) =>
    orchestration.applyManagedWorkflowFile(agentId, paseo, input),
  );
  server.handle(observeWorkflowManagement, ({ agentId }, { push, signal, paseo }) => {
    if (signal.aborted) return;
    let pending = false;
    let queued = false;
    const send = () => {
      if (signal.aborted) return;
      if (pending) {
        queued = true;
        return;
      }
      pending = true;
      void (async () => {
        try {
          const snapshot = await orchestration.managementSnapshot(agentId, paseo);
          if (signal.aborted) return;
          await push({
            workspaceId: snapshot.workspaceId,
            revision: snapshot.revision,
            documents: snapshot.documents,
            counts: snapshot.counts,
          });
        } catch {
          // Release the in-flight marker; a queued trigger retries once with a fresh snapshot.
        } finally {
          pending = false;
          if (queued && !signal.aborted) {
            queued = false;
            send();
          } else queued = false;
        }
      })();
    };
    orchestration.observeManagement(agentId, send, signal);
    void orchestration.restore(paseo).then(send, send);
    return undefined;
  });
  server.handle(listWorkflowFiles, ({ agentId, directory, sourceDirectory }, { paseo }) =>
    orchestration.workflowFiles(agentId, directory, paseo, sourceDirectory),
  );
  server.handle(listWorkflowHistory, async ({ agentId }) => ({
    workflows: await orchestration.workflowHistory(agentId),
  }));
  server.handle(openWorkflow, async ({ agentId, source, review: pendingReview }, { paseo }) => {
    await orchestration.openWorkflow(agentId, source, pendingReview, paseo);
    return {};
  });
  server.handle(rerunWorkflow, async ({ agentId, runId, ...options }, { paseo }) => {
    await orchestration.rerunWorkflow(agentId, runId, paseo, options);
    return {};
  });
  server.handle(listArtifacts, async ({ agentId, runId }) =>
    orchestration.artifacts(agentId, runId),
  );
  server.handle(deleteSharedDirectory, async ({ agentId, runId, confirmation }) => {
    await orchestration.deleteSharedDirectory(agentId, runId, confirmation);
    return {};
  });
  server.handle(readArtifact, ({ agentId, runId, path }) =>
    orchestration.readVersionedArtifact(agentId, path, runId),
  );
  server.handle(writeArtifact, ({ agentId, runId, path, contents, expectedRevision }) =>
    orchestration.writeVersionedArtifact(agentId, path, contents, runId, expectedRevision),
  );
  server.handle(save, async ({ agentId, runId, digest, path, destinationDirectory }) => ({
    path: await orchestration.save(agentId, runId, digest, path, destinationDirectory),
  }));
  server.handle(prepare, async ({ agentId, mode, request }, { paseo }) => {
    await orchestration.prepare(agentId, mode, request, paseo);
    return {};
  });
  server.handle(approve, async ({ agentId, runId, digest, ...options }) => {
    await orchestration.approve(agentId, runId, digest, options);
    return {};
  });
  server.handle(cancel, async ({ agentId, runId, waitingNode, retryId }) => {
    if (waitingNode) await orchestration.rejectInput(agentId, runId, waitingNode);
    else await orchestration.cancel(agentId, runId, retryId);
    return {};
  });
  server.handle(sendPost, ({ agentId, runId, ...message }) => {
    orchestration.postAsUser(agentId, runId, message);
    return {};
  });
  server.handle(observeRun, async ({ agentId, runId, allRuns }, { push, signal, paseo }) => {
    if (signal.aborted) return;
    try {
      await orchestration.restore(paseo);
    } catch (error) {
      console.error("Could not restore workflow observations", error);
    }
    if (signal.aborted) return;
    const lifetime = new AbortController();
    const active = AbortSignal.any([signal, lifetime.signal]);
    orchestration.observe(
      agentId,
      (run) => {
        void orchestration
          .listRuns(agentId)
          .then(
            (runs) => ({ run, runs: runListEntries(runs) }),
            () => ({ run }),
          )
          .then((event) => (active.aborted ? undefined : push(event)))
          .catch(() => {});
      },
      active,
      runId,
      allRuns,
    );
    return () => lifetime.abort();
  });

  server.handle(observeWorkspaceWorkflows, (_input, { push, paseo }) => {
    const stop = orchestration.observeWorkspaceIndicators((indicators) => {
      const workspaces: Record<string, "running" | "failed"> = Object.create(null);
      const waiting: Record<string, "input" | "approval"> = Object.create(null);
      for (const [id, indicator] of Object.entries(indicators)) {
        if (indicator === "approval" || indicator === "input") waiting[id] = indicator;
        else workspaces[id] = indicator;
      }
      void push({ workspaces, waiting }).catch(() => {});
    });
    void orchestration.restore(paseo).catch((error) => {
      console.error("Could not restore workflow indicators", error);
    });
    return stop;
  });

  return () => orchestration.dispose();
}
