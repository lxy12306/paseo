import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const maxParallel = 6;
export const maxTasks = 18;
export const taskId = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);
export const mode = z.enum(["swarm", "workflow"]);
export const task = z.object({
  id: taskId,
  prompt: z.string().trim().min(1).max(2500),
});
export const plan = z.object({
  phases: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(80),
        tasks: z.array(task).min(1).max(maxParallel).optional(),
        each: z
          .object({
            from: taskId,
            prompt: z.string().trim().min(1).max(2500),
          })
          .optional(),
      }),
    )
    .min(1)
    .max(4),
});

export const result = z.object({
  summary: z.string().trim().min(1).max(6000),
  items: z.array(z.string().trim().min(1).max(500)).max(maxParallel).optional(),
});
export const placement = z.enum(["inherit", "branch", "share"]);
export const swarmMember = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
    brief: z.string().trim().min(1),
    group: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,47}$/)
      .optional(),
    kind: z.enum(["worker", "verifier"]).optional(),
    provider: z.string().trim().min(1).optional(),
    profile: z.string().trim().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    workspace: placement.optional(),
  })
  .refine(({ provider, profile }) => !provider || !profile, "Choose a provider or a profile.");
export type SwarmMember = z.infer<typeof swarmMember>;
export const member = z.object({
  id: z.string(),
  agentId: z.string().optional(),
  phase: z.number(),
  status: z.enum([
    "starting",
    "running",
    "permission",
    "waiting",
    "retired",
    "done",
    "failed",
    "canceled",
  ]),
  kind: z.enum(["worker", "verifier", "monitor"]).optional(),
  group: z.string().optional(),
  model: z.string().optional(),
  provider: z.string().optional(),
  directory: z.string().optional(),
  brief: z.string().optional(),
  result: result.optional(),
  error: z.string().optional(),
});
export const postInput = z.object({
  to: z.string().min(1).optional(),
  text: z.string().trim().min(1),
});
export const post = postInput.extend({
  id: z.number(),
  from: z.string(),
  at: z.number().optional(),
  recipients: z.array(z.string()).optional(),
});
export const run = z.object({
  id: z.string(),
  mode,
  request: z.string(),
  plannerId: z.string().optional(),
  status: z.enum(["planning", "approval", "running", "done", "failed", "canceled"]),
  plan: plan.optional(),
  phase: z.number().optional(),
  members: z.array(member),
  posts: z.array(post),
  error: z.string().optional(),
  coordinator: z.string().optional(),
  script: z.string().optional(),
  args: z.record(z.string(), z.json()).optional(),
  path: z.string().optional(),
  digest: z.string().optional(),
  summary: z.string().optional(),
  phases: z.array(z.string()).optional(),
  logs: z.array(z.object({ phase: z.number(), text: z.string() })).optional(),
  turns: z
    .array(
      z.object({
        key: z.number(),
        role: z.string(),
        phase: z.number(),
        agentId: z.string().optional(),
        status: member.shape.status,
        summary: z.string().optional(),
      }),
    )
    .optional(),
});
export type Mode = z.infer<typeof mode>;
export type Plan = z.infer<typeof plan>;
export type Task = z.infer<typeof task>;
export type Result = z.infer<typeof result>;
export type Member = z.infer<typeof member>;
export type BoardPost = z.infer<typeof post>;
export type Run = z.infer<typeof run>;

const agent = z.object({ agentId: z.string().min(1) });
const runRef = agent.extend({ runId: z.string().min(1) });

export const prepare = defineRpc({
  name: "orchestration.prepare",
  input: agent.extend({ mode, request: z.string().trim().min(1).max(6000) }),
  output: z.object({}),
});
export const approve = defineRpc({
  name: "orchestration.approve",
  input: runRef.extend({
    digest: z.string().optional(),
    remember: z.enum(["conversation", "workspace"]).optional(),
  }),
  output: z.object({}),
});
export const launchInput = z.object({
  mode,
  request: z.string().trim().min(1),
  script: z.string().min(1).max(256_000).optional(),
  args: z.record(z.string(), z.json()).optional(),
});
export const launch = defineRpc({
  name: "orchestration.launch",
  input: agent.extend(launchInput.shape),
  output: z.object({}),
});
export const save = defineRpc({
  name: "orchestration.save",
  input: runRef.extend({ digest: z.string(), path: z.string().min(1) }),
  output: z.object({}),
});
export const inspect = defineRpc({
  name: "orchestration.inspect",
  input: agent,
  output: z.object({ run: run.nullable() }),
});
export const cancel = defineRpc({
  name: "orchestration.cancel",
  input: runRef,
  output: z.object({}),
});
export const sendPost = defineRpc({
  name: "orchestration.post",
  input: runRef.extend(postInput.shape),
  output: z.object({}),
});
export const observeRun = defineSubscription({
  name: "orchestration.observe",
  input: agent,
  event: z.object({ run: run.nullable() }),
});
