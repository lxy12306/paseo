import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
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
export type WorkflowRecord = z.infer<typeof record>;

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function atomic(file: string, contents: string) {
  const scratch = file + "." + randomUUID();
  try {
    await writeFile(scratch, contents, { flag: "wx", mode: 0o600 });
    await rename(scratch, file);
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
    const directory = path.join(this.directory(runId), "shared");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory())
      throw new Error("Invalid workflow shared directory.");
    return realpath(directory);
  }

  async list(runId: string): Promise<string[]> {
    const root = path.join(this.directory(runId), "shared");
    if (!(await lstat(root)).isDirectory()) throw new Error("Invalid workflow shared directory.");
    const paths = await readdir(root, { recursive: true, withFileTypes: true });
    return paths
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
      )
      .filter((name) => artifactPath.safeParse(name).success)
      .sort();
  }

  private async file(runId: string, name: string, create: boolean) {
    const parts = artifactPath.parse(name).split("/");
    const basename = parts.pop()!;
    let directory = path.join(this.directory(runId), "shared");
    if (!(await lstat(directory)).isDirectory())
      throw new Error("Invalid workflow shared directory.");
    for (const part of parts) {
      directory = path.join(directory, part);
      if (create)
        await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
      if (!(await lstat(directory)).isDirectory())
        throw new Error("Artifact paths must use regular directories.");
    }
    return path.join(directory, basename);
  }

  async read(runId: string, name: string) {
    const file = await this.file(runId, name, false);
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 1_000_000)
        throw new Error("Choose a regular artifact under 1 MB.");
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  }

  async write(runId: string, name: string, contents: string) {
    if (Buffer.byteLength(contents) > 1_000_000) throw new Error("Choose an artifact under 1 MB.");
    await atomic(await this.file(runId, name, true), contents);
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
