import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const role = z.enum(["worker", "explore", "verifier"]);
export const assignmentStatus = z.enum([
  "queued",
  "running",
  "needs_summary",
  "succeeded",
  "failed",
  "canceled",
]);
export const spaceStatus = z.enum(["active", "done"]);
export const relativePath = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(
    (value) => !value.startsWith("/") && !value.split(/[\\/]/).includes(".."),
    "Path must stay inside the workspace",
  );

export const segment = z.object({
  id: z.string(),
  note: z.string(),
  startedAt: z.string(),
});
export const briefRefresh = z.object({
  state: z.enum(["queued", "running", "saved", "failed"]),
  requested: z.number().int(),
  started: z.number().int(),
  coordinatorAgentId: z.string(),
  assignmentId: z.string(),
  triggeredAt: z.string(),
  updatedAt: z.string().nullable(),
  error: z.string().nullable(),
});
export const fixedWorkflowPath = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !value.includes("\\") &&
      !value.includes(":") &&
      value.endsWith(".py") &&
      value.split("/").every((part) => part && part !== "." && part !== ".."),
    "请选择事项工作区内的相对 .py 路径。",
  );
const workflowBinding = z.object({
  path: fixedWorkflowPath,
  directory: z.string(),
  identity: z.string(),
});
export const workflowReceipt = z.object({
  requestId: z.uuid(),
  runId: z.uuid().optional(),
  status: z.enum(["planning", "approval", "running", "done", "failed", "canceled"]),
  summary: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
});
export const space = z.object({
  id: z.string(),
  name: z.string(),
  goal: z.string(),
  projects: z.array(z.string()),
  context: z.string(),
  revision: z.number().int(),
  briefRefresh: briefRefresh.optional(),
  workflow: workflowBinding.optional(),
  status: spaceStatus,
  workerProvider: z.string().nullable(),
  workerModel: z.string().nullable(),
  longTaskId: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const assignment = z.object({
  id: z.string(),
  spaceId: z.string(),
  title: z.string(),
  brief: z.string(),
  role,
  status: assignmentStatus,
  workflow: workflowBinding
    .extend({
      requestId: z.uuid(),
      clientRequestId: z.string(),
      runId: z.uuid().optional(),
      stage: workflowReceipt.shape.status.optional(),
    })
    .optional(),
  agentId: z.string().nullable(),
  turnId: z.string().nullable().optional(),
  coordinatorAgentId: z.string(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  attempt: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const deliverable = z.object({
  id: z.string(),
  spaceId: z.string(),
  assignmentId: z.string(),
  path: relativePath,
  createdAt: z.string(),
});
export const decisionStatus = z.enum([
  "pending",
  "approved",
  "rejected",
  "resolved",
  "expired",
  "cancelled",
  "superseded",
]);
export const decisionKind = z.enum([
  "permission",
  "elicitation",
  "plan",
  "question",
  "confirmation",
]);
export const decisionParseStatus = z.enum(["ok", "failed", "missing"]);
export const decisionRisk = z.object({
  level: z.enum(["low", "medium", "high", "critical"]),
  reasons: z.array(z.string().max(1000)).max(20).default([]),
  source: z.string().trim().min(1).max(200).default("provider"),
});
export const decisionOption = z.object({
  id: z.string().trim().min(1).max(120),
  kind: z.string().trim().min(1).max(40),
  label: z.string().trim().min(1).max(500),
  scopePreview: z.string().max(4000).default(""),
});
export function decisionOptionSide(kind: string): "approve" | "reject" | "other" {
  const tokens = kind
    .trim()
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const has = (values: string[]) => tokens.some((token) => values.includes(token));
  if (
    has([
      "reject",
      "rejected",
      "deny",
      "denied",
      "decline",
      "declined",
      "no",
      "disallow",
      "disallowed",
    ])
  )
    return "reject";
  if (has(["not", "never", "non"])) return "reject";
  if (
    has([
      "approve",
      "approved",
      "accept",
      "accepted",
      "allow",
      "allowed",
      "confirm",
      "confirmed",
      "yes",
    ])
  )
    return "approve";
  return "other";
}
export const decisionResult = z.object({
  optionId: z.string(),
  note: z.string().max(4000).default(""),
  decidedBy: z.string(),
  decidedAt: z.string(),
  source: z.string(),
  idempotencyKey: z.string().nullable().default(null),
});
export const decision = z.object({
  id: z.string(),
  workspaceId: z.string().min(1),
  spaceId: z.string().min(1),
  assignmentId: z.string().min(1).nullable().default(null),
  agentId: z.string().min(1).nullable().default(null),
  provider: z.string().min(1),
  providerRequestId: z.string().min(1),
  kind: decisionKind,
  title: z.string(),
  summary: z.string().default(""),
  subject: z.string(),
  args: z.record(z.string(), z.unknown()).default({}),
  actionHash: z.string(),
  risk: decisionRisk,
  options: z.array(decisionOption).min(1),
  parseStatus: decisionParseStatus,
  status: decisionStatus,
  decision: decisionResult.nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string().nullable().default(null),
  closeIdempotencyKey: z.string().nullable().default(null),
  version: z.number().int().nonnegative().default(1),
  lastPublishedStatus: decisionStatus.nullable().default(null),
  auditRef: z.string(),
});
export const attentionState = z.enum([
  "needs-you",
  "waiting",
  "blocked",
  "done",
  "failed",
  "expired",
  "cancelled",
]);
export const attentionItem = z.object({
  id: z.string(),
  workspaceId: z.string().min(1),
  spaceId: z.string().min(1),
  decisionId: z.string().nullable().default(null),
  assignmentId: z.string().nullable().default(null),
  agentId: z.string().nullable().default(null),
  state: attentionState,
  priority: z.enum(["low", "medium", "high", "critical"]),
  reason: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  ackedBy: z.string().nullable().default(null),
  ackedAt: z.string().nullable().default(null),
  lastNotifiedAt: z.string().nullable().default(null),
  dedupeKey: z.string(),
  escalation: z.number().int().nonnegative().default(0),
});
export const auditAction = z.enum([
  "decision.create",
  "decision.respond",
  "decision.cancel",
  "decision.expire",
  "decision.supersede",
  "attention.ack",
  "attention.notify",
  "review.batch",
]);
export const auditEvent = z.object({
  id: z.string(),
  workspaceId: z.string().min(1),
  spaceId: z.string().nullable().default(null),
  decisionId: z.string().nullable().default(null),
  attentionId: z.string().nullable().default(null),
  batchId: z.string().nullable().default(null),
  action: auditAction,
  actor: z.string(),
  source: z.string(),
  optionId: z.string().nullable().default(null),
  note: z.string().nullable().default(null),
  actionHash: z.string().nullable().default(null),
  providerRequestId: z.string().nullable().default(null),
  timestamp: z.string(),
  result: z.string(),
  reason: z.string().nullable().default(null),
});
export const reviewBatchStatus = z.enum(["completed", "partial", "noop"]);
export const reviewBatchItemOutcome = z.enum([
  "decided",
  "replayed",
  "already_decided",
  "not_pending",
  "not_found",
  "invalid_option",
]);
export const reviewBatchItemResult = z.object({
  decisionId: z.string(),
  outcome: reviewBatchItemOutcome,
  applied: z.boolean(),
  decisionStatus: decisionStatus.nullable(),
  optionId: z.string().nullable().default(null),
});
export const reviewBatch = z.object({
  id: z.string(),
  workspaceId: z.string().min(1),
  spaceId: z.string().nullable().default(null),
  assignmentId: z.string().nullable().default(null),
  decisionIds: z.array(z.string()),
  action: z.enum(["approve", "reject"]),
  note: z.string().default(""),
  diffRef: z.string().nullable().default(null),
  summary: z.string(),
  risk: decisionRisk,
  status: reviewBatchStatus,
  createdBy: z.string(),
  createdAt: z.string(),
  idempotencyKey: z.string().nullable().default(null),
  results: z.array(reviewBatchItemResult),
});
export const bunnyView = z.object({
  segment: segment.nullable(),
  spaces: z.array(space),
  assignments: z.array(assignment),
  deliverables: z.array(deliverable),
  decisions: z.array(decision).default([]),
  attention: z.array(attentionItem).default([]),
  audit: z.array(auditEvent).default([]),
  reviewBatches: z.array(reviewBatch).default([]),
});
export const fleetWorkspace = bunnyView.extend({
  id: z.string(),
  name: z.string(),
  directory: z.string().nullable(),
  source: z.literal("bunny").optional(),
  creationSource: z.enum(["bunny", "other", "unknown"]).optional(),
  activityAt: z.string().optional(),
});
export const fleetView = z.object({
  workspaces: z.array(fleetWorkspace),
});

export type Role = z.infer<typeof role>;
export type AssignmentStatus = z.infer<typeof assignmentStatus>;
export const assignmentResult = assignment.pick({
  title: true,
  status: true,
  summary: true,
  error: true,
});
export type AssignmentResult = z.infer<typeof assignmentResult>;
export function isBunnyChild(agent: {
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
}) {
  return Boolean(agent.metadata?.["bunny.assignment"] || agent.labels?.["bunny/role"]);
}
export function isOpen(task: Assignment) {
  return task.status === "queued" || task.status === "running" || task.status === "needs_summary";
}
export type Space = z.infer<typeof space>;
export type Assignment = z.infer<typeof assignment>;
export type Deliverable = z.infer<typeof deliverable>;
export type BunnyView = z.infer<typeof bunnyView>;
export type FleetView = z.infer<typeof fleetView>;
export type FleetWorkspace = z.infer<typeof fleetWorkspace>;
export type Segment = z.infer<typeof segment>;
export type DecisionStatus = z.infer<typeof decisionStatus>;
export type DecisionKind = z.infer<typeof decisionKind>;
export type DecisionParseStatus = z.infer<typeof decisionParseStatus>;
export type DecisionRisk = z.infer<typeof decisionRisk>;
export type DecisionOption = z.infer<typeof decisionOption>;
export type DecisionResult = z.infer<typeof decisionResult>;
export type Decision = z.infer<typeof decision>;
export type AttentionState = z.infer<typeof attentionState>;
export type AttentionItem = z.infer<typeof attentionItem>;
export type AuditAction = z.infer<typeof auditAction>;
export type AuditEvent = z.infer<typeof auditEvent>;
export type ReviewBatchStatus = z.infer<typeof reviewBatchStatus>;
export type ReviewBatchItemResult = z.infer<typeof reviewBatchItemResult>;
export type ReviewBatch = z.infer<typeof reviewBatch>;

const workspaceId = z.string().min(1);
const spaceId = z.string().min(1);
const name = z.string().trim().min(1).max(80);
const goal = z.string().trim().min(1).max(2000);
const projects = z.array(z.string().trim().min(1).max(200)).max(20);
const context = z.string().max(100_000);

const bunnyEvent = z.discriminatedUnion("type", [
  fleetView.extend({ type: z.literal("snapshot") }),
  z.object({ type: z.literal("workspace"), workspace: fleetWorkspace }),
  z.object({ type: z.literal("remove"), id: workspaceId }),
]);
export type BunnyEvent = z.infer<typeof bunnyEvent>;

export function applyBunnyEvent(previous: FleetView | null, event: BunnyEvent): FleetView {
  if (event.type === "snapshot") return { workspaces: event.workspaces };
  const workspaces = previous?.workspaces.slice() ?? [];
  if (event.type === "remove")
    return { workspaces: workspaces.filter((item) => item.id !== event.id) };
  const index = workspaces.findIndex((item) => item.id === event.workspace.id);
  if (index >= 0) workspaces[index] = event.workspace;
  else workspaces.push(event.workspace);
  if (index < 0 || previous?.workspaces[index].name !== event.workspace.name)
    workspaces.sort((a, b) => a.name.localeCompare(b.name));
  return { workspaces };
}

export const watchBunny = defineSubscription({
  name: "bunny.watch",
  input: z.object({ attempt: z.number().int().nonnegative().optional() }),
  event: bunnyEvent,
});
export const enableBunny = defineRpc({
  name: "bunny.enable",
  input: z.object({ agentId: z.string().min(1), enabled: z.boolean() }),
  output: z.object({
    enabled: z.boolean(),
    reloaded: z.boolean(),
    needsReopen: z.boolean().optional(),
  }),
});
const workspaceWorktree = z.strictObject({
  workspaceId: z.string().min(1),
  action: z.enum(["branch-off", "checkout"]).optional(),
  refName: z.string().trim().min(1).max(255).optional(),
  branchName: z.string().trim().min(1).max(255).optional(),
  worktreeSlug: z.string().trim().min(1).max(255).optional(),
});
const workspaceOptions = z.strictObject({
  title: z.string().trim().min(1).max(120),
  directory: z.string().trim().min(1).max(4096).optional(),
  worktree: workspaceWorktree.optional(),
});
export const workspaceRequest = workspaceOptions.extend({
  requestId: z.string().trim().min(1).max(128),
});
const createdWorkspace = z.object({
  workspaceId,
  name: z.string(),
  directory: z.string().nullable(),
});
export type CreatedWorkspace = z.infer<typeof createdWorkspace>;
export type WorkspaceOptions = z.infer<typeof workspaceOptions>;
export type WorkspaceWorktreeOptions = z.infer<typeof workspaceWorktree>;
export const createWorkspace = defineRpc({
  name: "bunny.workspace.create",
  input: workspaceRequest.extend({
    agentId: z.string().min(1),
  }),
  output: createdWorkspace,
});
export const createSpace = defineRpc({
  name: "bunny.space.create",
  input: z.object({
    workspaceId,
    name,
    goal,
    projects: projects.optional(),
    requestId: z.string().trim().min(1).max(128).optional(),
  }),
  output: space,
});
export const updateSpace = defineRpc({
  name: "bunny.space.update",
  input: z.object({
    workspaceId,
    spaceId,
    name: name.optional(),
    goal: goal.optional(),
    projects: projects.optional(),
    status: spaceStatus.optional(),
  }),
  output: space,
});
export const writeContext = defineRpc({
  name: "bunny.space.context",
  input: z.object({
    workspaceId,
    spaceId,
    revision: z.number().int(),
    context,
  }),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("saved"), revision: z.number().int() }),
    z.object({ status: z.literal("conflict"), revision: z.number().int(), context: z.string() }),
  ]),
});
export const bindWorkflow = defineRpc({
  name: "bunny.space.workflow.bind",
  input: z.object({
    workspaceId,
    spaceId,
    agentId: z.string().min(1),
    path: fixedWorkflowPath.nullable(),
  }),
  output: space,
});
export const createAssignment = defineRpc({
  name: "bunny.assignment.create",
  input: z.object({
    workspaceId,
    agentId: z.string().min(1),
    spaceId,
    title: z.string().trim().min(1).max(120),
    brief: z.string().trim().min(1).max(8000),
    role: role.optional(),
    mode: z.enum(["agent", "workflow"]).optional(),
    requestId: z.string().trim().min(1).max(128).optional(),
    expectedWorkflowPath: fixedWorkflowPath.optional(),
  }),
  output: assignment,
});
export const setLongTask = defineRpc({
  name: "bunny.space.long_task",
  input: z.object({
    workspaceId,
    spaceId,
    assignmentId: z.string().min(1).nullable(),
  }),
  output: space,
});
export const cleanupAssignments = defineRpc({
  name: "bunny.assignment.cleanup",
  input: z.object({
    workspaceId,
    spaceId: spaceId.optional(),
    agentId: z.string().min(1),
  }),
  output: z.object({
    removedAssignmentIds: z.array(z.string()),
    removedDeliverableIds: z.array(z.string()),
    removedCount: z.number().int().nonnegative(),
  }),
});
export const retryBriefRefresh = defineRpc({
  name: "bunny.space.brief.retry",
  input: z.object({ workspaceId, spaceId }),
  output: z.object({}),
});
export const deleteAssignment = defineRpc({
  name: "bunny.assignment.delete",
  input: z.object({
    workspaceId,
    agentId: z.string().min(1),
    assignmentId: z.string().min(1),
  }),
  output: z.object({ removed: z.boolean() }),
});
export const retryAssignment = defineRpc({
  name: "bunny.assignment.retry",
  input: z.object({
    workspaceId,
    agentId: z.string().min(1),
    assignmentId: z.string().min(1),
  }),
  output: assignment,
});
export const newSegment = defineRpc({
  name: "bunny.segment",
  input: z.object({
    workspaceId,
    agentId: z.string().min(1),
    note: z.string().trim().max(500).optional(),
  }),
  output: segment,
});
export const decisionRespondResult = z.object({
  outcome: z.enum(["decided", "replayed", "already_decided", "not_pending"]),
  applied: z.boolean(),
  decision,
});
export const decisionCloseResult = z.object({
  outcome: z.enum(["closed", "already_closed", "already_decided"]),
  applied: z.boolean(),
  decision,
});
export const attentionAckResult = z.object({
  applied: z.boolean(),
  attention: attentionItem,
});
export const reviewBatchResult = z.object({
  batch: reviewBatch,
  decisions: z.array(decision),
});
const decisionTitle = z.string().trim().min(1).max(500);
const decisionSummary = z.string().max(8000);
const decisionSubject = z.string().trim().min(1).max(2000);
const decisionArgs = z.record(z.string(), z.unknown());
const decisionOptions = z.array(decisionOption).min(1).max(20);
const decisionKey = z.string().trim().min(1).max(200);
export const createDecision = defineRpc({
  name: "bunny.decision.create",
  input: z.object({
    workspaceId: workspaceId.optional(),
    agentId: z.string().min(1),
    spaceId: spaceId.optional(),
    assignmentId: z.string().min(1).optional(),
    provider: z.string().trim().min(1).max(80).optional(),
    providerRequestId: z.string().trim().min(1).max(200).optional(),
    kind: decisionKind,
    title: decisionTitle,
    summary: decisionSummary.optional(),
    subject: decisionSubject,
    args: decisionArgs.optional(),
    risk: decisionRisk.optional(),
    options: decisionOptions.optional(),
    parseStatus: decisionParseStatus.optional(),
    expiresAt: z.string().min(1).optional(),
    idempotencyKey: decisionKey.optional(),
  }),
  output: decision,
});
export const listDecisions = defineRpc({
  name: "bunny.decision.list",
  input: z.object({
    workspaceId: workspaceId.optional(),
    spaceId: spaceId.optional(),
    assignmentId: z.string().min(1).optional(),
    agentId: z.string().min(1).optional(),
    status: decisionStatus.optional(),
  }),
  output: z.object({ decisions: z.array(decision) }),
});
export const respondDecision = defineRpc({
  name: "bunny.decision.respond",
  input: z.object({
    workspaceId,
    decisionId: z.string().min(1),
    optionId: z.string().min(1),
    note: z.string().max(4000).optional(),
    decidedBy: z.string().trim().min(1).max(200).optional(),
    source: z.string().trim().min(1).max(80).optional(),
    idempotencyKey: decisionKey.optional(),
  }),
  output: decisionRespondResult,
});
export const cancelDecision = defineRpc({
  name: "bunny.decision.cancel",
  input: z.object({
    workspaceId,
    decisionId: z.string().min(1),
    actor: z.string().trim().min(1).max(200).optional(),
    source: z.string().trim().min(1).max(80).optional(),
    reason: z.string().max(4000).optional(),
    idempotencyKey: decisionKey.optional(),
  }),
  output: decisionCloseResult,
});
export const expireDecision = defineRpc({
  name: "bunny.decision.expire",
  input: z.object({
    workspaceId,
    decisionId: z.string().min(1),
    actor: z.string().trim().min(1).max(200).optional(),
    source: z.string().trim().min(1).max(80).optional(),
    reason: z.string().max(4000).optional(),
    idempotencyKey: decisionKey.optional(),
  }),
  output: decisionCloseResult,
});
export const listAttention = defineRpc({
  name: "bunny.attention.list",
  input: z.object({
    workspaceId: workspaceId.optional(),
    spaceId: spaceId.optional(),
    decisionId: z.string().min(1).optional(),
    state: attentionState.optional(),
    unackedOnly: z.boolean().optional(),
  }),
  output: z.object({ attention: z.array(attentionItem) }),
});
export const ackAttention = defineRpc({
  name: "bunny.attention.ack",
  input: z.object({
    workspaceId,
    attentionId: z.string().min(1),
    ackedBy: z.string().trim().min(1).max(200).optional(),
    source: z.string().trim().min(1).max(80).optional(),
  }),
  output: attentionAckResult,
});
export const reviewBatchRpc = defineRpc({
  name: "bunny.review.batch",
  input: z.object({
    workspaceId,
    decisionIds: z.array(z.string().min(1)).min(1).max(100),
    action: z.enum(["approve", "reject"]),
    note: z.string().max(4000).optional(),
    decidedBy: z.string().trim().min(1).max(200).optional(),
    source: z.string().trim().min(1).max(80).optional(),
    idempotencyKey: decisionKey.optional(),
  }),
  output: reviewBatchResult,
});
