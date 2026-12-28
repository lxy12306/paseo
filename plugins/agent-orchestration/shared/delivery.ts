import { z } from "zod";

export const deliveryTarget = z.object({
  remote: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
  range: z.string().min(1).optional(),
  commit: z.string().min(1).optional(),
  remoteRef: z.string().min(1).optional(),
});

export const deliveryApproval = z.object({
  nodeKey: z.string().min(1),
  output: z.string().min(1),
  status: z.enum(["pending", "approved", "rejected"]),
  answerDigest: z.string().optional(),
});

export const deliveryOperation = z.object({
  kind: z.enum(["commit", "push"]),
  status: z.enum(["pending", "confirmed", "unknown", "failed"]),
  commit: z.string().optional(),
  remote: z.string().optional(),
  branch: z.string().optional(),
  range: z.string().optional(),
  remoteRef: z.string().optional(),
  receipt: z.string().optional(),
  error: z.string().optional(),
  at: z.number().optional(),
});

export const deliveryStateSchema = z.object({
  route: z.enum(["local", "commit", "push"]),
  status: z.enum([
    "pending",
    "local-retained",
    "local-committed",
    "pending-push-confirmation",
    "push-rejected",
    "pushing",
    "pushed",
    "blocked",
    "reconciliation-unknown",
  ]),
  target: deliveryTarget.optional(),
  approval: deliveryApproval.optional(),
  operation: deliveryOperation.optional(),
  receipt: z.string().optional(),
  message: z.string().optional(),
  updatedAt: z.number().optional(),
  history: z
    .array(
      z.object({
        at: z.number(),
        status: z.string().min(1),
        message: z.string().optional(),
        commit: z.string().optional(),
        remoteRef: z.string().optional(),
      }),
    )
    .optional(),
});
export type DeliveryState = z.infer<typeof deliveryStateSchema>;

export interface DeliverySelection {
  route: "local" | "commit" | "push";
  remote?: string;
  branch?: string;
}

export function parseDeliverySelection(value: string | undefined): DeliverySelection {
  const text = (value ?? "").trim();
  if (!text) return { route: "local" };
  if (/推送|push/i.test(text)) {
    const match = /\b([A-Za-z0-9_.-]+)\/([A-Za-z0-9_./-]+)\b/.exec(text);
    return {
      route: "push",
      remote: match?.[1] ?? "fork",
      branch: match?.[2] ?? "main",
    };
  }
  if (/提交|commit/i.test(text)) return { route: "commit" };
  return { route: "local" };
}

export function deliverySelectionFromAnswer(answer: string | undefined) {
  if (!answer) return undefined;
  try {
    const parsed = JSON.parse(answer) as { values?: Record<string, unknown> };
    const value = parsed.values?.delivery;
    return typeof value === "string" ? parseDeliverySelection(value) : undefined;
  } catch {
    return undefined;
  }
}

function textField(record: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function booleanField(record: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) {
    const value = record[key];
    if (value === true || value === "true") return true;
    if (value === false || value === "false") return false;
  }
  return undefined;
}

interface DeliveryRecord {
  completed?: boolean;
  pushed?: boolean;
  commit?: string;
  remote?: string;
  branch?: string;
  range?: string;
  remoteRef?: string;
  receipt?: string;
  message?: string;
}

function parseDeliveryRecord(value: unknown): DeliveryRecord | undefined {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return { message: value.trim() || undefined };
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  return {
    completed: booleanField(record, "completed", "done"),
    pushed: booleanField(record, "pushed"),
    commit: textField(record, "commit", "commitHash", "head"),
    remote: textField(record, "remote", "remoteName"),
    branch: textField(record, "branch", "targetBranch"),
    range: textField(record, "range", "commits", "commitRange"),
    remoteRef: textField(record, "remoteRef", "remote_ref", "pushedCommit"),
    receipt: textField(record, "receipt", "receiptId"),
    message: textField(record, "message", "reason", "error"),
  };
}

export interface DeriveDeliveryInput {
  selection: DeliverySelection | undefined;
  acceptance?: {
    nodeKey: string;
    output: string;
    status: "pending" | "approved" | "rejected";
    answerDigest?: string;
  };
  deliveryRecord?: unknown;
  head?: string;
  branch?: string;
  remoteRef?: { checked: boolean; value?: string; error?: string };
  runDone: boolean;
  now?: number;
}

// eslint-disable-next-line complexity
export function deriveDeliveryState(input: DeriveDeliveryInput): DeliveryState | undefined {
  const { selection, acceptance, head, branch, remoteRef, runDone } = input;
  const record = parseDeliveryRecord(input.deliveryRecord);
  if (!selection && !acceptance && !record) return undefined;
  const route = selection?.route ?? (acceptance ? "push" : "local");
  const now = input.now ?? Date.now();
  const base: DeliveryState = {
    route,
    status: "pending",
    updatedAt: now,
  };
  if (acceptance)
    base.approval = {
      nodeKey: acceptance.nodeKey,
      output: acceptance.output,
      status: acceptance.status,
      ...(acceptance.answerDigest ? { answerDigest: acceptance.answerDigest } : {}),
    };
  const remote = record?.remote ?? selection?.remote;
  const targetBranch = record?.branch ?? selection?.branch;
  const commit = record?.commit ?? head;
  if (record?.range || commit || remote || targetBranch || record?.remoteRef)
    base.target = {
      ...(remote ? { remote } : {}),
      ...(targetBranch ? { branch: targetBranch } : {}),
      ...(record?.range ? { range: record.range } : {}),
      ...(commit ? { commit } : {}),
      ...(record?.remoteRef ? { remoteRef: record.remoteRef } : {}),
    };

  if (route === "local") {
    if (record?.completed === false) {
      return {
        ...base,
        status: "blocked",
        message: record.message ?? "Local delivery did not complete.",
      };
    }
    return {
      ...base,
      status: runDone || record?.completed ? "local-retained" : "pending",
      ...(record?.receipt ? { receipt: record.receipt } : {}),
      ...(record?.message ? { message: record.message } : {}),
    };
  }

  if (route === "commit") {
    if (record?.completed === false) {
      return {
        ...base,
        status: "blocked",
        message: record.message ?? "Local commit did not complete.",
      };
    }
    if (record?.commit && head && record.commit !== head) {
      return {
        ...base,
        status: "reconciliation-unknown",
        message: `Recorded commit ${record.commit} does not match current HEAD ${head}.`,
        operation: { kind: "commit", status: "unknown", commit: record.commit, at: now },
      };
    }
    const committed = record?.commit ?? (record?.completed ? head : undefined);
    if (!committed)
      return runDone
        ? { ...base, status: "blocked", message: "No local commit receipt was recorded." }
        : base;
    return {
      ...base,
      status: "local-committed",
      target: { ...base.target, ...(branch ? { branch } : {}), commit: committed },
      operation: { kind: "commit", status: "confirmed", commit: committed, at: now },
      receipt: record?.receipt ?? `local commit ${committed}`,
    };
  }

  // Remote delivery reuses the workflow's existing push approval. Never invent a second one.
  if (!acceptance || acceptance.status === "pending") {
    return {
      ...base,
      status: "pending-push-confirmation",
      message: "Waiting for the existing push approval. Nothing has been pushed.",
    };
  }
  if (acceptance.status === "rejected") {
    return {
      ...base,
      status: "push-rejected",
      message: "Push was rejected. Local changes are retained.",
    };
  }
  if (record?.completed === false) {
    return {
      ...base,
      status: "blocked",
      message: record.message ?? "Push did not complete.",
      operation: { kind: "push", status: "failed", error: record.message, at: now },
    };
  }
  const localCommit = record?.commit ?? head;
  const recordedPush = record?.pushed === true || Boolean(record?.remoteRef);
  if (recordedPush) {
    const recordedRef = record?.remoteRef ?? record?.commit ?? head;
    if (!remoteRef?.checked || remoteRef.error || !remoteRef.value) {
      return {
        ...base,
        status: "reconciliation-unknown",
        message:
          "Push receipt exists but the remote reference could not be verified. The operation is paused.",
        operation: {
          kind: "push",
          status: "unknown",
          ...(recordedRef ? { commit: recordedRef } : {}),
          remoteRef: record?.remoteRef,
          at: now,
        },
      };
    }
    if (recordedRef && remoteRef.value !== recordedRef) {
      return {
        ...base,
        status: "reconciliation-unknown",
        message: `Remote reference ${remoteRef.value} does not match recorded commit ${recordedRef}.`,
        operation: { kind: "push", status: "unknown", commit: recordedRef, at: now },
      };
    }
    return {
      ...base,
      status: "pushed",
      target: { ...base.target, commit: remoteRef.value, remoteRef: remoteRef.value },
      operation: {
        kind: "push",
        status: "confirmed",
        commit: remoteRef.value,
        remote: remote ?? undefined,
        branch: targetBranch,
        range: record?.range,
        remoteRef: remoteRef.value,
        at: now,
      },
      receipt: record?.receipt ?? `pushed ${remoteRef.value}`,
    };
  }
  // No saved receipt: check whether the remote already received the commit.
  if (remoteRef?.checked && remoteRef.value) {
    const expected = localCommit;
    if (expected && remoteRef.value !== expected) {
      return {
        ...base,
        status: "reconciliation-unknown",
        message: `Remote reference ${remoteRef.value} differs from local commit ${expected}.`,
        operation: { kind: "push", status: "unknown", commit: expected, at: now },
      };
    }
    return {
      ...base,
      status: "pushed",
      target: { ...base.target, commit: remoteRef.value, remoteRef: remoteRef.value },
      operation: {
        kind: "push",
        status: "confirmed",
        commit: remoteRef.value,
        remote: remote ?? undefined,
        branch: targetBranch,
        at: now,
      },
      receipt: `remote ${remote ?? ""}/${targetBranch ?? ""} at ${remoteRef.value}`.trim(),
    };
  }
  if (runDone || remoteRef?.checked || remoteRef?.error) {
    return {
      ...base,
      status: "reconciliation-unknown",
      message:
        remoteRef?.error ??
        "Push approval exists but no remote commit receipt could be confirmed. The operation is paused.",
      operation: {
        kind: "push",
        status: "unknown",
        ...(localCommit ? { commit: localCommit } : {}),
        at: now,
      },
    };
  }
  return {
    ...base,
    status: "pushing",
    operation: {
      kind: "push",
      status: "pending",
      ...(localCommit ? { commit: localCommit } : {}),
      at: now,
    },
  };
}

export function mergeDeliveryHistory(
  previous: DeliveryState | undefined,
  next: DeliveryState,
): DeliveryState {
  const history = [...(previous?.history ?? [])];
  const changed =
    !previous ||
    previous.status !== next.status ||
    previous.target?.commit !== next.target?.commit ||
    previous.target?.remoteRef !== next.target?.remoteRef;
  if (changed && history.at(-1)?.status !== next.status)
    history.push({
      at: next.updatedAt ?? Date.now(),
      status: next.status,
      ...(next.message ? { message: next.message } : {}),
      ...(next.target?.commit ? { commit: next.target.commit } : {}),
      ...(next.target?.remoteRef ? { remoteRef: next.target.remoteRef } : {}),
    });
  return { ...next, ...(history.length ? { history } : {}) };
}

export function deliverySummary(delivery: DeliveryState) {
  const target = delivery.target;
  const parts = [`Delivery: ${delivery.status}`];
  if (delivery.route) parts.push(`route ${delivery.route}`);
  if (target?.remote && target.branch) parts.push(`${target.remote}/${target.branch}`);
  if (target?.commit) parts.push(`commit ${target.commit}`);
  if (target?.remoteRef) parts.push(`remote ${target.remoteRef}`);
  if (target?.range) parts.push(`range ${target.range}`);
  if (delivery.approval)
    parts.push(`approval ${delivery.approval.status} (${delivery.approval.nodeKey})`);
  if (delivery.receipt) parts.push(`receipt ${delivery.receipt}`);
  if (delivery.message) parts.push(delivery.message);
  return parts.join(" · ");
}
