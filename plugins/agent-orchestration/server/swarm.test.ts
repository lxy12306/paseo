import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PaseoAgent, PaseoAgentHandle, PaseoAgentTimelineEvent } from "@getpaseo/client";
import { afterEach, expect, test } from "vitest";
import { PiUsagePoller } from "../../../packages/server/src/server/agent/providers/pi/usage-poller.js";
import { OmpUsagePoller } from "../../../packages/server/src/server/agent/providers/omp/usage-poller.js";
import { PolicyStore } from "./policy-store.js";
import { SwarmStore } from "./swarm-store.js";
import { LiveSwarm } from "./swarm.js";
import { Orchestration } from "./runner.js";
import { resolveWorkerTarget, workerConfig } from "./worker-config.js";
import { WorkflowStore } from "./workflow-store.js";
import type { Execution, TurnResult, WorkerConfig, WorkerTargetInfo } from "./execution.js";
import type { Run, StoredSwarmPolicy, SwarmPolicy } from "../shared/contracts.js";
import { postInput, swarmEvidence } from "../shared/contracts.js";

const roots: string[] = [];

async function directory() {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-swarm-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function parentAgent(id = "coordinator-agent"): PaseoAgent {
  return {
    id,
    provider: "codex",
    model: "gpt-5.4",
    cwd: "/workspace",
    workspaceId: null,
    archivedAt: null,
    providerUnavailable: false,
    capabilities: { supportsMcpServers: true },
    availableModes: [{ id: "auto", label: "Auto" }],
    labels: {},
  } as unknown as PaseoAgent;
}

function baseRun(overrides: Partial<Run> = {}): Run {
  return {
    id: "swarm-run",
    startedAt: Date.now(),
    schemaVersion: 1,
    mode: "swarm",
    request: "Do work",
    status: "running",
    coordinator: "coordinator-agent",
    members: [],
    posts: [],
    needsMe: [],
    ...overrides,
  };
}

function fakeSwarm(
  options: {
    run?: Run;
    reply?: (
      prompt: string,
      memberId?: string,
    ) => TurnResult | string | Promise<TurnResult | string>;
    listAgents?: () => Promise<PaseoAgent[]>;
    capabilities?: Record<string, unknown>;
    signal?: AbortSignal;
    resolveWorker?: (config: WorkerConfig) => Promise<WorkerTargetInfo> | WorkerTargetInfo;
  } = {},
) {
  const run = options.run ?? baseRun();
  const parent = parentAgent(run.coordinator);
  const prompts: Array<{ agentId: string; prompt: string }> = [];
  const notifications: string[] = [];
  const created: WorkerConfig[] = [];
  const handles = new Map<string, PaseoAgentHandle>();
  const agents = new Map<string, PaseoAgent>();
  let counter = 0;
  const makeHandle = (id: string, config?: WorkerConfig): PaseoAgentHandle => {
    const agent = {
      id,
      provider: config?.provider ?? parent.provider,
      model: config?.model ?? parent.model,
      cwd: "/workspace",
      workspaceId: null,
      archivedAt: null,
      labels: {
        "agent-orchestration/run": run.id,
        "agent-orchestration/member": config?.key ?? "",
      },
    } as unknown as PaseoAgent;
    agents.set(id, agent);
    const handle = {
      id,
      cwd: "/workspace",
      workspaceId: null,
      lastUsage: null,
      current: () => agent,
      refresh: async () => ({ agent, project: null }),
      setModel: async (model: string) => {
        (agent as { model: string }).model = model;
      },
      archive: async () => ({ archivedAt: new Date().toISOString() }),
      run: async () => ({ status: "idle", lastMessage: "", final: null, error: null }),
      waitForFinish: async () => ({ status: "idle", lastMessage: "", final: null, error: null }),
      timeline: { refetch: async () => ({ entries: [] }) },
    } as unknown as PaseoAgentHandle;
    handles.set(id, handle);
    return handle;
  };
  const ctx: Execution = {
    run,
    parent: { ...parent, ...options.capabilities } as PaseoAgent,
    signal: options.signal ?? new AbortController().signal,
    publish: () => {},
    ref: (id) => handles.get(id) ?? makeHandle(id),
    create: async (_title, config) => {
      created.push(config);
      const id = `agent-${++counter}`;
      return makeHandle(id, config);
    },
    resolveWorker: options.resolveWorker,
    retire: async () => {},
    turn: async (agent, prompt, member) => {
      prompts.push({ agentId: agent.id, prompt: prompt ?? "" });
      const reply = await options.reply?.(prompt ?? "", member?.id);
      return typeof reply === "string" ? reply : (reply?.text ?? "Done");
    },
    turnWithUsage: async (agent, prompt, member) => {
      prompts.push({ agentId: agent.id, prompt: prompt ?? "" });
      const reply = await options.reply?.(prompt ?? "", member?.id);
      if (typeof reply === "string") return { text: reply };
      if (reply) return reply;
      return { text: "Done" };
    },
    listAgents: options.listAgents,
    notify: async (text) => {
      notifications.push(text);
    },
    history: async () => [],
  };
  return { ctx, run, parent, prompts, notifications, created, handles, agents, makeHandle };
}

const samplePolicy = (overrides: Partial<StoredSwarmPolicy> = {}): StoredSwarmPolicy => ({
  id: "policy-1",
  name: "Master Worker",
  revision: 1,
  updatedAt: Date.now(),
  coordinator: { name: "coordinator", role: "master", brief: "Lead" },
  members: [{ name: "worker", role: "worker", count: 1, brief: "Implement" }],
  budget: { maxTurns: 10 },
  acceptance: { requireEvidence: false, allowZeroWorkers: false },
  ...overrides,
});

test("policy store persists policies, revisions, conflicts and survives reload", async () => {
  const root = await directory();
  const store = new PolicyStore(root);
  const saved = await store.save({ name: "Master", description: "v1", members: [] });
  expect(saved).toMatchObject({ name: "Master", revision: 1 });
  await expect(store.save({ ...saved, name: "Master v2" }, saved.revision)).resolves.toMatchObject({
    id: saved.id,
    revision: 2,
    name: "Master v2",
  });
  await expect(store.save({ ...saved, name: "stale" }, saved.revision)).rejects.toThrow(
    /changed on disk/i,
  );
  const reloaded = new PolicyStore(root);
  expect(await reloaded.list()).toMatchObject([{ id: saved.id, revision: 2, name: "Master v2" }]);
  await expect(reloaded.delete(saved.id, 1)).rejects.toThrow(/changed on disk/i);
  await reloaded.delete(saved.id, 2);
  expect(await reloaded.list()).toEqual([]);
});

test("swarm store replays events after a snapshot and deduplicates idempotency keys", async () => {
  const root = await directory();
  const store = new SwarmStore(root);
  const run = baseRun({ id: "11111111-1111-4111-8111-111111111111" });
  await store.append(run.id, { type: "run.started", run, idempotencyKey: "start" });
  await store.append(run.id, { type: "run.started", run, idempotencyKey: "start" });
  await store.saveSnapshot(run.id, { seq: 1, run });
  const updated = {
    ...run,
    posts: [{ id: 1, seq: 1, from: "coordinator", text: "hello", recipients: [] }],
  };
  await store.append(run.id, { type: "post.created", run: updated });
  const reloaded = await new SwarmStore(root).load(run.id);
  expect(reloaded?.run.posts).toHaveLength(1);
  expect(reloaded?.seq).toBe(2);
  // A corrupt/partial trailing line does not discard earlier events.
  await writeFile(path.join(root, "runs", run.id, "events.jsonl"), "{bad json\n", { flag: "a" });
  const afterCorrupt = await new SwarmStore(root).load(run.id);
  expect(afterCorrupt?.run.posts[0]?.text).toBe("hello");
  await store.saveSnapshot(run.id, { seq: 2, run: updated });
  expect(
    JSON.parse(await readFile(path.join(root, "runs", run.id, "snapshot.prev.json"), "utf8")),
  ).toMatchObject({ runId: run.id, seq: 1 });
  const backup = await store.backup(run.id, JSON.stringify({ runId: run.id }));
  expect(JSON.parse(await readFile(backup, "utf8"))).toEqual({ runId: run.id });
});

test("live swarm policy creates role defaults, enforces 0-worker semantics and marks zero-worker allow", () => {
  const zero = fakeSwarm({
    run: baseRun({ policy: samplePolicy({ members: [], acceptance: { allowZeroWorkers: true } }) }),
  });
  const swarm = new LiveSwarm(zero.ctx, zero.run.policy);
  expect(() => swarm.finish("done")).not.toThrow();
  expect(zero.run.status).toBe("done");

  const normal = fakeSwarm({ run: baseRun() });
  const plain = new LiveSwarm(normal.ctx);
  expect(() => plain.finish("done")).toThrow(/worker/i);
  expect(() => plain.finish("could not", false)).not.toThrow();
  expect(normal.run.status).toBe("failed");
});

test("live swarm idempotent member add survives 20 replays and restores state", async () => {
  const root = await directory();
  const store = new SwarmStore(root);
  const run = baseRun({ id: "22222222-2222-4222-8222-222222222222" });
  const fake = fakeSwarm({ run });
  const swarm = new LiveSwarm(fake.ctx);
  for (let i = 0; i < 20; i++) {
    swarm.add({
      name: "worker-a",
      brief: "Work",
      kind: "worker",
      idempotencyKey: "stable-key",
    });
  }
  expect(run.members.filter((member) => member.id === "worker-a")).toHaveLength(1);
  expect(() => swarm.add({ name: "worker-a", brief: "Other" })).toThrow(/unused member name/i);
  await swarm.flush();
  await store.append(run.id, { type: "state", run, swarm: swarm.snapshot() });
  await store.saveSnapshot(run.id, { seq: 1, run, swarm: swarm.snapshot() });
  const loaded = await new SwarmStore(root).load(run.id);
  expect(loaded?.swarm?.seats?.["worker-a"]).toBeDefined();

  const restoredRun = { ...run, members: run.members.map((m) => ({ ...m })) };
  const restoredFake = fakeSwarm({ run: restoredRun });
  const restored = new LiveSwarm(restoredFake.ctx, restoredRun.policy, loaded?.swarm);
  expect(restored.board().members).toHaveLength(run.members.length);
  restored.add({ name: "worker-a", brief: "Work", idempotencyKey: "stable-key" });
  expect(restoredRun.members.filter((member) => member.id === "worker-a")).toHaveLength(1);
});

test("live swarm records usage, pauses at budget, records needs-me and resumes when budget increases", async () => {
  let replies = 0;
  const run = baseRun({ budget: { maxTurns: 1, maxTokens: 100 } });
  const fake = fakeSwarm({
    run,
    reply: (_prompt, memberId) => {
      if (memberId === "worker") replies++;
      return { text: "done", usage: { inputTokens: 60, outputTokens: 60, totalCostUsd: 0.5 } };
    },
  });
  const swarm = new LiveSwarm(fake.ctx);
  swarm.add({ name: "worker", brief: "Work", kind: "worker" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(replies).toBe(1);
  expect(run.usage?.inputTokens).toBeGreaterThanOrEqual(60);
  expect(run.usage?.outputTokens).toBeGreaterThanOrEqual(60);
  expect(run.usage?.turns).toBeGreaterThanOrEqual(1);
  expect(run.needsMe).toContainEqual(expect.objectContaining({ kind: "budget", status: "open" }));
  expect(run.members.find((m) => m.id === "worker")?.usage).toMatchObject({
    inputTokens: 60,
    outputTokens: 60,
    turns: 1,
  });
  swarm.post("coordinator", "Again", "worker");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(replies).toBe(1);
  swarm.setBudget({ maxTurns: 3, maxTokens: 1000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(replies).toBe(2);
  expect(run.needsMe?.find((item) => item.kind === "budget")?.status).toBe("resolved");
});

test("live swarm reports missing usage without inventing zero token values", async () => {
  const run = baseRun();
  const fake = fakeSwarm({ run, reply: () => "done" });
  const swarm = new LiveSwarm(fake.ctx);
  swarm.add({ name: "worker", brief: "Work" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(run.usage?.turns).toBeGreaterThanOrEqual(1);
  expect(run.usage?.inputTokens).toBeUndefined();
  expect(run.usage?.outputTokens).toBeUndefined();
  expect(run.usage?.totalCostUsd).toBeUndefined();
  expect(run.members.find((m) => m.id === "worker")?.usage).toEqual({ turns: 1 });
});

test("capabilities snapshot records read-only enforcement and rejects unsupported MCP", async () => {
  const run = baseRun();
  const fake = fakeSwarm({
    run,
    capabilities: {
      capabilities: { supportsMcpServers: false },
      availableModes: [{ id: "auto", label: "Auto" }],
    },
  });
  const swarm = new LiveSwarm(fake.ctx);
  swarm.add({ name: "review", brief: "Review", kind: "verifier" });
  expect(run.members.find((m) => m.id === "review")?.capabilities).toMatchObject({
    readOnly: true,
    enforced: true,
  });
  swarm.add({ name: "pi-worker", brief: "Work", provider: "pi", readOnly: true });
  expect(run.members.find((m) => m.id === "pi-worker")?.capabilities).toMatchObject({
    readOnly: true,
    enforced: false,
    notes: [expect.stringContaining("not enforced")],
  });
  swarm.add({
    name: "mcp-worker",
    brief: "Use MCP",
    mcpServers: { docs: { type: "stdio", command: "node" } },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(run.members.find((m) => m.id === "mcp-worker")).toMatchObject({
    status: "failed",
    error: expect.stringContaining("does not support MCP"),
  });
});

test("evidence verifier: JSON fallback is unverified, required evidence rejects, revision changes invalidate approval", async () => {
  const run = baseRun({
    policy: samplePolicy({
      members: [
        { name: "worker", role: "worker", brief: "Work" },
        { name: "verifier", role: "verifier", brief: "Verify" },
      ],
      acceptance: { requireEvidence: true },
    }),
  });
  const fake = fakeSwarm({ run, reply: () => '{"approved":true}' });
  const swarm = new LiveSwarm(fake.ctx, run.policy);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const worker = run.members.find((m) => m.id === "worker")!;
  const verifier = run.members.find((m) => m.id === "verifier")!;
  await expect.poll(() => verifier.status).toBe("waiting");
  expect(run.verdicts?.[0]).toMatchObject({
    source: "json-fallback",
    approved: true,
    evidence: { unverified: [expect.any(String)] },
  });
  expect(() => swarm.finish("done")).toThrow(/evidence/i);

  // Open a fresh review turn on the verifier and submit structured evidence.
  swarm.post("coordinator", "Please review again", "verifier");
  swarm.review("verifier", true, "Checked", {
    checks: [{ name: "tests", command: "npm test", exitCode: 0, status: "passed" }],
    commitRef: "abc123",
  });
  expect(run.verdicts?.at(-1)).toMatchObject({
    source: "tool",
    revision: run.swarm?.revision,
    evidence: { checks: [{ name: "tests" }], commitRef: "abc123" },
  });
  await expect.poll(() => verifier.status).toBe("waiting");
  expect(() => swarm.finish("done")).not.toThrow();
  expect(worker.agentId).toBeDefined();
});

test("board posts are bounded, sequenced, paginated, trusted by source and wrapped in agent-message boundaries", async () => {
  expect(postInput.safeParse({ text: "x".repeat(8001) }).success).toBe(false);
  expect(postInput.safeParse({ text: "x".repeat(8000) }).success).toBe(true);
  const run = baseRun();
  const fake = fakeSwarm({ run });
  const swarm = new LiveSwarm(fake.ctx);
  swarm.add({ name: "worker", brief: "Work" });
  for (let i = 0; i < 5; i++)
    swarm.post("You", "message " + i, "worker", { idempotencyKey: "k" + i });
  const first = swarm.board({ sinceSeq: 3, limit: 2 });
  expect(first.posts).toHaveLength(2);
  expect(first.hasMore).toBe(true);
  expect(first.posts.map((post) => post.seq)).toEqual([4, 5]);
  expect(first.posts[0]).toMatchObject({ source: "user", trust: "trusted", taint: "clean" });
  const second = swarm.board({ sinceSeq: first.nextSeq, limit: 10 });
  expect(second.posts.every((post) => (post.seq ?? 0) > first.nextSeq!)).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const workerPrompt = fake.prompts.find((entry) => entry.prompt.includes("message 4"))?.prompt;
  expect(workerPrompt).toContain('<agent-message from="You" trust="trusted" taint="clean">');
  // Replaying the same post idempotency key does not add another post.
  const before = run.posts.length;
  swarm.post("You", "duplicate", "worker", { idempotencyKey: "k0" });
  expect(run.posts.length).toBe(before);
});

test("verifier timeout and member failure create persistent needs-me entries", async () => {
  const run = baseRun();
  const fake = fakeSwarm({
    run,
    reply: (_prompt, memberId) => {
      if (memberId === "worker") throw new Error("The agent timed out.");
      return "ok";
    },
  });
  const swarm = new LiveSwarm(fake.ctx);
  swarm.add({ name: "worker", brief: "Work" });
  await expect.poll(() => run.needsMe?.length).toBeGreaterThan(0);
  expect(run.needsMe).toContainEqual(
    expect.objectContaining({ kind: "failed", memberId: "worker", status: "open" }),
  );
  swarm.notePermission("worker", true);
  expect(run.needsMe).toContainEqual(
    expect.objectContaining({ kind: "permission", memberId: "worker", status: "open" }),
  );
  swarm.notePermission("worker", false);
  expect(
    run.needsMe?.find((item) => item.kind === "permission" && item.memberId === "worker")?.status,
  ).toBe("resolved");
});

test("restore reconciles by labels, flags duplicates, and marks missing agents failed while preserving evidence", async () => {
  const run = baseRun({
    id: "33333333-3333-4333-8333-333333333333",
    members: [
      {
        id: "worker",
        agentId: "missing-agent",
        phase: 0,
        kind: "worker",
        status: "running",
        brief: "Work",
        result: { summary: "kept" },
      },
      {
        id: "review",
        agentId: "agent-a",
        phase: 0,
        kind: "verifier",
        status: "running",
        brief: "Verify",
        verdict: {
          approved: true,
          revision: 1,
          reviewer: "review",
          at: 1,
          details: "ok",
          evidence: { checks: [{ name: "test", status: "passed" }] },
        },
      },
    ],
    verdicts: [
      {
        approved: true,
        revision: 1,
        reviewer: "review",
        at: 1,
        details: "ok",
        evidence: { checks: [{ name: "test", status: "passed" }] },
      },
    ],
  });
  const duplicate = {
    id: "agent-b",
    provider: "codex",
    model: "gpt-5.4",
    cwd: "/workspace",
    archivedAt: null,
    labels: {
      "agent-orchestration/run": run.id,
      "agent-orchestration/member": "review",
    },
  } as unknown as PaseoAgent;
  const existing = { ...duplicate, id: "agent-a" };
  const fake = fakeSwarm({
    run,
    listAgents: async () => [existing, duplicate],
  });
  fake.handles.set("agent-a", fake.makeHandle("agent-a"));
  fake.handles.set("missing-agent", {
    ...fake.makeHandle("missing-agent"),
    refresh: async () => null,
  } as unknown as PaseoAgentHandle);
  const swarm = new LiveSwarm(fake.ctx, run.policy, { revision: 2, seats: {} });
  await swarm.reconcile();
  expect(run.members.find((m) => m.id === "worker")).toMatchObject({
    status: "failed",
    result: { summary: "kept" },
  });
  expect(run.members.find((m) => m.id === "review")).toMatchObject({
    agentId: "agent-a",
    verdict: { approved: true },
  });
  expect(run.needsMe).toContainEqual(
    expect.objectContaining({ kind: "duplicate", memberId: "review" }),
  );
  expect(run.needsMe).toContainEqual(
    expect.objectContaining({ kind: "failed", memberId: "worker" }),
  );
  expect(swarmEvidence.safeParse({ checks: [{ name: "tests" }] }).success).toBe(true);
});

test("policy store persists acceptance allowed paths", async () => {
  const root = await directory();
  const store = new PolicyStore(root);
  const saved = await store.save({
    name: "Scoped",
    members: [],
    acceptance: { allowedPaths: ["/workspace"] },
  } satisfies SwarmPolicy);
  expect(saved.acceptance?.allowedPaths).toEqual(["/workspace"]);
  expect((await new PolicyStore(root).get(saved.id))?.acceptance?.allowedPaths).toEqual([
    "/workspace",
  ]);
});

function fakeRunnerPaseo(
  parentId: string,
  runnerOptions: {
    reply?: (prompt: string) => string;
    usage?: (
      prompt: string,
      attempt: number,
    ) =>
      | {
          inputTokens?: number;
          cachedInputTokens?: number;
          outputTokens?: number;
          totalCostUsd?: number;
          contextWindowMaxTokens?: number;
          contextWindowUsedTokens?: number;
        }
      | null
      | undefined;
    usageEvents?: (
      prompt: string,
      attempt: number,
    ) =>
      | Array<{
          type: "usage_updated" | "turn_completed";
          usage: {
            inputTokens?: number;
            cachedInputTokens?: number;
            outputTokens?: number;
            totalCostUsd?: number;
            contextWindowMaxTokens?: number;
            contextWindowUsedTokens?: number;
          };
        }>
      | undefined;
    turnUsage?: (
      prompt: string,
      attempt: number,
    ) =>
      | {
          inputTokens?: number;
          cachedInputTokens?: number;
          outputTokens?: number;
          totalCostUsd?: number;
          contextWindowMaxTokens?: number;
          contextWindowUsedTokens?: number;
        }
      | null
      | undefined;
    timelineSubscribeFails?: boolean;
    createHangs?: boolean;
    permissionOnce?: (prompt: string, attempt: number) => boolean;
  } = {},
) {
  const agents = new Map<string, PaseoAgent>();
  const handles = new Map<string, PaseoAgentHandle>();
  const prompts: string[] = [];
  const timeouts: Array<{ prompt: string; timeoutMs?: number }> = [];
  const agentCreateKeys: string[] = [];
  const usageAttempts = new Map<string, number>();
  let created = 0;
  const makeAgent = (id: string, overrides: Partial<PaseoAgent> = {}) =>
    ({
      id,
      provider: "codex",
      model: "gpt-5.4",
      cwd: "/workspace",
      workspaceId: null,
      archivedAt: null,
      providerUnavailable: false,
      capabilities: { supportsMcpServers: true },
      availableModes: [{ id: "auto", label: "Auto" }],
      labels: {},
      options: {},
      pendingPermissions: [],
      currentModeId: null,
      thinkingOptionId: null,
      lastUsage: null,
      ...overrides,
    }) as unknown as PaseoAgent;
  const makeHandle = (id: string) => {
    const agent = agents.get(id)!;
    const timelineListeners = new Set<(event: PaseoAgentTimelineEvent) => void>();
    const emitTimeline = (event: PaseoAgentTimelineEvent) => {
      for (const listener of timelineListeners) listener(event);
    };
    const turnResponseUsages = new Map<
      string,
      {
        inputTokens?: number;
        cachedInputTokens?: number;
        outputTokens?: number;
        totalCostUsd?: number;
        contextWindowMaxTokens?: number;
        contextWindowUsedTokens?: number;
      }
    >();
    const lastMessages = new Map<string, string>();
    const waitForFinish = async () => {
      const currentAgent = agents.get(id)!;
      const responseUsage = turnResponseUsages.get(id);
      return {
        status: "idle",
        lastMessage: lastMessages.get(id) ?? "done",
        error: null,
        final: { ...currentAgent, lastUsage: currentAgent.lastUsage },
        ...(responseUsage ? { usage: responseUsage } : {}),
      };
    };
    const handle = {
      id,
      cwd: agent.cwd,
      workspaceId: null,
      get lastUsage() {
        return agents.get(id)?.lastUsage ?? null;
      },
      current: () => agents.get(id) ?? null,
      refresh: async () => ({ agent: agents.get(id) ?? null, project: null }),
      send: async (prompt: string) => {
        prompts.push(prompt);
      },
      run: async (prompt: string, runOptions?: { timeoutMs?: number }) => {
        prompts.push(prompt);
        timeouts.push({ prompt, timeoutMs: runOptions?.timeoutMs });
        const currentAgent = agents.get(id)!;
        const attempt = (usageAttempts.get(id) ?? 0) + 1;
        usageAttempts.set(id, attempt);
        const turnId = `turn-${id}-${attempt}`;
        emitTimeline({
          agentId: id,
          event: { type: "turn_started", provider: currentAgent.provider, turnId },
        });
        const reportUsage = (
          usage: {
            inputTokens?: number;
            cachedInputTokens?: number;
            outputTokens?: number;
            totalCostUsd?: number;
            contextWindowMaxTokens?: number;
            contextWindowUsedTokens?: number;
          },
          type: "usage_updated" | "turn_completed",
        ) => {
          currentAgent.lastUsage = { ...currentAgent.lastUsage, ...usage };
          emitTimeline({
            agentId: id,
            event: {
              type,
              provider: currentAgent.provider,
              usage,
              ...(type === "turn_completed" ? { turnId } : {}),
            },
          });
        };
        let turnUsage:
          | {
              inputTokens?: number;
              cachedInputTokens?: number;
              outputTokens?: number;
              totalCostUsd?: number;
              contextWindowMaxTokens?: number;
              contextWindowUsedTokens?: number;
            }
          | undefined;
        if (runnerOptions.usageEvents) {
          for (const event of runnerOptions.usageEvents(prompt, attempt) ?? [])
            reportUsage(event.usage, event.type);
        }
        if (runnerOptions.turnUsage) {
          turnUsage = runnerOptions.turnUsage(prompt, attempt) ?? undefined;
          if (turnUsage) {
            currentAgent.lastUsage = { ...currentAgent.lastUsage, ...turnUsage };
            turnResponseUsages.set(id, turnUsage);
          } else {
            turnResponseUsages.delete(id);
          }
          emitTimeline({
            agentId: id,
            event: { type: "turn_completed", provider: currentAgent.provider, turnId },
          });
        } else if (!runnerOptions.usageEvents) {
          if (runnerOptions.usage) {
            const nextUsage = runnerOptions.usage(prompt, attempt);
            if (nextUsage) reportUsage(nextUsage, "turn_completed");
          } else {
            reportUsage({ inputTokens: 2, outputTokens: 1 }, "turn_completed");
          }
        }
        lastMessages.set(id, runnerOptions.reply?.(prompt) ?? "done");
        if (runnerOptions.permissionOnce?.(prompt, attempt)) {
          return {
            status: "permission",
            lastMessage: "",
            error: null,
            final: { ...currentAgent, pendingPermissions: [] },
          };
        }
        return await waitForFinish();
      },
      waitForFinish,
      archive: async () => {
        currentAgent.archivedAt = new Date().toISOString();
        return { archivedAt: currentAgent.archivedAt };
      },
      closeSession: async () => {},
      timeline: {
        refetch: async () => ({ entries: [] }),
        subscribe: (listener: (event: PaseoAgentTimelineEvent) => void) => {
          if (runnerOptions.timelineSubscribeFails) {
            const release = async () => {};
            const ready = Promise.reject(new Error("timeline subscribe failed"));
            ready.catch(() => {});
            return Object.assign(release, {
              ready,
              subscriptionId: "test-timeline",
              release,
            });
          }
          timelineListeners.add(listener);
          const release = async () => {
            timelineListeners.delete(listener);
          };
          return Object.assign(release, {
            ready: Promise.resolve(),
            subscriptionId: "test-timeline",
            release,
          });
        },
      },
    } as unknown as PaseoAgentHandle;
    handles.set(id, handle);
    return handle;
  };
  agents.set(parentId, makeAgent(parentId));
  const paseo = {
    config: {
      get: async () => ({ config: { agentProfiles: [] } }),
    },
    providers: {
      listModels: async () => ({
        models: [{ id: "gpt-5.4", isSelectable: true, isDefault: true }],
      }),
      listModes: async () => ({ modes: [] }),
      listControls: async () => ({ controls: [] }),
      snapshot: async () => ({ entries: [] }),
    },
    agents: {
      ref: (id: string) => handles.get(id) ?? makeHandle(id),
      refresh: async (id: string) => ({ agent: agents.get(id) ?? null, project: null }),
      create: async (createOptions: {
        config: { provider: string };
        labels?: Record<string, string>;
        cwd?: string;
        idempotencyKey?: string;
      }) => {
        if (runnerOptions.createHangs) return new Promise<PaseoAgentHandle>(() => {});
        agentCreateKeys.push(createOptions.idempotencyKey ?? "");
        const id = `runner-agent-${++created}`;
        const [provider, model] = createOptions.config.provider.split("/");
        agents.set(
          id,
          makeAgent(id, {
            provider,
            model,
            cwd: createOptions.cwd ?? "/workspace",
            labels: createOptions.labels ?? {},
          }),
        );
        return makeHandle(id);
      },
      list: async () => ({
        entries: [...agents.values()].map((agent) => ({ agent })),
      }),
    },
    workspaces: {
      ref: () => ({ archive: async () => ({ error: undefined }) }),
    },
  };
  return {
    paseo: paseo as unknown as import("@getpaseo/client").PaseoApi,
    prompts,
    timeouts,
    agentCreateKeys,
    agents,
  };
}

test("orchestration persists a policy run, restores it across 10 reloads without duplicate spawn and enforces allowedPaths", async () => {
  const root = await directory();
  const parentId = "runner-parent";
  const fake = fakeRunnerPaseo(parentId);
  const orchestration = new Orchestration(root);
  const policy = await orchestration.savePolicy({
    name: "Restorable",
    members: [],
    acceptance: { allowZeroWorkers: true },
    budget: { maxTurns: 20 },
  });
  try {
    await orchestration.launch(
      parentId,
      { mode: "swarm", request: "Persist me", policyId: policy.id },
      fake.paseo,
    );
    const { swarm } = orchestration.swarmFor(parentId, true);
    swarm.add({ name: "alpha", brief: "Work", idempotencyKey: "alpha-key" });
    await expect
      .poll(() => orchestration.inspect(parentId)?.members.find((m) => m.id === "alpha")?.status)
      .toBe("waiting");
    await swarm.flush();
    const before = orchestration.inspect(parentId)!;
    expect(before.policy).toMatchObject({ id: policy.id, name: "Restorable" });
    expect(before.budget).toMatchObject({ maxTurns: 20 });
    expect(before.members.find((m) => m.id === "alpha")).toMatchObject({
      agentId: expect.any(String),
      usage: { inputTokens: 2, outputTokens: 1 },
    });
    await orchestration.dispose();
  } finally {
    // dispose in case launch failed
    await orchestration.dispose().catch(() => {});
  }

  for (let round = 0; round < 10; round++) {
    const next = new Orchestration(root);
    try {
      await next.restore(fake.paseo);
      const restored = next.inspect(parentId)!;
      expect(restored.policy).toMatchObject({ id: policy.id, name: "Restorable" });
      expect(restored.members.filter((m) => m.id === "alpha")).toHaveLength(1);
      expect(restored.members.find((m) => m.id === "alpha")?.agentId).toBeDefined();
      const { swarm } = next.swarmFor(parentId, true);
      swarm.add({ name: "alpha", brief: "Work", idempotencyKey: "alpha-key" });
      expect(next.inspect(parentId)!.members.filter((m) => m.id === "alpha")).toHaveLength(1);
      expect(next.inspect(parentId)!.posts.length).toBeGreaterThan(0);
    } finally {
      await next.dispose();
    }
  }

  const scopedRoot = await directory();
  const another = new Orchestration(scopedRoot);
  try {
    const scoped = await another.savePolicy({
      name: "Scoped",
      members: [],
      acceptance: { allowedPaths: ["/elsewhere"] },
    });
    await expect(
      another.launch(
        parentId,
        { mode: "swarm", request: "Out of scope", policyId: scoped.id },
        fake.paseo,
      ),
    ).rejects.toThrow(/outside the allowed paths/i);
  } finally {
    await another.dispose();
  }
});

test("policy store rejects duplicate names and reports ambiguous legacy names", async () => {
  const root = await directory();
  const store = new PolicyStore(root);
  const first = await store.save({ name: "Duplicate", members: [] });
  await expect(store.save({ name: "Duplicate", members: [] })).rejects.toThrow(/already exists/i);
  await writeFile(
    path.join(root, "policies.json"),
    JSON.stringify({
      schemaVersion: 1,
      policies: [
        first,
        {
          ...first,
          id: "policy-legacy",
          revision: 1,
          updatedAt: first.updatedAt - 1,
        },
      ],
    }),
  );
  await expect(store.find("Duplicate")).rejects.toThrow(/Multiple policies/i);
  expect((await store.find(first.id))?.id).toBe(first.id);
});

test("swarm store repairs an incomplete trailing event line before appending", async () => {
  const root = await directory();
  const store = new SwarmStore(root);
  const run = baseRun({ id: "44444444-4444-4444-8444-444444444444" });
  await store.append(run.id, { type: "run.started", run });
  const file = path.join(root, "runs", run.id, "events.jsonl");
  await writeFile(file, (await readFile(file, "utf8")) + '{"schemaVersion":1', "utf8");
  const updated = {
    ...run,
    posts: [{ id: 1, seq: 1, from: "coordinator", text: "repaired", recipients: [] }],
  };
  await store.append(run.id, { type: "post.created", run: updated });
  const lines = (await readFile(file, "utf8")).trim().split("\n");
  expect(lines).toHaveLength(2);
  expect(lines.map((line) => JSON.parse(line).type)).toEqual(["run.started", "post.created"]);
  expect((await new SwarmStore(root).load(run.id))?.run.posts[0]?.text).toBe("repaired");
});

test("worker config maps tool allow lists to host toolPolicy and records deny-only limits", async () => {
  const parent = parentAgent();
  const paseo = {
    config: { get: async () => ({ config: { agentProfiles: [] } }) },
    providers: {
      listModels: async () => ({
        models: [{ id: "gpt-5.4", isSelectable: true, isDefault: true }],
      }),
      listModes: async () => ({ modes: [] }),
      listControls: async () => ({ controls: [] }),
    },
  } as unknown as import("@getpaseo/client").PaseoApi;
  const allowed = await workerConfig(paseo, parent, {
    provider: "codex",
    model: "gpt-5.4",
    toolsAllow: ["read", "mcp:docs/search", "write"],
    toolsDeny: ["write"],
  });
  expect(allowed.toolPolicy).toMatchObject({
    preapproved: [
      { kind: "tool", name: "read" },
      { kind: "mcp", server: "docs", tool: "search" },
    ],
    unmatched: "deny",
    denyMessage: expect.stringContaining("write"),
  });
  const denyOnly = await workerConfig(paseo, parent, {
    provider: "codex",
    model: "gpt-5.4",
    toolsDeny: ["write"],
  });
  expect(denyOnly.toolPolicy).toBeUndefined();
});

test("capabilities record tool policy mapping and deny-only as unenforced; monitor role configures monitor", () => {
  const run = baseRun({
    policy: samplePolicy({
      members: [
        { name: "monitor", role: "monitor", brief: "Watch custom", provider: "pi", model: "pi-m" },
        { name: "worker", role: "worker", brief: "Work" },
      ],
    }),
  });
  const fake = fakeSwarm({ run });
  const swarm = new LiveSwarm(fake.ctx, run.policy);
  expect(run.members.find((member) => member.id === "monitor")).toMatchObject({
    brief: "Watch custom",
    provider: "pi",
    model: "pi-m",
    capabilities: { readOnly: true, enforced: false },
  });
  swarm.add({
    name: "scoped",
    brief: "Scoped",
    toolsAllow: ["read", "mcp:docs/search"],
    toolsDeny: ["write"],
  });
  expect(run.members.find((member) => member.id === "scoped")?.capabilities).toMatchObject({
    toolsAllow: ["read", "mcp:docs/search"],
    toolsDeny: ["write"],
    toolsEnforced: true,
    notes: expect.arrayContaining([
      expect.stringContaining("allow list mapped"),
      expect.stringContaining("auto-approved"),
      expect.stringContaining("0.21.0"),
    ]),
  });
  swarm.add({ name: "deny-only", brief: "Deny only", toolsDeny: ["write"] });
  expect(run.members.find((member) => member.id === "deny-only")?.capabilities).toMatchObject({
    toolsEnforced: false,
    notes: [expect.stringContaining("cannot express individual denials")],
  });
});

test("team capacity counts monitor and verifiers; budget pause blocks new member turns", async () => {
  const capped = fakeSwarm({
    run: baseRun({
      policy: samplePolicy({
        members: [],
        team: { maxWorkers: 5, maxMembers: 2 },
      }),
    }),
  });
  const swarm = new LiveSwarm(capped.ctx, capped.run.policy);
  expect(() => swarm.add({ name: "worker-a", brief: "Work" })).toThrow(/maxMembers/i);

  let replies = 0;
  const budgeted = fakeSwarm({
    run: baseRun({ budget: { maxTurns: 1 } }),
    reply: () => {
      replies++;
      return "done";
    },
  });
  const paused = new LiveSwarm(budgeted.ctx);
  paused.add({ name: "worker-a", brief: "Work" });
  await expect.poll(() => budgeted.run.needsMe?.some((item) => item.kind === "budget")).toBe(true);
  paused.add({ name: "worker-b", brief: "More work" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(replies).toBe(1);
  expect(budgeted.run.members.find((member) => member.id === "worker-b")?.status).toBe("waiting");
});

test("failed turn requeues messages for continuation without automatic retry", async () => {
  let attempts = 0;
  const run = baseRun();
  const fake = fakeSwarm({
    run,
    reply: (_prompt, memberId) => {
      if (memberId !== "worker") return "ok";
      attempts++;
      if (attempts === 1) throw new Error("temporary failure");
      return "recovered";
    },
  });
  const swarm = new LiveSwarm(fake.ctx);
  swarm.add({ name: "worker", brief: "Original brief" });
  await expect
    .poll(() => run.needsMe?.some((item) => item.kind === "failed" && item.memberId === "worker"))
    .toBe(true);
  expect(attempts).toBe(1);
  expect(run.needsMe).toContainEqual(
    expect.objectContaining({ kind: "continuation", memberId: "worker", status: "open" }),
  );
  expect(run.swarm?.seats?.worker?.inbox).toEqual(["Original brief"]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(attempts).toBe(1);
  swarm.post("coordinator", "Try again", "worker");
  await expect
    .poll(() => run.members.find((member) => member.id === "worker")?.status)
    .toBe("waiting");
  expect(attempts).toBe(2);
  const retryPrompt = fake.prompts.find((entry) => entry.prompt.includes("Try again"))?.prompt;
  expect(retryPrompt).toContain("Original brief");
  expect(retryPrompt).toContain("Try again");
});

test("detach waits for an interrupted turn to requeue and restore resumes queued inbox messages", async () => {
  const run = baseRun({ id: "55555555-5555-4555-8555-555555555555" });
  const controller = new AbortController();
  let release: (() => void) | undefined;
  const interrupted = fakeSwarm({
    run,
    signal: controller.signal,
    reply: (_prompt, memberId) =>
      memberId === "worker"
        ? new Promise<TurnResult>((resolve) => {
            release = () => resolve({ text: "late" });
          })
        : "ok",
  });
  const swarm = new LiveSwarm(interrupted.ctx);
  swarm.add({ name: "worker", brief: "Queued work" });
  await expect
    .poll(() => interrupted.prompts.some((entry) => entry.prompt.includes("Queued work")))
    .toBe(true);
  controller.abort();
  release?.();
  await swarm.detach();
  expect(run.swarm?.seats?.worker?.inbox).toEqual(["Queued work"]);

  const restoredRun = { ...run, members: run.members.map((member) => ({ ...member })) };
  const resumed = fakeSwarm({ run: restoredRun, reply: () => "resumed" });
  const restored = new LiveSwarm(resumed.ctx, restoredRun.policy, run.swarm);
  await restored.reconcile();
  await expect
    .poll(() => resumed.prompts.some((entry) => entry.prompt.includes("Queued work")))
    .toBe(true);
  await expect
    .poll(() => restoredRun.members.find((member) => member.id === "worker")?.status)
    .toBe("waiting");
  expect(restoredRun.needsMe).toContainEqual(
    expect.objectContaining({ kind: "continuation", memberId: "worker" }),
  );
});

test("board default reads the latest page and truncates oversized posts on record", () => {
  const run = baseRun();
  const fake = fakeSwarm({ run });
  const swarm = new LiveSwarm(fake.ctx);
  swarm.add({ name: "worker", brief: "Work" });
  for (let i = 0; i < 5; i++) swarm.post("coordinator", "latest " + i, "worker");
  const latest = swarm.board({ limit: 2 });
  expect(latest.posts.map((post) => post.seq)).toEqual(run.posts.slice(-2).map((post) => post.seq));
  expect(latest.posts.at(-1)?.text).toBe("latest 4");
  expect(latest.hasMore).toBe(true);
  swarm.post("coordinator", "x".repeat(9000), "worker");
  const long = run.posts.at(-1)!;
  expect(long.text).toHaveLength(8000);
  expect(long.text.endsWith("…")).toBe(true);
  expect(long.sizeBytes).toBe(Buffer.byteLength(long.text, "utf8"));
});

test("oversized reply, review details and finish summary persist and restore as bounded posts", async () => {
  const root = await directory();
  const store = new SwarmStore(root);
  const reviewGate = Promise.withResolvers<void>();
  const run = baseRun({
    id: "66666666-6666-4666-8666-666666666666",
    policy: samplePolicy({
      members: [
        { name: "worker", role: "worker", brief: "Work" },
        { name: "verifier", role: "verifier", brief: "Verify" },
      ],
    }),
  });
  const fake = fakeSwarm({
    run,
    reply: async (_prompt, memberId) => {
      if (memberId === "worker") return "w".repeat(9000);
      if (memberId === "verifier") {
        await reviewGate.promise;
        return "verified";
      }
      return "ok";
    },
  });
  const swarm = new LiveSwarm(fake.ctx, run.policy);
  const member = (id: string) => run.members.find((candidate) => candidate.id === id)!;
  await expect.poll(() => member("verifier").status).toBe("running");
  swarm.review("verifier", true, "d".repeat(9000), {
    checks: [{ name: "tests", status: "passed" }],
  });
  reviewGate.resolve();
  await expect.poll(() => member("verifier").status).toBe("waiting");
  await expect.poll(() => member("worker").status).toBe("waiting");
  swarm.finish("s".repeat(9000));
  await swarm.flush();
  await store.append(run.id, { type: "run.finished", run, swarm: swarm.snapshot() });
  const loaded = await new SwarmStore(root).load(run.id);
  expect(loaded?.run.status).toBe("done");
  expect(loaded?.run.posts.every((post) => post.text.length <= 8000)).toBe(true);
  expect(loaded?.run.posts.find((post) => post.from === "worker")?.text).toMatch(/^w{100}.*…$/);
  expect(loaded?.run.posts.find((post) => post.from === "verifier")?.text).toMatch(/^d{100}.*…$/);
  expect(
    loaded?.run.posts.some((post) => post.from === "coordinator" && /^s{100}.*…$/.test(post.text)),
  ).toBe(true);
});

test("observe receives bounded runs for oversized replies and summaries after runner persistence", async () => {
  const root = await directory();
  const parentId = "runner-observe";
  const fake = fakeRunnerPaseo(parentId, {
    reply: (prompt) =>
      prompt.startsWith("You are @verifier") ? '{"approved":true}' : "r".repeat(9000),
  });
  const orchestration = new Orchestration(root);
  const observed: Array<Run | null> = [];
  const abort = new AbortController();
  const policy = await orchestration.savePolicy({
    name: "Observe Long",
    coordinator: { brief: "Lead this task", duties: "Keep the team aligned" },
    members: [{ name: "worker", role: "worker", brief: "Work" }],
    acceptance: { rules: ["Rule from policy"], reviewTimeoutMs: 4321 },
  });
  orchestration.observe(parentId, (run) => observed.push(run), abort.signal);
  try {
    await orchestration.launch(
      parentId,
      { mode: "swarm", request: "Observe long output", policyId: policy.id },
      fake.paseo,
    );
    const { swarm } = orchestration.swarmFor(parentId, true);
    const current = () => orchestration.inspect(parentId);
    await expect
      .poll(() => current()?.members.find((member) => member.id === "worker")?.status)
      .toBe("waiting");
    await expect
      .poll(() => current()?.members.find((member) => member.kind === "verifier")?.status)
      .toBe("waiting");
    const coordinatorPrompt = fake.prompts.find((prompt) =>
      prompt.includes("Coordinate a live Paseo swarm"),
    )!;
    expect(coordinatorPrompt).toContain("Lead this task");
    expect(coordinatorPrompt).toContain("Keep the team aligned");
    expect(coordinatorPrompt).toContain("Acceptance rule: Rule from policy");
    const verifierPrompt = fake.prompts.find((prompt) => prompt.startsWith("You are @verifier"))!;
    expect(fake.timeouts.find((entry) => entry.prompt === verifierPrompt)?.timeoutMs).toBe(4321);
    swarm.finish("s".repeat(9000));
    await swarm.flush();
    await expect.poll(() => current()?.status).toBe("done");
    expect(observed.some((run) => run?.status === "done")).toBe(true);
    expect(
      observed.every((run) => !run || run.posts.every((post) => post.text.length <= 8000)),
    ).toBe(true);
    const runId = current()!.id;
    const loaded = await new SwarmStore(root).load(runId);
    expect(loaded?.run.status).toBe("done");
    expect(loaded?.run.posts.every((post) => post.text.length <= 8000)).toBe(true);
    expect(loaded?.run.posts.some((post) => post.text.startsWith("r".repeat(100)))).toBe(true);
    expect(
      loaded?.run.posts.some(
        (post) => post.from === "coordinator" && post.text.startsWith("s".repeat(100)),
      ),
    ).toBe(true);
  } finally {
    abort.abort();
    await orchestration.dispose();
  }
});

test("idempotent post replay does not wake recipients or notify the coordinator again", async () => {
  const run = baseRun();
  const fake = fakeSwarm({ run, reply: () => "ok" });
  const swarm = new LiveSwarm(fake.ctx);
  swarm.add({ name: "worker", brief: "Work" });
  await expect
    .poll(() => run.members.find((member) => member.id === "worker")?.status)
    .toBe("waiting");
  const pingPrompts = () => fake.prompts.filter((entry) => entry.prompt.includes("Ping")).length;
  swarm.post("coordinator", "Ping", "worker", { idempotencyKey: "ping-key" });
  await expect.poll(pingPrompts).toBe(1);
  swarm.post("coordinator", "Ping", "worker", { idempotencyKey: "ping-key" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(pingPrompts()).toBe(1);

  const notifyCount = () => fake.notifications.filter((text) => text.includes("Report")).length;
  swarm.post("worker", "Report", "coordinator", { idempotencyKey: "report-key" });
  await expect.poll(notifyCount).toBe(1);
  swarm.post("worker", "Report", "coordinator", { idempotencyKey: "report-key" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(notifyCount()).toBe(1);
});

test("restore recreates a profile member using the persisted profile before first spawn", async () => {
  const run = baseRun({
    id: "77777777-7777-4777-8777-777777777777",
    members: [
      {
        id: "profile-worker",
        phase: 0,
        kind: "worker",
        status: "waiting",
        brief: "Work through profile",
        capabilities: { readOnly: false },
      },
    ],
  });
  const fake = fakeSwarm({ run });
  const swarm = new LiveSwarm(fake.ctx, run.policy, {
    revision: 1,
    seats: { "profile-worker": { profile: "pi-scan", inbox: [] } },
  });
  swarm.post("coordinator", "Start profile work", "profile-worker");
  await expect
    .poll(() => fake.prompts.some((entry) => entry.prompt.includes("Start profile work")))
    .toBe(true);
  expect(fake.created[0]).toMatchObject({ type: "pi-scan" });
});

test("worker config auto-approves swarm collaboration MCP tools and rejects deny conflicts", async () => {
  const parent = parentAgent();
  const paseo = {
    config: { get: async () => ({ config: { agentProfiles: [] } }) },
    providers: {
      listModels: async () => ({
        models: [{ id: "gpt-5.4", isSelectable: true, isDefault: true }],
      }),
      listModes: async () => ({ modes: [] }),
      listControls: async () => ({ controls: [] }),
    },
  } as unknown as import("@getpaseo/client").PaseoApi;
  const worker = await workerConfig(paseo, parent, {
    provider: "codex",
    model: "gpt-5.4",
    toolsAllow: ["read"],
    swarmKind: "worker",
  });
  expect(worker.toolPolicy?.preapproved).toEqual(
    expect.arrayContaining([
      { kind: "tool", name: "read" },
      { kind: "mcp", server: "paseo", tool: "swarm_read_board" },
      { kind: "mcp", server: "paseo", tool: "swarm_post" },
    ]),
  );
  const verifier = await workerConfig(paseo, parent, {
    provider: "codex",
    model: "gpt-5.4",
    toolsAllow: ["read"],
    swarmKind: "verifier",
  });
  expect(verifier.toolPolicy?.preapproved).toEqual(
    expect.arrayContaining([{ kind: "mcp", server: "paseo", tool: "swarm_review" }]),
  );
  await expect(
    workerConfig(paseo, parent, {
      provider: "codex",
      model: "gpt-5.4",
      toolsAllow: ["read"],
      toolsDeny: ["swarm_post"],
      swarmKind: "worker",
    }),
  ).rejects.toThrow(/swarm_post/);
});

test("runner counts a turn without re-adding unchanged lastUsage and avoids false budget pause", async () => {
  const root = await directory();
  const parentId = "runner-usage";
  let workerCalls = 0;
  const fake = fakeRunnerPaseo(parentId, {
    usage: (prompt) => {
      if (!prompt.startsWith("You are @worker")) return undefined;
      workerCalls++;
      return workerCalls === 1 ? { inputTokens: 10, outputTokens: 5, totalCostUsd: 0.25 } : null;
    },
  });
  const orchestration = new Orchestration(root);
  const policy = await orchestration.savePolicy({
    name: "Usage Once",
    members: [{ name: "worker", role: "worker", brief: "Work" }],
    budget: { maxTokens: 20 },
  });
  try {
    await orchestration.launch(
      parentId,
      { mode: "swarm", request: "Usage task", policyId: policy.id },
      fake.paseo,
    );
    const current = () => orchestration.inspect(parentId);
    const worker = () => current()?.members.find((member) => member.id === "worker");
    const verifier = () => current()?.members.find((member) => member.kind === "verifier");
    await expect.poll(() => worker()?.status).toBe("waiting");
    await expect.poll(() => verifier()?.status).toBe("waiting");
    expect(worker()?.usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      totalCostUsd: 0.25,
      turns: 1,
    });
    const { swarm } = orchestration.swarmFor(parentId, true);
    swarm.post("coordinator", "Second turn", "worker");
    await expect
      .poll(() => fake.prompts.filter((prompt) => prompt.startsWith("You are @worker")).length)
      .toBe(2);
    await expect.poll(() => worker()?.status).toBe("waiting");
    expect(worker()?.usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      totalCostUsd: 0.25,
      turns: 2,
    });
    expect(current()?.usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 5,
      totalCostUsd: 0.25,
    });
    expect(
      current()?.needsMe?.some((item) => item.kind === "budget" && item.status === "open"),
    ).toBe(false);
  } finally {
    await orchestration.dispose();
  }
});

test("runner budget pauses at the limit and resumes after the coordinator raises it", async () => {
  const root = await directory();
  const parentId = "runner-budget";
  const fake = fakeRunnerPaseo(parentId);
  const orchestration = new Orchestration(root);
  const policy = await orchestration.savePolicy({
    name: "Runner Budget",
    members: [{ name: "worker", role: "worker", brief: "Work" }],
    budget: { maxTurns: 1 },
  });
  try {
    await orchestration.launch(
      parentId,
      { mode: "swarm", request: "Budget task", policyId: policy.id },
      fake.paseo,
    );
    const current = () => orchestration.inspect(parentId);
    const worker = () => current()?.members.find((member) => member.id === "worker");
    await expect.poll(() => worker()?.status).toBe("waiting");
    await expect
      .poll(() =>
        current()?.needsMe?.some((item) => item.kind === "budget" && item.status === "open"),
      )
      .toBe(true);
    const runId = current()!.id;
    await orchestration.setSwarmBudget(parentId, runId, { maxTurns: 5 });
    const { swarm } = orchestration.swarmFor(parentId, true);
    swarm.post("coordinator", "Continue after raise", "worker");
    await expect.poll(() => worker()?.usage?.turns).toBe(2);
    await expect
      .poll(() => current()?.needsMe?.find((item) => item.kind === "budget")?.status)
      .toBe("resolved");
  } finally {
    await orchestration.dispose();
  }
});

test("legacy workflow run.json with a >8000 post loads and lists", async () => {
  const root = await directory();
  const runId = "88888888-8888-4888-8888-888888888888";
  const owner = "99999999-9999-4999-8999-999999999999";
  const run = baseRun({
    id: runId,
    mode: "workflow",
    status: "done",
    posts: [
      {
        id: 1,
        seq: 1,
        from: "coordinator",
        text: "x".repeat(9000),
        recipients: [],
      },
    ],
  });
  const directoryPath = path.join(root, "runs", runId);
  await mkdir(directoryPath, { recursive: true });
  await writeFile(path.join(directoryPath, "run.json"), JSON.stringify({ owner, run }), "utf8");
  const store = new WorkflowStore(root);
  expect((await store.load(runId))?.run.posts[0]?.text).toHaveLength(9000);
  expect((await store.records()).map((record) => record.run.id)).toContain(runId);
});

test("review bounds post evidenceRefs while keeping full refs in verdict and run", async () => {
  const root = await directory();
  const store = new SwarmStore(root);
  const gate = Promise.withResolvers<void>();
  const run = baseRun({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
  const fake = fakeSwarm({
    run,
    reply: async (_prompt, memberId) => {
      if (memberId === "verifier") {
        await gate.promise;
        return "ok";
      }
      return "done";
    },
  });
  const swarm = new LiveSwarm(fake.ctx);
  swarm.add({ name: "worker", brief: "Work" });
  const verifier = () => run.members.find((member) => member.id === "verifier")!;
  await expect.poll(() => verifier().status).toBe("running");
  const checks = Array.from({ length: 60 }, (_, index) => ({
    name: `check-${index}`,
    status: "passed" as const,
    outputRef: `ref-${index}-` + "r".repeat(600),
  }));
  swarm.review("verifier", true, "Checked", { checks });
  gate.resolve();
  await expect.poll(() => verifier().status).toBe("waiting");
  const post = run.posts.find((entry) => entry.from === "verifier")!;
  expect(post.evidenceRefs).toHaveLength(50);
  expect(post.evidenceRefs?.every((ref) => ref.length <= 500)).toBe(true);
  expect(run.verdicts?.at(-1)?.evidence?.checks).toHaveLength(60);
  expect(run.evidenceRefs).toHaveLength(60);
  await store.append(run.id, { type: "review.submitted", run, swarm: swarm.snapshot() });
  const loaded = await new SwarmStore(root).load(run.id);
  expect(loaded?.run.posts.find((entry) => entry.from === "verifier")?.evidenceRefs).toHaveLength(
    50,
  );
});

test("reconcile clears stale handles and rebuilds missing agents from queued or resent messages", async () => {
  const run = baseRun({
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    members: [
      {
        id: "queued",
        phase: 0,
        kind: "worker",
        status: "running",
        brief: "Queued work",
        agentId: "missing-q",
      },
      {
        id: "resent",
        phase: 0,
        kind: "worker",
        status: "failed",
        brief: "Resent work",
        agentId: "missing-r",
      },
    ],
  });
  const fake = fakeSwarm({ run, listAgents: async () => [] });
  for (const id of ["missing-q", "missing-r"]) {
    fake.handles.set(id, {
      ...fake.makeHandle(id),
      refresh: async () => null,
    } as unknown as PaseoAgentHandle);
  }
  const swarm = new LiveSwarm(fake.ctx, run.policy, {
    revision: 1,
    seats: {
      queued: { inbox: ["Continue queued"], requested: -1, approved: -1 },
      resent: { inbox: [], requested: -1, approved: -1 },
    },
  });
  await swarm.reconcile();
  const queued = run.members.find((member) => member.id === "queued")!;
  await expect.poll(() => queued.status).toBe("waiting");
  expect(queued.agentId).toBeDefined();
  expect(queued.agentId).not.toBe("missing-q");
  expect(fake.prompts.some((entry) => entry.prompt.includes("Continue queued"))).toBe(true);
  const resent = run.members.find((member) => member.id === "resent")!;
  expect(resent.status).toBe("failed");
  expect(resent.agentId).toBeUndefined();
  swarm.post("coordinator", "Resend brief", "resent");
  await expect.poll(() => resent.status).toBe("waiting");
  expect(resent.agentId).toBeDefined();
  expect(resent.agentId).not.toBe("missing-r");
  expect(fake.prompts.some((entry) => entry.prompt.includes("Resend brief"))).toBe(true);
});

test("profile and cross-provider capabilities resolve before spawn and recalculate after spawn", async () => {
  const run = baseRun({
    policy: samplePolicy({
      members: [
        {
          name: "profile-worker",
          role: "worker",
          brief: "Profile work",
          profile: "codex-profile",
          readOnly: true,
        },
      ],
    }),
  });
  const fake = fakeSwarm({
    run,
    resolveWorker: (config) => {
      if (config.type === "codex-profile")
        return {
          provider: "codex",
          model: "gpt-5.4",
          profile: "codex-profile",
          supportsMcpServers: true,
          modes: [{ id: "auto" }],
        };
      if (config.provider === "pi")
        return {
          provider: "pi",
          model: "pi-m",
          supportsMcpServers: false,
          modes: [{ id: "auto" }],
        };
      return { provider: "claude", model: "claude-m", supportsMcpServers: true, modes: [] };
    },
  });
  const swarm = new LiveSwarm(fake.ctx, run.policy);
  await expect
    .poll(() => run.members.find((member) => member.id === "profile-worker")?.status)
    .toBe("waiting");
  expect(run.members.find((member) => member.id === "profile-worker")?.capabilities).toMatchObject({
    readOnly: true,
    enforced: true,
  });
  expect(fake.created.find((config) => config.key === "profile-worker")?.type).toBe(
    "codex-profile",
  );
  const before = fake.created.length;
  swarm.add({
    name: "pi-mcp",
    brief: "Use MCP",
    provider: "pi",
    mcpServers: { docs: { type: "stdio", command: "node" } },
  });
  await expect
    .poll(() => run.members.find((member) => member.id === "pi-mcp")?.status)
    .toBe("failed");
  expect(run.members.find((member) => member.id === "pi-mcp")?.error).toContain(
    "does not support MCP",
  );
  expect(fake.created.length).toBe(before);
  swarm.add({
    name: "pi-mode",
    brief: "Mode",
    provider: "pi",
    permissionMode: "missing",
  });
  await expect
    .poll(() => run.members.find((member) => member.id === "pi-mode")?.status)
    .toBe("failed");
  expect(run.members.find((member) => member.id === "pi-mode")?.error).toContain("permission mode");
  expect(fake.created.length).toBe(before);
  const originalCreate = fake.ctx.create;
  fake.ctx.create = async (title, config) => {
    const handle = await originalCreate(title, config);
    const agent = handle.current();
    if (agent) (agent as { provider: string }).provider = "claude";
    return handle;
  };
  swarm.add({ name: "spawned-claude", brief: "Work", provider: "pi", toolsAllow: ["read"] });
  await expect
    .poll(() => run.members.find((member) => member.id === "spawned-claude")?.status)
    .toBe("waiting");
  const spawned = run.members.find((member) => member.id === "spawned-claude")!;
  expect(spawned.provider).toBe("claude");
  expect(spawned.capabilities).toMatchObject({ toolsEnforced: true });
  expect(spawned.capabilities?.notes?.some((note) => note.includes("allow list mapped"))).toBe(
    true,
  );
});

test.each([true, false])(
  "requireEvidence requires every active verifier to submit structured evidence (structured first=%s)",
  async (structuredFirst) => {
    const gates = new Map<string, Array<() => void>>();
    const run = baseRun({
      policy: samplePolicy({
        members: [
          { name: "worker", role: "worker", brief: "Work" },
          { name: "verifier-a", role: "verifier", brief: "Verify A" },
          { name: "verifier-b", role: "verifier", brief: "Verify B" },
        ],
        acceptance: { requireEvidence: true },
      }),
    });
    const fake = fakeSwarm({
      run,
      reply: (_prompt, memberId) => {
        if (memberId?.startsWith("verifier"))
          return new Promise<TurnResult>((resolve) => {
            const list = gates.get(memberId) ?? [];
            list.push(() => resolve({ text: "ok" }));
            gates.set(memberId, list);
          });
        return "ok";
      },
    });
    const swarm = new LiveSwarm(fake.ctx, run.policy);
    const release = (memberId: string) => gates.get(memberId)?.shift()?.();
    const member = (id: string) => run.members.find((candidate) => candidate.id === id)!;
    await expect.poll(() => member("verifier-a").status).toBe("running");
    await expect.poll(() => member("verifier-b").status).toBe("running");
    const submitStructured = (reviewer: string) =>
      swarm.review(reviewer, true, "Structured", {
        checks: [{ name: "tests", status: "passed" }],
      });
    const submitUnverified = (reviewer: string) =>
      swarm.review(reviewer, true, "Unverified", {
        checks: [{ name: "tests", status: "passed" }],
        unverified: ["Could not inspect the branch"],
      });
    const structured = "verifier-a";
    const unverified = "verifier-b";
    if (structuredFirst) {
      submitStructured(structured);
      submitUnverified(unverified);
    } else {
      submitUnverified(unverified);
      submitStructured(structured);
    }
    release("verifier-a");
    release("verifier-b");
    await expect.poll(() => member("verifier-a").status).toBe("waiting");
    await expect.poll(() => member("verifier-b").status).toBe("waiting");
    expect(() => swarm.finish("done")).toThrow(/unverified items from @verifier-b/);
    swarm.post("coordinator", "Submit structured evidence", unverified);
    await expect.poll(() => member(unverified).status).toBe("running");
    submitStructured(unverified);
    release(unverified);
    await expect.poll(() => member(unverified).status).toBe("waiting");
    expect(() => swarm.finish("done")).not.toThrow();
  },
);

test("detach timeout requeues in-flight messages and orchestration dispose stays bounded", async () => {
  const hanging = fakeSwarm();
  hanging.ctx.create = () => new Promise<PaseoAgentHandle>(() => {});
  const hangingSwarm = new LiveSwarm(hanging.ctx);
  hangingSwarm.add({ name: "worker", brief: "Hanging work" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const start = Date.now();
  await hangingSwarm.detach(20);
  expect(Date.now() - start).toBeLessThan(500);
  expect(hanging.run.swarm?.seats?.worker?.inbox).toEqual(["Hanging work"]);

  const root = await directory();
  const parentId = "runner-detach";
  const fake = fakeRunnerPaseo(parentId, { createHangs: true });
  const orchestration = new Orchestration(root, { detachTimeoutMs: 20 });
  const policy = await orchestration.savePolicy({
    name: "Detach Timeout",
    members: [{ name: "worker", role: "worker", brief: "Hanging runner work" }],
  });
  try {
    await orchestration.launch(
      parentId,
      { mode: "swarm", request: "Detach task", policyId: policy.id },
      fake.paseo,
    );
    await expect
      .poll(() => orchestration.inspect(parentId)?.members.find((m) => m.id === "worker")?.status)
      .toBe("running");
    const runId = orchestration.inspect(parentId)!.id;
    const disposeStart = Date.now();
    await orchestration.dispose();
    expect(Date.now() - disposeStart).toBeLessThan(1000);
    const saved = await new SwarmStore(root).load(runId);
    expect(saved?.run.swarm?.seats?.worker?.inbox).toEqual(["Hanging runner work"]);
  } finally {
    await orchestration.dispose().catch(() => {});
  }
});

test("resolveWorkerTarget resolves profile provider, model and cross-provider capabilities", async () => {
  const parent = parentAgent();
  const paseo = {
    config: {
      get: async () => ({
        config: {
          agentProfiles: [
            { id: "codex-profile", provider: "codex", model: "gpt-5.4" },
            { id: "pi-profile", provider: "pi", model: "pi-m" },
          ],
        },
      }),
    },
    providers: {
      listModes: async (provider: string) => ({
        modes: provider === "pi" ? [{ id: "auto" }] : [{ id: "auto" }],
      }),
    },
    agents: {
      list: async () => ({
        entries: [
          {
            agent: {
              ...parent,
              id: "pi-existing",
              provider: "pi",
              capabilities: { supportsMcpServers: false },
            },
          },
        ],
      }),
    },
  } as unknown as import("@getpaseo/client").PaseoApi;
  expect(
    await resolveWorkerTarget(paseo, parent, { key: "a", type: "codex-profile" }),
  ).toMatchObject({
    provider: "codex",
    model: "gpt-5.4",
    profile: "codex-profile",
    supportsMcpServers: true,
  });
  expect(await resolveWorkerTarget(paseo, parent, { key: "b", type: "pi-profile" })).toMatchObject({
    provider: "pi",
    model: "pi-m",
    profile: "pi-profile",
    supportsMcpServers: false,
    modes: [{ id: "auto" }],
  });
});

async function runTwoWorkerTurns(
  options: NonNullable<Parameters<typeof fakeRunnerPaseo>[1]>,
  budget?: { maxTokens?: number },
  provider?: string,
  turnCount = 2,
) {
  const root = await directory();
  const parentId = "runner-usage-case";
  const fake = fakeRunnerPaseo(parentId, options);
  const orchestration = new Orchestration(root);
  const policy = await orchestration.savePolicy({
    name: "Usage Case",
    members: [
      {
        name: "worker",
        role: "worker",
        brief: "Work",
        ...(provider ? { provider, model: "gpt-5.4" } : {}),
      },
    ],
    ...(budget ? { budget } : {}),
  });
  try {
    await orchestration.launch(
      parentId,
      { mode: "swarm", request: "Usage case", policyId: policy.id },
      fake.paseo,
    );
    const current = () => orchestration.inspect(parentId);
    const worker = () => current()?.members.find((member) => member.id === "worker");
    const verifier = () => current()?.members.find((member) => member.kind === "verifier");
    await expect.poll(() => worker()?.status).toBe("waiting");
    await expect.poll(() => verifier()?.status).toBe("waiting");
    const { swarm } = orchestration.swarmFor(parentId, true);
    for (let turn = 2; turn <= turnCount; turn += 1) {
      swarm.post("coordinator", `Turn ${turn}`, "worker");
      await expect.poll(() => worker()?.usage?.turns).toBe(turn);
      await expect.poll(() => worker()?.status).toBe("waiting");
    }
    return {
      workerUsage: worker()?.usage,
      runUsage: current()?.usage,
      budgetOpen:
        current()?.needsMe?.some((item) => item.kind === "budget" && item.status === "open") ??
        false,
    };
  } finally {
    await orchestration.dispose();
  }
}

test("runner counts identical usage on consecutive turns and keeps context-only turns from duplicating tokens", async () => {
  const same = await runTwoWorkerTurns({
    usage: (prompt) =>
      prompt.startsWith("You are @worker")
        ? { inputTokens: 10, outputTokens: 5, totalCostUsd: 0.25 }
        : undefined,
  });
  expect(same.workerUsage).toMatchObject({
    inputTokens: 20,
    outputTokens: 10,
    totalCostUsd: 0.5,
    turns: 2,
  });
  expect(same.runUsage).toMatchObject({ inputTokens: 20, outputTokens: 10, totalCostUsd: 0.5 });

  const contextOnly = await runTwoWorkerTurns(
    {
      usage: (prompt, attempt) => {
        if (!prompt.startsWith("You are @worker")) return undefined;
        return attempt === 1
          ? {
              inputTokens: 10,
              outputTokens: 5,
              totalCostUsd: 0.25,
              contextWindowMaxTokens: 1000,
              contextWindowUsedTokens: 100,
            }
          : { contextWindowMaxTokens: 1000, contextWindowUsedTokens: 200 };
      },
    },
    { maxTokens: 20 },
  );
  expect(contextOnly.workerUsage).toMatchObject({
    inputTokens: 10,
    outputTokens: 5,
    totalCostUsd: 0.25,
    contextWindowMaxTokens: 1000,
    contextWindowUsedTokens: 200,
    turns: 2,
  });
  expect(contextOnly.budgetOpen).toBe(false);
});

test("runner merges partial per-turn usage fields without inventing zero or carrying old fields", async () => {
  const partial = await runTwoWorkerTurns({
    usage: (prompt, attempt) => {
      if (!prompt.startsWith("You are @worker")) return undefined;
      return attempt === 1
        ? { inputTokens: 10, outputTokens: 5, totalCostUsd: 0.25 }
        : { outputTokens: 7 };
    },
  });
  expect(partial.workerUsage).toMatchObject({
    inputTokens: 10,
    outputTokens: 12,
    totalCostUsd: 0.25,
    turns: 2,
  });
  expect(partial.workerUsage?.cachedInputTokens).toBeUndefined();

  const eventMerged = await runTwoWorkerTurns({
    usageEvents: (prompt) => {
      if (!prompt.startsWith("You are @worker")) return undefined;
      return [
        { type: "usage_updated", usage: { contextWindowUsedTokens: 50 } },
        {
          type: "turn_completed",
          usage: {
            inputTokens: 4,
            outputTokens: 2,
            totalCostUsd: 0.1,
            contextWindowUsedTokens: 50,
          },
        },
      ];
    },
  });
  expect(eventMerged.workerUsage).toMatchObject({
    inputTokens: 8,
    outputTokens: 4,
    totalCostUsd: 0.2,
    contextWindowUsedTokens: 50,
    turns: 2,
  });
});

test.each(["pi", "omp", "opencode"])(
  "runner captures per-turn usage from waitForFinish for the %s wire shape without timeline usage",
  async (provider) => {
    const result = await runTwoWorkerTurns(
      {
        turnUsage: (prompt) =>
          prompt.startsWith("You are @worker")
            ? { inputTokens: 10, outputTokens: 5, totalCostUsd: 0.25 }
            : undefined,
      },
      { maxTokens: 20 },
      provider,
    );
    expect(result.workerUsage).toMatchObject({
      inputTokens: 20,
      outputTokens: 10,
      totalCostUsd: 0.5,
      turns: 2,
    });
    expect(result.budgetOpen).toBe(true);
  },
);

async function cumulativeTurnDeltas(provider: "pi" | "omp") {
  const stats = [
    {
      tokens: { input: 10, cacheRead: 2, output: 4 },
      cost: 0.25,
      contextUsage: { contextWindow: 1000, tokens: 20 },
    },
    {
      tokens: { input: 20, cacheRead: 4, output: 8 },
      cost: 0.5,
      contextUsage: { contextWindow: 1000, tokens: 40 },
    },
  ];
  let read = 0;
  const options = {
    scheduler: { schedulePoll: () => () => {} },
    readStats: async () => stats[Math.min(read++, 1)]!,
    onUsage: () => {},
    onPollError: () => {},
  };
  const poller = provider === "pi" ? new PiUsagePoller(options) : new OmpUsagePoller(options);
  const deltas: Array<{
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
    totalCostUsd?: number;
    contextWindowMaxTokens?: number;
    contextWindowUsedTokens?: number;
  }> = [];
  poller.startTurn("turn-1");
  const first = await poller.completeTurn("turn-1");
  if (first) deltas.push(first);
  poller.startTurn("turn-2");
  const second = await poller.completeTurn("turn-2");
  if (second) deltas.push(second);
  poller.close();
  return deltas;
}

test.each(["pi", "omp"] as const)(
  "provider cumulative stats feed runner and LiveSwarm totals without double counting (%s)",
  async (provider) => {
    const deltas = await cumulativeTurnDeltas(provider);
    expect(deltas).toMatchObject([
      {
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 4,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 1000,
        contextWindowUsedTokens: 20,
      },
      {
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 4,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 1000,
        contextWindowUsedTokens: 40,
      },
    ]);
    const runWithBudget = (maxTokens: number) => {
      const queue = [...deltas];
      return runTwoWorkerTurns(
        {
          turnUsage: (prompt) => (prompt.startsWith("You are @worker") ? queue.shift() : undefined),
        },
        { maxTokens },
        provider,
      );
    };

    const within = await runWithBudget(40);
    expect(within.workerUsage).toMatchObject({
      inputTokens: 20,
      cachedInputTokens: 4,
      outputTokens: 8,
      totalCostUsd: 0.5,
      contextWindowUsedTokens: 40,
      turns: 2,
    });
    expect(within.runUsage).toMatchObject({
      inputTokens: 20,
      cachedInputTokens: 4,
      outputTokens: 8,
      totalCostUsd: 0.5,
    });
    expect(within.budgetOpen).toBe(false);

    const atLimit = await runWithBudget(28);
    expect(atLimit.workerUsage).toMatchObject({
      inputTokens: 20,
      outputTokens: 8,
      totalCostUsd: 0.5,
      turns: 2,
    });
    expect(atLimit.budgetOpen).toBe(true);
  },
);

async function cumulativeContextOnlyTurnDeltas(provider: "pi" | "omp") {
  const stats = [
    {
      tokens: { input: 10, cacheRead: 2, output: 4 },
      cost: 0.25,
      contextUsage: { contextWindow: 1000, tokens: 20 },
    },
    { contextUsage: { contextWindow: 1000, tokens: 40 } },
    {
      tokens: { input: 20, cacheRead: 4, output: 8 },
      cost: 0.5,
      contextUsage: { contextWindow: 1000, tokens: 60 },
    },
  ];
  let read = 0;
  const options = {
    scheduler: { schedulePoll: () => () => {} },
    readStats: async () => stats[Math.min(read++, 2)]!,
    onUsage: () => {},
    onPollError: () => {},
  };
  const poller = provider === "pi" ? new PiUsagePoller(options) : new OmpUsagePoller(options);
  const deltas: Array<{
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
    totalCostUsd?: number;
    contextWindowMaxTokens?: number;
    contextWindowUsedTokens?: number;
  }> = [];
  for (const turnId of ["turn-1", "turn-2", "turn-3"]) {
    poller.startTurn(turnId);
    const usage = await poller.completeTurn(turnId);
    if (usage) deltas.push(usage);
  }
  poller.close();
  return deltas;
}

test.each(["pi", "omp"] as const)(
  "provider context-only middle turn does not reset cumulative totals in runner and LiveSwarm (%s)",
  async (provider) => {
    const deltas = await cumulativeContextOnlyTurnDeltas(provider);
    expect(deltas).toEqual([
      {
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 4,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 1000,
        contextWindowUsedTokens: 20,
      },
      { contextWindowMaxTokens: 1000, contextWindowUsedTokens: 40 },
      {
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 4,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 1000,
        contextWindowUsedTokens: 60,
      },
    ]);
    const runWithBudget = (maxTokens: number) => {
      const queue = [...deltas];
      return runTwoWorkerTurns(
        {
          turnUsage: (prompt) => (prompt.startsWith("You are @worker") ? queue.shift() : undefined),
        },
        { maxTokens },
        provider,
        3,
      );
    };

    const within = await runWithBudget(40);
    expect(within.workerUsage).toMatchObject({
      inputTokens: 20,
      cachedInputTokens: 4,
      outputTokens: 8,
      totalCostUsd: 0.5,
      contextWindowUsedTokens: 60,
      turns: 3,
    });
    expect(within.runUsage).toMatchObject({
      inputTokens: 20,
      cachedInputTokens: 4,
      outputTokens: 8,
      totalCostUsd: 0.5,
    });
    expect(within.budgetOpen).toBe(false);

    const atLimit = await runWithBudget(28);
    expect(atLimit.workerUsage).toMatchObject({
      inputTokens: 20,
      outputTokens: 8,
      totalCostUsd: 0.5,
      turns: 3,
    });
    expect(atLimit.budgetOpen).toBe(true);
  },
);

test("runner keeps usage from waitForFinish after a permission retry without expectedTurnId", async () => {
  const result = await runTwoWorkerTurns({
    permissionOnce: (prompt) => prompt.startsWith("You are @worker"),
    turnUsage: (prompt) =>
      prompt.startsWith("You are @worker")
        ? { inputTokens: 10, outputTokens: 5, totalCostUsd: 0.25 }
        : undefined,
  });
  expect(result.workerUsage).toMatchObject({
    inputTokens: 20,
    outputTokens: 10,
    totalCostUsd: 0.5,
    turns: 2,
  });
});

test("subscription failure fallback does not re-add old usage and counts same-value new usage from waitForFinish", async () => {
  const noNewUsage = await runTwoWorkerTurns(
    {
      timelineSubscribeFails: true,
      usage: (prompt, attempt) =>
        prompt.startsWith("You are @worker") && attempt === 1
          ? { inputTokens: 10, outputTokens: 5 }
          : undefined,
    },
    { maxTokens: 20 },
  );
  expect(noNewUsage.workerUsage).toMatchObject({
    inputTokens: 10,
    outputTokens: 5,
    turns: 2,
  });
  expect(noNewUsage.budgetOpen).toBe(false);

  const sameValue = await runTwoWorkerTurns(
    {
      timelineSubscribeFails: true,
      turnUsage: (prompt) =>
        prompt.startsWith("You are @worker") ? { inputTokens: 10, outputTokens: 5 } : undefined,
    },
    { maxTokens: 20 },
  );
  expect(sameValue.workerUsage).toMatchObject({
    inputTokens: 20,
    outputTokens: 10,
    turns: 2,
  });
  expect(sameValue.budgetOpen).toBe(true);
});

test("runner prefers waitForFinish response usage over timeline usage", async () => {
  const result = await runTwoWorkerTurns({
    usageEvents: (prompt, attempt) =>
      prompt.startsWith("You are @worker")
        ? [
            {
              type: "usage_updated",
              usage:
                attempt === 1
                  ? { inputTokens: 1, outputTokens: 1 }
                  : { inputTokens: 2, outputTokens: 2 },
            },
          ]
        : undefined,
    turnUsage: (prompt) =>
      prompt.startsWith("You are @worker") ? { inputTokens: 10, outputTokens: 5 } : undefined,
  });
  expect(result.workerUsage).toMatchObject({
    inputTokens: 20,
    outputTokens: 10,
    turns: 2,
  });
});

test("reconcile restores an auto verifier for an allowZeroWorkers requireEvidence snapshot", async () => {
  const root = await directory();
  const store = new SwarmStore(root);
  const run = baseRun({
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    policy: samplePolicy({
      members: [],
      acceptance: { allowZeroWorkers: true, requireEvidence: true },
    }),
  });
  const snapshot = { revision: 0, seats: {} };
  await store.append(run.id, { type: "state", run, swarm: snapshot });
  await store.saveSnapshot(run.id, { seq: 1, run, swarm: snapshot });
  const loaded = (await new SwarmStore(root).load(run.id))!;
  const gate = Promise.withResolvers<void>();
  const fake = fakeSwarm({
    run: loaded.run,
    reply: async (_prompt, memberId) => {
      if (memberId === "verifier") await gate.promise;
      return "ok";
    },
  });
  const restored = new LiveSwarm(fake.ctx, loaded.run.policy, loaded.swarm);
  await restored.reconcile();
  const verifier = () => loaded.run.members.find((member) => member.kind === "verifier")!;
  await expect.poll(() => verifier()?.status).toBe("running");
  restored.review("verifier", true, "Verified", {
    checks: [{ name: "coordinator", status: "passed" }],
  });
  gate.resolve();
  await expect.poll(() => verifier().status).toBe("waiting");
  expect(() => restored.finish("done")).not.toThrow();
  expect(loaded.run.status).toBe("done");
});

test("reconcile resumes a waiting verifier whose requested revision was persisted without its wake", async () => {
  const root = await directory();
  const store = new SwarmStore(root);
  const run = baseRun({
    id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    members: [
      {
        id: "verifier",
        phase: 0,
        kind: "verifier",
        role: "verifier",
        status: "waiting",
        brief: "Verify",
      },
    ],
    policy: samplePolicy({
      members: [{ name: "verifier", role: "verifier", brief: "Verify" }],
      acceptance: { allowZeroWorkers: true, requireEvidence: true },
    }),
  });
  const snapshot = {
    revision: 1,
    seats: { verifier: { inbox: [], requested: 1, approved: -1 } },
  };
  await store.append(run.id, { type: "state", run, swarm: snapshot });
  await store.saveSnapshot(run.id, { seq: 1, run, swarm: snapshot });
  const loaded = (await new SwarmStore(root).load(run.id))!;
  const gate = Promise.withResolvers<void>();
  const fake = fakeSwarm({
    run: loaded.run,
    reply: async (_prompt, memberId) => {
      if (memberId === "verifier") await gate.promise;
      return "ok";
    },
  });
  const restored = new LiveSwarm(fake.ctx, loaded.run.policy, loaded.swarm);
  await restored.reconcile();
  const verifier = () => loaded.run.members.find((member) => member.id === "verifier")!;
  await expect.poll(() => verifier()?.status).toBe("running");
  expect(fake.prompts.filter((entry) => entry.prompt.includes("You are @verifier"))).toHaveLength(
    1,
  );
  await restored.reconcile();
  expect(fake.prompts.filter((entry) => entry.prompt.includes("You are @verifier"))).toHaveLength(
    1,
  );
  expect(loaded.run.members.filter((member) => member.kind === "verifier")).toHaveLength(1);
  restored.review("verifier", true, "Verified", {
    checks: [{ name: "coordinator", status: "passed" }],
  });
  gate.resolve();
  await expect.poll(() => verifier().status).toBe("waiting");
  expect(() => restored.finish("done")).not.toThrow();
  expect(loaded.run.status).toBe("done");
});

test.each([true, false])(
  "reconcile resumes a verifier whose old-revision boolean verdict is %s",
  async (oldVerdict) => {
    const root = await directory();
    const store = new SwarmStore(root);
    const run = baseRun({
      id: "abababab-abab-4bab-8bab-abababababab",
      members: [
        {
          id: "verifier",
          phase: 0,
          kind: "verifier",
          role: "verifier",
          status: "waiting",
          brief: "Verify",
          verdict: {
            approved: true,
            revision: 1,
            reviewer: "verifier",
            at: 1,
            details: "Old revision approval",
            evidence: { checks: [{ name: "old", status: "passed" }] },
          },
        },
      ],
      policy: samplePolicy({
        members: [{ name: "verifier", role: "verifier", brief: "Verify" }],
        acceptance: { allowZeroWorkers: true, requireEvidence: true },
      }),
    });
    const snapshot = {
      revision: 2,
      seats: { verifier: { inbox: [], requested: 2, approved: -1, verdict: oldVerdict } },
    };
    await store.append(run.id, { type: "state", run, swarm: snapshot });
    await store.saveSnapshot(run.id, { seq: 1, run, swarm: snapshot });
    const loaded = (await new SwarmStore(root).load(run.id))!;
    const gate = Promise.withResolvers<void>();
    const fake = fakeSwarm({
      run: loaded.run,
      reply: async (_prompt, memberId) => {
        if (memberId === "verifier") await gate.promise;
        return "ok";
      },
    });
    const restored = new LiveSwarm(fake.ctx, loaded.run.policy, loaded.swarm);
    await restored.reconcile();
    const verifier = () => loaded.run.members.find((member) => member.id === "verifier")!;
    await expect.poll(() => verifier().status).toBe("running");
    expect(fake.prompts.filter((entry) => entry.prompt.includes("You are @verifier"))).toHaveLength(
      1,
    );
    await restored.reconcile();
    expect(fake.prompts.filter((entry) => entry.prompt.includes("You are @verifier"))).toHaveLength(
      1,
    );
    restored.review("verifier", true, "Verified current revision", {
      checks: [{ name: "current", status: "passed" }],
    });
    gate.resolve();
    await expect.poll(() => verifier().status).toBe("waiting");
    expect(() => restored.finish("done")).not.toThrow();
    expect(loaded.run.status).toBe("done");
  },
);

test("reconcile resumes a worker-team verifier whose old-revision verdict is stale", async () => {
  const root = await directory();
  const store = new SwarmStore(root);
  const run = baseRun({
    id: "acacacac-acac-4cac-8cac-acacacacacac",
    members: [
      {
        id: "worker",
        phase: 0,
        kind: "worker",
        role: "worker",
        status: "waiting",
        brief: "Implement",
      },
      {
        id: "verifier",
        phase: 0,
        kind: "verifier",
        role: "verifier",
        status: "waiting",
        brief: "Verify",
        verdict: {
          approved: false,
          revision: 1,
          reviewer: "verifier",
          at: 1,
          details: "Old revision rejection",
          evidence: { checks: [{ name: "old", status: "failed" }] },
        },
      },
    ],
    policy: samplePolicy({
      members: [
        { name: "worker", role: "worker", brief: "Implement" },
        { name: "verifier", role: "verifier", brief: "Verify" },
      ],
      acceptance: { allowZeroWorkers: false, requireEvidence: true },
    }),
  });
  const snapshot = {
    revision: 2,
    seats: {
      worker: { inbox: [], requested: 2, approved: -1 },
      verifier: { inbox: [], requested: 2, approved: -1, verdict: true },
    },
  };
  await store.append(run.id, { type: "state", run, swarm: snapshot });
  await store.saveSnapshot(run.id, { seq: 1, run, swarm: snapshot });
  const loaded = (await new SwarmStore(root).load(run.id))!;
  const gate = Promise.withResolvers<void>();
  const fake = fakeSwarm({
    run: loaded.run,
    reply: async (_prompt, memberId) => {
      if (memberId === "verifier") await gate.promise;
      return "ok";
    },
  });
  const restored = new LiveSwarm(fake.ctx, loaded.run.policy, loaded.swarm);
  await restored.reconcile();
  const verifier = () => loaded.run.members.find((member) => member.id === "verifier")!;
  await expect.poll(() => verifier().status).toBe("running");
  expect(fake.prompts.filter((entry) => entry.prompt.includes("You are @verifier"))).toHaveLength(
    1,
  );
  restored.review("verifier", true, "Verified current revision", {
    checks: [{ name: "current", status: "passed" }],
  });
  gate.resolve();
  await expect.poll(() => verifier().status).toBe("waiting");
  expect(() => restored.finish("done")).not.toThrow();
  expect(loaded.run.status).toBe("done");
});

test("reconcile wakes a waiting verifier-only snapshot with an empty inbox", async () => {
  const root = await directory();
  const store = new SwarmStore(root);
  const run = baseRun({
    id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    members: [
      {
        id: "verifier",
        phase: 0,
        kind: "verifier",
        role: "verifier",
        status: "waiting",
        brief: "Verify",
      },
    ],
    policy: samplePolicy({
      members: [{ name: "verifier", role: "verifier", brief: "Verify" }],
      acceptance: { allowZeroWorkers: true, requireEvidence: true },
    }),
  });
  const snapshot = {
    revision: 0,
    seats: { verifier: { inbox: [], requested: -1, approved: -1 } },
  };
  await store.append(run.id, { type: "state", run, swarm: snapshot });
  await store.saveSnapshot(run.id, { seq: 1, run, swarm: snapshot });
  const loaded = (await new SwarmStore(root).load(run.id))!;
  const gate = Promise.withResolvers<void>();
  const fake = fakeSwarm({
    run: loaded.run,
    reply: async (_prompt, memberId) => {
      if (memberId === "verifier") await gate.promise;
      return "ok";
    },
  });
  const restored = new LiveSwarm(fake.ctx, loaded.run.policy, loaded.swarm);
  await restored.reconcile();
  const verifier = () => loaded.run.members.find((member) => member.id === "verifier")!;
  await expect.poll(() => verifier()?.status).toBe("running");
  restored.review("verifier", true, "Verified", {
    checks: [{ name: "coordinator", status: "passed" }],
  });
  gate.resolve();
  await expect.poll(() => verifier().status).toBe("waiting");
  expect(() => restored.finish("done")).not.toThrow();
  expect(loaded.run.status).toBe("done");
});

test("runner rebuilds an archived member with an incremented generation and new idempotency key", async () => {
  const root = await directory();
  const parentId = "runner-generation";
  const fake = fakeRunnerPaseo(parentId);
  const orchestration = new Orchestration(root);
  const policy = await orchestration.savePolicy({
    name: "Rebuild Member",
    members: [{ name: "worker", role: "worker", brief: "Work" }],
  });
  try {
    await orchestration.launch(
      parentId,
      { mode: "swarm", request: "Rebuild task", policyId: policy.id },
      fake.paseo,
    );
    const worker = () =>
      orchestration.inspect(parentId)?.members.find((member) => member.id === "worker");
    await expect.poll(() => worker()?.status).toBe("waiting");
    const runId = orchestration.inspect(parentId)!.id;
    const firstId = worker()!.agentId!;
    expect(fake.agentCreateKeys[0]).toBe(`orchestration:${runId}:worker:worker`);
    fake.agents.get(firstId)!.archivedAt = new Date().toISOString();
    const { swarm } = orchestration.swarmFor(parentId, true);
    swarm.post("coordinator", "Resend after archive", "worker");
    await expect.poll(() => worker()?.agentId).not.toBe(firstId);
    await expect.poll(() => worker()?.status).toBe("waiting");
    expect(worker()?.generation).toBe(2);
    expect(fake.agentCreateKeys).toContain(`orchestration:${runId}:worker:worker:g2`);
    expect(fake.prompts.some((prompt) => prompt.includes("Resend after archive"))).toBe(true);
  } finally {
    await orchestration.dispose();
  }
});

test("unknown provider MCP or mode support fails before creating an agent", async () => {
  const run = baseRun();
  const fake = fakeSwarm({
    run,
    resolveWorker: (config) =>
      config.provider === "pi"
        ? { provider: "pi", model: "pi-m", supportsMcpServers: undefined, modes: undefined }
        : {
            provider: "codex",
            model: "gpt-5.4",
            supportsMcpServers: true,
            modes: [{ id: "auto" }],
          },
  });
  const swarm = new LiveSwarm(fake.ctx);
  const before = fake.created.length;
  swarm.add({
    name: "mcp-unknown",
    brief: "MCP",
    kind: "verifier",
    provider: "pi",
    mcpServers: { docs: { type: "stdio", command: "node" } },
  });
  swarm.post("coordinator", "Start MCP check", "mcp-unknown");
  await expect
    .poll(() => run.members.find((member) => member.id === "mcp-unknown")?.status)
    .toBe("failed");
  expect(run.members.find((member) => member.id === "mcp-unknown")?.error).toContain(
    "Cannot verify MCP server support",
  );
  expect(fake.created.length).toBe(before);
  swarm.add({
    name: "mode-unknown",
    brief: "Mode",
    kind: "verifier",
    provider: "pi",
    permissionMode: "auto",
  });
  swarm.post("coordinator", "Start mode check", "mode-unknown");
  await expect
    .poll(() => run.members.find((member) => member.id === "mode-unknown")?.status)
    .toBe("failed");
  expect(run.members.find((member) => member.id === "mode-unknown")?.error).toContain(
    "Cannot verify permission mode",
  );
  expect(fake.created.length).toBe(before);
});

test.each([
  { label: "auto verifier", members: [] },
  {
    label: "verifier-only role",
    members: [{ name: "verifier", role: "verifier" as const, brief: "Verify" }],
  },
])(
  "allowZeroWorkers with requireEvidence wakes a verifier and signs off ($label)",
  async ({ members }) => {
    const gate = Promise.withResolvers<void>();
    const run = baseRun({
      policy: samplePolicy({
        members,
        acceptance: { allowZeroWorkers: true, requireEvidence: true },
      }),
    });
    const fake = fakeSwarm({
      run,
      reply: async (_prompt, memberId) => {
        if (memberId === "verifier") await gate.promise;
        return "ok";
      },
    });
    const swarm = new LiveSwarm(fake.ctx, run.policy);
    const verifier = () => run.members.find((member) => member.kind === "verifier")!;
    await expect.poll(() => verifier().status).toBe("running");
    swarm.review("verifier", true, "Verified", {
      checks: [{ name: "coordinator", status: "passed" }],
    });
    gate.resolve();
    await expect.poll(() => verifier().status).toBe("waiting");
    expect(() => swarm.finish("done")).not.toThrow();
    expect(run.status).toBe("done");
  },
);

test("plugin manifest keeps the legacy host floor while toolsAllow notes require 0.21.0", async () => {
  const manifest = JSON.parse(
    await readFile(new URL("../paseo-plugin.json", import.meta.url), "utf8"),
  ) as { requirements?: { paseo?: string } };
  expect(manifest.requirements?.paseo).toBe(">=0.19.2");
});
