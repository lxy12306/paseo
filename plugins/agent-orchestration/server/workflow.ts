import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { Ajv, type ValidateFunction } from "ajv";
import { execCommand, spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { PaseoAgentHandle } from "@getpaseo/client";
import { z } from "zod";
import { placement, type Member, type Run } from "../shared/contracts.js";
import { errorText, memberSummary, type Execution } from "./execution.js";
import { pythonRuntime } from "./python-runtime.js";
import { readVersionManifest, readWorkflowVersion } from "./workflow-version.js";
import { readJson } from "./planning.js";

import { workflowSourceLimit } from "./workflow-source-limit.js";

async function findPython(signal: AbortSignal) {
  const configured = process.env.PASEO_WORKFLOW_PYTHON || process.env.ANTIGRAVITY_PYTHON;
  const commands = configured
    ? [[configured]]
    : [["python3"], ["python"], ...(process.platform === "win32" ? [["py", "-3"]] : [])];
  for (const [command, ...args] of commands) {
    try {
      await execCommand(
        command,
        [...args, "-c", "import sys; sys.exit(sys.version_info < (3, 8))"],
        { signal, timeout: 5000 },
      );
      return { command, args };
    } catch {
      signal.throwIfAborted();
    }
  }
  throw new Error(
    "Python 3.8 or later is required on the daemon host. Set PASEO_WORKFLOW_PYTHON to a working interpreter.",
  );
}
const turnRequest = z.object({
  op: z.literal("turn"),
  id: z.number().int(),
  key: z.number().int(),
  phase: z.number().int(),
  role: z.string().min(1),
  prompt: z.string().min(1),
  schema: z.record(z.string(), z.unknown()).nullable(),
  model: z.string(),
  workspace: placement,
  type_name: z.string(),
});

export function scriptDigest(script: string) {
  return createHash("sha256").update(script).digest("hex");
}

function pathInside(root: string, candidate: string, location: string) {
  const relative = path.relative(root, candidate);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
    throw new Error("Choose a path inside " + location + ".");
  return candidate;
}

async function projectFile(cwd: string, name: string, write: boolean, location = "this workspace") {
  const root = await realpath(cwd);
  const file = pathInside(root, path.resolve(root, name), location);
  if (path.extname(file) !== ".py") throw new Error("Choose a Python .py file.");
  if (!write) return pathInside(root, await realpath(file), location);
  let dir = root;
  for (const part of path.relative(root, path.dirname(file)).split(path.sep).filter(Boolean)) {
    const next = path.join(dir, part);
    await mkdir(next, { recursive: true });
    dir = pathInside(root, await realpath(next), location);
  }
  return path.join(dir, path.basename(file));
}

async function workflowFolder(cwd: string, sourceDirectory?: string) {
  if (sourceDirectory === undefined) return realpath(cwd);
  const selected = sourceDirectory.replace(/^~(?=$|[/\\])/, () => homedir());
  if (!path.isAbsolute(selected))
    throw new Error("Enter an absolute folder path on this Paseo host.");
  const root = await realpath(selected);
  if (!(await stat(root)).isDirectory())
    throw new Error("Choose a folder that contains your workflows.");
  return root;
}

export async function workflowFiles(cwd: string, directory: string, sourceDirectory?: string) {
  const root = await workflowFolder(cwd, sourceDirectory);
  const location = sourceDirectory === undefined ? "this workspace" : "the selected folder";
  const candidate = pathInside(root, path.resolve(root, directory), location);
  const folder = pathInside(root, await realpath(candidate), location);
  const relative = (target: string) => path.relative(root, target).split(path.sep).join("/");
  const version = await readVersionManifest(folder);
  const helpers =
    path.basename(folder) === "scripts"
      ? (await readVersionManifest(path.dirname(folder)))?.scripts.map(({ filename }) => filename)
      : undefined;
  const children = await readdir(folder, { withFileTypes: true });
  const aliases = new Set<string>();
  // Show only relative version links to a real sibling directory, never arbitrary symlinks.
  for (const child of children) {
    if (!child.isSymbolicLink() || !child.name.endsWith("-last")) continue;
    const target = await readlink(path.join(folder, child.name)).catch(() => undefined);
    const prefix = child.name.slice(0, -4) + "v";
    if (
      target?.startsWith(prefix) &&
      /^[1-9]\d*$/.test(target.slice(prefix.length)) &&
      children.some((entry) => entry.isDirectory() && entry.name === target)
    )
      aliases.add(child.name);
  }
  const entries = children.flatMap<{
    kind: "folder" | "file";
    workflowRole?: "entry" | "helper";
    name: string;
    path: string;
  }>((entry) => {
    if (entry.name.startsWith(".workflow-version-")) return [];
    const file = { name: entry.name, path: relative(path.join(folder, entry.name)) };
    if (entry.isDirectory() || aliases.has(entry.name))
      return [{ kind: "folder" as const, ...file }];
    if (entry.isFile() && helpers?.includes(entry.name))
      return [{ kind: "file", workflowRole: "helper", ...file }];
    if (entry.isFile() && entry.name === version?.entry)
      return [{ kind: "file", workflowRole: "entry", ...file }];
    if (entry.isFile() && path.extname(entry.name) === ".py")
      return [{ kind: "file" as const, ...file }];
    return [];
  });
  entries.sort(
    (a, b) =>
      b.kind.localeCompare(a.kind) || a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
  const rootParent = path.dirname(root);
  return {
    directory: relative(folder),
    ...(sourceDirectory === undefined ? {} : { sourceDirectory: root }),
    parent: folder === root ? undefined : relative(path.dirname(folder)),
    ...(folder === root && rootParent !== root ? { rootParent } : {}),
    entries,
  };
}

export async function readWorkflowSourceFile(
  cwd: string,
  name: string,
  sourceDirectory?: string,
  directory?: string,
) {
  const root = await workflowFolder(cwd, sourceDirectory);
  const requested = directory && !path.isAbsolute(name) ? path.join(directory, name) : name;
  const location = sourceDirectory === undefined ? "this workspace" : "the selected folder";
  const file = await projectFile(root, requested, false, location);
  return {
    // Pin the file and optimization context to the same version even if -last moves later.
    path:
      sourceDirectory !== undefined || path.isAbsolute(requested)
        ? file
        : path.relative(root, file).split(path.sep).join("/"),
    script: await readPythonFile(file),
  };
}

async function readPythonFile(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const fileInfo = await handle.stat();
    if (!fileInfo.isFile() || fileInfo.size > workflowSourceLimit)
      throw new Error("Choose a Python file under 256 KB.");
    const script = await handle.readFile("utf8");
    if (!script.trim() || Buffer.byteLength(script) > workflowSourceLimit)
      throw new Error("Invalid workflow script.");
    return script;
  } finally {
    await handle.close();
  }
}

export async function saveScript(
  cwd: string,
  name: string,
  source: string,
  destinationDirectory?: string,
) {
  const root = await workflowFolder(cwd, destinationDirectory);
  const location = destinationDirectory === undefined ? "this workspace" : "the selected folder";
  const file = await projectFile(root, name, true, location);
  const temp = path.join(path.dirname(file), ".workflow-" + randomUUID());
  await writeFile(temp, source, { flag: "wx", mode: 0o600 });
  try {
    await link(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
  return destinationDirectory === undefined ? name : file;
}

interface Worker {
  member: Member;
  handle: Promise<PaseoAgentHandle>;
}
interface Call {
  worker: Worker;
  validate: ValidateFunction;
  submitted?: { value: unknown };
  canceled: boolean;
}

export class PythonWorkflow {
  private readonly workers = new Map<number, Worker>();
  private readonly calls = new Map<number, Call>();
  private readonly validator = new Ajv({ strict: false, allErrors: true, addUsedSchema: false });
  private readonly events = new Set<Promise<void>>();
  private readonly archives = new Set<Promise<void>>();
  private readonly history: Promise<unknown[]>;
  private stderr = "";

  constructor(
    private readonly ctx: Execution,
    private args: Record<string, unknown> = {},
  ) {
    this.history = ctx.history();
    void this.history.catch(() => {});
  }

  setArgs(args: Record<string, unknown>) {
    this.args = args;
  }

  finish(agentId: string, value: unknown) {
    const call = [...this.calls.values()].find(
      (c) => c.worker.member.agentId === agentId && !c.canceled,
    );
    if (!call) throw new Error("No workflow turn is waiting for this agent.");
    if (!call.validate(value)) throw new Error(this.validator.errorsText(call.validate.errors));
    call.submitted = { value };
  }

  async execute() {
    const { run, parent, signal } = this.ctx;
    const source = run.script!;
    const history = await this.history;
    signal.throwIfAborted();
    const python = await findPython(signal);
    const child = spawnProcess(python.command, [...python.args, "-u", "-c", pythonRuntime], {
      cwd: parent.cwd,
      stdio: "pipe",
    });
    const close = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    // Keep writes racing with a child's exit from becoming unhandled stream errors.
    child.stdin.on("error", () => {});
    const stop = () => {
      void terminateProcess(child).catch(() => {});
    };
    signal.addEventListener("abort", stop, { once: true });
    let done = false;
    let failure: string | undefined;
    let protocolError: unknown;
    const lines = createInterface({ input: child.stdout });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-12000);
    });
    const reply = (message: object) => {
      if (!child.stdin.destroyed && !child.stdin.writableEnded)
        child.stdin.write(JSON.stringify(message) + "\n");
    };
    lines.on("line", (line) => {
      if (protocolError || signal.aborted) return;
      try {
        const event = JSON.parse(line);
        if (event.op === "phase") {
          run.phases![event.index] = String(event.name);
          run.phase = event.index;
        } else if (event.op === "log") {
          run.logs!.push({ phase: event.phase, text: String(event.text) });
        } else if (event.op === "turn") {
          const input = turnRequest.parse(event);
          const job = this.turn(input).then(
            (value) => reply({ id: input.id, value }),
            (error: unknown) => reply({ id: input.id, error: errorText(error) }),
          );
          this.events.add(job);
          void job.finally(() => this.events.delete(job));
        } else if (event.op === "cancel") {
          this.cancelCall(event.id);
        } else if (event.op === "done") {
          done = true;
          child.stdin.end();
        } else if (event.op === "failed") {
          failure = String(event.error);
          child.stdin.end();
        } else {
          throw new Error("Unrecognized workflow event.");
        }
        this.ctx.publish();
      } catch (error) {
        protocolError = error;
        stop();
      }
    });
    try {
      const optimizationDirectory = this.ctx.optimizationDirectory;
      reply({
        source,
        filename: run.path || "<workflow>",
        history,
        args: this.args,
        workspaces: [parent.cwd],
        shared_directory: run.sharedDirectory,
        ...(optimizationDirectory ? { optimization_directory: optimizationDirectory } : {}),
        conversation: parent.id,
        step: history.length,
      });
      const code = await close;
      signal.throwIfAborted();
      if (protocolError) throw protocolError;
      if (code !== 0 || !done || failure) {
        const details = [failure, this.stderr.trim()].filter(Boolean).join("\n");
        throw new Error(details || `Python exited before finishing (${code}).`);
      }
    } finally {
      signal.removeEventListener("abort", stop);
      lines.close();
      for (const id of this.calls.keys()) this.cancelCall(id);
      await Promise.allSettled(this.archives);
      await Promise.allSettled(this.events);
      this.validator.removeSchema();
    }
  }

  private cancelCall(id: number) {
    const call = this.calls.get(id);
    if (!call || call.canceled) return;
    call.canceled = true;
    call.worker.member.status = "canceled";
    const archive = call.worker.handle
      .then((handle) => handle.archive())
      .then(() => undefined)
      .catch(() => undefined);
    this.archives.add(archive);
    void archive.finally(() => this.archives.delete(archive));
  }

  private async turn(input: z.infer<typeof turnRequest>) {
    const { ctx } = this;
    ctx.signal.throwIfAborted();
    const schema = input.schema ?? { type: "string" };
    const validate = this.validator.compile(schema);
    let worker = this.workers.get(input.key);
    if (!worker) {
      const member: Member = {
        id: input.role,
        phase: input.phase,
        status: "starting",
        model: input.model === "inherit" ? (ctx.parent.model ?? undefined) : input.model,
      };
      const handle = ctx.create(input.role, {
        key: String(input.key),
        model: input.model,
        workspace: input.workspace,
        type: input.type_name,
      });
      worker = { member, handle };
      this.workers.set(input.key, worker);
      ctx.run.members.push(member);
    }
    const call: Call = { worker, validate, canceled: false };
    this.calls.set(input.id, call);
    const { member } = worker;
    const entry: NonNullable<Run["turns"]>[number] = {
      key: input.id,
      role: member.id,
      phase: input.phase,
      status: "starting",
    };
    (ctx.run.turns ??= []).push(entry);
    member.phase = input.phase;
    member.status = "starting";
    ctx.publish();
    try {
      const handle = await worker.handle;
      if (call.canceled) throw new Error("This workflow turn was canceled.");
      member.agentId = handle.id;
      entry.agentId = handle.id;
      entry.status = "running";
      member.directory = handle.cwd ?? undefined;
      member.status = "running";
      ctx.publish();
      const instruction = `Return the result with workflow_finish using this JSON Schema: ${JSON.stringify(schema)}. If the tool is unavailable, reply with just the JSON value.`;
      const artifactInstruction = ctx.run.sharedDirectory
        ? "Workflow shared directory: " +
          ctx.run.sharedDirectory +
          ". Exchange metadata with workflow_read_artifact and workflow_write_artifact. Edit project code in your workspace.\n\n"
        : "";
      const optimization = ctx.run.autoOptimize
        ? ctx.optimizationContext?.({ role: input.role })
        : undefined;
      const optimizationInstruction = optimization ? optimization + "\n\n" : "";
      const reply = await ctx.turn(
        handle,
        artifactInstruction + instruction + "\n\n" + optimizationInstruction + input.prompt,
        member,
        () => call.submitted !== undefined,
      );
      if (call.canceled) throw new Error("This workflow turn was canceled.");
      let value: unknown;
      if (call.submitted) value = call.submitted.value;
      else {
        try {
          value = readJson(reply);
        } catch {
          value = reply;
        }
        if (!validate(value))
          throw new Error("Invalid workflow result: " + this.validator.errorsText(validate.errors));
      }
      member.status = "done";
      member.result = { summary: memberSummary(value) };
      entry.status = "done";
      entry.summary = typeof value === "string" ? value : JSON.stringify(value);
      return value;
    } catch (error) {
      member.status = call.canceled || ctx.signal.aborted ? "canceled" : "failed";
      member.error = errorText(error);
      entry.status = member.status;
      entry.summary = member.error;
      throw error;
    } finally {
      this.calls.delete(input.id);
      ctx.publish();
    }
  }
}

export interface ManagedWorkflowSource {
  root: string;
  path: string;
  resolvedPath: string;
  absolutePath: string;
  script: string;
  digest: string;
  versionDigest: string;
}

export function workflowTemplateKey(
  workspaceId: string,
  relativePath: string,
  sourceDirectory?: string,
) {
  return JSON.stringify([
    workspaceId,
    sourceDirectory ?? "",
    relativePath.split(path.sep).join("/"),
  ]);
}

function normalizeRelativePath(name: string, what = "workflow") {
  const value = name.replace(/\\/g, "/");
  if (!value || value.includes("\0") || value.startsWith("/") || /^[a-zA-Z]:/.test(value))
    throw new Error(`Choose a relative ${what} path inside this workspace.`);
  const segments = value.split("/").filter(Boolean);
  if (
    !segments.length ||
    segments.some((part) => part === "." || part === ".." || part.startsWith("."))
  )
    throw new Error(`Choose a relative ${what} path inside this workspace.`);
  return segments;
}

async function insideRoot(root: string, candidate: string) {
  const resolved = await realpath(candidate);
  return pathInside(root, resolved, "this workspace");
}

// Resolve an aliased sibling (`name-last` -> `name-vN`) without losing the
// logical path chain. Each segment is checked against its parent root.
async function resolveLogicalPath(root: string, segments: string[]) {
  let current = root;
  const logical: string[] = [];
  for (const segment of segments) {
    const candidate = path.join(current, segment);
    const info = await lstat(candidate).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT")
        throw new Error(`Workflow file not found: ${segments.join("/")}`);
      throw error;
    });
    if (info.isSymbolicLink()) {
      if (!segment.endsWith("-last"))
        throw new Error("Workflow symbolic links must use a -last alias to a sibling version.");
      const target = await readlink(candidate);
      const prefix = segment.slice(0, -4) + "v";
      if (
        target.includes("/") ||
        target.includes("\\") ||
        !target.startsWith(prefix) ||
        !/^[1-9]\d*$/.test(target.slice(prefix.length))
      )
        throw new Error("The -last alias must point at a sibling version directory.");
      const parent = path.dirname(candidate);
      const realTarget = await realpath(candidate).catch(() => undefined);
      if (!realTarget)
        throw new Error(`The workflow alias ${segment} points at a missing version.`);
      const expected = path.join(parent, target);
      if ((await realpath(expected).catch(() => undefined)) !== realTarget)
        throw new Error("The -last alias changed while it was resolved.");
      const infoTarget = await stat(realTarget);
      if (!infoTarget.isDirectory()) throw new Error("The -last alias must point at a directory.");
      pathInside(root, realTarget, "this workspace");
      current = candidate;
      logical.push(segment);
      continue;
    }
    pathInside(root, await realpath(candidate), "this workspace");
    current = candidate;
    logical.push(segment);
  }
  return { logical: logical.join("/"), candidate: current };
}

export async function resolveManagedWorkflow(
  cwd: string,
  name: string,
  sourceDirectory?: string,
): Promise<ManagedWorkflowSource> {
  const root = await workflowFolder(cwd, sourceDirectory);
  const segments = normalizeRelativePath(name);
  if (path.extname(segments.at(-1)!) !== ".py") throw new Error("Choose a Python .py file.");
  const { logical, candidate } = await resolveLogicalPath(root, segments);
  const info = await lstat(candidate);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("Choose a regular workflow file.");
  const absolutePath = await insideRoot(root, candidate);
  const script = await readPythonFile(absolutePath);
  const manifest = await readVersionManifest(path.dirname(absolutePath));
  if (manifest) {
    if (manifest.entry !== path.basename(absolutePath))
      throw new Error("This file is not the workflow entry declared by its version manifest.");
    const loaded = await readWorkflowVersion(absolutePath, script);
    if (!loaded?.manifest)
      throw new Error("The workflow version manifest does not match this source.");
  }
  const versionDigest = manifest
    ? createHash("sha256")
        .update(JSON.stringify([manifest.entry, manifest.version, manifest.sourceDigest]))
        .digest("hex")
    : scriptDigest(script);
  return {
    root,
    path: logical,
    resolvedPath: path.relative(root, absolutePath).split(path.sep).join("/"),
    absolutePath,
    script,
    digest: scriptDigest(script),
    versionDigest,
  };
}

export interface ManagedTemplate {
  name: string;
  path: string;
  resolvedPath: string;
  versionDigest: string;
  available: boolean;
  error?: string;
}

const unrelatedWorkflowDirectories = new Set([
  "node_modules",
  "dist",
  "build",
  "__pycache__",
  "venv",
  "coverage",
  "vendor",
]);

export async function listManagedWorkflows(cwd: string, sourceDirectory?: string) {
  const root = await workflowFolder(cwd, sourceDirectory);
  const templates: ManagedTemplate[] = [];
  const seen = new Set<string>();
  // eslint-disable-next-line complexity -- recursive directory listing validates aliases and helpers
  async function visit(folder: string, logical: string[], depth: number) {
    if (depth > 8) return;
    const children = await readdir(folder, { withFileTypes: true });
    const manifest = await readVersionManifest(folder);
    const helpers = new Set(manifest?.scripts.map(({ filename }) => filename) ?? []);
    const aliases = new Set<string>();
    for (const child of children) {
      if (!child.isSymbolicLink() || !child.name.endsWith("-last")) continue;
      const target = await readlink(path.join(folder, child.name)).catch(() => undefined);
      const prefix = child.name.slice(0, -4) + "v";
      if (target?.startsWith(prefix) && /^[1-9]\d*$/.test(target.slice(prefix.length))) {
        const resolved = await realpath(path.join(folder, child.name)).catch(() => undefined);
        const expected = await realpath(path.join(folder, target)).catch(() => undefined);
        if (!resolved || resolved !== expected) continue;
        try {
          pathInside(root, resolved, "this workspace");
        } catch {
          continue;
        }
        aliases.add(child.name);
      }
    }
    for (const child of children) {
      // Prune before descending or resolving any candidate in dependency/build trees.
      if (
        child.name.startsWith(".") ||
        child.name.startsWith(".workflow-version-") ||
        unrelatedWorkflowDirectories.has(child.name)
      )
        continue;
      const childLogical = [...logical, child.name];
      if (child.isDirectory() || aliases.has(child.name)) {
        // Only a version manifest's scripts folder contains helpers, not user templates.
        if (child.name === "scripts" && manifest) continue;
        await visit(path.join(folder, child.name), childLogical, depth + 1);
        continue;
      }
      if (!child.isFile() && !child.isSymbolicLink()) continue;
      if (path.extname(child.name) !== ".py" || helpers.has(child.name)) continue;
      if (manifest && manifest.entry !== child.name) continue;
      const logicalPath = childLogical.join("/");
      if (seen.has(logicalPath)) continue;
      seen.add(logicalPath);
      try {
        const resolved = await resolveManagedWorkflow(cwd, logicalPath, sourceDirectory);
        templates.push({
          name: path.basename(child.name, ".py"),
          path: logicalPath,
          resolvedPath: resolved.resolvedPath,
          versionDigest: resolved.versionDigest,
          available: true,
        });
      } catch (error) {
        templates.push({
          name: path.basename(child.name, ".py"),
          path: logicalPath,
          resolvedPath: logicalPath,
          versionDigest: "",
          available: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  await visit(root, [], 0);
  templates.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    return a.path.localeCompare(b.path, undefined, { numeric: true });
  });
  return templates;
}

export interface ManagedFileRequest {
  action: "copy" | "rename" | "delete";
  path: string;
  sourceDirectory?: string;
  targetPath?: string;
  confirmation?: string;
}

async function workspaceWriteRoot(cwd: string, sourceDirectory?: string) {
  const root = await realpath(cwd);
  if (sourceDirectory !== undefined && sourceDirectory !== "") {
    const selected = await workflowFolder(cwd, sourceDirectory);
    if (selected !== root) throw new Error("Workflow file actions are limited to this workspace.");
  }
  return root;
}

async function boundDirectoryReason(root: string, directory: string) {
  const realRoot = await realpath(root);
  let current = await realpath(directory).catch(() => undefined);
  if (!current) return undefined;
  while (true) {
    const relative = path.relative(realRoot, current);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
      break;
    const manifest = await lstat(path.join(current, "workflow-version.json")).catch(
      () => undefined,
    );
    if (manifest?.isFile())
      return `This workflow is bound to ${relative || "."}/workflow-version.json and cannot be changed safely.`;
    if (current !== realRoot) {
      const parent = path.dirname(current);
      const realCurrent = await realpath(current).catch(() => undefined);
      const siblings = await readdir(parent, { withFileTypes: true }).catch(() => []);
      for (const entry of siblings) {
        if (!entry.isSymbolicLink() || !entry.name.endsWith("-last")) continue;
        const target = await realpath(path.join(parent, entry.name)).catch(() => undefined);
        if (realCurrent && target === realCurrent)
          return `This workflow is referenced by alias ${entry.name} and cannot be changed safely.`;
      }
    }
    if (current === realRoot) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

async function nearestExistingDirectory(file: string) {
  let directory = path.dirname(file);
  while (directory !== path.dirname(directory)) {
    if (await lstat(directory).catch(() => undefined)) return directory;
    directory = path.dirname(directory);
  }
  return directory;
}

async function ensureBindableTarget(root: string, absolute: string) {
  const directory = await nearestExistingDirectory(absolute);
  const reason = await boundDirectoryReason(root, directory);
  if (reason) throw new Error("Choose a target outside versioned workflow bindings. " + reason);
}

async function managedFileInfo(cwd: string, name: string) {
  const segments = normalizeRelativePath(name);
  if (segments.some((segment) => segment.endsWith("-last")))
    throw new Error("Choose the resolved workflow version instead of its alias.");
  const source = await resolveManagedWorkflow(cwd, name);
  const info = await lstat(source.absolutePath, { bigint: true });
  if (!info.isFile()) throw new Error("Choose a regular workflow file.");
  return { source, segments, identity: `${info.dev}:${info.ino}` };
}

function fileConfirmation(
  action: ManagedFileRequest["action"],
  source: ManagedWorkflowSource,
  identity: string,
  targetPath?: string,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        action,
        source.path,
        source.resolvedPath,
        source.digest,
        identity,
        targetPath ?? null,
      ]),
    )
    .digest("hex");
}

async function targetWithinRoot(root: string, targetPath: string) {
  const segments = normalizeRelativePath(targetPath, "target");
  if (segments.some((segment) => segment.endsWith("-last")))
    throw new Error("Choose a resolved target outside workflow aliases.");
  if (path.extname(segments.at(-1)!) !== ".py") throw new Error("Choose a Python .py target file.");
  const relative = segments.join("/");
  const absolute = pathInside(root, path.resolve(root, relative), "this workspace");
  // Validate the nearest existing ancestor so a symlinked folder cannot escape.
  let parent = path.dirname(absolute);
  while (!(await lstat(parent).catch(() => undefined))) {
    const next = path.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  const realParent = await realpath(parent);
  pathInside(root, realParent, "this workspace");
  pathInside(root, path.resolve(realParent, path.relative(parent, absolute)), "this workspace");
  return { relative, absolute };
}

export async function previewManagedFileAction(cwd: string, request: ManagedFileRequest) {
  await workspaceWriteRoot(cwd, request.sourceDirectory);
  const { source, identity } = await managedFileInfo(cwd, request.path);
  if (request.action !== "copy") {
    const binding = await boundDirectoryReason(source.root, path.dirname(source.absolutePath));
    if (binding)
      throw new Error(
        "This workflow is bound to a version manifest or alias and cannot be renamed or deleted. " +
          binding,
      );
  }
  let impact = "Renames this template inside this workspace. Runs and drafts keep their identity.";
  if (request.action === "delete")
    impact =
      "Only this workflow template is removed. Runs, drafts and shared files keep their history.";
  else if (request.action === "copy")
    impact = "Creates an independent copy inside this workspace. The original stays unchanged.";
  const base = {
    action: request.action,
    path: source.path,
    name: path.basename(source.path),
    preservesHistory: true,
    impact,
  } as const;
  if (request.action === "copy" || request.action === "rename") {
    if (!request.targetPath) return { ...base, error: "Enter a target workflow path." };
    const target = await targetWithinRoot(source.root, request.targetPath);
    await ensureBindableTarget(source.root, target.absolute);
    const exists = Boolean(await lstat(target.absolute).catch(() => undefined));
    return {
      ...base,
      targetPath: target.relative,
      conflict: exists || undefined,
      error: exists ? "A workflow already exists at that path." : undefined,
      confirmation: fileConfirmation(request.action, source, identity, target.relative),
    };
  }
  return { ...base, confirmation: fileConfirmation("delete", source, identity) };
}

const fileActionQueue = new Map<string, Promise<unknown>>();

export async function applyManagedFileAction(cwd: string, request: ManagedFileRequest) {
  const root = await workspaceWriteRoot(cwd, request.sourceDirectory);
  const key = root;
  const previous = fileActionQueue.get(key) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(async () => {
      const { source, identity } = await managedFileInfo(cwd, request.path);
      if (request.action !== "copy") {
        const binding = await boundDirectoryReason(source.root, path.dirname(source.absolutePath));
        if (binding)
          throw new Error(
            "This workflow is bound to a version manifest or alias and cannot be renamed or deleted. " +
              binding,
          );
      }
      if (request.action === "delete") {
        const expected = fileConfirmation("delete", source, identity);
        if (!request.confirmation || request.confirmation !== expected)
          throw new Error("The workflow changed before deletion. Review it again to confirm.");
        await rm(source.absolutePath);
        return { path: source.path, previousPath: source.path };
      }
      if (!request.targetPath) throw new Error("Enter a target workflow path.");
      const target = await targetWithinRoot(root, request.targetPath);
      await ensureBindableTarget(source.root, target.absolute);
      if (target.relative === source.resolvedPath || target.relative === source.path)
        throw new Error("Choose a different target path.");
      const expected = fileConfirmation(request.action, source, identity, target.relative);
      if (request.confirmation && request.confirmation !== expected)
        throw new Error("The workflow changed before saving. Review it again to confirm.");
      await mkdir(path.dirname(target.absolute), { recursive: true, mode: 0o700 });
      const temp = path.join(path.dirname(target.absolute), ".workflow-" + randomUUID());
      if (request.action === "copy") {
        await writeFile(temp, source.script, { flag: "wx", mode: 0o600 });
        try {
          await link(temp, target.absolute);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST")
            throw new Error("A workflow already exists at that path.", { cause: error });
          throw error;
        } finally {
          await rm(temp, { force: true });
        }
        return { path: target.relative, previousPath: source.path };
      }
      await link(source.absolutePath, target.absolute).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          throw new Error("A workflow already exists at that path.", { cause: error });
        throw error;
      });
      try {
        await rm(source.absolutePath);
      } catch (error) {
        await rm(target.absolute, { force: true });
        throw error;
      }
      return { path: target.relative, previousPath: source.path };
    });
  fileActionQueue.set(key, run);
  try {
    return await run;
  } finally {
    if (fileActionQueue.get(key) === run) fileActionQueue.delete(key);
  }
}
