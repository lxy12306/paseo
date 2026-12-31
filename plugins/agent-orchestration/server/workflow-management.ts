import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  runIndicator,
  workflowWaitStatus,
  type Run,
  type WorkflowDocumentState,
  type WorkflowFavorite,
  type WorkflowHistoryEntry,
  type WorkflowHistoryGroup,
  type WorkflowManagementCounts,
  type WorkflowManagementState,
  type WorkflowManagementView,
  type WorkflowTemplateEntry,
} from "../shared/contracts.js";

function publicRun(run: Run): Run {
  if (run.status === "failed" && run.recovery?.status === "diagnosing")
    return { ...run, status: "running", error: undefined };
  if (
    run.status === "done" &&
    run.optimization &&
    (run.optimization.status === "pending" || run.optimization.status === "running")
  )
    return { ...run, status: "running" };
  return run;
}
import type { ManagedTemplate } from "./workflow.js";
import { resolveManagedWorkflow, workflowTemplateKey } from "./workflow.js";

function normalizePath(value: string) {
  return value.replace(/\\/g, "/");
}

function relativeInside(root: string, file: string) {
  const relative = path.relative(root, file);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
    return undefined;
  return normalizePath(relative);
}

export function historyTemplateIdentity(
  workspaceId: string,
  run: Pick<Run, "id" | "path" | "target">,
) {
  const saved = run.path ? normalizePath(run.path) : undefined;
  if (saved && !path.isAbsolute(saved)) {
    return {
      templateKey: workflowTemplateKey(workspaceId, saved),
      path: saved,
      sourceDirectory: undefined,
      name: path.basename(saved, ".py"),
    };
  }
  if (saved && run.target) {
    const relative = relativeInside(run.target.directory, saved);
    if (relative)
      return {
        templateKey: workflowTemplateKey(workspaceId, relative),
        path: relative,
        sourceDirectory: undefined,
        name: path.basename(relative, ".py"),
      };
    return {
      templateKey: workflowTemplateKey(workspaceId, path.basename(saved), path.dirname(saved)),
      path: path.basename(saved),
      sourceDirectory: path.dirname(saved),
      name: path.basename(saved, ".py"),
    };
  }
  // Records without a path keep their own identity instead of merging by name.
  return {
    templateKey: JSON.stringify([workspaceId, "run", run.id]),
    path: undefined,
    sourceDirectory: undefined,
    name: saved ? path.basename(saved, ".py") : "Untitled workflow",
  };
}

export function pendingStepCount(run: Run) {
  return (run.execution ?? []).filter(
    (step) => step.status === "waiting" && step.answer === undefined && step.decision === undefined,
  ).length;
}

export interface OwnedHistoryRecord {
  owner: string;
  run: Run;
}

export function buildHistoryGroups(
  workspaceId: string,
  owner: string,
  records: OwnedHistoryRecord[],
  liveRuns: Run[] = [],
): WorkflowHistoryGroup[] {
  const byId = new Map<string, Run>();
  // Authorization filter happens before any aggregation or counting.
  for (const record of records) {
    if (record.owner !== owner || record.run.mode !== "workflow") continue;
    byId.set(record.run.id, record.run);
  }
  for (const run of liveRuns) {
    if (run.mode !== "workflow") continue;
    byId.set(run.id, run);
  }
  const groups = new Map<string, WorkflowHistoryGroup & { runs: WorkflowHistoryEntry[] }>();
  for (const run of byId.values()) {
    const identity = historyTemplateIdentity(workspaceId, run);
    const group = groups.get(identity.templateKey) ?? {
      templateKey: identity.templateKey,
      name: identity.name,
      ...(identity.path ? { path: identity.path } : {}),
      ...(identity.sourceDirectory ? { sourceDirectory: identity.sourceDirectory } : {}),
      runs: [],
      total: 0,
    };
    const waiting = workflowWaitStatus(publicRun(run));
    const entry: WorkflowHistoryEntry = {
      runId: run.id,
      templateKey: identity.templateKey,
      name: identity.name,
      ...(identity.path ? { path: identity.path } : {}),
      ...(identity.sourceDirectory ? { sourceDirectory: identity.sourceDirectory } : {}),
      ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
      status: run.status,
      ...(run.outcome ? { outcome: run.outcome } : {}),
      ...(waiting ? { waitingStatus: waiting } : {}),
      pendingCount: pendingStepCount(run),
      ...(run.script
        ? {}
        : { unavailable: true, error: "The original script snapshot is unavailable." }),
    };
    group.runs.push(entry);
    groups.set(identity.templateKey, group);
  }
  const result = [...groups.values()].map((group) => {
    group.runs.sort((a, b) => {
      const left = a.startedAt ?? 0;
      const right = b.startedAt ?? 0;
      return right - left || a.runId.localeCompare(b.runId);
    });
    group.total = group.runs.length;
    return group;
  });
  result.sort((a, b) => {
    const left = Math.max(...a.runs.map((run) => run.startedAt ?? 0), 0);
    const right = Math.max(...b.runs.map((run) => run.startedAt ?? 0), 0);
    return right - left || a.templateKey.localeCompare(b.templateKey);
  });
  return result;
}

export function paginateHistoryGroups(
  workspaceId: string,
  owner: string,
  groups: WorkflowHistoryGroup[],
  templateKey: string | undefined,
  cursor: string | undefined,
  limit: number,
) {
  const offset = cursor ? Number.parseInt(cursor, 10) : 0;
  if (!Number.isInteger(offset) || offset < 0) throw new Error("Invalid history cursor.");
  const all = groups.flatMap((group) =>
    !templateKey || group.templateKey === templateKey ? group.runs : [],
  );
  const sorted = all.toSorted((a, b) => {
    const left = a.startedAt ?? 0;
    const right = b.startedAt ?? 0;
    return right - left || a.runId.localeCompare(b.runId);
  });
  const entries = sorted.slice(offset, offset + limit);
  const next = offset + entries.length;
  return {
    entries,
    total: sorted.length,
    ...(next < sorted.length ? { nextCursor: String(next) } : {}),
  };
}

export function summarizeTemplates(
  workspaceId: string,
  templates: ManagedTemplate[],
  favorites: WorkflowFavorite[],
  history: WorkflowHistoryGroup[],
  sourceDirectory?: string,
): WorkflowTemplateEntry[] {
  const favoriteKeys = new Set(favorites.map((favorite) => favorite.templateKey));
  const byKey = new Map(history.map((group) => [group.templateKey, group]));
  const entries = templates.map<WorkflowTemplateEntry>((template) => {
    const templateKey = workflowTemplateKey(workspaceId, template.path, sourceDirectory);
    const group = byKey.get(templateKey);
    const latest = group?.runs[0]?.startedAt;
    return {
      templateKey,
      name: template.name,
      path: template.path,
      ...(sourceDirectory ? { sourceDirectory } : {}),
      resolvedPath: template.resolvedPath,
      ...(template.versionDigest ? { versionDigest: template.versionDigest } : {}),
      favorite: favoriteKeys.has(templateKey),
      available: template.available,
      ...(template.error ? { error: template.error } : {}),
      runCount: group?.total ?? 0,
      ...(latest !== undefined ? { latestRunAt: latest } : {}),
    };
  });
  const present = new Set(entries.map((entry) => entry.templateKey));
  for (const favorite of favorites) {
    if (present.has(favorite.templateKey)) continue;
    present.add(favorite.templateKey);
    const group = byKey.get(favorite.templateKey);
    const latest = group?.runs[0]?.startedAt;
    entries.push({
      templateKey: favorite.templateKey,
      name: favorite.name ?? path.basename(favorite.path, ".py"),
      path: favorite.path,
      ...(favorite.sourceDirectory ? { sourceDirectory: favorite.sourceDirectory } : {}),
      favorite: true,
      available: false,
      error: "The saved template is missing or unavailable.",
      runCount: group?.total ?? 0,
      ...(latest !== undefined ? { latestRunAt: latest } : {}),
    });
  }
  // Include templates that only appear in history so users can reach old runs.
  for (const group of history) {
    if (present.has(group.templateKey)) continue;
    present.add(group.templateKey);
    entries.push({
      templateKey: group.templateKey,
      name: group.name,
      path: group.path ?? group.name,
      ...(group.sourceDirectory ? { sourceDirectory: group.sourceDirectory } : {}),
      favorite: favoriteKeys.has(group.templateKey),
      available: false,
      error: "This template is not present in the workspace.",
      runCount: group.total,
      ...(group.runs[0]?.startedAt !== undefined ? { latestRunAt: group.runs[0].startedAt } : {}),
    });
  }
  entries.sort(
    (a, b) =>
      Number(b.favorite) - Number(a.favorite) ||
      Number(b.available) - Number(a.available) ||
      a.path.localeCompare(b.path, undefined, { numeric: true }),
  );
  return entries;
}

export function managementCounts(
  documents: WorkflowDocumentState[],
  runs: Run[],
): WorkflowManagementCounts {
  const counts: WorkflowManagementCounts = {
    unsaved: documents.filter((doc) => doc.dirty).length,
    running: 0,
    approval: 0,
    input: 0,
    failed: 0,
  };
  const byId = new Map(runs.map((run) => [run.id, run]));
  for (const run of byId.values()) {
    const indicator = runIndicator(publicRun(run));
    if (indicator) counts[indicator] += 1;
  }
  return counts;
}

export function documentSummary(doc: WorkflowDocumentState) {
  return {
    documentId: doc.documentId,
    templateKey: doc.templateKey,
    ...(doc.name ? { name: doc.name } : {}),
    path: doc.path,
    ...(doc.sourceDirectory ? { sourceDirectory: doc.sourceDirectory } : {}),
    ...(doc.resolvedPath ? { resolvedPath: doc.resolvedPath } : {}),
    ...(doc.versionDigest ? { versionDigest: doc.versionDigest } : {}),
    ...(doc.origin ? { origin: doc.origin } : {}),
    ...(doc.runId ? { runId: doc.runId } : {}),
    dirty: doc.dirty,
    ...(doc.updatedAt !== undefined ? { updatedAt: doc.updatedAt } : {}),
  };
}

export function newDocumentState(input: {
  owner: string;
  templateKey: string;
  name?: string;
  path: string;
  sourceDirectory?: string;
  resolvedPath?: string;
  versionDigest?: string;
  origin: "template" | "history-draft" | "current" | "history-view";
  runId?: string;
  source: string;
  digest: string;
  documentId?: string;
}): WorkflowDocumentState {
  return {
    documentId: input.documentId ?? randomUUID(),
    templateKey: input.templateKey,
    owner: input.owner,
    ...(input.name ? { name: input.name } : {}),
    path: input.path,
    ...(input.sourceDirectory ? { sourceDirectory: input.sourceDirectory } : {}),
    ...(input.resolvedPath ? { resolvedPath: input.resolvedPath } : {}),
    ...(input.versionDigest ? { versionDigest: input.versionDigest } : {}),
    origin: input.origin,
    ...(input.runId ? { runId: input.runId } : {}),
    source: input.source,
    digest: input.digest,
    baseline: input.digest,
    dirty: false,
    updatedAt: Date.now(),
  };
}

export async function openTemplateDocument(
  workspaceId: string,
  owner: string,
  targetDirectory: string,
  relativePath: string,
  sourceDirectory: string | undefined,
  existing: WorkflowDocumentState | undefined,
) {
  const resolved = await resolveManagedWorkflow(targetDirectory, relativePath, sourceDirectory);
  const identity = historyTemplateIdentityForPath(workspaceId, resolved.path, sourceDirectory);
  const versionChanged = Boolean(
    existing?.versionDigest && existing.versionDigest !== resolved.versionDigest,
  );
  return {
    templateKey: identity.templateKey,
    name: path.basename(resolved.path, ".py"),
    path: resolved.path,
    resolvedPath: resolved.resolvedPath,
    versionDigest: resolved.versionDigest,
    source: resolved.script,
    digest: resolved.digest,
    versionChanged,
    notice: versionChanged
      ? "A newer workflow version is available. This document keeps its loaded snapshot until you reload it."
      : undefined,
  };
}

export function historyTemplateIdentityForPath(
  workspaceId: string,
  relativePath: string,
  sourceDirectory?: string,
) {
  const normalized = normalizePath(relativePath);
  return { templateKey: workflowTemplateKey(workspaceId, normalized, sourceDirectory) };
}

export async function directoryIdentityOf(folder: string) {
  const info = await stat(folder, { bigint: true });
  return `${info.dev}:${info.ino}`;
}

export async function pathStillPresent(root: string, relativePath: string) {
  try {
    const resolved = await resolveManagedWorkflow(root, relativePath);
    return { present: true, resolved };
  } catch (error) {
    return { present: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function view(
  workspaceId: string,
  state: WorkflowManagementState,
  templates: WorkflowTemplateEntry[],
  history: WorkflowHistoryGroup[],
  runs: Run[],
): WorkflowManagementView {
  return {
    workspaceId,
    revision: state.revision,
    templates,
    documents: state.documents.map(documentSummary),
    history,
    openOrder: state.openOrder,
    ...(state.selectedDocumentId ? { selectedDocumentId: state.selectedDocumentId } : {}),
    ...(state.recent ? { recent: state.recent } : {}),
    counts: managementCounts(state.documents, runs),
  };
}

export async function fileIdentity(file: string) {
  const info = await lstat(file, { bigint: true });
  return `${info.dev}:${info.ino}`;
}

export async function digestText(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export async function readDirectorySafe(folder: string) {
  return readdir(folder).catch(() => []);
}
