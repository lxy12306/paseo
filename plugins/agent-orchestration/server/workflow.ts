import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { Ajv, type ValidateFunction } from "ajv";
import { execCommand, spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { PaseoAgentHandle } from "@getpaseo/client";
import { z } from "zod";
import { placement, type Member, type Run } from "../shared/contracts.js";
import { errorText, type Execution } from "./execution.js";
import { pythonRuntime } from "./python-runtime.js";
import { readJson } from "./planning.js";

const sourceLimit = 256_000;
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

async function projectFile(cwd: string, name: string, write: boolean) {
  const root = await realpath(cwd);
  const file = path.resolve(root, name);
  if (path.extname(file) !== ".py") throw new Error("Choose a Python .py file.");
  const inside = (candidate: string) => {
    const relative = path.relative(root, candidate);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
      throw new Error("Choose a script inside this workspace.");
    return candidate;
  };
  inside(file);
  if (!write) return inside(await realpath(file));
  let dir = root;
  for (const part of path.relative(root, path.dirname(file)).split(path.sep).filter(Boolean)) {
    const next = path.join(dir, part);
    await mkdir(next, { recursive: true });
    dir = inside(await realpath(next));
  }
  return path.join(dir, path.basename(file));
}

export async function readScript(cwd: string, name: string) {
  const handle = await open(await projectFile(cwd, name, false), "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > sourceLimit)
      throw new Error("Choose a Python file under 256 KB.");
    const script = await handle.readFile("utf8");
    if (!script.trim() || Buffer.byteLength(script) > sourceLimit)
      throw new Error("Invalid workflow script.");
    return script;
  } finally {
    await handle.close();
  }
}

export async function saveScript(cwd: string, name: string, source: string) {
  const file = await projectFile(cwd, name, true);
  const temp = path.join(path.dirname(file), ".workflow-" + randomUUID());
  await writeFile(temp, source, { flag: "wx", mode: 0o600 });
  try {
    await link(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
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
      reply({
        source,
        filename: run.path || "<workflow>",
        history,
        args: this.args,
        workspaces: [parent.cwd],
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
      await Promise.allSettled(this.events);
      this.validator.removeSchema();
    }
  }

  private cancelCall(id: number) {
    const call = this.calls.get(id);
    if (!call || call.canceled) return;
    call.canceled = true;
    call.worker.member.status = "canceled";
    void call.worker.handle.then((h) => h.archive()).catch(() => {});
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
      const reply = await ctx.turn(
        handle,
        instruction + "\n\n" + input.prompt,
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
      member.result = { summary: typeof value === "string" ? value : JSON.stringify(value) };
      entry.status = "done";
      entry.summary = member.result.summary;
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
