import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  storedSwarmPolicy,
  type StoredSwarmPolicy,
  type SwarmPolicy,
} from "../shared/contracts.js";
import { serialize } from "./workflow-store.js";

const policyFile = z.object({
  schemaVersion: z.number().int().positive().optional(),
  policies: z.array(storedSwarmPolicy).default([]),
});
type PolicyFile = z.infer<typeof policyFile>;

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

export class PolicyStore {
  private readonly writes = new Map<string, Promise<unknown>>();

  constructor(private readonly root: string) {}

  private file() {
    return path.join(this.root, "policies.json");
  }

  private async read(): Promise<PolicyFile> {
    const text = await readFile(this.file(), "utf8").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
      throw error;
    });
    if (text === undefined) return { schemaVersion: 1, policies: [] };
    const parsed = policyFile.parse(JSON.parse(text));
    return { schemaVersion: 1, policies: parsed.policies };
  }

  private async write(data: PolicyFile) {
    await mkdir(this.root, { recursive: true });
    await atomicWrite(
      this.file(),
      JSON.stringify({ schemaVersion: 1, policies: data.policies }, null, 2),
    );
  }

  async list(): Promise<StoredSwarmPolicy[]> {
    const data = await this.read();
    return [...data.policies].sort(
      (a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name),
    );
  }

  async get(id: string): Promise<StoredSwarmPolicy | undefined> {
    return (await this.read()).policies.find((policy) => policy.id === id);
  }

  async find(nameOrId: string): Promise<StoredSwarmPolicy | undefined> {
    const policies = await this.list();
    const byId = policies.find((policy) => policy.id === nameOrId);
    if (byId) return byId;
    const matches = policies.filter((policy) => policy.name === nameOrId);
    if (matches.length > 1)
      throw new Error(`Multiple policies are named "${nameOrId}". Use the policy ID.`);
    return matches[0];
  }

  save(policy: SwarmPolicy, expectedRevision?: number | null): Promise<StoredSwarmPolicy> {
    return serialize(this.writes, "policies", async () => {
      const data = await this.read();
      const id = policy.id?.trim() || randomUUID();
      const index = data.policies.findIndex((candidate) => candidate.id === id);
      const existing = index >= 0 ? data.policies[index] : undefined;
      const name = policy.name.trim();
      if (data.policies.some((candidate) => candidate.id !== id && candidate.name === name))
        throw new Error(`A policy named "${name}" already exists. Choose a different name.`);
      if (existing) {
        if (
          expectedRevision !== undefined &&
          expectedRevision !== null &&
          existing.revision !== expectedRevision
        )
          throw new Error(
            `Policy "${existing.name}" changed on disk (expected revision ${expectedRevision}, current ${existing.revision}). Reload and merge your draft.`,
          );
      } else if (expectedRevision !== undefined && expectedRevision !== null) {
        throw new Error(`Policy "${id}" no longer exists. Reload policies before saving.`);
      }
      const saved = storedSwarmPolicy.parse({
        ...policy,
        id,
        revision: (existing?.revision ?? 0) + 1,
        version: existing?.version ?? policy.version ?? 1,
        updatedAt: Date.now(),
      });
      const policies = [...data.policies];
      if (index >= 0) policies[index] = saved;
      else policies.push(saved);
      await this.write({ schemaVersion: 1, policies });
      return saved;
    });
  }

  delete(id: string, expectedRevision?: number | null): Promise<void> {
    return serialize(this.writes, "policies", async () => {
      const data = await this.read();
      const existing = data.policies.find((policy) => policy.id === id);
      if (!existing) throw new Error(`Policy "${id}" was not found.`);
      if (
        expectedRevision !== undefined &&
        expectedRevision !== null &&
        existing.revision !== expectedRevision
      )
        throw new Error(
          `Policy "${existing.name}" changed on disk (expected revision ${expectedRevision}, current ${existing.revision}). Reload before deleting.`,
        );
      await this.write({
        schemaVersion: 1,
        policies: data.policies.filter((policy) => policy.id !== id),
      });
    });
  }
}
