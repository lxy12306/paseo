import { Command } from "commander";
import { z } from "zod";
import type { CommandOptions } from "../output/index.js";
import { resolveAgentEntry } from "../utils/agent-directory.js";
import { connectToDaemon } from "../utils/client.js";
import { addJsonAndDaemonHostOptions, withGlobalOptions } from "../utils/command-options.js";
import { waitForStop } from "../utils/wait-for-stop.js";

const plugin = "agent-orchestration";
// The CLI and plugin ship independently. Keep unrecognized plugin fields in JSON output.
const view = z.object({
  run: z
    .looseObject({
      id: z.string(),
      mode: z.enum(["swarm", "workflow"]),
      request: z.string(),
      status: z.string(),
      digest: z.string().optional(),
      script: z.string().optional(),
      args: z.record(z.string(), z.json()).optional(),
      error: z.string().optional(),
      summary: z.string().optional(),
      members: z.array(
        z.looseObject({ id: z.string(), status: z.string(), model: z.string().optional() }),
      ),
      posts: z.array(
        z.looseObject({ from: z.string(), to: z.string().optional(), text: z.string() }),
      ),
      phases: z.array(z.string()).optional(),
      logs: z.array(z.object({ phase: z.number(), text: z.string() })).optional(),
      turns: z
        .array(z.looseObject({ role: z.string(), phase: z.number(), status: z.string() }))
        .optional(),
    })
    .nullable(),
});
type Snapshot = z.infer<typeof view>["run"];
interface Options extends CommandOptions {
  json?: boolean;
  follow?: boolean;
  stop?: boolean;
  approve?: string;
  save?: string;
  post?: string;
  to?: string;
  args?: string;
  remember?: string;
}

function display(run: Snapshot, json?: boolean) {
  if (json) {
    console.log(JSON.stringify(run));
    return;
  }
  if (!run) {
    console.log("No current run.");
    return;
  }
  const lines = [run.mode + " · " + run.status, run.request];
  if (run.args) lines.push("Arguments · " + JSON.stringify(run.args));
  if (run.script && run.status === "approval")
    lines.push(run.script, "Approve this version with --approve " + run.digest);
  lines.push(...run.members.map((m) => [m.id, m.status, m.model].filter(Boolean).join(" · ")));
  lines.push(...run.posts.map((p) => p.from + (p.to ? " → @" + p.to : "") + "  " + p.text));
  for (const [phase, name] of (run.phases ?? []).entries()) {
    lines.push(
      name,
      ...(run.turns ?? [])
        .filter((t) => t.phase === phase)
        .map((t) => "  " + t.role + " · " + t.status),
    );
  }
  lines.push(
    ...(run.logs ?? []).map(
      (e) => (run.phases?.[e.phase] ? "[" + run.phases[e.phase] + "] " : "") + e.text,
    ),
  );
  if (run.summary || run.error) lines.push(run.error ?? run.summary!);
  console.log(lines.join("\n"));
}

function checkOptions(request: string, options: Options) {
  if (
    [
      Boolean(request),
      Boolean(options.post),
      Boolean(options.stop),
      Boolean(options.approve),
      Boolean(options.save),
    ].filter(Boolean).length > 1
  )
    throw new Error("Choose one action per invocation.");
  if (options.to && !options.post) throw new Error("--to requires --post.");
  if (options.remember && !options.approve) throw new Error("--remember requires --approve.");
  if (options.args && !request) throw new Error("--args requires a task or a script.");
}

export function orchestrationCommand(mode: "swarm" | "workflow") {
  const cmd = addJsonAndDaemonHostOptions(new Command(mode === "swarm" ? "swarm" : "run-workflow"))
    .description(
      mode === "swarm"
        ? "Coordinate a live team in a Paseo conversation"
        : "Generate, approve or rerun a Python workflow",
    )
    .argument("<agent>", "Coordinator conversation ID or name")
    .argument("[task...]", "Task description or project Python path; omit to show the current run")
    .option("-f, --follow", "Follow the live board or workflow until it finishes")
    .option("--stop", "Stop the current run");
  if (mode === "swarm")
    cmd
      .option("--post <message>", "Post on the shared board")
      .option("--to <recipient>", "Address a member, group or all");
  else
    cmd
      .option("--approve <sha256>", "Execute the reviewed script with this digest")
      .option(
        "--remember <scope>",
        "Remember this exact script approval for the conversation or workspace",
      )
      .option("--save <path>", "Save a new Python file in the project")
      .option("--args <json>", "Supply an object of script arguments");
  return cmd.action(
    withGlobalOptions(async (id: string, words: string[], options: Options) => {
      const client = await connectToDaemon({ target: options.daemonTarget });
      try {
        const agent = await resolveAgentEntry(client, id);
        if (!agent) throw new Error("Agent not found: " + id);
        const call = (method: string, args = {}) =>
          client.invokePluginRpc(plugin, "orchestration." + method, { agentId: agent.id, ...args });
        const inspect = async () => view.parse(await call("inspect")).run;
        const request = words.join(" ");
        checkOptions(request, options);
        if (request && !(mode === "swarm" && request === "board")) {
          const args = options.args
            ? z.record(z.string(), z.json()).parse(JSON.parse(options.args))
            : undefined;
          await call("launch", { mode, request, args });
        } else if (options.post || options.stop || options.approve || options.save) {
          const run = await inspect();
          if (run?.mode !== mode) throw new Error("No current " + mode + " run.");
          const runId = run.id;
          if (options.post) await call("post", { runId, text: options.post, to: options.to });
          if (options.stop) await call("cancel", { runId });
          if (options.approve)
            await call("approve", { runId, digest: options.approve, remember: options.remember });
          if (options.save) await call("save", { runId, digest: run.digest, path: options.save });
        }
        if (!options.follow) {
          display(await inspect(), options.json);
          return;
        }
        const end = new AbortController();
        const sub = client.observePluginRpc(plugin, "orchestration.observe", { agentId: agent.id });
        let failure: unknown;
        try {
          sub.subscribe({
            snapshot() {},
            update(message) {
              if (message.type !== "plugin.rpc.event") return;
              const run = view.parse(message.payload.event).run;
              if (process.stdout.isTTY && !options.json) process.stdout.write("\u001b[2J\u001b[H");
              display(run, options.json);
              if (!run || ["done", "failed", "canceled"].includes(run.status)) end.abort();
            },
            error(error) {
              failure = error;
              end.abort();
            },
          });
          await sub.ready;
          await waitForStop({ signal: end.signal, client });
          if (failure) throw failure;
        } finally {
          await sub.release();
        }
      } finally {
        await client.close();
      }
    }),
  );
}
