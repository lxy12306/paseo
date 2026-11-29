import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  approve,
  cancel,
  inspect,
  launch,
  observeRun,
  postInput,
  prepare,
  save,
  sendPost,
  swarmMember,
} from "./shared/contracts.js";
import { Orchestration, workflowInstructions } from "./server/runner.js";

export default function contribute(server: PluginServerContext) {
  const orchestration = new Orchestration();

  const readBoard = defineAgentTool({
    name: "swarm_read_board",
    description: "Read the shared swarm board, briefs, reviews and current roster.",
    input: z.object({}),
    execute(_input, { agent }) {
      const board = orchestration.board(agent.id);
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
      "Become the coordinator of a live swarm for the user's task. Then add named workers. Verifiers and an idle monitor are automatic.",
    input: z.object({ task: z.string().min(1) }),
    async execute({ task }, { paseo, agent }) {
      await orchestration.launch(agent.id, { mode: "swarm", request: task }, paseo, true);
      return { text: "Swarm ready. Use swarm_add to assign the work." };
    },
  });
  const add = defineAgentTool({
    name: "swarm_add",
    description:
      "Coordinator: add a named worker or verifier with a brief. To use another agent provider, pass provider (for example pi) or a saved Paseo agent profile name or ID as profile. Pass model to pick a model ID from that provider, or omit it to use the provider default or profile model. With no provider or profile, inherit the coordinator's provider and model. Omit workspace for read-only tasks and plain directories. Use workspace branch for overlapping edits in a committed Git repository.",
    input: swarmMember,
    execute(input, { agent }) {
      return { text: JSON.stringify(orchestration.swarmFor(agent.id, true).swarm.add(input)) };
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
      "Verifier: report whether the current work passed independent review and testing. Send required fixes to their authors with swarm_post.",
    input: z.object({ approved: z.boolean(), details: z.string().min(1) }),
    execute({ approved, details }, { agent }) {
      const { swarm, name } = orchestration.swarmFor(agent.id);
      swarm.review(name, approved, details);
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
  const propose = defineAgentTool({
    name: "workflow_propose",
    description:
      "Submit Python source for the user to inspect and approve in the Orchestration panel. " +
      workflowInstructions,
    input: z.object({
      task: z.string().min(1),
      script: z.string().min(1).max(256000),
      args: z.record(z.string(), z.json()).optional(),
    }),
    async execute({ task, script, args }, { agent, paseo }) {
      const current = orchestration.inspect(agent.id);
      if (
        current?.mode === "workflow" &&
        (current.status === "planning" || current.status === "approval")
      )
        await orchestration.propose(agent.id, script, args);
      else
        await orchestration.launch(
          agent.id,
          { mode: "workflow", request: task, script, args },
          paseo,
          true,
        );
      return { text: "Script ready. Ask the user to review and approve it in Orchestration." };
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
    name: "workflow_finish",
    description:
      "Submit this turn's JSON result against the schema supplied by the workflow. Correct validation errors and resubmit.",
    input: z.object({ value: z.json() }),
    execute({ value }, { agent }) {
      orchestration.workflowResult(agent.id, value);
      return { text: "Result accepted. End this turn." };
    },
  });
  server.addHook("agent.open.before", async ({ request }) => {
    if (request.reason === "import" || request.purpose === "history") return request;
    const child = request.labels["agent-orchestration/role"];
    if (child === "planner") return request;
    let tools = [startSwarm, readBoard, post, add, remove, model, finish, propose, runFile];
    if (child === "worker")
      tools =
        request.labels["agent-orchestration/mode"] === "swarm"
          ? [readBoard, post, review]
          : [result];
    return { ...request, tools: [...request.tools, ...tools] };
  });
  server.addHook("agent.archive.after", async ({ agent }) => orchestration.stopParent(agent.id));
  server.addHook("agent.turn.after", async ({ agent, outcome, turnId }) => {
    if (outcome.kind === "canceled") await orchestration.stopParent(agent.id);
    else
      await orchestration.parentTurnEnded(
        agent.id,
        turnId,
        outcome.kind === "failed" ? outcome.error.message : undefined,
      );
  });
  server.handle(launch, async ({ agentId, ...input }, { paseo }) => {
    await orchestration.launch(agentId, input, paseo);
    return {};
  });
  server.handle(inspect, ({ agentId }) => ({ run: orchestration.inspect(agentId) }));
  server.handle(save, async ({ agentId, runId, digest, path }) => {
    await orchestration.save(agentId, runId, digest, path);
    return {};
  });
  server.handle(prepare, async ({ agentId, mode, request }, { paseo }) => {
    await orchestration.prepare(agentId, mode, request, paseo);
    return {};
  });
  server.handle(approve, async ({ agentId, runId, digest, remember }) => {
    await orchestration.approve(agentId, runId, digest, remember);
    return {};
  });
  server.handle(cancel, async ({ agentId, runId }) => {
    await orchestration.cancel(agentId, runId);
    return {};
  });
  server.handle(sendPost, ({ agentId, runId, ...message }) => {
    orchestration.postAsUser(agentId, runId, message);
    return {};
  });
  server.handle(observeRun, ({ agentId }, { push, signal }) => {
    orchestration.observe(
      agentId,
      (run) => {
        void push({ run }).catch(() => {});
      },
      signal,
    );
  });

  return () => orchestration.dispose();
}
