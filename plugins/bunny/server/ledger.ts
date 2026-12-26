import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  assignment,
  attentionItem,
  auditEvent,
  bunnyView,
  decision,
  decisionOption,
  decisionOptionSide,
  decisionResult,
  decisionRisk,
  relativePath,
  reviewBatch,
  space,
  type Assignment,
  type AttentionItem,
  type AuditEvent,
  type Decision,
  type DecisionKind,
  type DecisionOption,
  type DecisionParseStatus,
  type DecisionRisk,
  isOpen,
  type BunnyView,
  type Deliverable,
  type ReviewBatch,
  type ReviewBatchItemResult,
  type Role,
  type Segment,
  type Space,
} from "../shared/contracts.js";

interface Bucket {
  segments: Segment[];
  spaces: Space[];
  assignments: Assignment[];
  deliverables: Deliverable[];
  decisions: Decision[];
  attention: AttentionItem[];
  audit: AuditEvent[];
  reviewBatches: ReviewBatch[];
  spaceRequests?: Record<string, string>;
  workflowRequests?: Record<string, string>;
  decisionRequests?: Record<string, string>;
  pendingBriefs?: Record<string, { started: number; revision: number; context: string }>;
}

interface AssignmentSource {
  agentId?: string;
  attempt?: number;
}

export interface CreateDecisionInput {
  spaceId: string;
  assignmentId?: string | null;
  agentId?: string | null;
  provider?: string;
  providerRequestId?: string;
  kind: DecisionKind;
  title: string;
  summary?: string;
  subject: string;
  args?: Record<string, unknown>;
  actionHash?: string;
  risk?: { level?: DecisionRisk["level"]; reasons?: string[]; source?: string };
  options?: DecisionOption[];
  parseStatus?: DecisionParseStatus;
  expiresAt?: string | null;
  idempotencyKey?: string;
  createdBy?: string;
  source?: string;
}

export interface DecisionRespondInput {
  optionId: string;
  note?: string;
  decidedBy: string;
  source?: string;
  idempotencyKey?: string;
}

export interface DecisionCloseInput {
  actor: string;
  source?: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface ReviewBatchInput {
  decisionIds: string[];
  action: "approve" | "reject";
  note?: string;
  decidedBy: string;
  source?: string;
  idempotencyKey?: string;
}

interface Root {
  version: 1;
  workspaces: Record<string, Bucket>;
}

export class ContextConflictError extends Error {
  constructor(
    readonly revision: number,
    readonly context: string,
  ) {
    super(
      `SPACE_CONTEXT_CONFLICT revision=${revision}\n${
        context.length > 4000
          ? `${context.slice(0, 4000)}\n…[truncated, read the brief again]`
          : context
      }`,
    );
    this.name = "ContextConflictError";
  }
}

function emptyBucket(): Bucket {
  return {
    segments: [],
    spaces: [],
    assignments: [],
    deliverables: [],
    decisions: [],
    attention: [],
    audit: [],
    reviewBatches: [],
  };
}

const ledgerDate = z.iso.date();
const legacyMonths = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
const legacyWeekdays = "sun mon tue wed thu fri sat".split(" ");

function normalizedAssignmentOffset(zone: string): string | undefined {
  if (!zone || /^(?:Z|GMT|UTC)$/i.test(zone)) return zone ? "Z" : "";
  const compact = zone.replace(":", "");
  const hour = compact.slice(1, 3);
  const minute = compact.slice(3);
  if (Number(hour) > 23 || Number(minute) > 59) return undefined;
  return `${compact[0]}${hour}:${minute}`;
}

const isoAssignmentDate =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](?<hour>\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(?<zone>Z|[+-]\d{2}:?\d{2})?)?$/i;

function isoAssignmentTimestamp(date: string): number | undefined {
  const match = isoAssignmentDate.exec(date);
  if (!match) return undefined;
  const [, calendar, hour, minute = "00", second = "00", fraction = "", zone = ""] = match;
  if (!ledgerDate.safeParse(calendar).success) return NaN;
  if (hour === undefined) return Date.parse(calendar!);
  const offset = normalizedAssignmentOffset(zone);
  if (offset === undefined || Number(hour) > 24 || Number(minute) > 59 || Number(second) > 59)
    return NaN;
  // ISO permits 24:00 only at the exact end-of-day boundary.
  if (hour === "24" && (minute !== "00" || second !== "00" || /[1-9]/.test(fraction))) return NaN;
  return Date.parse(`${calendar}T${hour}:${minute}:${second}${fraction}${offset}`);
}

function rfcAssignmentTimestamp(date: string): number | undefined {
  const match =
    /^(?:(Mon|Tue|Wed|Thu|Fri|Sat|Sun), )?(\d{1,2}) ([a-z]{3}) (\d{4}) (\d{2}):(\d{2})(?::(\d{2}))? (GMT|UTC|[+-]\d{4})$/i.exec(
      date,
    );
  if (!match) return undefined;
  const [, weekday, day, name, year, hour, minute, second = "00", zone] = match;
  if (Number(year) < 1900 || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59)
    return NaN;
  const offset = normalizedAssignmentOffset(zone!);
  if (offset === undefined) return NaN;
  const month = legacyMonths.indexOf(name!.toLowerCase()) + 1;
  const calendar = `${year}-${String(month).padStart(2, "0")}-${day!.padStart(2, "0")}`;
  if (!ledgerDate.safeParse(calendar).success) return NaN;
  // Verify the weekday against the source date before applying its offset.
  const weekdayIndex = new Date(`${calendar}T00:00:00Z`).getUTCDay();
  if (weekday && legacyWeekdays[weekdayIndex] !== weekday.toLowerCase()) return NaN;
  return Date.parse(`${calendar}T${hour}:${minute}:${second}${offset}`);
}

const slashAssignmentDate = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

function slashAssignmentTimestamp(date: string): number | undefined {
  const match = slashAssignmentDate.exec(date);
  if (!match) return undefined;
  const [, month, day, year] = match;
  // Legacy slash parsing can reinterpret a zero-padded year as 19xx or 20xx.
  if (Number(year) < 100) return NaN;
  const calendar = `${year}-${month!.padStart(2, "0")}-${day!.padStart(2, "0")}`;
  return ledgerDate.safeParse(calendar).success ? Date.parse(`${calendar}T00:00:00`) : NaN;
}

function assignmentTimestamp(value: unknown, mode: "read" | "cleanup"): number {
  if (value === 0) return 0;
  if (typeof value !== "string") return NaN;
  const date = value.trim();
  if (/^[+-]?0+$/.test(date)) return NaN;
  // NaN means a supported format with invalid fields, so never try to reinterpret it.
  return (
    isoAssignmentTimestamp(date) ??
    rfcAssignmentTimestamp(date) ??
    slashAssignmentTimestamp(date) ??
    (mode === "read" ? Date.parse(date) : NaN)
  );
}

function normalizeAssignmentDate(value: unknown): string {
  const timestamp = assignmentTimestamp(value, "read");
  if (!Number.isFinite(timestamp)) return "";
  if (typeof value !== "string") return new Date(timestamp).toISOString();
  const date = value.trim();
  const iso = isoAssignmentDate.exec(date)?.groups;
  // Share the ledger's resolved instant with clients in other time zones.
  return slashAssignmentDate.test(date) || (iso?.hour !== undefined && iso.zone === undefined)
    ? new Date(timestamp).toISOString()
    : value;
}

function assignmentForRead(item: Assignment) {
  return {
    ...item,
    createdAt: normalizeAssignmentDate(item.createdAt),
    updatedAt: normalizeAssignmentDate(item.updatedAt),
  };
}

function normalizeBucket(bucket: Bucket) {
  bucket.decisions ??= [];
  for (const item of bucket.decisions) item.lastPublishedStatus ??= null;
  bucket.attention ??= [];
  bucket.audit ??= [];
  bucket.reviewBatches ??= [];
  return bucket;
}

const riskRank: Record<DecisionRisk["level"], number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

function defaultOptions(): DecisionOption[] {
  return [
    { id: "approve", kind: "approve", label: "Approve", scopePreview: "" },
    { id: "reject", kind: "reject", label: "Reject", scopePreview: "" },
  ];
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

function actionHashFor(kind: DecisionKind, subject: string, args: Record<string, unknown>) {
  return createHash("sha256").update(stableStringify({ kind, subject, args })).digest("hex");
}

function appendAudit(
  bucket: Bucket,
  workspaceId: string,
  input: {
    spaceId?: string | null;
    decisionId?: string | null;
    attentionId?: string | null;
    batchId?: string | null;
    action: AuditEvent["action"];
    actor: string;
    source: string;
    optionId?: string | null;
    note?: string | null;
    actionHash?: string | null;
    providerRequestId?: string | null;
    timestamp?: string;
    result: string;
    reason?: string | null;
  },
) {
  const event = auditEvent.parse({
    id: id("au"),
    workspaceId,
    spaceId: input.spaceId ?? null,
    decisionId: input.decisionId ?? null,
    attentionId: input.attentionId ?? null,
    batchId: input.batchId ?? null,
    action: input.action,
    actor: input.actor,
    source: input.source,
    optionId: input.optionId ?? null,
    note: input.note ?? null,
    actionHash: input.actionHash ?? null,
    providerRequestId: input.providerRequestId ?? null,
    timestamp: input.timestamp ?? now(),
    result: input.result,
    reason: input.reason ?? null,
  });
  bucket.audit.push(event);
  return event;
}

function updateAttentionForDecision(
  bucket: Bucket,
  current: Decision,
  state: AttentionItem["state"],
  reason: string,
  stamp: string,
) {
  for (const item of bucket.attention) {
    if (item.decisionId !== current.id) continue;
    item.state = state;
    item.reason = reason;
    item.updatedAt = stamp;
  }
}

function updateAssignmentForDecision(
  bucket: Bucket,
  current: Decision,
  status: Decision["status"],
  note: string | undefined,
  stamp: string,
) {
  if (!current.assignmentId) return;
  const task = bucket.assignments.find(
    (item) => item.id === current.assignmentId && item.spaceId === current.spaceId,
  );
  if (!task) return;
  const line = `决策「${current.title}」：${status}${note ? `（${note}）` : ""}`;
  task.summary = task.summary ? `${task.summary}\n${line}` : line;
  task.updatedAt = stamp;
}

function closePendingDecision(
  bucket: Bucket,
  workspaceId: string,
  current: Decision,
  status: "cancelled" | "expired" | "superseded",
  input: DecisionCloseInput,
  stamp: string,
) {
  current.status = status;
  current.updatedAt = stamp;
  current.version += 1;
  if (input.idempotencyKey) current.closeIdempotencyKey = input.idempotencyKey;
  updateAttentionForDecision(
    bucket,
    current,
    status === "expired" ? "expired" : "cancelled",
    `${current.title} · ${status}`,
    stamp,
  );
  updateAssignmentForDecision(bucket, current, status, input.reason, stamp);
  let action: AuditEvent["action"] = "decision.cancel";
  if (status === "expired") action = "decision.expire";
  else if (status === "superseded") action = "decision.supersede";
  appendAudit(bucket, workspaceId, {
    spaceId: current.spaceId,
    decisionId: current.id,
    action,
    actor: input.actor,
    source: input.source ?? "bunny",
    actionHash: current.actionHash,
    providerRequestId: current.providerRequestId,
    result: status,
    reason: input.reason ?? null,
    timestamp: stamp,
  });
}

function closedDecisionResponse(
  current: Decision,
  idempotencyKey?: string,
): {
  outcome: "replayed" | "already_decided" | "not_pending";
  applied: false;
  optionId: string | null;
} | null {
  if (current.status === "pending") return null;
  if (current.decision && idempotencyKey && current.decision.idempotencyKey === idempotencyKey)
    return { outcome: "replayed", applied: false, optionId: current.decision.optionId };
  if (
    current.status === "approved" ||
    current.status === "rejected" ||
    current.status === "resolved"
  )
    return {
      outcome: "already_decided",
      applied: false,
      optionId: current.decision?.optionId ?? null,
    };
  return {
    outcome: "not_pending",
    applied: false,
    optionId: current.decision?.optionId ?? null,
  };
}

function respondInBucket(
  bucket: Bucket,
  workspaceId: string,
  current: Decision,
  input: DecisionRespondInput & { batchId?: string | null },
  stamp: string,
): {
  outcome: "decided" | "replayed" | "already_decided" | "not_pending" | "invalid_option";
  applied: boolean;
  optionId: string | null;
} {
  const closed = closedDecisionResponse(current, input.idempotencyKey);
  if (closed) return closed;
  if (current.expiresAt && Date.parse(current.expiresAt) <= Date.parse(stamp)) {
    closePendingDecision(
      bucket,
      workspaceId,
      current,
      "expired",
      { actor: "system", source: "expiry", reason: "Decision expired before response." },
      stamp,
    );
    return { outcome: "not_pending", applied: false, optionId: null };
  }
  const option = current.options.find((item) => item.id === input.optionId);
  if (!option) return { outcome: "invalid_option", applied: false, optionId: null };
  const side = decisionOptionSide(option.kind);
  let status: Decision["status"] = "resolved";
  if (side === "reject") status = "rejected";
  else if (side === "approve") status = "approved";
  current.status = status;
  current.decision = decisionResult.parse({
    optionId: option.id,
    note: input.note ?? "",
    decidedBy: input.decidedBy,
    decidedAt: stamp,
    source: input.source ?? "bunny",
    idempotencyKey: input.idempotencyKey ?? null,
  });
  current.updatedAt = stamp;
  current.version += 1;
  updateAttentionForDecision(bucket, current, "done", `${current.title} · ${status}`, stamp);
  updateAssignmentForDecision(bucket, current, status, input.note, stamp);
  appendAudit(bucket, workspaceId, {
    spaceId: current.spaceId,
    decisionId: current.id,
    batchId: input.batchId ?? null,
    action: "decision.respond",
    actor: input.decidedBy,
    source: input.source ?? "bunny",
    optionId: option.id,
    note: input.note ?? "",
    actionHash: current.actionHash,
    providerRequestId: current.providerRequestId,
    timestamp: stamp,
    result: status,
  });
  return { outcome: "decided", applied: true, optionId: option.id };
}

function decisionRiskFor(input?: CreateDecisionInput["risk"]): DecisionRisk {
  return decisionRisk.parse({
    level: input?.level ?? "low",
    reasons: input?.reasons ?? [],
    source: input?.source ?? "bunny",
  });
}

function decisionOptionsFor(input?: DecisionOption[]): DecisionOption[] {
  const options = input?.length ? input : defaultOptions();
  return options.map((item) => decisionOption.parse(item));
}

function addDecisionAttention(
  bucket: Bucket,
  workspaceId: string,
  created: Decision,
  stamp: string,
) {
  const base = {
    workspaceId,
    spaceId: created.spaceId,
    decisionId: created.id,
    assignmentId: created.assignmentId,
    agentId: created.agentId,
    priority: created.risk.level,
    createdAt: stamp,
    updatedAt: stamp,
    escalation: 0,
  };
  bucket.attention.push(
    attentionItem.parse({
      ...base,
      id: id("at"),
      state: "needs-you",
      reason: created.title,
      dedupeKey: `decision:${created.id}`,
    }),
  );
  if (!created.assignmentId) return;
  bucket.attention.push(
    attentionItem.parse({
      ...base,
      id: id("at"),
      state: "waiting",
      reason: `Waiting on decision: ${created.title}`,
      dedupeKey: `assignment:${created.assignmentId}:decision:${created.id}`,
    }),
  );
}

function decisionRequestScope(input: CreateDecisionInput) {
  return `${input.spaceId}|${input.assignmentId ?? ""}|${input.agentId ?? ""}`;
}

function decisionRequestKey(input: CreateDecisionInput) {
  return input.idempotencyKey ? `${decisionRequestScope(input)}|${input.idempotencyKey}` : null;
}

function findDecisionByRequest(bucket: Bucket, input: CreateDecisionInput) {
  if (!input.idempotencyKey) return undefined;
  const scopedKey = decisionRequestKey(input);
  const scopedId = scopedKey ? bucket.decisionRequests?.[scopedKey] : undefined;
  if (scopedId) return bucket.decisions.find((item) => item.id === scopedId);
  // Read legacy unscoped keys only when the saved binding still matches.
  const legacyId = bucket.decisionRequests?.[input.idempotencyKey];
  const legacy = legacyId ? bucket.decisions.find((item) => item.id === legacyId) : undefined;
  if (!legacy) return undefined;
  if (
    legacy.spaceId !== input.spaceId ||
    (legacy.assignmentId ?? null) !== (input.assignmentId ?? null) ||
    (legacy.agentId ?? null) !== (input.agentId ?? null)
  )
    return undefined;
  return legacy;
}

function reviewOneDecision(
  bucket: Bucket,
  workspaceId: string,
  decisionId: string,
  input: ReviewBatchInput,
  batchId: string,
  stamp: string,
): { result: ReviewBatchItemResult; decision?: Decision; risk?: DecisionRisk } {
  const current = bucket.decisions.find((item) => item.id === decisionId);
  if (!current)
    return {
      result: {
        decisionId,
        outcome: "not_found",
        applied: false,
        decisionStatus: null,
        optionId: null,
      },
    };
  if (
    current.status === "pending" &&
    current.expiresAt &&
    Date.parse(current.expiresAt) <= Date.parse(stamp)
  ) {
    closePendingDecision(
      bucket,
      workspaceId,
      current,
      "expired",
      { actor: "system", source: "expiry", reason: "Decision expired before review." },
      stamp,
    );
    return {
      result: {
        decisionId,
        outcome: "not_pending",
        applied: false,
        decisionStatus: current.status,
        optionId: null,
      },
      decision: structuredClone(current),
      risk: current.risk,
    };
  }
  const option = current.options.find((item) => decisionOptionSide(item.kind) === input.action);
  if (!option)
    return {
      result: {
        decisionId,
        outcome: "invalid_option",
        applied: false,
        decisionStatus: current.status,
        optionId: null,
      },
      decision: structuredClone(current),
      risk: current.risk,
    };
  const outcome = respondInBucket(
    bucket,
    workspaceId,
    current,
    {
      optionId: option.id,
      note: input.note,
      decidedBy: input.decidedBy,
      source: input.source ?? "batch",
      idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:${decisionId}` : undefined,
      batchId,
    },
    stamp,
  );
  return {
    result: {
      decisionId,
      outcome: outcome.outcome,
      applied: outcome.applied,
      decisionStatus: current.status,
      optionId: outcome.optionId,
    },
    decision: structuredClone(current),
    risk: current.risk,
  };
}

function existingReviewBatch(bucket: Bucket, key?: string) {
  if (!key) return null;
  const existing = bucket.reviewBatches.find((item) => item.idempotencyKey === key);
  if (!existing) return null;
  const decisions = existing.decisionIds
    .map((decisionId) => bucket.decisions.find((item) => item.id === decisionId))
    .filter((item): item is Decision => Boolean(item))
    .map((item) => structuredClone(item));
  return { batch: structuredClone(existing), decisions };
}

function batchSummary(
  results: ReviewBatchItemResult[],
  action: "approve" | "reject",
  total: number,
) {
  const approved = results.filter(
    (item) => item.applied && item.decisionStatus === "approved",
  ).length;
  const rejected = results.filter(
    (item) => item.applied && item.decisionStatus === "rejected",
  ).length;
  const matched = action === "approve" ? approved : rejected;
  let summary = `${matched} of ${total} ${action === "approve" ? "approved" : "rejected"}`;
  const invalid = results.filter((item) => item.outcome === "invalid_option").length;
  if (invalid) summary += `, ${invalid} invalid_option`;
  return summary;
}

function batchStatus(applied: number, total: number): ReviewBatch["status"] {
  if (applied === total) return "completed";
  if (applied > 0) return "partial";
  return "noop";
}

function collectBatch(
  bucket: Bucket,
  workspaceId: string,
  input: ReviewBatchInput,
  batchId: string,
  stamp: string,
) {
  const results: ReviewBatchItemResult[] = [];
  const decisions: Decision[] = [];
  let maxRisk: DecisionRisk = { level: "low", reasons: [], source: "batch" };
  for (const decisionId of input.decisionIds) {
    const item = reviewOneDecision(bucket, workspaceId, decisionId, input, batchId, stamp);
    results.push(item.result);
    if (item.decision) decisions.push(item.decision);
    if (item.risk && riskRank[item.risk.level] > riskRank[maxRisk.level]) maxRisk = item.risk;
  }
  return { results, decisions, maxRisk };
}

function matchesSource(current: Assignment, source?: AssignmentSource) {
  if (!source) return true;
  if (source.attempt !== undefined && (current.attempt ?? 0) !== source.attempt) return false;
  if (source.agentId && current.agentId && current.agentId !== source.agentId) return false;
  return true;
}

function changedSince(current: Assignment, expected: Assignment) {
  return (
    current.status !== expected.status ||
    current.turnId !== expected.turnId ||
    current.updatedAt !== expected.updatedAt ||
    current.agentId !== expected.agentId
  );
}

function queueBriefRefresh(bucket: Bucket, task: Assignment, stamp: string) {
  const current = bucket.spaces.find((item) => item.id === task.spaceId);
  if (!current) return;
  const prior = current.briefRefresh;
  current.briefRefresh = {
    state: prior?.state === "running" ? "running" : "queued",
    requested: (prior?.requested ?? 0) + 1,
    started: prior?.started ?? 0,
    coordinatorAgentId: task.coordinatorAgentId,
    assignmentId: task.id,
    triggeredAt: stamp,
    updatedAt: prior?.updatedAt ?? null,
    error: null,
  };
}

function now() {
  return new Date().toISOString();
}

function id(prefix: string) {
  return `${prefix}_${randomUUID()}`;
}

interface FixedWorkflowReceipt {
  requestId: string;
  runId?: string;
  status: NonNullable<NonNullable<Assignment["workflow"]>["stage"]>;
  retryAttempt?: number;
  summary?: string | null;
  error?: string | null;
}

function acceptsWorkflowReceipt(
  current: Assignment,
  workflow: NonNullable<Assignment["workflow"]>,
  receipt: FixedWorkflowReceipt,
  retryAttempt: number,
) {
  if (workflow.requestId !== receipt.requestId || retryAttempt < current.attempt) return false;
  if (workflow.runId && workflow.runId !== receipt.runId) return false;
  if (
    receipt.runId
      ? receipt.runId !== workflow.requestId
      : receipt.status !== "failed" || retryAttempt > 0
  )
    return false;
  return (
    isOpen(current) ||
    (current.status === "failed" && Boolean(workflow.runId) && retryAttempt > current.attempt)
  );
}

export class Ledger {
  private root: Root | null = null;
  private loading?: Promise<Root>;
  private chain: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(workspaceId: string) => void>();

  constructor(private readonly file: string) {}

  subscribeAll(listener: (workspaceId: string) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async workspaceIds() {
    const root = await this.load();
    return Object.keys(root.workspaces);
  }

  async nextDecisionExpiry() {
    const root = await this.load();
    let next: number | undefined;
    for (const bucket of Object.values(root.workspaces)) {
      for (const item of bucket.decisions) {
        if (item.status !== "pending" || !item.expiresAt) continue;
        const at = Date.parse(item.expiresAt);
        if (Number.isNaN(at)) continue;
        if (next === undefined || at < next) next = at;
      }
    }
    return next;
  }

  async locateSpace(spaceId: string) {
    const root = await this.load();
    for (const [workspaceId, bucket] of Object.entries(root.workspaces)) {
      const found = bucket.spaces.find((item) => item.id === spaceId);
      if (found) return { workspaceId, space: space.parse(found) };
    }
    return undefined;
  }

  async locateAssignment(assignmentId: string) {
    const root = await this.load();
    for (const [workspaceId, bucket] of Object.entries(root.workspaces)) {
      const found = bucket.assignments.find((item) => item.id === assignmentId);
      if (found)
        return {
          workspaceId,
          spaceId: found.spaceId,
          assignment: assignment.parse(assignmentForRead(found)),
        };
    }
    return undefined;
  }

  private parseView(bucket: Bucket): BunnyView {
    return bunnyView.parse({
      segment: bucket.segments.at(-1) ?? null,
      spaces: bucket.spaces,
      assignments: bucket.assignments.map(assignmentForRead),
      deliverables: bucket.deliverables,
      decisions: bucket.decisions ?? [],
      attention: bucket.attention ?? [],
      audit: bucket.audit ?? [],
      reviewBatches: bucket.reviewBatches ?? [],
    });
  }

  async readView(workspaceId: string): Promise<BunnyView> {
    return this.parseView(await this.readBucket(workspaceId));
  }

  async view(
    workspaceId: string,
    onExpired?: (expired: Decision[]) => Promise<void> | void,
  ): Promise<BunnyView> {
    const expired = await this.expireDueDecisions(workspaceId);
    if (expired.length && onExpired) await onExpired(expired);
    return this.readView(workspaceId);
  }

  async createSpace(
    workspaceId: string,
    input: { name: string; goal: string; projects?: string[]; requestId?: string },
  ) {
    return this.mutate(workspaceId, (bucket) => {
      if (input.requestId) {
        const existingId = bucket.spaceRequests?.[input.requestId];
        const existing = existingId
          ? bucket.spaces.find((item) => item.id === existingId)
          : undefined;
        if (existing) return space.parse(existing);
      }
      const stamp = now();
      const created = space.parse({
        id: id("sp"),
        name: input.name,
        goal: input.goal,
        projects: input.projects ?? [],
        context: "",
        revision: 1,
        status: "active",
        workerProvider: null,
        workerModel: null,
        longTaskId: null,
        createdAt: stamp,
        updatedAt: stamp,
      });
      bucket.spaces.push(created);
      if (input.requestId) {
        bucket.spaceRequests = {
          ...bucket.spaceRequests,
          [input.requestId]: created.id,
        };
      }
      return created;
    });
  }

  async updateSpace(
    workspaceId: string,
    spaceId: string,
    patch: {
      name?: string;
      goal?: string;
      projects?: string[];
      status?: Space["status"];
    },
  ) {
    return this.mutate(workspaceId, (bucket) => {
      const current = requireSpace(bucket, spaceId);
      if (patch.name !== undefined) current.name = patch.name;
      if (patch.goal !== undefined) current.goal = patch.goal;
      if (patch.projects !== undefined) current.projects = [...patch.projects];
      if (patch.status !== undefined) current.status = patch.status;
      current.updatedAt = now();
      return space.parse(current);
    });
  }

  async setLongTask(workspaceId: string, spaceId: string, assignmentId: string | null) {
    return this.mutate(workspaceId, (bucket) => {
      const current = requireSpace(bucket, spaceId);
      if (assignmentId !== null) {
        const task = bucket.assignments.find(
          (item) => item.id === assignmentId && item.spaceId === spaceId,
        );
        if (!task) throw new Error("Unknown assignment in this space.");
      }
      current.longTaskId = assignmentId;
      current.updatedAt = now();
      return space.parse(current);
    });
  }

  async createDecision(workspaceId: string, input: CreateDecisionInput) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId] ?? emptyBucket();
      const next = structuredClone(bucket);
      const existing = findDecisionByRequest(next, input);
      if (existing) return structuredClone(existing);
      let expiresAt: string | null = null;
      if (input.expiresAt) {
        const parsed = Date.parse(input.expiresAt);
        if (Number.isNaN(parsed)) throw new Error("Invalid expiresAt.");
        expiresAt = new Date(parsed).toISOString();
      }
      requireSpace(next, input.spaceId);
      if (input.assignmentId) {
        const task = next.assignments.find(
          (item) => item.id === input.assignmentId && item.spaceId === input.spaceId,
        );
        if (!task) throw new Error("Unknown assignment in this space.");
      }
      const stamp = now();
      const decisionId = id("dc");
      const providerRequestId = input.providerRequestId ?? id("req");
      const args = input.args ?? {};
      const actionHash = input.actionHash ?? actionHashFor(input.kind, input.subject, args);
      const risk = decisionRiskFor(input.risk);
      const options = decisionOptionsFor(input.options);
      const audit = appendAudit(next, workspaceId, {
        spaceId: input.spaceId,
        decisionId,
        action: "decision.create",
        actor: input.createdBy ?? "chief",
        source: input.source ?? "bunny",
        note: input.summary ?? null,
        actionHash,
        providerRequestId,
        timestamp: stamp,
        result: "pending",
      });
      const created = decision.parse({
        id: decisionId,
        workspaceId,
        spaceId: input.spaceId,
        assignmentId: input.assignmentId ?? null,
        agentId: input.agentId ?? null,
        provider: input.provider ?? "bunny",
        providerRequestId,
        kind: input.kind,
        title: input.title,
        summary: input.summary ?? "",
        subject: input.subject,
        args,
        actionHash,
        risk,
        options,
        parseStatus: input.parseStatus ?? "ok",
        status: "pending",
        decision: null,
        createdAt: stamp,
        updatedAt: stamp,
        expiresAt,
        closeIdempotencyKey: null,
        version: 1,
        lastPublishedStatus: null,
        auditRef: audit.id,
      });
      next.decisions.push(created);
      const requestKey = decisionRequestKey(input);
      if (requestKey) {
        next.decisionRequests = { ...next.decisionRequests, [requestKey]: created.id };
      }
      addDecisionAttention(next, workspaceId, created, stamp);
      await this.commit(root, workspaceId, next);
      return structuredClone(created);
    });
  }

  async expireDueDecisions(workspaceId: string, at = Date.now()) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId];
      if (!bucket) return [];
      const hasDue = bucket.decisions.some(
        (item) =>
          item.status === "pending" && item.expiresAt !== null && Date.parse(item.expiresAt) <= at,
      );
      if (!hasDue) return [];
      const next = structuredClone(bucket);
      const stamp = new Date(at).toISOString();
      const expired: Decision[] = [];
      for (const current of next.decisions) {
        if (current.status !== "pending" || !current.expiresAt) continue;
        if (Date.parse(current.expiresAt) > at) continue;
        closePendingDecision(
          next,
          workspaceId,
          current,
          "expired",
          { actor: "system", source: "expiry", reason: "Decision expired." },
          stamp,
        );
        expired.push(structuredClone(current));
      }
      if (expired.length) await this.commit(root, workspaceId, next);
      return expired;
    });
  }

  async markDecisionPublished(workspaceId: string, decisionId: string, status: Decision["status"]) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId];
      if (!bucket) return undefined;
      const index = bucket.decisions.findIndex((item) => item.id === decisionId);
      if (index < 0) return undefined;
      const current = bucket.decisions[index];
      if (!current) return undefined;
      if (current.lastPublishedStatus === status) return structuredClone(current);
      const next = structuredClone(bucket);
      const updated = next.decisions[index];
      if (!updated) return undefined;
      updated.lastPublishedStatus = status;
      await this.commit(root, workspaceId, next);
      return structuredClone(updated);
    });
  }

  async respondDecision(workspaceId: string, decisionId: string, input: DecisionRespondInput) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId];
      if (!bucket) throw new Error("Unknown decision.");
      const index = bucket.decisions.findIndex((item) => item.id === decisionId);
      if (index < 0) throw new Error("Unknown decision.");
      const next = structuredClone(bucket);
      const current = next.decisions[index];
      if (!current) throw new Error("Unknown decision.");
      const beforeStatus = current.status;
      const beforeDecision = current.decision;
      const outcome = respondInBucket(next, workspaceId, current, input, now());
      if (outcome.outcome === "invalid_option") throw new Error("Unknown decision option.");
      const resolved = outcome.outcome;
      const changed =
        current.status !== beforeStatus ||
        current.decision !== beforeDecision ||
        outcome.applied ||
        (beforeStatus === "pending" && current.status === "expired");
      if (changed) await this.commit(root, workspaceId, next);
      return {
        outcome: resolved,
        applied: outcome.applied,
        decision: structuredClone(current),
      };
    });
  }

  async closeDecision(
    workspaceId: string,
    decisionId: string,
    status: "cancelled" | "expired" | "superseded",
    input: DecisionCloseInput,
  ) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId];
      if (!bucket) throw new Error("Unknown decision.");
      const index = bucket.decisions.findIndex((item) => item.id === decisionId);
      if (index < 0) throw new Error("Unknown decision.");
      const next = structuredClone(bucket);
      const current = next.decisions[index];
      if (!current) throw new Error("Unknown decision.");
      if (input.idempotencyKey && current.closeIdempotencyKey === input.idempotencyKey)
        return {
          outcome: "closed" as const,
          applied: false,
          decision: structuredClone(current),
        };
      const stamp = now();
      if (
        current.status === "pending" &&
        current.expiresAt &&
        Date.parse(current.expiresAt) <= Date.parse(stamp)
      ) {
        closePendingDecision(
          next,
          workspaceId,
          current,
          "expired",
          {
            actor: "system",
            source: "expiry",
            reason: "Decision expired before close.",
            idempotencyKey: input.idempotencyKey,
          },
          stamp,
        );
        await this.commit(root, workspaceId, next);
        return { outcome: "closed" as const, applied: true, decision: structuredClone(current) };
      }
      if (current.status === status)
        return {
          outcome: "already_closed" as const,
          applied: false,
          decision: structuredClone(current),
        };
      if (
        current.status === "approved" ||
        current.status === "rejected" ||
        current.status === "resolved"
      )
        return {
          outcome: "already_decided" as const,
          applied: false,
          decision: structuredClone(current),
        };
      if (current.status !== "pending")
        return {
          outcome: "already_closed" as const,
          applied: false,
          decision: structuredClone(current),
        };
      closePendingDecision(next, workspaceId, current, status, input, stamp);
      await this.commit(root, workspaceId, next);
      return { outcome: "closed" as const, applied: true, decision: structuredClone(current) };
    });
  }

  cancelDecision(workspaceId: string, decisionId: string, input: DecisionCloseInput) {
    return this.closeDecision(workspaceId, decisionId, "cancelled", input);
  }

  expireDecision(workspaceId: string, decisionId: string, input: DecisionCloseInput) {
    return this.closeDecision(workspaceId, decisionId, "expired", input);
  }

  supersedeDecision(workspaceId: string, decisionId: string, input: DecisionCloseInput) {
    return this.closeDecision(workspaceId, decisionId, "superseded", input);
  }

  async ackAttention(
    workspaceId: string,
    attentionId: string,
    input: { ackedBy: string; source?: string },
  ) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId];
      if (!bucket) throw new Error("Unknown attention item.");
      const index = bucket.attention.findIndex((item) => item.id === attentionId);
      if (index < 0) throw new Error("Unknown attention item.");
      const next = structuredClone(bucket);
      const current = next.attention[index];
      if (!current) throw new Error("Unknown attention item.");
      if (current.ackedAt) return { applied: false, attention: structuredClone(current) };
      const stamp = now();
      current.ackedBy = input.ackedBy;
      current.ackedAt = stamp;
      current.updatedAt = stamp;
      appendAudit(next, workspaceId, {
        spaceId: current.spaceId,
        decisionId: current.decisionId,
        attentionId: current.id,
        action: "attention.ack",
        actor: input.ackedBy,
        source: input.source ?? "panel",
        timestamp: stamp,
        result: "acked",
      });
      await this.commit(root, workspaceId, next);
      return { applied: true, attention: structuredClone(current) };
    });
  }

  async markNotified(workspaceId: string, attentionId: string, at?: string) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId];
      if (!bucket) throw new Error("Unknown attention item.");
      const index = bucket.attention.findIndex((item) => item.id === attentionId);
      if (index < 0) throw new Error("Unknown attention item.");
      const next = structuredClone(bucket);
      const current = next.attention[index];
      if (!current) throw new Error("Unknown attention item.");
      const stamp = at ?? now();
      if (current.lastNotifiedAt && Date.parse(current.lastNotifiedAt) >= Date.parse(stamp))
        return { applied: false, attention: structuredClone(current) };
      current.lastNotifiedAt = stamp;
      current.updatedAt = stamp;
      appendAudit(next, workspaceId, {
        spaceId: current.spaceId,
        decisionId: current.decisionId,
        attentionId: current.id,
        action: "attention.notify",
        actor: "bunny",
        source: "timeline",
        timestamp: stamp,
        result: "notified",
      });
      await this.commit(root, workspaceId, next);
      return { applied: true, attention: structuredClone(current) };
    });
  }

  async reviewBatch(workspaceId: string, input: ReviewBatchInput) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId];
      if (!bucket) throw new Error("Unknown workspace.");
      const next = structuredClone(bucket);
      const existing = existingReviewBatch(next, input.idempotencyKey);
      if (existing) return existing;
      const stamp = now();
      const batchId = id("rb");
      const { results, decisions, maxRisk } = collectBatch(
        next,
        workspaceId,
        input,
        batchId,
        stamp,
      );
      const applied = results.filter((item) => item.applied).length;
      const status = batchStatus(applied, input.decisionIds.length);
      const summary = batchSummary(results, input.action, input.decisionIds.length);
      const spaces = new Set(decisions.map((item) => item.spaceId));
      const assignments = new Set(decisions.map((item) => item.assignmentId));
      const batch = reviewBatch.parse({
        id: batchId,
        workspaceId,
        spaceId: spaces.size === 1 ? [...spaces][0] : null,
        assignmentId: assignments.size === 1 && !assignments.has(null) ? [...assignments][0] : null,
        decisionIds: [...input.decisionIds],
        action: input.action,
        note: input.note ?? "",
        diffRef: null,
        summary,
        risk: maxRisk,
        status,
        createdBy: input.decidedBy,
        createdAt: stamp,
        idempotencyKey: input.idempotencyKey ?? null,
        results,
      });
      next.reviewBatches.push(batch);
      appendAudit(next, workspaceId, {
        spaceId: batch.spaceId,
        batchId,
        action: "review.batch",
        actor: input.decidedBy,
        source: input.source ?? "batch",
        note: input.note ?? null,
        timestamp: stamp,
        result: status,
        reason: summary,
      });
      await this.commit(root, workspaceId, next);
      return {
        batch: structuredClone(batch),
        decisions: decisions.map((item) => structuredClone(item)),
      };
    });
  }

  async cleanup(workspaceId: string, input: { spaceId?: string; cutoff: string }) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId] ?? emptyBucket();
      if (input.spaceId) requireSpace(bucket, input.spaceId);
      const cutoff = Date.parse(input.cutoff);
      if (Number.isNaN(cutoff)) throw new Error("Invalid cleanup cutoff.");
      const longTasks = new Set(
        bucket.spaces
          .map((item) => item.longTaskId)
          .filter((item): item is string => typeof item === "string"),
      );
      const removed = bucket.assignments.filter(
        (item) =>
          (!input.spaceId || item.spaceId === input.spaceId) &&
          !isOpen(item) &&
          !longTasks.has(item.id) &&
          assignmentTimestamp(item.createdAt, "cleanup") < cutoff,
      );
      if (!removed.length)
        return { removedAssignmentIds: [], removedDeliverableIds: [], removedCount: 0 };
      const ids = new Set(removed.map((item) => item.id));
      const deliverables = bucket.deliverables.filter((item) => ids.has(item.assignmentId));
      const next = structuredClone(bucket);
      next.assignments = bucket.assignments.filter((item) => !ids.has(item.id));
      next.deliverables = bucket.deliverables.filter((item) => !ids.has(item.assignmentId));
      await this.commit(root, workspaceId, next);
      return {
        removedAssignmentIds: removed.map((item) => item.id),
        removedDeliverableIds: deliverables.map((item) => item.id),
        removedCount: removed.length,
      };
    });
  }

  async deleteAssignment(workspaceId: string, assignmentId: string) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId];
      const task = bucket?.assignments.find((item) => item.id === assignmentId);
      if (!bucket || !task) return { removed: false };
      if (task.status === "running" || task.status === "queued") {
        throw new Error("任务仍在运行，请在会话结束后再删除记录。");
      }
      if (
        bucket.decisions.some(
          (item) => item.assignmentId === assignmentId && item.status === "pending",
        )
      ) {
        throw new Error("请先处理这条任务的待决策事项。");
      }
      const next = structuredClone(bucket);
      next.assignments = next.assignments.filter((item) => item.id !== assignmentId);
      next.deliverables = next.deliverables.filter((item) => item.assignmentId !== assignmentId);
      const current = next.spaces.find((item) => item.id === task.spaceId);
      if (current?.longTaskId === assignmentId) {
        current.longTaskId = null;
        current.updatedAt = now();
      }
      await this.commit(root, workspaceId, next);
      return { removed: true };
    });
  }

  async prepareRetry(workspaceId: string, assignmentId: string) {
    return this.mutate(workspaceId, (bucket) => {
      const current = bucket.assignments.find((item) => item.id === assignmentId);
      if (!current) throw new Error("Unknown assignment.");
      if (current.status !== "failed" && current.status !== "canceled")
        throw new Error("只有失败或已取消的任务可以重试。");
      current.status = "queued";
      current.agentId = null;
      current.turnId = null;
      current.summary = null;
      current.error = null;
      current.attempt = (current.attempt ?? 0) + 1;
      current.updatedAt = now();
      return assignment.parse(assignmentForRead(current));
    });
  }

  async writeContext(workspaceId: string, spaceId: string, revision: number, context: string) {
    return this.mutate(workspaceId, (bucket) => {
      const current = requireSpace(bucket, spaceId);
      if (current.revision !== revision)
        throw new ContextConflictError(current.revision, current.context);
      current.context = context;
      current.revision += 1;
      current.updatedAt = now();
      return space.parse(current);
    });
  }

  async briefRefreshes() {
    const root = await this.load();
    return Object.entries(root.workspaces).flatMap(([workspaceId, bucket]) =>
      bucket.spaces.flatMap((current) =>
        current.briefRefresh?.state === "queued" || current.briefRefresh?.state === "running"
          ? [{ workspaceId, spaceId: current.id, refresh: current.briefRefresh }]
          : [],
      ),
    );
  }

  async claimBriefRefresh(workspaceId: string, spaceId: string, coordinatorAgentId: string) {
    return this.mutate(workspaceId, (bucket) => {
      const current = requireSpace(bucket, spaceId);
      const job = current.briefRefresh;
      if (job?.state !== "queued" || job.coordinatorAgentId !== coordinatorAgentId) return;
      const pending = bucket.pendingBriefs?.[spaceId];
      job.state = "running";
      job.started = pending?.started ?? job.requested;
      const tasks = bucket.assignments.filter(
        (task) =>
          task.spaceId === spaceId && ["succeeded", "canceled", "failed"].includes(task.status),
      );
      return { space: space.parse(current), job: { ...job }, tasks, pending };
    });
  }

  async failBriefSave(
    workspaceId: string,
    spaceId: string,
    started: number,
    error: string,
    pending?: { revision: number; context: string },
  ) {
    return this.mutate(workspaceId, (bucket) => {
      const job = requireSpace(bucket, spaceId).briefRefresh;
      if (job?.state !== "running" || job.started !== started) return;
      job.state = "failed";
      job.error = error;
      if (pending) (bucket.pendingBriefs ??= {})[spaceId] = { ...pending, started };
    });
  }

  async settleBriefRefresh(
    workspaceId: string,
    spaceId: string,
    started: number,
    outcome: { revision: number; context: string } | { error: string },
  ) {
    return this.mutate(workspaceId, (bucket) => {
      const current = requireSpace(bucket, spaceId);
      const job = current.briefRefresh;
      if (job?.state !== "running" || job.started !== started) return;
      if (bucket.pendingBriefs) delete bucket.pendingBriefs[spaceId];
      if ("error" in outcome || current.revision !== outcome.revision) {
        job.state = "failed";
        job.error = "error" in outcome ? outcome.error : "简报已被编辑，请基于最新版本重试。";
        return;
      }
      current.context = outcome.context;
      current.revision += 1;
      current.updatedAt = now();
      job.updatedAt = current.updatedAt;
      job.state = job.requested > started ? "queued" : "saved";
    });
  }

  async retryBriefRefresh(workspaceId: string, spaceId: string) {
    return this.mutate(workspaceId, (bucket) => {
      const job = requireSpace(bucket, spaceId).briefRefresh;
      if (job?.state !== "failed") return;
      job.state = "queued";
      job.error = null;
      return job.coordinatorAgentId;
    });
  }

  async setWorkerModel(
    workspaceId: string,
    spaceId: string,
    worker: { provider: string | null; model: string | null },
  ) {
    return this.mutate(workspaceId, (bucket) => {
      const current = requireSpace(bucket, spaceId);
      current.workerProvider = worker.provider;
      current.workerModel = worker.model;
      current.updatedAt = now();
      return space.parse(current);
    });
  }

  newSegment(workspaceId: string, note: string) {
    return this.addSegment(workspaceId, note, false);
  }

  ensureSegment(workspaceId: string, note: string) {
    return this.addSegment(workspaceId, note, true);
  }

  private addSegment(workspaceId: string, note: string, onlyIfEmpty: boolean) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId] ?? emptyBucket();
      const existing = bucket.segments.at(-1);
      if (onlyIfEmpty && existing) return { ...existing };
      const created: Segment = { id: id("seg"), note, startedAt: now() };
      await this.commit(root, workspaceId, { ...bucket, segments: [...bucket.segments, created] });
      return { ...created };
    });
  }

  async bindWorkflow(workspaceId: string, spaceId: string, binding: Space["workflow"]) {
    return this.mutate(workspaceId, (bucket) => {
      const current = requireSpace(bucket, spaceId);
      if (binding) current.workflow = binding;
      else delete current.workflow;
      current.updatedAt = now();
      return space.parse(current);
    });
  }

  async createAssignment(
    workspaceId: string,
    input: {
      spaceId: string;
      title: string;
      brief: string;
      role: Role;
      coordinatorAgentId: string;
      workflow?: Assignment["workflow"];
    },
  ) {
    return this.mutate(workspaceId, (bucket) => {
      const current = requireSpace(bucket, input.spaceId);
      const workflow = input.workflow;
      const requestKey =
        workflow &&
        JSON.stringify([input.spaceId, input.coordinatorAgentId, workflow.clientRequestId]);
      if (workflow && requestKey) {
        const previousId = bucket.workflowRequests?.[requestKey];
        const prior = bucket.assignments.find((task) => task.id === previousId);
        if (previousId && !prior) throw new Error("该工作流任务记录已删除。");
        if (prior) {
          if (
            prior.title !== input.title ||
            prior.brief !== input.brief ||
            prior.workflow?.path !== workflow.path
          )
            throw new Error("任务请求与此前提交不同。");
          return assignment.parse(assignmentForRead(prior));
        }
        const saved = current.workflow;
        if (
          saved?.path !== workflow.path ||
          saved.directory !== workflow.directory ||
          saved.identity !== workflow.identity
        )
          throw new Error("工作流绑定已变，请重新选择。");
      }
      const stamp = now();
      const created = assignment.parse({
        id: id("as"),
        spaceId: input.spaceId,
        title: input.title,
        brief: input.brief,
        role: input.role,
        status: "queued",
        ...(workflow ? { workflow } : {}),
        agentId: null,
        coordinatorAgentId: input.coordinatorAgentId,
        provider: null,
        model: null,
        summary: null,
        error: null,
        attempt: 0,
        createdAt: stamp,
        updatedAt: stamp,
      });
      bucket.assignments.push(created);
      if (requestKey) {
        bucket.workflowRequests ??= {};
        bucket.workflowRequests[requestKey] = created.id;
      }
      return created;
    });
  }

  async noteWorkflowUnavailable(assignmentId: string, message: string) {
    return this.mutateFound(
      assignmentId,
      (current) => {
        if (
          !current.workflow ||
          current.workflow.stage ||
          current.status !== "queued" ||
          current.error === message
        )
          return;
        current.error = message;
        return assignment.parse(assignmentForRead(current));
      },
      true,
    );
  }

  async updateWorkflow(assignmentId: string, receipt: FixedWorkflowReceipt) {
    return this.mutateFound(
      assignmentId,
      (current, bucket) => {
        const workflow = current.workflow;
        const retryAttempt = receipt.retryAttempt ?? 0;
        if (!workflow || !acceptsWorkflowReceipt(current, workflow, receipt, retryAttempt)) return;
        const statuses = {
          planning: "queued",
          approval: "queued",
          running: "running",
          done: "succeeded",
          failed: "failed",
          canceled: "canceled",
        } as const;
        const status = statuses[receipt.status];
        const summary = receipt.summary ?? null;
        const error = receipt.error ?? null;
        if (
          current.attempt === retryAttempt &&
          workflow.stage === receipt.status &&
          workflow.runId === receipt.runId &&
          current.error === error &&
          current.summary === summary
        )
          return;
        current.attempt = retryAttempt;
        workflow.runId = receipt.runId;
        workflow.stage = receipt.status;
        current.status = status;
        current.summary = summary;
        current.error = error;
        current.updatedAt = now();
        if (!isOpen(current)) queueBriefRefresh(bucket, current, current.updatedAt);
        return assignment.parse(assignmentForRead(current));
      },
      true,
    );
  }

  async attachAgent(
    assignmentId: string,
    agent: { id: string; provider: string; model: string | null },
  ) {
    return this.mutateFound(assignmentId, (current) => {
      if (current.status !== "queued") throw new Error("This assignment is no longer queued.");
      current.agentId = agent.id;
      current.provider = agent.provider;
      current.model = agent.model;
      current.status = current.workflow ? "queued" : "running";
      current.error = null;
      current.updatedAt = now();
      return assignment.parse(assignmentForRead(current));
    });
  }

  async summarize(
    assignmentId: string,
    input: { summary: string; paths: string[]; callerId: string; success?: boolean },
  ) {
    return this.mutateFound(assignmentId, (current, bucket) => {
      if (current.workflow) throw new Error("该任务的结果来自编排运行。");
      if (input.callerId !== current.coordinatorAgentId && input.callerId !== current.agentId) {
        throw new Error("Only the chief or the assigned agent can close this task.");
      }
      const status = input.success === false ? "failed" : "succeeded";
      if (!isOpen(current) && (current.status !== status || current.summary !== input.summary)) {
        throw new Error("This assignment is already closed.");
      }
      if (isOpen(current)) queueBriefRefresh(bucket, current, now());
      current.summary = input.summary;
      current.status = status;
      current.error = null;
      current.updatedAt = now();
      for (const file of input.paths.map((item) => relativePath.parse(item))) {
        if (
          bucket.deliverables.some((item) => item.assignmentId === current.id && item.path === file)
        ) {
          continue;
        }
        bucket.deliverables.push({
          id: id("dl"),
          spaceId: current.spaceId,
          assignmentId: current.id,
          path: file,
          createdAt: now(),
        });
      }
      return assignment.parse(assignmentForRead(current));
    });
  }

  async resume(
    assignmentId: string,
    turnId?: string | null,
    expected?: Assignment,
    source?: AssignmentSource,
  ) {
    return this.mutateFound(
      assignmentId,
      (current) => {
        if (!matchesSource(current, source)) return;
        if (expected && changedSince(current, expected)) return;
        if (
          current.status !== "needs_summary" &&
          !(current.status === "running" && turnId && current.turnId !== turnId)
        )
          return;
        current.turnId = turnId ?? null;
        current.status = "running";
        current.updatedAt = now();
        return assignment.parse(assignmentForRead(current));
      },
      true,
    );
  }

  async finish(
    assignmentId: string,
    status: "failed" | "canceled" | "needs_summary",
    error: string | null,
    expected?: Assignment,
    turnId?: string | null,
    source?: AssignmentSource,
  ) {
    return this.mutateFound(
      assignmentId,
      (current, bucket) => {
        if (!isOpen(current)) return;
        if (!matchesSource(current, source)) return;
        // Recovery may discover a newer offline turn. Only adopt it if the
        // assignment has not changed since recovery read the original snapshot.
        if (expected && changedSince(current, expected)) return;
        if (!expected && turnId && current.turnId && turnId !== current.turnId) return;
        if (current.status === status && (!turnId || current.turnId === turnId)) return;
        if (turnId) current.turnId = turnId;
        current.status = status;
        current.error = error;
        current.updatedAt = now();
        if (status !== "needs_summary") queueBriefRefresh(bucket, current, current.updatedAt);
        return assignment.parse(assignmentForRead(current));
      },
      true,
    );
  }

  async openAssignments({ includeFailedWorkflows = false } = {}) {
    const root = await this.load();
    const open: Assignment[] = [];
    for (const bucket of Object.values(root.workspaces)) {
      for (const item of bucket.assignments) {
        if (
          isOpen(item) ||
          (includeFailedWorkflows && item.status === "failed" && item.workflow?.runId)
        )
          open.push({ ...item });
      }
    }
    return open;
  }

  private async readBucket(workspaceId: string) {
    const root = await this.load();
    return root.workspaces[workspaceId] ?? emptyBucket();
  }

  private mutate<T>(workspaceId: string, change: (bucket: Bucket) => T) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId] ?? emptyBucket();
      const next = structuredClone(bucket);
      const result = change(next);
      await this.commit(root, workspaceId, next);
      return structuredClone(result);
    });
  }

  private mutateFound<T>(
    assignmentId: string,
    change: (assignment: Assignment, bucket: Bucket) => T,
    optional: true,
  ): Promise<T | undefined>;
  private mutateFound<T>(
    assignmentId: string,
    change: (assignment: Assignment, bucket: Bucket) => T,
  ): Promise<T>;
  private mutateFound<T>(
    assignmentId: string,
    change: (assignment: Assignment, bucket: Bucket) => T,
    optional = false,
  ) {
    return this.enqueue(async () => {
      const root = await this.load();
      for (const [workspaceId, bucket] of Object.entries(root.workspaces)) {
        const index = bucket.assignments.findIndex((item) => item.id === assignmentId);
        if (index < 0) continue;
        const next = structuredClone(bucket);
        const current = next.assignments[index];
        if (!current) throw new Error("Unknown assignment.");
        const result = change(current, next);
        if (result !== undefined) await this.commit(root, workspaceId, next);
        return result;
      }
      if (optional) return undefined;
      throw new Error("Unknown assignment.");
    });
  }

  private enqueue<T>(work: () => Promise<T>) {
    const run = this.chain.then(work, work);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private emit(workspaceId: string) {
    for (const listener of this.listeners) listener(workspaceId);
  }

  private async load() {
    if (this.root) return this.root;
    this.loading ??= this.readRoot().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private async readRoot(): Promise<Root> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as Root;
      if (parsed.version !== 1 || !parsed.workspaces)
        throw new Error("Bunny ledger is not version 1.");
      for (const bucket of Object.values(parsed.workspaces)) normalizeBucket(bucket);
      this.root = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.root = { version: 1, workspaces: {} };
    }
    return this.root;
  }

  private async commit(root: Root, workspaceId: string, bucket: Bucket) {
    // Readers must only see the last successful rename, even during a write.
    const next: Root = { ...root, workspaces: { ...root.workspaces, [workspaceId]: bucket } };
    await mkdir(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(next));
      await rename(temporary, this.file);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
    this.root = next;
    this.emit(workspaceId);
  }
}

function requireSpace(bucket: Bucket, spaceId: string) {
  const current = bucket.spaces.find((item) => item.id === spaceId);
  if (!current) throw new Error("Unknown space.");
  return current;
}
