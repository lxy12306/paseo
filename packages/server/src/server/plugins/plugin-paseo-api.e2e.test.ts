import { createPaseoApi } from "@getpaseo/client";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  approve,
  cancel,
  inspect,
  launch,
  observeRun,
  listPolicies,
  savePolicy,
  deletePolicy,
  providerUsage,
  listWorkflowFiles,
  listWorkflowHistory,
  openWorkflow,
  prepare,
  sendPost,
  type Run,
} from "../../../../../plugins/agent-orchestration/shared/contracts.js";
import { measureMainThreadWork } from "../../test-utils/main-thread-work.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pino from "pino";
import { createPaseoDaemon } from "../bootstrap.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import { loadConfig } from "../config.js";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { EventEmitter, once } from "node:events";
import { resolveDaemonVersion } from "../daemon-version.js";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { z } from "zod";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test.each(["React Native", "native"])(
  "provider readiness works with %s AbortController",
  async (runtime) => {
    const require = createRequire(import.meta.url);
    const reactNativeRequire = createRequire(require.resolve("react-native/package.json"));
    const { AbortController: ReactNativeAbortController } = reactNativeRequire(
      "abort-controller/dist/abort-controller",
    );
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL("../../../../client/src/index.ts", import.meta.url))],
      bundle: true,
      write: false,
      format: "iife",
      globalName: "paseoSdk",
      platform: "browser",
    });
    // A separate runtime starts with React Native's real abort implementation.
    // Node's globals and the daemon's runtime remain unchanged.
    const sdk: typeof import("@getpaseo/client") = runInNewContext(
      `${bundle.outputFiles[0]!.text}\npaseoSdk`,
      {
        AbortController: runtime === "React Native" ? ReactNativeAbortController : AbortController,
        setTimeout,
        clearTimeout,
        queueMicrotask,
        TextEncoder,
        TextDecoder,
      },
    );
    const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    const api = sdk.createPaseoApi(client);
    try {
      await client.connect();
      const snapshot = await api.providers.waitForReady({ cwd: daemon.workDir });
      expect(snapshot.entries.length).toBeGreaterThan(0);
      expect(snapshot.entries.every((entry) => entry.status !== "loading")).toBe(true);
      const waiting = api.providers.waitForReady({ cwd: daemon.workDir });
      const canceled = expect(waiting).rejects.toThrow(/disposed|released/);
      await api.dispose();
      await canceled;
      const { diagnostic } = await client.collectDiagnostics();
      expect(diagnostic).toContain("Source registrations: 0");
      expect(diagnostic).toContain("Producer listeners: 0");
      expect(() => api.providers.waitForReady()).toThrow("disposed");
    } finally {
      await api.dispose();
      await client.close();
      await daemon.close();
    }
  },
);

test("plugin handlers create workspaces and agents through their Paseo API", async () => {
  const pluginDirectory = await mkdtemp(path.join(tmpdir(), "paseo-api-plugin-"));
  const workspaceDirectory = await mkdtemp(path.join(tmpdir(), "paseo-api-workspace-"));
  roots.push(pluginDirectory, workspaceDirectory);
  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({
      id: "paseo-api",
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(pluginDirectory, "index.server.ts"),
    `import { defineRpc } from "@getpaseo/plugin";
import { type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const create = defineRpc({
  name: "create",
  input: z.object({ path: z.string() }),
  output: z.object({ workspaceId: z.string(), agentId: z.string() }),
});

const list = defineRpc({
  name: "list",
  input: z.object({}),
  output: z.object({ agentIds: z.array(z.string()) }),
});

const append = defineRpc({
  name: "append",
  input: z.object({ agentId: z.string(), status: z.string() }),
  output: z.object({ seq: z.number(), epoch: z.string() }),
});

const patchWorkspaceMetadata = defineRpc({
  name: "patch-workspace-metadata",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({
    before: z.record(z.string(), z.unknown()).nullable(),
    after: z.record(z.string(), z.unknown()).nullable(),
  }),
});

export default function contribute(server: PluginServerContext) {
  server.handle(create, async ({ path }, { paseo }) => {
    const workspace = await paseo.workspaces.create({
      source: { kind: "directory", path },
      title: "Plugin workspace",
      metadata: {
        issues: ["https://github.com/getpaseo/paseo/issues/1"],
        draft: true,
      },
    });
    const agent = await workspace.agents.create({
      config: { provider: "pi/test" },
      prompt: "Created by a plugin handler",
    });
    return { workspaceId: workspace.id, agentId: agent.id };
  });
  server.handle(list, async (_input, { paseo }) => {
    const result = await paseo.agents.list({ page: { limit: 100 } });
    return { agentIds: result.entries.map((entry) => entry.agent.id) };
  });
  server.handle(append, ({ agentId, status }, { paseo }) =>
    paseo.agents.ref(agentId).timeline.append({
      type: "plugin",
      id: "review-1",
      kind: "review",
      version: 1,
      data: { status },
    }),
  );
  server.handle(patchWorkspaceMetadata, async ({ workspaceId }, { paseo }) => {
    const handle = paseo.workspaces.ref(workspaceId);
    await handle.refresh();
    const before = handle.metadata;
    await handle.setMetadata({
      issues: [
        "https://github.com/getpaseo/paseo/issues/1",
        "https://github.com/getpaseo/paseo/issues/2",
      ],
      body: "Updated via plugin handle",
      draft: null,
    });
    return { before, after: handle.metadata };
  });
  return () => undefined;
}`,
  );

  const daemon = await createTestPaseoDaemon({
    agentClients: { ...createTestAgentClients(), pi: createTestAgentClient("pi") },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.4.0",
  });

  try {
    await client.connect();
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await expect(client.installDirectoryPlugin(pluginDirectory)).resolves.toMatchObject({
      id: "paseo-api",
      status: "running",
    });

    const created = await client.invokePluginRpc("paseo-api", "create", {
      path: workspaceDirectory,
    });

    expect(created).toEqual({
      workspaceId: expect.stringMatching(/^wks_/),
      agentId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    if (typeof created !== "object" || created === null) {
      throw new Error("Plugin returned an invalid creation result");
    }
    const listed = await client.invokePluginRpc("paseo-api", "list", {});
    expect(listed).toEqual({
      agentIds: expect.arrayContaining([Reflect.get(created, "agentId")]),
    });
    const agentId = Reflect.get(created, "agentId");
    await expect(
      client.invokePluginRpc("paseo-api", "append", { agentId, status: "running" }),
    ).resolves.toEqual({ seq: expect.any(Number), epoch: expect.any(String) });
    await client.invokePluginRpc("paseo-api", "append", { agentId, status: "complete" });
    const timeline = await client.fetchAgentTimeline(agentId, { projection: "projected" });
    expect(timeline.entries.filter((entry) => entry.item.type === "plugin")).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({
          type: "plugin",
          id: "review-1",
          pluginId: "paseo-api",
          data: { status: "complete" },
        }),
      }),
    ]);
    const workspaceId = Reflect.get(created, "workspaceId");
    await expect(
      client.invokePluginRpc("paseo-api", "patch-workspace-metadata", { workspaceId }),
    ).resolves.toEqual({
      before: {
        issues: ["https://github.com/getpaseo/paseo/issues/1"],
        draft: true,
      },
      after: {
        issues: [
          "https://github.com/getpaseo/paseo/issues/1",
          "https://github.com/getpaseo/paseo/issues/2",
        ],
        body: "Updated via plugin handle",
      },
    });
    await client.removePlugin("paseo-api");
    const workspaces = await client.fetchWorkspaces();
    const agents = await client.fetchAgents();
    expect(workspaces.entries).toContainEqual(
      expect.objectContaining({
        id: workspaceId,
        metadata: {
          issues: [
            "https://github.com/getpaseo/paseo/issues/1",
            "https://github.com/getpaseo/paseo/issues/2",
          ],
          body: "Updated via plugin handle",
        },
      }),
    );
    expect(agents.entries.map((entry) => entry.agent.id)).toContain(
      Reflect.get(created, "agentId"),
    );
  } finally {
    await client.close().catch(() => undefined);
    await daemon.close();
  }
}, 60_000);

test("password-protected config reload preserves startup auth and session construction does not read config", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-protected-config-reload-"));
  roots.push(home);
  const password = "synthetic-audit-password";
  const config = loadConfig(home, { env: { PASEO_PASSWORD: password, PASEO_RELAY_ENABLED: "0" } });
  const daemon = await createPaseoDaemon(
    {
      ...config,
      listen: "127.0.0.1:0",
      mcpEnabled: false,
      agentClients: createTestAgentClients(),
    },
    pino({ level: "silent" }),
    {
      builtinPlugins: new BuiltinPluginLoader(undefined, []),
      lazyTerminalWorker: true,
    },
  );
  await daemon.start();
  const target = daemon.getListenTarget();
  if (target?.type !== "tcp") throw new Error("Expected TCP daemon");
  const connect = () =>
    new DaemonClient({ url: `ws://127.0.0.1:${target.port}/ws`, password, appVersion: "0.4.0" });
  const client = connect();
  const replacement = connect();
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const configPath = path.join(home, "config.json");
    await writeFile(configPath, JSON.stringify({ daemon: { browserTools: { enabled: true } } }));
    const { result: reloaded, blockingMs } = await measureMainThreadWork(
      "daemon config reload main-thread work",
      () => client.reloadDaemonConfig(),
    );
    expect(reloaded.appliedPaths).toContain("daemon.browserTools.enabled");
    expect(blockingMs).toBeLessThan(50);
    expect((await client.getDaemonConfig()).config.browserTools.enabled).toBe(true);
    // A new physical session uses ready daemon state; corrupt config is reported only by an explicit read.
    await writeFile(configPath, "invalid JSON");
    await replacement.connect();
    await replacement.fetchAgents({ subscribe: {} });
    await expect(replacement.reloadDaemonConfig()).rejects.toThrow("Invalid JSON");
  } finally {
    await Promise.all([client.close(), replacement.close()]);
    await daemon.stop();
  }
}, 60_000);

test("daemon config reload enables and disables configured plugins without restarting", async () => {
  const pluginDirectory = await mkdtemp(path.join(tmpdir(), "paseo-reload-plugin-"));
  const paseoHomeRoot = await mkdtemp(path.join(tmpdir(), "paseo-reload-home-"));
  const paseoHome = path.join(paseoHomeRoot, ".paseo");
  roots.push(pluginDirectory, paseoHomeRoot);
  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({
      id: "reloadable-plugin",
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(pluginDirectory, "index.server.ts"),
    `export default function contribute(server: unknown) {
  void server;
  return () => undefined;
    }`,
  );

  const plugins = {
    "reloadable-plugin": { source: "directory" as const, path: pluginDirectory, enabled: true },
  };
  await mkdir(paseoHome, { recursive: true });
  await writeFile(
    path.join(paseoHome, "config.json"),
    `${JSON.stringify({ version: 1, pluginsEnabled: false, plugins }, null, 2)}\n`,
  );
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot,
    cleanup: false,
    pluginsEnabled: false,
    plugins,
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.4.0",
  });
  const configPath = path.join(daemon.paseoHome, "config.json");
  const catalogChanges = new EventEmitter();

  async function setPluginsEnabled(enabled: boolean): Promise<void> {
    const config = JSON.parse(await readFile(configPath, "utf8"));
    await writeFile(
      configPath,
      `${JSON.stringify({ ...config, pluginsEnabled: enabled }, null, 2)}\n`,
    );
  }

  try {
    await client.connect();
    const catalog = client.observeEvents(["status.plugin_catalog_changed"]);
    catalog.subscribe({
      snapshot: () => undefined,
      update: (message) => {
        if (
          message.type === "status" &&
          message.payload.status === "plugin_catalog_changed" &&
          message.payload.pluginId === "reloadable-plugin"
        ) {
          catalogChanges.emit("changed");
        }
      },
    });
    await catalog.ready;
    await expect(client.listPlugins()).resolves.toEqual([
      expect.objectContaining({ id: "reloadable-plugin", status: "disabled" }),
    ]);

    const enabled = once(catalogChanges, "changed");
    await setPluginsEnabled(true);
    await expect(client.reloadDaemonConfig()).resolves.toMatchObject({
      requestId: expect.any(String),
      appliedPaths: expect.arrayContaining(["pluginsEnabled"]),
      restartRequiredPaths: [],
      overrideControlledPaths: [],
    });
    await enabled;
    expect((await client.listPlugins()).find(({ id }) => id === "reloadable-plugin")).toMatchObject(
      { enabled: true, status: "running" },
    );

    const disabled = once(catalogChanges, "changed");

    await setPluginsEnabled(false);
    await expect(client.reloadDaemonConfig()).resolves.toEqual({
      requestId: expect.any(String),
      appliedPaths: ["pluginsEnabled"],
      restartRequiredPaths: [],
      overrideControlledPaths: [],
    });
    await disabled;
    expect((await client.listPlugins()).find(({ id }) => id === "reloadable-plugin")).toMatchObject(
      { enabled: true, status: "disabled" },
    );
    await catalog.release();
  } finally {
    await client.close().catch(() => undefined);
    await daemon.close();
  }
}, 60_000);

const ReconnectingPluginStateSchema = z.object({
  snapshots: z.array(z.string()),
  names: z.array(z.string()),
});

async function readReconnectingPluginState(client: DaemonClient) {
  return ReconnectingPluginStateSchema.parse(
    await client.invokePluginRpc("reconnecting", "state", {}),
  );
}

test("plugin host APIs and observations recover after repeated daemon-side socket closes", async () => {
  const pluginDirectory = await mkdtemp(path.join(tmpdir(), "paseo-reconnecting-plugin-"));
  const workspaceDirectory = await mkdtemp(path.join(tmpdir(), "paseo-reconnecting-workspace-"));
  roots.push(pluginDirectory, workspaceDirectory);
  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({ id: "reconnecting", requirements: { paseo: ">=0.8.0" } }),
  );
  await writeFile(
    path.join(pluginDirectory, "index.server.ts"),
    `
import { defineRpc } from "@getpaseo/plugin";
import { type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

export default function contribute(server: PluginServerContext) {
  const snapshots: string[] = [];
  const names: string[] = [];
  const snapshotWaiters = new Map<number, (id: string) => void>();
  const nameWaiters = new Map<string, (name: string) => void>();
  let reconnected = Promise.resolve();
  let release: (() => Promise<void>) | undefined;
  server.handle(defineRpc({ name: "observe", input: z.object({}), output: z.string() }), async (_, { paseo }) => {
    const { subscription } = await paseo.workspaces.list({ subscribe: {} });
    subscription.subscribe({
      snapshot: (snapshot) => {
        const id = snapshot.subscriptionId!;
        snapshots.push(id);
        snapshotWaiters.get(snapshots.length)?.(id);
        snapshotWaiters.delete(snapshots.length);
      },
      update: (message) => {
        if (message.type === "workspace_update" && message.payload.kind === "upsert") {
          const name = message.payload.workspace.name;
          names.push(name);
          nameWaiters.get(name)?.(name);
          nameWaiters.delete(name);
        }
      },
    });
    release = () => subscription.release();
    return subscription.subscriptionId!;
  });
  server.handle(defineRpc({ name: "wait-snapshot", input: z.object({ count: z.number().int().positive() }), output: z.string() }), ({ count }) => {
    const id = snapshots[count - 1];
    return id ?? new Promise<string>((resolve) => snapshotWaiters.set(count, resolve));
  });
  server.handle(defineRpc({ name: "wait-name", input: z.object({ name: z.string() }), output: z.string() }), ({ name }) => {
    return names.includes(name) ? name : new Promise<string>((resolve) => nameWaiters.set(name, resolve));
  });
  server.handle(defineRpc({ name: "state", input: z.object({}), output: z.object({ snapshots: z.array(z.string()), names: z.array(z.string()) }) }), () => ({ snapshots, names }));
  server.handle(defineRpc({ name: "probe", input: z.object({}), output: z.object({ pid: z.number(), projectIds: z.array(z.string()) }) }), async (_, { paseo }) => {
    await reconnected;
    return { pid: process.pid, projectIds: (await paseo.projects.list()).projects.map((project) => project.projectId) };
  });
  server.handle(defineRpc({ name: "release", input: z.object({}), output: z.null() }), async () => {
    await release?.();
    return null;
  });
  server.handle(defineRpc({ name: "disconnect", input: z.object({}), output: z.null() }), () => new Promise((resolve) => {
    // Inject a protocol violation through real IPC. The real daemon closes the
    // active socket, and the worker's normal transport must observe that close.
    function closed(message: { type: string }) {
      if (message.type !== "paseo_close") return;
      process.off("message", closed);
      resolve(null);
    }
    process.on("message", closed);
    reconnected = new Promise<void>((connected) => {
      function ready(message: { type: string; data?: unknown }) {
        if (message.type !== "paseo_frame" || typeof message.data !== "string") return;
        const frame = JSON.parse(message.data);
        if (frame.type !== "session" || frame.message.type !== "status" || frame.message.payload.status !== "server_info") return;
        process.off("message", ready);
        connected();
      }
      process.on("message", ready);
    });
    process.send!({ type: "paseo_frame", isBinary: false, data: JSON.stringify({
      type: "hello", clientId: "plugin:reconnecting", clientType: "cli", protocolVersion: 1,
    }) });
  }));
  return async () => { await release?.(); };
}`,
  );
  const daemon = await createTestPaseoDaemon();
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  let projectId: string | undefined;
  try {
    await client.connect();
    const opened = await client.openProject(workspaceDirectory);
    if (!opened.workspace) throw new Error(opened.error ?? "Workspace did not open");
    projectId = opened.workspace.projectId;
    const workspaceId = opened.workspace.id;
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(pluginDirectory);
    const original = await client.invokePluginRpc("reconnecting", "probe", {});
    expect(original).toEqual({ pid: expect.any(Number), projectIds: [projectId] });
    const initialId = await client.invokePluginRpc("reconnecting", "observe", {});
    const app = await client.fetchWorkspaces({ subscribe: {} });
    const appUpdates = new EventEmitter();
    app.subscription.subscribe({
      snapshot: () => undefined,
      update: (message) => {
        if (message.type === "workspace_update" && message.payload.kind === "upsert") {
          appUpdates.emit(message.payload.workspace.name);
        }
      },
    });
    await client.setWorkspaceTitle(workspaceId, "Before disconnect");
    await expect(
      client.invokePluginRpc("reconnecting", "wait-name", { name: "Before disconnect" }),
    ).resolves.toBe("Before disconnect");
    const ids = [initialId];
    for (const name of ["First recovery", "Second recovery"]) {
      await client.invokePluginRpc("reconnecting", "disconnect", {});
      const id = await client.invokePluginRpc("reconnecting", "wait-snapshot", {
        count: ids.length + 1,
      });
      ids.push(id);
      expect((await readReconnectingPluginState(client)).snapshots).toEqual(ids);
      expect(new Set(ids).size).toBe(ids.length);
      expect(app.subscription.subscriptionId).toBe(app.subscriptionId);
      const appUpdate = once(appUpdates, name);
      await client.setWorkspaceTitle(workspaceId, name);
      await expect(client.invokePluginRpc("reconnecting", "wait-name", { name })).resolves.toBe(
        name,
      );
      await appUpdate;
      expect(await client.invokePluginRpc("reconnecting", "probe", {})).toEqual(original);
    }
    await client.invokePluginRpc("reconnecting", "release", {});
    const releasedState = await client.invokePluginRpc("reconnecting", "state", {});
    await client.invokePluginRpc("reconnecting", "disconnect", {});
    expect(await client.invokePluginRpc("reconnecting", "probe", {})).toEqual(original);
    const appUpdateAfterRelease = once(appUpdates, "After release");
    await client.setWorkspaceTitle(workspaceId, "After release");
    await appUpdateAfterRelease;
    await client.invokePluginRpc("reconnecting", "probe", {});
    expect(await client.invokePluginRpc("reconnecting", "state", {})).toEqual(releasedState);
    await app.subscription.release();
    // Removal while reconnect is scheduled must stop the child, not reload it.
    await client.invokePluginRpc("reconnecting", "disconnect", {});
    await client.removePlugin("reconnecting");
    expect(await client.listPlugins()).toEqual([]);
    await expect(client.invokePluginRpc("reconnecting", "probe", {})).rejects.toThrow(
      "Plugin is not available",
    );
  } finally {
    if (projectId) await client.removeProject(projectId);
    await client.close();
    await daemon.close();
  }
}, 60_000);

test("keeps reload and enable responsive while compiling a real plugin", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-responsive-plugin-"));
  roots.push(directory);
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      "tsx",
      fileURLToPath(new URL("./test-fixtures/compile-responsiveness.e2e.ts", import.meta.url)),
      directory,
    ],
    { timeout: 20_000 },
  );
  process.stderr.write(stderr);
  const results = z
    .array(z.object({ blockingMs: z.number() }))
    .length(2)
    .parse(JSON.parse(stdout));
  for (const result of results) expect(result.blockingMs).toBeLessThan(20);
});

const orchestrationPlugin = "agent-orchestration";

test("reviews exact Python source, reuses a reviewer across stages, and reruns the saved workflow", async () => {
  const h = await setupOrchestration();
  try {
    const script = [
      'phase("Review")',
      'reviewer = agent(role="Reviewer")',
      'verdict = await reviewer(\'Respond with exactly: {"ok":false}\', {"type":"object","required":["ok"],"properties":{"ok":{"type":"boolean"}}})',
      'if not verdict["ok"]:',
      '    phase("Recheck")',
      '    verdict = await reviewer(\'Respond with exactly: {"ok":true}\', {"type":"object","required":["ok"],"properties":{"ok":{"type":"boolean"}}})',
      'print("passed" if verdict["ok"] else "failed")',
    ].join("\n");
    await h.call("orchestration.launch", { mode: "workflow", request: "Review", script });
    await expect.poll(() => h.current()?.status).toBe("approval");
    const { id: runId, digest } = h.current()!;
    expect(h.current()?.members).toHaveLength(0);
    await expect(h.call("orchestration.approve", { runId, digest: "outdated" })).rejects.toThrow();
    await h.call("orchestration.save", { runId, digest, path: "review.py" });
    await h.call(approve.name, { runId, digest });
    const finished = await h.waitForRun(runId, (run) => run.status === "done");
    expect(finished.members).toHaveLength(1);
    expect(finished.phases).toEqual(["Review", "Recheck"]);
    expect(finished.logs).toContainEqual(expect.objectContaining({ text: "passed" }));
    await h.call("orchestration.launch", { mode: "workflow", request: "Run review.py" });
    await expect.poll(() => h.current()).toMatchObject({ digest, script, status: "approval" });
  } finally {
    await h.close();
  }
}, 60_000);
const orchestrationDirectory = fileURLToPath(
  new URL("../../../../../plugins/agent-orchestration", import.meta.url),
);

async function setupOrchestration(options: Parameters<typeof createTestAgentClient>[1] = {}) {
  const daemon = await createTestPaseoDaemon({
    daemonVersion: resolveDaemonVersion(import.meta.url),
    pluginsEnabled: true,
    mcpEnabled: true,
    agentClients: {
      codex: createTestAgentClient("codex", { ...options, supportsMcpServers: true }),
      pi: createTestAgentClient("pi", { supportsMcpServers: true }),
    },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const api = createPaseoApi(client);
  try {
    await client.connect();
    await expect(client.installDirectoryPlugin(orchestrationDirectory)).resolves.toMatchObject({
      id: orchestrationPlugin,
      status: "running",
    });
    const workspace = await api.workspaces.create({
      source: { kind: "directory", path: daemon.workDir },
    });
    const parent = await workspace.agents.create({ config: { provider: "codex/gpt-5.4" } });
    const agentId = parent.id;
    let current: Run | null = null;
    const updates = new EventEmitter();
    const subscription = client.observePluginRpc(orchestrationPlugin, observeRun.name, { agentId });
    subscription.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "plugin.rpc.event") {
          current = observeRun.event.parse(message.payload.event).run;
          updates.emit("run");
        }
      },
    });
    await subscription.ready;
    const tools = new Map<string, McpClient>();
    return {
      daemon,
      agentId,
      workspace,
      client,
      current: () => current,
      // Python startup and worker creation are asynchronous. Match this run's event,
      // including a snapshot that arrived before the approval RPC returned.
      async waitForRun(runId: string, matches: (run: Run) => boolean) {
        const signal = AbortSignal.timeout(15_000);
        for (;;) {
          const run = current;
          if (run?.id === runId) {
            if (matches(run)) return run;
            if (["failed", "canceled", "done"].includes(run.status))
              throw new Error(run.error ?? "Unexpected workflow status: " + run.status);
          }
          await once(updates, "run", { signal });
        }
      },
      async tool(caller: string, name: string, args: Record<string, unknown>) {
        let mcp = tools.get(caller);
        if (!mcp) {
          mcp = new McpClient({ name: "orchestration-test", version: "1" });
          const token = daemon.daemon.agentManager.getAgentMcpToken(caller);
          if (!token) throw new Error("The test Agent has no MCP capability token");
          await mcp.connect(
            new StreamableHTTPClientTransport(
              new URL(`http://127.0.0.1:${daemon.port}/mcp/agents`),
              { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
            ),
          );
          tools.set(caller, mcp);
        }
        return mcp.callTool({ name, arguments: args });
      },
      call: (method: string, input: Record<string, unknown>) =>
        client.invokePluginRpc(orchestrationPlugin, method, { agentId, ...input }),
      async close() {
        await Promise.all([...tools.values()].map((tool) => tool.close()));
        await subscription.release();
        await api.dispose();
        await client.close();
        await daemon.close();
      },
    };
  } catch (error) {
    await api.dispose();
    await client.close();
    await daemon.close();
    throw error;
  }
}

test("opens saved workflows for review and keeps the previous edited draft in history", async () => {
  const h = await setupOrchestration();
  try {
    const script =
      'from pathlib import Path\np = Path("executions.txt")\np.write_text((p.read_text() if p.exists() else "") + "once")';
    const dir = path.join(h.daemon.workDir, "Workflows");
    await mkdir(dir);
    await writeFile(path.join(dir, "Saved review.py"), script);
    await writeFile(path.join(dir, "notes.txt"), "not a workflow");

    const root = listWorkflowFiles.output.parse(await h.call(listWorkflowFiles.name, {}));
    expect(root.entries).toContainEqual({ kind: "folder", name: "Workflows", path: "Workflows" });
    const subfolder = listWorkflowFiles.output.parse(
      await h.call(listWorkflowFiles.name, { directory: "Workflows" }),
    );
    expect(subfolder).toEqual({
      directory: "Workflows",
      parent: "",
      entries: [{ kind: "file", name: "Saved review.py", path: "Workflows/Saved review.py" }],
    });
    await expect(h.call(listWorkflowFiles.name, { directory: ".." })).rejects.toThrow(
      "inside this workspace",
    );

    const source = { kind: "file", path: "Workflows/Saved review.py" };
    await h.call(openWorkflow.name, { source });
    await expect
      .poll(() => h.current())
      .toMatchObject({
        path: source.path,
        script,
        status: "approval",
      });
    const first = h.current()!;
    await h.call(approve.name, { runId: first.id, digest: first.digest, remember: "conversation" });
    await expect.poll(() => h.current()?.status).toBe("done");

    // Opening a file explicitly means reviewing it, even when its exact bytes were remembered.
    await h.call(openWorkflow.name, { source });
    await expect.poll(() => h.current()).toMatchObject({ script, status: "approval" });
    const second = h.current()!;
    expect(second.id).not.toBe(first.id);
    expect(await readFile(path.join(h.daemon.workDir, "executions.txt"), "utf8")).toBe("once");

    const history = { kind: "history", runId: first.id };
    const edited = script + '\nprint("unsaved editor change")';
    await expect(
      h.call(openWorkflow.name, {
        source: history,
        review: { runId: second.id, digest: "stale", script: edited },
      }),
    ).rejects.toThrow("review has changed");
    await h.call(openWorkflow.name, {
      source: history,
      review: { runId: second.id, digest: second.digest, script: edited },
    });
    await expect.poll(() => h.current()?.id).not.toBe(second.id);
    expect(h.current()).toMatchObject({ script, status: "approval" });
    const opened = h.current()!;
    const recent = listWorkflowHistory.output.parse(await h.call(listWorkflowHistory.name, {}));
    expect(recent.workflows).toContainEqual(
      expect.objectContaining({ runId: second.id, status: "approval" }),
    );
    await h.call(openWorkflow.name, {
      source: { kind: "history", runId: second.id },
      review: { runId: opened.id, digest: opened.digest },
    });
    await expect.poll(() => h.current()).toMatchObject({ script: edited, status: "approval" });
    expect(await readFile(path.join(dir, "Saved review.py"), "utf8")).toBe(script);
    expect(await readFile(path.join(h.daemon.workDir, "executions.txt"), "utf8")).toBe("once");
  } finally {
    await h.close();
  }
});

test("opens a workflow from a selected directory and executes in the original workspace", async () => {
  const h = await setupOrchestration();
  const root = await mkdtemp(path.join(tmpdir(), "paseo-external-workflows-"));
  roots.push(root);
  try {
    const library = path.join(root, "Workflow library");
    await mkdir(path.join(library, "Nested"), { recursive: true });
    const externalPath = path.join(library, "Nested", "Plan.py");
    const script = 'from pathlib import Path\nPath("workflow-cwd.txt").write_text(str(Path.cwd()))';
    await writeFile(externalPath, script);
    await writeFile(path.join(root, "Outside.py"), 'print("outside the selection")');
    await symlink(path.join(root, "Outside.py"), path.join(library, "Link.py"));
    const canonicalLibrary = await realpath(library);
    const canonicalWorkspace = await realpath(h.daemon.workDir);

    const workspace = listWorkflowFiles.output.parse(await h.call(listWorkflowFiles.name, {}));
    expect(workspace.rootParent).toBe(path.dirname(canonicalWorkspace));
    const selected = listWorkflowFiles.output.parse(
      await h.call(listWorkflowFiles.name, {
        sourceDirectory: library,
      }),
    );
    expect(selected).toMatchObject({
      sourceDirectory: canonicalLibrary,
      rootParent: path.dirname(canonicalLibrary),
      entries: [{ kind: "folder", name: "Nested", path: "Nested" }],
    });
    const nested = listWorkflowFiles.output.parse(
      await h.call(listWorkflowFiles.name, {
        directory: "Nested",
        sourceDirectory: library,
      }),
    );
    expect(nested).toMatchObject({
      directory: "Nested",
      parent: "",
      entries: [{ kind: "file", name: "Plan.py", path: "Nested/Plan.py" }],
    });

    await expect(
      h.call(openWorkflow.name, {
        source: { kind: "file", path: externalPath },
      }),
    ).rejects.toThrow("inside this workspace");
    await expect(
      h.call(openWorkflow.name, {
        source: { kind: "file", path: "Link.py", sourceDirectory: library },
      }),
    ).rejects.toThrow("inside the selected folder");

    await h.call(openWorkflow.name, {
      source: { kind: "file", path: "Nested/Plan.py", sourceDirectory: library },
    });
    await expect
      .poll(() => h.current())
      .toMatchObject({
        path: await realpath(externalPath),
        script,
        status: "approval",
      });
    const opened = h.current()!;
    expect(opened.sharedDirectory).toBeUndefined();
    await h.call(approve.name, { runId: opened.id, digest: opened.digest });
    await expect.poll(() => h.current()?.status).toBe("done");
    expect(await readFile(path.join(h.daemon.workDir, "workflow-cwd.txt"), "utf8")).toBe(
      canonicalWorkspace,
    );
  } finally {
    await h.close();
  }
});

test("AI draft edits use a base revision and preserve a newer manual change", async () => {
  const h = await setupOrchestration();
  try {
    const definition = {
      version: 1,
      nodes: [
        {
          id: "wait",
          kind: "user-input",
          question: "Ready?",
          label: "Original",
          output: "answer.txt",
        },
      ],
    };
    const proposal = await h.tool(h.agentId, "workflow_propose", { task: "Approval", definition });
    expect(proposal.isError).not.toBe(true);
    await expect.poll(() => h.current()?.status).toBe("approval");
    const first = h.current()!;
    const read = await h.tool(h.agentId, "workflow_get_draft", {});
    const content =
      Array.isArray(read.content) && read.content.find((item) => item.type === "text");
    expect(content).toBeTruthy();
    if (!content || content.type !== "text") throw new Error("No workflow draft returned.");
    const { base, script } = JSON.parse(content.text);
    expect(base).toEqual({ runId: first.id, digest: first.digest });

    await h.call("orchestration.workflow.revise", {
      runId: first.id,
      digest: first.digest,
      script: script.replace("Original", "Manual"),
    });
    const stale = await h.tool(h.agentId, "workflow_propose", {
      task: "Apply AI edit",
      definition,
      base,
    });
    expect(stale.isError).toBe(true);
    expect(
      await h.tool(h.agentId, "workflow_propose", {
        task: "Apply AI edit",
        definition,
      }),
    ).toMatchObject({ isError: true });
    await expect.poll(() => h.current()?.definition?.nodes[0]?.label).toBe("Manual");
    expect(h.current()?.status).toBe("approval");
  } finally {
    await h.close();
  }
});

test("a workflow accepts a submitted result when the worker ends without a text reply", async () => {
  const release = Promise.withResolvers<void>();
  const h = await setupOrchestration({
    beforeTurnComplete: async (prompt) => {
      if (typeof prompt === "string" && prompt.includes("Respond with exactly:")) {
        await release.promise;
      }
    },
  });
  try {
    const script = 'log(await agent("Respond with exactly:", {"type":"integer"}, role="Counter"))';
    await h.call(launch.name, { mode: "workflow", request: "Count", script });
    await expect.poll(() => h.current()?.status).toBe("approval");
    const { id: runId, digest } = h.current()!;
    await h.call(approve.name, { runId, digest });
    const started = await h.waitForRun(runId, (run) => run.members[0]?.status === "running");
    const worker = started.members[0]!.agentId!;
    expect((await h.tool(worker, "workflow_finish", { value: 0 })).isError).not.toBe(true);
    release.resolve();
    const finished = await h.waitForRun(runId, (run) => run.status === "done");
    expect(finished.logs).toContainEqual(expect.objectContaining({ text: "0" }));
  } finally {
    release.resolve();
    await h.close();
  }
}, 60_000);

test("a live swarm changes its roster, wakes a group and requires an independent review before sign-off", async () => {
  const reviewGate = Promise.withResolvers<void>();
  const verified = Promise.withResolvers<void>();
  const h = await setupOrchestration({
    beforeTurnComplete: async (prompt) => {
      if (typeof prompt !== "string") return;
      if (prompt.startsWith("You are @verifier")) await reviewGate.promise;
      if (prompt.includes("independent checks passed")) verified.resolve();
    },
  });
  try {
    await h.call("orchestration.launch", { mode: "swarm", request: "Review both packages" });
    const manage = (name: string, args: Record<string, unknown>) => h.tool(h.agentId, name, args);
    const member = (name: string) => h.current()?.members.find((m) => m.id === name);
    await manage("swarm_add", {
      name: "verifier",
      kind: "verifier",
      brief: 'Test each change. Respond with exactly: {"approved":true}',
    });
    await manage("swarm_add", {
      name: "alpha",
      group: "editors",
      brief: "Check the first package.",
    });
    await expect.poll(() => member("verifier")?.status).toBe("running");
    const alphaId = member("alpha")!.agentId!;
    await manage("swarm_add", {
      name: "beta",
      group: "editors",
      brief: "Check the second package.",
    });
    await expect.poll(() => member("beta")?.status).toBe("waiting");
    await h.call(sendPost.name, {
      runId: h.current()!.id,
      to: "editors",
      text: "Respond with exactly: checked again",
    });
    await expect
      .poll(() => [member("alpha")?.result?.summary, member("beta")?.result?.summary])
      .toEqual(["checked again", "checked again"]);
    expect(member("alpha")?.agentId).toBe(alphaId);
    expect(await manage("swarm_model", { name: "alpha", model: "gpt-5.4-mini" })).not.toMatchObject(
      { isError: true },
    );
    await expect
      .poll(() => member("alpha"))
      .toMatchObject({ agentId: alphaId, model: "gpt-5.4-mini" });
    expect(h.current()?.posts).toContainEqual(
      expect.objectContaining({ recipients: ["alpha", "beta"] }),
    );
    expect(await manage("swarm_finish", { summary: "too early" })).toMatchObject({ isError: true });
    await manage("swarm_remove", { name: "beta" });
    expect(member("beta")?.status).toBe("retired");
    await expect.poll(() => member("verifier")?.agentId).toEqual(expect.any(String));
    const reviewer = member("verifier")!.agentId!;
    await h.tool(reviewer, "swarm_review", { approved: true, details: "Tests passed." });
    reviewGate.resolve();
    await verified.promise;
    await manage("swarm_finish", { summary: "Verified changes." });
    await expect
      .poll(() => h.current())
      .toMatchObject({ status: "done", summary: "Verified changes." });
  } finally {
    reviewGate.resolve();
    await h.close();
  }
}, 45_000);

test("a Codex swarm uses Pi's default model and exchanges board messages across providers", async () => {
  const h = await setupOrchestration();
  try {
    await h.call(launch.name, { mode: "swarm", request: "Check two packages" });
    const member = (name: string) => h.current()?.members.find((m) => m.id === name);
    await expect(
      h.tool(h.agentId, "swarm_add", {
        name: "scan",
        provider: "pi",
        brief: "Scan the first package.",
      }),
    ).not.toMatchObject({ isError: true });
    await expect
      .poll(() => member("scan"))
      .toMatchObject({ provider: "pi", model: "test-model", status: "waiting" });
    const scanId = member("scan")!.agentId!;
    expect((await h.client.fetchAgent({ agentId: scanId }))?.agent).toMatchObject({
      provider: "pi",
      model: "test-model",
    });
    await h.tool(h.agentId, "swarm_add", { name: "check", brief: "Check the second package." });
    await expect
      .poll(() => member("check"))
      .toMatchObject({ provider: "codex", model: "gpt-5.4", status: "waiting" });
    await expect(
      h.tool(scanId, "swarm_post", {
        to: "check",
        text: "Respond with exactly: Pi report received",
      }),
    ).not.toMatchObject({ isError: true });
    await expect.poll(() => member("check")?.result?.summary).toBe("Pi report received");
    await expect(
      h.tool(h.agentId, "swarm_model", { name: "scan", model: "test-model-alt" }),
    ).not.toMatchObject({ isError: true });
    await expect
      .poll(() => member("scan"))
      .toMatchObject({ provider: "pi", model: "test-model-alt", agentId: scanId });
    expect((await h.client.fetchAgent({ agentId: scanId }))?.agent).toMatchObject({
      provider: "pi",
      model: "test-model-alt",
    });
  } finally {
    await h.close();
  }
});

test("a swarm honors a Pi profile and reports an invalid Pi model without starting a worker", async () => {
  const h = await setupOrchestration();
  try {
    await h.client.patchDaemonConfig({
      agentProfiles: [{ id: "pi-scan", name: "Pi Scan", provider: "pi", model: "test-model-alt" }],
    });
    await h.call(launch.name, { mode: "swarm", request: "Check the selected package" });
    const member = (name: string) => h.current()?.members.find((m) => m.id === name);
    await expect(
      h.tool(h.agentId, "swarm_add", {
        name: "scan",
        profile: "Pi Scan",
        brief: "Scan the package.",
      }),
    ).not.toMatchObject({ isError: true });
    await expect
      .poll(() => member("scan"))
      .toMatchObject({ provider: "pi", model: "test-model-alt", status: "waiting" });
    await h.tool(h.agentId, "swarm_add", {
      name: "bad",
      brief: "Check a second package.",
      provider: "pi",
      model: "gpt-5.4",
    });
    await expect
      .poll(() => member("bad"))
      .toMatchObject({
        provider: "pi",
        status: "failed",
        error: 'Provider "pi" does not offer model "gpt-5.4".',
      });
    expect(member("bad")?.agentId).toBeUndefined();
    await expect(
      h.tool(h.agentId, "swarm_model", { name: "bad", model: "test-model" }),
    ).not.toMatchObject({ isError: true });
    await expect
      .poll(() => member("bad"))
      .toMatchObject({
        provider: "pi",
        model: "test-model",
        status: "waiting",
        agentId: expect.any(String),
      });
  } finally {
    await h.close();
  }
});

test("runs a saved workflow from the CLI with isolated parallel workers and a remembered approval", async () => {
  const h = await setupOrchestration();
  const cwd = h.daemon.workDir;
  const execute = promisify(execFile);
  const cli = fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url));
  const command = (...args: string[]) =>
    execute(process.execPath, [
      "--conditions=source",
      "--import",
      "tsx",
      cli,
      "run-workflow",
      h.agentId,
      ...args,
      "--json",
      "--host",
      "127.0.0.1:" + h.daemon.port,
    ]);
  try {
    await execute("git", ["init", "-b", "main"], { cwd });
    await execute(
      "git",
      [
        "-c",
        "user.email=test@example.test",
        "-c",
        "user.name=Test",
        "commit",
        "--allow-empty",
        "-m",
        "Initial",
      ],
      { cwd },
    );
    await writeFile(
      path.join(cwd, "parallel.py"),
      [
        'phase("Discover")',
        'files = await agent(\'Respond with exactly: ["b","a"]\', {"type":"array","items":{"type":"string"}}, role="Discover")',
        'phase("Review")',
        "async def review(f):",
        '    return await agent("Respond with exactly: " + f, {"type":"string"}, role=f, model="gpt-5.4-mini", workspace="branch")',
        "results = await parallel(files, review)",
        'assert results == ["b","a"]',
        'assert await pipeline(results, lambda f: f.upper()) == ["B","A"]',
        'log(args["label"], *results)',
      ].join("\n"),
    );
    const launchArgs = ["parallel.py", "--args", '{"label":"checked"}'];
    const { stdout } = await command(...launchArgs);
    const loaded = JSON.parse(stdout);
    expect(loaded).toMatchObject({ status: "approval", path: "parallel.py" });
    await command("--approve", loaded.digest, "--remember", "conversation");
    await expect.poll(() => h.current()?.status, { timeout: 15_000 }).toBe("done");
    const dirs = h
      .current()!
      .members.filter((m) => m.phase === 1)
      .map((m) => m.directory!);
    expect(new Set(dirs).size).toBe(2);
    expect(dirs).not.toContain(cwd);
    for (const directory of dirs)
      await expect(
        execute("git", ["rev-parse", "--is-inside-work-tree"], { cwd: directory }),
      ).resolves.toMatchObject({ stdout: "true\n" });
    expect(h.current()!.logs).toContainEqual({ phase: 1, text: "checked b a" });
    const followed = await command(...launchArgs, "--follow");
    const last = JSON.parse(followed.stdout.trim().split("\n").at(-1)!);
    expect(last).toMatchObject({ status: "done", digest: loaded.digest });
  } finally {
    await h.close();
  }
}, 60_000);

test("a live swarm assigns its own verifier and wakes the monitor once when review stalls", async () => {
  const monitor = Promise.withResolvers<void>();
  let wakes = 0;
  const h = await setupOrchestration({
    onStartTurn(prompt) {
      if (typeof prompt === "string" && prompt.startsWith("You are @monitor")) {
        wakes++;
        monitor.resolve();
      }
    },
  });
  try {
    await h.call("orchestration.launch", { mode: "swarm", request: "Check a package" });
    await h.tool(h.agentId, "swarm_add", { name: "author", brief: "Check the package." });
    await monitor.promise;
    await expect
      .poll(() => h.current()?.members.map((m) => [m.id, m.status]))
      .toEqual([
        ["monitor", "waiting"],
        ["author", "waiting"],
        ["verifier", "waiting"],
      ]);
    expect(wakes).toBe(1);
    expect(h.current()?.status).toBe("running");
    await h.call(cancel.name, { runId: h.current()!.id });
  } finally {
    await h.close();
  }
}, 45_000);

test("saves reusable master-worker policies, launches with a policy snapshot and supports zero-worker signoff", async () => {
  const h = await setupOrchestration();
  try {
    const saved = savePolicy.output.parse(
      await h.call(savePolicy.name, {
        policy: {
          name: "Empty Team",
          members: [],
          acceptance: { allowZeroWorkers: true },
          budget: { maxTurns: 5 },
        },
      }),
    );
    expect(saved.policy).toMatchObject({ name: "Empty Team", revision: 1 });
    await expect(
      h.call(savePolicy.name, {
        policy: { name: "Empty Team", members: [] },
      }),
    ).rejects.toThrow(/already exists/i);
    await expect(
      h.call(savePolicy.name, {
        policy: { ...saved.policy, name: "Stale" },
        expectedRevision: 99,
      }),
    ).rejects.toThrow(/changed on disk/i);
    expect(listPolicies.output.parse(await h.call(listPolicies.name, {})).policies).toContainEqual(
      expect.objectContaining({ id: saved.policy.id, name: "Empty Team" }),
    );
    await h.call(launch.name, {
      mode: "swarm",
      request: "Zero worker task",
      policyId: saved.policy.id,
    });
    await expect
      .poll(() => h.current()?.policy)
      .toMatchObject({ id: saved.policy.id, name: "Empty Team", revision: 1 });
    expect(h.current()?.budget).toMatchObject({ maxTurns: 5 });
    expect(
      await h.tool(h.agentId, "swarm_finish", { summary: "Signed off without workers" }),
    ).not.toMatchObject({ isError: true });
    await expect.poll(() => h.current()?.status).toBe("done");
    await h.call(deletePolicy.name, { id: saved.policy.id, expectedRevision: 1 });
    expect(listPolicies.output.parse(await h.call(listPolicies.name, {})).policies).toEqual([]);
    expect(providerUsage.output.parse(await h.call(providerUsage.name, {}))).toMatchObject({
      supported: expect.any(Boolean),
    });
  } finally {
    await h.close();
  }
});

test("a policy-created swarm records role defaults, usage, bounded board pages and evidence-backed review", async () => {
  const reviewGate = Promise.withResolvers<void>();
  const h = await setupOrchestration({
    beforeTurnComplete: async (prompt) => {
      if (typeof prompt === "string" && prompt.startsWith("You are @verifier"))
        await reviewGate.promise;
    },
  });
  try {
    const saved = savePolicy.output.parse(
      await h.call(savePolicy.name, {
        policy: {
          name: "Evidence Team",
          members: [
            {
              name: "alpha",
              role: "worker",
              brief: "Respond with exactly: checked",
              provider: "pi",
              model: "test-model",
              readOnly: true,
              toolsAllow: ["read"],
            },
            {
              name: "verifier",
              role: "verifier",
              brief: "Verify evidence",
              toolsAllow: ["read"],
            },
          ],
          acceptance: { requireEvidence: true },
          budget: { maxTokens: 1000 },
        },
      }),
    );
    await h.call(launch.name, {
      mode: "swarm",
      request: "Verify the work",
      policyId: saved.policy.id,
    });
    const alpha = () => h.current()?.members.find((member) => member.id === "alpha");
    await expect.poll(() => alpha()?.status).toBe("waiting");
    expect(alpha()).toMatchObject({
      provider: "pi",
      model: "test-model",
      capabilities: { readOnly: true, enforced: false },
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    expect(h.current()?.usage).toMatchObject({ inputTokens: 1, outputTokens: 1 });
    const alphaMember = alpha();
    if (!alphaMember?.agentId) throw new Error("The worker was not spawned.");
    const alphaId = alphaMember.agentId;
    expect(h.daemon.daemon.agentManager.getAgent(alphaId)?.config.toolPolicy).toMatchObject({
      unmatched: "deny",
      preapproved: expect.arrayContaining([
        { kind: "tool", name: "read" },
        { kind: "mcp", server: "paseo", tool: "swarm_read_board" },
        { kind: "mcp", server: "paseo", tool: "swarm_post" },
      ]),
    });
    expect(await h.tool(alphaId, "swarm_read_board", { limit: 2 })).not.toMatchObject({
      isError: true,
    });
    expect(
      await h.tool(alphaId, "swarm_post", { to: "coordinator", text: "worker ready" }),
    ).not.toMatchObject({ isError: true });
    const verifier = h.current()!.members.find((member) => member.kind === "verifier")!;
    await expect
      .poll(() => h.current()?.members.find((member) => member.id === verifier.id)?.status)
      .toBe("running");

    for (let i = 0; i < 4; i++) {
      await h.call(sendPost.name, {
        runId: h.current()!.id,
        to: "coordinator",
        text: "board note " + i,
      });
    }
    const pageResult = await h.tool(h.agentId, "swarm_read_board", { sinceSeq: 0, limit: 2 });
    const content = Array.isArray(pageResult.content)
      ? pageResult.content.find((item) => item.type === "text")
      : undefined;
    if (!content || content.type !== "text") throw new Error("No board returned.");
    const page = JSON.parse(content.text) as {
      posts: Array<{ seq?: number; text: string }>;
      hasMore: boolean;
    };
    expect(page.posts).toHaveLength(2);
    expect(page.hasMore).toBe(true);

    await expect
      .poll(() => h.current()?.members.find((member) => member.kind === "verifier")?.agentId)
      .toEqual(expect.any(String));
    const reviewerId = h.current()!.members.find((member) => member.kind === "verifier")!.agentId!;
    expect(h.daemon.daemon.agentManager.getAgent(reviewerId)?.config.toolPolicy).toMatchObject({
      unmatched: "deny",
      preapproved: expect.arrayContaining([
        { kind: "tool", name: "read" },
        { kind: "mcp", server: "paseo", tool: "swarm_read_board" },
        { kind: "mcp", server: "paseo", tool: "swarm_post" },
        { kind: "mcp", server: "paseo", tool: "swarm_review" },
      ]),
    });
    expect(await h.tool(reviewerId, "swarm_read_board", { limit: 2 })).not.toMatchObject({
      isError: true,
    });
    const reviewed = await h.tool(reviewerId, "swarm_review", {
      approved: true,
      details: "Checks passed",
      evidence: {
        checks: [{ name: "unit", command: "npm test", exitCode: 0, status: "passed" }],
        commitRef: "abc123",
      },
    });
    expect(reviewed).not.toMatchObject({ isError: true });
    reviewGate.resolve();
    await expect
      .poll(() => h.current()?.members.find((member) => member.id === "verifier")?.status)
      .toBe("waiting");
    expect(h.current()?.verdicts?.at(-1)).toMatchObject({
      approved: true,
      source: "tool",
      evidence: {
        commitRef: "abc123",
        checks: [{ name: "unit", status: "passed" }],
      },
    });
    await expect
      .poll(() => h.current()?.needsMe?.some((item) => item.kind === "needs-signoff"))
      .toBe(true);
    expect(
      await h.tool(h.agentId, "swarm_finish", { summary: "Evidence verified" }),
    ).not.toMatchObject({ isError: true });
    await expect.poll(() => h.current()?.status).toBe("done");
  } finally {
    reviewGate.resolve();
    await h.close();
  }
}, 45_000);

test("a swarm rebuilds archived or deleted member agents and branch workspaces with a new generation", async () => {
  const h = await setupOrchestration();
  const cwd = h.daemon.workDir;
  const execute = promisify(execFile);
  try {
    await execute("git", ["init", "-b", "main"], { cwd });
    await execute(
      "git",
      [
        "-c",
        "user.email=test@example.test",
        "-c",
        "user.name=Test",
        "commit",
        "--allow-empty",
        "-m",
        "Initial",
      ],
      { cwd },
    );
    await h.call(launch.name, { mode: "swarm", request: "Rebuild members" });
    await h.tool(h.agentId, "swarm_add", {
      name: "local",
      brief: "Respond with exactly: local",
      workspace: "inherit",
    });
    await h.tool(h.agentId, "swarm_add", {
      name: "isolated",
      brief: "Respond with exactly: isolated",
      workspace: "branch",
    });
    const member = (name: string) => h.current()?.members.find((entry) => entry.id === name);
    await expect.poll(() => member("local")?.status).toBe("waiting");
    await expect.poll(() => member("isolated")?.status).toBe("waiting");
    const localOld = member("local")!.agentId!;
    const isolatedOld = member("isolated")!.agentId!;
    const isolatedDirectory = member("isolated")!.directory;
    await h.client.archiveAgent(localOld);
    await h.client.deleteAgent(isolatedOld);
    const runId = h.current()!.id;
    await h.call(sendPost.name, { runId, to: "local", text: "resend local" });
    await h.call(sendPost.name, { runId, to: "isolated", text: "resend isolated" });
    await expect.poll(() => member("local")?.agentId).not.toBe(localOld);
    await expect.poll(() => member("isolated")?.agentId).not.toBe(isolatedOld);
    await expect.poll(() => member("local")?.status).toBe("waiting");
    await expect.poll(() => member("isolated")?.status).toBe("waiting");
    expect(member("local")?.generation).toBe(2);
    expect(member("isolated")?.generation).toBe(2);
    expect(member("local")?.result?.summary).toContain("local");
    expect(member("isolated")?.result?.summary).toContain("isolated");
    expect(member("isolated")?.directory).not.toBe(isolatedDirectory);
    await h.call(cancel.name, { runId });
  } finally {
    await h.close();
  }
}, 60_000);

test("remembered workspace approval follows the reviewed bytes even if the file changes on disk", async () => {
  const h = await setupOrchestration();
  try {
    const file = path.join(h.daemon.workDir, "audit.py");
    const original = 'log("reviewed")\n';
    const replacement = 'log("changed")\n';
    const launchFile = (agentId: string) =>
      h.call("orchestration.launch", { agentId, mode: "workflow", request: "audit.py" });
    const runFor = async (agentId: string) =>
      inspect.output.parse(await h.call(inspect.name, { agentId })).run;
    await writeFile(file, original);
    await launchFile(h.agentId);
    const first = (await runFor(h.agentId))!;
    expect(first).toMatchObject({ status: "approval", script: original });
    await writeFile(file, replacement);
    await h.call(approve.name, { runId: first.id, digest: first.digest, remember: "workspace" });
    await expect
      .poll(() => h.current())
      .toMatchObject({ status: "done", logs: [{ text: "reviewed" }] });

    const other = await h.workspace.agents.create({ config: { provider: "codex/gpt-5.4" } });
    await launchFile(other.id);
    const changed = (await runFor(other.id))!;
    expect(changed).toMatchObject({ status: "approval", script: replacement, logs: [] });
    expect(changed.digest).not.toBe(first.digest);
    await expect(
      h.call(approve.name, { agentId: other.id, runId: changed.id, digest: first.digest }),
    ).rejects.toThrow(/review/i);
    await h.call(cancel.name, { agentId: other.id, runId: changed.id });
    await writeFile(file, original);
    await launchFile(other.id);
    await expect
      .poll(() => runFor(other.id))
      .toMatchObject({ status: "done", digest: first.digest, logs: [{ text: "reviewed" }] });
    expect(h.current()?.id).toBe(first.id);
  } finally {
    await h.close();
  }
}, 45_000);

test("two simultaneous approvals run Python exactly once and a stale cancel cannot stop the next run", async () => {
  const h = await setupOrchestration();
  try {
    const script = 'with open("executions.txt", "ab") as f:\n    f.write(b"once\\n")';
    await h.call("orchestration.launch", { mode: "workflow", request: "Count executions", script });
    const first = inspect.output.parse(await h.call(inspect.name, {})).run!;
    const allow = () =>
      h.call(approve.name, { runId: first.id, digest: first.digest, remember: "conversation" });
    const decisions = await Promise.allSettled([allow(), allow()]);
    expect(decisions.map((d) => d.status).sort()).toEqual(["fulfilled", "rejected"]);
    await h.waitForRun(first.id, (run) => run.status === "done");
    expect(await readFile(path.join(h.daemon.workDir, "executions.txt"), "utf8")).toBe("once\n");

    await h.call("orchestration.launch", {
      mode: "workflow",
      request: "Next",
      script: 'log("next")',
    });
    const next = inspect.output.parse(await h.call(inspect.name, {})).run!;
    expect(next.id).not.toBe(first.id);
    await expect(h.call(cancel.name, { runId: first.id })).rejects.toThrow();
    await h.call(approve.name, { runId: next.id, digest: next.digest });
    const finished = await h.waitForRun(next.id, (run) => run.status === "done");
    expect(finished.logs).toMatchObject([{ text: "next" }]);
  } finally {
    await h.close();
  }
}, 45_000);

test.each(["swarm", "workflow"] as const)(
  "a user launching a %s task reaches the coordinator as a user message",
  async (mode) => {
    const received = Promise.withResolvers<string>();
    const h = await setupOrchestration({
      onStartTurn(prompt) {
        if (typeof prompt === "string" && prompt.includes("Review fixture 719"))
          received.resolve(prompt);
      },
    });
    try {
      await h.call("orchestration.launch", { mode, request: "Review fixture 719" });
      const prompt = await received.promise;
      expect(prompt).toMatch(
        mode === "swarm" ? /^Coordinate a live Paseo swarm/ : /^\[Paseo workflow /,
      );
      expect(prompt.trimEnd().endsWith("Review fixture 719")).toBe(true);
    } finally {
      await h.close();
    }
  },
  30_000,
);

test("a failed parallel worker cancels its active sibling before the next Python phase", async () => {
  const slowStarted = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<void>();
  const h = await setupOrchestration({
    onInterrupt() {
      interrupted.resolve();
    },
    async beforeTurnComplete(prompt) {
      if (typeof prompt !== "string") return;
      if (prompt.endsWith("SLOW_FIXTURE")) {
        slowStarted.resolve();
        await interrupted.promise;
      } else if (prompt.endsWith("Respond with exactly: invalid")) {
        await slowStarted.promise;
      }
    },
  });
  try {
    const script = [
      'phase("Read")',
      "async def check(name):",
      '    prompt = "SLOW_FIXTURE" if name == "slow" else "Respond with exactly: invalid"',
      '    return await agent(prompt, {"type": "integer"}, role=name)',
      'await parallel(["slow", "bad"], check)',
      'phase("Publish")',
      'log("unreachable")',
    ].join("\n");
    await h.call("orchestration.launch", {
      mode: "workflow",
      request: "Parallel validation",
      script,
    });
    const run = inspect.output.parse(await h.call(inspect.name, {})).run!;
    await h.call(approve.name, { runId: run.id, digest: run.digest });
    await expect
      .poll(() => h.current(), { timeout: 12_000 })
      .toMatchObject({
        status: "failed",
        phases: ["Read"],
        logs: [],
        error: expect.stringContaining("Invalid workflow result"),
        members: expect.arrayContaining([
          expect.objectContaining({ id: "slow", status: "canceled" }),
          expect.objectContaining({ id: "bad", status: "failed" }),
        ]),
      });
    const slowId = h.current()!.members.find((m) => m.id === "slow")!.agentId!;
    const error = h.current()!.error!;
    expect(error.split("\n")[0]).toContain("Invalid workflow result");
    expect(error).not.toContain("Event loop is closed");
    expect((await h.client.fetchAgent({ agentId: slowId }))?.agent.archivedAt).toEqual(
      expect.any(String),
    );
  } finally {
    interrupted.resolve();
    await h.close();
  }
}, 45_000);

test("a verifier must review the new worker result when a revision changes during its review", async () => {
  const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let reviews = 0;
  const h = await setupOrchestration({
    async beforeTurnComplete(prompt) {
      if (typeof prompt !== "string" || !prompt.startsWith("You are @verifier")) return;
      const index = reviews++;
      entered[index].resolve();
      await release[index].promise;
    },
  });
  try {
    await h.call("orchestration.launch", { mode: "swarm", request: "Review iterative changes" });
    await h.tool(h.agentId, "swarm_add", { name: "author", brief: "Review the fixture." });
    await entered[0].promise;
    const member = (name: string) => h.current()!.members.find((m) => m.id === name)!;
    const check = (approved: boolean, details: string) =>
      h.tool(member("verifier").agentId!, "swarm_review", { approved, details });
    const finish = () => h.tool(h.agentId, "swarm_finish", { summary: "Reviewed revision two" });
    await check(true, "Version one passed.");
    await h.call(sendPost.name, {
      runId: h.current()!.id,
      to: "author",
      text: "Respond with exactly: revision two",
    });
    await expect.poll(() => member("author").result?.summary).toBe("revision two");
    release[0].resolve();
    await entered[1].promise;
    expect(await finish()).toMatchObject({ isError: true });
    expect(
      await h.tool(member("author").agentId!, "swarm_review", {
        approved: true,
        details: "self review",
      }),
    ).toMatchObject({ isError: true });
    expect(h.current()!.posts.some((p) => p.text === "self review")).toBe(false);
    await check(true, "Version two passed.");
    release[1].resolve();
    await expect.poll(() => member("verifier").status).toBe("waiting");
    expect(await finish()).not.toMatchObject({ isError: true });
    await expect.poll(() => h.current()?.status).toBe("done");
    expect(reviews).toBe(2);
  } finally {
    release.forEach((gate) => gate.resolve());
    await h.close();
  }
}, 45_000);

test.each(["swarm", "workflow"] as const)(
  "a coordinator failure releases the %s run for a retry",
  async (mode) => {
    const h = await setupOrchestration();
    try {
      await h.call("orchestration.launch", { mode, request: "Emit a turn failure" });
      await expect
        .poll(() => h.current())
        .toMatchObject({
          status: "failed",
          error: expect.stringContaining("Requested fake provider failure"),
        });
      await h.call("orchestration.launch", {
        mode: "workflow",
        request: "Retry",
        script: 'log("recovered")',
      });
      const next = inspect.output.parse(await h.call(inspect.name, {})).run!;
      await h.call(approve.name, { runId: next.id, digest: next.digest });
      await expect
        .poll(() => h.current())
        .toMatchObject({ status: "done", logs: [{ text: "recovered" }] });
    } finally {
      await h.close();
    }
  },
  30_000,
);

test("a swarm in a plain directory can recover from a Git workspace request", async () => {
  const h = await setupOrchestration();
  try {
    await h.call("orchestration.launch", {
      mode: "swarm",
      request: "Check the text in this directory",
    });
    await h.tool(h.agentId, "swarm_add", {
      name: "isolated",
      brief: "Check the file.",
      workspace: "branch",
    });
    const member = (name: string) => h.current()?.members.find((m) => m.id === name);
    await expect
      .poll(() => member("isolated"))
      .toMatchObject({
        status: "failed",
        error: expect.stringMatching(/Git repository.*inherit/i),
      });
    expect(await h.tool(h.agentId, "swarm_remove", { name: "isolated" })).not.toMatchObject({
      isError: true,
    });
    await h.tool(h.agentId, "swarm_add", {
      name: "local",
      brief: "Respond with exactly: recovered",
      workspace: "inherit",
    });
    await expect
      .poll(() => member("local"))
      .toMatchObject({ status: "waiting", result: { summary: "recovered" } });
    expect(member("isolated")?.status).toBe("retired");
    expect(
      h.current()!.posts.filter((p) => p.from === "isolated" && p.text.includes("Git repository")),
    ).toHaveLength(1);
    await h.call(cancel.name, { runId: h.current()!.id });
  } finally {
    await h.close();
  }
}, 30_000);

test("a Python workflow rejects invalid worker output and stops its interpreter on cancellation", async () => {
  const h = await setupOrchestration();
  try {
    const start = async (script: string) => {
      await h.call("orchestration.launch", { mode: "workflow", request: "Check results", script });
      await expect.poll(() => h.current()?.status).toBe("approval");
      const { id, digest } = h.current()!;
      await h.call(approve.name, { runId: id, digest });
      return id;
    };
    await start('await agent("Respond with exactly: invalid", {"type":"integer"})');
    await expect
      .poll(() => h.current())
      .toMatchObject({
        status: "failed",
        error: expect.stringContaining("Invalid workflow result"),
      });
    const id = await start("import os, asyncio\nlog(os.getpid())\nawait asyncio.sleep(60)");
    await expect.poll(() => h.current()?.logs?.length).toBe(1);
    const pid = Number(h.current()!.logs![0].text);
    await h.call(cancel.name, { runId: id });
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return "alive";
        } catch (error) {
          return (error as NodeJS.ErrnoException).code;
        }
      })
      .toBe("ESRCH");
    await expect.poll(() => h.current()?.status).toBe("canceled");
  } finally {
    await h.close();
  }
}, 45_000);

test("a Paseo dynamic workflow waits for approval and fans out with a prior phase's output", async () => {
  const reviewed: string[] = [];
  const onStartTurn: NonNullable<Parameters<typeof createTestAgentClient>[1]>["onStartTurn"] = (
    prompt,
  ) => {
    const text = typeof prompt === "string" ? prompt : "";
    const item = /^Item to process \(data\): (.*)$/m.exec(text);
    if (item) reviewed.push(JSON.parse(item[1]));
  };
  const h = await setupOrchestration({ onStartTurn });
  try {
    const phases = [
      {
        name: "Find files",
        tasks: [
          {
            id: "find",
            prompt: 'Respond with exactly: {"summary":"Two files","items":["one.ts","two.ts"]}',
          },
        ],
      },
      {
        name: "Review",
        each: { from: "find", prompt: 'Respond with exactly: {"summary":"Reviewed"}' },
      },
    ];
    await h.call(prepare.name, {
      mode: "workflow",
      request: `Respond with exactly: ${JSON.stringify({ phases })}`,
    });
    await expect
      .poll(() => h.current())
      .toMatchObject({ status: "approval", members: [], plan: { phases } });
    expect(reviewed).toEqual([]);
    await h.call(approve.name, { runId: h.current()?.id });
    await expect
      .poll(() => h.current())
      .toMatchObject({
        status: "done",
        members: [
          { id: "find", status: "done", result: { items: ["one.ts", "two.ts"] } },
          { id: "find[1]", status: "done", result: { summary: "Reviewed" } },
          { id: "find[2]", status: "done", result: { summary: "Reviewed" } },
        ],
      });
    expect(reviewed.sort()).toEqual(["one.ts", "two.ts"]);
  } finally {
    await h.close();
  }
});

test("a Paseo swarm gives workers a scoped board and reopens a peer's completed turn for a directed message", async () => {
  const gate = Promise.withResolvers<void>();
  const followUp = Promise.withResolvers<string>();
  const h = await setupOrchestration({
    beforeTurnComplete: async (prompt) => {
      if (typeof prompt !== "string") return;
      if (prompt.startsWith("Role: verifier\n")) await gate.promise;
      if (prompt.startsWith("Continue your assignment.")) followUp.resolve(prompt);
    },
  });
  try {
    const phases = [
      {
        name: "Check",
        tasks: [
          { id: "parser", prompt: 'Respond with exactly: {"summary":"Ready"}' },
          { id: "verifier", prompt: 'Respond with exactly: {"summary":"Checked"}' },
        ],
      },
    ];
    await h.call(prepare.name, {
      mode: "swarm",
      request: `Respond with exactly: ${JSON.stringify({ phases })}`,
    });
    await expect.poll(() => h.current()?.status).toBe("approval");
    const runId = h.current()?.id;
    await h.call(approve.name, { runId });
    await expect
      .poll(() => h.current()?.members)
      .toMatchObject([
        { id: "parser", status: "done" },
        { id: "verifier", status: "running", agentId: expect.any(String) },
      ]);
    const verifierId = h.current()?.members[1].agentId;
    if (!verifierId) throw new Error("The verifier has no Agent ID");
    const posted = await h.tool(verifierId, "swarm_post", {
      to: "parser",
      text: "Please confirm the parser check.",
    });
    expect(posted).toMatchObject({ content: [{ type: "text", text: "Posted to the board." }] });
    await expect(followUp.promise).resolves.toContain("Please confirm the parser check.");
    await h.call(sendPost.name, { runId, text: "Checks noted." });
    await expect
      .poll(() => h.current()?.posts)
      .toEqual([
        { id: 1, from: "verifier", to: "parser", text: "Please confirm the parser check." },
        { id: 2, from: "You", text: "Checks noted." },
      ]);
    await h.call(cancel.name, { runId });
    await expect.poll(() => h.current()?.status).toBe("canceled");
  } finally {
    gate.resolve();
    await h.close();
  }
});
