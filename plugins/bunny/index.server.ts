import { homedir } from "node:os";
import path from "node:path";
import {
  defineAgentTool,
  type PluginHookAgent,
  type PluginServerContext,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { ContextConflictError, Ledger } from "./server/ledger.js";
import { coordinatorPrompt, rolePrompt } from "./server/prompts.js";
import { BunnyService } from "./server/service.js";
import {
  ackAttention,
  cancelDecision,
  cleanupAssignments,
  bindWorkflow,
  deleteAssignment,
  retryBriefRefresh,
  createAssignment,
  createDecision,
  createSpace,
  createWorkspace,
  decisionKind,
  decisionOption,
  decisionParseStatus,
  decisionRisk,
  decisionStatus,
  enableBunny,
  expireDecision,
  isBunnyChild,
  isOpen,
  listAttention,
  listDecisions,
  newSegment,
  respondDecision,
  retryAssignment,
  reviewBatchRpc,
  role,
  setLongTask,
  spaceStatus,
  updateSpace,
  watchBunny,
  workspaceRequest,
  writeContext,
} from "./shared/contracts.js";

function workspaceOf(agent: { workspaceId: string | null }) {
  if (!agent.workspaceId) throw new Error("Bunny needs a workspace.");
  return agent.workspaceId;
}

function boundAssignment(agent: PluginHookAgent, requested?: string) {
  const bound = agent.metadata["bunny.assignment"];
  const assignmentId = typeof bound === "string" ? bound : requested;
  if (!assignmentId) throw new Error("Missing assignment id.");
  if (typeof bound === "string" && requested && requested !== bound) {
    throw new Error("This agent is bound to a different assignment.");
  }
  return assignmentId;
}

function assignmentEvent(agent: PluginHookAgent) {
  const assignmentId = agent.metadata["bunny.assignment"];
  if (typeof assignmentId !== "string") return null;
  const raw = agent.metadata["bunny.attempt"];
  const attempt = typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 0;
  return { assignmentId, attempt };
}

function text(value: unknown) {
  return { text: JSON.stringify(value) };
}

export default function contribute(server: PluginServerContext) {
  const directory = server.dataDirectory ?? path.join(homedir(), ".paseo", "plugin-data", "bunny");
  const service = new BunnyService(new Ledger(path.join(directory, "ledger.json")));
  server.onReady?.((paseo) => {
    void service
      .recoverBriefRefreshes(paseo)
      .then(() => service.settle(paseo))
      .catch((error) => console.error("Could not settle Bunny assignments", error));
  });

  const listWorkspaces = defineAgentTool({
    name: "bunny_workspace_list",
    description:
      "List every workspace this chief can manage, including ones this conversation is not open in. Use an id as workspaceId when creating a space there.",
    input: z.object({}),
    async execute(_input, { paseo }) {
      const fleet = await service.fleet(paseo);
      return text(
        fleet.workspaces.map((workspace) => ({
          id: workspace.id,
          name: workspace.name,
          directory: workspace.directory,
          spaces: workspace.spaces.length,
          openAssignments: workspace.assignments.filter(isOpen).length,
        })),
      );
    },
  });
  const makeWorkspace = defineAgentTool({
    name: "bunny_workspace_create",
    description:
      "Create a new Paseo workspace when the user asks for one. Generate a unique requestId for each new workspace and reuse it on retries with the same inputs. Omit directory for a fresh empty workspace, or pass an existing absolute directory on this host. Pass worktree { workspaceId, action, refName?, branchName?, worktreeSlug? } to cut a worktree from an existing workspace; do not pass both directory and worktree. Use the returned workspaceId with bunny_space_create to add a 事项 there. Never fall back to the current workspace if creation fails.",
    input: workspaceRequest,
    async execute({ requestId, ...options }, { agent, paseo, signal }) {
      return text(await service.createWorkspace(paseo, agent.id, options, requestId, signal));
    },
  });
  const listSpaces = defineAgentTool({
    name: "bunny_space_list",
    description:
      "List Bunny spaces across workspaces. Each space includes workspaceId. Pass workspaceId to limit the list. Briefs are previews; read one with bunny_space_context_read.",
    input: z.object({ workspaceId: z.string().min(1).optional() }),
    async execute({ workspaceId }, { paseo }) {
      const fleet = await service.fleet(paseo);
      const workspaces = workspaceId
        ? fleet.workspaces.filter((workspace) => workspace.id === workspaceId)
        : fleet.workspaces;
      return text({
        workspaces: workspaces.map((workspace) => ({
          id: workspace.id,
          name: workspace.name,
          segment: workspace.segment,
          spaces: workspace.spaces.map((item) => ({
            id: item.id,
            workspaceId: workspace.id,
            name: item.name,
            goal: item.goal,
            projects: item.projects,
            status: item.status,
            revision: item.revision,
            contextPreview: item.context.slice(0, 200),
            workerProvider: item.workerProvider,
            workerModel: item.workerModel,
            longTaskId: item.longTaskId,
            openAssignments: workspace.assignments.filter(
              (task) => task.spaceId === item.id && isOpen(task),
            ).length,
          })),
        })),
      });
    },
  });
  const getSpace = defineAgentTool({
    name: "bunny_space_get",
    description:
      "Read one Bunny space, including its goal, projects, worker model, and brief revision.",
    input: z.object({ spaceId: z.string().min(1) }),
    async execute({ spaceId }) {
      const located = await service.locate(spaceId);
      const { context: _context, ...rest } = located.space;
      return text({ ...rest, workspaceId: located.workspaceId });
    },
  });
  const makeSpace = defineAgentTool({
    name: "bunny_space_create",
    description:
      "Create a Bunny space (事项) with a name, a goal, and the projects it touches. Pass workspaceId from bunny_workspace_list to put it in another workspace. Omit workspaceId to use this conversation's workspace. Generate a unique requestId for each new space and reuse it on retries with the same inputs.",
    input: z.object({
      workspaceId: z.string().min(1).optional(),
      name: z.string().trim().min(1).max(80),
      goal: z.string().trim().min(1).max(2000),
      projects: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
      requestId: z.string().trim().min(1).max(128).optional(),
    }),
    async execute(input, { agent, paseo }) {
      const { workspaceId, ...space } = input;
      return text(await service.createSpace(paseo, workspaceId ?? workspaceOf(agent), space));
    },
  });
  const changeSpace = defineAgentTool({
    name: "bunny_space_update",
    description:
      "Change a space's name, goal, projects, or status. Use done to complete it and active to reopen it.",
    input: z.object({
      spaceId: z.string().min(1),
      status: spaceStatus.optional(),
      name: z.string().trim().min(1).max(80).optional(),
      goal: z.string().trim().min(1).max(2000).optional(),
      projects: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
    }),
    async execute(input, { paseo }) {
      const { spaceId, ...patch } = input;
      const located = await service.locate(spaceId);
      await service.workspaceDirectory(paseo, located.workspaceId);
      return text(await service.updateSpace(located.workspaceId, spaceId, patch));
    },
  });
  const readContext = defineAgentTool({
    name: "bunny_space_context_read",
    description:
      "Read a Bunny space brief and its revision. The revision is required to write the brief back.",
    input: z.object({ spaceId: z.string().min(1) }),
    async execute({ spaceId }, { paseo }) {
      const located = await service.locate(spaceId);
      return text(await service.readContext(paseo, located.workspaceId, spaceId));
    },
  });
  const saveContext = defineAgentTool({
    name: "bunny_space_context_write",
    description:
      "Replace a Bunny space brief. Pass the revision from the latest bunny_space_context_read. A stale revision returns SPACE_CONTEXT_CONFLICT and the current brief.",
    input: z.object({
      spaceId: z.string().min(1),
      revision: z.number().int(),
      context: z.string().max(100_000),
    }),
    async execute({ spaceId, revision, context }, { paseo }) {
      try {
        const located = await service.locate(spaceId);
        await service.workspaceDirectory(paseo, located.workspaceId);
        const saved = await service.writeContext(located.workspaceId, spaceId, revision, context);
        return text({ revision: saved.revision });
      } catch (error) {
        if (error instanceof ContextConflictError) return { text: error.message, isError: true };
        throw error;
      }
    },
  });
  const models = defineAgentTool({
    name: "bunny_model_list",
    description:
      "List selectable models for a provider. Omit provider to use this chief's provider.",
    input: z.object({ provider: z.string().trim().min(1).optional() }),
    async execute({ provider }, { agent, paseo }) {
      return text(await service.models(paseo, provider ?? agent.provider, agent.cwd));
    },
  });
  const setModel = defineAgentTool({
    name: "bunny_model_set",
    description:
      'Set the model later assignments in a space run on. Pass model "inherit" to clear it and use the chief\'s model again.',
    input: z.object({
      spaceId: z.string().min(1),
      provider: z.string().trim().min(1).optional(),
      model: z.string().trim().min(1),
    }),
    async execute(input, { agent, paseo }) {
      const located = await service.locate(input.spaceId);
      const cwd = await service.workspaceDirectory(paseo, located.workspaceId);
      return text(
        await service.setWorkerModel(
          located.workspaceId,
          input.spaceId,
          { provider: input.provider, model: input.model },
          cwd,
          agent.provider,
          paseo,
        ),
      );
    },
  });
  const delegate = defineAgentTool({
    name: "bunny_assignment_create",
    description:
      "Dispatch one assignment into the space's workspace, even when that is not this conversation's workspace. Returns when the child agent has started. role worker implements, explore and verifier stay read-only. Omit provider, model, and profile to inherit the space worker model or this chief.",
    input: z.object({
      spaceId: z.string().min(1),
      title: z.string().trim().min(1).max(120),
      brief: z.string().trim().min(1).max(8000),
      role: role.optional(),
      provider: z.string().trim().min(1).optional(),
      model: z.string().trim().min(1).optional(),
      profile: z.string().trim().min(1).optional(),
    }),
    async execute(input, { agent, paseo }) {
      return text(
        await service.createAssignment(paseo, {
          ...input,
          coordinatorAgentId: agent.id,
        }),
      );
    },
  });
  const listAssignments = defineAgentTool({
    name: "bunny_assignment_list",
    description:
      "List Bunny assignments across workspaces. Each item includes workspaceId. Pass spaceId to limit the list to one space.",
    input: z.object({ spaceId: z.string().min(1).optional() }),
    async execute({ spaceId }, { paseo }) {
      const fleet = await service.fleet(paseo);
      const tasks = fleet.workspaces.flatMap((workspace) =>
        workspace.assignments.map((item) => ({
          ...item,
          workspaceId: workspace.id,
          workspaceName: workspace.name,
        })),
      );
      return text(spaceId ? tasks.filter((item) => item.spaceId === spaceId) : tasks);
    },
  });
  const library = defineAgentTool({
    name: "bunny_library_list",
    description:
      "List deliverable paths recorded by finished Bunny assignments, in every workspace.",
    input: z.object({ spaceId: z.string().min(1).optional() }),
    async execute({ spaceId }, { paseo }) {
      const fleet = await service.fleet(paseo);
      const files = fleet.workspaces.flatMap((workspace) =>
        workspace.deliverables.map((item) => ({
          ...item,
          workspaceId: workspace.id,
          workspaceName: workspace.name,
        })),
      );
      return text(spaceId ? files.filter((item) => item.spaceId === spaceId) : files);
    },
  });
  const setLongTaskTool = defineAgentTool({
    name: "bunny_space_long_task",
    description:
      "Mark one assignment in a space as its long task line, or pass assignmentId null to clear it. A space has at most one long task line.",
    input: z.object({
      workspaceId: z.string().min(1),
      spaceId: z.string().min(1),
      assignmentId: z.string().min(1).nullable(),
    }),
    async execute({ workspaceId, spaceId, assignmentId }, { paseo }) {
      return text(await service.setLongTask(paseo, workspaceId, spaceId, assignmentId));
    },
  });
  const cleanupTool = defineAgentTool({
    name: "bunny_assignment_cleanup",
    description:
      "Delete closed assignments older than 24 hours in a workspace, optionally limited to one space. Keeps open tasks, recent tasks, long task lines, and their deliverables consistent.",
    input: z.object({
      workspaceId: z.string().min(1),
      spaceId: z.string().min(1).optional(),
    }),
    async execute({ workspaceId, spaceId }, { agent, paseo }) {
      return text(await service.cleanup(paseo, workspaceId, { spaceId, agentId: agent.id }));
    },
  });
  const retryTool = defineAgentTool({
    name: "bunny_assignment_retry",
    description:
      "Retry a failed or canceled assignment in its workspace. Resets it to queued and starts a new child agent; concurrent retries only dispatch once.",
    input: z.object({
      workspaceId: z.string().min(1),
      assignmentId: z.string().min(1),
    }),
    async execute({ workspaceId, assignmentId }, { agent, paseo }) {
      return text(await service.retry(paseo, { workspaceId, agentId: agent.id, assignmentId }));
    },
  });
  const summary = defineAgentTool({
    name: "bunny_assignment_summary",
    description:
      "Record a Bunny assignment outcome and workspace-relative paths. Set success to false if the work or verification failed. A child can omit assignmentId.",
    input: z.object({
      assignmentId: z.string().min(1).optional(),
      summary: z.string().trim().min(1).max(8000),
      success: z.boolean().optional(),
      paths: z.array(z.string()).max(40).optional(),
    }),
    async execute(input, { agent, paseo }) {
      return text(
        await service.summarize(paseo, agent.id, {
          assignmentId: boundAssignment(agent, input.assignmentId),
          summary: input.summary,
          success: input.success,
          paths: input.paths,
        }),
      );
    },
  });
  const makeDecision = defineAgentTool({
    name: "bunny_decision_create",
    description:
      "Create a durable pending decision or confirmation for a space or assignment. A child can only ask under its own bound assignment. Include the exact action, args, risk, options, and scope preview so the user reviews what will run.",
    input: z.object({
      workspaceId: z.string().min(1).optional(),
      spaceId: z.string().min(1).optional(),
      assignmentId: z.string().min(1).optional(),
      kind: decisionKind,
      title: z.string().trim().min(1).max(500),
      summary: z.string().max(8000).optional(),
      subject: z.string().trim().min(1).max(2000),
      args: z.record(z.string(), z.unknown()).optional(),
      risk: decisionRisk.optional(),
      options: z.array(decisionOption).min(1).max(20).optional(),
      parseStatus: decisionParseStatus.optional(),
      expiresAt: z.string().min(1).optional(),
      provider: z.string().trim().min(1).max(80).optional(),
      providerRequestId: z.string().trim().min(1).max(200).optional(),
      idempotencyKey: z.string().trim().min(1).max(200).optional(),
    }),
    async execute(input, { agent, paseo }) {
      return text(await service.createDecision(paseo, agent.id, input));
    },
  });
  const listDecisionsTool = defineAgentTool({
    name: "bunny_decision_list",
    description:
      "List durable pending and resolved decisions. Pass workspaceId, spaceId, assignmentId, or status to narrow the list. A child only sees its own assignment.",
    input: z.object({
      workspaceId: z.string().min(1).optional(),
      spaceId: z.string().min(1).optional(),
      assignmentId: z.string().min(1).optional(),
      status: decisionStatus.optional(),
    }),
    async execute(input, { agent, paseo }) {
      const assignmentId = isBunnyChild(agent)
        ? boundAssignment(agent, input.assignmentId)
        : input.assignmentId;
      return text(
        await service.listDecisions(paseo, {
          workspaceId: input.workspaceId,
          spaceId: input.spaceId,
          assignmentId,
          status: input.status,
        }),
      );
    },
  });
  const providerDecisionTool = defineAgentTool({
    name: "bunny_decision_from_provider",
    description:
      "Create a durable decision from a Codex app-server style provider event. Chief must pass spaceId (workspaceId/assignmentId optional); a child uses its bound assignment. idempotencyKey defaults to codex:providerRequestId so retries return the same decision. Real Codex event wiring can be added later.",
    input: z.object({
      workspaceId: z.string().min(1).optional(),
      spaceId: z.string().min(1).optional(),
      assignmentId: z.string().min(1).optional(),
      agentId: z.string().min(1).optional(),
      idempotencyKey: z.string().trim().min(1).max(200).optional(),
      providerRequestId: z.string().trim().min(1).max(200),
      kind: z.enum(["command", "file-change", "mcp-tool", "plan", "question", "permission"]),
      title: z.string().trim().min(1).max(500).optional(),
      summary: z.string().max(8000).optional(),
      subject: z.string().trim().min(1).max(2000).optional(),
      args: z.record(z.string(), z.unknown()).optional(),
      command: z.union([z.string(), z.array(z.string())]).optional(),
      paths: z.array(z.string()).optional(),
      toolName: z.string().optional(),
      mcpServer: z.string().optional(),
      reason: z.string().optional(),
      risk: z
        .object({
          level: z.enum(["low", "medium", "high", "critical"]).optional(),
          reasons: z.array(z.string()).optional(),
          source: z.string().optional(),
        })
        .optional(),
      options: z.array(decisionOption).min(1).max(20).optional(),
      rawInput: z.string().optional(),
      expiresAt: z.string().optional(),
    }),
    async execute(input, { agent, paseo }) {
      return text(await service.createDecisionFromProvider(paseo, agent.id, input));
    },
  });
  const respondDecisionTool = defineAgentTool({
    name: "bunny_decision_respond",
    description:
      "Approve or reject one pending Bunny decision by option id with an optional note. Agent self-approval is recorded with source=agent, not as human confirmation. Repeat the same idempotencyKey to replay the original result safely.",
    input: z.object({
      workspaceId: z.string().min(1),
      decisionId: z.string().min(1),
      optionId: z.string().min(1),
      note: z.string().max(4000).optional(),
      idempotencyKey: z.string().trim().min(1).max(200).optional(),
    }),
    async execute(input, { agent, paseo }) {
      return text(
        await service.respondDecision(paseo, {
          ...input,
          decidedBy: agent.id,
          source: "agent",
        }),
      );
    },
  });
  const cancelDecisionTool = defineAgentTool({
    name: "bunny_decision_cancel",
    description:
      "Cancel one pending Bunny decision without overwriting an already approved or rejected decision.",
    input: z.object({
      workspaceId: z.string().min(1),
      decisionId: z.string().min(1),
      reason: z.string().max(4000).optional(),
    }),
    async execute(input, { agent, paseo }) {
      return text(
        await service.cancelDecision(paseo, {
          ...input,
          actor: agent.id,
          source: "agent",
        }),
      );
    },
  });

  const chiefTools = [
    listWorkspaces,
    makeWorkspace,
    listSpaces,
    getSpace,
    makeSpace,
    changeSpace,
    readContext,
    saveContext,
    models,
    setModel,
    delegate,
    listAssignments,
    library,
    setLongTaskTool,
    cleanupTool,
    retryTool,
    summary,
    makeDecision,
    listDecisionsTool,
    providerDecisionTool,
    respondDecisionTool,
    cancelDecisionTool,
  ];

  server.addHook("agent.open.before", async ({ request }) => {
    if (request.reason === "import" || request.purpose === "history") return;
    service.sessionOpened(request.agentId);
    const child = request.labels["bunny/role"];
    const chief = request.metadata["bunny.enabled"] === true;
    const assigned = child === "worker" || child === "explore" || child === "verifier";
    if (!chief && !assigned) return;
    const availableTools = assigned
      ? [summary, makeDecision, listDecisionsTool, providerDecisionTool]
      : chiefTools;
    const prompts = request.capabilities.appendSystemPrompt
      ? [assigned ? rolePrompt(child) : coordinatorPrompt]
      : [];
    const tools = request.capabilities.tools ? availableTools : [];
    if (!prompts.length && !tools.length) return;
    return {
      ...request,
      tools: [...request.tools, ...tools],
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...prompts],
    };
  });
  server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
    const event = assignmentEvent(agent);
    if (event)
      await service.resume(paseo, event.assignmentId, turnId, {
        agentId: agent.id,
        attempt: event.attempt,
      });
  });
  server.addHook("agent.turn.after", async ({ agent, outcome, turnId }, { paseo }) => {
    const event = assignmentEvent(agent);
    if (event)
      await service.turnEnded(paseo, event.assignmentId, outcome, turnId, agent.id, event.attempt);
  });
  server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    const event = assignmentEvent(agent);
    if (event)
      await service.finish(
        paseo,
        event.assignmentId,
        "canceled",
        "The agent was archived.",
        undefined,
        undefined,
        { agentId: agent.id, attempt: event.attempt },
      );
  });

  server.handle(watchBunny, (_input, { push, paseo, signal }) =>
    service.watch(paseo, push, signal),
  );
  server.handle(enableBunny, ({ agentId, enabled }, { paseo }) =>
    service.enable(paseo, agentId, enabled),
  );
  server.handle(createWorkspace, ({ agentId, requestId, ...options }, { paseo }) =>
    service.createWorkspace(paseo, agentId, options, requestId),
  );
  server.handle(createSpace, ({ workspaceId, ...input }, { paseo }) =>
    service.createSpace(paseo, workspaceId, input),
  );
  server.handle(updateSpace, async ({ workspaceId, spaceId, ...patch }, { paseo }) => {
    await service.workspaceDirectory(paseo, workspaceId);
    return service.updateSpace(workspaceId, spaceId, patch);
  });
  server.handle(writeContext, async ({ workspaceId, spaceId, revision, context }, { paseo }) => {
    await service.workspaceDirectory(paseo, workspaceId);
    try {
      const saved = await service.writeContext(workspaceId, spaceId, revision, context);
      return { status: "saved" as const, revision: saved.revision };
    } catch (error) {
      if (error instanceof ContextConflictError) {
        return { status: "conflict" as const, revision: error.revision, context: error.context };
      }
      throw error;
    }
  });
  server.handle(bindWorkflow, (input, { paseo }) => service.bindWorkflow(paseo, input));
  server.handle(createAssignment, (input, { paseo }) =>
    service.createAssignment(paseo, { ...input, coordinatorAgentId: input.agentId }),
  );
  server.handle(setLongTask, ({ workspaceId, spaceId, assignmentId }, { paseo }) =>
    service.setLongTask(paseo, workspaceId, spaceId, assignmentId),
  );
  server.handle(cleanupAssignments, ({ workspaceId, spaceId, agentId }, { paseo }) =>
    service.cleanup(paseo, workspaceId, { spaceId, agentId }),
  );
  server.handle(retryBriefRefresh, ({ workspaceId, spaceId }, { paseo }) =>
    service.retryBriefRefresh(paseo, workspaceId, spaceId),
  );
  server.handle(deleteAssignment, (input, { paseo }) => service.deleteAssignment(paseo, input));
  server.handle(retryAssignment, ({ workspaceId, agentId, assignmentId }, { paseo }) =>
    service.retry(paseo, { workspaceId, agentId, assignmentId }),
  );
  server.handle(newSegment, async ({ workspaceId, agentId, note }, { paseo }) => {
    const created = await service.newSegment(paseo, workspaceId, agentId, note);
    try {
      await paseo.agents.ref(agentId).timeline.append({
        type: "plugin",
        id: created.id,
        kind: "bunny-segment",
        version: 1,
        data: { note: created.note },
      });
    } catch (error) {
      console.error("Could not record the Bunny segment in the timeline", error);
    }
    return created;
  });
  server.handle(createDecision, ({ agentId, ...input }, { paseo }) =>
    service.createDecision(paseo, agentId, input),
  );
  server.handle(listDecisions, async (input, { paseo }) => ({
    decisions: await service.listDecisions(paseo, input),
  }));
  server.handle(respondDecision, (input, { paseo }) => service.respondDecision(paseo, input));
  server.handle(cancelDecision, (input, { paseo }) => service.cancelDecision(paseo, input));
  server.handle(expireDecision, (input, { paseo }) => service.expireDecision(paseo, input));
  server.handle(listAttention, async (input, { paseo }) => ({
    attention: await service.listAttention(paseo, input),
  }));
  server.handle(ackAttention, (input, { paseo }) => service.ackAttention(paseo, input));
  server.handle(reviewBatchRpc, (input, { paseo }) => service.reviewBatch(paseo, input));

  return () => service.dispose();
}
