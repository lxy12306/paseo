import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { answerLimit } from "./approval.js";
import {
  artifactPath,
  executionNode,
  workflowDefinition,
  type ExecutionNode,
} from "./workflow-definition.js";
import { deliveryStateSchema } from "./delivery.js";
import { verificationContextSchema, verificationExecutionSchema } from "./verification.js";
import { autoApprovalStateSchema } from "./auto-approval.js";
import { acpRecoveryStateSchema } from "./acp-recovery.js";

export const maxParallel = 6;
export const maxBoardText = 8000;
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

export const swarmBudget = z.object({
  maxTokens: z.number().int().nonnegative().optional(),
  maxCostUsd: z.number().nonnegative().optional(),
  maxTurns: z.number().int().nonnegative().optional(),
  maxWallClockMs: z.number().int().nonnegative().optional(),
  softRatio: z.number().positive().max(1).optional(),
});
export type SwarmBudget = z.infer<typeof swarmBudget>;

export const swarmUsage = z.object({
  inputTokens: z.number().nonnegative().optional(),
  cachedInputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  totalCostUsd: z.number().nonnegative().optional(),
  contextWindowMaxTokens: z.number().nonnegative().optional(),
  contextWindowUsedTokens: z.number().nonnegative().optional(),
  turns: z.number().int().nonnegative().optional(),
});
export type SwarmUsage = z.infer<typeof swarmUsage>;

export const swarmCapabilities = z.object({
  readOnly: z.boolean().optional(),
  permissionMode: z.string().trim().min(1).optional(),
  toolsAllow: z.array(z.string().trim().min(1)).optional(),
  toolsDeny: z.array(z.string().trim().min(1)).optional(),
  mcpServers: z.record(z.string(), z.json()).optional(),
  workspace: placement.optional(),
  enforced: z.boolean().optional(),
  toolsEnforced: z.boolean().optional(),
  notes: z.array(z.string()).optional(),
});
export type SwarmCapabilities = z.infer<typeof swarmCapabilities>;

export const swarmEvidenceCheck = z.object({
  name: z.string().trim().min(1),
  command: z.string().optional(),
  exitCode: z.number().int().optional(),
  status: z.enum(["passed", "failed", "skipped", "unknown"]).optional(),
  outputRef: z.string().optional(),
  notes: z.string().optional(),
});
export const swarmEvidence = z.object({
  checks: z.array(swarmEvidenceCheck).max(100).optional(),
  diffRef: z.string().optional(),
  commitRef: z.string().optional(),
  ciRef: z.string().optional(),
  unverified: z.array(z.string()).optional(),
  notes: z.string().optional(),
});
export type SwarmEvidence = z.infer<typeof swarmEvidence>;

export const swarmVerdict = z.object({
  approved: z.boolean(),
  revision: z.number().int().nonnegative(),
  reviewer: z.string(),
  at: z.number(),
  details: z.string(),
  evidence: swarmEvidence.optional(),
  source: z.enum(["tool", "json-fallback", "manual"]).optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
});
export type SwarmVerdict = z.infer<typeof swarmVerdict>;

export const swarmPolicyRole = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(64).optional(),
  role: z.enum(["worker", "verifier", "monitor"]).optional(),
  count: z.number().int().positive().max(12).optional(),
  group: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,47}$/)
    .optional(),
  provider: z.string().trim().min(1).optional(),
  profile: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  workspace: placement.optional(),
  readOnly: z.boolean().optional(),
  permissionMode: z.string().trim().min(1).optional(),
  toolsAllow: z.array(z.string().trim().min(1)).optional(),
  toolsDeny: z.array(z.string().trim().min(1)).optional(),
  mcpServers: z.record(z.string(), z.json()).optional(),
  brief: z.string().trim().min(1).max(4000).optional(),
  duties: z.string().trim().max(4000).optional(),
  budget: swarmBudget.optional(),
});
export type SwarmPolicyRole = z.infer<typeof swarmPolicyRole>;

export const swarmPolicy = z.object({
  id: z.string().trim().min(1).max(100).optional(),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(4000).optional(),
  version: z.number().int().positive().optional(),
  revision: z.number().int().positive().optional(),
  updatedAt: z.number().optional(),
  coordinator: z
    .object({
      name: z.string().trim().min(1).max(80).optional(),
      role: z.string().trim().min(1).max(80).optional(),
      provider: z.string().trim().min(1).optional(),
      profile: z.string().trim().min(1).optional(),
      model: z.string().trim().min(1).optional(),
      workspace: placement.optional(),
      readOnly: z.boolean().optional(),
      permissionMode: z.string().trim().min(1).optional(),
      toolsAllow: z.array(z.string().trim().min(1)).optional(),
      toolsDeny: z.array(z.string().trim().min(1)).optional(),
      mcpServers: z.record(z.string(), z.json()).optional(),
      brief: z.string().trim().max(4000).optional(),
      duties: z.string().trim().max(4000).optional(),
    })
    .optional(),
  members: z.array(swarmPolicyRole).max(32).optional(),
  team: z
    .object({
      maxWorkers: z.number().int().positive().max(64).optional(),
      maxMembers: z.number().int().positive().max(64).optional(),
    })
    .optional(),
  budget: swarmBudget.optional(),
  acceptance: z
    .object({
      requireEvidence: z.boolean().optional(),
      allowZeroWorkers: z.boolean().optional(),
      verifierProvider: z.string().trim().min(1).optional(),
      verifierModel: z.string().trim().min(1).optional(),
      verifierProfile: z.string().trim().min(1).optional(),
      allowedPaths: z.array(z.string().trim().min(1)).max(100).optional(),
      reviewTimeoutMs: z.number().int().positive().optional(),
      rules: z.array(z.string().trim().min(1)).max(100).optional(),
    })
    .optional(),
});
export type SwarmPolicy = z.infer<typeof swarmPolicy>;
export const storedSwarmPolicy = swarmPolicy.extend({
  id: z.string().trim().min(1).max(100),
  revision: z.number().int().positive(),
  updatedAt: z.number(),
});
export type StoredSwarmPolicy = z.infer<typeof storedSwarmPolicy>;

export const swarmMember = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
    brief: z.string().trim().min(1),
    group: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,47}$/)
      .optional(),
    kind: z.enum(["worker", "verifier", "monitor"]).optional(),
    provider: z.string().trim().min(1).optional(),
    profile: z.string().trim().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    workspace: placement.optional(),
    readOnly: z.boolean().optional(),
    permissionMode: z.string().trim().min(1).optional(),
    toolsAllow: z.array(z.string().trim().min(1)).optional(),
    toolsDeny: z.array(z.string().trim().min(1)).optional(),
    mcpServers: z.record(z.string(), z.json()).optional(),
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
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
  role: z.string().optional(),
  generation: z.number().int().positive().optional(),
  idempotencyKey: z.string().optional(),
  group: z.string().optional(),
  model: z.string().optional(),
  provider: z.string().optional(),
  profile: z.string().optional(),
  thinking: z.string().optional(),
  directory: z.string().optional(),
  brief: z.string().optional(),
  result: memberResult.optional(),
  error: z.string().optional(),
  capabilities: swarmCapabilities.optional(),
  permissionSnapshotAt: z.number().optional(),
  budget: swarmBudget.optional(),
  usage: swarmUsage.optional(),
  verdict: swarmVerdict.optional(),
});
export const postInput = z.object({
  to: z.string().min(1).optional(),
  text: z.string().trim().min(1).max(maxBoardText),
  source: z.string().trim().min(1).max(80).optional(),
  trust: z.enum(["trusted", "untrusted", "unknown"]).optional(),
  taint: z.enum(["clean", "tainted"]).optional(),
  evidenceRefs: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
});
// Stored posts stay readable for legacy runs whose text or evidence refs predate input limits.
export const post = postInput.omit({ text: true, evidenceRefs: true }).extend({
  text: z.string().trim().min(1),
  evidenceRefs: z.array(z.string()).optional(),
  id: z.number(),
  seq: z.number().int().positive().optional(),
  from: z.string(),
  at: z.number().optional(),
  recipients: z.array(z.string()).optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
});
export const swarmReadBoardInput = z.object({
  sinceSeq: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(200).optional(),
});
export const needsMeItem = z.object({
  id: z.string().min(1),
  kind: z.enum([
    "permission",
    "failed",
    "verifier-timeout",
    "approval",
    "needs-signoff",
    "budget",
    "duplicate",
    "continuation",
  ]),
  memberId: z.string().optional(),
  summary: z.string().min(1),
  status: z.enum(["open", "resolved"]),
  createdAt: z.number(),
  revision: z.number().int().nonnegative().optional(),
  resolvedAt: z.number().optional(),
});
export type NeedsMeItem = z.infer<typeof needsMeItem>;
export const swarmRuntimeState = z.object({
  revision: z.number().int().nonnegative(),
  notified: z.number().int().optional(),
  monitored: z.number().int().optional(),
  budgetPaused: z.boolean().optional(),
  budgetWarning: z.boolean().optional(),
  seats: z
    .record(
      z.string(),
      z.object({
        inbox: z.array(z.string()),
        requested: z.number().int(),
        approved: z.number().int(),
        verdict: z.boolean().optional(),
        generation: z.number().int().positive().optional(),
        profile: z.string().optional(),
      }),
    )
    .optional(),
});
export type SwarmRuntimeState = z.infer<typeof swarmRuntimeState>;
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
  versionDestination: z
    .object({
      directory: z.string().optional(),
      originalSourceOnly: z.boolean().optional(),
    })
    .optional(),
  sourceSnapshot: z
    .object({
      path: z.string().min(1),
      digest: z.string().regex(/^[0-9a-f]{64}$/),
      runId: z.string().min(1),
      savedAt: z.number().nonnegative(),
      confirmed: z.literal(true),
    })
    .optional(),
  snapshotError: z.string().optional(),
  snapshotRetryable: z.boolean().optional(),
  snapshotRetryCount: z.number().int().nonnegative().optional(),
  snapshotNextRetryAt: z.number().optional(),
});
export type WorkflowOptimization = z.infer<typeof workflowOptimization>;

export const optimizationSourceApprovalError =
  "Cannot verify the original workflow approval constraints in the revised source.";

export function canPublishOriginalWorkflow(run: Pick<Run, "definition" | "optimization">) {
  return !run.definition && run.optimization?.versionError === optimizationSourceApprovalError;
}

export const workflowPreflightCheck = z.object({
  nodeId: z.string(),
  label: z.string(),
  target: z.enum(["primary", "backup"]).optional(),
  kind: z.enum(["model", "thinking", "profile", "host", "workdir", "toolchain", "compileSource"]),
  config: z.record(z.string(), z.json()).optional(),
  status: z.enum(["compatible", "incompatible", "unknown"]),
  message: z.string().min(1),
});
export const workflowPreflight = z.object({
  status: z.enum(["passed", "failed", "unknown"]),
  checkedAt: z.number(),
  checks: z.array(workflowPreflightCheck),
});
export type WorkflowPreflight = z.infer<typeof workflowPreflight>;

export const run = z.object({
  id: z.string(),
  preflight: workflowPreflight.optional(),
  delivery: deliveryStateSchema.optional(),
  verifications: z.array(verificationExecutionSchema).optional(),
  verificationContext: verificationContextSchema.optional(),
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
  schemaVersion: z.number().int().positive().optional(),
  eventsSeq: z.number().int().nonnegative().optional(),
  sharedDirectory: z.string().optional(),
  definition: workflowDefinition.optional(),
  outcome: z.literal("blocked").optional(),
  execution: z.array(executionNode).optional(),
  recovery: workflowRecovery.optional(),
  autoApproval: autoApprovalStateSchema.optional(),
  acpRecovery: acpRecoveryStateSchema.optional(),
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
  policy: storedSwarmPolicy.optional(),
  budget: swarmBudget.optional(),
  usage: swarmUsage.optional(),
  needsMe: z.array(needsMeItem).optional(),
  verdicts: z.array(swarmVerdict).optional(),
  evidenceRefs: z.array(z.string()).optional(),
  swarm: swarmRuntimeState.optional(),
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
export type SwarmMemberInput = z.infer<typeof swarmMember>;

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
        (step.kind === "agent-turn" || step.kind === "create-agent") &&
        step.status === "failed" &&
        pendingRetry(workflow, step),
    )
  )
    return workflow.recovery?.id;
}

export function cleanupNode(workflow: Run) {
  if (workflow.outcome === "blocked") return;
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
    workflow.execution?.filter(
      (step) =>
        (step.kind === "agent-turn" && step.status === "failed") ||
        (step.kind === "create-agent" &&
          step.status === "failed" &&
          step.creationAttempt !== undefined),
    ) ?? []
  );
}

export function findFailedAgentStep(workflow: Run) {
  if (workflow.publicationIssue) return;
  const failed = failedAgentSteps(workflow);
  if (failed.length === 1 && (failed[0].kind === "create-agent" || failed[0].agentId))
    return failed[0];
}

const agent = z.object({ agentId: z.string().min(1) });
const runRef = agent.extend({ runId: z.string().min(1).optional() });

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
  policyId: z.string().trim().min(1).max(100).optional(),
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
  input: agent.extend({ runId: z.string().min(1).optional() }),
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
const waitingStatus = z.enum(["approval", "input"]);

// Waiting branches keep the scheduler running. Only the presentation changes.
export function workflowWaitStatus(workflow: Run): z.infer<typeof waitingStatus> | undefined {
  if (workflow.mode !== "workflow") return;
  if (workflow.status === "approval") return "approval";
  // A push route can advertise a future approval before the node is reached.
  if (workflow.status === "done" && workflow.delivery?.status === "pending-push-confirmation")
    return "approval";
  if (workflow.status !== "running") return;
  let input = false;
  for (const step of workflow.execution ?? []) {
    if (step.status !== "waiting" || step.answer !== undefined || step.decision !== undefined)
      continue;
    if (step.kind === "approval") return "approval";
    if (step.kind === "user-input") input = true;
  }
  if (input) return "input";
}

export const runListEntrySchema = z.object({
  runId: z.string(),
  request: z.string(),
  workflowName: z.string(),
  status: run.shape.status,
  waitingForUser: z.boolean(),
  waitingStatus: waitingStatus.optional(),
  pendingCount: z.number().int().nonnegative(),
  startedAt: z.number().optional(),
  targetDirectory: z.string().optional(),
  writeConflict: z.boolean(),
});
export type RunListEntry = z.infer<typeof runListEntrySchema>;

export const observeRun = defineSubscription({
  name: "orchestration.observe",
  input: agent.extend({ runId: z.string().min(1).optional(), allRuns: z.boolean().optional() }),
  event: z.object({ run: run.nullable(), runs: z.array(runListEntrySchema).optional() }),
});

export const listRuns = defineRpc({
  name: "orchestration.runs.list",
  input: agent,
  output: z.object({ runs: z.array(runListEntrySchema) }),
});

export const configureAutoApproval = defineRpc({
  name: "orchestration.approval.auto.configure",
  input: runRef.extend({
    enabled: z.boolean(),
    operations: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
    files: z.array(z.string().trim().min(1).max(1000)).max(100).default([]),
    environments: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
    maxUses: z.number().int().positive().max(1000),
  }),
  output: z.object({ run: run }),
});

export const revokeAutoApproval = defineRpc({
  name: "orchestration.approval.auto.revoke",
  input: runRef,
  output: z.object({ run: run }),
});

export const retryDraftSnapshot = defineRpc({
  name: "orchestration.workflow.draft-snapshot.retry",
  input: z.object({ agentId: z.string().min(1), runId: z.string().min(1) }),
  output: z.object({ run: run }),
});

const workflowIndicator = z.enum(["running", "failed", "approval", "input"]);
export type WorkflowIndicator = z.infer<typeof workflowIndicator>;

const indicatorPriority = { failed: 0, running: 1, input: 2, approval: 3 };
export function preferredIndicator(
  current: WorkflowIndicator | undefined,
  next: WorkflowIndicator,
) {
  return current && indicatorPriority[current] > indicatorPriority[next] ? current : next;
}

export function runIndicator(workflow: Run | null): WorkflowIndicator | undefined {
  if (workflow?.mode !== "workflow") return;
  const waiting = workflowWaitStatus(workflow);
  if (waiting) return waiting;
  if (
    workflow.status === "running" ||
    workflow.recovery?.status === "diagnosing" ||
    isOptimizing(workflow)
  )
    return "running";
  if (workflow.status === "failed") return "failed";
}

export const observeWorkspaceWorkflows = defineSubscription({
  name: "orchestration.workspace-status.observe",
  input: z.object({}),
  event: z.object({
    workspaces: z.record(z.string(), z.enum(["running", "failed"])),
    waiting: z.record(z.string(), waitingStatus).optional(),
  }),
});

export const listPolicies = defineRpc({
  name: "orchestration.policy.list",
  input: agent,
  output: z.object({ policies: z.array(storedSwarmPolicy) }),
});
export const getPolicy = defineRpc({
  name: "orchestration.policy.get",
  input: agent.extend({ id: z.string().trim().min(1).max(100) }),
  output: z.object({ policy: storedSwarmPolicy.nullable() }),
});
export const savePolicy = defineRpc({
  name: "orchestration.policy.save",
  input: agent.extend({
    policy: swarmPolicy,
    expectedRevision: z.number().int().positive().nullable().optional(),
  }),
  output: z.object({ policy: storedSwarmPolicy }),
});
export const deletePolicy = defineRpc({
  name: "orchestration.policy.delete",
  input: agent.extend({
    id: z.string().trim().min(1).max(100),
    expectedRevision: z.number().int().positive().nullable().optional(),
  }),
  output: z.object({}),
});
export const providerUsage = defineRpc({
  name: "orchestration.usage",
  input: agent,
  output: z.object({
    supported: z.boolean(),
    providers: z.array(z.record(z.string(), z.json())).optional(),
    error: z.string().optional(),
  }),
});
export const setBudget = defineRpc({
  name: "orchestration.budget",
  input: runRef.extend({ budget: swarmBudget }),
  output: z.object({}),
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
  input: diagnoseWorkflow.input.extend({
    destinationDirectory: workflowSourceDirectory,
    originalSourceOnly: z.boolean().optional(),
  }),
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
        outcome: run.shape.outcome,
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

// Loaded workflow management. Templates, open documents and run history keep
// separate identities so navigation never starts, cancels or approves a run.
export const workflowManagementTemplateKey = z.string().min(1).max(600);
export const workflowDocumentId = z.uuid();
export const workflowViewportSchema = z.object({
  zoom: z.number().positive().max(8),
  pan: z.object({ x: z.number(), y: z.number() }),
});
export type WorkflowViewport = z.infer<typeof workflowViewportSchema>;

export const workflowDocumentStateSchema = z.object({
  documentId: workflowDocumentId,
  templateKey: workflowManagementTemplateKey,
  owner: z.string().min(1),
  name: z.string().optional(),
  path: z.string(),
  sourceDirectory: z.string().optional(),
  resolvedPath: z.string().optional(),
  versionDigest: z.string().optional(),
  origin: z.enum(["template", "history-draft", "current", "history-view"]).optional(),
  runId: z.uuid().optional(),
  source: z.string().optional(),
  digest: z.string().optional(),
  baseline: z.string().optional(),
  dirty: z.boolean().default(false),
  viewport: workflowViewportSchema.optional(),
  selection: z.string().optional(),
  expanded: z.array(z.string()).optional(),
  updatedAt: z.number().optional(),
});
export type WorkflowDocumentState = z.infer<typeof workflowDocumentStateSchema>;

export const workflowDocumentSummarySchema = workflowDocumentStateSchema.pick({
  documentId: true,
  templateKey: true,
  name: true,
  path: true,
  sourceDirectory: true,
  resolvedPath: true,
  versionDigest: true,
  origin: true,
  runId: true,
  dirty: true,
  updatedAt: true,
});
export type WorkflowDocumentSummary = z.infer<typeof workflowDocumentSummarySchema>;

export const workflowFavoriteSchema = z.object({
  templateKey: workflowManagementTemplateKey,
  name: z.string().optional(),
  path: z.string(),
  sourceDirectory: z.string().optional(),
  updatedAt: z.number().optional(),
});
export type WorkflowFavorite = z.infer<typeof workflowFavoriteSchema>;

export const workflowManagementStateSchema = z.object({
  revision: z.number().int().nonnegative(),
  workspaceId: z.string(),
  favorites: z.array(workflowFavoriteSchema),
  documents: z.array(workflowDocumentStateSchema),
  openOrder: z.array(workflowDocumentId),
  selectedDocumentId: workflowDocumentId.optional(),
  recent: z.array(workflowManagementTemplateKey).optional(),
});
export type WorkflowManagementState = z.infer<typeof workflowManagementStateSchema>;

export const workflowTemplateEntrySchema = z.object({
  templateKey: workflowManagementTemplateKey,
  name: z.string(),
  path: z.string(),
  sourceDirectory: z.string().optional(),
  resolvedPath: z.string().optional(),
  versionDigest: z.string().optional(),
  favorite: z.boolean(),
  available: z.boolean(),
  error: z.string().optional(),
  runCount: z.number().int().nonnegative(),
  latestRunAt: z.number().optional(),
});
export type WorkflowTemplateEntry = z.infer<typeof workflowTemplateEntrySchema>;

export const workflowHistoryEntrySchema = z.object({
  runId: z.uuid(),
  templateKey: workflowManagementTemplateKey,
  name: z.string(),
  path: z.string().optional(),
  sourceDirectory: z.string().optional(),
  request: z.string().optional(),
  startedAt: z.number().optional(),
  status: run.shape.status,
  outcome: run.shape.outcome,
  waitingStatus: waitingStatus.optional(),
  pendingCount: z.number().int().nonnegative(),
  unavailable: z.boolean().optional(),
  error: z.string().optional(),
});
export type WorkflowHistoryEntry = z.infer<typeof workflowHistoryEntrySchema>;

export const workflowHistoryGroupSchema = z.object({
  templateKey: workflowManagementTemplateKey,
  name: z.string(),
  path: z.string().optional(),
  sourceDirectory: z.string().optional(),
  runs: z.array(workflowHistoryEntrySchema),
  total: z.number().int().nonnegative(),
  nextCursor: z.string().optional(),
});
export type WorkflowHistoryGroup = z.infer<typeof workflowHistoryGroupSchema>;

export const workflowManagementCountsSchema = z.object({
  unsaved: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  approval: z.number().int().nonnegative(),
  input: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});
export type WorkflowManagementCounts = z.infer<typeof workflowManagementCountsSchema>;

export const workflowDocumentOpenSource = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("template"),
    path: z.string().min(1).max(4096),
    sourceDirectory: workflowSourceDirectory,
    templateKey: workflowManagementTemplateKey.optional(),
  }),
  z.object({
    kind: z.literal("history"),
    runId: z.uuid(),
    mode: z.enum(["view", "draft"]).default("view"),
  }),
  z.object({ kind: z.literal("current"), runId: z.uuid().optional() }),
]);
export type WorkflowDocumentOpenSource = z.infer<typeof workflowDocumentOpenSource>;

export const readWorkflowManagement = defineRpc({
  name: "orchestration.workflow.manage.list",
  input: agent,
  output: z.object({
    workspaceId: z.string(),
    revision: z.number().int().nonnegative(),
    templates: z.array(workflowTemplateEntrySchema),
    documents: z.array(workflowDocumentSummarySchema),
    history: z.array(workflowHistoryGroupSchema),
    openOrder: z.array(workflowDocumentId),
    selectedDocumentId: workflowDocumentId.optional(),
    recent: z.array(workflowManagementTemplateKey).optional(),
    counts: workflowManagementCountsSchema,
  }),
});
export type WorkflowManagementView = z.infer<typeof readWorkflowManagement.output>;

export const readWorkflowHistoryPage = defineRpc({
  name: "orchestration.workflow.history.page",
  input: agent.extend({
    templateKey: workflowManagementTemplateKey,
    cursor: z.string().optional(),
    limit: z.number().int().positive().max(200).default(50),
  }),
  output: z.object({
    entries: z.array(workflowHistoryEntrySchema),
    total: z.number().int().nonnegative(),
    nextCursor: z.string().optional(),
  }),
});

export const readWorkflowDocument = defineRpc({
  name: "orchestration.workflow.document.read",
  input: agent.extend({
    source: workflowDocumentOpenSource,
    documentId: workflowDocumentId.optional(),
  }),
  output: z.object({
    documentId: workflowDocumentId,
    templateKey: workflowManagementTemplateKey,
    path: z.string(),
    resolvedPath: z.string().optional(),
    versionDigest: z.string().optional(),
    source: z.string(),
    digest: z.string(),
    origin: z.enum(["template", "history-draft", "current", "history-view"]),
    runId: z.uuid().optional(),
    versionChanged: z.boolean().optional(),
    notice: z.string().optional(),
  }),
});

export const openWorkflowDocument = defineRpc({
  name: "orchestration.workflow.document.open",
  input: agent.extend({
    source: workflowDocumentOpenSource,
    documentId: workflowDocumentId.optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
  output: z.object({
    documentId: workflowDocumentId,
    templateKey: workflowManagementTemplateKey,
    path: z.string(),
    resolvedPath: z.string().optional(),
    versionDigest: z.string().optional(),
    source: z.string(),
    digest: z.string(),
    origin: z.enum(["template", "history-draft", "current", "history-view"]),
    runId: z.uuid().optional(),
    versionChanged: z.boolean().optional(),
    notice: z.string().optional(),
    persisted: z.boolean(),
    revision: z.number().int().nonnegative(),
  }),
});

export const readWorkflowManagementState = defineRpc({
  name: "orchestration.workflow.state.read",
  input: agent,
  output: z.object({ state: workflowManagementStateSchema }),
});

export const writeWorkflowManagementState = defineRpc({
  name: "orchestration.workflow.state.write",
  input: agent.extend({
    workspaceId: z.string().min(1),
    expectedRevision: z.number().int().nonnegative(),
    openOrder: z.array(workflowDocumentId).optional(),
    selectedDocumentId: workflowDocumentId.nullable().optional(),
    documents: z.array(workflowDocumentStateSchema).optional(),
    removeDocuments: z.array(workflowDocumentId).optional(),
    recent: z.array(workflowManagementTemplateKey).optional(),
  }),
  output: z.object({ state: workflowManagementStateSchema }),
});

export const setWorkflowFavorite = defineRpc({
  name: "orchestration.workflow.favorite.set",
  input: agent.extend({
    workspaceId: z.string().min(1),
    templateKey: workflowManagementTemplateKey,
    favorite: z.boolean(),
    path: z.string().optional(),
    sourceDirectory: workflowSourceDirectory,
    name: z.string().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
  output: z.object({ state: workflowManagementStateSchema }),
});

export const workflowFileAction = z.enum(["copy", "rename", "delete"]);
export type WorkflowFileAction = z.infer<typeof workflowFileAction>;

const workflowFileRequest = z.object({
  workspaceId: z.string().min(1),
  action: workflowFileAction,
  path: z.string().min(1).max(4096),
  sourceDirectory: workflowSourceDirectory,
  targetPath: z.string().min(1).max(4096).optional(),
});

export const previewWorkflowFileAction = defineRpc({
  name: "orchestration.workflow.file.preview",
  input: agent.extend(workflowFileRequest.shape),
  output: z.object({
    action: workflowFileAction,
    path: z.string(),
    targetPath: z.string().optional(),
    name: z.string(),
    impact: z.string(),
    preservesHistory: z.boolean(),
    conflict: z.boolean().optional(),
    error: z.string().optional(),
    confirmation: z.string().optional(),
  }),
});

export const applyWorkflowFileAction = defineRpc({
  name: "orchestration.workflow.file.apply",
  input: agent.extend(
    workflowFileRequest.extend({
      confirmation: z.string().optional(),
      expectedRevision: z.number().int().nonnegative().optional(),
    }).shape,
  ),
  output: z.object({
    path: z.string(),
    previousPath: z.string().optional(),
    state: workflowManagementStateSchema,
  }),
});

export const observeWorkflowManagement = defineSubscription({
  name: "orchestration.workflow.manage.observe",
  input: agent,
  event: z.object({
    workspaceId: z.string(),
    revision: z.number().int().nonnegative(),
    documents: z.array(workflowDocumentSummarySchema).optional(),
    counts: workflowManagementCountsSchema.optional(),
  }),
});
