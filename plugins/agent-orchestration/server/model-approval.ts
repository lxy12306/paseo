import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  archiveUncommittedAutoApprovalDecisions,
  autoApprovalDecisionSchema,
  autoApprovalModelOutputSchema,
  autoApprovalRequestSchema,
  classifyAutoApproval,
  consumeAutoApproval,
  revokeAutoApprovalGrant,
  validateAutoApprovalModelOutput,
  type AutoApprovalDecision,
  type AutoApprovalGrant,
  type AutoApprovalModelOutput,
  type AutoApprovalRequest,
  type AutoApprovalState,
} from "../shared/auto-approval.js";

export type AutoApprovalModel = (input: {
  grant: AutoApprovalGrant;
  request: AutoApprovalRequest;
  authorizedItemIds: string[];
  signal: AbortSignal;
}) => Promise<AutoApprovalModelOutput | string | undefined>;

export function emptyAutoApprovalState(): AutoApprovalState {
  return { decisions: [], pending: [] };
}

export function normalizeAutoApprovalState(
  state: AutoApprovalState | undefined,
): AutoApprovalState {
  if (!state) return emptyAutoApprovalState();
  return {
    ...(state.grant ? { grant: state.grant } : {}),
    decisions: state.decisions ?? [],
    pending: state.pending ?? [],
    ...(state.revocations ? { revocations: state.revocations } : {}),
  };
}

/** Add a waiting request once; identical material versions do not re-notify. */
export function registerAutoApprovalRequest(
  state: AutoApprovalState,
  request: AutoApprovalRequest,
): { state: AutoApprovalState; added: boolean; reminder: boolean } {
  const parsed = autoApprovalRequestSchema.parse(request);
  const existing = state.pending.find(
    (item) =>
      item.id === parsed.id &&
      item.nodeInstance === parsed.nodeInstance &&
      item.materialVersion === parsed.materialVersion,
  );
  if (existing) return { state, added: false, reminder: false };
  const older = state.pending.some(
    (item) =>
      item.id === parsed.id &&
      item.nodeInstance === parsed.nodeInstance &&
      item.materialVersion !== parsed.materialVersion,
  );
  const next = {
    ...state,
    // A newer material revision replaces the previous pending snapshot.
    pending: [
      ...state.pending.filter(
        (item) => !(item.id === parsed.id && item.nodeInstance === parsed.nodeInstance),
      ),
      parsed,
    ],
  };
  return { state: next, added: true, reminder: older };
}

export interface EvaluateAutoApprovalOptions {
  state: AutoApprovalState;
  request: AutoApprovalRequest;
  model?: AutoApprovalModel;
  signal: AbortSignal;
  now?: number;
}

export interface EvaluateAutoApprovalResult {
  state: AutoApprovalState;
  decision?: AutoApprovalDecision;
  reminder: boolean;
}

/**
 * Event-driven evaluation. No polling loop: the runner calls this when a node
 * enters a waiting state. Unavailable or uncertain models leave the request
 * pending for the user instead of rejecting it.
 */
export async function evaluateAutoApproval(
  options: EvaluateAutoApprovalOptions,
): Promise<EvaluateAutoApprovalResult> {
  const now = options.now ?? Date.now();
  const initial = normalizeAutoApprovalState(options.state);
  const registered = registerAutoApprovalRequest(initial, options.request);
  let state = registered.state;
  const grant = state.grant;
  const classification = classifyAutoApproval(grant, options.request, now);
  if (!grant || !grant.enabled || grant.revokedAt !== undefined || !classification.splittable) {
    // No model call is made when the user has not authorized anything. The
    // request stays pending for an explicit human decision.
    return { state, reminder: registered.reminder };
  }
  if (!options.model) {
    const unavailable = autoApprovalDecisionSchema.parse({
      id: randomUUID(),
      requestId: options.request.id,
      node: options.request.node,
      nodeInstance: options.request.nodeInstance,
      materialVersion: options.request.materialVersion,
      decidedAt: now,
      source: "model",
      approvedItemIds: [],
      manualItemIds: options.request.items.map((item) => item.id),
      outcome: "unavailable",
      error: "No approval model is available.",
    });
    state.decisions = [...state.decisions, unavailable];
    return { state, decision: unavailable, reminder: registered.reminder };
  }
  let output: AutoApprovalModelOutput;
  try {
    const raw = await options.model({
      grant,
      request: options.request,
      authorizedItemIds: classification.authorized.map((item) => item.id),
      signal: options.signal,
    });
    if (raw === undefined) throw new Error("The approval model returned no decision.");
    output = autoApprovalModelOutputSchema.parse(typeof raw === "string" ? JSON.parse(raw) : raw);
  } catch (error) {
    const unavailable = autoApprovalDecisionSchema.parse({
      id: randomUUID(),
      requestId: options.request.id,
      node: options.request.node,
      nodeInstance: options.request.nodeInstance,
      materialVersion: options.request.materialVersion,
      decidedAt: now,
      source: "model",
      approvedItemIds: [],
      manualItemIds: options.request.items.map((item) => item.id),
      outcome: "unavailable",
      error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
    });
    state.decisions = [...state.decisions, unavailable];
    return { state, decision: unavailable, reminder: registered.reminder };
  }
  const validated = validateAutoApprovalModelOutput({
    grant: state.grant,
    request: options.request,
    output,
    decidedAt: now,
    existingDecisions: state.decisions,
    now,
  });
  state = {
    ...state,
    decisions: [...state.decisions, validated.decision],
  };
  return { state, decision: validated.decision, reminder: registered.reminder };
}

/** Submission-point recheck: consumes at most once, even after a disconnect. */
export function submitAutoApproval(
  state: AutoApprovalState,
  input: {
    requestId: string;
    nodeInstance: string;
    materialVersion: string;
    now?: number;
  },
): {
  approved: boolean;
  state: AutoApprovalState;
  receipt?: AutoApprovalDecision["receipt"];
  error?: string;
} {
  const now = input.now ?? Date.now();
  const result = consumeAutoApproval({
    state: normalizeAutoApprovalState(state),
    requestId: input.requestId,
    nodeInstance: input.nodeInstance,
    materialVersion: input.materialVersion,
    now,
  });
  if (!result.approved) return { approved: false, state: result.state, error: result.error };
  const decision = result.state.decisions.find(
    (entry) =>
      entry.requestId === input.requestId &&
      entry.nodeInstance === input.nodeInstance &&
      entry.materialVersion === input.materialVersion &&
      entry.outcome === "auto-approved",
  );
  if (!decision?.receipt)
    return { approved: false, state: result.state, error: "Missing auto-approval receipt." };
  return { approved: true, state: result.state, receipt: decision.receipt };
}

export function setAutoApprovalGrant(
  state: AutoApprovalState,
  grant: AutoApprovalGrant,
  options: {
    uncommitted?: (decision: AutoApprovalDecision) => boolean;
    now?: number;
  } = {},
): AutoApprovalState {
  const current = normalizeAutoApprovalState(state);
  const archived = options.uncommitted
    ? archiveUncommittedAutoApprovalDecisions(
        current,
        options.uncommitted,
        options.now ?? grant.updatedAt,
      )
    : { state: current, archived: [], refundedUses: 0 };
  return {
    ...archived.state,
    // Keep committed decisions and their audit trail. Only uncommitted work for
    // the previous version is archived and refunded before the net count moves.
    grant: {
      ...grant,
      used: Math.max(0, grant.used - archived.refundedUses),
    },
    pending: [],
  };
}

export function revokeAutoApproval(state: AutoApprovalState, now = Date.now()): AutoApprovalState {
  const current = normalizeAutoApprovalState(state);
  const grant = revokeAutoApprovalGrant(current.grant, now);
  return {
    ...current,
    ...(grant ? { grant } : {}),
    decisions: [],
  };
}

export async function withJitterBackoff<T>(
  attempts: number,
  action: () => Promise<T>,
  options: { signal: AbortSignal; maxDelayMs?: number; random?: () => number },
): Promise<T> {
  const max = options.maxDelayMs ?? 60_000;
  const base = Math.min(max, 500 * 2 ** Math.min(7, Math.max(0, attempts - 1)));
  const jitter = options.random ? options.random() : Math.random();
  const wait = Math.max(0, Math.round(base * (0.5 + jitter * 0.5)));
  await delay(wait, undefined, { signal: options.signal });
  return action();
}
