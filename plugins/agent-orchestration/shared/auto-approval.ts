import { z } from "zod";

// R20: authorization is user-authored state. Model output can only accept an
// item that is already inside this structured boundary; it never creates one.
export const autoApprovalGrantSchema = z.object({
  enabled: z.boolean(),
  operations: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
  files: z.array(z.string().trim().min(1).max(1000)).max(100).default([]),
  environments: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
  maxUses: z.number().int().positive().max(1000),
  used: z.number().int().nonnegative().default(0),
  version: z.number().int().positive().default(1),
  source: z.literal("user"),
  updatedAt: z.number(),
  revokedAt: z.number().optional(),
});
export type AutoApprovalGrant = z.infer<typeof autoApprovalGrantSchema>;

export const autoApprovalItemKind = z.enum([
  "operation",
  "file",
  "environment",
  "choice",
  "command",
]);
export type AutoApprovalItemKind = z.infer<typeof autoApprovalItemKind>;

export const autoApprovalItemSchema = z.object({
  id: z.string().min(1).max(200),
  kind: autoApprovalItemKind,
  summary: z.string().trim().min(1).max(1000),
  operation: z.string().trim().min(1).max(120).optional(),
  file: z.string().trim().min(1).max(1000).optional(),
  environment: z.string().trim().min(1).max(120).optional(),
  command: z.string().trim().min(1).max(2000).optional(),
  count: z.number().int().positive().max(10_000).default(1),
  dependsOn: z.array(z.string().min(1).max(200)).max(50).optional(),
});
export type AutoApprovalItem = z.infer<typeof autoApprovalItemSchema>;

export const autoApprovalRequestSchema = z.object({
  id: z.string().min(1).max(200),
  runId: z.string().min(1),
  node: z.string().min(1),
  nodeInstance: z.string().min(1),
  materialVersion: z.string().min(1).max(200),
  createdAt: z.number().nonnegative(),
  items: z.array(autoApprovalItemSchema).min(1).max(200),
});
export type AutoApprovalRequest = z.infer<typeof autoApprovalRequestSchema>;

export const autoApprovalModelOutputSchema = z.object({
  requestId: z.string().min(1),
  materialVersion: z.string().min(1),
  decision: z.enum(["approve", "manual"]),
  itemIds: z.array(z.string().min(1)).max(200).default([]),
  rationale: z.string().trim().min(1).max(2000),
  model: z.string().trim().min(1).max(200),
});
export type AutoApprovalModelOutput = z.infer<typeof autoApprovalModelOutputSchema>;

export const autoApprovalReceiptSchema = z.object({
  consumedAt: z.number(),
  grantVersion: z.number().int().positive(),
  remainingUses: z.number().int().nonnegative(),
  itemIds: z.array(z.string().min(1)),
});
export type AutoApprovalReceipt = z.infer<typeof autoApprovalReceiptSchema>;

export const autoApprovalDecisionSchema = z.object({
  id: z.string().min(1),
  requestId: z.string().min(1),
  node: z.string().min(1),
  nodeInstance: z.string().min(1),
  materialVersion: z.string().min(1),
  decidedAt: z.number().nonnegative(),
  source: z.enum(["model", "user"]),
  grantVersion: z.number().int().positive().optional(),
  model: z.string().optional(),
  rationale: z.string().optional(),
  approvedItemIds: z.array(z.string().min(1)),
  manualItemIds: z.array(z.string().min(1)),
  receipt: autoApprovalReceiptSchema.optional(),
  outcome: z.enum(["auto-approved", "manual", "invalid", "unavailable"]),
  error: z.string().optional(),
});
export type AutoApprovalDecision = z.infer<typeof autoApprovalDecisionSchema>;

export const autoApprovalRevocationSchema = z.object({
  id: z.string().min(1),
  decision: autoApprovalDecisionSchema,
  revokedAt: z.number(),
  reason: z.enum(["revoked-before-answer"]),
  refundedUses: z.number().int().nonnegative().default(0),
});
export type AutoApprovalRevocation = z.infer<typeof autoApprovalRevocationSchema>;

export const autoApprovalStateSchema = z.object({
  grant: autoApprovalGrantSchema.optional(),
  decisions: z.array(autoApprovalDecisionSchema).max(500).default([]),
  pending: z.array(autoApprovalRequestSchema).max(100).default([]),
  // Optional for legacy records; revoked uncommitted decisions retain their audit trail.
  revocations: z.array(autoApprovalRevocationSchema).max(500).optional(),
});
export type AutoApprovalState = z.infer<typeof autoApprovalStateSchema>;

export interface AutoApprovalClassification {
  authorized: AutoApprovalItem[];
  manual: AutoApprovalItem[];
  splittable: boolean;
  reason?: string;
}

const productionPattern =
  /(?:^|[^a-z])(?:prod|production|live|real[-\s]?data|user[-\s]?data)(?:$|[^a-z])|生产|真实数据|线上/i;
const privilegedPattern =
  /\b(?:push|commit|publish|deploy|release|chmod|chown|sudo|su\b|rm\s+-rf|mkfs|dd\s+if=)\b|\bgit\s+(?:push|commit)\b|权限|提交|推送|部署|发布/i;
const arbitraryCommandPattern = /[;&|`$<>]|\b(?:curl|wget|sh|bash|zsh)\b/i;

function normalizeRelativeFile(value: string) {
  const normalized = value.replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.split("/").some((part) => part === ".." || part === ".")
  )
    return undefined;
  return normalized;
}

function fileAllowed(file: string, allowed: string[]) {
  const normalized = normalizeRelativeFile(file);
  if (!normalized) return false;
  return allowed.some((entry) => {
    const clean = normalizeRelativeFile(entry);
    if (!clean) return false;
    if (clean.endsWith("/")) return normalized.startsWith(clean);
    return normalized === clean;
  });
}

/** Reject items that can never be auto-approved regardless of the grant. */
export function forbiddenAutoApprovalItem(item: AutoApprovalItem) {
  if (item.kind === "choice" || item.kind === "command") return true;
  if (item.command) return true;
  const text = [item.summary, item.operation, item.file, item.environment]
    .filter(Boolean)
    .join(" ");
  if (productionPattern.test(text)) return true;
  if (privilegedPattern.test(text)) return true;
  if (item.kind === "operation" && arbitraryCommandPattern.test(item.operation ?? "")) return true;
  return false;
}

// eslint-disable-next-line complexity
export function classifyAutoApproval(
  grant: AutoApprovalGrant | undefined,
  request: AutoApprovalRequest,
  now = Date.now(),
): AutoApprovalClassification {
  if (!grant || !grant.enabled || grant.revokedAt !== undefined) {
    return { authorized: [], manual: request.items, splittable: false, reason: "disabled" };
  }
  if (now < 0) return { authorized: [], manual: request.items, splittable: false };
  if (grant.used >= grant.maxUses) {
    return { authorized: [], manual: request.items, splittable: false, reason: "quota" };
  }
  const authorized: AutoApprovalItem[] = [];
  const manual: AutoApprovalItem[] = [];
  for (const item of request.items) {
    let ok = !forbiddenAutoApprovalItem(item);
    if (item.kind === "operation")
      ok =
        ok &&
        Boolean(item.operation) &&
        grant.operations.some((entry) => entry.toLowerCase() === item.operation!.toLowerCase());
    else if (item.kind === "file")
      ok = ok && Boolean(item.file) && fileAllowed(item.file!, grant.files);
    else if (item.kind === "environment")
      ok =
        ok &&
        Boolean(item.environment) &&
        grant.environments.some((entry) => entry.toLowerCase() === item.environment!.toLowerCase());
    else if (item.kind === "choice") ok = false;
    if (ok) authorized.push(item);
    else manual.push(item);
  }
  const manualIds = new Set(manual.map((item) => item.id));
  // A grant item that needs a manual item cannot be separated safely.
  const unsafeDependency = authorized.some((item) =>
    (item.dependsOn ?? []).some((dep) => manualIds.has(dep)),
  );
  let reason: string | undefined;
  if (manual.length && !unsafeDependency && authorized.length) reason = "partial";
  else if (manual.length) reason = "outside-grant";
  return {
    authorized,
    manual,
    splittable: authorized.length > 0 && !unsafeDependency,
    ...(reason ? { reason } : {}),
  };
}

export interface ValidateModelDecisionInput {
  grant: AutoApprovalGrant | undefined;
  request: AutoApprovalRequest;
  output: AutoApprovalModelOutput;
  decidedAt: number;
  existingDecisions: AutoApprovalDecision[];
  now?: number;
}

export type ValidatedModelDecision =
  | { kind: "manual"; decision: AutoApprovalDecision }
  | { kind: "invalid"; decision: AutoApprovalDecision; error: string }
  | { kind: "approved"; decision: AutoApprovalDecision };

/**
 * Validate model output against the current grant and material version.
 * Any uncertainty, stale material, missing grant, revoked grant or boundary
 * mismatch keeps the request pending for the user instead of auto-rejecting.
 */
export function validateAutoApprovalModelOutput(
  input: ValidateModelDecisionInput,
): ValidatedModelDecision {
  const { grant, request, output, decidedAt, existingDecisions, now = decidedAt } = input;
  const base = {
    id: `${request.id}:${request.materialVersion}:${decidedAt}`,
    requestId: request.id,
    node: request.node,
    nodeInstance: request.nodeInstance,
    materialVersion: request.materialVersion,
    decidedAt,
    source: "model" as const,
    grantVersion: grant?.version,
    model: output.model,
    rationale: output.rationale,
  };
  const already = existingDecisions.find(
    (decision) =>
      decision.requestId === request.id &&
      decision.nodeInstance === request.nodeInstance &&
      decision.materialVersion === request.materialVersion &&
      decision.outcome === "auto-approved",
  );
  if (already)
    return {
      kind: "invalid",
      decision: {
        ...base,
        approvedItemIds: [],
        manualItemIds: request.items.map((item) => item.id),
        outcome: "invalid",
        error: "This request was already decided once.",
      },
      error: "duplicate-decision",
    };
  if (output.requestId !== request.id)
    return {
      kind: "invalid",
      decision: {
        ...base,
        approvedItemIds: [],
        manualItemIds: request.items.map((item) => item.id),
        outcome: "invalid",
        error: "Model decision targets another request.",
      },
      error: "request-mismatch",
    };
  if (output.materialVersion !== request.materialVersion)
    return {
      kind: "invalid",
      decision: {
        ...base,
        approvedItemIds: [],
        manualItemIds: request.items.map((item) => item.id),
        outcome: "invalid",
        error: "The decision was made for older materials.",
      },
      error: "material-changed",
    };
  const classification = classifyAutoApproval(grant, request, now);
  const approvableIds = new Set(classification.authorized.map((item) => item.id));
  if (output.decision !== "approve" || !classification.splittable)
    return {
      kind: "manual",
      decision: {
        ...base,
        approvedItemIds: [],
        manualItemIds: request.items.map((item) => item.id),
        outcome: "manual",
        error: output.decision === "approve" ? classification.reason : undefined,
      },
    };
  const itemIds = [...new Set(output.itemIds)];
  if (!itemIds.length)
    return {
      kind: "manual",
      decision: {
        ...base,
        approvedItemIds: [],
        manualItemIds: request.items.map((item) => item.id),
        outcome: "manual",
        error: "uncertain",
      },
    };
  if (itemIds.some((id) => !approvableIds.has(id)))
    return {
      kind: "invalid",
      decision: {
        ...base,
        approvedItemIds: [],
        manualItemIds: request.items.map((item) => item.id),
        outcome: "invalid",
        error: "Model tried to approve an item outside the grant.",
      },
      error: "outside-grant",
    };
  const approvedSet = new Set(itemIds);
  const manual = request.items.filter((item) => !approvedSet.has(item.id));
  const approvedIds = request.items
    .filter((item) => approvedSet.has(item.id))
    .map((item) => item.id);
  if (manual.some((item) => classification.authorized.some((ok) => ok.id === item.id)))
    return {
      kind: "manual",
      decision: {
        ...base,
        approvedItemIds: approvedIds,
        manualItemIds: manual.map((item) => item.id),
        outcome: "manual",
        error: "partial-uncertain",
      },
    };
  const remaining = grant!.maxUses - grant!.used;
  if (remaining <= 0)
    return {
      kind: "manual",
      decision: {
        ...base,
        approvedItemIds: [],
        manualItemIds: request.items.map((item) => item.id),
        outcome: "manual",
        error: "quota",
      },
    };
  return {
    kind: "approved",
    decision: {
      ...base,
      approvedItemIds: approvedIds,
      manualItemIds: manual.map((item) => item.id),
      outcome: "auto-approved",
    },
  };
}

/** Atomic server-side consumption at the submission point. */
export function consumeAutoApproval(input: {
  state: AutoApprovalState;
  requestId: string;
  nodeInstance: string;
  materialVersion: string;
  now: number;
}): { approved: boolean; state: AutoApprovalState; error?: string; receipt?: AutoApprovalReceipt } {
  const state = {
    ...input.state,
    grant: input.state.grant ? { ...input.state.grant } : undefined,
    decisions: [...input.state.decisions],
    pending: [...input.state.pending],
  };
  const decisionIndex = state.decisions.findIndex(
    (decision) =>
      decision.requestId === input.requestId &&
      decision.nodeInstance === input.nodeInstance &&
      decision.materialVersion === input.materialVersion &&
      decision.outcome === "auto-approved",
  );
  if (decisionIndex === -1)
    return { approved: false, state, error: "No auto-approval decision exists for this material." };
  const decision = state.decisions[decisionIndex]!;
  if (decision.receipt) return { approved: true, state, receipt: decision.receipt };
  const grant = state.grant;
  if (!grant || !grant.enabled || grant.revokedAt !== undefined)
    return { approved: false, state, error: "The auto-approval grant is no longer active." };
  if (grant.used >= grant.maxUses)
    return { approved: false, state, error: "The auto-approval quota is exhausted." };
  if (decision.grantVersion !== undefined && decision.grantVersion !== grant.version)
    return {
      approved: false,
      state,
      error: "The auto-approval grant changed after this decision.",
    };
  const receipt: AutoApprovalReceipt = {
    consumedAt: input.now,
    grantVersion: grant.version,
    remainingUses: grant.maxUses - grant.used - 1,
    itemIds: decision.approvedItemIds,
  };
  grant.used += 1;
  state.grant = grant;
  state.decisions[decisionIndex] = { ...decision, receipt };
  state.pending = state.pending.filter(
    (request) =>
      !(request.id === input.requestId && request.materialVersion === input.materialVersion),
  );
  return { approved: true, state, receipt };
}

export function parseAutoApprovalGrant(
  input: Omit<AutoApprovalGrant, "source" | "updatedAt" | "used" | "version"> &
    Partial<Pick<AutoApprovalGrant, "used" | "version">>,
  previous: AutoApprovalGrant | undefined,
  now: number,
): AutoApprovalGrant {
  const grant = autoApprovalGrantSchema.parse({
    ...input,
    used: previous?.used ?? 0,
    version: (previous?.version ?? 0) + 1,
    source: "user",
    updatedAt: now,
    revokedAt: input.enabled ? undefined : now,
  });
  return grant;
}

export function revokeAutoApprovalGrant(
  grant: AutoApprovalGrant | undefined,
  now: number,
): AutoApprovalGrant | undefined {
  if (!grant) return undefined;
  return autoApprovalGrantSchema.parse({
    ...grant,
    enabled: false,
    revokedAt: now,
    version: grant.version + 1,
    updatedAt: now,
  });
}

/** Move matching uncommitted auto-approval decisions into the revocation audit trail. */
export function archiveUncommittedAutoApprovalDecisions(
  state: AutoApprovalState,
  matches: (decision: AutoApprovalDecision) => boolean,
  revokedAt: number,
): { state: AutoApprovalState; archived: AutoApprovalRevocation[]; refundedUses: number } {
  const decisions: AutoApprovalDecision[] = [];
  const archived: AutoApprovalRevocation[] = [];
  let refundedUses = 0;
  for (const decision of state.decisions) {
    if (decision.outcome === "auto-approved" && matches(decision)) {
      const refunded = decision.receipt ? 1 : 0;
      refundedUses += refunded;
      archived.push(
        autoApprovalRevocationSchema.parse({
          id: `${decision.id}:revoked:${revokedAt}`,
          decision,
          revokedAt,
          reason: "revoked-before-answer",
          refundedUses: refunded,
        }),
      );
    } else {
      decisions.push(decision);
    }
  }
  if (!archived.length) return { state, archived, refundedUses };
  const grant = state.grant
    ? { ...state.grant, used: Math.max(0, state.grant.used - refundedUses) }
    : undefined;
  return {
    state: {
      ...state,
      ...(grant ? { grant } : {}),
      decisions,
      revocations: [...(state.revocations ?? []), ...archived],
    },
    archived,
    refundedUses,
  };
}
