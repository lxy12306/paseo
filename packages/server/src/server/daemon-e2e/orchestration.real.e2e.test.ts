import { createPaseoApi } from "@getpaseo/client";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pino from "pino";
import { expect, test } from "vitest";
import {
  approve,
  inspect,
  launch,
  type Run,
} from "../../../../../plugins/agent-orchestration/shared/contracts.js";
import { CodexAppServerAgentClient } from "../agent/providers/codex-app-server-agent.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const plugin = "agent-orchestration";
const directory = fileURLToPath(
  new URL("../../../../../plugins/agent-orchestration", import.meta.url),
);

async function withCodex(
  testRun: (host: { client: DaemonClient; cwd: string; agentId: string }) => Promise<void>,
  { mcpEnabled = true } = {},
) {
  const logger = pino({ level: "silent" });
  const daemon = await createTestPaseoDaemon({
    daemonVersion: resolveDaemonVersion(import.meta.url),
    pluginsEnabled: true,
    mcpEnabled,
    agentClients: { codex: new CodexAppServerAgentClient(logger) },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const api = createPaseoApi(client);
  let parentId: string | undefined;
  try {
    await client.connect();
    expect(await client.installDirectoryPlugin(directory)).toMatchObject({
      id: plugin,
      status: "running",
    });
    const workspace = await api.workspaces.create({
      source: { kind: "directory", path: daemon.staticDir },
    });
    const { models } = await api.providers.listModels("codex", { cwd: daemon.staticDir });
    const model = models.find((m) => m.isDefault) ?? models[0];
    expect(model?.id).toEqual(expect.any(String));
    const parent = await workspace.agents.create({
      config: {
        provider: "codex/" + model.id,
        thinkingOptionId: "low",
        options: { sandbox_mode: "read-only", approval_policy: "on-request" },
      },
    });
    parentId = parent.id;
    await testRun({ client, agentId: parent.id, cwd: daemon.staticDir });
  } finally {
    try {
      if (parentId) await api.agents.ref(parentId).archive();
    } finally {
      await api.dispose();
      await client.close();
      await daemon.close();
    }
  }
}

async function allowFixtureTools(client: DaemonClient, agentId: string) {
  const snapshot = await client.fetchAgent({ agentId });
  for (const request of snapshot?.agent.pendingPermissions ?? []) {
    // The test operator releases only the Paseo tools needed for these fixtures.
    const allowed =
      request.name === "CodexMcpElicitation" &&
      request.metadata?.serverName === "paseo" &&
      /\b(swarm_(start|add|remove|post|read_board|review|finish)|workflow_(propose|finish)|list_(agents|profiles|providers|models)|get_agent_activity|inspect_(agent|provider)|wait_for_agent)\b/.test(
        request.description ?? "",
      );
    await client.respondToPermission(
      agentId,
      request.id,
      allowed
        ? { behavior: "allow" }
        : { behavior: "deny", message: "Use the Paseo coordination tools in this test workspace." },
    );
  }
}

async function completedTools(client: DaemonClient, agentId: string) {
  const page = await client.fetchAgentTimeline(agentId, { direction: "tail", limit: 0 });
  return page.entries.flatMap(({ item }) =>
    item.type === "tool_call" && item.status === "completed" ? [item.name] : [],
  );
}

function memberReport(run: Run, name: string) {
  return run.posts
    .filter((p) => p.from === name)
    .map((p) => p.text)
    .join("\n");
}

async function waitForRun(client: DaemonClient, agentId: string, status: Run["status"]) {
  const current = async () =>
    inspect.output.parse(await client.invokePluginRpc(plugin, inspect.name, { agentId })).run;
  await expect
    .poll(
      async () => {
        const run = await current();
        if (run) {
          const ids = [agentId, ...run.members.flatMap((m) => (m.agentId ? [m.agentId] : []))];
          await Promise.all(ids.map((id) => allowFixtureTools(client, id)));
        }
        return run && [status, "failed", "canceled"].includes(run.status) ? run.status : run;
      },
      { interval: 700, timeout: 240_000 },
    )
    .toEqual(expect.any(String));
  const run = await current();
  expect(run, run?.error).toMatchObject({ status });
  return run!;
}

test("Codex assigns two swarm workers, independently verifies the fixture and signs off", async () => {
  await withCodex(async ({ client, agentId, cwd }) => {
    const git = (...args: string[]) => promisify(execFile)("git", args, { cwd });
    await git("init", "-b", "main");
    await writeFile(path.join(cwd, "east.txt"), "ELM-742\n");
    await writeFile(path.join(cwd, "west.txt"), "IRIS-319\n");
    await git("add", "east.txt", "west.txt");
    await git(
      "-c",
      "user.name=Paseo Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "Add the two test readings",
    );
    await client.invokePluginRpc(plugin, launch.name, {
      agentId,
      mode: "swarm",
      request:
        "Use two workers, one for east.txt and one for west.txt. Have each read its own file and post the exact fixture code to this swarm's shared board. Have the independent verifier check both files. Finish with both codes in your summary. Only read this test workspace.",
    });
    const run = await waitForRun(client, agentId, "done");
    const workers = run.members.filter((m) => m.kind === "worker");
    expect(workers).toHaveLength(2);
    const [first, second] = workers.map((m) => memberReport(run, m.id));
    expect(
      (first.includes("ELM-742") && second.includes("IRIS-319")) ||
        (second.includes("ELM-742") && first.includes("IRIS-319")),
    ).toBe(true);
    expect(workers.map((m) => m.agentId)).toEqual([expect.any(String), expect.any(String)]);
    const verifier = run.members.find((m) => m.kind === "verifier");
    expect(verifier?.agentId).toEqual(expect.any(String));
    expect(new Set([agentId, verifier!.agentId, ...workers.map((m) => m.agentId)]).size).toBe(4);
    expect(run.posts.some((p) => p.from === verifier!.id && p.to === "coordinator")).toBe(true);
    expect(run.summary).toContain("ELM-742");
    expect(run.summary).toContain("IRIS-319");
    await expect
      .poll(() => completedTools(client, agentId), { timeout: 15_000 })
      .toEqual(expect.arrayContaining(["paseo.swarm_add", "paseo.swarm_finish"]));
    expect(await completedTools(client, verifier!.agentId!)).toContain("paseo.swarm_review");
  });
}, 300_000);

// Automated approval is limited to this small arithmetic exercise. Inspect its syntax without executing it.
const checkArithmeticScript = [
  "import ast, sys",
  "tree = ast.parse(sys.argv[1])",
  "allowed = 'Module Expr Assign If IfExp Compare Gt GtE Lt LtE Eq Name Load Store Await Call keyword Dict Constant Subscript Index JoinedStr FormattedValue BinOp Add Mult'.split()",
  "functions = {'phase', 'agent', 'log', 'print', 'str', 'int'}",
  "locals_ = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)}",
  "assert len(sys.argv[1]) < 4096 and not (locals_ & functions)",
  "for node in ast.walk(tree):",
  "    assert type(node).__name__ in allowed, type(node).__name__",
  "    if isinstance(node, ast.Call): assert isinstance(node.func, ast.Name) and node.func.id in functions",
  "    if isinstance(node, ast.Name): assert node.id in functions | locals_ | {'args'}",
].join("\n");

test("Codex writes an approvable branching Python workflow and its real worker supplies both outcomes", async () => {
  await withCodex(async ({ client, agentId }) => {
    const request =
      "Write a short Python workflow using args['left'] and args['right']. Use one direct await agent(prompt, schema, role='Calculator') call to have a worker multiply the input integers and return a JSON integer. Log the returned number and the word LARGE if it exceeds 300, otherwise SMALL. Use f-strings for interpolation, no imports or file access.";
    await client.invokePluginRpc(plugin, launch.name, {
      agentId,
      mode: "workflow",
      request,
      args: { left: 17, right: 23 },
    });
    const proposed = await waitForRun(client, agentId, "approval");
    expect(proposed.members).toHaveLength(0);
    expect(proposed.script).toEqual(expect.any(String));
    await promisify(execFile)("python3", ["-I", "-c", checkArithmeticScript, proposed.script!]);

    const cases = [
      [17, 23, "LARGE"],
      [7, 11, "SMALL"],
    ] as const;
    for (const [index, [left, right, word]] of cases.entries()) {
      if (index)
        await client.invokePluginRpc(plugin, launch.name, {
          agentId,
          mode: "workflow",
          request,
          script: proposed.script,
          args: { left, right },
        });
      const approval = await waitForRun(client, agentId, "approval");
      expect(approval.digest).toBe(proposed.digest);
      expect(approval.args).toMatchObject({ left, right });
      await client.invokePluginRpc(plugin, approve.name, {
        agentId,
        runId: approval.id,
        digest: approval.digest,
      });
      const run = await waitForRun(client, agentId, "done");
      const product = String(left * right);
      expect(run.members).toHaveLength(1);
      expect(run.members[0]).toMatchObject({ status: "done", result: { summary: product } });
      expect(run.logs?.map((l) => l.text).join(" ")).toMatch(
        new RegExp(`(?=.*\\b${word}\\b)(?=.*\\b${product}\\b)`, "i"),
      );
    }
  });
}, 360_000);

test("Codex can propose a runnable Python code block when Paseo tools are unavailable", async () => {
  await withCodex(
    async ({ client, agentId }) => {
      await client.invokePluginRpc(plugin, launch.name, {
        agentId,
        mode: "workflow",
        request:
          'Produce a one-line Python workflow that calls log with the single literal string "fixture fallback 27". No other statements are needed.',
      });
      const proposed = await waitForRun(client, agentId, "approval");
      expect(proposed.script?.trim()).toMatch(/^log\(\s*(["'])fixture fallback 27\1\s*\)$/);
      expect(proposed.members).toHaveLength(0);
      await client.invokePluginRpc(plugin, approve.name, {
        agentId,
        runId: proposed.id,
        digest: proposed.digest,
      });
      const done = await waitForRun(client, agentId, "done");
      expect(done.logs?.map((entry) => entry.text)).toEqual(["fixture fallback 27"]);
      expect(done.members).toHaveLength(0);
    },
    { mcpEnabled: false },
  );
}, 180_000);
