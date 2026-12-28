import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  verificationExecutionSchema,
  type CleanupReceipt,
  type VerificationDirectoryIdentity,
  type VerificationExecution,
  type VerificationReport,
} from "../shared/verification.js";

interface BigIntDirectoryInfo {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
}

function directoryIdentity(info: BigIntDirectoryInfo) {
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

export async function canonicalVerificationPath(target: string) {
  try {
    return await realpath(target);
  } catch {
    // The target may already be removed. Resolve the closest existing ancestor
    // so aliases such as /tmp -> /private/tmp still match after deletion.
    let current = path.resolve(target);
    const remainder: string[] = [];
    for (;;) {
      try {
        const base = await realpath(current);
        return path.join(base, ...remainder.toReversed());
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return path.resolve(target);
        remainder.push(path.basename(current));
        current = parent;
      }
    }
  }
}

function registerDirectorySync(target: string): VerificationDirectoryIdentity {
  try {
    const canonical = realpathSync(target);
    const info = statSync(target, { bigint: true });
    if (!info.isDirectory())
      throw new Error(`Verification directory is not a directory: ${target}`);
    return { path: target, canonical, identity: directoryIdentity(info) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { path: target, canonical: path.resolve(target), identity: "missing" };
    throw error;
  }
}

async function registerDirectory(target: string): Promise<VerificationDirectoryIdentity> {
  try {
    const canonical = await realpath(target);
    const info = await stat(target, { bigint: true });
    if (!info.isDirectory())
      throw new Error(`Verification directory is not a directory: ${target}`);
    return { path: target, canonical, identity: directoryIdentity(info) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { path: target, canonical: path.resolve(target), identity: "missing" };
    throw error;
  }
}

async function directoryIdentityAt(target: string) {
  try {
    const info = await stat(target, { bigint: true });
    if (!info.isDirectory()) return undefined;
    return directoryIdentity(info);
  } catch {
    return undefined;
  }
}

// Fix canonical targets and directory identities when an execution is first
// registered. Existing identities are preserved so a repointed alias cannot
// migrate its ownership later.
export async function bindVerificationDirectories(
  execution: VerificationExecution,
): Promise<VerificationExecution> {
  const existing = execution.temporaryDirectoryIdentities ?? [];
  const identities: VerificationDirectoryIdentity[] = [];
  for (const directory of execution.temporaryDirectories ?? []) {
    const prior = existing.find((entry) => entry.path === directory);
    identities.push(prior ?? (await registerDirectory(directory)));
  }
  return { ...execution, temporaryDirectoryIdentities: identities };
}

// eslint-disable-next-line complexity
export function assertVerificationRegistration(
  existing: VerificationExecution,
  request: VerificationExecution,
  requestIdentities:
    | VerificationDirectoryIdentity[]
    | undefined = request.temporaryDirectoryIdentities,
) {
  for (const field of ["runId", "nodeId", "nodeKey", "round", "sourceVersion"] as const) {
    if (existing[field] !== request[field])
      throw new Error(
        `Verification execution ${existing.executionId} is already registered with a different ${field}.`,
      );
  }
  if (!isDeepStrictEqual(existing.environment, request.environment))
    throw new Error(
      `Verification execution ${existing.executionId} is already registered with a different environment.`,
    );
  const existingDirectories = existing.temporaryDirectories ?? [];
  const requestDirectories = request.temporaryDirectories ?? [];
  if (!isDeepStrictEqual(existingDirectories, requestDirectories))
    throw new Error(
      `Verification execution ${existing.executionId} is already registered with different directories.`,
    );
  const existingIdentities = existing.temporaryDirectoryIdentities ?? [];
  if (existingIdentities.length && requestIdentities) {
    if (existingIdentities.length !== requestIdentities.length)
      throw new Error(
        `Verification execution ${existing.executionId} is already registered with different directory identities.`,
      );
    for (const identity of existingIdentities) {
      const next = requestIdentities.find((entry) => entry.path === identity.path);
      const knownCleanedMissing =
        next?.identity === "missing" &&
        (existing.cleanups ?? []).some(
          (receipt) =>
            receipt.status === "removed" &&
            receipt.executionId === existing.executionId &&
            (receipt.directory === identity.canonical || receipt.directory === identity.path) &&
            (!receipt.directoryIdentity || receipt.directoryIdentity === identity.identity),
        );
      if (
        !next ||
        (next.canonical !== identity.canonical && !knownCleanedMissing) ||
        (next.identity !== identity.identity && !knownCleanedMissing)
      )
        throw new Error(
          `Verification execution ${existing.executionId} is already registered with a different directory mapping.`,
        );
    }
  }
}

function registeredIdentity(execution: VerificationExecution, canonical: string) {
  return execution.temporaryDirectoryIdentities?.find((entry) => entry.canonical === canonical);
}

async function legacyMatches(execution: VerificationExecution, canonical: string) {
  if (execution.temporaryDirectoryIdentities?.length) return false;
  const entries = await Promise.all(
    (execution.temporaryDirectories ?? []).map((entry) => canonicalVerificationPath(entry)),
  );
  return entries.includes(canonical);
}

async function assertRegisteredTarget(
  execution: VerificationExecution,
  directory: string,
  options: { receiptIdentity?: string; allowMissing: boolean },
) {
  const canonical = await canonicalVerificationPath(directory);
  const registration = registeredIdentity(execution, canonical);
  const currentIdentity = await directoryIdentityAt(canonical);
  if (!registration) {
    if (!(await legacyMatches(execution, canonical)))
      throw new Error(
        `Cleanup target ${directory} is not registered to execution ${execution.executionId}.`,
      );
    if (options.receiptIdentity && currentIdentity && options.receiptIdentity !== currentIdentity)
      throw new Error(`Cleanup receipt target ${directory} changed identity.`);
    return { canonical, identity: currentIdentity, legacy: true as const };
  }
  if (registration.identity === "missing" || !registration.identity)
    throw new Error(`Cleanup target ${directory} was not available at registration.`);
  if (options.receiptIdentity && options.receiptIdentity !== registration.identity)
    throw new Error(`Cleanup receipt target ${directory} does not match its registered identity.`);
  if (currentIdentity === undefined) {
    if (!options.allowMissing)
      throw new Error(`Cleanup target ${directory} is missing at its registered location.`);
    return {
      canonical: registration.canonical,
      identity: registration.identity,
      legacy: false as const,
    };
  }
  if (currentIdentity !== registration.identity)
    throw new Error(`Cleanup target ${directory} changed after registration.`);
  return {
    canonical: registration.canonical,
    identity: registration.identity,
    legacy: false as const,
  };
}

export async function assertVerificationCleanupReceipt(
  execution: VerificationExecution,
  receipt: CleanupReceipt,
) {
  if (receipt.executionId !== execution.executionId)
    throw new Error(
      `Cleanup receipt belongs to execution ${receipt.executionId}, not ${execution.executionId}.`,
    );
  return assertRegisteredTarget(execution, receipt.directory, {
    receiptIdentity: receipt.directoryIdentity,
    allowMissing: true,
  });
}

/**
 * Controlled verification executor. Reports and cleanup receipts are bound to the
 * exact execution ID that produced them; cleanup can only remove directories the
 * execution itself registered, at their original canonical identity.
 */
export class VerificationExecutor {
  private readonly executions = new Map<string, VerificationExecution>();

  create(
    input: Omit<VerificationExecution, "executionId"> & { executionId?: string },
  ): VerificationExecution {
    const executionId = input.executionId ?? randomUUID();
    const identities = (input.temporaryDirectories ?? []).map(registerDirectorySync);
    const candidate = verificationExecutionSchema.parse({
      ...input,
      ...(identities.length ? { temporaryDirectoryIdentities: identities } : {}),
      executionId,
    });
    const existing = this.executions.get(executionId);
    if (existing) {
      assertVerificationRegistration(existing, candidate, identities);
      return existing;
    }
    this.executions.set(executionId, candidate);
    return candidate;
  }

  get(executionId: string) {
    return this.executions.get(executionId);
  }

  attachReport(executionId: string, report: VerificationReport): VerificationExecution {
    const execution = this.require(executionId);
    if (report.executionId && report.executionId !== executionId)
      throw new Error(`Report belongs to execution ${report.executionId}, not ${executionId}.`);
    execution.report = { ...report, executionId };
    execution.finishedAt ??= Date.now();
    execution.status = report.status ?? execution.status;
    return execution;
  }

  async cleanup(executionId: string, directory: string): Promise<CleanupReceipt> {
    const execution = this.require(executionId);
    const existingReceipt = await this.existingReceipt(execution, directory);
    if (existingReceipt) return existingReceipt;
    const { canonical, identity } = await assertRegisteredTarget(execution, directory, {
      allowMissing: false,
    });
    if (!identity)
      throw new Error(`Cleanup target ${directory} is missing at its registered location.`);
    await rm(canonical, { recursive: true, force: true });
    const receipt: CleanupReceipt = {
      receiptId: randomUUID(),
      executionId,
      directory: canonical,
      directoryIdentity: identity,
      status: "removed",
      at: Date.now(),
    };
    execution.cleanups = [...(execution.cleanups ?? []), receipt];
    return receipt;
  }

  async attachCleanupReceipt(
    executionId: string,
    receipt: CleanupReceipt,
  ): Promise<VerificationExecution> {
    const execution = this.require(executionId);
    await assertVerificationCleanupReceipt(execution, receipt);
    execution.cleanups = [...(execution.cleanups ?? []), receipt];
    return execution;
  }

  private async existingReceipt(execution: VerificationExecution, directory: string) {
    const canonical = await canonicalVerificationPath(directory);
    const existing = (execution.cleanups ?? []).find(
      (receipt) =>
        receipt.executionId === execution.executionId &&
        receipt.status === "removed" &&
        (receipt.directory === canonical ||
          (receipt.directoryIdentity &&
            registeredIdentity(execution, canonical)?.identity === receipt.directoryIdentity)),
    );
    if (!existing) return undefined;
    const registration = registeredIdentity(execution, canonical);
    if (!registration) {
      const current = await directoryIdentityAt(canonical);
      if (current !== undefined)
        throw new Error(`Cleanup target ${directory} changed after registration.`);
      return existing;
    }
    const current = await directoryIdentityAt(registration.canonical);
    if (current === undefined) return existing;
    if (current !== registration.identity)
      throw new Error(`Cleanup target ${directory} changed after registration.`);
    return existing;
  }

  private require(executionId: string) {
    const execution = this.executions.get(executionId);
    if (!execution) throw new Error(`Unknown verification execution ${executionId}.`);
    return execution;
  }
}
