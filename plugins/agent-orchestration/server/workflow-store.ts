import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, renameSync, unlinkSync } from "node:fs";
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
import { run as runSchema, type Run } from "../shared/contracts.js";
import { artifactPath } from "../shared/workflow-definition.js";

const uuid = z.uuid();
const record = z.object({ owner: uuid, run: runSchema });
const artifactEdit = z.object({ name: artifactPath, revision: z.string().regex(/^[\da-f]{64}$/) });
const artifactLimit = 1_000_000;
const staleArtifact =
  "This artifact changed after you opened it. Reopen it to read the latest version.";
export type WorkflowRecord = z.infer<typeof record>;

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

class ArtifactParentUnavailable extends Error {}

function artifactRevision(contents: Buffer | string) {
  return createHash("sha256").update(contents).digest("hex");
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

async function directoryInfo(file: string) {
  const stat = await statIfPresent(file);
  if (stat && !stat.isDirectory()) throw new Error("Invalid workflow shared directory.");
  return stat;
}

async function atomic(file: string, contents: string, createOnly = false) {
  const scratch = file + "." + randomUUID();
  try {
    await writeFile(scratch, contents, { flag: "wx", mode: 0o600 });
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

async function serialize<Result>(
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

  private async removeStaged(staging: string, name: string, runId: string) {
    const directory = path.join(staging, name);
    const stat = await directoryInfo(directory);
    if (!stat) return;
    if (name !== `${runId}.${stat.dev}.${stat.ino}`)
      throw new Error(
        `The shared directory changed during removal. Files are preserved at ${directory}.`,
      );
    await rm(directory, { recursive: true, force: true });
  }

  async save(owner: string, run: Run) {
    const directory = this.directory(run.id);
    const contents = JSON.stringify({ owner, run });
    await serialize(this.writes, directory, async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      return atomic(path.join(directory, "run.json"), contents);
    });
  }

  async load(runId: string) {
    try {
      return record.parse(
        JSON.parse(await readFile(path.join(this.directory(runId), "run.json"), "utf8")),
      );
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

  async createSharedDirectory(runId: string) {
    const directory = this.sharedDirectory(runId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory())
      throw new Error("Invalid workflow shared directory.");
    return realpath(directory);
  }

  async list(runId: string): Promise<string[] | undefined> {
    return serialize(this.writes, this.sharedDirectory(runId), async () => {
      const { shared: root } = await this.sharedLocation(runId);
      if (!(await directoryInfo(root))) return undefined;
      await this.recoverArtifactEdits(runId);
      const paths = await readdir(root, { recursive: true, withFileTypes: true });
      return paths
        .filter((entry) => entry.isFile())
        .map((entry) =>
          path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
        )
        .filter((name) => artifactPath.safeParse(name).success)
        .sort();
    });
  }

  async sharedDirectoryStatus(runId: string) {
    return serialize(this.writes, this.sharedDirectory(runId), async () => {
      const { shared, edits, staging } = await this.sharedLocation(runId);
      if (await directoryInfo(shared)) return "available";
      if (await directoryInfo(edits)) return "deleting";
      return (await this.stagedRemovals(staging, runId)).length ? "deleting" : "missing";
    });
  }

  async deleteSharedDirectory(runId: string) {
    await serialize(this.writes, this.sharedDirectory(runId), async () => {
      const { shared, edits, staging } = await this.sharedLocation(runId);
      for (const name of await this.stagedRemovals(staging, runId)) {
        await this.removeStaged(staging, name, runId);
      }
      for (const source of [edits, shared]) {
        const stat = await directoryInfo(source);
        if (!stat) continue;
        if (path.relative(source, await realpath(source)))
          throw new Error("Invalid workflow shared directory.");
        await mkdir(staging, { recursive: true, mode: 0o700 });
        await directoryInfo(staging);
        const name = `${runId}.${stat.dev}.${stat.ino}`;
        // Move the directory out of the run before recursively deleting its verified inode.
        await rename(source, path.join(staging, name));
        await this.removeStaged(staging, name, runId);
      }
    });
  }

  private async file(runId: string, name: string, create: boolean) {
    const parts = artifactPath.parse(name).split("/");
    const basename = parts.pop()!;
    let { shared: directory } = await this.sharedLocation(runId);
    if (!(await lstat(directory)).isDirectory())
      throw new Error("Invalid workflow shared directory.");
    for (const part of parts) {
      directory = path.join(directory, part);
      if (create)
        await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
      if (!(await lstat(directory)).isDirectory())
        throw new ArtifactParentUnavailable("Artifact paths must use regular directories.");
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
      await this.recoverArtifactEdits(runId);
      return (await this.readBytes(await this.file(runId, name, false))).toString("utf8");
    });
  }

  async readVersioned(runId: string, name: string) {
    return serialize(this.writes, this.sharedDirectory(runId), async () => {
      await this.recoverArtifactEdits(runId);
      const bytes = await this.readBytes(await this.file(runId, name, false));
      return { contents: artifactText(bytes), revision: artifactRevision(bytes) };
    });
  }

  // A decision is visible to other plugin operations only after both the output
  // and the completed step have been published. A crash before the run rename
  // leaves the step waiting for a new decision, never an answer to replay.
  async commitInput(input: {
    owner: string;
    run: Run;
    output: string;
    answer: string;
    files: string[];
    revisions?: Record<string, string>;
    assertCurrent(): void;
    onCommit(): void;
  }) {
    const { owner, run, output, answer, files, revisions, assertCurrent } = input;
    const directory = this.directory(run.id);
    return serialize(this.writes, this.sharedDirectory(run.id), async () => {
      await this.recoverArtifactEdits(run.id);
      const target = await this.file(run.id, output, true);
      const previous = await statIfPresent(target);
      if (previous && !previous.isFile())
        throw new Error("Choose a regular output file: " + output);
      const scratch = path.join(directory, "input-" + randomUUID());
      await mkdir(scratch, { mode: 0o700 });
      const result = path.join(scratch, "result");
      const snapshot = path.join(scratch, "run.json");
      const backup = path.join(scratch, "previous");
      let preserveBackup = false;
      try {
        if (previous) await link(target, backup);
        await writeFile(result, answer, { flag: "wx", mode: 0o600 });
        await serialize(this.writes, directory, async () => {
          await writeFile(snapshot, JSON.stringify({ owner, run }), { flag: "wx", mode: 0o600 });
          const checkFiles = await this.checkReviewFiles(run.id, files, revisions);
          const current = await statIfPresent(target);
          if (current?.ino !== previous?.ino || current?.dev !== previous?.dev)
            throw new Error("The output file changed. Try again.");
          checkFiles();
          assertCurrent();
          // Keep the two renames and any rollback in one event-loop turn.
          renameSync(result, target);
          try {
            renameSync(snapshot, path.join(directory, "run.json"));
          } catch (error) {
            preserveBackup = Boolean(previous);
            if (previous) renameSync(backup, target);
            else unlinkSync(target);
            preserveBackup = false;
            throw error;
          }
          input.onCommit();
        });
      } finally {
        if (!preserveBackup)
          await rm(scratch, { recursive: true, force: true }).catch((error: unknown) => {
            console.error("Could not remove workflow input staging files", error);
          });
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
      const file = await this.file(runId, name, false);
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

  async write(runId: string, name: string, contents: string, expectedRevision?: string | null) {
    if (Buffer.byteLength(contents) > artifactLimit)
      throw new Error("Choose an artifact under 1 MB.");
    return serialize(this.writes, this.sharedDirectory(runId), async () => {
      await this.recoverArtifactEdits(runId);
      if (typeof expectedRevision === "string") {
        await this.replaceArtifact(runId, name, contents, expectedRevision);
      } else {
        await atomic(await this.file(runId, name, true), contents, expectedRevision === null);
      }
      return { revision: artifactRevision(contents) };
    });
  }

  private async recoverArtifactEdits(runId: string) {
    const { edits: root } = await this.sharedLocation(runId);
    if (!(await directoryInfo(root))) return;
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
    const file = await this.file(runId, name, false).catch((error: unknown) => {
      if (!missing(error)) throw error;
      throw new Error(staleArtifact);
    });
    const current = await this.readBytes(file).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
    if (!current || artifactRevision(current) !== revision) throw new Error(staleArtifact);
    artifactText(current);

    const { edits: root } = await this.sharedLocation(runId);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await directoryInfo(root);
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
      const file = await this.file(runId, name, false).catch((error: unknown) => {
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
        const target = await this.file(runId, recovered, false);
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
