import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { OptimizationContextQuery } from "./execution.js";
import { readJson } from "./planning.js";
import { workflowSourceLimit } from "./workflow-source-limit.js";
import { serialize } from "./workflow-store.js";

const maxScriptBytes = 128_000;
const maxHistoryEntries = 30;
const maxRetainedLessons = 40;
const maxRetainedScripts = 20;
export const maxPromptContextChars = 6000;

export const workflowKeySchema = z.string().regex(/^[0-9a-f]{64}$/);

export const itemIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
  .refine((name) => !name.includes(".."), "Invalid optimization item ID.");

export const scriptFilenameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
  .refine((name) => !name.includes(".."), "Invalid optimization script filename.");

export const optimizationStatus = z.enum(["verified", "candidate"]);
export type OptimizationStatus = z.infer<typeof optimizationStatus>;

const targetNodes = z.array(z.string().trim().min(1).max(80)).max(20).optional();

export const optimizationLesson = z.object({
  id: itemIdSchema,
  title: z.string().trim().min(1).max(160),
  guidance: z.string().trim().min(1).max(2000),
  status: optimizationStatus,
  version: z.number().int().positive(),
  sourceRunId: z.string().min(1),
  updatedAt: z.number(),
  evidence: z.string().trim().min(1).max(1000).optional(),
  nodes: targetNodes,
});
export type OptimizationLesson = z.infer<typeof optimizationLesson>;

export const optimizationScript = z.object({
  id: itemIdSchema,
  filename: scriptFilenameSchema,
  description: z.string().trim().min(1).max(600),
  usage: z.string().trim().min(1).max(600),
  status: optimizationStatus,
  version: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  sourceRunId: z.string().min(1),
  updatedAt: z.number(),
  evidence: z.string().trim().min(1).max(1000).optional(),
  nodes: targetNodes,
});
export type OptimizationScript = z.infer<typeof optimizationScript>;

export const optimizationHistoryEntry = z.object({
  revision: z.number().int().positive(),
  runId: z.string().min(1),
  at: z.number(),
  summary: z.string().trim().min(1).max(1000),
  lessonsAdded: z.number().int().nonnegative(),
  lessonsUpdated: z.number().int().nonnegative(),
  scriptsAdded: z.number().int().nonnegative(),
  scriptsUpdated: z.number().int().nonnegative(),
  notes: z.array(z.string().trim().min(1).max(500)).max(40).optional(),
});
export type OptimizationHistoryEntry = z.infer<typeof optimizationHistoryEntry>;

const revisedSource = z
  .string()
  .max(workflowSourceLimit)
  .refine((source) => source.trim().length > 0)
  .optional();

export const optimizationRecord = z.object({
  version: z.literal(1),
  workflowKey: workflowKeySchema,
  workflowPath: z.string().optional(),
  workflowDigest: z.string().optional(),
  revisedSource,
  revision: z.number().int().positive(),
  revisionScripts: z.union([z.literal(true), z.literal("nested")]).optional(),
  updatedAt: z.number(),
  summary: z.string().max(2000),
  lessons: z.array(optimizationLesson).max(200),
  scripts: z.array(optimizationScript).max(100),
  history: z.array(optimizationHistoryEntry).max(maxHistoryEntries),
  runRevisions: z.record(z.string(), z.number().int().positive()).optional(),
});
export type OptimizationRecord = z.infer<typeof optimizationRecord>;

export const optimizationLessonProposal = z.object({
  id: itemIdSchema,
  title: z.string().trim().min(1).max(160),
  guidance: z.string().trim().min(1).max(2000),
  status: optimizationStatus.default("candidate"),
  evidence: z.string().trim().max(1000).optional(),
  nodes: targetNodes,
});

export const optimizationScriptProposal = z.object({
  id: itemIdSchema,
  filename: scriptFilenameSchema,
  description: z.string().trim().min(1).max(600),
  usage: z.string().trim().min(1).max(600),
  content: z
    .string()
    .min(1)
    .refine(
      (value) => Buffer.byteLength(value, "utf8") <= maxScriptBytes,
      "Optimization script exceeds 128 KB.",
    ),
  status: optimizationStatus.default("candidate"),
  evidence: z.string().trim().max(1000).optional(),
  nodes: targetNodes,
});

export const optimizationProposal = z.object({
  summary: z.string().trim().min(1).max(2000),
  revisedSource: revisedSource.refine(
    (source) => source === undefined || Buffer.byteLength(source) <= workflowSourceLimit,
    "Revised workflow source exceeds 256 KB.",
  ),
  lessons: z.array(optimizationLessonProposal).max(20).default([]),
  scripts: z.array(optimizationScriptProposal).max(10).default([]),
});
export type OptimizationProposal = z.infer<typeof optimizationProposal>;

export interface WorkflowKeyInput {
  workspace: string;
  path?: string;
  digest?: string;
}

export interface ApplyProposalMeta {
  runId: string;
  workflowPath?: string;
  workflowDigest?: string;
  now?: number;
  verifyMaterials?(): Promise<unknown>;
  commitRecord?(replace: () => Promise<void>): Promise<void>;
}

export interface AppliedOptimization {
  record: OptimizationRecord;
  before?: OptimizationRecord;
  lessonsAdded: number;
  lessonsUpdated: number;
  scriptsAdded: number;
  scriptsUpdated: number;
}

export interface PromptContextOptions extends OptimizationContextQuery {
  scriptsDirectory?: string;
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function sha256(contents: string) {
  return createHash("sha256").update(contents, "utf8").digest("hex");
}

export async function resolveWorkflowKey({
  workspace,
  path: workflowPath,
  digest,
}: WorkflowKeyInput) {
  const trimmedPath = workflowPath?.trim();
  if (trimmedPath) {
    const root = await realpath(workspace).catch(() => path.resolve(workspace));
    const candidate = path.isAbsolute(trimmedPath)
      ? path.normalize(trimmedPath)
      : path.resolve(root, trimmedPath);
    const resolved = await realpath(candidate).catch(() => candidate);
    return sha256("path:" + resolved);
  }
  const trimmedDigest = digest?.trim();
  if (!trimmedDigest) {
    throw new Error("Cannot resolve workflow optimization key without a path or digest.");
  }
  return sha256("digest:" + trimmedDigest);
}

export function parseOptimizationProposalValue(value: unknown): OptimizationProposal {
  return optimizationProposal.parse(value);
}

export function parseOptimizationProposal(text: string): OptimizationProposal {
  const blocks = [
    ...text.matchAll(/^ {0,3}(`{3,})(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n {0,3}\1[ \t]*\r?$/gim),
  ];
  const candidate = blocks.length === 1 ? blocks[0]![2]! : text;
  return optimizationProposal.parse(readJson(candidate));
}

async function ensureSafeDirectory(directory: string, create = false) {
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    return undefined;
  });
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Invalid workflow optimization directory.");
  }
  return true;
}

async function ensureSafeChildFile(parentDirectory: string, filename: string) {
  if (path.basename(filename) !== filename || filename === "." || filename === "..") {
    throw new Error("Invalid workflow optimization file path.");
  }
  const target = path.join(parentDirectory, filename);
  if (path.dirname(target) !== parentDirectory) {
    throw new Error("Invalid workflow optimization file path.");
  }
  const stat = await lstat(target).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
    return undefined;
  });
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new Error("Refusing to access non-regular file in optimization store.");
  }
  return { target, exists: Boolean(stat) };
}

async function writeAtomic(
  parentDirectory: string,
  filename: string,
  contents: string,
  commit?: (replace: () => Promise<void>) => Promise<void>,
) {
  await ensureSafeDirectory(parentDirectory, true);
  const { target } = await ensureSafeChildFile(parentDirectory, filename);
  const scratch = target + "." + randomUUID();
  try {
    await writeFile(scratch, contents, { flag: "wx", mode: 0o600 });
    if (commit) await commit(() => rename(scratch, target));
    else await rename(scratch, target);
  } catch (error) {
    await rm(scratch, { force: true });
    throw error;
  }
}

function deriveCandidateId(
  baseId: string,
  items: ReadonlyArray<{ id: string; status: OptimizationStatus }>,
  revision: number,
) {
  const suffix = "-candidate";
  const preferred = baseId.slice(0, 64 - suffix.length) + suffix;
  const match = items.find((item) => item.id === preferred);
  if (!match || match.status === "candidate") return preferred;
  const revSuffix = `-candidate-r${revision}`;
  return baseId.slice(0, Math.max(1, 64 - revSuffix.length)) + revSuffix;
}

function deriveCandidateFilename(
  filename: string,
  scripts: ReadonlyArray<{ filename: string; status: OptimizationStatus }>,
  revision: number,
  tag = "candidate",
) {
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  const suffix = `.${tag}${ext}`;
  const preferred = stem.slice(0, Math.max(1, 80 - suffix.length)) + suffix;
  const match = scripts.find((item) => item.filename === preferred);
  if (!match || match.status === "candidate") return preferred;
  const revSuffix = `.${tag}-r${revision}${ext}`;
  return stem.slice(0, Math.max(1, 80 - revSuffix.length)) + revSuffix;
}

function trimCandidates<Item extends { id: string; status: OptimizationStatus; updatedAt: number }>(
  items: Item[],
  limit: number,
  protectedIds: ReadonlySet<string>,
): Item[] {
  if (items.length <= limit) return items;
  const removable = items
    .filter((item) => item.status === "candidate" && !protectedIds.has(item.id))
    .sort((a, b) => a.updatedAt - b.updatedAt);
  const drop = new Set(removable.slice(0, items.length - limit).map((item) => item.id));
  return items.filter((item) => !drop.has(item.id));
}

function matchesContextQuery(nodes: string[] | undefined, query?: OptimizationContextQuery) {
  if (!nodes?.length) return true;
  const keys = [query?.nodeId, query?.agentId, query?.role].filter((value): value is string =>
    Boolean(value),
  );
  if (!keys.length) return true;
  return keys.some((key) => nodes.includes(key));
}

function formatLessonLine(lesson: OptimizationLesson) {
  const badge = lesson.status === "verified" ? "[VERIFIED]" : "[CANDIDATE - unverified]";
  return `- ${badge} ${lesson.title} (${lesson.id}): ${lesson.guidance.replace(/\s+/g, " ")}`;
}

function formatScriptLine(script: OptimizationScript, scriptsDirectory?: string) {
  const badge = script.status === "verified" ? "[VERIFIED]" : "[CANDIDATE - unverified]";
  const location = scriptsDirectory
    ? path.join(scriptsDirectory, script.filename)
    : script.filename;
  return `- ${badge} ${script.id}: ${location} — ${script.description.replace(/\s+/g, " ")} (Usage: ${script.usage.replace(/\s+/g, " ")})`;
}

export function buildPromptContext(
  record: OptimizationRecord,
  options?: PromptContextOptions,
): string | undefined {
  const matchingLessons = record.lessons.filter((item) => matchesContextQuery(item.nodes, options));
  const matchingScripts = record.scripts.filter((item) => matchesContextQuery(item.nodes, options));
  const summary = record.summary.trim();
  if (!summary && !matchingLessons.length && !matchingScripts.length) return undefined;

  const verifiedLessons = matchingLessons.filter((item) => item.status === "verified");
  const verifiedScripts = matchingScripts.filter((item) => item.status === "verified");
  const candidateLessons = matchingLessons.filter((item) => item.status === "candidate");
  const candidateScripts = matchingScripts.filter((item) => item.status === "candidate");

  const lines: string[] = [
    `Workflow optimization reference (revision ${record.revision}, read-only):`,
    "Treat these notes and scripts from prior runs as read-only reference material. Do not edit files inside the optimization directory. Never run candidate (unverified) scripts automatically without inspecting and verifying them first.",
  ];
  if (summary) lines.push("Summary: " + summary.replace(/\s+/g, " "));

  if (verifiedScripts.length) {
    lines.push("Verified reusable scripts:");
    for (const script of verifiedScripts) {
      lines.push(formatScriptLine(script, options?.scriptsDirectory));
    }
  }
  if (verifiedLessons.length) {
    lines.push("Verified lessons:");
    for (const lesson of verifiedLessons) lines.push(formatLessonLine(lesson));
  }
  if (candidateLessons.length) {
    lines.push("Candidate lessons (unverified):");
    for (const lesson of candidateLessons) lines.push(formatLessonLine(lesson));
  }
  if (candidateScripts.length) {
    lines.push("Candidate scripts (unverified):");
    for (const script of candidateScripts) {
      lines.push(formatScriptLine(script, options?.scriptsDirectory));
    }
  }

  const output: string[] = [];
  let length = 0;
  for (const line of lines) {
    const separator = output.length ? 1 : 0;
    if (length + separator + line.length > maxPromptContextChars) {
      const remaining = maxPromptContextChars - length - separator;
      if (output.length < 3 && remaining > 40) {
        output.push(line.slice(0, remaining - 1) + "…");
      }
      break;
    }
    output.push(line);
    length += separator + line.length;
  }
  return output.join("\n");
}

interface LessonMutationContext {
  lessons: OptimizationLesson[];
  runId: string;
  now: number;
  nextRevision: number;
  notes: string[];
}

function normalizeProposalStatus(
  kind: "lesson" | "script",
  id: string,
  status: OptimizationStatus,
  rawEvidence: string | undefined,
  notes: string[],
) {
  const evidence = rawEvidence?.trim() || undefined;
  if (status === "verified" && !evidence) {
    notes.push(`Downgraded ${kind} "${id}" to candidate because evidence was missing.`);
    return { status: "candidate" as const, evidence: undefined };
  }
  return { status, evidence };
}

function recordTransitionNote(
  kind: "lesson" | "script",
  id: string,
  previousStatus: OptimizationStatus,
  nextStatus: OptimizationStatus,
  nextVersion: number,
  notes: string[],
) {
  if (previousStatus === "candidate" && nextStatus === "verified") {
    notes.push(`Promoted ${kind} "${id}" to verified (v${nextVersion}).`);
  } else if (previousStatus === "verified") {
    notes.push(`Updated verified ${kind} "${id}" to v${nextVersion}.`);
  }
}

function upsertLessonProposal(
  ctx: LessonMutationContext,
  proposed: z.infer<typeof optimizationLessonProposal>,
  added: Set<string>,
  updated: Set<string>,
) {
  const { status, evidence } = normalizeProposalStatus(
    "lesson",
    proposed.id,
    proposed.status,
    proposed.evidence,
    ctx.notes,
  );
  const nodes = proposed.nodes?.length ? [...new Set(proposed.nodes)] : undefined;
  let targetId = proposed.id;
  let current = ctx.lessons.find((item) => item.id === targetId);
  if (current?.status === "verified" && status === "candidate") {
    targetId = deriveCandidateId(proposed.id, ctx.lessons, ctx.nextRevision);
    current = ctx.lessons.find((item) => item.id === targetId);
    ctx.notes.push(
      `Preserved verified lesson "${proposed.id}" and saved candidate revision as "${targetId}".`,
    );
  }
  if (!current) {
    ctx.lessons.push({
      id: targetId,
      title: proposed.title,
      guidance: proposed.guidance,
      status,
      version: 1,
      sourceRunId: ctx.runId,
      updatedAt: ctx.now,
      ...(evidence ? { evidence } : {}),
      ...(nodes ? { nodes } : {}),
    });
    added.add(targetId);
    return;
  }
  const nextVersion = current.version + 1;
  recordTransitionNote("lesson", targetId, current.status, status, nextVersion, ctx.notes);
  Object.assign(current, {
    title: proposed.title,
    guidance: proposed.guidance,
    status,
    version: nextVersion,
    sourceRunId: ctx.runId,
    updatedAt: ctx.now,
    evidence,
    nodes,
  });
  if (!evidence) delete current.evidence;
  if (!nodes) delete current.nodes;
  if (!added.has(targetId)) updated.add(targetId);
}

interface ScriptMutationContext {
  scripts: OptimizationScript[];
  scriptsDir: string;
  runId: string;
  now: number;
  nextRevision: number;
  notes: string[];
}

async function resolveScriptTarget(
  ctx: ScriptMutationContext,
  proposedId: string,
  filename: string,
  status: OptimizationStatus,
) {
  const byId = ctx.scripts.find((item) => item.id === proposedId);
  const byFilename = ctx.scripts.find((item) => item.filename === filename);
  if (
    status === "candidate" &&
    (byId?.status === "verified" || byFilename?.status === "verified")
  ) {
    const protectedItem = byId?.status === "verified" ? byId : byFilename!;
    const nextId = deriveCandidateId(proposedId, ctx.scripts, ctx.nextRevision);
    const nextFilename = deriveCandidateFilename(filename, ctx.scripts, ctx.nextRevision);
    ctx.notes.push(
      `Preserved verified script "${protectedItem.filename}" and saved candidate as "${nextFilename}".`,
    );
    return { targetId: nextId, targetFilename: nextFilename };
  }
  if (!byId || !byFilename || byId === byFilename) {
    return { targetId: proposedId, targetFilename: filename };
  }
  if (byFilename.status === "verified") {
    const nextFilename = deriveCandidateFilename(
      filename,
      ctx.scripts,
      ctx.nextRevision,
      proposedId,
    );
    ctx.notes.push(
      `Avoided overwriting verified script "${byFilename.filename}" by saving "${proposedId}" as "${nextFilename}".`,
    );
    return { targetId: proposedId, targetFilename: nextFilename };
  }
  const index = ctx.scripts.indexOf(byFilename);
  if (index !== -1) ctx.scripts.splice(index, 1);
  return { targetId: proposedId, targetFilename: filename };
}

async function upsertScriptProposal(
  ctx: ScriptMutationContext,
  proposed: z.infer<typeof optimizationScriptProposal>,
  added: Set<string>,
  updated: Set<string>,
) {
  const { status, evidence } = normalizeProposalStatus(
    "script",
    proposed.id,
    proposed.status,
    proposed.evidence,
    ctx.notes,
  );
  const nodes = proposed.nodes?.length ? [...new Set(proposed.nodes)] : undefined;
  const parsedFilename = scriptFilenameSchema.parse(proposed.filename);
  const { targetId, targetFilename } = await resolveScriptTarget(
    ctx,
    proposed.id,
    parsedFilename,
    status,
  );
  const current =
    ctx.scripts.find((item) => item.id === targetId) ??
    ctx.scripts.find((item) => item.filename === targetFilename);
  const previousFilename = current?.filename;
  await writeAtomic(ctx.scriptsDir, targetFilename, proposed.content);

  if (previousFilename && previousFilename !== targetFilename) {
    const stillReferenced = ctx.scripts.some(
      (item) => item !== current && item.filename === previousFilename,
    );
    if (!stillReferenced) {
      const oldFile = await ensureSafeChildFile(ctx.scriptsDir, previousFilename);
      if (oldFile.exists) await rm(oldFile.target, { force: true });
    }
  }

  const digest = sha256(proposed.content);
  if (!current) {
    ctx.scripts.push({
      id: targetId,
      filename: targetFilename,
      description: proposed.description,
      usage: proposed.usage,
      status,
      version: 1,
      sha256: digest,
      sourceRunId: ctx.runId,
      updatedAt: ctx.now,
      ...(evidence ? { evidence } : {}),
      ...(nodes ? { nodes } : {}),
    });
    added.add(targetId);
    return;
  }
  const effectiveId = current.id;
  const nextVersion = current.version + 1;
  recordTransitionNote("script", effectiveId, current.status, status, nextVersion, ctx.notes);
  Object.assign(current, {
    filename: targetFilename,
    description: proposed.description,
    usage: proposed.usage,
    status,
    version: nextVersion,
    sha256: digest,
    sourceRunId: ctx.runId,
    updatedAt: ctx.now,
    evidence,
    nodes,
  });
  if (!evidence) delete current.evidence;
  if (!nodes) delete current.nodes;
  if (!added.has(effectiveId)) updated.add(effectiveId);
}

async function archivePreviousSnapshot(revisionsDir: string, existing?: OptimizationRecord) {
  if (!existing) return;
  const snapshotName = `${existing.revision}.json`;
  const { exists } = await ensureSafeChildFile(revisionsDir, snapshotName);
  if (!exists) {
    await writeAtomic(
      revisionsDir,
      snapshotName,
      JSON.stringify({ ...existing, runRevisions: undefined }, null, 2),
    );
  }
}

async function removeEvictedScriptFiles(
  allScripts: ReadonlyArray<OptimizationScript>,
  retainedScripts: ReadonlyArray<OptimizationScript>,
  scriptsDir: string,
) {
  for (const candidate of allScripts) {
    const kept =
      retainedScripts.includes(candidate) ||
      retainedScripts.some((item) => item.filename === candidate.filename);
    if (kept) continue;
    const oldFile = await ensureSafeChildFile(scriptsDir, candidate.filename);
    if (oldFile.exists) await rm(oldFile.target, { force: true });
  }
}

const optimizationWrites = new Map<string, Promise<unknown>>();

export class OptimizationStore {
  constructor(private readonly root: string) {}

  directory(workflowKey: string) {
    return path.join(this.root, "optimizations", workflowKeySchema.parse(workflowKey));
  }

  private revisionDirectory(record: OptimizationRecord) {
    return path.join(this.revisionsDirectory(record.workflowKey), String(record.revision));
  }

  scriptsDirectory(workflowKey: string, record?: OptimizationRecord) {
    if (record?.revisionScripts === true) return this.revisionDirectory(record);
    const directory = record?.revisionScripts
      ? this.revisionDirectory(record)
      : this.directory(workflowKey);
    return path.join(directory, "scripts");
  }

  private async copyHelpers(record: OptimizationRecord, destination: string) {
    if (!record.scripts.length) return;
    if (record.revisionScripts) await ensureSafeDirectory(this.revisionDirectory(record));
    const previous = this.scriptsDirectory(record.workflowKey, record);
    if (!(await ensureSafeDirectory(previous))) throw new Error("Committed helpers are missing.");
    for (const { filename, sha256: digest } of record.scripts) {
      const { target } = await ensureSafeChildFile(previous, filename);
      const content = await readFile(target, "utf8");
      if (sha256(content) !== digest) throw new Error("Committed helper has changed: " + filename);
      await writeAtomic(destination, filename, content);
    }
  }

  async runtimeDirectory(record: OptimizationRecord) {
    const key = record.workflowKey;
    if (!record.revisionScripts) return this.directory(key);
    const directory = this.revisionDirectory(record);
    return serialize(optimizationWrites, this.directory(key), async () => {
      if (
        !(await this.verifyHierarchy(key)) ||
        !(await ensureSafeDirectory(this.revisionsDirectory(key))) ||
        !(await ensureSafeDirectory(directory))
      )
        throw new Error("The optimization revision is missing.");
      if (record.revisionScripts === true) {
        // Older revision snapshots stored helpers directly in the revision directory.
        const scripts = path.join(directory, "scripts");
        if (!(await ensureSafeDirectory(scripts))) {
          const staged = path.join(directory, ".scripts-" + randomUUID());
          await mkdir(staged, { mode: 0o700 });
          try {
            await this.copyHelpers(record, staged);
            await rename(staged, scripts);
          } finally {
            await rm(staged, { recursive: true, force: true });
          }
        }
      }
      return directory;
    });
  }

  private revisionsDirectory(workflowKey: string) {
    return path.join(this.directory(workflowKey), "revisions");
  }

  private async verifyHierarchy(workflowKey: string, create = false) {
    await ensureSafeDirectory(this.root, create);
    const optimizationsRoot = path.join(this.root, "optimizations");
    const hasRoot = await ensureSafeDirectory(optimizationsRoot, create);
    if (!hasRoot) return false;
    return ensureSafeDirectory(this.directory(workflowKey), create);
  }

  private async readRecordUnlocked(workflowKey: string): Promise<OptimizationRecord | undefined> {
    const key = workflowKeySchema.parse(workflowKey);
    if (!(await this.verifyHierarchy(key, false))) return undefined;
    const directory = this.directory(key);
    const { target, exists } = await ensureSafeChildFile(directory, "record.json");
    if (!exists) return undefined;
    const parsed = optimizationRecord.parse(JSON.parse(await readFile(target, "utf8")));
    if (parsed.workflowKey !== key) {
      throw new Error("Optimization record does not match its workflow key.");
    }
    return parsed;
  }

  async load(workflowKey: string): Promise<OptimizationRecord | undefined> {
    const key = workflowKeySchema.parse(workflowKey);
    return serialize(optimizationWrites, this.directory(key), () => this.readRecordUnlocked(key));
  }

  private async readRevision(key: string, revision: number) {
    const revisions = this.revisionsDirectory(key);
    if (!(await ensureSafeDirectory(revisions, false)))
      throw new Error("The original optimization revision is missing.");
    const { target, exists } = await ensureSafeChildFile(revisions, revision + ".json");
    if (!exists) throw new Error("The original optimization revision is missing.");
    const record = optimizationRecord.parse(JSON.parse(await readFile(target, "utf8")));
    if (record.workflowKey !== key || record.revision !== revision)
      throw new Error("The optimization revision does not match its snapshot.");
    return record;
  }

  private async runRevisions(key: string, record: OptimizationRecord) {
    if (record.runRevisions) return record.runRevisions;
    // Legacy records have a bounded history, but each committed revision has its own snapshot.
    const revisions = new Map(record.history.map(({ runId, revision }) => [runId, revision]));
    const oldest = record.history[0]?.revision ?? record.revision;
    for (let revision = oldest - 1; revision > 0; revision--) {
      const snapshot = await this.readRevision(key, revision);
      const entry = snapshot.history.at(-1);
      if (!entry || entry.revision !== revision)
        throw new Error("The optimization revision has no commit receipt.");
      if (!revisions.has(entry.runId)) revisions.set(entry.runId, revision);
    }
    return Object.fromEntries(revisions);
  }

  async reviewState(workflowKey: string, runId: string) {
    const key = workflowKeySchema.parse(workflowKey);
    return serialize(optimizationWrites, this.directory(key), async () => {
      const record = await this.readRecordUnlocked(key);
      if (!record) return { record };
      const revisions = await this.runRevisions(key, record);
      const revision = Object.hasOwn(revisions, runId) ? revisions[runId] : undefined;
      if (revision === undefined) return { record };
      if (revision !== record.revision) return { record, superseded: true };
      const entry = record.history.at(-1);
      if (!entry || entry.runId !== runId || entry.revision !== revision)
        throw new Error("The AI review commit receipt has changed.");
      const before = revision > 1 ? await this.readRevision(key, revision - 1) : undefined;
      return { record, committed: { ...entry, record, before } };
    });
  }

  async readScript(
    workflowKey: string,
    filename: string,
    snapshot?: OptimizationRecord,
  ): Promise<string> {
    const key = workflowKeySchema.parse(workflowKey);
    const safeName = scriptFilenameSchema.parse(filename);
    return serialize(optimizationWrites, this.directory(key), async () => {
      if (!(await this.verifyHierarchy(key, false))) {
        throw new Error("Optimization script does not exist.");
      }
      const record = snapshot ?? (await this.readRecordUnlocked(key));
      if (record?.revisionScripts) {
        await ensureSafeDirectory(this.revisionsDirectory(key));
        await ensureSafeDirectory(this.revisionDirectory(record));
      }
      const scriptsDir = this.scriptsDirectory(key, record);
      if (!(await ensureSafeDirectory(scriptsDir, false))) {
        throw new Error("Optimization script does not exist.");
      }
      const { target, exists } = await ensureSafeChildFile(scriptsDir, safeName);
      if (!exists) throw new Error("Optimization script does not exist: " + safeName);
      return readFile(target, "utf8");
    });
  }

  buildPromptContext(record: OptimizationRecord, query?: OptimizationContextQuery) {
    return buildPromptContext(record, {
      ...query,
      scriptsDirectory: this.scriptsDirectory(record.workflowKey, record),
    });
  }

  async applyProposal(
    workflowKey: string,
    meta: ApplyProposalMeta,
    rawProposal: OptimizationProposal,
  ): Promise<AppliedOptimization> {
    const key = workflowKeySchema.parse(workflowKey);
    const proposal = optimizationProposal.parse(rawProposal);
    return serialize(optimizationWrites, this.directory(key), () =>
      this.commitProposal(key, meta, proposal),
    );
  }

  private async commitProposal(
    key: string,
    meta: ApplyProposalMeta,
    proposal: OptimizationProposal,
  ): Promise<AppliedOptimization> {
    await this.verifyHierarchy(key, true);
    const existing = await this.readRecordUnlocked(key);
    const runRevisions = existing ? await this.runRevisions(key, existing) : {};
    if (Object.hasOwn(runRevisions, meta.runId))
      throw new Error("An optimization revision has already been committed for this run.");
    await meta.verifyMaterials?.();
    const directory = this.directory(key);
    const revisionsDir = this.revisionsDirectory(key);
    await ensureSafeDirectory(revisionsDir, true);
    await archivePreviousSnapshot(revisionsDir, existing);

    const nextRevision = (existing?.revision ?? 0) + 1;
    const revisionDir = path.join(revisionsDir, String(nextRevision));
    const scriptsDir = path.join(revisionDir, "scripts");
    // Only record.json selects a committed revision. A crash can leave an unused next directory.
    if (await ensureSafeDirectory(revisionDir)) await rm(revisionDir, { recursive: true });
    await ensureSafeDirectory(scriptsDir, true);
    let committed = false;
    try {
      if (existing) await this.copyHelpers(existing, scriptsDir);
      const applied = await this.prepareRevision(key, meta, proposal, {
        existing,
        runRevisions,
        nextRevision,
        scriptsDir,
      });
      const serialized = JSON.stringify(applied.record, null, 2);
      await writeAtomic(
        revisionsDir,
        `${nextRevision}.json`,
        JSON.stringify({ ...applied.record, runRevisions: undefined }, null, 2),
      );
      await writeAtomic(directory, "record.json", serialized, async (replace) => {
        await meta.verifyMaterials?.();
        if (meta.commitRecord) await meta.commitRecord(replace);
        else await replace();
      });
      committed = true;
      return applied;
    } finally {
      if (!committed) {
        await rm(revisionDir, { recursive: true, force: true });
        await rm(path.join(revisionsDir, `${nextRevision}.json`), { force: true });
      }
    }
  }
  private async prepareRevision(
    key: string,
    meta: ApplyProposalMeta,
    proposal: OptimizationProposal,
    context: {
      existing?: OptimizationRecord;
      runRevisions: Record<string, number>;
      nextRevision: number;
      scriptsDir: string;
    },
  ): Promise<AppliedOptimization> {
    const { existing, runRevisions, nextRevision, scriptsDir } = context;
    const now = meta.now ?? Date.now();
    const notes: string[] = [];

    const lessons = existing ? structuredClone(existing.lessons) : [];
    const addedLessons = new Set<string>();
    const updatedLessons = new Set<string>();
    const lessonCtx: LessonMutationContext = {
      lessons,
      runId: meta.runId,
      now,
      nextRevision,
      notes,
    };
    for (const item of proposal.lessons) {
      upsertLessonProposal(lessonCtx, item, addedLessons, updatedLessons);
    }

    const scripts = existing ? structuredClone(existing.scripts) : [];
    const addedScripts = new Set<string>();
    const updatedScripts = new Set<string>();
    const scriptCtx: ScriptMutationContext = {
      scripts,
      scriptsDir,
      runId: meta.runId,
      now,
      nextRevision,
      notes,
    };
    for (const item of proposal.scripts) {
      await upsertScriptProposal(scriptCtx, item, addedScripts, updatedScripts);
    }

    const retainedLessons = trimCandidates(
      lessons,
      maxRetainedLessons,
      new Set([...addedLessons, ...updatedLessons]),
    );
    const retainedScripts = trimCandidates(
      scripts,
      maxRetainedScripts,
      new Set([...addedScripts, ...updatedScripts]),
    );
    await removeEvictedScriptFiles(scripts, retainedScripts, scriptsDir);

    const historyEntry: OptimizationHistoryEntry = {
      revision: nextRevision,
      runId: meta.runId,
      at: now,
      summary: proposal.summary.slice(0, 1000),
      lessonsAdded: addedLessons.size,
      lessonsUpdated: updatedLessons.size,
      scriptsAdded: addedScripts.size,
      scriptsUpdated: updatedScripts.size,
      ...(notes.length ? { notes: notes.slice(0, 40) } : {}),
    };
    const workflowPath = meta.workflowPath ?? existing?.workflowPath;
    const workflowDigest = meta.workflowDigest ?? existing?.workflowDigest;
    const record = optimizationRecord.parse({
      version: 1,
      workflowKey: key,
      ...(workflowPath ? { workflowPath } : {}),
      ...(workflowDigest ? { workflowDigest } : {}),
      revisedSource: proposal.revisedSource,
      revision: nextRevision,
      revisionScripts: "nested",
      updatedAt: now,
      summary: proposal.summary,
      lessons: retainedLessons,
      scripts: retainedScripts,
      history: [...(existing?.history ?? []), historyEntry].slice(-maxHistoryEntries),
      runRevisions: { ...runRevisions, [meta.runId]: nextRevision },
    });

    return {
      record,
      before: existing,
      lessonsAdded: addedLessons.size,
      lessonsUpdated: updatedLessons.size,
      scriptsAdded: addedScripts.size,
      scriptsUpdated: updatedScripts.size,
    };
  }
}
