import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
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
import { readVersionManifest } from "./workflow-version.js";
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
