import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const DRAFT_SNAPSHOT_ROOT = "paseo-workflows";

export function draftDigest(source: string) {
  return createHash("sha256").update(source, "utf8").digest("hex");
}

export class DraftSnapshotConflictError extends Error {}
export class DraftSnapshotPathError extends Error {}

export const draftSnapshotJournalSchema = z.object({
  runId: z.string().min(1),
  approvedDigest: z.string().regex(/^[0-9a-f]{64}$/),
  workspace: z.string().min(1),
  targetPath: z.string().min(1),
  snapshotSavedAt: z.number().nonnegative().optional(),
  versionPublished: z
    .object({ version: z.number().int().positive(), directory: z.string() })
    .optional(),
  retryCount: z.number().int().nonnegative().default(0),
  nextRetryAt: z.number().optional(),
  lastError: z.string().optional(),
  status: z.enum(["pending", "snapshot", "version", "done", "failed", "manual"]),
  updatedAt: z.number().nonnegative(),
});
export type DraftSnapshotJournal = z.infer<typeof draftSnapshotJournalSchema>;

export function draftSnapshotRetryMessage(error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  return `保存获批工作流快照失败：${reason}。已保留复盘结果，请点击「保存并重试」。`;
}

function safeRunId(runId: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(runId) || runId.includes(".."))
    throw new DraftSnapshotPathError("Invalid run ID for the workflow snapshot.");
  return runId;
}

function safeFilename(filename = "workflow.py") {
  if (
    path.basename(filename) !== filename ||
    filename === "." ||
    filename === ".." ||
    !filename.endsWith(".py") ||
    filename.includes("\\") ||
    filename.length > 100
  )
    throw new DraftSnapshotPathError("Invalid snapshot filename.");
  return filename;
}

function inside(parent: string, child: string) {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Resolve the snapshot path strictly inside the launch workspace. */
export async function draftSnapshotTarget(input: {
  workspace: string;
  runId: string;
  filename?: string;
}) {
  const workspace = await realpath(input.workspace).catch(() => {
    throw new DraftSnapshotPathError("The launch workspace is unavailable.");
  });
  const stat = await lstat(workspace);
  if (!stat.isDirectory())
    throw new DraftSnapshotPathError("The launch workspace is not a directory.");
  const root = path.join(workspace, DRAFT_SNAPSHOT_ROOT);
  const directory = path.join(root, safeRunId(input.runId));
  const target = path.join(directory, safeFilename(input.filename));
  if (!inside(workspace, root) || !inside(root, directory) || !inside(directory, target))
    throw new DraftSnapshotPathError("The snapshot path leaves the launch workspace.");
  return { workspace, root, directory, target };
}

async function ensureDirectoryInside(root: string, directory: string) {
  const existing = await lstat(directory).catch(() => undefined);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory())
      throw new DraftSnapshotPathError("Refusing a non-directory snapshot path.");
    const resolved = await realpath(directory);
    if (!inside(root, resolved) && resolved !== root)
      throw new DraftSnapshotPathError("The snapshot directory leaves the launch workspace.");
    return;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const resolved = await realpath(directory);
  if (!inside(root, resolved) && resolved !== root)
    throw new DraftSnapshotPathError("The snapshot directory leaves the launch workspace.");
}

/**
 * Persist the approved Python snapshot without overwriting existing files.
 * Writing a sibling temp file and linking it into place makes an interrupted
 * write harmless and repeatable.
 */
export async function saveApprovedDraftSnapshot(input: {
  workspace: string;
  runId: string;
  approvedSource: string;
  approvedDigest?: string;
  filename?: string;
}): Promise<{ path: string; directory: string; digest: string; reused: boolean }> {
  const digest = draftDigest(input.approvedSource);
  if (input.approvedDigest && input.approvedDigest !== digest)
    throw new DraftSnapshotConflictError(
      "The saved Python does not match the approved workflow snapshot.",
    );
  const { workspace, root, directory, target } = await draftSnapshotTarget(input);
  await ensureDirectoryInside(workspace, root);
  await ensureDirectoryInside(root, directory);
  const existing = await lstat(target).catch(() => undefined);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile())
      throw new DraftSnapshotPathError("Refusing to replace a non-regular snapshot file.");
    const current = await readFile(target, "utf8");
    if (current === input.approvedSource) return { path: target, directory, digest, reused: true };
    throw new DraftSnapshotConflictError(
      `A different workflow snapshot already exists at ${path.relative(workspace, target)}. Preserve it and choose another run.`,
    );
  }
  const temp = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, input.approvedSource, { flag: "wx", mode: 0o600 });
    // link() fails if another writer created the target first; never clobber it.
    const { link } = await import("node:fs/promises");
    try {
      await link(temp, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const current = await readFile(target, "utf8");
      if (current === input.approvedSource)
        return { path: target, directory, digest, reused: true };
      throw new DraftSnapshotConflictError(
        `A different workflow snapshot already exists at ${path.relative(workspace, target)}.`,
      );
    }
    return { path: target, directory, digest, reused: false };
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

export class DraftSnapshotJournalStore {
  constructor(private readonly dataDirectory: string) {}

  private file(runId: string) {
    return path.join(this.dataDirectory, "draft-snapshots", `${safeRunId(runId)}.json`);
  }

  async load(runId: string): Promise<DraftSnapshotJournal | undefined> {
    try {
      return draftSnapshotJournalSchema.parse(JSON.parse(await readFile(this.file(runId), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async save(journal: DraftSnapshotJournal) {
    const parsed = draftSnapshotJournalSchema.parse(journal);
    const target = this.file(parsed.runId);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temp = `${target}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(parsed), { mode: 0o600 });
    try {
      await rename(temp, target);
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
    }
    return parsed;
  }
}

export interface PublishApprovedSnapshotOptions {
  journal: DraftSnapshotJournalStore;
  workspace: string;
  runId: string;
  approvedSource: string;
  approvedDigest?: string;
  now?: number;
  /** Publishes the optimized version once; must not execute the workflow. */
  publishVersion?: (input: {
    snapshotPath: string;
    workspace: string;
    runId: string;
    digest: string;
  }) => Promise<{ version: number; directory: string } | undefined>;
  backoff?: (retryCount: number) => number;
}

export interface PublishApprovedSnapshotResult {
  status: "done" | "retry" | "manual";
  path?: string;
  journal: DraftSnapshotJournal;
  message?: string;
  version?: { version: number; directory: string };
}

/**
 * Resumable publication of an approved draft snapshot. Each completed step is
 * persisted; a retry skips finished work and never publishes a duplicate
 * version or re-executes the workflow.
 */
// eslint-disable-next-line complexity
export async function publishApprovedSnapshot(
  options: PublishApprovedSnapshotOptions,
): Promise<PublishApprovedSnapshotResult> {
  const now = options.now ?? Date.now();
  const backoff = options.backoff ?? ((count: number) => Math.min(60_000, 500 * 2 ** count));
  let journal = await options.journal.load(options.runId);
  const digest = draftDigest(options.approvedSource);
  if (options.approvedDigest && options.approvedDigest !== digest)
    throw new DraftSnapshotConflictError(
      "The saved Python does not match the approved workflow snapshot.",
    );
  if (journal && journal.approvedDigest !== digest)
    throw new DraftSnapshotConflictError(
      "This run already has a snapshot for a different approved workflow.",
    );
  const target = await draftSnapshotTarget({ workspace: options.workspace, runId: options.runId });
  journal ??= {
    runId: options.runId,
    approvedDigest: digest,
    workspace: target.workspace,
    targetPath: target.target,
    status: "pending",
    retryCount: 0,
    updatedAt: now,
  };
  if (journal.status === "done" && journal.versionPublished)
    return {
      status: "done",
      path: journal.targetPath,
      journal,
      version: journal.versionPublished,
    };
  if (journal.status === "manual")
    return { status: "manual", path: journal.targetPath, journal, message: journal.lastError };
  if (journal.nextRetryAt !== undefined && now < journal.nextRetryAt)
    return { status: "retry", path: journal.targetPath, journal, message: journal.lastError };
  try {
    const saved = await saveApprovedDraftSnapshot({
      workspace: options.workspace,
      runId: options.runId,
      approvedSource: options.approvedSource,
      approvedDigest: digest,
    });
    if (journal.snapshotSavedAt === undefined || journal.targetPath !== saved.path) {
      journal = await options.journal.save({
        ...journal,
        targetPath: saved.path,
        snapshotSavedAt: now,
        status: "version",
        updatedAt: now,
      });
    }
    let version = journal.versionPublished;
    if (!version) {
      // A publish failure is resumable; a crash after publishing is reconciled
      // by the idempotent version publisher returning the existing version.
      version = await options.publishVersion?.({
        snapshotPath: saved.path,
        workspace: target.workspace,
        runId: options.runId,
        digest,
      });
      if (!version) throw new Error("No optimized version was published.");
      journal = await options.journal.save({
        ...journal,
        versionPublished: version,
        status: "done",
        lastError: undefined,
        nextRetryAt: undefined,
        updatedAt: now,
      });
    }
    return { status: "done", path: saved.path, journal, version };
  } catch (error) {
    const retryCount = journal.retryCount + 1;
    const message =
      error instanceof DraftSnapshotPathError
        ? error.message
        : `${error instanceof Error ? error.message : String(error)}`;
    const manual = error instanceof DraftSnapshotPathError;
    let failureStatus: DraftSnapshotJournal["status"] = "pending";
    if (manual) failureStatus = "manual";
    else if (journal.snapshotSavedAt !== undefined) failureStatus = "version";
    const next = await options.journal.save({
      ...journal,
      retryCount,
      lastError: draftSnapshotRetryMessage(message),
      status: failureStatus,
      nextRetryAt: manual ? undefined : now + backoff(retryCount),
      updatedAt: now,
    });
    const resultStatus = manual ? "manual" : "retry";
    return {
      status: resultStatus,
      path: journal.targetPath,
      journal: next,
      message: next.lastError,
    };
  }
}
