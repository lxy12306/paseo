import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  run as runSchema,
  swarmRuntimeState,
  type Run,
  type SwarmRuntimeState,
} from "../shared/contracts.js";
import { serialize } from "./workflow-store.js";

const swarmEvent = z.object({
  schemaVersion: z.number().int().positive().optional(),
  seq: z.number().int().positive(),
  ts: z.number(),
  type: z.string().min(1),
  idempotencyKey: z.string().optional(),
  payload: z.json().optional(),
  run: runSchema,
  swarm: swarmRuntimeState.optional(),
});
export type SwarmEvent = z.infer<typeof swarmEvent>;

const swarmSnapshot = z.object({
  schemaVersion: z.number().int().positive().optional(),
  runId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  updatedAt: z.number(),
  run: runSchema,
  swarm: swarmRuntimeState.optional(),
});
export type SwarmSnapshot = z.infer<typeof swarmSnapshot>;

async function atomicWrite(file: string, contents: string) {
  const scratch = file + "." + randomUUID();
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(scratch, "w", 0o600);
    await handle.writeFile(contents, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(scratch, file);
  } finally {
    await handle?.close().catch(() => undefined);
    await rm(scratch, { force: true });
  }
}

async function readText(file: string) {
  return readFile(file, "utf8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw error;
  });
}

export class SwarmStore {
  private readonly writes = new Map<string, Promise<unknown>>();
  private readonly seqs = new Map<string, number>();
  private readonly keys = new Map<string, Set<string>>();

  constructor(private readonly root: string) {}

  private directory(runId: string) {
    return path.join(this.root, "runs", runId);
  }

  private eventsFile(runId: string) {
    return path.join(this.directory(runId), "events.jsonl");
  }

  private snapshotFile(runId: string) {
    return path.join(this.directory(runId), "snapshot.json");
  }

  private previousFile(runId: string) {
    return path.join(this.directory(runId), "snapshot.prev.json");
  }

  private async readEvents(runId: string) {
    const text = await readText(this.eventsFile(runId));
    if (!text?.trim()) return [];
    const events: SwarmEvent[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        events.push(swarmEvent.parse(JSON.parse(line)));
      } catch {
        // A partially written final line is ignored; earlier events remain valid.
      }
    }
    return events.sort((a, b) => a.seq - b.seq);
  }

  private async nextSeq(runId: string) {
    let seq = this.seqs.get(runId);
    if (seq === undefined) {
      const events = await this.readEvents(runId);
      seq = events.at(-1)?.seq ?? 0;
      const snapshot = await this.readSnapshot(runId);
      seq = Math.max(seq, snapshot?.seq ?? 0);
      this.seqs.set(runId, seq);
    }
    return seq + 1;
  }

  private async seenKeys(runId: string) {
    let keys = this.keys.get(runId);
    if (!keys) {
      const events = await this.readEvents(runId);
      keys = new Set(
        events.flatMap((event) => (event.idempotencyKey ? [event.idempotencyKey] : [])),
      );
      this.keys.set(runId, keys);
    }
    return keys;
  }

  private async repairTail(runId: string) {
    const file = this.eventsFile(runId);
    const text = await readText(file);
    if (text === undefined || text === "" || text.endsWith("\n")) return;
    const lastBreak = text.lastIndexOf("\n");
    const tail = text.slice(lastBreak + 1);
    let valid = text.slice(0, lastBreak + 1);
    if (tail.trim()) {
      try {
        swarmEvent.parse(JSON.parse(tail));
        valid = text + "\n";
      } catch {
        // Drop only the incomplete final line; earlier newline-terminated events remain.
      }
    }
    await atomicWrite(file, valid);
  }

  async append(
    runId: string,
    input: {
      type: string;
      run: Run;
      swarm?: SwarmRuntimeState;
      payload?: z.infer<typeof swarmEvent>["payload"];
      idempotencyKey?: string;
    },
  ): Promise<SwarmEvent> {
    return serialize(this.writes, runId, async () => {
      const keys = await this.seenKeys(runId);
      if (input.idempotencyKey && keys.has(input.idempotencyKey)) {
        const existing = (await this.readEvents(runId)).find(
          (event) => event.idempotencyKey === input.idempotencyKey,
        );
        if (existing) return existing;
      }
      const seq = await this.nextSeq(runId);
      const event = swarmEvent.parse({
        schemaVersion: 1,
        seq,
        ts: Date.now(),
        type: input.type,
        idempotencyKey: input.idempotencyKey,
        payload: input.payload,
        run: input.run,
        swarm: input.swarm,
      });
      await mkdir(this.directory(runId), { recursive: true });
      await this.repairTail(runId);
      const handle = await open(this.eventsFile(runId), "a", 0o600);
      try {
        await handle.writeFile(JSON.stringify(event) + "\n", "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      this.seqs.set(runId, seq);
      if (input.idempotencyKey) keys.add(input.idempotencyKey);
      return event;
    });
  }

  async saveSnapshot(
    runId: string,
    input: { seq?: number; run: Run; swarm?: SwarmRuntimeState },
  ): Promise<SwarmSnapshot> {
    return serialize(this.writes, runId, async () => {
      await mkdir(this.directory(runId), { recursive: true });
      const seq =
        input.seq ?? this.seqs.get(runId) ?? (await this.readEvents(runId)).at(-1)?.seq ?? 0;
      const snapshot = swarmSnapshot.parse({
        schemaVersion: 1,
        runId,
        seq,
        updatedAt: Date.now(),
        run: input.run,
        swarm: input.swarm,
      });
      const previous = await readText(this.snapshotFile(runId));
      if (previous !== undefined) {
        await atomicWrite(this.previousFile(runId), previous);
      }
      await atomicWrite(this.snapshotFile(runId), JSON.stringify(snapshot));
      this.seqs.set(runId, Math.max(this.seqs.get(runId) ?? 0, seq));
      return snapshot;
    });
  }

  async readSnapshot(runId: string): Promise<SwarmSnapshot | undefined> {
    const text = await readText(this.snapshotFile(runId));
    if (text === undefined) return undefined;
    try {
      return swarmSnapshot.parse(JSON.parse(text));
    } catch {
      return undefined;
    }
  }

  async load(
    runId: string,
  ): Promise<{ run: Run; swarm?: SwarmRuntimeState; seq: number } | undefined> {
    const snapshot = await this.readSnapshot(runId);
    const events = await this.readEvents(runId);
    let seq = snapshot?.seq ?? 0;
    let run = snapshot?.run;
    let swarm = snapshot?.swarm;
    for (const event of events) {
      if (event.seq <= seq) continue;
      seq = event.seq;
      run = event.run;
      swarm = event.swarm;
    }
    if (!run) return undefined;
    this.seqs.set(runId, seq);
    return { run, swarm, seq };
  }

  async records(): Promise<
    Array<{ owner: string; run: Run; swarm?: SwarmRuntimeState; seq: number }>
  > {
    const runs = path.join(this.root, "runs");
    const entries = await readdir(runs, { withFileTypes: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      throw error;
    });
    const records: Array<{ owner: string; run: Run; swarm?: SwarmRuntimeState; seq: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const loaded = await this.load(entry.name).catch(() => undefined);
      if (!loaded?.run.coordinator) continue;
      records.push({ owner: loaded.run.coordinator, ...loaded });
    }
    return records.sort((a, b) => (a.run.startedAt ?? 0) - (b.run.startedAt ?? 0));
  }

  async backup(runId: string, contents: string) {
    const directory = path.join(this.root, "backups");
    await mkdir(directory, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(directory, `${runId}-${stamp}.json`);
    await writeFile(file, contents, { mode: 0o600 });
    return file;
  }

  async exists(runId: string) {
    return Boolean(await stat(this.snapshotFile(runId)).catch(() => undefined));
  }
}
