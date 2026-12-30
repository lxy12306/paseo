import { useSyncExternalStore } from "react";
import type { AutoApprovalRequest } from "../shared/auto-approval.js";
import type { Run } from "../shared/contracts.js";
import type { ApprovalField, ExecutionNode, WorkflowNode } from "../shared/workflow-definition.js";
import { findWorkflowNode } from "../shared/workflow-definition.js";

export interface PendingDraft {
  answer: string;
  comment: string;
  fields: Record<string, string>;
  choice?: string;
}

export interface PendingReceipt {
  answer: string;
  approved?: boolean;
  source: "user" | "model";
  model?: string;
  rationale?: string;
  at: number;
  /** True only when another device confirmed the request; false for local commits. */
  external?: boolean;
}

export interface PendingRequestState {
  key: string;
  agentId: string;
  runId: string;
  node: string;
  nodeInstance: string;
  materialVersion: string;
  approvalRequest?: Pick<AutoApprovalRequest, "id" | "nodeInstance" | "materialVersion">;
  kind: "approval" | "user-input";
  label: string;
  question: string;
  fields: ApprovalField[];
  options?: string[];
  onReject?: "stop" | "continue";
  draft: PendingDraft;
  collapsed: boolean;
  collapseChosen?: boolean;
  submitting: boolean;
  failed?: string;
  receipt?: PendingReceipt;
  preservedDraft?: PendingDraft;
  materialChangedFrom?: string;
  materialConfirmedVersion?: string;
  source?: "model" | "user";
  model?: string;
  rationale?: string;
  localSubmission?: "pending" | "uncertain";
  active: boolean;
  materialsOpen?: boolean;
  materialsScrollTop?: number;
  updatedAt: number;
}

export const requestKey = (input: {
  agentId: string;
  runId: string;
  node: string;
  nodeInstance: string;
}) => [input.agentId, input.runId, input.node, input.nodeInstance].join("|");

export const emptyDraft = (): PendingDraft => ({ answer: "", comment: "", fields: {} });

export function materialVersionForRun(run: Run) {
  const files = run.optimization?.materialVersions ?? {};
  const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length) return entries.map(([name, version]) => `${name}:${version}`).join("|");
  return `${run.digest ?? run.id}:${run.sharedDirectory ? "shared" : "none"}`;
}

export function approvalPresentation(node: ApprovalNodeLike) {
  const object = node.question || node.label || "此操作";
  const scopeParts = [node.label, node.fields?.map((field) => field.label).join("、")]
    .filter(Boolean)
    .join(" · ");
  const rejectConsequence =
    node.onReject === "continue"
      ? "拒绝后不执行该操作，流程继续到下一节点。"
      : "拒绝后将停止此工作流。";
  const approveLabel = `批准：${scopeParts || object}`;
  const rejectLabel = node.onReject === "continue" ? "拒绝：跳过并继续" : "拒绝：停止工作流";
  return { object, scope: scopeParts || object, rejectConsequence, approveLabel, rejectLabel };
}

type ApprovalNodeLike = Extract<WorkflowNode, { kind: "approval" }>;

function approvalInstance(step: ExecutionNode) {
  return `${step.key}:${step.iteration ?? ""}`;
}

// Consumption removes the pending request. Its server revision differs from the card's.
function pendingApprovalForStep(run: Run, step: ExecutionNode) {
  const instance = approvalInstance(step);
  const requests = run.autoApproval?.pending.filter(
    (request) =>
      request.runId === run.id && request.node === step.nodeId && request.nodeInstance === instance,
  );
  if (requests?.length !== 1) return;
  const { id, nodeInstance, materialVersion } = requests[0]!;
  return { id, nodeInstance, materialVersion };
}

function completedModelApproval(run: Run, step: ExecutionNode, state: PendingRequestState) {
  const request = state.approvalRequest;
  if (
    !request ||
    step.decision !== true ||
    request.nodeInstance !== approvalInstance(step) ||
    state.materialVersion !== materialVersionForRun(run)
  )
    return;

  const matches = run.autoApproval?.decisions.filter(
    (decision) =>
      decision.node === step.nodeId &&
      decision.nodeInstance === request.nodeInstance &&
      decision.requestId === request.id &&
      decision.materialVersion === request.materialVersion &&
      decision.source === "model" &&
      decision.outcome === "auto-approved" &&
      decision.manualItemIds.length === 0 &&
      decision.receipt &&
      decision.receipt.grantVersion === decision.grantVersion,
  );
  return matches?.length === 1 ? matches[0] : undefined;
}

export function openPendingFromRun(
  agentId: string,
  run: Run,
  now = Date.now(),
): PendingRequestState[] {
  if (run.status !== "running") return [];
  const result: PendingRequestState[] = [];
  for (const step of run.execution ?? []) {
    if (
      (step.kind !== "approval" && step.kind !== "user-input") ||
      step.status !== "waiting" ||
      step.answer !== undefined
    )
      continue;
    const node = run.definition ? findWorkflowNode(run.definition.nodes, step.nodeId) : undefined;
    if (!node || (node.kind !== "approval" && node.kind !== "user-input")) continue;
    const key = requestKey({ agentId, runId: run.id, node: step.key, nodeInstance: step.key });
    const materialVersion = materialVersionForRun(run);
    const fields = node.kind === "approval" ? (node.fields ?? []) : [];
    result.push({
      key,
      agentId,
      runId: run.id,
      node: step.key,
      nodeInstance: step.key,
      materialVersion,
      approvalRequest: pendingApprovalForStep(run, step),
      kind: node.kind,
      label: node.label ?? step.label ?? step.key,
      question: node.question ?? step.question ?? "",
      fields,
      onReject: node.kind === "approval" ? node.onReject : undefined,
      draft: emptyDraft(),
      collapsed: true,
      submitting: false,
      materialConfirmedVersion: materialVersion,
      active: true,
      updatedAt: now,
    });
  }
  return result;
}

export class PendingRequestStore {
  private states = new Map<string, PendingRequestState>();
  private listeners = new Set<() => void>();
  private snapshotCache: PendingRequestState[] = [];

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => {
    if (!this.snapshotCache) this.snapshotCache = [];
    return this.snapshotCache;
  };

  private emit() {
    this.snapshotCache = [...this.states.values()].sort((a, b) =>
      requestKey(a) < requestKey(b) ? -1 : 1,
    );
    for (const listener of this.listeners) listener();
  }

  get(key: string) {
    return this.states.get(key);
  }

  active(agentId?: string, runId?: string) {
    return this.getSnapshot().filter(
      (state) =>
        state.active &&
        (!agentId || state.agentId === agentId) &&
        (!runId || state.runId === runId),
    );
  }

  private completionOrigin(state: PendingRequestState): boolean | undefined {
    // Only a request that was observed waiting and never attempted locally is
    // provably an external completion. A disconnected/ambiguous submission stays neutral.
    if (state.submitting || state.localSubmission) return undefined;
    return true;
  }

  // eslint-disable-next-line complexity
  syncRun(agentId: string, run: Run | null, now = Date.now()) {
    if (!run) {
      for (const [key, state] of this.states) {
        if (state.agentId !== agentId || !state.active) continue;
        this.states.set(key, { ...state, active: false, updatedAt: now });
      }
      this.emit();
      return;
    }
    if (run.id && run.status !== "running") {
      // A finished run may still show a receipt for a decision submitted elsewhere.
      for (const [key, state] of this.states) {
        if (state.agentId !== agentId || state.runId !== run.id || !state.active) continue;
        const step = run.execution?.find((entry) => entry.key === state.node);
        if (step?.answer !== undefined) {
          const external = this.completionOrigin(state);
          const approval =
            external && !state.source ? completedModelApproval(run, step, state) : undefined;
          this.markExternalReceipt(key, {
            answer: step.answer,
            approved: step.decision,
            source: approval?.source ?? state.source ?? "user",
            model: approval?.model ?? state.model,
            rationale: approval?.rationale ?? state.rationale,
            at: now,
            external,
          });
        } else {
          this.states.set(key, { ...state, active: false, updatedAt: now });
        }
      }
      this.emit();
      return;
    }
    const open = openPendingFromRun(agentId, run, now);
    const openKeys = new Set(open.map((state) => state.key));
    for (const incoming of open) {
      const existing = this.states.get(incoming.key);
      if (!existing) {
        this.states.set(incoming.key, incoming);
        continue;
      }
      // A delayed waiting frame for the consumed request cannot reopen its model receipt.
      if (
        existing.receipt?.external &&
        existing.receipt.source === "model" &&
        incoming.approvalRequest &&
        existing.approvalRequest?.id === incoming.approvalRequest.id &&
        existing.approvalRequest.nodeInstance === incoming.approvalRequest.nodeInstance &&
        existing.approvalRequest.materialVersion === incoming.approvalRequest.materialVersion
      )
        continue;
      const materialChanged =
        existing.materialVersion !== incoming.materialVersion &&
        existing.materialConfirmedVersion === existing.materialVersion;
      this.states.set(incoming.key, {
        ...existing,
        ...incoming,
        // The consumption frame can arrive before the node answer.
        approvalRequest:
          incoming.approvalRequest ??
          (existing.materialVersion === incoming.materialVersion
            ? existing.approvalRequest
            : undefined),
        // Keep the user's draft and submission state across snapshots.
        draft: existing.draft,
        collapsed: existing.collapsed,
        submitting: existing.submitting,
        failed: existing.failed,
        receipt: existing.receipt,
        localSubmission: existing.localSubmission,
        preservedDraft: existing.preservedDraft,
        materialsOpen: existing.materialsOpen,
        materialsScrollTop: existing.materialsScrollTop,
        materialVersion: incoming.materialVersion,
        materialConfirmedVersion: materialChanged
          ? existing.materialConfirmedVersion
          : (existing.materialConfirmedVersion ?? incoming.materialVersion),
        materialChangedFrom: materialChanged
          ? existing.materialVersion
          : existing.materialChangedFrom,
        active: true,
        updatedAt: now,
      });
    }
    for (const [key, state] of this.states) {
      if (state.agentId !== agentId || state.runId !== run.id) continue;
      if (openKeys.has(key)) continue;
      const step = run.execution?.find((entry) => entry.key === state.node);
      if (step?.answer !== undefined && !state.receipt) {
        const external = this.completionOrigin(state);
        const approval =
          external && !state.source ? completedModelApproval(run, step, state) : undefined;
        const hasUnsent =
          Boolean(state.draft.answer.trim() || state.draft.comment.trim()) ||
          Object.values(state.draft.fields).some((value) => value.trim());
        this.states.set(key, {
          ...state,
          active: false,
          collapsed: true,
          localSubmission: undefined,
          receipt: {
            answer: step.answer,
            approved: step.decision,
            source: approval?.source ?? state.source ?? "user",
            model: approval?.model ?? state.model,
            rationale: approval?.rationale ?? state.rationale,
            at: now,
            external,
          },
          preservedDraft: hasUnsent ? state.draft : state.preservedDraft,
          updatedAt: now,
        });
      } else if (!state.receipt) {
        this.states.set(key, { ...state, active: false, updatedAt: now });
      }
    }
    this.emit();
  }

  setDraft(key: string, patch: Partial<PendingDraft>) {
    const state = this.states.get(key);
    if (!state || state.submitting || state.receipt) return;
    this.states.set(key, {
      ...state,
      draft: {
        ...state.draft,
        ...patch,
        fields: { ...state.draft.fields, ...patch.fields },
      },
      failed: undefined,
      updatedAt: Date.now(),
    });
    this.emit();
  }

  setField(key: string, field: string, value: string) {
    const state = this.states.get(key);
    if (!state) return;
    this.setDraft(key, { fields: { ...state.draft.fields, [field]: value } });
  }

  setMaterialsOpen(key: string, open: boolean) {
    const state = this.states.get(key);
    if (!state) return;
    this.states.set(key, { ...state, materialsOpen: open, updatedAt: Date.now() });
    this.emit();
  }

  setMaterialsScrollTop(key: string, top: number) {
    const state = this.states.get(key);
    if (!state || state.materialsScrollTop === top) return;
    // Scrolling inside the material panel should not rerender the card or move focus.
    this.states.set(key, { ...state, materialsScrollTop: top });
  }

  setCollapsed(key: string, collapsed: boolean) {
    const state = this.states.get(key);
    if (!state) return;
    // "稍后处理" only collapses; it never approves or rejects.
    this.states.set(key, { ...state, collapsed, collapseChosen: true, updatedAt: Date.now() });
    this.emit();
  }

  setQuestionOptions(key: string, choice: string | undefined) {
    this.setDraft(key, { choice, answer: choice ?? "" });
  }

  confirmMaterial(key: string, version?: string) {
    const state = this.states.get(key);
    if (!state) return;
    this.states.set(key, {
      ...state,
      materialConfirmedVersion: version ?? state.materialVersion,
      materialChangedFrom: undefined,
      updatedAt: Date.now(),
    });
    this.emit();
  }

  beginSubmit(key: string) {
    const state = this.states.get(key);
    if (!state || state.receipt) return false;
    if (state.submitting) return false;
    if (state.materialConfirmedVersion !== state.materialVersion) return false;
    this.states.set(key, {
      ...state,
      submitting: true,
      failed: undefined,
      localSubmission: "pending",
      updatedAt: Date.now(),
    });
    this.emit();
    return true;
  }

  markSubmitted(key: string, receipt: PendingReceipt) {
    const state = this.states.get(key);
    if (!state) return;
    this.states.set(key, {
      ...state,
      submitting: false,
      failed: undefined,
      localSubmission: undefined,
      receipt: { ...receipt, external: false },
      active: false,
      collapsed: true,
      updatedAt: receipt.at,
    });
    this.emit();
  }

  markFailed(key: string, error: string) {
    const state = this.states.get(key);
    if (!state) return;
    this.states.set(key, {
      ...state,
      submitting: false,
      failed: error,
      localSubmission: state.localSubmission === "pending" ? "uncertain" : state.localSubmission,
      updatedAt: Date.now(),
    });
    this.emit();
  }

  /** Another device handled the request: sync receipt, keep unsent local draft. */
  markExternalReceipt(key: string, receipt: PendingReceipt) {
    const state = this.states.get(key);
    if (!state) return;
    const hasUnsent =
      Boolean(state.draft.answer.trim() || state.draft.comment.trim()) ||
      Object.values(state.draft.fields).some((value) => value.trim());
    this.states.set(key, {
      ...state,
      submitting: false,
      localSubmission: undefined,
      active: false,
      receipt,
      collapsed: true,
      preservedDraft: hasUnsent ? state.draft : state.preservedDraft,
      updatedAt: receipt.at,
    });
    this.emit();
  }

  recoverAfterReconnect(key: string, stillWaiting: boolean) {
    const state = this.states.get(key);
    if (!state || !state.submitting) return;
    if (stillWaiting) {
      // Submission may never have reached the server; keep the input and allow retry.
      this.states.set(key, {
        ...state,
        submitting: false,
        localSubmission: "uncertain",
        failed: "连接中断，请确认后重试提交。已保留输入。",
        updatedAt: Date.now(),
      });
      this.emit();
    }
  }

  setAutoSource(key: string, source: "model" | "user", model?: string, rationale?: string) {
    const state = this.states.get(key);
    if (!state) return;
    this.states.set(key, { ...state, source, model, rationale, updatedAt: Date.now() });
    this.emit();
  }

  reset() {
    this.states.clear();
    this.emit();
  }
}

export const pendingRequestStore = new PendingRequestStore();

export function usePendingRequests() {
  return useSyncExternalStore(
    pendingRequestStore.subscribe,
    pendingRequestStore.getSnapshot,
    pendingRequestStore.getSnapshot,
  );
}

export function explicitApprovalAnswer(
  state: PendingRequestState,
  approved: boolean,
  values: Record<string, string | number | boolean> = {},
) {
  if (state.kind === "user-input") {
    if (!approved) return undefined;
    const answer = state.draft.choice ?? state.draft.answer;
    return answer.trim() ? answer : undefined;
  }
  return JSON.stringify({
    approved,
    values: approved ? values : {},
    comment: state.draft.comment.trim() || undefined,
  });
}
