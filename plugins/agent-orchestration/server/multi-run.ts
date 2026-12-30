import { workflowWaitStatus, type Run } from "../shared/contracts.js";
import { findWorkflowNode } from "../shared/workflow-definition.js";

const terminal = new Set<Run["status"]>(["done", "failed", "canceled"]);

export function isTerminalRun(run: Run) {
  return terminal.has(run.status);
}

/** R22: a run may wait for input, an approval, or delivery confirmation. */
export function runAwaitingUser(run: Run) {
  if (run.status === "approval") return true;
  if (
    run.delivery?.status === "pending-push-confirmation" ||
    run.delivery?.approval?.status === "pending"
  )
    return true;
  return Boolean(
    run.execution?.some(
      (step) =>
        step.status === "waiting" &&
        step.answer === undefined &&
        (step.kind === "approval" || step.kind === "user-input"),
    ),
  );
}

export function runPendingCount(run: Run) {
  if (run.status !== "running") return 0;
  return (
    run.execution?.filter(
      (step) =>
        step.status === "waiting" &&
        step.answer === undefined &&
        step.decision === undefined &&
        (step.kind === "approval" || step.kind === "user-input"),
    ).length ?? 0
  );
}

export function workflowNameFor(run: Run) {
  const end = run.definition?.nodes.find((node) => node.kind === "end");
  if (end && "label" in end && typeof end.label === "string" && end.label.trim()) return end.label;
  if (run.path) return run.path.split("/").pop() ?? run.path;
  if (run.request.trim()) return run.request.trim().slice(0, 60);
  return run.id;
}

/** R14: two active runs sharing a worktree must surface the write conflict. */
export function sharesWriteTarget(left: Run, right: Run) {
  if (left.id === right.id) return false;
  if (!left.target && !right.target && !left.mode.includes("swarm")) return false;
  const a = left.target;
  const b = right.target;
  if (a && b) {
    if (a.directory === b.directory) return true;
    if (a.workspaceId && b.workspaceId && a.workspaceId === b.workspaceId) return true;
    if (a.identity && b.identity && a.identity === b.identity) return true;
    return false;
  }
  return false;
}

export interface RunListEntry {
  runId: string;
  request: string;
  workflowName: string;
  status: Run["status"];
  waitingForUser: boolean;
  waitingStatus?: ReturnType<typeof workflowWaitStatus>;
  pendingCount: number;
  startedAt?: number;
  targetDirectory?: string;
  writeConflict: boolean;
  run: Run;
}

export function buildRunList(runs: Run[]): RunListEntry[] {
  const active = runs.filter((run) => !isTerminalRun(run));
  return runs
    .map((run) => ({
      runId: run.id,
      request: run.request,
      workflowName: workflowNameFor(run),
      status: run.status,
      waitingForUser: runAwaitingUser(run),
      waitingStatus: workflowWaitStatus(run),
      pendingCount: runPendingCount(run),
      startedAt: run.startedAt,
      ...(run.target ? { targetDirectory: run.target.directory } : {}),
      writeConflict:
        !isTerminalRun(run) &&
        active.some((other) => other.id !== run.id && sharesWriteTarget(run, other)),
      run,
    }))
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

/** Old clients omit runId: only a unique target may be operated on. */
export function resolveLegacyRun(runs: Run[], runId?: string) {
  if (runId) {
    const found = runs.find((run) => run.id === runId);
    if (!found) throw new Error("This run is no longer available in this conversation.");
    return found;
  }
  const open = runs.filter((run) => !isTerminalRun(run));
  if (open.length === 1) return open[0]!;
  if (open.length > 1)
    throw new Error(
      "Multiple workflow runs are pending in this conversation. Specify runId before changing one.",
    );
  const latest = runs.toSorted((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
  if (!latest) throw new Error("No workflow run is available in this conversation.");
  return latest;
}

export function waitingStepLabel(run: Run, key: string) {
  const step = run.execution?.find((entry) => entry.key === key);
  if (!step) return key;
  const node = run.definition ? findWorkflowNode(run.definition.nodes, step.nodeId) : undefined;
  if (node && "label" in node && typeof node.label === "string") return node.label;
  return step.label;
}
