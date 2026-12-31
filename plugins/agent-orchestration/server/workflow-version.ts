import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  optimizationLesson,
  optimizationScript,
  type OptimizationRecord,
} from "./optimization-store.js";
import { workflowSourceLimit } from "./workflow-source-limit.js";
import { serialize } from "./workflow-store.js";
import { optimizationSourceApprovalError } from "../shared/contracts.js";
import { approvalNumber } from "../shared/approval.js";
import {
  childLists,
  normalizeWorkflowPublicationText,
  parseWorkflowSource,
  type WorkflowNode,
  workflowSourceForPublicationScan,
} from "../shared/workflow-definition.js";

const manifestName = "workflow-version.json";
const manifestSchema = z.object({
  format: z.literal(1),
  version: z.number().int().positive(),
  entry: z.string().refine((name) => name === path.basename(name) && path.extname(name) === ".py"),
  sourceDigest: z.string(),
  lessons: z.array(optimizationLesson.pick({ id: true, title: true, guidance: true, nodes: true })),
  scripts: z.array(
    optimizationScript.pick({
      id: true,
      filename: true,
      description: true,
      usage: true,
      sha256: true,
      nodes: true,
    }),
  ),
});

type Manifest = z.infer<typeof manifestSchema>;
const writes = new Map<string, Promise<unknown>>();

function digest(source: string) {
  return createHash("sha256").update(source).digest("hex");
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function within(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

type Reusable = Pick<Manifest, "lessons" | "scripts">;

function sameReusable(left: Reusable, right: Reusable) {
  const comparable = ({ lessons, scripts }: Reusable) => ({
    lessons: [...lessons].sort((a, b) => a.id.localeCompare(b.id)),
    scripts: [...scripts].sort((a, b) => a.id.localeCompare(b.id)),
  });
  return JSON.stringify(comparable(left)) === JSON.stringify(comparable(right));
}

function reusable(record: OptimizationRecord): Reusable {
  return {
    lessons: record.lessons
      .filter(({ status }) => status === "verified")
      .map(({ id, title, guidance, nodes }) => ({ id, title, guidance, nodes }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    scripts: record.scripts
      .filter(({ status }) => status === "verified")
      .map(({ id, filename, description, usage, sha256, nodes }) => ({
        id,
        filename,
        description,
        usage,
        sha256,
        nodes,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function hasReusableChanges(updated: Reusable, before: OptimizationRecord | undefined) {
  if (!updated.lessons.length && !updated.scripts.length) return false;
  return !before || !sameReusable(reusable(before), updated);
}

function submittedVerifiedAssets(record: OptimizationRecord, reviewRunId: string | undefined) {
  return [...record.lessons, ...record.scripts].some(
    (asset) => asset.status === "verified" && asset.sourceRunId === reviewRunId,
  );
}

export async function readVersionManifest(directory: string) {
  try {
    return manifestSchema.parse(
      JSON.parse(await readFile(path.join(directory, manifestName), "utf8")),
    );
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

export async function readWorkflowVersion(entry: string, source: string) {
  const directory = path.dirname(entry);
  const manifest = await readVersionManifest(directory);
  if (!manifest) return;
  if (manifest.entry !== path.basename(entry) || manifest.sourceDigest !== digest(source)) return;
  for (const script of manifest.scripts) {
    const expected = path.join(directory, "scripts", script.filename);
    if (
      (await realpath(expected)) !== expected ||
      digest(await readFile(expected, "utf8")) !== script.sha256
    )
      throw new Error("A workflow version helper differs from its manifest.");
  }
  return { manifest, directory: path.join(directory, "scripts") };
}

export function portableOptimizationRecord(
  manifest: Manifest,
  workflowKey: string,
): OptimizationRecord {
  const metadata = {
    status: "verified" as const,
    version: 1,
    sourceRunId: "portable",
    updatedAt: 0,
  };
  return {
    version: 1,
    workflowKey,
    revision: manifest.version,
    updatedAt: 0,
    summary: "",
    history: [],
    lessons: manifest.lessons.map((lesson) => ({ ...lesson, ...metadata })),
    scripts: manifest.scripts.map((script) => ({ ...script, ...metadata })),
  };
}

function appendPrivateStructures(root: object, structures: object[]) {
  structures.push(root);
  const pending: unknown[] = Object.values(root);
  while (pending.length) {
    const child = pending.pop();
    if (!child || typeof child !== "object") continue;
    const values = Object.values(child);
    if (values.length) structures.push(child);
    for (const value of values) pending.push(value);
  }
}

function publicationChecks(runText: readonly string[]) {
  const privateText = new Set<string>();
  const privateStructures: object[] = [];
  for (const raw of runText) {
    const value = normalizeWorkflowPublicationText(raw).trim();
    if (!value) continue;
    privateText.add(value);
    privateText.add(JSON.stringify(value).slice(1, -1));
    const original = raw.trim();
    if (original.startsWith("{") || original.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(original);
        if (parsed && typeof parsed === "object")
          appendPrivateStructures(parsed, privateStructures);
      } catch (error) {
        // Ordinary text can begin with JSON punctuation; it stays in the text check.
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
  }
  const checkPortableText = (
    raw: string,
    literalRanges: readonly { start: number; end: number }[] = [],
  ) => {
    const text = normalizeWorkflowPublicationText(raw);
    for (const value of privateText) {
      let position = text.indexOf(value);
      let index = 0;
      while (position >= 0) {
        while (index < literalRanges.length && literalRanges[index]!.end <= position) index++;
        const range = literalRanges[index];
        if (!range || position < range.start || position + value.length > range.end)
          throw new Error(
            "The optimization contains run-specific material and cannot be published.",
          );
        position = text.indexOf(value, position + 1);
      }
    }
    if (
      /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[a-zA-Z0-9]{30,}\b|\bsk-[a-zA-Z0-9_-]{20,}\b/.test(
        text,
      )
    )
      throw new Error("The optimization contains sensitive material and cannot be published.");
  };

  function checkWorkflowSource(source: string) {
    const { text, definition, strings, numberTokens, literalRanges } =
      workflowSourceForPublicationScan(source);
    checkPortableText(text, literalRanges);
    for (const value of strings) checkPortableText(value);
    for (const token of numberTokens) {
      const value = approvalNumber(token);
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
        throw new Error("The workflow contains a number whose precision cannot be verified.");
      if (privateText.has(String(value)))
        throw new Error("The optimization contains run-specific material and cannot be published.");
    }
    if (definition && privateStructures.length) {
      const pending: unknown[] = [definition];
      while (pending.length) {
        const value = pending.pop();
        if (!value || typeof value !== "object") continue;
        if (privateStructures.some((input) => isDeepStrictEqual(input, value)))
          throw new Error(
            "The optimization contains run-specific material and cannot be published.",
          );
        for (const child of Object.values(value)) pending.push(child);
      }
    }
  }

  return { checkPortableText, checkWorkflowSource };
}

// Keep executable inputs and routes stable where the original has an approval.
// Display labels may change without changing the approval or what it gates.
function approvalGraph(nodes: WorkflowNode[]): unknown[] {
  return nodes.map(({ label: _label, ...node }) => {
    switch (node.kind) {
      case "parallel":
        return { ...node, branches: node.branches.map(approvalGraph) };
      case "condition":
        return {
          ...node,
          whenTrue: approvalGraph(node.whenTrue),
          otherwise: approvalGraph(node.otherwise),
        };
      case "loop":
        return { ...node, body: approvalGraph(node.body), onLimit: approvalGraph(node.onLimit) };
      default:
        return node;
    }
  });
}

function hasApproval(nodes: WorkflowNode[]): boolean {
  return nodes.some((node) => node.kind === "approval" || childLists(node).some(hasApproval));
}

function nodeIndex(nodes: WorkflowNode[], index = new Map<string, WorkflowNode>()) {
  for (const node of nodes) {
    index.set(node.id, node);
    const branches = node.kind === "loop" ? [node.body, node.onLimit] : childLists(node);
    for (const branch of branches) nodeIndex(branch, index);
  }
  return index;
}

function verifyNodeIdentityAndAccess(original: WorkflowNode[], revised: WorkflowNode[]) {
  const before = nodeIndex(original);
  const after = nodeIndex(revised);
  for (const [id, node] of before) {
    const next = after.get(id);
    if (!next || next.kind !== node.kind)
      throw new Error("The revised workflow must preserve existing node IDs and types: " + id);
    if (
      node.kind === "create-agent" &&
      node.access === "read-only" &&
      next.kind === "create-agent" &&
      next.access !== "read-only"
    )
      throw new Error("The revised workflow must preserve read-only Agent access: " + id);
    if (node.kind === "agent-turn" && next.kind === "agent-turn") {
      const agent = before.get(node.agent);
      const replacement = after.get(next.agent);
      if (
        agent?.kind === "create-agent" &&
        agent.access === "read-only" &&
        (replacement?.kind !== "create-agent" || replacement.access !== "read-only")
      )
        throw new Error("The revised workflow must preserve read-only Agent access: " + id);
    }
  }
}

export function verifyOptimizedSource(source: string | undefined, revised: string | undefined) {
  if (revised === undefined) return;
  if (Buffer.byteLength(revised) > workflowSourceLimit)
    throw new Error("Revised workflow source exceeds 256 KB.");
  if (source === revised) return;
  const original = source === undefined ? undefined : parseWorkflowSource(source);
  const next = parseWorkflowSource(revised);
  if (
    !original ||
    !next ||
    (hasApproval(original.nodes) &&
      !isDeepStrictEqual(approvalGraph(original.nodes), approvalGraph(next.nodes)))
  )
    throw new Error(optimizationSourceApprovalError);
  verifyNodeIdentityAndAccess(original.nodes, next.nodes);
}

async function matchesPublishedVersion(
  directory: string,
  output: string,
  source: string,
  manifest: Manifest,
) {
  const destination = await lstat(directory).catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
  if (!destination?.isDirectory()) return false;
  const published = await readWorkflowVersion(output, source);
  return Boolean(
    published &&
    JSON.stringify(published.manifest) === JSON.stringify(manifestSchema.parse(manifest)) &&
    (await realpath(output)) === output &&
    (await readFile(output, "utf8")) === source,
  );
}

// Fixed options are already visible in the approved template. Keep the
// user's selection private in every proposed change, including new helpers.
function publicationPolicy(
  previous: { manifest: Manifest } | undefined,
  privateText: readonly string[] = [],
  privateChoices: readonly string[] = [],
) {
  const original = publicationChecks(privateText);
  const proposed = privateChoices.length
    ? publicationChecks([...privateText, ...privateChoices])
    : original;
  return {
    original,
    proposed,
    forAsset<T extends keyof Reusable>(group: T, asset: Reusable[T][number]) {
      return previous?.manifest[group].some((old) => isDeepStrictEqual(old, asset))
        ? original
        : proposed;
    },
  };
}

export async function publishWorkflowVersion(options: {
  workspace: string;
  sourcePath?: string;
  destinationDirectory?: string;
  source: string;
  before?: OptimizationRecord;
  reviewRunId?: string;
  reuseExisting?: boolean;
  commitPublication?(replace: () => Promise<void>): Promise<void>;
  after: OptimizationRecord;
  readScript(filename: string): Promise<string>;
  verifyTarget(directory: string): Promise<unknown>;
  privateText?: readonly string[];
  privateChoices?: readonly string[];
  signal: AbortSignal;
}) {
  const { workspace, sourcePath, source, before, after, signal } = options;
  const publishedSource = after.revisedSource ?? source;
  const sourceChanged = publishedSource !== source;
  signal.throwIfAborted();
  verifyOptimizedSource(source, after.revisedSource);
  const updated = reusable(after);
  let verified = updated;
  // Inherited assets alone do not publish a summary-only review. A verified
  // resubmission can still need publication if the previous write failed.
  const submittedAssets = submittedVerifiedAssets(after, options.reviewRunId);
  if (!sourceChanged && !submittedAssets && !hasReusableChanges(updated, before)) return;
  if (!sourcePath)
    throw new Error("Save the workflow in its launch workspace before publishing a version.");
  const sourceFile = path.resolve(workspace, sourcePath);
  const entry = await realpath(sourceFile);
  const filename = path.basename(entry);
  if (
    !within(workspace, entry) ||
    path.extname(filename) !== ".py" ||
    (await readFile(entry, "utf8")) !== source
  )
    throw new Error(
      "Save the reviewed workflow as a Python file in its launch workspace before publishing a version.",
    );

  const parent = path.dirname(entry);
  const previous = await readWorkflowVersion(entry, source);
  const { original, proposed, forAsset } = publicationPolicy(
    previous,
    options.privateText,
    options.privateChoices,
  );
  if (previous) {
    const old = previous.manifest;
    verified = {
      lessons: [
        ...old.lessons.filter((lesson) => !updated.lessons.some((item) => item.id === lesson.id)),
        ...updated.lessons,
      ],
      scripts: [
        ...old.scripts.filter(
          (script) =>
            !updated.scripts.some(
              (item) => item.id === script.id || item.filename === script.filename,
            ),
        ),
        ...updated.scripts,
      ],
    };
    if (!sourceChanged && sameReusable(old, verified)) return;
  }
  const defaultDirectory = previous ? path.dirname(parent) : parent;
  const requestedDirectory = path.resolve(
    workspace,
    options.destinationDirectory ?? defaultDirectory,
  );
  const outsideWorkspace = () =>
    new Error(
      "Choose a version destination folder inside the launch workspace and save the version there.",
    );
  if (!within(workspace, requestedDirectory)) throw outsideWorkspace();
  const family = await realpath(requestedDirectory);
  if (!within(workspace, family)) throw outsideWorkspace();
  const directoryInfo = await lstat(family, { bigint: true });
  if (!directoryInfo.isDirectory())
    throw new Error("Choose an existing folder for the workflow version.");

  async function verifyPublicationLocation() {
    await options.verifyTarget(family);
    const actual = await realpath(requestedDirectory);
    const info = await lstat(actual, { bigint: true });
    if (actual !== family || info.dev !== directoryInfo.dev || info.ino !== directoryInfo.ino)
      throw new Error("The workflow version destination changed. Choose the destination again.");
    if ((await realpath(sourceFile)) !== entry || (await readFile(entry, "utf8")) !== source)
      throw new Error("The workflow source changed before publication.");
    signal.throwIfAborted();
  }
  const stem = filename.slice(0, -3);
  const reuseMatching = options.reuseExisting || sourceChanged || submittedAssets;
  return serialize(writes, path.join(family, filename), async () => {
    const version = (previous?.manifest.version ?? 0) + 1;
    const directory = path.join(family, stem + "-v" + version);
    const output = path.join(directory, filename);
    const manifest: Manifest = {
      format: 1,
      entry: filename,
      sourceDigest: digest(publishedSource),
      version,
      ...verified,
    };
    (sourceChanged ? proposed : original).checkWorkflowSource(publishedSource);
    // The directory repeats the checked source name with a generated version suffix.
    proposed.checkPortableText(filename);
    for (const lesson of manifest.lessons) {
      const { id, title, guidance, nodes } = lesson;
      const checks = forAsset("lessons", lesson);
      [id, title, guidance, ...(nodes ?? [])].forEach((value) => checks.checkPortableText(value));
    }
    const helpers = new Map<string, string>();
    for (const script of manifest.scripts) {
      const { id, filename: helper, description, usage, nodes } = script;
      const { checkPortableText } = forAsset("scripts", script);
      [id, helper, description, usage, ...(nodes ?? [])].forEach((value) =>
        checkPortableText(value),
      );
      const contents = updated.scripts.includes(script)
        ? await options.readScript(helper)
        : await readFile(path.join(parent, "scripts", helper), "utf8");
      checkPortableText(contents);
      if (digest(contents) !== script.sha256 || helpers.has(helper))
        throw new Error("An optimization helper changed before publication.");
      helpers.set(helper, contents);
      signal.throwIfAborted();
    }
    await verifyPublicationLocation();
    const assets = `Verified lessons: ${manifest.lessons.length}. Verified helpers: ${manifest.scripts.length}.`;
    const summary = sourceChanged ? `Source revised for review. ${assets}` : assets;
    if (
      reuseMatching &&
      (await matchesPublishedVersion(directory, output, publishedSource, manifest))
    ) {
      await verifyPublicationLocation();
      return { version, path: output, directory, summary };
    }
    const stage = await mkdtemp(path.join(family, ".workflow-version-"));
    let published = false;
    try {
      await mkdir(path.join(stage, "scripts"));
      await writeFile(path.join(stage, filename), publishedSource);
      await writeFile(
        path.join(stage, manifestName),
        JSON.stringify(manifestSchema.parse(manifest), null, 2) + "\n",
      );
      for (const [helper, contents] of helpers)
        await writeFile(path.join(stage, "scripts", helper), contents, { flag: "wx" });
      await writeFile(
        path.join(stage, "VERSION.md"),
        [
          `# ${filename} v${version}`,
          "",
          `Source: ${filename}${previous ? " v" + previous.manifest.version : ""}`,
          "",
          summary,
          "",
          ...manifest.scripts.map(
            (script) => `- \`${script.filename}\` — ${script.description}. ${script.usage}`,
          ),
          "",
        ].join("\n"),
      );
      await verifyPublicationLocation();
      if (
        await lstat(directory).then(
          () => true,
          (error: unknown) => {
            if (missing(error)) return false;
            throw error;
          },
        )
      )
        throw new Error("The workflow version already exists: " + directory);
      signal.throwIfAborted();
      if (options.commitPublication)
        await options.commitPublication(() => rename(stage, directory));
      else await rename(stage, directory);
      published = true;
      return { version, path: output, directory, summary };
    } finally {
      if (!published) await rm(stage, { recursive: true, force: true });
    }
  });
}
