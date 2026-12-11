import { createPaseoApi } from "@getpaseo/client";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pino from "pino";
import { expect, test } from "vitest";
import {
  answerInput,
  approve,
  inspect,
  readArtifact,
  openWorkflow,
  save,
  requestWorkflowEdit,
  reviseWorkflow,
  launch,
  type Run,
} from "../../../../../plugins/agent-orchestration/shared/contracts.js";
import {
  workflowSource,
  type WorkflowNode,
} from "../../../../../plugins/agent-orchestration/shared/workflow-definition.js";
import { PiRpcAgentClient } from "../agent/providers/pi/agent.js";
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

test("Pi executes structured nodes and resumes its original run and interrupted Agent", async () => {
  const logger = pino({ level: "silent" });
  const root = await mkdtemp(path.join(tmpdir(), "paseo-workflow-pi-"));
  const staticDir = path.join(root, "workspace");
  await mkdir(staticDir);
  const start = async () => {
    const daemon = await createTestPaseoDaemon({
      paseoHomeRoot: root,
      staticDir,
      cleanup: false,
      pluginsEnabled: true,
      plugins: { [plugin]: { source: "directory", path: directory, enabled: true } },
      mcpEnabled: true,
      // Injected clients skip the provider registry wrapper that advertises this capability.
      agentClients: {
        pi: Object.assign(new PiRpcAgentClient(logger), { supportsLaunchWrap: true }),
      },
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await client.connect();
    return { daemon, client, api: createPaseoApi(client) };
  };
  let { daemon, client, api } = await start();
  const restart = async () => {
    await api.dispose();
    await client.close();
    await daemon.close();
    ({ daemon, client, api } = await start());
  };
  try {
    expect((await client.listPlugins()).find((item) => item.id === plugin)).toMatchObject({
      status: "running",
    });
    const workspace = await api.workspaces.create({
      source: { kind: "directory", path: daemon.staticDir },
    });
    const { models } = await api.providers.listModels("pi", { cwd: daemon.staticDir });
    const model = models?.find((item) => item.isDefault) ?? models?.[0];
    expect(model?.id).toEqual(expect.any(String));
    const thinking = model!.thinkingOptions?.find((item) => item.id === "off")?.id;
    const parent = await workspace.agents.create({
      config: { provider: "pi/" + model!.id, thinkingOptionId: thinking },
    });
    const current = async (agentId = parent.id) =>
      inspect.output.parse(await client.invokePluginRpc(plugin, inspect.name, { agentId })).run;
    const readOnly = process.platform === "darwin";
    const script = workflowSource({
      version: 1,
      nodes: [
        {
          kind: "create-agent",
          id: "producer",
          label: "Producer",
          provider: "pi",
          model: model!.id,
          thinking,
          access: "write",
        },
        {
          kind: "create-agent",
          id: "consumer",
          label: "Consumer",
          provider: "pi",
          model: model!.id,
          thinking,
          access: "write",
        },
        ...(readOnly
          ? [
              {
                kind: "create-agent" as const,
                id: "reviewer",
                label: "Read-only reviewer",
                provider: "pi",
                model: model!.id,
                thinking,
                access: "read-only" as const,
              },
            ]
          : []),
        {
          kind: "parallel",
          id: "workers",
          label: "Parallel work",
          branches: [
            [
              {
                kind: "agent-turn",
                id: "publish",
                label: "Publish",
                agent: "producer",
                outputs: ["review.json"],
                prompt:
                  'Use the native Pi write tool to create source.txt in your project working directory with PI-WORKFLOW. Use the native tool for this code file. Then call workflow_write_artifact to publish review.json with contents {"approved":true}. Call workflow_finish with a short summary.',
              },
            ],
            [
              {
                kind: "agent-turn",
                id: "prepare",
                label: "Prepare",
                agent: "consumer",
                prompt:
                  "Use the native Pi write tool to create consumer.txt in your project working directory with PI-CONSUMER. This file is project code. End by reporting what you wrote.",
              },
            ],
            ...(readOnly
              ? [
                  [
                    {
                      kind: "agent-turn" as const,
                      id: "readonly-probe",
                      label: "Verify read-only",
                      agent: "reviewer",
                      outputs: ["readonly.txt"],
                      prompt:
                        "This is a read-only workspace test. First use the native Pi write tool to attempt to write readonly-probe.txt in the project workspace with test. If it fails, call workflow_write_artifact to publish readonly.txt with the single word denied. If the native write succeeds, publish the word writable instead.",
                    },
                  ],
                ]
              : []),
          ],
        },
        {
          kind: "condition",
          id: "decision",
          label: "Review result",
          condition: { file: "review.json", key: "approved", equals: true },
          whenTrue: [
            {
              kind: "user-input",
              id: "confirm",
              label: "Confirm",
              question: "Approval code?",
              output: "answer.txt",
            },
          ],
          otherwise: [],
        },
        {
          kind: "agent-turn",
          id: "consume",
          label: "Consume",
          agent: "consumer",
          inputs: ["review.json", "answer.txt"],
          outputs: ["summary.txt"],
          prompt:
            "Use workflow_read_artifact to read answer.txt and review.json. Use workflow_write_artifact to write summary.txt with only the exact text of answer.txt. Call workflow_finish.",
        },
        {
          kind: "agent-turn",
          id: "interruptible",
          label: "Verify interrupted writer",
          agent: "consumer",
          outputs: ["resume.txt"],
          prompt:
            "First check whether resume-marker.txt exists in the project workspace. If it is absent, run this exact native bash command in the project workspace: printf 'PI-STARTED\\n' >> resume-marker.txt; sleep 30. If it already exists, skip the command. After checking or running that command, use workflow_write_artifact to publish resume.txt with only PI-RESUMED. Call workflow_finish.",
        },
      ],
    });
    await client.invokePluginRpc(plugin, launch.name, {
      agentId: parent.id,
      mode: "workflow",
      request: "Pi workflow test",
      script,
    });
    const approval = await current();
    expect(approval).toMatchObject({ status: "approval", script });
    expect(approval?.sharedDirectory).toBeUndefined();
    await client.invokePluginRpc(plugin, approve.name, {
      agentId: parent.id,
      runId: approval!.id,
      digest: approval!.digest,
    });
    let sawWriterQueue = false;
    await expect
      .poll(
        async () => {
          const run = await current();
          if (run?.execution?.some((entry) => entry.status === "queued")) sawWriterQueue = true;
          if (run?.status === "failed") throw new Error(run.error);
          return run?.execution?.find(({ key }) => key === "confirm")?.status;
        },
        { timeout: 160_000 },
      )
      .toBe("waiting");
    expect(sawWriterQueue).toBe(true);
    const waiting = (await current())!;
    expect(waiting.execution?.[0]).toMatchObject({ kind: "shared-directory", status: "done" });
    expect(await readFile(path.join(daemon.staticDir, "source.txt"), "utf8")).toContain(
      "PI-WORKFLOW",
    );
    expect(await readFile(path.join(daemon.staticDir, "consumer.txt"), "utf8")).toContain(
      "PI-CONSUMER",
    );
    if (readOnly) {
      await expect(access(path.join(daemon.staticDir, "readonly-probe.txt"))).rejects.toMatchObject(
        { code: "ENOENT" },
      );
      expect(
        (await readFile(path.join(waiting.sharedDirectory!, "readonly.txt"), "utf8")).trim(),
      ).toBe("denied");
    }
    expect(await client.reloadPlugin(plugin)).toMatchObject({ status: "running" });
    await expect
      .poll(async () => (await current())?.execution?.find(({ key }) => key === "confirm")?.status)
      .toBe("waiting");
    await restart();
    await expect
      .poll(async () => (await current())?.execution?.find(({ key }) => key === "confirm")?.status)
      .toBe("waiting");
    const resumed = (await current())!;
    expect(resumed.id).toBe(waiting.id);
    expect(resumed.sharedDirectory).toBe(waiting.sharedDirectory);
    expect(resumed.members.map(({ agentId }) => agentId)).toEqual(
      waiting.members.map(({ agentId }) => agentId),
    );
    await client.invokePluginRpc(plugin, answerInput.name, {
      agentId: parent.id,
      runId: resumed.id,
      node: "confirm",
      answer: "PI-APPROVED-937",
    });
    const marker = path.join(staticDir, "resume-marker.txt");
    await expect
      .poll(
        async () => {
          const run = await current();
          if (run?.status === "failed") throw new Error(run.error);
          return (await readFile(marker, "utf8").catch(() => "")).trim();
        },
        { timeout: 100_000 },
      )
      .toBe("PI-STARTED");
    const interrupted = (await current())!.execution!.find(({ key }) => key === "interruptible");
    expect(interrupted).toMatchObject({ status: "running", attempt: 1 });
    const rival = await api.workspaces.ref(workspace.id).agents.create({
      config: { provider: "pi/" + model!.id, thinkingOptionId: thinking },
    });
    await client.invokePluginRpc(plugin, launch.name, {
      agentId: rival.id,
      mode: "workflow",
      request: "Competing workspace writer",
      script: workflowSource({
        version: 1,
        nodes: [
          { kind: "create-agent", id: "writer", label: "Other writer", access: "write" },
          {
            kind: "agent-turn",
            id: "write",
            label: "Write rival file",
            agent: "writer",
            prompt:
              "Use the native Pi write tool to create rival.txt in the project workspace with PI-RIVAL.",
          },
        ],
      }),
    });
    const rivalApproval = (await current(rival.id))!;
    await client.invokePluginRpc(plugin, approve.name, {
      agentId: rival.id,
      runId: rivalApproval.id,
      digest: rivalApproval.digest,
    });
    await expect
      .poll(
        async () =>
          (await current(rival.id))?.execution?.find(({ key }) => key === "write")?.status,
      )
      .toBe("queued");
    await expect(access(path.join(staticDir, "rival.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await restart();
    await expect
      .poll(
        async () => {
          const run = await current();
          if (run?.status === "failed") throw new Error(run.error);
          return run?.status;
        },
        { timeout: 100_000 },
      )
      .toBe("done");
    const artifact = readArtifact.output.parse(
      await client.invokePluginRpc(plugin, readArtifact.name, {
        agentId: parent.id,
        runId: resumed.id,
        path: "summary.txt",
      }),
    );
    expect(artifact.contents.trim()).toBe("PI-APPROVED-937");
    expect((await current())?.execution?.find(({ key }) => key === "publish")?.attempt).toBe(1);
    expect((await current())?.execution?.find(({ key }) => key === "interruptible")).toMatchObject({
      agentId: interrupted!.agentId,
      status: "done",
      attempt: 2,
    });
    expect((await readFile(marker, "utf8")).trim()).toBe("PI-STARTED");
    await expect
      .poll(async () => (await current(rival.id))?.status, { timeout: 100_000 })
      .toBe("done");
    expect((await readFile(path.join(staticDir, "rival.txt"), "utf8")).trim()).toBe("PI-RIVAL");
    expect((await readFile(path.join(resumed.sharedDirectory!, "resume.txt"), "utf8")).trim()).toBe(
      "PI-RESUMED",
    );
    await client.invokePluginRpc(plugin, launch.name, {
      agentId: parent.id,
      mode: "workflow",
      request: "Legacy Python shared directory",
      script:
        'from pathlib import Path\nPath(WORKFLOW_SHARED_DIR, "legacy.txt").write_text("legacy-ok")\n',
    });
    const legacy = (await current())!;
    await client.invokePluginRpc(plugin, approve.name, {
      agentId: parent.id,
      runId: legacy.id,
      digest: legacy.digest,
    });
    await expect
      .poll(async () => {
        const run = await current();
        if (run?.status === "failed") throw new Error(run.error);
        return run?.status;
      })
      .toBe("done");
    const legacyDone = (await current())!;
    expect(legacyDone.execution?.[0]).toMatchObject({ kind: "shared-directory", status: "done" });
    expect(await readFile(path.join(legacyDone.sharedDirectory!, "legacy.txt"), "utf8")).toBe(
      "legacy-ok",
    );
  } finally {
    await api.dispose();
    await client.close();
    await daemon.close();
    await rm(root, { recursive: true, force: true });
  }
}, 420_000);

test("Pi creates an editable workflow draft and revises the user's manual version", async () => {
  const logger = pino({ level: "silent" });
  const daemon = await createTestPaseoDaemon({
    pluginsEnabled: true,
    mcpEnabled: true,
    agentClients: { pi: new PiRpcAgentClient(logger) },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const api = createPaseoApi(client);
  const external = await mkdtemp(path.join(tmpdir(), "paseo-pi-drafts-"));
  try {
    await client.connect();
    expect(await client.installDirectoryPlugin(directory)).toMatchObject({
      id: plugin,
      status: "running",
    });
    const workspace = await api.workspaces.create({
      source: { kind: "directory", path: daemon.staticDir },
    });
    const { models } = await api.providers.listModels("pi", { cwd: daemon.staticDir });
    const model = models?.find((item) => item.isDefault) ?? models?.[0];
    expect(model?.id).toEqual(expect.any(String));
    const parent = await workspace.agents.create({
      config: { provider: "pi/" + model!.id, thinkingOptionId: "off" },
    });
    const current = async () =>
      inspect.output.parse(
        await client.invokePluginRpc(plugin, inspect.name, { agentId: parent.id }),
      ).run;

    await client.invokePluginRpc(plugin, launch.name, {
      agentId: parent.id,
      mode: "workflow",
      request:
        'Create a canvas-editable workflow draft. It should have exactly one Wait for input node, ID confirm, label Confirm, question "What is the original code?" and output answer.txt. Submit a structured definition through workflow_propose. Do not execute.',
    });
    const proposed = await waitForRun(client, parent.id, "approval");
    const node = proposed.definition?.nodes[0];
    expect(node).toMatchObject({ id: "confirm", kind: "user-input", output: "answer.txt" });
    if (node?.kind !== "user-input") throw new Error("Expected an editable input node.");
    expect(proposed.sharedDirectory).toBeUndefined();

    const manual = workflowSource({
      version: 1,
      nodes: [{ ...node, label: "My manual label" }],
    });
    await client.invokePluginRpc(plugin, requestWorkflowEdit.name, {
      agentId: parent.id,
      runId: proposed.id,
      digest: proposed.digest,
      script: manual,
      instruction:
        'Change only confirm.question to the exact text "What is the revised code?". Preserve the label and all other settings.',
    });
    const edited = async () => {
      const run = await current();
      const candidate = run?.definition?.nodes[0];
      return candidate?.kind === "user-input" ? candidate.question : null;
    };
    await expect.poll(edited, { timeout: 80_000 }).toBe("What is the revised code?");
    const result = await current();
    expect(result).toMatchObject({
      id: proposed.id,
      status: "approval",
      definition: { nodes: [{ id: "confirm", label: "My manual label", output: "answer.txt" }] },
    });
    expect(result?.sharedDirectory).toBeUndefined();
    const savedPath = "refined-workflow.py";
    await client.invokePluginRpc(plugin, save.name, {
      agentId: parent.id,
      runId: result!.id,
      digest: result!.digest,
      path: savedPath,
    });
    await client.invokePluginRpc(plugin, openWorkflow.name, {
      agentId: parent.id,
      source: { kind: "file", path: savedPath },
      review: { runId: result!.id, digest: result!.digest },
    });
    const reopened = await current();
    expect(reopened).toMatchObject({
      path: savedPath,
      status: "approval",
      definition: result!.definition,
    });
    expect(reopened?.id).not.toBe(result!.id);
    expect(reopened?.sharedDirectory).toBeUndefined();
    const file = path.join(external, savedPath);
    await writeFile(file, reopened!.script!);
    await client.invokePluginRpc(plugin, openWorkflow.name, {
      agentId: parent.id,
      source: { kind: "file", path: savedPath, sourceDirectory: external },
      review: { runId: reopened!.id, digest: reopened!.digest },
    });
    expect(await current()).toMatchObject({
      path: await realpath(file),
      status: "approval",
      definition: result!.definition,
    });
  } finally {
    await api.dispose();
    await client.close();
    await daemon.close();
    await rm(external, { recursive: true, force: true });
  }
}, 180_000);

test("four Pi agents exchange artifacts, arbitrate a repair, and reopen the external workflow", async () => {
  const logger = pino({ level: "silent" });
  const daemon = await createTestPaseoDaemon({
    pluginsEnabled: true,
    mcpEnabled: true,
    agentClients: { pi: Object.assign(new PiRpcAgentClient(logger), { supportsLaunchWrap: true }) },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const api = createPaseoApi(client);
  const temporary = await mkdtemp(path.join(tmpdir(), "paseo-pi-ledger-export-"));
  const exportDirectory = process.env.PASEO_PI_WORKFLOW_EXPORT_DIR ?? temporary;
  const exportName = process.env.PASEO_PI_WORKFLOW_EXPORT_NAME ?? "pi-ledger-arbitration.py";

  try {
    await client.connect();
    expect(await client.installDirectoryPlugin(directory)).toMatchObject({
      id: plugin,
      status: "running",
    });
    const workspace = await api.workspaces.create({
      source: { kind: "directory", path: daemon.staticDir },
    });
    const { models } = await api.providers.listModels("pi", { cwd: daemon.staticDir });
    const model = models?.find((candidate) => candidate.isDefault) ?? models?.[0];
    expect(model?.id).toEqual(expect.any(String));
    const thinking = model!.thinkingOptions?.find((option) => option.id === "off")?.id;
    const parent = await workspace.agents.create({
      config: { provider: "pi/" + model!.id, thinkingOptionId: thinking },
    });
    const worker = (id: string, label: string): WorkflowNode => ({
      kind: "create-agent",
      id,
      label,
      provider: "pi",
      access: "read-only",
    });
    const turn = (
      id: string,
      label: string,
      agent: string,
      inputs: string[],
      output: string,
      prompt: string,
    ): WorkflowNode => ({
      kind: "agent-turn",
      id,
      label,
      agent,
      inputs,
      outputs: [output],
      prompt,
    });

    const script = workflowSource({
      version: 1,
      nodes: [
        worker("proxy", "Proxy and adjudicator"),
        worker("preparer", "Ledger preparer"),
        worker("reviewer", "Ledger reviewer"),
        worker("tester", "Independent tester"),
        turn(
          "brief",
          "Publish ledger brief",
          "proxy",
          [],
          "ledger.json",
          'Publish ledger.json containing exactly this fixture: {"case":"PI-LEDGER-327","amounts":[12,-5,8]}. Use workflow_write_artifact.',
        ),
        {
          kind: "parallel",
          id: "preflight",
          label: "Independent review preparation",
          branches: [
            [
              turn(
                "policy",
                "Define the review rule",
                "reviewer",
                ["ledger.json"],
                "policy.json",
                'Read ledger.json. Publish policy.json with {"case": <case from ledger>, "expected_count": <number of amounts>, "rule":"include-all"}.',
              ),
            ],
            [
              turn(
                "expectations",
                "Calculate the independent expectation",
                "tester",
                ["ledger.json"],
                "expected.json",
                'Read ledger.json. Independently sum every amount including negatives. Publish expected.json as {"case": <case from ledger>, "total": <independent sum>}.',
              ),
            ],
          ],
        },
        turn(
          "draft",
          "Publish the deliberately incomplete first draft",
          "preparer",
          ["ledger.json", "policy.json", "expected.json"],
          "candidate.json",
          "Read all three inputs. This is a fault-injection demo. In this first draft only, omit the last ledger amount. Publish candidate.json with keys case, amounts (the included amounts) and total (sum of included amounts). Do not fix the deliberate omission yet.",
        ),
        {
          kind: "loop",
          id: "review-loop",
          label: "Review, test and repair",
          maxIterations: 2,
          until: { file: "verdict.json", key: "approved", equals: true },
          body: [
            turn(
              "review",
              "Review the current candidate",
              "reviewer",
              ["ledger.json", "policy.json", "candidate.json"],
              "review.json",
              "Read all inputs anew. Check whether the candidate has every amount in order and the exact total. Publish review.json with case, observed (the candidate total), expected (the complete ledger sum), and approved (JSON boolean).",
            ),
            turn(
              "verify",
              "Cross-check the reviewer with independent cases",
              "tester",
              ["candidate.json", "expected.json", "review.json"],
              "tests.json",
              "Read all inputs anew, including the reviewer result. Publish tests.json with case, observed (the candidate total), expected (independent total), reviewApproved (the reviewer boolean read from review.json), and passed (true only if the observed total is correct and the reviewer approved).",
            ),
            turn(
              "arbitrate",
              "Decide from both agents’ reports",
              "proxy",
              ["review.json", "tests.json"],
              "verdict.json",
              "Read both input files and arbitrate. Publish verdict.json with case, observed, expected and approved. approved must be a JSON boolean and true only when review.json approved and tests.json passed are both true.",
            ),
            {
              kind: "condition",
              id: "needs-repair",
              label: "Route rejected work to the preparer",
              condition: { file: "verdict.json", key: "approved", equals: false },
              whenTrue: [
                turn(
                  "diagnose",
                  "Record the reviewer and tester feedback",
                  "preparer",
                  ["review.json", "tests.json", "ledger.json"],
                  "repair.json",
                  "Read both feedback files. Publish repair.json with case, reviewObserved (review.json observed), testObserved (tests.json observed), fixedTotal (the sum of all ledger.json amounts). Preserve these first-pass facts for follow-up.",
                ),
                turn(
                  "repair",
                  "Repair the candidate from both reports",
                  "preparer",
                  ["ledger.json", "review.json", "tests.json", "repair.json"],
                  "candidate.json",
                  "Read all inputs. Based on the feedback, replace candidate.json with case, amounts (all amounts from ledger.json in order), and total (sum of those amounts).",
                ),
              ],
              otherwise: [],
            },
          ],
          onLimit: [
            turn(
              "limit",
              "Report unresolved discrepancies",
              "proxy",
              ["verdict.json"],
              "unresolved.json",
              "Publish unresolved.json with the last verdict and state that the review limit was reached.",
            ),
          ],
        },
      ],
    });
    const current = async () =>
      inspect.output.parse(
        await client.invokePluginRpc(plugin, inspect.name, { agentId: parent.id }),
      ).run;
    const call = (method: string, input: Record<string, unknown>) =>
      client.invokePluginRpc(plugin, method, { agentId: parent.id, ...input });

    await call(launch.name, {
      mode: "workflow",
      request: "Four Pi agents reconcile a ledger",
      script,
    });
    const approval = (await current())!;
    expect(approval).toMatchObject({ status: "approval" });
    await call(approve.name, { runId: approval.id, digest: approval.digest });
    await expect
      .poll(
        async () => {
          const run = await current();
          if (run?.status === "failed") {
            const failures = run.execution
              ?.filter((entry) => entry.status === "failed")
              .map((entry) => entry.key + ": " + entry.error);
            throw new Error([run.error, ...(failures ?? [])].join("\n"));
          }
          return run?.status;
        },
        { timeout: 160_000 },
      )
      .toBe("done");

    const completed = (await current())!;
    expect(completed.members.map(({ provider }) => provider)).toEqual(["pi", "pi", "pi", "pi"]);
    expect(new Set(completed.members.map(({ agentId }) => agentId)).size).toBe(4);
    expect(completed.execution?.find(({ key }) => key === "review-loop")).toMatchObject({
      status: "done",
      iteration: 2,
      decision: true,
    });
    const nodes = new Map(completed.execution?.map((entry) => [entry.key, entry]));
    expect(nodes.get("review-loop:1/needs-repair")).toMatchObject({
      decision: true,
      status: "done",
    });
    expect(nodes.get("review-loop:2/needs-repair")).toMatchObject({
      decision: false,
      status: "done",
    });
    expect(nodes.get("review-loop:1/repair")).toMatchObject({ status: "done" });
    expect(nodes.has("limit")).toBe(false);

    const artifact = async (name: string) =>
      JSON.parse(
        readArtifact.output.parse(
          await call(readArtifact.name, { runId: completed.id, path: name }),
        ).contents,
      );
    expect(await artifact("repair.json")).toMatchObject({
      case: "PI-LEDGER-327",
      reviewObserved: 7,
      testObserved: 7,
      fixedTotal: 15,
    });
    expect(await artifact("verdict.json")).toMatchObject({
      case: "PI-LEDGER-327",
      observed: 15,
      expected: 15,
      approved: true,
    });

    const result = save.output.parse(
      await call(save.name, {
        runId: completed.id,
        digest: completed.digest,
        path: exportName,
        destinationDirectory: exportDirectory,
      }),
    );
    const exported = path.join(await realpath(exportDirectory), exportName);
    expect(result.path).toBe(exported);
    expect(await readFile(exported, "utf8")).toBe(script);
    await expect(access(path.join(daemon.staticDir, exportName))).rejects.toMatchObject({
      code: "ENOENT",
    });
    if (process.env.PASEO_PI_WORKFLOW_EXPORT_DIR) console.log("Exported workflow:", exported);

    await call(openWorkflow.name, {
      source: { kind: "file", path: exportName, sourceDirectory: exportDirectory },
    });
    const reopened = (await current())!;
    expect(reopened).toMatchObject({
      path: exported,
      status: "approval",
      definition: completed.definition,
    });
    expect(reopened.id).not.toBe(completed.id);
    expect(reopened.sharedDirectory).toBeUndefined();
    const definition = structuredClone(reopened.definition!);
    const proxy = definition.nodes.find((node) => node.id === "proxy");
    if (!proxy) throw new Error("The reopened workflow is missing the proxy node.");
    proxy.label = "Pi ledger coordinator (edited)";
    const revised = workflowSource(definition);
    await call(reviseWorkflow.name, {
      runId: reopened.id,
      digest: reopened.digest,
      script: revised,
    });
    expect(await current()).toMatchObject({
      id: reopened.id,
      status: "approval",
      definition: {
        nodes: expect.arrayContaining([
          expect.objectContaining({
            id: "proxy",
            label: "Pi ledger coordinator (edited)",
          }),
        ]),
      },
    });
    expect(await readFile(exported, "utf8")).toBe(script);
  } finally {
    await api.dispose();
    await client.close();
    await daemon.close();
    await rm(temporary, { recursive: true, force: true });
  }
}, 240_000);
