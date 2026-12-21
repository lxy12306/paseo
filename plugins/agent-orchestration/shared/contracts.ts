import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { answerLimit } from "./approval.js";
import {
  artifactPath,
  executionNode,
  workflowDefinition,
  type ExecutionNode,
} from "./workflow-definition.js";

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

// Older workflows stored the full Agent response in the member summary.
// Keep those records readable while limiting new task submissions.
const memberResult = z.object({
  summary: z.string().trim().min(1),
  items: z.array(z.string().trim().min(1).max(500)).max(maxParallel).optional(),
});
export const result = memberResult.extend({ summary: memberResult.shape.summary.max(6000) });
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
  thinking: z.string().optional(),
  directory: z.string().optional(),
  brief: z.string().optional(),
  result: memberResult.optional(),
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
const workflowRecovery = z.object({
  id: z.string().min(1),
  node: z.string(),
  status: z.enum(["diagnosing", "retrying", "done", "failed"]),
  retryAttempt: z.number().int().positive().optional(),
  retryMessageId: z.string().optional(),
  diagnosisTurnId: z.string().optional(),
  diagnosisAdmissionPending: z.literal(true).optional(),
  previousError: z.string(),
  nextRetryAt: z.number().optional(),
  latestError: z.string().optional(),
  cause: z.string().optional(),
  guidance: z.string().optional(),
  error: z.string().optional(),
});
export type WorkflowRecovery = z.infer<typeof workflowRecovery>;

export const optimizationMaterialErrors = {
  missing: "An original workflow artifact is missing: ",
  changed: "An original workflow artifact has changed: ",
  unverified: "An original workflow artifact could not be verified: ",
  snapshot: "The original workflow material snapshot is unavailable.",
} as const;

export const workflowOptimization = z.object({
  status: z.enum(["pending", "running", "done", "failed", "canceled"]),
  workflowKey: z.string().min(1),
  retried: z.boolean().optional(),
  attempt: z.number().int().nonnegative().optional(),
  nextRetryAt: z.number().optional(),
  latestError: z.string().optional(),
  materialVersions: z.record(artifactPath, z.string()).optional(),
  retryCount: z.number().int().nonnegative().optional(),
  agentId: z.string().optional(),
  revision: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
  error: z.string().optional(),
  lessonsAdded: z.number().int().nonnegative().optional(),
  lessonsUpdated: z.number().int().nonnegative().optional(),
  scriptsAdded: z.number().int().nonnegative().optional(),
  scriptsUpdated: z.number().int().nonnegative().optional(),
  version: z
    .object({
      version: z.number().int().positive(),
      path: z.string(),
      directory: z.string(),
      summary: z.string(),
    })
    .optional(),
  versionError: z.string().optional(),
  versionDestination: z.object({ directory: z.string().optional() }).optional(),
});
export type WorkflowOptimization = z.infer<typeof workflowOptimization>;

export const run = z.object({
  id: z.string(),
  target: z
    .object({
      directory: z.string(),
      workspaceId: z.string().nullable(),
      identity: z.string(),
      branch: z.string().nullable(),
      revision: z.string().nullable(),
    })
    .optional(),
  startedAt: z.number().optional(),
  sharedDirectory: z.string().optional(),
  definition: workflowDefinition.optional(),
  execution: z.array(executionNode).optional(),
  recovery: workflowRecovery.optional(),
  autoRetry: z.enum(["enabled", "used", "disabled"]).optional(),
  autoOptimizeRetry: z.boolean().optional(),
  autoOptimize: z.boolean().optional(),
  optimizationAvailable: z.boolean().optional(),
  optimization: workflowOptimization.optional(),
  publicationIssue: z.enum(["unverified", "unresolved"]).optional(),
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

export function pendingRetry(workflow: Run, entry: ExecutionNode) {
  const recovery = workflow.recovery;
  return (
    recovery?.status === "retrying" &&
    recovery.node === entry.key &&
    Boolean(recovery.guidance?.trim()) &&
    recovery.retryAttempt === (entry.attempt ?? 0) + 1
  );
}

export function reservedRetryId(workflow: Run) {
  if (
    workflow.status === "running" &&
    workflow.execution?.some(
      (step) =>
        step.kind === "agent-turn" && step.status === "failed" && pendingRetry(workflow, step),
    )
  )
    return workflow.recovery?.id;
}

export function cleanupNode(workflow: Run) {
  const end = workflow.definition?.nodes.at(-1);
  if (workflow.mode === "workflow" && end?.kind === "end" && end.cleanupSharedDirectory) return end;
}

export function sharedCleanupStep(workflow: Run) {
  if (workflow.status !== "done" && workflow.status !== "running") return;
  const end = cleanupNode(workflow);
  if (end) return workflow.execution?.find((step) => step.kind === "end" && step.key === end.id);
}

export function isOptimizing(workflow: Run) {
  const status = workflow.optimization?.status;
  return status === "pending" || status === "running";
}

export function canRerunWorkflow(
  workflow: Run,
): workflow is Run & { script: string; digest: string } {
  return (
    workflow.mode === "workflow" &&
    workflow.status === "done" &&
    !workflow.publicationIssue &&
    !isOptimizing(workflow) &&
    Boolean(workflow.script && workflow.digest)
  );
}

export function failedAgentSteps(workflow: Run) {
  return (
    workflow.execution?.filter((step) => step.kind === "agent-turn" && step.status === "failed") ??
    []
  );
}

export function findFailedAgentStep(workflow: Run) {
  if (workflow.publicationIssue) return;
  const failed = failedAgentSteps(workflow);
  if (failed.length === 1 && failed[0].agentId) return failed[0];
}

const agent = z.object({ agentId: z.string().min(1) });
const runRef = agent.extend({ runId: z.string().min(1) });

export const prepare = defineRpc({
  name: "orchestration.prepare",
  input: agent.extend({ mode, request: z.string().trim().min(1).max(6000) }),
  output: z.object({}),
});
const runOptions = runRef.extend({
  autoRetry: z.boolean().optional(),
  autoOptimizeRetry: z.boolean().optional(),
  autoOptimize: z.boolean().optional(),
});
export const approve = defineRpc({
  name: "orchestration.approve",
  input: runOptions.extend({
    digest: z.string().optional(),
    remember: z.enum(["conversation", "workspace"]).optional(),
  }),
  output: z.object({}),
});
export type RunOptions = Pick<
  z.infer<typeof approve.input>,
  "autoRetry" | "autoOptimize" | "autoOptimizeRetry" | "remember"
>;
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
  input: runRef.extend({
    digest: z.string(),
    path: z.string().min(1),
    destinationDirectory: z.string().trim().min(1).max(4096).optional(),
  }),
  output: z.object({ path: z.string().optional() }),
});
export const inspect = defineRpc({
  name: "orchestration.inspect",
  input: agent,
  output: z.object({ run: run.nullable() }),
});
export const cancel = defineRpc({
  name: "orchestration.cancel",
  input: runRef.extend({
    waitingNode: z.string().min(1).optional(),
    retryId: z.string().min(1).optional(),
  }),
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

export const answerInput = defineRpc({
  name: "orchestration.input.answer",
  input: runRef.extend({
    node: z.string(),
    answer: z.string().max(answerLimit),
    revisions: z.record(artifactPath, z.string().regex(/^[0-9a-f]{64}$/)).optional(),
  }),
  output: z.object({}),
});
export const reviseWorkflow = defineRpc({
  name: "orchestration.workflow.revise",
  input: runRef.extend({ digest: z.string(), script: z.string().min(1).max(256_000) }),
  output: z.object({}),
});
export const requestWorkflowEdit = defineRpc({
  name: "orchestration.workflow.request_edit",
  input: reviseWorkflow.input.partial({ script: true }).extend({
    instruction: z.string().trim().min(1).max(6000),
  }),
  output: z.object({}),
});
export const diagnoseWorkflow = defineRpc({
  name: "orchestration.workflow.diagnose",
  input: agent.extend({ runId: z.string().min(1) }),
  output: z.object({}),
});

export const retryWorkflowWithAi = defineRpc({
  name: "orchestration.workflow.retry_with_ai",
  input: diagnoseWorkflow.input.extend({ skipDiagnosis: z.boolean().optional() }),
  output: z.object({}),
});

const workflowSourceDirectory = z.string().trim().min(1).max(4096).optional();

export const retryOptimization = defineRpc({
  name: "orchestration.workflow.optimization.retry.request",
  input: diagnoseWorkflow.input,
  output: z.object({}),
});

export const retryVersionPublication = defineRpc({
  name: "orchestration.workflow.version.publish.request",
  input: diagnoseWorkflow.input.extend({ destinationDirectory: workflowSourceDirectory }),
  output: z.object({}),
});

export const listWorkflowFiles = defineRpc({
  name: "orchestration.workflow.files",
  input: agent.extend({
    directory: z.string().max(4096).default(""),
    sourceDirectory: workflowSourceDirectory,
  }),
  output: z.object({
    directory: z.string(),
    sourceDirectory: workflowSourceDirectory,
    parent: z.string().optional(),
    rootParent: workflowSourceDirectory,
    entries: z.array(
      z.object({
        kind: z.enum(["folder", "file"]),
        name: z.string(),
        path: z.string(),
        workflowRole: z.enum(["entry", "helper"]).optional(),
      }),
    ),
  }),
});
export const listWorkflowHistory = defineRpc({
  name: "orchestration.workflow.history",
  input: agent,
  output: z.object({
    workflows: z.array(
      z.object({
        runId: z.string(),
        request: z.string(),
        path: z.string().optional(),
        sharedDirectory: z.string().optional(),
        startedAt: z.number().optional(),
        status: run.shape.status,
        cleanupError: z.string().optional(),
      }),
    ),
  }),
});

const workflowOpenSource = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("file"),
    path: z.string().trim().min(1).max(4096),
    sourceDirectory: workflowSourceDirectory,
    directory: z.string().max(4096).optional(),
  }),
  z.object({ kind: z.literal("history"), runId: z.uuid() }),
]);
const replaceReview = z.object({
  runId: z.string().min(1),
  digest: z.string().min(1),
  script: z.string().min(1).max(256_000).optional(),
});
export type WorkflowOpenSource = z.infer<typeof workflowOpenSource>;
export type ReplaceWorkflowReview = z.infer<typeof replaceReview>;

export const openWorkflow = defineRpc({
  name: "orchestration.workflow.open",
  input: agent.extend({ source: workflowOpenSource, review: replaceReview.optional() }),
  output: z.object({}),
});

export const rerunWorkflow = defineRpc({
  name: "orchestration.workflow.rerun",
  input: runOptions,
  output: z.object({}),
});

const artifactRevision = z.string().regex(/^[0-9a-f]{64}$/);
export const listArtifacts = defineRpc({
  name: "orchestration.artifacts.list",
  input: runRef,
  output: z.object({
    files: z.array(z.string()),
    directoryDeleted: z.literal(true).optional(),
    directoryDeletionPending: z.literal(true).optional(),
    publicationIssue: run.shape.publicationIssue,
    publicationError: z.string().optional(),
    legacyRemoval: z.object({ path: z.string(), confirmation: artifactRevision }).optional(),
    removalBlocked: z.literal(true).optional(),
  }),
});
export type ArtifactDirectory = z.infer<typeof listArtifacts.output>;
export const deleteSharedDirectory = defineRpc({
  name: "orchestration.artifacts.delete-directory",
  input: runRef.extend({ confirmation: artifactRevision.optional() }),
  output: z.object({}),
});

export const readArtifact = defineRpc({
  name: "orchestration.artifacts.read",
  input: runRef.extend({ path: artifactPath }),
  output: z.object({ contents: z.string(), revision: artifactRevision }),
});
export const writeArtifact = defineRpc({
  name: "orchestration.artifacts.write",
  input: runRef.extend({
    path: artifactPath,
    contents: z.string().max(1_000_000),
    expectedRevision: artifactRevision.nullable(),
  }),
  output: z.object({ revision: artifactRevision }),
});
