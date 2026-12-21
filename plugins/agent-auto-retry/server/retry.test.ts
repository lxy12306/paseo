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
    paseo: { agents: { ref } },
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
  return { handle, fire, snapshot, metadata, entries, dispose, queue, ref, controller };
}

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
  const { fire, ref } = fixture();
  if (reason === "completed") await fire({ kind: "completed" });
  else if (reason === "canceled") await fire({ kind: "canceled", reason: "user" });
  else await fire({ kind: "failed", error: { message: reason } });
  expect(ref).not.toHaveBeenCalled();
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
