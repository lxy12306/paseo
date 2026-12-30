import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { PluginRuntime } from "./runtime.js";

const temporaryDirectories: string[] = [];

async function createPlugin(id: string, source: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-"));
  temporaryDirectories.push(directory);
  await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id }), "utf8");
  await writeFile(path.join(directory, "index.server.ts"), source, "utf8");
  return directory;
}

function createReloadChild(
  name: string,
  events: string[],
  methods: string[] = [],
  providers: Array<{ id: string; label: string }> = [],
  sent: unknown[] = [],
) {
  const listeners = new Map<string, Array<(message: never) => void>>();
  const emit = (event: string, message?: unknown, signal?: unknown) => {
    for (const listener of listeners.get(event) ?? []) listener(message as never);
    void signal;
  };
  return {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    connected: true,
    killed: false,
    send(message: { type: string }, callback?: (error: Error | null) => void) {
      sent.push(message);
      callback?.(null);
      if (message.type === "initialize") {
        events.push(`start:${name}`);
        queueMicrotask(() => emit("message", { type: "ready", methods, providers }));
      }
      if (message.type === "shutdown") {
        events.push(`shutdown:${name}`);
        this.connected = false;
        queueMicrotask(() => {
          events.push(`exit:${name}`);
          emit("close", null);
        });
      }
      return true;
    },
    kill() {
      this.killed = true;
      this.connected = false;
      queueMicrotask(() => emit("close", null));
      return true;
    },
    disconnect() {
      this.connected = false;
    },
    on(event: string, listener: (message: never) => void) {
      const registered = listeners.get(event) ?? [];
      registered.push(listener);
      listeners.set(event, registered);
      return this;
    },
    emitMessage(message: unknown) {
      emit("message", message);
    },
    exit(code: number | null = null) {
      this.connected = false;
      emit("close", code, null);
    },
  };
}

function createTestRuntime(
  dependencies: NonNullable<ConstructorParameters<typeof PluginRuntime>[2]> = {},
  logger = pino({ level: "silent" }),
  version = "0.4.0",
): PluginRuntime {
  return new PluginRuntime(logger, version, {
    ...dependencies,
    sessionHost: dependencies.sessionHost ?? {
      sendPluginNotification: () => ({ status: "delivered" }),
      async attachPluginSocket(_pluginId, socket) {
        const closed = new Promise<void>((resolve) => socket.once("close", resolve));
        socket.on("message", (data) => {
          if (typeof data !== "string") return;
          const message = JSON.parse(data);
          if (message.type !== "hello") return;
          socket.send(
            JSON.stringify({
              type: "session",
              message: {
                type: "status",
                payload: {
                  status: "server_info",
                  serverId: "plugin-test",
                  hostname: "plugin-test",
                  version,
                  features: {},
                },
              },
            }),
          );
        });
        return { closed };
      },
    },
  });
}

function hasRestrictedProbeResponse(messages: unknown[], requestId?: string): boolean {
  return messages.some((message) => {
    const entry = message as { type?: string; requestId?: string };
    return (
      entry.type === "host.restricted_probe.response" &&
      (requestId === undefined || entry.requestId === requestId)
    );
  });
}

function catalogHasPlugin(runtime: PluginRuntime, pluginId: string): boolean {
  return runtime.catalog().some((item) => item.id === pluginId);
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe("PluginRuntime restricted probes", () => {
  it("aborts outstanding restricted probes when the plugin stops", async () => {
    const directory = await createPlugin(
      "probe-stop",
      `export default function contribute() { return () => undefined; }`,
    );
    const controlDirectory = await createPlugin(
      "probe-control",
      `export default function contribute() { return () => undefined; }`,
    );
    const sentA: unknown[] = [];
    const sentB: unknown[] = [];
    const childA = createReloadChild("probe-stop", [], [], [], sentA);
    const childB = createReloadChild("probe-control", [], [], [], sentB);
    const children = [childA, childB];
    const records = new Map<
      string,
      {
        signal: AbortSignal;
        resolve: (result: { reply: string; complete: boolean } | undefined) => void;
        aborts: number;
        cleanups: number;
      }
    >();
    const runtime = createTestRuntime({
      spawnChild: () => children.shift() as never,
      restrictedProbe: (agentId, _request, signal) => {
        const deferred = Promise.withResolvers<{ reply: string; complete: boolean } | undefined>();
        const record = {
          signal,
          resolve: deferred.resolve,
          aborts: 0,
          cleanups: 0,
        };
        signal.addEventListener(
          "abort",
          () => {
            record.aborts += 1;
            record.cleanups += 1;
          },
          { once: true },
        );
        records.set(agentId, record);
        return deferred.promise;
      },
    });
    try {
      await runtime.startPlugin("probe-stop", directory);
      await runtime.startPlugin("probe-control", controlDirectory);
      childA.emitMessage({
        type: "host.restricted_probe.request",
        requestId: "shared-request",
        agentId: "agent-a",
        prompt: "Reply with OK",
      });
      childB.emitMessage({
        type: "host.restricted_probe.request",
        requestId: "shared-request",
        agentId: "agent-b",
        prompt: "Reply with OK",
      });
      await expect.poll(() => records.size).toBe(2);
      expect(records.get("agent-a")?.signal.aborted).toBe(false);
      expect(records.get("agent-b")?.signal.aborted).toBe(false);

      await runtime.stopPluginById("probe-stop");
      expect(records.get("agent-a")?.signal.aborted).toBe(true);
      expect(records.get("agent-a")?.aborts).toBe(1);
      expect(records.get("agent-a")?.cleanups).toBe(1);
      expect(records.get("agent-b")?.signal.aborted).toBe(false);

      // Late completion and a repeated stop neither respond nor clean twice.
      records.get("agent-a")!.resolve({ reply: "late", complete: true });
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(
        sentA.filter(
          (message) => (message as { type?: string }).type === "host.restricted_probe.response",
        ),
      ).toHaveLength(0);
      await expect(runtime.stopPluginById("probe-stop")).resolves.toBe(false);
      await expect(runtime.stopPluginById("probe-stop")).resolves.toBe(false);
      expect(records.get("agent-a")?.aborts).toBe(1);
      expect(records.get("agent-a")?.cleanups).toBe(1);

      // Requests received after closing are not registered.
      childA.emitMessage({
        type: "host.restricted_probe.request",
        requestId: "after-close",
        agentId: "agent-after",
        prompt: "Reply with OK",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(records.has("agent-after")).toBe(false);

      // The other instance keeps working independently.
      records.get("agent-b")!.resolve({ reply: "OK", complete: true });
      await expect.poll(() => hasRestrictedProbeResponse(sentB)).toBe(true);
      expect(records.get("agent-b")?.aborts).toBe(0);
    } finally {
      records.get("agent-a")?.resolve(undefined);
      records.get("agent-b")?.resolve(undefined);
      await runtime.stopAll();
    }
  });

  it("aborts outstanding restricted probes when the plugin child exits", async () => {
    const directory = await createPlugin(
      "probe-close",
      `export default function contribute() { return () => undefined; }`,
    );
    const sentOld: unknown[] = [];
    const sentNew: unknown[] = [];
    const oldChild = createReloadChild("probe-close-old", [], [], [], sentOld);
    const newChild = createReloadChild("probe-close-new", [], [], [], sentNew);
    const children = [oldChild, newChild];
    const records = new Map<
      string,
      {
        signal: AbortSignal;
        resolve: (result: { reply: string; complete: boolean } | undefined) => void;
        aborts: number;
        cleanups: number;
      }
    >();
    const runtime = createTestRuntime({
      spawnChild: () => children.shift() as never,
      restrictedProbe: (agentId, _request, signal) => {
        const deferred = Promise.withResolvers<{ reply: string; complete: boolean } | undefined>();
        const record = { signal, resolve: deferred.resolve, aborts: 0, cleanups: 0 };
        signal.addEventListener(
          "abort",
          () => {
            record.aborts += 1;
            record.cleanups += 1;
          },
          { once: true },
        );
        records.set(agentId, record);
        return deferred.promise;
      },
    });
    try {
      await runtime.startPlugin("probe-close", directory);
      oldChild.emitMessage({
        type: "host.restricted_probe.request",
        requestId: "same-request",
        agentId: "old-agent",
        prompt: "Reply with OK",
      });
      await expect.poll(() => records.has("old-agent")).toBe(true);
      oldChild.exit(17);
      await expect.poll(() => records.get("old-agent")?.signal.aborted === true).toBe(true);
      expect(records.get("old-agent")?.aborts).toBe(1);
      expect(records.get("old-agent")?.cleanups).toBe(1);
      await expect.poll(() => catalogHasPlugin(runtime, "probe-close")).toBe(false);

      // A late close is idempotent and late completion from the old instance is suppressed.
      oldChild.exit(17);
      records.get("old-agent")!.resolve({ reply: "late", complete: true });
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(records.get("old-agent")?.aborts).toBe(1);
      expect(records.get("old-agent")?.cleanups).toBe(1);
      expect(hasRestrictedProbeResponse(sentOld)).toBe(false);

      // A replacement instance with the same plugin id reuses the request id normally.
      await runtime.startPlugin("probe-close", directory);
      newChild.emitMessage({
        type: "host.restricted_probe.request",
        requestId: "same-request",
        agentId: "new-agent",
        prompt: "Reply with OK",
      });
      await expect.poll(() => records.has("new-agent")).toBe(true);
      expect(records.get("new-agent")?.signal.aborted).toBe(false);
      records.get("new-agent")!.resolve({ reply: "OK", complete: true });
      await expect.poll(() => hasRestrictedProbeResponse(sentNew, "same-request")).toBe(true);
      expect(records.get("new-agent")?.aborts).toBe(0);

      // Late messages from the closed instance are ignored.
      oldChild.emitMessage({
        type: "host.restricted_probe.request",
        requestId: "late-request",
        agentId: "late-agent",
        prompt: "Reply with OK",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(records.has("late-agent")).toBe(false);
    } finally {
      records.get("old-agent")?.resolve(undefined);
      records.get("new-agent")?.resolve(undefined);
      await runtime.stopAll();
    }
  });
});
