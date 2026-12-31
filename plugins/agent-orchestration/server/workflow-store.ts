/* eslint-disable complexity -- management state parsing normalizes optional legacy fields */
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, mkdirSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  cleanupNode,
  run as runSchema,
  sharedCleanupStep,
  type ArtifactDirectory,
  type Run,
  type WorkflowDocumentState,
  type WorkflowFavorite,
  type WorkflowManagementState,
} from "../shared/contracts.js";
import { artifactPath } from "../shared/workflow-definition.js";

interface ArtifactParent {
  directory: string;
  identity: string;
  created: boolean;
}

interface ArtifactCommit {
  owner: string;
  run: Run;
  output: string;
  key: string;
  assertCurrent(): void;
  onCommit(): void;
}

type RemovalMode = "manual" | "resume" | { owner: string; confirmation: string };
const uuid = z.uuid();
const workflowRecord = z.object({
  owner: uuid,
  run: runSchema,
  cleanupRequested: z.literal(true).optional(),
});
const identitySchema = z.string().regex(/^\d+\.\d+\.-?\d+$/);
const directoryRecord = z.object({
  runId: uuid,
  shared: identitySchema,
  edits: identitySchema.optional(),
});
const publication = z.object({
  runId: uuid,
  key: z.string(),
  output: artifactPath,
  result: identitySchema,
  previous: identitySchema.nullable(),
});

// A recursive removal can fail halfway through. Move the whole transaction out
// of the startup scan before a later publication can change the same path.
function retirePublication(scratch: string) {
  const retired = path.join(path.dirname(scratch), "retired-" + path.basename(scratch));
  renameSync(scratch, retired);
  return retired;
}

// Older approvals only staged the proposed snapshot. A later saved decision
// for every staged input proves that none of them still needs to be published.
async function hasSavedDecisions(scratch: string, owner: string, run: Run) {
  const staged = workflowRecord.parse(
    JSON.parse(await readFile(path.join(scratch, "run.json"), "utf8")),
  );
  if (staged.owner !== owner || staged.run.id !== run.id || staged.run.digest !== run.digest)
    return false;
  let found = false;
  for (const input of staged.run.execution ?? []) {
    const saved = run.execution?.find(
      (step) => step.key === input.key && step.nodeId === input.nodeId,
    );
    if (input.extraOutputs?.some((output) => !saved?.extraOutputs?.includes(output))) return false;
    if (input.answer === undefined || input.status !== "done") continue;
    if (saved?.status !== "done" || saved.answer === undefined) return false;
    found = true;
  }
  return found;
}

async function completedStagedTurn(
  run: Run,
  intent: z.infer<typeof publication>,
  scratch: string,
  owner: string,
) {
  const staged = workflowRecord.parse(
    JSON.parse(await readFile(path.join(scratch, "run.json"), "utf8")),
  );
  const from = staged.run.execution?.find((step) => step.key === intent.key);
  const to = run.execution?.find((step) => step.key === intent.key);
  return (
    staged.owner === owner &&
    staged.run.id === run.id &&
    staged.run.digest === run.digest &&
    staged.run.status === "running" &&
    from?.kind === "agent-turn" &&
    from.status === "running" &&
    !!from.extraOutputs?.includes(intent.output) &&
    to?.status === "done" &&
    from.nodeId === to.nodeId &&
    from.agentId === to.agentId &&
    from.attempt === to.attempt &&
    !!from.messageId &&
    from.messageId === to.messageId
  );
}

export class PublicationFailure extends Error {
  constructor(
    readonly key: string,
    message: string,
  ) {
    super(message);
  }
}

const removalRecord = z.object({
  runId: uuid,
  targets: z
    .array(
      z.object({
        key: z.enum(["edits", "shared"]),
        identity: identitySchema,
        phase: z.enum(["pending", "staged", "removed"]),
      }),
    )
    .max(2),
});
function directoryIdentity(stat: import("node:fs").BigIntStats) {
  return `${stat.dev}.${stat.ino}.${stat.birthtimeNs}`;
}
async function checkedRemovalDirectory(file: string, identity: string) {
  const stat = await directoryInfo(file);
  if (stat && directoryIdentity(stat) !== identity)
    throw new Error(`The shared directory changed during removal. Files are preserved at ${file}.`);
  return stat;
}
function pendingEditIdentity(record: z.infer<typeof removalRecord>) {
  return record.targets.find((t) => t.key === "edits" && t.phase === "pending")?.identity;
}
function publishRegisteredEdits(edits: string, identity?: string) {
  if (!identity || lstatSync(edits, { throwIfNoEntry: false })) return;
  const pending = edits + ".pending-" + identity;
  const staged = lstatSync(pending, { bigint: true, throwIfNoEntry: false });
  if (!staged) return;
  if (!staged.isDirectory() || directoryIdentity(staged) !== identity)
    throw new Error("Pending artifact edit directory identity changed.");
  renameSync(pending, edits);
}
function matchesPendingTarget(
  record: z.infer<typeof removalRecord>,
  key: "shared" | "edits",
  info: import("node:fs").BigIntStats,
) {
  const target = record.targets.find((t) => t.key === key);
  return target?.phase === "pending" && target.identity === directoryIdentity(info);
}
function stagedName(runId: string, identity: string) {
  return runId + "." + identity.slice(0, identity.lastIndexOf("."));
}
function serializeRecord(owner: string, run: Run, cleanupRequested?: true) {
  const contents = JSON.stringify({ owner, run, cleanupRequested });
  workflowRecord.parse(JSON.parse(contents));
  return contents;
}
const artifactEdit = z.object({ name: artifactPath, revision: z.string().regex(/^[\da-f]{64}$/) });
const artifactLimit = 1_000_000;
const staleArtifact =
  "This artifact changed after you opened it. Reopen it to read the latest version.";
export type WorkflowRecord = z.infer<typeof workflowRecord>;

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

class ArtifactParentUnavailable extends Error {}

function artifactRevision(contents: Buffer | string) {
  return createHash("sha256").update(contents).digest("hex");
}

// Saved versions include timestamps. Backup links change ctime, and setting
// mtime on macOS can change birthtime. Neither publishes a new output.
function outputIdentity(version: string) {
  const [file, , , revision] = version.split(":");
  const [device, inode] = file.split(".");
  return `${device}.${inode}:${revision}`;
}

function artifactText(contents: Buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(contents);
  } catch {
    throw new Error("Only UTF-8 text artifacts can be opened in the editor.");
  }
}

function exists(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "EEXIST";
}

function statIfPresent(file: string) {
  return lstat(file, { bigint: true }).catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
}

function rollbackParents(parents: ArtifactParent[]) {
  if (!parents.some((parent) => parent.created)) return;
  try {
    // Validate the whole chain before descending through a possibly replaced parent.
    for (const { directory, identity } of parents) {
      const current = lstatSync(directory, { bigint: true });
      if (!current.isDirectory() || directoryIdentity(current) !== identity) return;
    }
    for (const { directory, created } of parents.toReversed()) {
      if (created) rmdirSync(directory);
    }
  } catch (error) {
    // Another writer may already have populated the directory.
    if (!missing(error) && !exists(error) && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY")
      console.warn("Could not roll back workflow artifact directories", error);
  }
}

async function directoryInfo(file: string) {
  const stat = await statIfPresent(file);
  if (stat && !stat.isDirectory()) throw new Error("Invalid workflow shared directory.");
  return stat;
}

// Earlier versions left an empty sibling after saving. Include it in the
// confirmation fingerprint, but never adopt it as a removal target.
async function legacyEditState(edits: string) {
  const sibling = await statIfPresent(edits);
  if (!sibling) return "absent";
  if (!sibling.isDirectory() || (await readdir(edits)).length) return;
  return [directoryIdentity(sibling), String(sibling.ctimeNs)];
}

async function legacyEditDirectory(edits: string, create: boolean) {
  // Only finish the individual edit created by this save, never scan its siblings.
  if (!create) return;
  const state = await legacyEditState(edits);
  if (!state) throw new Error("Cannot verify artifact edit directory identity.");
  if (state === "absent") await mkdir(edits, { mode: 0o700 });
  return edits;
}

async function atomic(
  file: string,
  contents: string,
  createOnly = false,
  assertCurrent?: () => void,
) {
  const scratch = file + "." + randomUUID();
  try {
    await writeFile(scratch, contents, { flag: "wx", mode: 0o600 });
    assertCurrent?.();
    if (createOnly) {
      await link(scratch, file).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          throw new Error("An artifact already exists at that path. Choose a different path.");
        throw error;
      });
    } else {
      await rename(scratch, file);
    }
  } finally {
    await rm(scratch, { force: true });
  }
}

export async function serialize<Result>(
  pending: Map<string, Promise<unknown>>,
  key: string,
  action: () => Promise<Result>,
) {
  const previous = pending.get(key);
  const next = (previous?.catch(() => undefined) ?? Promise.resolve()).then(action);
  pending.set(key, next);
  try {
    return await next;
  } finally {
    if (pending.get(key) === next) pending.delete(key);
  }
}

async function readOwner(file: string) {
  return readFile(file, "utf8").catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
}

export class WorkflowStore {
  private static readonly writerChanges = new Map<string, Promise<unknown>>();
  private readonly writes = new Map<string, Promise<unknown>>();
  private readonly failedPublications = new Map<string, PublicationFailure>();

  constructor(private readonly root: string) {}

  private directory(runId: string) {
    return path.join(this.root, "runs", uuid.parse(runId));
  }

  private sharedDirectory(runId: string) {
    return path.join(this.directory(runId), "shared");
  }

  private async sharedLocation(runId: string) {
    const data = await realpath(this.root);
    const runs = path.join(data, "runs");
    const run = path.join(runs, uuid.parse(runId));
    await directoryInfo(runs);
    await directoryInfo(run);
    return {
      shared: path.join(run, "shared"),
      edits: path.join(run, "artifact-edits"),
      identities: path.join(run, "shared-identities.json"),
      journal: path.join(run, "shared-cleanup.json"),
      staging: path.join(data, "shared-removals"),
    };
  }

  private async stagedRemovals(staging: string, runId: string) {
    if (!(await directoryInfo(staging))) return [];
    const prefix = uuid.parse(runId) + ".";
    return (await readdir(staging)).filter(
      (name) => name.startsWith(prefix) && /^\d+\.\d+$/.test(name.slice(prefix.length)),
    );
  }

  private async removal(runId: string) {
    const locations = await this.sharedLocation(runId);
    const text = await readOwner(locations.journal);
    if (text === undefined) return;
    const saved = removalRecord.parse(JSON.parse(text));
    if (saved.runId !== runId)
      throw new Error("Shared directory cleanup identity does not match this run.");
    return saved;
  }

  private async identities(runId: string) {
    const data = await readOwner((await this.sharedLocation(runId)).identities);
    if (data === undefined) return;
    const bound = directoryRecord.parse(JSON.parse(data));
    if (bound.runId !== runId) throw new Error("Invalid workflow directory identity.");
    return bound;
  }

  // Old records have no creation identity. Only the owner can explicitly confirm
  // the exact live directory and inventory displayed by the deletion dialog.
  private async legacyTarget(runId: string, owner: string) {
    const { shared, edits, staging } = await this.sharedLocation(runId);
    const saved = await this.load(runId);
    if (
      !saved ||
      saved.owner !== owner ||
      saved.run.mode !== "workflow" ||
      saved.run.status !== "done" ||
      saved.run.sharedDirectory !== shared ||
      cleanupNode(saved.run) ||
      saved.cleanupRequested ||
      (await this.stagedRemovals(staging, runId)).length
    )
      return;
    const root = await directoryInfo(shared);
    if (!root || (await realpath(shared)) !== shared) return;
    const identity = directoryIdentity(root);
    const sibling = await legacyEditState(edits);
    if (!sibling) return;
    const hash = createHash("sha256").update(
      JSON.stringify([owner, runId, shared, identity, sibling]),
    );
    const files: string[] = [];
    const entries = await readdir(shared, { recursive: true, withFileTypes: true });
    const names = entries
      .map((entry) =>
        path.relative(shared, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
      )
      .sort();
    for (const name of names) {
      if (!artifactPath.safeParse(name).success) return;
      const stat = await lstat(path.join(shared, name), { bigint: true });
      if (!stat.isFile() && !stat.isDirectory()) return;
      if (stat.isFile()) files.push(name);
      hash.update(
        JSON.stringify([
          name,
          directoryIdentity(stat),
          String(stat.ctimeNs),
          String(stat.mtimeNs),
          String(stat.size),
        ]),
      );
    }
    const current = await directoryInfo(shared);
    if (!current || directoryIdentity(current) !== identity || current.ctimeNs !== root.ctimeNs)
      return;
    return { identity, files, confirmation: hash.digest("hex") };
  }

  private async verifyStagedRemovals(
    runId: string,
    staging: string,
    saved?: z.infer<typeof removalRecord>,
  ) {
    const staged = await this.stagedRemovals(staging, runId);
    // Staging names omit birth time. Validate the entire batch before removing any target.
    for (const name of staged) {
      const target = saved?.targets.find(
        (t) => t.phase !== "removed" && name === stagedName(runId, t.identity),
      );
      if (!target) throw new Error("Unrecognized staged directory. Files were preserved.");
      await checkedRemovalDirectory(path.join(staging, name), target.identity);
    }
  }

  // Created objects and permission to remove them are independent. In particular, a
  // running end checkpoint must never adopt a replacement found on recovery.
  private async prepareRemoval(runId: string, mode: RemovalMode) {
    const locations = await this.sharedLocation(runId);
    const saved = await this.removal(runId);
    await this.verifyStagedRemovals(runId, locations.staging, saved);
    if (saved) {
      if (typeof mode === "object")
        throw new Error("Cleanup changed. Reopen the directory to confirm.");
      if (!saved.targets.some((t) => t.key === "shared"))
        throw new Error("Cannot verify the original directory identity. Files were preserved.");
      publishRegisteredEdits(locations.edits, pendingEditIdentity(saved));
      return saved;
    }
    if (mode === "resume" && !(await this.load(runId))?.cleanupRequested)
      throw new Error("Cannot verify the original directory identity. Files were preserved.");
    let bound = await this.identities(runId);
    if (typeof mode === "object") {
      const preview = !bound && (await this.legacyTarget(runId, mode.owner));
      if (!preview || preview.confirmation !== mode.confirmation)
        throw new Error("The reviewed directory changed. Reopen it to confirm deletion.");
      bound = { runId, shared: preview.identity };
    }
    if (!bound)
      throw new Error("Cannot verify the original directory identity. Files were preserved.");
    publishRegisteredEdits(locations.edits, bound.edits);
    const targets: z.infer<typeof removalRecord>["targets"] = [];
    const keys = typeof mode === "object" ? (["shared"] as const) : (["edits", "shared"] as const);
    for (const key of keys) {
      const stat = await directoryInfo(locations[key]);
      const expected = bound[key];
      if (!stat && !expected) continue;
      if (!stat || !expected || directoryIdentity(stat) !== expected)
        throw new Error("The workflow directory identity changed. Files were preserved.");
      targets.push({ key, identity: expected, phase: "pending" });
    }
    const record = { runId, targets };
    await atomic(locations.journal, JSON.stringify(record), true);
    return record;
  }

  async hasRemovalProgress(runId: string) {
    const saved = await this.removal(runId);
    if (!saved?.targets.length) return false;
    if (
      saved.targets.every((t) => t.phase === "removed") ||
      saved.targets.some((t) => t.phase !== "pending")
    )
      return true;
    const { staging } = await this.sharedLocation(runId);
    const names = await this.stagedRemovals(staging, runId);
    return saved.targets.some((t) => names.includes(stagedName(runId, t.identity)));
  }

  publicationFailure(runId: string) {
    return this.failedPublications.get(runId);
  }

  assertPublicationResolved(runId: string) {
    const failure = this.publicationFailure(runId);
    if (failure) throw failure;
  }

  // Only startup inspects staging directories. A missing result with a remaining
  // snapshot puts the interruption between the two renames or in rollback.
  async restorePublication(run: Run, owner: string) {
    const runId = run.id;
    const directory = this.directory(runId);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        !entry.name.startsWith("input-") ||
        !uuid.safeParse(entry.name.slice(6)).success
      )
        continue;
      const scratch = path.join(directory, entry.name);
      let key = "";
      let output = entry.name;
      try {
        if (
          !(await statIfPresent(path.join(scratch, "run.json"))) ||
          (await statIfPresent(path.join(scratch, "result")))
        )
          continue;
        const metadata = await readOwner(path.join(scratch, "publication.json"));
        const intent = metadata === undefined ? undefined : publication.parse(JSON.parse(metadata));
        if (intent) {
          if (intent.runId !== runId) throw new Error("Publication belongs to a different run.");
          key = intent.key;
          output = intent.output;
        }
        // Either the diagnostic or the terminal checkpoint may be the only
        // surviving copy. Match the specific transaction, not just its path.
        const failure =
          run.status === "failed" && run.error?.includes(entry.name)
            ? run.error
            : await readOwner(path.join(scratch, "failure.txt"));
        if (failure) throw new PublicationFailure(key, failure);
        if (!intent) {
          if (!(await hasSavedDecisions(scratch, owner, run)))
            throw new Error("Missing publication record.");
        } else await this.verifyRollback(run, intent, scratch, owner);
        // A crash may have happened after rollback but before retirement.
        // Do not let a later, legitimate write invalidate this observation.
        retirePublication(scratch);
      } catch (error) {
        if (!(error instanceof PublicationFailure))
          throw new Error(`Check ${output} in ${entry.name} before resuming. ${String(error)}`, {
            cause: error,
          });
        this.failedPublications.set(runId, error);
        return error;
      }
    }
  }

  private async verifyRollback(
    run: Run,
    intent: z.infer<typeof publication>,
    scratch: string,
    owner: string,
  ) {
    const { runId, key, output } = intent;
    const current = await this.file(runId, output)
      .then(statIfPresent)
      .catch((error: unknown) => {
        if (!missing(error)) throw error;
      });
    const identity = current ? directoryIdentity(current) : null;
    const step = run.execution?.find((item) => item.key === key);
    const superseded =
      step?.extraOutputs?.includes(output) ||
      (step?.status === "done" && step.answer !== undefined);
    if (identity !== intent.result) {
      if (identity === intent.previous || superseded) return;
      if (run.status === "done") {
        // A completed run may have been edited or removed before the first upgrade.
        // An unexplained replacement alone cannot invalidate its saved outcome.
        if (
          await this.completedAfterRollback(run, intent, scratch, owner, current?.isFile() ?? false)
        )
          return;
        throw new Error("File identity changed. Verify the later edit or cleanup.");
      }
    }
    const reason =
      identity === intent.result ? "Snapshot not committed." : "File identity changed.";
    throw new PublicationFailure(
      key,
      `Unresolved publication of ${output}. Review ${path.basename(scratch)} manually. ${reason}`,
    );
  }

  private async completedAfterRollback(
    run: Run,
    intent: z.infer<typeof publication>,
    scratch: string,
    owner: string,
    hasFile: boolean,
  ) {
    const bound = await this.identities(run.id);
    if (!bound) return false;
    const { shared, edits, staging } = await this.sharedLocation(run.id);
    const removal = await this.removal(run.id);
    const directory = await directoryInfo(shared);
    if (removal) {
      const targets = removal.targets;
      return (
        !directory &&
        !(await directoryInfo(edits)) &&
        !(await this.stagedRemovals(staging, run.id)).length &&
        targets.filter((t) => t.key === "shared").length === 1 &&
        targets.every((t) => t.phase === "removed" && t.identity === bound[t.key]) &&
        targets.length === (bound.edits ? 2 : 1)
      );
    }
    // In the old format restoring the backup consumed "previous". Require a
    // later completion of the same turn and the run's registered edit area.
    if (
      !hasFile ||
      !directory ||
      directoryIdentity(directory) !== bound.shared ||
      (await statIfPresent(path.join(scratch, "previous")))
    )
      return false;
    if (intent.previous) {
      if (!bound.edits) return false;
      const editDirectory = await directoryInfo(edits);
      if (!editDirectory || directoryIdentity(editDirectory) !== bound.edits) return false;
    }
    return completedStagedTurn(run, intent, scratch, owner);
  }

  async save(owner: string, run: Run, assertCurrent?: () => void) {
    const directory = this.directory(run.id);
    await serialize(this.writes, directory, async () => {
      if (run.status !== "failed") this.assertPublicationResolved(run.id);
      // Persist the business success before attempting even the first journal write.
      // A legacy record without an authorization or journal cannot start a removal.
      const step = run.status === "done" ? sharedCleanupStep(run) : undefined;
      const requested =
        step?.status === "running" ||
        (step?.status === "failed" && (await this.load(run.id))?.cleanupRequested);
      const contents = serializeRecord(owner, run, requested ? true : undefined);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await directoryInfo(path.dirname(directory));
      await directoryInfo(directory);
      return atomic(path.join(directory, "run.json"), contents, false, assertCurrent);
    });
  }

  async load(runId: string) {
    try {
      const saved = workflowRecord.parse(
        JSON.parse(await readFile(path.join(this.directory(runId), "run.json"), "utf8")),
      );
      if (saved.run.id !== runId) throw new Error("Workflow record does not match its directory.");
      return saved;
    } catch (error) {
      if (!missing(error)) throw error;
      return undefined;
    }
  }

  async records() {
    const root = path.join(this.root, "runs");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const ids = (await readdir(root, { withFileTypes: true })).filter(
      (entry) => entry.isDirectory() && uuid.safeParse(entry.name).success,
    );
    const records = await Promise.all(
      ids.map(async ({ name }) => {
        try {
          return await this.load(name);
        } catch (error) {
          if (!missing(error)) console.error("Could not read workflow record", name, error);
        }
      }),
    );
    return records
      .filter((item) => item !== undefined)
      .sort((a, b) => (a.run.startedAt ?? 0) - (b.run.startedAt ?? 0));
  }

  private managementFile() {
    return path.join(this.root, "management.json");
  }

  private async readManagementFile(): Promise<{
    format: 1;
    workspaces: Record<
      string,
      {
        revision: number;
        favorites: WorkflowFavorite[];
        owners: Record<
          string,
          {
            openOrder: string[];
            selectedDocumentId?: string;
            documents: WorkflowDocumentState[];
            recent?: string[];
          }
        >;
      }
    >;
  }> {
    const text = await readOwner(this.managementFile());
    if (text === undefined) return { format: 1, workspaces: {} };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(
        "Workflow management state is unreadable. The original file was preserved for repair.",
        { cause: error },
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("Workflow management state is invalid. The original file was preserved.");
    const raw = parsed as { format?: unknown; workspaces?: unknown };
    if (raw.format !== undefined && raw.format !== 1)
      throw new Error(
        "Workflow management state uses an unknown format. The original file was preserved.",
      );
    if (
      raw.workspaces !== undefined &&
      (typeof raw.workspaces !== "object" ||
        raw.workspaces === null ||
        Array.isArray(raw.workspaces))
    )
      throw new Error("Workflow management state is invalid. The original file was preserved.");
    const workspaces: Awaited<ReturnType<WorkflowStore["readManagementFile"]>>["workspaces"] = {};
    for (const [workspaceId, value] of Object.entries(
      (raw.workspaces ?? {}) as Record<string, unknown>,
    )) {
      const entry =
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : {};
      const revision =
        typeof entry.revision === "number" &&
        Number.isInteger(entry.revision) &&
        entry.revision >= 0
          ? entry.revision
          : 0;
      const favorites = Array.isArray(entry.favorites)
        ? entry.favorites.flatMap((item) => {
            if (!item || typeof item !== "object") return [];
            const f = item as Record<string, unknown>;
            if (typeof f.templateKey !== "string" || typeof f.path !== "string") return [];
            return [
              {
                templateKey: f.templateKey,
                path: f.path,
                ...(typeof f.name === "string" ? { name: f.name } : {}),
                ...(typeof f.sourceDirectory === "string"
                  ? { sourceDirectory: f.sourceDirectory }
                  : {}),
                ...(typeof f.updatedAt === "number" ? { updatedAt: f.updatedAt } : {}),
              },
            ];
          })
        : [];
      const owners: (typeof workspaces)[string]["owners"] = {};
      if (entry.owners && typeof entry.owners === "object" && !Array.isArray(entry.owners)) {
        for (const [owner, ownerValue] of Object.entries(entry.owners as Record<string, unknown>)) {
          const rawOwner =
            ownerValue && typeof ownerValue === "object" && !Array.isArray(ownerValue)
              ? (ownerValue as Record<string, unknown>)
              : {};
          const documents: WorkflowDocumentState[] = Array.isArray(rawOwner.documents)
            ? (rawOwner.documents.flatMap((item) => {
                if (!item || typeof item !== "object") return [];
                const doc = item as Record<string, unknown>;
                if (
                  typeof doc.documentId !== "string" ||
                  typeof doc.templateKey !== "string" ||
                  typeof doc.path !== "string"
                )
                  return [];
                return [
                  {
                    documentId: doc.documentId,
                    templateKey: doc.templateKey,
                    owner,
                    path: doc.path,
                    ...(typeof doc.name === "string" ? { name: doc.name } : {}),
                    ...(typeof doc.sourceDirectory === "string"
                      ? { sourceDirectory: doc.sourceDirectory }
                      : {}),
                    ...(typeof doc.resolvedPath === "string"
                      ? { resolvedPath: doc.resolvedPath }
                      : {}),
                    ...(typeof doc.versionDigest === "string"
                      ? { versionDigest: doc.versionDigest }
                      : {}),
                    ...(doc.origin === "template" ||
                    doc.origin === "history-draft" ||
                    doc.origin === "current" ||
                    doc.origin === "history-view"
                      ? { origin: doc.origin }
                      : {}),
                    ...(typeof doc.runId === "string" ? { runId: doc.runId } : {}),
                    ...(typeof doc.source === "string" ? { source: doc.source } : {}),
                    ...(typeof doc.digest === "string" ? { digest: doc.digest } : {}),
                    ...(typeof doc.baseline === "string" ? { baseline: doc.baseline } : {}),
                    dirty: doc.dirty === true,
                    ...(doc.viewport &&
                    typeof doc.viewport === "object" &&
                    !Array.isArray(doc.viewport)
                      ? { viewport: doc.viewport as WorkflowDocumentState["viewport"] }
                      : {}),
                    ...(typeof doc.selection === "string" ? { selection: doc.selection } : {}),
                    ...(Array.isArray(doc.expanded)
                      ? { expanded: doc.expanded.filter((v): v is string => typeof v === "string") }
                      : {}),
                    ...(typeof doc.updatedAt === "number" ? { updatedAt: doc.updatedAt } : {}),
                  },
                ];
              }) as WorkflowDocumentState[])
            : [];
          owners[owner] = {
            openOrder: Array.isArray(rawOwner.openOrder)
              ? rawOwner.openOrder.filter((v): v is string => typeof v === "string")
              : [],
            ...(typeof rawOwner.selectedDocumentId === "string"
              ? { selectedDocumentId: rawOwner.selectedDocumentId }
              : {}),
            documents,
            ...(Array.isArray(rawOwner.recent)
              ? { recent: rawOwner.recent.filter((v): v is string => typeof v === "string") }
              : {}),
          };
        }
      }
      workspaces[workspaceId] = { revision, favorites, owners };
    }
    return { format: 1, workspaces };
  }

  private managementSnapshot(
    data: Awaited<ReturnType<WorkflowStore["readManagementFile"]>>,
    workspaceId: string,
    owner: string,
  ): WorkflowManagementState {
    const workspace = data.workspaces[workspaceId] ?? { revision: 0, favorites: [], owners: {} };
    const ownerState = workspace.owners[owner] ?? { openOrder: [], documents: [] };
    const documents = ownerState.documents.map((doc) => ({ ...doc, owner }));
    const openOrder = ownerState.openOrder.filter((id) =>
      documents.some((doc) => doc.documentId === id),
    );
    return {
      revision: workspace.revision,
      workspaceId,
      favorites: workspace.favorites,
      documents,
      openOrder,
      ...(ownerState.selectedDocumentId &&
      documents.some((doc) => doc.documentId === ownerState.selectedDocumentId)
        ? { selectedDocumentId: ownerState.selectedDocumentId }
        : {}),
      ...(ownerState.recent ? { recent: ownerState.recent } : {}),
    };
  }

  async readManagement(workspaceId: string, owner: string) {
    return this.managementSnapshot(await this.readManagementFile(), workspaceId, owner);
  }

  async readManagementWorkspace(workspaceId: string) {
    const data = await this.readManagementFile();
    const workspace = data.workspaces[workspaceId] ?? { revision: 0, favorites: [], owners: {} };
    return { revision: workspace.revision, favorites: workspace.favorites };
  }

  async updateManagementState(
    workspaceId: string,
    owner: string,
    input: {
      expectedRevision: number;
      openOrder?: string[];
      selectedDocumentId?: string | null;
      documents?: WorkflowDocumentState[];
      removeDocuments?: string[];
      recent?: string[];
    },
  ) {
    const file = this.managementFile();
    return serialize(this.writes, file, async () => {
      const data = await this.readManagementFile();
      const workspace = (data.workspaces[workspaceId] ??= {
        revision: 0,
        favorites: [],
        owners: {},
      });
      if (workspace.revision !== input.expectedRevision)
        throw new Error("Workflow management state changed. Reload it before saving.");
      const ownerState = (workspace.owners[owner] ??= { openOrder: [], documents: [] });
      const removed = new Set(input.removeDocuments ?? []);
      const documents = ownerState.documents.filter((doc) => !removed.has(doc.documentId));
      for (const incoming of input.documents ?? []) {
        if (incoming.owner !== owner)
          throw new Error("A document belongs to another conversation.");
        if (removed.has(incoming.documentId)) continue;
        const index = documents.findIndex((doc) => doc.documentId === incoming.documentId);
        const next = { ...incoming, owner };
        if (index === -1) documents.push(next);
        else documents[index] = next;
      }
      if (documents.length > 200) documents.splice(0, documents.length - 200);
      const ids = new Set(documents.map((doc) => doc.documentId));
      const openOrder = (input.openOrder ?? ownerState.openOrder).filter((id) => ids.has(id));
      let selectedDocumentId =
        input.selectedDocumentId === null
          ? undefined
          : (input.selectedDocumentId ?? ownerState.selectedDocumentId);
      if (selectedDocumentId && !ids.has(selectedDocumentId)) selectedDocumentId = undefined;
      const nextOwner = {
        ...ownerState,
        openOrder,
        selectedDocumentId,
        documents,
        ...(input.recent ? { recent: input.recent.slice(-50) } : {}),
      };
      workspace.owners[owner] = nextOwner;
      workspace.revision += 1;
      await atomic(file, JSON.stringify(data), false);
      return this.managementSnapshot(data, workspaceId, owner);
    });
  }

  async setManagementFavorite(
    workspaceId: string,
    owner: string,
    input: {
      expectedRevision?: number;
      templateKey: string;
      favorite: boolean;
      path?: string;
      sourceDirectory?: string;
      name?: string;
    },
  ) {
    const file = this.managementFile();
    return serialize(this.writes, file, async () => {
      const data = await this.readManagementFile();
      const workspace = (data.workspaces[workspaceId] ??= {
        revision: 0,
        favorites: [],
        owners: {},
      });
      if (input.expectedRevision !== undefined && workspace.revision !== input.expectedRevision)
        throw new Error("Workflow management state changed. Reload it before saving.");
      const present = workspace.favorites.some((item) => item.templateKey === input.templateKey);
      if (input.favorite && !present) {
        workspace.favorites.push({
          templateKey: input.templateKey,
          path: input.path ?? input.templateKey,
          ...(input.name ? { name: input.name } : {}),
          ...(input.sourceDirectory ? { sourceDirectory: input.sourceDirectory } : {}),
          updatedAt: Date.now(),
        });
      } else if (!input.favorite && present) {
        workspace.favorites = workspace.favorites.filter(
          (item) => item.templateKey !== input.templateKey,
        );
      }
      workspace.revision += 1;
      await atomic(file, JSON.stringify(data), false);
      return this.managementSnapshot(data, workspaceId, owner);
    });
  }

  async renameManagementPaths(
    workspaceId: string,
    owner: string,
    previousPath: string,
    nextPath: string,
  ) {
    const file = this.managementFile();
    const previous = previousPath.split(path.sep).join("/");
    const next = nextPath.split(path.sep).join("/");
    const key = (value: string, sourceDirectory?: string) =>
      JSON.stringify([workspaceId, sourceDirectory ?? "", value]);
    const name = path.basename(next).replace(/\.py$/, "");
    return serialize(this.writes, file, async () => {
      const data = await this.readManagementFile();
      const workspace = data.workspaces[workspaceId];
      if (!workspace) return;
      let changed = false;
      const favorites: WorkflowFavorite[] = [];
      for (const favorite of workspace.favorites) {
        let updated = favorite;
        if (favorite.path === previous) {
          updated = {
            ...favorite,
            path: next,
            templateKey: key(next, favorite.sourceDirectory),
            name,
          };
          changed = true;
        }
        const existing = favorites.findIndex((item) => item.templateKey === updated.templateKey);
        if (existing === -1) favorites.push(updated);
        else favorites[existing] = updated;
      }
      workspace.favorites = favorites;
      const ownerState = workspace.owners[owner];
      if (ownerState) {
        const keyChanges = new Map<string, string>();
        for (const doc of ownerState.documents) {
          if (doc.path !== previous && doc.resolvedPath !== previous) continue;
          const oldKey = doc.templateKey || key(previous, doc.sourceDirectory);
          const nextKey = key(next, doc.sourceDirectory);
          keyChanges.set(oldKey, nextKey);
          doc.path = next;
          doc.name = name;
          doc.templateKey = nextKey;
          if (doc.resolvedPath === undefined || doc.resolvedPath === previous)
            doc.resolvedPath = next;
          changed = true;
        }
        if (ownerState.recent?.length) {
          const plainOld = key(previous);
          const plainNew = key(next);
          const recent: string[] = [];
          for (const item of ownerState.recent) {
            const mapped = keyChanges.get(item) ?? (item === plainOld ? plainNew : item);
            if (mapped !== item) changed = true;
            if (!recent.includes(mapped)) recent.push(mapped);
          }
          ownerState.recent = recent;
        }
      }
      if (!changed) return;
      workspace.revision += 1;
      await atomic(file, JSON.stringify(data), false);
    });
  }

  async removeManagementFavoritePath(workspaceId: string, relativePath: string) {
    const file = this.managementFile();
    return serialize(this.writes, file, async () => {
      const data = await this.readManagementFile();
      const workspace = data.workspaces[workspaceId];
      if (!workspace) return;
      const next = workspace.favorites.filter((favorite) => favorite.path !== relativePath);
      if (next.length === workspace.favorites.length) return;
      workspace.favorites = next;
      workspace.revision += 1;
      await atomic(file, JSON.stringify(data), false);
    });
  }

  async createSharedDirectory(runId: string) {
    return serialize(this.writes, this.sharedDirectory(runId), async () => {
      const directory = this.directory(runId);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const locations = await this.sharedLocation(runId);
      const bound = await this.identities(runId);
      if (bound) {
        const current = await directoryInfo(locations.shared);
        if (!current || directoryIdentity(current) !== bound.shared)
          throw new Error("The workflow directory identity changed.");
        return locations.shared;
      }
      await mkdir(locations.shared, { mode: 0o700 });
      const shared = await directoryInfo(locations.shared);
      if (!shared) throw new Error("Invalid workflow shared directory.");
      await atomic(
        locations.identities,
        JSON.stringify({ runId, shared: directoryIdentity(shared) }),
        true,
      );
      return locations.shared;
    });
  }

  async list(runId: string): Promise<string[] | undefined> {
    return (await this.describeDirectory(runId))?.files;
  }

  async describeDirectory(
    runId: string,
    owner?: string,
    expectedShared?: string,
  ): Promise<ArtifactDirectory | undefined> {
    return serialize(this.writes, this.sharedDirectory(runId), async () => {
      const { shared: root } = await this.sharedLocation(runId);
      const current = await directoryInfo(root);
      if (!current) return undefined;
      if (expectedShared !== undefined) {
        const bound = await this.identities(runId);
        if (root !== expectedShared || (bound && directoryIdentity(current) !== bound.shared))
          throw new Error("The original shared materials directory has changed.");
      }
      const saved = await this.removal(runId);
      if (saved && (!saved.targets.length || saved.targets.every((t) => t.phase === "removed")))
        return undefined;
      const legacy = owner && !saved && !(await this.identities(runId));
      if (legacy) {
        const preview = await this.legacyTarget(runId, owner);
        if (preview)
          return {
            files: preview.files,
            legacyRemoval: { path: root, confirmation: preview.confirmation },
          };
      } else if (!this.failedPublications.has(runId)) await this.recoverArtifactEdits(runId);
      const paths = await readdir(root, { recursive: true, withFileTypes: true });
      const files = paths
        .filter((entry) => entry.isFile())
        .map((entry) =>
          path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
        )
        .filter((name) => artifactPath.safeParse(name).success)
        .sort();
      if (legacy) return { files, removalBlocked: true };
      if (saved && (await this.hasRemovalProgress(runId)))
        return { files, directoryDeletionPending: true };
      return { files };
    });
  }

  async sharedDirectoryStatus(runId: string) {
    return serialize(this.writes, this.sharedDirectory(runId), async () => {
      const { shared, edits, staging } = await this.sharedLocation(runId);
      const saved = await this.removal(runId);
      if ((await this.stagedRemovals(staging, runId)).length || saved?.targets.length === 0)
        return "deleting";
      if (saved?.targets.length && saved.targets.every((t) => t.phase === "removed"))
        return "missing";
      if (await directoryInfo(shared)) return "available";
      if (await directoryInfo(edits)) return "deleting";
      return "missing";
    });
  }

  async deleteSharedDirectory(runId: string, mode: RemovalMode = "manual") {
    await serialize(this.writes, this.sharedDirectory(runId), async () => {
      const locations = await this.sharedLocation(runId);
      this.assertPublicationResolved(runId);
      const { staging, journal } = locations;
      const record = await this.prepareRemoval(runId, mode);
      for (const target of record.targets) {
        if (target.phase === "removed") continue;
        const source = locations[target.key];
        const destination = path.join(staging, stagedName(runId, target.identity));
        const check = (file: string) => checkedRemovalDirectory(file, target.identity);
        if (target.phase === "pending") {
          // rename can have committed even when its journal update did not.
          if (!(await check(destination))) {
            if (!(await check(source)) || path.relative(source, await realpath(source)))
              throw new Error("Invalid workflow shared directory.");
            await mkdir(staging, { recursive: true, mode: 0o700 });
            await directoryInfo(staging);
            await rename(source, destination);
            if (!(await check(destination))) throw new Error("Missing staged shared directory.");
          }
          target.phase = "staged";
          await atomic(journal, JSON.stringify(record));
        }
        if (await check(destination)) await rm(destination, { recursive: true, force: true });
        target.phase = "removed";
        await atomic(journal, JSON.stringify(record));
      }
    });
  }

  private async publish<Result>(
    runId: string,
    write: (parents: ArtifactParent[]) => Promise<Result>,
  ) {
    return serialize(this.writes, this.sharedDirectory(runId), async () => {
      this.assertPublicationResolved(runId);
      await this.assertWritable(runId);
      await this.recoverArtifactEdits(runId);
      const parents: ArtifactParent[] = [];
      try {
        return await write(parents);
      } catch (error) {
        rollbackParents(parents);
        throw error;
      }
    });
  }

  private async file(runId: string, name: string, parents?: ArtifactParent[]) {
    const parts = artifactPath.parse(name).split("/");
    const basename = parts.pop()!;
    let { shared: directory } = await this.sharedLocation(runId);
    const shared = await lstat(directory, { bigint: true });
    if (!shared.isDirectory()) throw new Error("Invalid workflow shared directory.");
    parents?.push({ directory, identity: directoryIdentity(shared), created: false });
    for (const part of parts) {
      directory = path.join(directory, part);
      let created = false;
      if (parents) {
        try {
          mkdirSync(directory, { mode: 0o700 });
          created = true;
        } catch (error) {
          if (!exists(error)) throw error;
        }
      }
      // Record ownership in the same turn as the exclusive mkdir.
      const info = created
        ? lstatSync(directory, { bigint: true })
        : await lstat(directory, { bigint: true });
      if (!info.isDirectory())
        throw new ArtifactParentUnavailable("Artifact paths must use regular directories.");
      parents?.push({ directory, identity: directoryIdentity(info), created });
    }
    return path.join(directory, basename);
  }

  private async readBytes(file: string) {
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > artifactLimit)
        throw new Error("Choose a regular artifact under 1 MB.");
      const buffer = Buffer.alloc(artifactLimit + 1);
      let length = 0;
      while (length < buffer.byteLength) {
        const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length, length);
        if (!bytesRead) return buffer.subarray(0, length);
        length += bytesRead;
      }
      throw new Error("Choose a regular artifact under 1 MB.");
    } finally {
      await handle.close();
    }
  }

  async read(runId: string, name: string) {
    return serialize(this.writes, this.sharedDirectory(runId), async () => {
      this.assertPublicationResolved(runId);
      await this.recoverArtifactEdits(runId);
      return (await this.readBytes(await this.file(runId, name))).toString("utf8");
    });
  }

  // An atomic publication can replace a previous iteration's file with identical bytes.
  async outputVersion(runId: string, name: string) {
    return serialize(this.writes, this.sharedDirectory(runId), async () => {
      this.assertPublicationResolved(runId);
      await this.recoverArtifactEdits(runId);
      try {
        const file = await this.file(runId, name);
        const handle = await open(
          file,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const before = await handle.stat({ bigint: true });
          if (!before.isFile()) throw new Error("Choose a regular artifact.");
          const identity = (stat: typeof before) =>
            [directoryIdentity(stat), stat.mtimeNs, stat.ctimeNs].join(":");
          const version = identity(before);
          const hash = createHash("sha256");
          const buffer = Buffer.alloc(64 * 1024);
          let remaining = before.size;
          while (remaining > 0n) {
            const length = Number(
              remaining < BigInt(buffer.length) ? remaining : BigInt(buffer.length),
            );
            const { bytesRead } = await handle.read(buffer, 0, length, null);
            if (!bytesRead) throw new Error("The artifact changed while reading it.");
            hash.update(buffer.subarray(0, bytesRead));
            remaining -= BigInt(bytesRead);
          }
          const current = await lstat(await this.file(runId, name), { bigint: true });
          if (
            version !== identity(await handle.stat({ bigint: true })) ||
            version !== identity(current)
          )
            throw new Error("The artifact changed while reading it.");
          return version + ":" + hash.digest("hex");
        } finally {
          await handle.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    });
  }

  async hasNewOutput(runId: string, name: string, baseline?: string) {
    const version = await this.outputVersion(runId, name);
    if (!version) return false;
    if (typeof baseline !== "string") return true;
    return outputIdentity(version) !== outputIdentity(baseline);
  }

  async readVersioned(runId: string, name: string) {
    return serialize(this.writes, this.sharedDirectory(runId), async () => {
      this.assertPublicationResolved(runId);
      await this.recoverArtifactEdits(runId);
      const bytes = await this.readBytes(await this.file(runId, name));
      return { contents: artifactText(bytes), revision: artifactRevision(bytes) };
    });
  }

  // A decision is visible to other plugin operations only after both the output
  // and the completed step have been published. Never replay a staged answer.
  async commitInput(
    input: ArtifactCommit & {
      answer: string;
      files: string[];
      revisions?: Record<string, string>;
    },
  ) {
    await this.commitArtifact(input, input.answer, input.files, input.revisions);
  }

  async commitArtifact(
    input: ArtifactCommit,
    contents: string,
    files: string[] = [],
    revisions?: Record<string, string>,
  ) {
    if (Buffer.byteLength(contents) > artifactLimit)
      throw new Error("Choose an artifact under 1 MB.");
    const { owner, run, output, assertCurrent } = input;
    const directory = this.directory(run.id);
    return this.publish(run.id, async (parents) => {
      assertCurrent();
      const target = await this.file(run.id, output, parents);
      const previous = await statIfPresent(target);
      assertCurrent();
      if (previous && !previous.isFile())
        throw new Error("Choose a regular output file: " + output);
      let scratch = path.join(directory, "input-" + randomUUID());
      await mkdir(scratch, { mode: 0o700 });
      const result = path.join(scratch, "result");
      const snapshot = path.join(scratch, "run.json");
      const backup = path.join(scratch, "previous");
      let unresolved = false;
      let staged = false;
      try {
        if (previous) await link(target, backup);
        await writeFile(result, contents, { flag: "wx", mode: 0o600 });
        const intent = {
          runId: run.id,
          key: input.key,
          output,
          result: directoryIdentity(await lstat(result, { bigint: true })),
          previous: previous ? directoryIdentity(previous) : null,
        };
        await writeFile(path.join(scratch, "publication.json"), JSON.stringify(intent), {
          flag: "wx",
          mode: 0o600,
        });
        await serialize(this.writes, directory, async () => {
          staged = true;
          await writeFile(snapshot, serializeRecord(owner, run), { flag: "wx", mode: 0o600 });
          const checkFiles = await this.checkReviewFiles(run.id, files, revisions);
          const current = await statIfPresent(target);
          if (current?.ino !== previous?.ino || current?.dev !== previous?.dev)
            throw new Error("The output file changed. Try again.");
          checkFiles();
          assertCurrent();
          // Keep the two renames and any rollback in one event-loop turn.
          renameSync(result, target);
          staged = false;
          try {
            renameSync(snapshot, path.join(directory, "run.json"));
          } catch (error) {
            let operation = "Rollback";
            try {
              if (previous) renameSync(backup, target);
              else unlinkSync(target);
              operation = "Recording rollback";
              scratch = retirePublication(scratch);
            } catch (rollback) {
              unresolved = true;
              const failure = new PublicationFailure(
                input.key,
                `Unresolved publication of ${output}. Commit failed: ${String(error)}. ${operation} failed: ${String(rollback)}. Review ${path.basename(scratch)} manually.`,
              );
              // Block queued work before releasing either lock, even if the disk
              // also rejects the diagnostic. The staged intent survives that case.
              this.failedPublications.set(run.id, failure);
              await writeFile(path.join(scratch, "failure.txt"), failure.message, {
                flag: "wx",
                mode: 0o600,
              }).catch((cause: unknown) =>
                console.error("Could not record publication failure", cause),
              );
              throw failure;
            }
            throw error;
          }
          input.onCommit();
        });
        return { revision: artifactRevision(contents) };
      } finally {
        if (!unresolved) {
          try {
            // Before the first rename, keep result and run.json together even
            // when cancellation or a file revision check interrupts staging.
            if (staged) scratch = retirePublication(scratch);
            await rm(scratch, { recursive: true, force: true });
          } catch (error) {
            console.error("Could not remove workflow input staging files", error);
          }
        }
      }
    });
  }

  private async checkReviewFiles(
    runId: string,
    names: string[],
    revisions?: Record<string, string>,
  ) {
    const checks: Array<() => void> = [];
    for (const name of new Set(names)) {
      const file = await this.file(runId, name);
      const changed = () =>
        new Error(name + " changed. Refresh the review files before approving.");
      const before = await lstat(file, { bigint: true });
      if (artifactRevision(await this.readBytes(file)) !== revisions?.[name]) throw changed();
      // A local editor can write directly, outside the plugin's shared-directory queue.
      checks.push(() => {
        const now = lstatSync(file, { bigint: true });
        if (
          before.dev !== now.dev ||
          before.ino !== now.ino ||
          before.ctimeNs !== now.ctimeNs ||
          before.mtimeNs !== now.mtimeNs ||
          before.size !== now.size
        )
          throw changed();
      });
    }
    return () => {
      for (const check of checks) check();
    };
  }

  private async assertWritable(runId: string) {
    if (await this.hasRemovalProgress(runId)) {
      // Preserve ENOENT for callers writing to a fully removed directory.
      await lstat(this.sharedDirectory(runId));
      throw new Error("Shared directory cleanup is in progress.");
    }
  }

  async write(
    runId: string,
    name: string,
    contents: string,
    expectedRevision?: string | null,
    assertCurrent?: () => void,
  ) {
    if (Buffer.byteLength(contents) > artifactLimit)
      throw new Error("Choose an artifact under 1 MB.");
    return this.publish(runId, async (parents) => {
      assertCurrent?.();
      if (typeof expectedRevision === "string") {
        await this.replaceArtifact(runId, name, contents, expectedRevision);
      } else {
        const target = await this.file(runId, name, parents);
        assertCurrent?.();
        await atomic(target, contents, expectedRevision === null, assertCurrent);
      }
      return { revision: artifactRevision(contents) };
    });
  }

  // A staged edit directory may be absent while the original shared files are
  // still readable. Never recreate it underneath an interrupted removal.
  private async editDirectory(runId: string, create: boolean) {
    const { edits, shared, identities, journal } = await this.sharedLocation(runId);
    const saved = await this.removal(runId);
    const current = await directoryInfo(shared);
    if (saved) {
      if (current && !matchesPendingTarget(saved, "shared", current))
        throw new Error("Shared directory changed after cleanup was requested.");
      publishRegisteredEdits(edits, pendingEditIdentity(saved));
      const info = await directoryInfo(edits);
      if (!info && !create) return;
      // Before the first move the owner can still make a first edit. Bind the
      // new directory in the existing removal journal before publishing any edit.
      if (!info && current && !saved.targets.some((t) => t.key === "edits")) {
        return this.createEditDirectory(edits, (identity) =>
          atomic(
            journal,
            JSON.stringify({
              runId,
              targets: [{ key: "edits", identity, phase: "pending" }, ...saved.targets],
            }),
          ),
        );
      }
      if (!info || !matchesPendingTarget(saved, "edits", info))
        throw new Error("Artifact edit directory cleanup is in progress.");
      return edits;
    }
    const bound = await this.identities(runId);
    if (!bound) return legacyEditDirectory(edits, create);
    if (current && bound.shared !== directoryIdentity(current))
      throw new Error("Shared directory identity changed.");
    publishRegisteredEdits(edits, bound.edits);
    const info = await directoryInfo(edits);
    if (info) {
      if (bound.edits !== directoryIdentity(info))
        throw new Error("Artifact edit directory identity changed.");
      return edits;
    }
    if (!create) return;
    if (bound.edits) throw new Error("Artifact edit directory identity changed.");
    return this.createEditDirectory(edits, async (identity) => {
      await atomic(identities, JSON.stringify({ ...bound, edits: identity }));
    });
  }

  private async createEditDirectory(edits: string, register: (identity: string) => Promise<void>) {
    // Publish only after registration. An interrupted creation leaves the public
    // path free, and a registered pending directory can be recovered by identity.
    const scratch = edits + "." + randomUUID();
    mkdirSync(scratch, { mode: 0o700 });
    const created = lstatSync(scratch, { bigint: true });
    if (!created.isDirectory()) throw new Error("Missing artifact edit directory.");
    const identity = directoryIdentity(created);
    const pending = edits + ".pending-" + identity;
    if (lstatSync(pending, { throwIfNoEntry: false }))
      throw new Error("Pending artifact edit directory identity changed.");
    renameSync(scratch, pending);
    try {
      await register(identity);
    } catch (error) {
      // The failed operation owns only this exact empty directory.
      try {
        const current = lstatSync(pending, { bigint: true });
        if (current.isDirectory() && directoryIdentity(current) === identity) rmdirSync(pending);
      } catch (rollback) {
        if (!missing(rollback))
          console.warn("Could not roll back empty edit directory", edits, rollback);
      }
      throw error;
    }
    publishRegisteredEdits(edits, identity);
    if (directoryIdentity(lstatSync(edits, { bigint: true })) !== identity)
      throw new Error("Artifact edit directory identity changed.");
    return edits;
  }

  private async recoverArtifactEdits(runId: string) {
    const root = await this.editDirectory(runId, false);
    if (!root) return;
    for (const name of await readdir(root)) {
      if (uuid.safeParse(name).success) await this.finishArtifactEdit(runId, path.join(root, name));
      else if (name.startsWith("retired-") && uuid.safeParse(name.slice(8)).success)
        await this.reapArtifactEdit(path.join(root, name));
    }
  }

  private async reapArtifactEdit(retired: string) {
    await rm(retired, { recursive: true, force: true }).catch((error: unknown) => {
      console.error("Could not remove retired artifact edit", retired, error);
    });
  }

  private async replaceArtifact(runId: string, name: string, contents: string, revision: string) {
    const file = await this.file(runId, name).catch((error: unknown) => {
      if (!missing(error)) throw error;
      throw new Error(staleArtifact);
    });
    const current = await this.readBytes(file).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    if (!current || artifactRevision(current) !== revision) throw new Error(staleArtifact);
    artifactText(current);

    const root = await this.editDirectory(runId, true);
    if (!root) throw new Error("Missing artifact edit directory.");
    const edit = path.join(root, randomUUID());
    await mkdir(edit, { mode: 0o700 });
    const previous = path.join(edit, "previous");
    const draft = path.join(edit, "draft");
    let failure: { cause: unknown } | undefined;
    try {
      await writeFile(path.join(edit, "target.json"), JSON.stringify({ name, revision }), {
        mode: 0o600,
      });
      await writeFile(draft, contents, { mode: 0o600 });
      // Keep a link to the previous version so readers always have an artifact to open.
      await link(file, previous).catch((error: unknown) => {
        if (!missing(error)) throw error;
        throw new Error(staleArtifact);
      });
      const original = await lstat(previous, { bigint: true });
      if (artifactRevision(await this.readBytes(previous)) !== revision)
        throw new Error(staleArtifact);
      try {
        const live = lstatSync(file, { bigint: true });
        if (!live.isFile() || live.dev !== original.dev || live.ino !== original.ino)
          throw new Error(staleArtifact);
        renameSync(draft, file);
      } catch (error) {
        if (!missing(error)) throw error;
        throw new Error(staleArtifact, { cause: error });
      }
    } catch (cause) {
      failure = { cause };
    }
    const recovered = await this.finishArtifactEdit(runId, edit);
    if (recovered)
      throw new Error(`${staleArtifact} The other version was preserved as ${recovered}.`, failure);
    if (failure) throw failure.cause;
  }

  private async finishArtifactEdit(runId: string, edit: string) {
    if (!(await directoryInfo(edit))) return;
    const previous = path.join(edit, "previous");
    const original = await statIfPresent(previous);
    let recovered: string | undefined;
    if (original) {
      if (!original.isFile()) throw new Error(`The displaced entry was preserved at ${previous}.`);
      const { name, revision } = artifactEdit.parse(
        JSON.parse(await readFile(path.join(edit, "target.json"), "utf8")),
      );
      const file = await this.file(runId, name).catch((error: unknown) => {
        if (
          !missing(error) &&
          !(error instanceof ArtifactParentUnavailable) &&
          (error as NodeJS.ErrnoException)?.code !== "ENOTDIR"
        )
          throw error;
      });
      const current = file ? await statIfPresent(file) : undefined;
      const linked = current?.dev === original.dev && current.ino === original.ino;
      if (
        !file ||
        (!linked &&
          (original.size > BigInt(artifactLimit) ||
            artifactRevision(await this.readBytes(previous)) !== revision))
      ) {
        recovered = `recovered-${path.basename(edit)}.txt`;
        const target = await this.file(runId, recovered);
        await link(previous, target).catch(async (error: unknown) => {
          if (!exists(error)) throw error;
          const existing = await statIfPresent(target);
          if (existing?.dev !== original.dev || existing.ino !== original.ino) throw error;
        });
      }
    }
    const retired = path.join(path.dirname(edit), `retired-${path.basename(edit)}`);
    await rename(edit, retired);
    await this.reapArtifactEdit(retired);
    return recovered;
  }

  async agentProcessFile(agentId: string) {
    const root = path.join(this.root, "agent-processes");
    await mkdir(root, { recursive: true, mode: 0o700 });
    return path.join(root, uuid.parse(agentId) + ".pid");
  }

  async agentProcessAlive(agentId: string) {
    if (process.platform === "win32") return false;
    const file = await this.agentProcessFile(agentId);
    const saved = await readFile(file, "utf8").catch((error) => {
      if (!missing(error)) throw error;
    });
    if (!saved) return false;
    const group = Number(saved);
    if (!Number.isSafeInteger(group) || group <= 1)
      throw new Error("Invalid workflow process record.");
    try {
      process.kill(-group, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      return false;
    }
  }

  private async lockFile(workspace: string) {
    const directory = path.join(this.root, "workspace-writers");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return path.join(directory, createHash("sha256").update(workspace).digest("hex"));
  }

  async acquire(
    workspace: string,
    owner: string,
    reclaim?: (previous: string) => Promise<boolean>,
  ) {
    const file = await this.lockFile(workspace);
    return serialize(WorkflowStore.writerChanges, file, async () => {
      const previous = await readOwner(file);
      if (previous === owner) return true;
      if (previous !== undefined) {
        if (!reclaim || !(await reclaim(previous))) return false;
        await rm(file);
      }
      return this.linkWriter(file, owner);
    });
  }

  private async linkWriter(file: string, owner: string) {
    const scratch = file + "." + randomUUID();
    try {
      await writeFile(scratch, owner, { flag: "wx", mode: 0o600 });
      try {
        await link(scratch, file);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        return (await readOwner(file)) === owner;
      }
    } finally {
      await rm(scratch, { force: true });
    }
  }

  async owns(workspace: string, owner: string) {
    return (await readOwner(await this.lockFile(workspace))) === owner;
  }

  async release(workspace: string, owner: string) {
    const file = await this.lockFile(workspace);
    await serialize(WorkflowStore.writerChanges, file, async () => {
      if ((await readOwner(file)) === owner) await rm(file);
    });
  }
}
