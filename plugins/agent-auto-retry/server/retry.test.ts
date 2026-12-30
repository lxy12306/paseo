import { retryFailures } from "../../test/retry-failures.fixture.js";
import { setTimeout as delay } from "node:timers/promises";
import type {
  PluginServerContext,
  PluginHookEvents,
  PluginHookContext,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import { expect, test, vi } from "vitest";
import contribute from "../index.server.js";
import { enabledKey } from "../shared/settings.js";

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));

type After = (
  event: PluginHookEvents["agent.turn.after"],
  context: PluginHookContext,
) => Promise<void>;

function fixture() {
  const metadata: Record<string, boolean> = { [enabledKey]: true };
  const snapshot = {
    id: "main",
    status: "error",
    metadata,
    labels: {},
    pendingPermissions: [] as object[],
    activeTurn: null,
    archivedAt: null as string | null,
    nextTurnPending: false,
  };
  const entries = [
    {
      turnId: "t1",
      item: { type: "user_message", text: "Fix the editor", clientMessageId: "user" },
    },
  ];
  const queue = { items: [] as object[], held: false };
  type Update = { kind: "upsert"; agent: typeof snapshot } | { kind: "remove"; agentId: string };
  const listeners = new Set<(update: Update) => void>();
  function subscribe(listener: (update: Update) => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
  function disable() {
    delete metadata[enabledKey];
    for (const listener of listeners)
      listener({ kind: "upsert", agent: { ...snapshot, metadata: { ...metadata } } });
  }
  const handle = {
    refresh: vi.fn(async () => ({ agent: snapshot })),
    timeline: { refetch: vi.fn(async () => ({ entries })) },
    queue: { list: vi.fn(async () => queue) },
    startTurn: vi.fn(async (_prompt: string, _options: { messageId: string }) => "retry-turn"),
  };
  const addHook = vi.fn((_name: string, _handler: After) => vi.fn());
  const dispose = contribute({ addHook } as unknown as PluginServerContext);
  const [name, after] = addHook.mock.calls[0];
  expect(name).toBe("agent.turn.after");
  const ref = vi.fn((id: string) => {
    expect(id).toBe("main");
    return handle;
  });
  const controller = new AbortController();
  const context = {
    paseo: { agents: { ref, subscribe } },
    signal: controller.signal,
  } as unknown as PluginHookContext;
  const fire = (
    outcome: PluginTurnOutcome = {
      kind: "failed",
      error: { message: "stream disconnected before completion" },
    },
    turnId: string | null = "t1",
  ) =>
    after(
      {
        agent: {
          id: "main",
          metadata: { ...metadata },
          provider: "codex",
          background: false,
          workspaceId: "w",
          parentAgentId: null,
          title: null,
          cwd: "/tmp",
        },
        turnId,
        outcome,
      },
      context,
    );
  return {
    handle,
    fire,
    snapshot,
    metadata,
    entries,
    dispose,
    queue,
    ref,
    controller,
    disable,
    listeners,
  };
}

test("R26.1 六连资源耗尽在第六次等待二十秒并可取消", async () => {
  const failure = {
    kind: "failed",
    error: { message: "Error: RetriableError: [resource_exhausted] Error" },
  } as const;
  const wait = vi.mocked(delay);
  for (const mode of ["expire", "disabled", "stopped"]) {
    const { fire, handle, entries, metadata, controller, dispose, disable, listeners } = fixture();
    function cancelRetry(reason: string) {
      if (reason === "disabled") disable();
      else controller.abort();
    }
    metadata[enabledKey] = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      wait.mockImplementation(async (ms, value, options) => {
        const signal = options?.signal;
        signal?.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          function abort() {
            clearTimeout(timer);
            reject(signal?.reason);
          }
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", abort);
            resolve();
          }, ms);
          signal?.addEventListener("abort", abort, { once: true });
        });
        return value;
      });

      for (const [i, ms] of [3000, 6000, 10000, 15000, 20000, 20000].entries()) {
        const turnId = entries[0].turnId;
        wait.mockClear();
        let settled = false;
        const done = fire(failure, turnId).then(() => {
          settled = true;
          return true;
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(wait, `${mode} attempt ${i + 1}`).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);
        if (i === 5) {
          // Cancel only after the sixth retry has entered the extended wait.
          await vi.advanceTimersByTimeAsync(3000);
          expect(wait.mock.calls.map(([delayMs]) => delayMs)).toEqual([3000, 17000]);
          expect(vi.getTimerCount()).toBe(1);
          expect(settled).toBe(false);
          expect(handle.startTurn).toHaveBeenCalledTimes(5);
        }
        if (i === 5 && mode !== "expire") {
          cancelRetry(mode);
          await vi.advanceTimersByTimeAsync(0);
          expect(vi.getTimerCount(), mode).toBe(0);
          expect(settled, mode).toBe(true);
          await done;
          expect(listeners.size).toBe(0);
          await vi.advanceTimersByTimeAsync(20001);
          expect(handle.startTurn).toHaveBeenCalledTimes(5);
          break;
        }
        await vi.advanceTimersByTimeAsync(ms - (i === 5 ? 3000 : 0) - 1);
        expect(handle.startTurn).toHaveBeenCalledTimes(i);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(handle.startTurn).toHaveBeenCalledTimes(i + 1);
        await done;
        expect(listeners.size).toBe(0);
        const [text, { messageId }] = handle.startTurn.mock.calls[i];
        expect(text).toContain(`【自动重试 ${i + 1}/∞】`);
        expect(messageId).toBe(`agent-auto-retry:v2:${i + 1}:main:${turnId}`);
        entries[0] = {
          turnId: `retry-${i + 1}`,
          item: { type: "user_message", text, clientMessageId: messageId },
        };
      }
      if (mode === "expire") {
        await vi.advanceTimersByTimeAsync(20001);
        expect(handle.startTurn).toHaveBeenCalledTimes(6);
      }
    } finally {
      controller.abort();
      dispose();
      wait.mockReset();
      vi.useRealTimers();
    }
  }
});

test("retry consecutive disconnects with backoff, continue beyond five and reset for a new request", async () => {
  const { fire, handle, entries } = fixture();
  const failure = {
    kind: "failed",
    error: {
      message:
        "stream disconnected before completion: Transport error: network error: error decoding response body",
    },
  } as const;
  for (const [i, wait] of [3000, 6000, 10000, 15000, 20000, 20000, 20000].entries()) {
    vi.mocked(delay).mockClear();
    const id = entries[0].turnId;
    await Promise.all([fire(failure, id), fire(failure, id)]);
    expect(vi.mocked(delay).mock.calls.reduce((sum, call) => sum + Number(call[0]), 0)).toBe(wait);
    expect(handle.startTurn).toHaveBeenCalledTimes(i + 1);
    const [text, { messageId }] = handle.startTurn.mock.calls[i];
    expect(text).toContain("【自动重试 " + (i + 1) + "/∞】");
    expect(text).not.toContain("Fix the editor");
    expect(messageId).toBe("agent-auto-retry:v2:" + (i + 1) + ":main:" + id);
    entries[0] = {
      turnId: "retry-" + i,
      item: {
        type: "user_message",
        text: i % 2 ? "rewritten" : text,
        clientMessageId: i % 2 ? messageId : "",
      },
    };
  }
  await fire(
    { kind: "failed", error: { message: "HTTP 503 service unavailable" } },
    entries[0].turnId,
  );
  expect(handle.startTurn).toHaveBeenCalledTimes(7);
  entries[0] = {
    turnId: "new",
    item: { type: "user_message", text: "New request", clientMessageId: "new" },
  };
  await fire(failure, "new");
  expect(handle.startTurn.mock.calls[7][0]).toContain("【自动重试 1/∞】");
});

test("count an older continuation and cancel if a new turn arrives during the longer delay", async () => {
  const { fire, handle, entries } = fixture();
  entries[0].item.clientMessageId = "agent-auto-retry:main:old";
  await fire();
  expect(handle.startTurn.mock.calls[0][0]).toContain("【自动重试 2/∞】");
  handle.timeline.refetch.mockResolvedValueOnce({ entries }).mockResolvedValueOnce({ entries: [] });
  await fire();
  expect(handle.startTurn).toHaveBeenCalledTimes(1);
});

test("off by default, then enabled on the next failure in this agent", async () => {
  const { fire, handle, metadata, ref } = fixture();
  delete metadata[enabledKey];
  await fire();
  expect(ref).not.toHaveBeenCalled();
  metadata[enabledKey] = true;
  await fire({ kind: "failed", error: { message: "upstream unavailable", code: "503" } });
  expect(handle.startTurn).toHaveBeenCalledTimes(1);
});

test.each([
  "disabled",
  "new turn",
  "queued",
  "held",
  "busy",
  "pending",
  "permission",
  "archived",
  "workflow",
  "disposed",
  "aborted",
])("skip when %s during backoff", async (mode) => {
  const { fire, handle, metadata, snapshot, entries, dispose, queue, controller } = fixture();
  const done = fire();
  if (mode === "disabled") delete metadata[enabledKey];
  if (mode === "new turn") entries[0].turnId = "new";
  if (mode === "queued") queue.items.push({});
  if (mode === "held") queue.held = true;
  if (mode === "busy") snapshot.status = "running";
  if (mode === "pending") snapshot.nextTurnPending = true;
  if (mode === "permission") snapshot.pendingPermissions.push({});
  if (mode === "archived") snapshot.archivedAt = "today";
  if (mode === "workflow") snapshot.labels = { "agent-orchestration/run": "workflow" };
  if (mode === "disposed") dispose();
  if (mode === "aborted") controller.abort();
  await done;
  expect(handle.startTurn).not.toHaveBeenCalled();
});

test.each([
  "completed",
  "canceled",
  "invalid API key",
  "insufficient_quota",
  "permission denied",
  "bad request",
  "401 Unauthorized",
  "user canceled after timeout",
  "429 insufficient_quota",
  "context length exceeded (500 tokens)",
  "file exceeds 500 lines",
  "429 quota exhausted",
])("ignore %s", async (reason) => {
  const { fire, ref, handle } = fixture();
  if (reason === "completed") await fire({ kind: "completed" });
  else if (reason === "canceled") await fire({ kind: "canceled", reason: "user" });
  else await fire({ kind: "failed", error: { message: reason } });
  expect(ref).not.toHaveBeenCalled();
  expect(handle.startTurn).not.toHaveBeenCalled();
});

test.each([
  "request timed out",
  "HTTP 502 Bad Gateway",
  "连接超时",
  "ECONNRESET",
  "rate_limit_exceeded",
])("retry %s", async (message) => {
  const { fire, handle } = fixture();
  await fire({ kind: "failed", error: { message } });
  expect(handle.startTurn).toHaveBeenCalledTimes(1);
});

test("R26.4 会话忽略非传输失败并在超时退避中停止", async () => {
  const wait = vi.mocked(delay);
  const abortable = () => {
    wait.mockImplementation(async (ms, value, options) => {
      const signal = options?.signal;
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        function abort() {
          clearTimeout(timer);
          reject(signal?.reason);
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", abort);
          resolve();
        }, ms);
        signal?.addEventListener("abort", abort, { once: true });
      });
      return value;
    });
  };
  const runIgnored = async (message: string) => {
    const { fire, handle, entries, metadata, controller, dispose, ref } = fixture();
    metadata[enabledKey] = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    wait.mockClear();
    abortable();
    let settled = false;
    let done: Promise<unknown> | undefined;
    try {
      expect(entries[0].turnId).toBe("t1");
      done = fire({ kind: "failed", error: { message } }, "t1").then(() => {
        settled = true;
        return true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(wait).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(settled).toBe(true);
      expect(ref).not.toHaveBeenCalled();
      expect(handle.startTurn).not.toHaveBeenCalled();
      await done;
      await vi.advanceTimersByTimeAsync(20001);
      expect(wait).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(handle.startTurn).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      dispose();
      if (done) await done;
      vi.clearAllTimers();
      wait.mockReset();
      vi.useRealTimers();
    }
  };
  const runTimeoutStop = async () => {
    const { fire, handle, entries, metadata, controller, dispose, ref } = fixture();
    metadata[enabledKey] = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    wait.mockClear();
    abortable();
    let settled = false;
    let done: Promise<unknown> | undefined;
    try {
      expect(entries[0].turnId).toBe("t1");
      done = fire({ kind: "failed", error: { message: "connection timed out" } }, "t1").then(() => {
        settled = true;
        return true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(wait.mock.calls.map(([ms]) => ms)).toEqual([3000]);
      expect(vi.getTimerCount()).toBe(1);
      expect(settled).toBe(false);
      expect(ref).not.toHaveBeenCalled();
      expect(handle.startTurn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2999);
      expect(wait).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      expect(settled).toBe(false);
      expect(handle.startTurn).not.toHaveBeenCalled();
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(settled).toBe(true);
      expect(ref).not.toHaveBeenCalled();
      expect(handle.startTurn).not.toHaveBeenCalled();
      await done;
      await vi.advanceTimersByTimeAsync(20001);
      expect(wait).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(handle.startTurn).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      dispose();
      if (done) await done;
      vi.clearAllTimers();
      wait.mockReset();
      vi.useRealTimers();
    }
  };

  await runIgnored("git fetch: fatal: unexpected EOF");
  await runIgnored("SyntaxError: Unexpected end of JSON input while parsing local config.json");
  await runTimeoutStop();
});

test("R26.2 会话临时限流与服务不可用沿用五次预算", async () => {
  const wait = vi.mocked(delay);
  const abortable = () => {
    wait.mockImplementation(async (ms, value, options) => {
      const signal = options?.signal;
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        function abort() {
          clearTimeout(timer);
          reject(signal?.reason);
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", abort);
          resolve();
        }, ms);
        signal?.addEventListener("abort", abort, { once: true });
      });
      return value;
    });
  };
  const runProviderBudget = async (message: string) => {
    const { fire, handle, entries, metadata, controller, dispose } = fixture();
    metadata[enabledKey] = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    wait.mockClear();
    abortable();
    const failure = { kind: "failed", error: { message } } as const;
    let pending: Promise<unknown> | undefined;
    try {
      expect(entries[0].turnId).toBe("t1");
      for (const [i, ms] of [3000, 6000, 10000, 15000, 20000].entries()) {
        const turnId = entries[0].turnId;
        let settled = false;
        pending = fire(failure, turnId).then(() => {
          settled = true;
          return true;
        });
        await vi.advanceTimersByTimeAsync(ms - 1);
        expect(handle.startTurn, `${message} before ${i + 1}`).toHaveBeenCalledTimes(i);
        expect(settled, `${message} before ${i + 1}`).toBe(false);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(handle.startTurn, `${message} after ${i + 1}`).toHaveBeenCalledTimes(i + 1);
        await pending;
        expect(vi.getTimerCount()).toBe(0);
        const [text, { messageId }] = handle.startTurn.mock.calls[i];
        expect(text).toContain(`【自动重试 ${i + 1}/5】`);
        expect(messageId).toBe(`agent-auto-retry:v2:${i + 1}:main:${turnId}`);
        entries[0] = {
          turnId: `retry-${i + 1}`,
          item: { type: "user_message", text, clientMessageId: messageId },
        };
      }
      const turnId = entries[0].turnId;
      const refetches = handle.timeline.refetch.mock.calls.length;
      let settled = false;
      pending = fire(failure, turnId).then(() => {
        settled = true;
        return true;
      });
      expect(settled).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(3000);
      expect(handle.timeline.refetch.mock.calls.length).toBeGreaterThan(refetches);
      expect(settled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(handle.startTurn).toHaveBeenCalledTimes(5);
      await pending;
      await vi.advanceTimersByTimeAsync(17001);
      expect(vi.getTimerCount()).toBe(0);
      expect(handle.startTurn).toHaveBeenCalledTimes(5);
    } finally {
      controller.abort();
      dispose();
      try {
        if (pending) await pending;
      } finally {
        vi.clearAllTimers();
        wait.mockReset();
        vi.useRealTimers();
      }
    }
  };

  await runProviderBudget("HTTP 429");
  await runProviderBudget("HTTP 503");
});

test("R26.2-T1 会话失败按同表分类并保留原错", async () => {
  for (const { error, policy } of retryFailures) {
    const { fire, handle, ref, listeners, dispose } = fixture();
    const original = structuredClone(error);
    try {
      await fire({ kind: "failed", error });
      expect(error).toEqual(original);
      expect(handle.startTurn, error.message).toHaveBeenCalledTimes(policy === "stop" ? 0 : 1);
      expect(listeners.size).toBe(0);
      if (policy === "stop") {
        expect(ref).not.toHaveBeenCalled();
      } else {
        const prompt = handle.startTurn.mock.calls[0][0];
        expect(prompt).toContain(policy === "network" ? "1/∞" : "1/5");
        if (policy === "provider") expect(prompt).toContain("【temporary-provider】");
        if (error.message === "provider failure") expect(prompt).toContain("【und_err_socket】");
        if (error.message === "Error: RetriableError: [resource_exhausted] Error")
          expect(prompt).toContain("【RetriableError:resource_exhausted】");
      }
    } finally {
      dispose();
    }
  }
});
