import { createHash } from "node:crypto";
import { lstat, mkdir, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { PaseoApi, PaseoWorkspace, PaseoWorkspaceListResult } from "@getpaseo/client";
import type { BunnyEvent, Decision, FleetView, FleetWorkspace } from "../shared/contracts.js";
import type { Ledger } from "./ledger.js";

type Location = Pick<
  FleetWorkspace,
  "name" | "directory" | "source" | "creationSource" | "activityAt"
>;

export const workspaceOrigin = "bunny.createdWorkspace";

function bunnyWorkspaceRoot() {
  const defaultHome = path.join(homedir(), ".paseo");
  const home = path.resolve(process.env.PASEO_HOME || defaultHome);
  return home === defaultHome ? path.join(homedir(), "Paseo", "Bunny") : home + "-bunny-workspaces";
}

// Ordinary projects must live outside daemon state. Paseo reserves its own
// workspaces/ subtree for managed, projectless workspaces.
export async function withWorkspaceFolder<T>(
  key: string,
  signal: AbortSignal | undefined,
  submit: (directory: string) => Promise<T>,
) {
  signal?.throwIfAborted();
  const root = bunnyWorkspaceRoot();
  // A key owns one folder even if a retry changes the title and is rejected.
  const suffix = createHash("sha256").update(key).digest("hex").slice(0, 24);
  const directory = path.join(root, "workspace-" + suffix);
  const created = await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error("工作区目录不可用。");
  // Never remove a reused directory or one whose submission may have succeeded.
  const cancelled = signal?.aborted;
  try {
    signal?.throwIfAborted();
    return await submit(directory);
  } catch (error) {
    if (
      created &&
      (cancelled || (error instanceof Error && error.message === "workspace_request_key_conflict"))
    ) {
      await rmdir(directory).catch(() => undefined);
    }
    throw error;
  }
}

function workspaceActivity(workspace: PaseoWorkspace) {
  if (workspace.activityAt) return workspace.activityAt;
  return [workspace.lastUserMessageAt, workspace.updatedAt, workspace.createdAt].reduce<
    string | undefined
  >((latest, candidate) => {
    if (!candidate) return latest;
    const time = Date.parse(candidate);
    return Number.isFinite(time) && (!latest || time > Date.parse(latest)) ? candidate : latest;
  }, undefined);
}

function describe(workspace: PaseoWorkspace): Location {
  return {
    source: workspace.creationSource === "bunny" ? "bunny" : undefined,
    creationSource: workspace.creationSource ?? "unknown",
    activityAt: workspaceActivity(workspace),
    name: workspace.title || workspace.name,
    directory: workspace.archivingAt ? null : workspace.workspaceDirectory || null,
  };
}

function isEmptyWorkspace(meta: Location | null, view: Awaited<ReturnType<Ledger["view"]>>) {
  return !meta && !view.spaces.length && !view.segment;
}

type ExpiredPublisher = (workspaceId: string, expired: Decision[]) => Promise<void> | void;

export async function fleet(
  paseo: PaseoApi,
  ledger: Ledger,
  first?: PaseoWorkspaceListResult,
  beforeView?: (workspaceId: string) => Promise<void>,
  onExpired?: ExpiredPublisher,
): Promise<FleetView> {
  const names = new Map<string, Location>();
  let page = first ?? (await paseo.workspaces.list());
  for (;;) {
    for (const item of page.entries) names.set(item.id, describe(item));
    const cursor = page.pageInfo.nextCursor;
    if (!cursor) break;
    page = await paseo.workspaces.list({ page: { cursor, limit: 200 } });
  }
  const ids = new Set([...names.keys(), ...(await ledger.workspaceIds())]);
  const workspaces = [];
  for (const id of ids) {
    const location = names.get(id) ?? { name: id, directory: null };
    await beforeView?.(id);
    const view = await ledger.view(id, async (expired) => {
      await onExpired?.(id, expired);
    });
    workspaces.push({ id, ...location, ...view });
  }
  return { workspaces: workspaces.sort((a, b) => a.name.localeCompare(b.name)) };
}

export async function watchFleet(
  paseo: PaseoApi,
  ledger: Ledger,
  push: (event: BunnyEvent) => Promise<void>,
  signal: AbortSignal,
  beforeView?: (workspaceId: string) => Promise<void>,
  onExpired?: ExpiredPublisher,
) {
  const listing = await paseo.workspaces.list({ subscribe: {} });
  const dirty = new Set<string>();
  const changes = new Map<string, Location | null>();
  const names = new Map<string, Location>();
  let snapshot: PaseoWorkspaceListResult | undefined = listing;
  let updating: string | undefined;
  let wake: (() => void) | undefined;
  let failure: unknown;
  const notify = () => wake?.();
  const mark = (id: string) => {
    dirty.add(id);
    notify();
  };
  const stop = ledger.subscribeAll(mark);
  signal.addEventListener("abort", notify);
  try {
    listing.subscription.subscribe({
      snapshot(next) {
        snapshot = next;
        changes.clear();
        dirty.clear();
        notify();
      },
      update(event) {
        if (event.type !== "workspace_update") return;
        const update = event.payload;
        if (update.kind === "remove") {
          changes.set(update.id, null);
          mark(update.id);
        } else {
          const id = update.workspace.id;
          const next = describe(update.workspace);
          const prior = names.get(id);
          // Ignore updates that do not affect the workspace list.
          if (
            !snapshot &&
            updating !== id &&
            !changes.has(id) &&
            prior?.name === next.name &&
            prior.directory === next.directory &&
            prior.source === next.source &&
            prior.creationSource === next.creationSource &&
            prior.activityAt === next.activityAt
          )
            return;
          changes.set(id, next);
          mark(id);
        }
      },
      error(error) {
        failure = error;
        notify();
      },
    });
    // Only this loop writes to the stream. Changes that arrive during pagination or
    // a slow push stay queued, and reconnect snapshots supersede older deltas.
    while (!signal.aborted) {
      if (failure) throw failure;
      if (snapshot) {
        const first = snapshot;
        snapshot = undefined;
        // The old names cannot be used to deduplicate events during pagination.
        names.clear();
        const { workspaces } = await fleet(paseo, ledger, first, beforeView, onExpired);
        if (snapshot || signal.aborted) continue;
        for (const { id, name, directory, source, creationSource, activityAt } of workspaces)
          names.set(id, { name, directory, source, creationSource, activityAt });
        await push({ type: "snapshot", workspaces });
        continue;
      }
      const id = dirty.values().next().value;
      if (id === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
        continue;
      }
      dirty.delete(id);
      updating = id;
      const change = changes.get(id);
      changes.delete(id);
      let meta = change === undefined ? names.get(id) : change;
      if (meta === undefined) {
        const workspace = await paseo.workspaces.ref(id).refresh();
        meta = workspace ? describe(workspace) : null;
      }
      await beforeView?.(id);
      const view = await ledger.view(id, async (expired) => {
        await onExpired?.(id, expired);
      });
      updating = undefined;
      if (snapshot || signal.aborted || changes.has(id)) continue;
      if (isEmptyWorkspace(meta, view)) {
        names.delete(id);
        await push({ type: "remove", id });
        continue;
      }
      const location = meta ?? { name: names.get(id)?.name ?? id, directory: null };
      names.set(id, location);
      await push({ type: "workspace", workspace: { id, ...location, ...view } });
    }
  } finally {
    stop();
    signal.removeEventListener("abort", notify);
    await listing.subscription.release();
  }
}
