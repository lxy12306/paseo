import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type {
  AgentToolContext,
  AgentToolDefinition,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { afterEach, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { Ledger } from "./ledger.js";
import { BunnyService } from "./service.js";
import { withWorkspaceFolder } from "./workspaces.js";
import { workerConfig } from "./worker.js";
import {
  type BunnyEvent,
  type FleetView,
  type Role,
  applyBunnyEvent,
  cleanupAssignments,
} from "../shared/contracts.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true })));
});

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "bunny-service-"));
  roots.push(root);
  const ledger = new Ledger(path.join(root, "ledger.json"));
  const service = new BunnyService(ledger);
  const append = vi.fn();
  const refresh = vi.fn();
  const waitForFinish = vi.fn();
  const refetch = vi.fn(async () => ({ entries: [] as { turnId: string }[] }));
  const release = vi.fn(async () => {});
  let emit: (message: unknown) => void = () => {};
  let reconnect: (snapshot: unknown) => void = () => {};
  const subscription = {
    subscribe(observer: {
      update: (message: unknown) => void;
      snapshot: (snapshot: unknown) => void;
    }) {
      emit = observer.update;
      reconnect = observer.snapshot;
      return () => {};
    },
    release,
  };
  const list = vi.fn(async () => ({
    subscription,
    pageInfo: { nextCursor: null as string | null },
    entries: [
      { id: "a", name: "Alpha" },
      { id: "b", name: "Beta" },
    ],
  }));
  const send = vi.fn(async () => {});
  const agentCreate = vi.fn(async () => ({ id: "child-new", send }));
  const workspaceRef = vi.fn((id: string) => ({
    refresh: async () => ({ id, name: "New", workspaceDirectory: "/" + id }),
    agents: { create: agentCreate },
  }));
  const createWorkspace = vi.fn(async () => ({
    id: "created",
    name: "directory",
    directory: "/created",
    current: () => ({ title: "New project" }),
  }));
  const paseo = {
    agents: {
      ref: () => ({
        timeline: { append, refetch },
        refresh,
        waitForFinish,
      }),
    },
    workspaces: { list, ref: workspaceRef, create: createWorkspace },
  } as unknown as PaseoApi;
  const space = await service.createSpace(paseo, "a", { name: "Docs", goal: "Publish" });
  async function dispatch(role: Role = "worker") {
    const task = await ledger.createAssignment("a", {
      spaceId: space.id,
      title: "Edit",
      brief: "Update",
      role,
      coordinatorAgentId: "chief",
    });
    return ledger.attachAgent(task.id, { id: "child", provider: "codex", model: "example" });
  }
  return {
    root,
    service,
    paseo,
    space,
    dispatch,
    append,
    refresh,
    list,
    ledger,
    refetch,
    waitForFinish,
    subscription,
    release,
    workspaceRef,
    createWorkspace,
    agentCreate,
    send,
    changeWorkspace: (payload: unknown) => emit({ type: "workspace_update", payload }),
    reconnect: (entries: unknown[]) => reconnect({ entries, pageInfo: { nextCursor: null } }),
  };
}

it("updates a single timeline result and never downgrades an explicit report", async () => {
  const { service, paseo, dispatch, append } = await setup();
  const task = await dispatch();
  await service.turnEnded(paseo, task.id, { kind: "completed" });
  expect(append).toHaveBeenCalledWith(
    expect.objectContaining({
      id: task.id,
      data: expect.objectContaining({ status: "needs_summary" }),
    }),
  );
  await service.summarize(paseo, "child", {
    assignmentId: task.id,
    summary: "Ready",
    paths: ["doc.md"],
  });
  await service.turnEnded(paseo, task.id, { kind: "canceled", reason: "late" });
  expect(append).toHaveBeenCalledTimes(2);
  expect(append).toHaveBeenLastCalledWith(
    expect.objectContaining({
      id: task.id,
      data: expect.objectContaining({ status: "succeeded", summary: "Ready" }),
    }),
  );
  expect((await service.view("a")).deliverables.map((d) => d.path)).toEqual(["doc.md"]);
});

it("preserves a negative verification report when the provider finishes normally", async () => {
  const { service, paseo, dispatch, append } = await setup();
  const task = await dispatch("verifier");
  await service.summarize(paseo, "child", {
    assignmentId: task.id,
    summary: "The guide is incomplete",
    success: false,
    paths: ["report.md"],
  });
  await service.turnEnded(paseo, task.id, { kind: "completed" });
  const view = await service.view("a");
  expect(view.assignments[0]).toMatchObject({
    status: "failed",
    summary: "The guide is incomplete",
  });
  expect(view.deliverables.map((item) => item.path)).toEqual(["report.md"]);
  expect(append).toHaveBeenCalledTimes(1);
});

it("keeps Codex investigation read-only and does not copy a mode to an unrelated provider", async () => {
  const { paseo } = await setup();
  const parent = {
    cwd: "/parent",
    provider: "codex",
    model: "model-a",
    availableModes: [{ id: "plan", label: "Plan" }],
    currentModeId: "full-access",
    options: { sandbox_mode: "workspace-write" },
  };
  const choice = {
    role: "explore",
    spaceProvider: null,
    spaceModel: null,
    model: "model-a",
  } as const;
  const local = await workerConfig(paseo, parent, choice);
  expect(local.config).toMatchObject({
    provider: "codex/model-a",
    options: { sandbox_mode: "read-only", approval_policy: "never" },
  });
  const models = vi.fn(async () => ({
    provider: "another",
    fetchedAt: "2026-01-01T00:00:00Z",
    requestId: "catalog",
    models: [{ id: "model-b", label: "Model B", provider: "another" }],
  }));
  const other = await workerConfig(
    { ...paseo, providers: { ...paseo.providers, listModels: models } },
    parent,
    { ...choice, provider: "another", model: "model-b", cwd: "/docs" },
  );
  expect(other.config.modeId).toBeUndefined();
  expect(other.config.options).toEqual({});
  expect(models).toHaveBeenCalledWith("another", { cwd: "/docs" });
});

it("records cancellations and failures without accepting a later success", async () => {
  const { service, paseo, dispatch } = await setup();
  const first = await dispatch();
  const second = await dispatch();
  await service.turnEnded(paseo, first.id, { kind: "canceled", reason: "Stop" });
  await service.turnEnded(paseo, second.id, { kind: "failed", error: { message: "Offline" } });
  for (const task of [first, second]) {
    await expect(
      service.summarize(paseo, "child", { assignmentId: task.id, summary: "Ready" }),
    ).rejects.toThrow("closed");
  }
  expect((await service.view("a")).assignments).toMatchObject([
    { status: "canceled", error: "Stop" },
    { status: "failed", error: "Offline" },
  ]);
});

it("recovers missed turn ends while leaving active, waiting and newly attached children alone", async () => {
  const { service, paseo, dispatch, refresh } = await setup();
  const idle = {
    status: "idle",
    lastUserMessageAt: "2026-01-01T00:00:00Z",
    pendingPermissions: [],
  };
  for (const agent of [
    idle,
    { ...idle, status: "running" },
    { ...idle, nextTurnPending: true },
    { ...idle, pendingPermissions: [{}] },
    { ...idle, lastUserMessageAt: null },
    { ...idle, status: "error", lastError: "Failure" },
    { ...idle, archivedAt: "now" },
  ]) {
    await dispatch();
    refresh.mockResolvedValueOnce({ agent });
  }
  await service.settle(paseo);
  expect((await service.view("a")).assignments.map((task) => task.status)).toEqual([
    "needs_summary",
    "running",
    "running",
    "running",
    "running",
    "failed",
    "canceled",
  ]);
});

it("ignores stale recovery observations when the child reports during refresh", async () => {
  const { service, paseo, dispatch, refresh, append } = await setup();
  const task = await dispatch();
  refresh.mockImplementationOnce(async () => {
    await service.summarize(paseo, "child", { assignmentId: task.id, summary: "Verified" });
    return null;
  });
  await service.settle(paseo);
  expect((await service.view("a")).assignments[0].status).toBe("succeeded");
  expect(append).toHaveBeenCalledTimes(1);
});

it("streams only changed workspaces after the snapshot, including writes during a slow push", async () => {
  const { service, paseo, space, list } = await setup();
  const controller = new AbortController();
  const events: BunnyEvent[] = [];
  const push = async (event: BunnyEvent) => {
    events.push(event);
    if (events.length === 1) {
      await service.writeContext("a", space.id, 1, "draft");
      await service.writeContext("a", space.id, 2, "final");
      await service.createSpace(paseo, "c", { name: "Third", goal: "Finish" });
    }
    if (events.length === 3) controller.abort();
  };
  await service.watch(paseo, push, controller.signal);
  await service.writeContext("a", space.id, 3, "after abort");
  expect(list).toHaveBeenCalledTimes(1);
  expect(events).toMatchObject([
    { type: "snapshot", workspaces: [{ id: "a" }, { id: "b" }] },
    { type: "workspace", workspace: { id: "a", spaces: [{ context: "final" }] } },
    { type: "workspace", workspace: { id: "c", name: "New" } },
  ]);
  const state = events.reduce<FleetView | null>(applyBunnyEvent, null);
  expect(state?.workspaces.map((w) => w.id)).toEqual(["a", "b", "c"]);
  expect(state?.workspaces[0].spaces[0].revision).toBe(3);
  expect(applyBunnyEvent(state, events[0]).workspaces).toHaveLength(2);
});

it("does not inherit Copilot Allow All for verification, even without system prompts", async () => {
  const { paseo, space, dispatch } = await setup();
  const plan = "https://agentclientprotocol.com/protocol/session-modes#plan";
  const { config } = await workerConfig(
    paseo,
    {
      cwd: "/docs",
      provider: "copilot",
      model: "sample",
      currentModeId: "allow-all",
      availableModes: [{ id: plan, label: "Plan" }],
      options: { allow_all: "on" },
    },
    { role: "verifier", model: "sample", spaceModel: null, spaceProvider: null },
  );
  expect(config.modeId).toBe(plan);
  expect(config.options).not.toHaveProperty("allow_all");
  const { assignmentPrompt } = await import("./prompts.js");
  expect(assignmentPrompt(space, await dispatch("verifier"))).toContain("Stay read-only");
});

it("keeps a replacement turn open, ignoring late outcomes from the interrupted turn", async () => {
  const { service, paseo, dispatch, refresh } = await setup();
  const task = await dispatch();
  await service.resume(paseo, task.id, "first");
  refresh.mockResolvedValueOnce({ agent: { status: "running", nextTurnPending: true } });
  await service.turnEnded(
    paseo,
    task.id,
    { kind: "canceled", reason: "Interrupted" },
    "first",
    "child",
  );
  expect((await service.view("a")).assignments[0].status).toBe("running");
  await service.resume(paseo, task.id, "second");
  await service.turnEnded(
    paseo,
    task.id,
    { kind: "failed", error: { message: "late" } },
    "first",
    "child",
  );
  await service.turnEnded(paseo, task.id, { kind: "completed" }, "second", "child");
  expect((await service.view("a")).assignments[0].status).toBe("needs_summary");
  await service.summarize(paseo, "child", { assignmentId: task.id, summary: "OK" });
  expect((await service.view("a")).assignments[0].status).toBe("succeeded");
});

it("rechecks an interrupted launch at its deadline with no reconnect", async () => {
  const { service, paseo, space, ledger } = await setup();
  vi.useFakeTimers();
  try {
    await ledger.createAssignment("a", {
      spaceId: space.id,
      title: "Lost",
      brief: "?",
      role: "worker",
      coordinatorAgentId: "chief",
    });
    await service.settle(paseo);
    await vi.advanceTimersByTimeAsync(120001);
    await vi.waitFor(async () =>
      expect((await service.view("a")).assignments[0].status).toBe("failed"),
    );
  } finally {
    vi.useRealTimers();
    service.dispose();
  }
});

it("recovers a missed archive and a canceled turn without treating either as a missing report", async () => {
  const { service, paseo, dispatch, refresh, waitForFinish } = await setup();
  const first = await dispatch();
  await service.turnEnded(paseo, first.id, { kind: "completed" });
  const second = await dispatch();
  await service.resume(paseo, second.id, "stopped");
  refresh.mockResolvedValueOnce({ agent: { archivedAt: "now" } }).mockResolvedValueOnce({
    agent: { status: "idle", pendingPermissions: [], lastUserMessageAt: "now" },
  });
  waitForFinish.mockResolvedValueOnce({
    status: "error",
    error: "The requested Agent turn was canceled.",
  });
  await service.settle(paseo);
  expect(waitForFinish).toHaveBeenCalledWith(expect.any(Number), "stopped");
  expect((await service.view("a")).assignments.map((t) => t.status)).toEqual([
    "canceled",
    "canceled",
  ]);
});

it("defers chief activation until idle, never reloads a live turn or a second time", async () => {
  const { service, paseo, refresh } = await setup();
  const closeSession = vi.fn();
  const metadata: Record<string, unknown> = {};
  const agent = {
    status: "running",
    metadata,
    workspaceId: "a",
    pendingPermissions: [],
    labels: {},
  };
  const setMetadata = vi.fn(async (patch) => {
    Object.assign(metadata, patch);
  });
  refresh.mockResolvedValue({ agent });
  const api = {
    ...paseo,
    agents: { ref: () => ({ id: "chief", refresh, setMetadata, closeSession }) },
  } as unknown as PaseoApi;
  vi.useFakeTimers();
  try {
    await service.enable(api, "chief", true);
    await service.enable(api, "chief", true);
    expect(closeSession).not.toHaveBeenCalled();
    agent.status = "idle";
    await vi.advanceTimersByTimeAsync(2200);
    expect(closeSession).toHaveBeenCalledWith(null);
    await service.enable(api, "chief", true);
    expect(closeSession).toHaveBeenCalledTimes(1);
    metadata["bunny.assignment"] = "child-task";
    await expect(service.enable(api, "child", true)).rejects.toThrow(/子代理/);
  } finally {
    service.dispose();
    vi.useRealTimers();
  }
});

it("follows every directory page, applies live names and removals, and releases the subscription", async () => {
  const { service, paseo, list, changeWorkspace, subscription, release } = await setup();
  list.mockResolvedValueOnce({
    subscription,
    entries: [{ id: "a", name: "Alpha" }],
    pageInfo: { nextCursor: "next" },
  });
  const controller = new AbortController();
  const events: BunnyEvent[] = [];
  await service.watch(
    paseo,
    async (event) => {
      events.push(event);
      if (event.type === "snapshot") {
        expect(event.workspaces.map((w) => w.id)).toEqual(["a", "b"]);
        changeWorkspace({
          kind: "upsert",
          workspace: { id: "a", title: "Zulu", workspaceDirectory: "/a" },
        });
        changeWorkspace({ kind: "remove", id: "b" });
        changeWorkspace({
          kind: "upsert",
          workspace: { id: "c", name: "Charlie", workspaceDirectory: "/c" },
        });
      }
      if (events.length === 4) controller.abort();
    },
    controller.signal,
  );
  expect(list).toHaveBeenCalledWith({ page: { cursor: "next", limit: 200 } });
  expect(release).toHaveBeenCalledOnce();
  const state = events.reduce<FleetView | null>(applyBunnyEvent, null);
  expect(state?.workspaces.map((w) => w.name)).toEqual(["Charlie", "Zulu"]);
  expect(state?.workspaces[1].spaces[0].name).toBe("Docs");
});

it("lets the chief create a workspace and use its returned ID in the space tools", async () => {
  const { root, paseo, refresh, createWorkspace } = await setup();
  vi.stubEnv("PASEO_HOME", path.join(root, "home"));
  const addHook = vi.fn();
  const dispose = contribute({
    dataDirectory: root,
    addHook,
    handle: vi.fn(),
  } as unknown as PluginServerContext);
  try {
    const open = addHook.mock.calls.find(([name]) => name === "agent.open.before")![1];
    const toolsFor = async (labels: Record<string, string>): Promise<AgentToolDefinition[]> => {
      const result = await open({
        request: {
          agentId: "chief",
          labels,
          metadata: { "bunny.enabled": true },
          tools: [],
          capabilities: { tools: true, appendSystemPrompt: true },
        },
      });
      return result.tools;
    };
    const chief = await toolsFor({});
    const child = await toolsFor({ "bunny/role": "worker" });
    expect(child.map((tool) => tool.name)).toEqual(["bunny_assignment_summary"]);
    const agent = { id: "chief", workspaceId: "a" };
    refresh.mockResolvedValue({ agent });
    const invoke = async (name: string, input: unknown, signal?: AbortSignal) => {
      const tool = chief.find((item) => item.name === name)!;
      const result = await tool.execute(tool.input.parse(input), {
        agent,
        paseo,
        signal,
      } as AgentToolContext);
      return JSON.parse(result.text!);
    };
    const input = { title: "New project", requestId: "create-1" };
    const controller = new AbortController();
    refresh.mockImplementationOnce(async () => {
      controller.abort();
      return { agent };
    });
    await expect(invoke("bunny_workspace_create", input, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(await readdir(root)).not.toContain("home-bunny-workspaces");
    createWorkspace.mockRejectedValueOnce(new Error("Response lost"));
    await expect(invoke("bunny_workspace_create", input)).rejects.toThrow("Response lost");
    const { workspaceId } = await invoke("bunny_workspace_create", input);
    expect(createWorkspace.mock.calls[1]).toEqual(createWorkspace.mock.calls[0]);
    expect(createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "bunny:workspace:chief:create-1",
      }),
    );
    expect(workspaceId).toBe("created");
    const space = await invoke("bunny_space_create", {
      workspaceId,
      name: "Notes",
      goal: "Review",
    });
    expect(await invoke("bunny_space_get", { spaceId: space.id })).toMatchObject({
      workspaceId,
      name: "Notes",
    });
  } finally {
    dispose();
  }
});

it("creates a new workspace first, then places the space there without moving the chief", async () => {
  const { root, service, paseo, refresh, createWorkspace } = await setup();
  vi.stubEnv("PASEO_HOME", path.join(root, "home"));
  refresh.mockResolvedValue({ agent: { workspaceId: "a" } });
  const workspace = await service.createWorkspace(
    paseo,
    "chief",
    { title: "New project" },
    "draft-1",
  );
  await service.createWorkspace(paseo, "chief", { title: "New project" }, "draft-1");
  createWorkspace.mockRejectedValueOnce(new Error("workspace_request_key_conflict"));
  await expect(
    service.createWorkspace(paseo, "chief", { title: "Changed" }, "draft-1"),
  ).rejects.toThrow("workspace_request_key_conflict");
  const base = path.join(root, "home-bunny-workspaces");
  const folders = await readdir(base);
  expect(folders).toEqual([expect.stringMatching(/^workspace-[0-9a-f]{24}$/)]);
  expect(createWorkspace).toHaveBeenCalledWith({
    source: { kind: "directory", path: path.join(base, folders[0]) },
    title: "New project",
    idempotencyKey: "bunny:workspace:chief:draft-1",
  });
  expect(workspace).toEqual({ workspaceId: "created", name: "New project", directory: "/created" });
  expect((await service.view(workspace.workspaceId)).spaces).toHaveLength(0);
  const item = await service.createSpace(paseo, workspace.workspaceId, {
    name: "Notes",
    goal: "Review",
  });
  expect((await service.locate(item.id)).workspaceId).toBe("created");
  expect((await service.view("a")).spaces.map((space) => space.name)).toEqual(["Docs"]);
  await service.createWorkspace(paseo, "chief", { title: "New project" }, "draft-2");
  expect(await readdir(base)).toHaveLength(2);
});

it("cleans only newly allocated, unsubmitted folders and preserves uncertain retries", async () => {
  const { root } = await setup();
  const base = path.join(root, "home-bunny-workspaces");
  vi.stubEnv("PASEO_HOME", path.join(root, "home"));
  const submit = vi.fn(async () => {
    throw new Error("Response lost");
  });
  const cancelDuringAllocation = async () => {
    const controller = new AbortController();
    const pending = withWorkspaceFolder("retry", controller.signal, submit);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  };
  await cancelDuringAllocation();
  expect(submit).not.toHaveBeenCalled();
  expect(await readdir(base)).toEqual([]);
  await expect(withWorkspaceFolder("retry", undefined, submit)).rejects.toThrow("Response lost");
  const retained = await readdir(base);
  expect(retained).toHaveLength(1);
  await cancelDuringAllocation();
  expect(await readdir(base)).toEqual(retained);
  submit.mockRejectedValueOnce(new Error("workspace_request_key_conflict"));
  await expect(withWorkspaceFolder("conflict", undefined, submit)).rejects.toThrow(
    "workspace_request_key_conflict",
  );
  expect(await readdir(base)).toEqual(retained);
});

it("uses an explicit existing directory and refuses to substitute the chief's workspace on failure", async () => {
  const { service, paseo, refresh, createWorkspace } = await setup();
  refresh.mockResolvedValue({ agent: { workspaceId: "a" } });
  const create = (directory: string) =>
    service.createWorkspace(paseo, "chief", { title: "Docs", directory }, "draft-2");
  await expect(create("relative/path")).rejects.toThrow("绝对路径");
  expect(createWorkspace).not.toHaveBeenCalled();
  createWorkspace.mockRejectedValueOnce(new Error("Directory not found"));
  await expect(create("/missing")).rejects.toThrow("Directory not found");
  expect(createWorkspace).toHaveBeenCalledWith({
    title: "Docs",
    source: { kind: "directory", path: "/missing" },
    idempotencyKey: "bunny:workspace:chief:draft-2",
  });
  expect((await service.view("a")).spaces).toHaveLength(1);
});

it("rejects mismatched and unavailable targets before creating ledger entries", async () => {
  const { service, paseo, refresh, space, workspaceRef } = await setup();
  refresh.mockResolvedValue({ agent: { workspaceId: "a" } });
  const input = { spaceId: space.id, coordinatorAgentId: "chief", title: "Plan", brief: "Plan" };
  await expect(service.createAssignment(paseo, { ...input, workspaceId: "b" })).rejects.toThrow(
    /不一致/,
  );
  workspaceRef.mockImplementation((id) => ({
    refresh: async () => ({ id, name: "Gone", workspaceDirectory: "" }),
  }));
  await expect(service.createAssignment(paseo, { ...input, workspaceId: "a" })).rejects.toThrow(
    /已归档/,
  );
  await expect(service.createSpace(paseo, "a", { name: "Gone", goal: "Gone" })).rejects.toThrow(
    /已归档/,
  );
  expect((await service.view("a")).assignments).toHaveLength(0);
  expect((await service.view("a")).spaces).toHaveLength(1);
});

it("discards stale recovery snapshots when a newer turn starts during refresh", async () => {
  const { service, paseo, refresh, dispatch } = await setup();
  const task = await dispatch();
  refresh.mockImplementationOnce(async () => {
    await service.resume(paseo, task.id, "new");
    return { agent: { status: "running", activeTurn: { turnId: "old" } } };
  });
  await service.settle(paseo);
  expect((await service.view("a")).assignments[0]).toMatchObject({
    status: "running",
    turnId: "new",
  });
  await service.turnEnded(paseo, task.id, { kind: "completed" }, "new");
  expect((await service.view("a")).assignments[0].status).toBe("needs_summary");
});

it("defers tool loading on desktop hosts that only support interrupting reloads", async () => {
  const { service, paseo, refresh } = await setup();
  refresh.mockResolvedValue({
    agent: { status: "running", metadata: {}, labels: {}, workspaceId: "a" },
  });
  const setMetadata = vi.fn();
  const reload = vi.fn();
  const api = {
    ...paseo,
    agents: { ref: () => ({ id: "chief", refresh, setMetadata, reload }) },
  } as unknown as PaseoApi;
  await expect(service.enable(api, "chief", true)).resolves.toMatchObject({
    enabled: true,
    needsReopen: true,
  });
  expect(setMetadata).toHaveBeenCalledWith({ "bunny.enabled": true });
  expect(reload).not.toHaveBeenCalled();
});

it("replaces queued events on reconnect and keeps removed spaces as read-only history", async () => {
  const { service, paseo, changeWorkspace, reconnect } = await setup();
  const controller = new AbortController();
  const events: BunnyEvent[] = [];
  await service.watch(
    paseo,
    async (event) => {
      events.push(event);
      if (events.length === 1) {
        changeWorkspace({ kind: "upsert", workspace: { id: "b", name: "Stale" } });
        reconnect([{ id: "a", name: "New name", workspaceDirectory: "/a" }]);
      } else if (events.length === 2) {
        changeWorkspace({ kind: "remove", id: "a" });
      } else {
        controller.abort();
      }
    },
    controller.signal,
  );
  expect(events[1]).toMatchObject({
    type: "snapshot",
    workspaces: [{ id: "a", name: "New name", directory: "/a" }],
  });
  const state = events.reduce<FleetView | null>(applyBunnyEvent, null);
  expect(state?.workspaces).toMatchObject([
    { id: "a", name: "New name", directory: null, spaces: [{ name: "Docs" }] },
  ]);
});

it("prevents child and archived conversations from creating workspaces or dispatching as a chief", async () => {
  const { service, paseo, space, refresh, createWorkspace } = await setup();
  for (const agent of [
    { metadata: { "bunny.assignment": "job" } },
    { labels: { "bunny/role": "explore" } },
    { archivedAt: "now" },
  ]) {
    refresh.mockResolvedValue({ agent });
    await expect(
      service.createWorkspace(paseo, "child", { title: "Nested" }, "attempt"),
    ).rejects.toThrow(/子代理|不可用/);
    await expect(
      service.createAssignment(paseo, {
        coordinatorAgentId: "child",
        workspaceId: "a",
        spaceId: space.id,
        title: "Nested",
        brief: "Nested",
      }),
    ).rejects.toThrow(/子代理|不可用/);
  }
  expect(createWorkspace).not.toHaveBeenCalled();
  expect((await service.view("a")).assignments).toHaveLength(0);
});

it("preserves timeline order when reporting finishes during a slow status append", async () => {
  const { service, paseo, dispatch, append } = await setup();
  const task = await dispatch();
  let signal!: () => void;
  const started = new Promise<void>((resolve) => {
    signal = resolve;
  });
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const published: string[] = [];
  append.mockImplementation(async ({ data }) => {
    if (data.status === "needs_summary") {
      signal();
      await delayed;
    }
    published.push(data.status);
  });
  const first = service.turnEnded(paseo, task.id, { kind: "completed" });
  await started;
  const reported = service.summarize(paseo, "child", { assignmentId: task.id, summary: "Done" });
  await vi.waitFor(async () =>
    expect((await service.view("a")).assignments[0].status).toBe("succeeded"),
  );
  release();
  await Promise.all([first, reported]);
  expect(published).toEqual(["needs_summary", "succeeded"]);
});

it("streams the ledger while an agent refresh is blocked and shares work between panels", async () => {
  const { service, paseo, dispatch, refresh } = await setup();
  await dispatch();
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  refresh.mockImplementation(async () => {
    await gate;
    return { agent: { status: "running", pendingPermissions: [] } };
  });
  const controller = new AbortController();
  const events: BunnyEvent[] = [];
  const push = async (event: BunnyEvent) => {
    events.push(event);
  };
  const streams = [
    service.watch(paseo, push, controller.signal),
    service.watch(paseo, push, controller.signal),
  ];
  try {
    await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: 300 });
    expect(refresh).toHaveBeenCalledOnce();
  } finally {
    controller.abort();
    finish();
    await Promise.all(streams);
    service.dispose();
  }
});

it("keeps a live rename that matches the old name during a reconnect", async () => {
  const { service, paseo, changeWorkspace, reconnect } = await setup();
  const controller = new AbortController();
  const events: BunnyEvent[] = [];
  await service.watch(
    paseo,
    async (event) => {
      events.push(event);
      if (events.length === 1) {
        reconnect([{ id: "a", name: "Out of date" }]);
        changeWorkspace({ kind: "upsert", workspace: { id: "a", name: "Alpha" } });
      } else if (events.length === 2 && event.type === "snapshot") {
        // Queue an unrelated update so a lost rename is a test failure, not a hang.
        changeWorkspace({ kind: "upsert", workspace: { id: "c", name: "Changed" } });
      } else controller.abort();
    },
    controller.signal,
  );
  expect(events.at(-1)).toMatchObject({ type: "workspace", workspace: { id: "a", name: "Alpha" } });
});

it("loads tools once after concurrent enables and reports a deferred reopen when the host cannot close", async () => {
  const { service, paseo, refresh } = await setup();
  const metadata: Record<string, unknown> = {};
  const setMetadata = vi.fn(async (patch) => {
    Object.assign(metadata, patch);
  });
  const closeSession = vi.fn().mockRejectedValue(new Error("busy runtime"));
  const agent = { status: "idle", metadata, workspaceId: "a", pendingPermissions: [], labels: {} };
  const api = {
    ...paseo,
    agents: { ref: () => ({ id: "chief", refresh, setMetadata, closeSession }) },
  } as unknown as PaseoApi;
  refresh.mockResolvedValue({ agent });
  const results = await Promise.all([
    service.enable(api, "chief", true),
    service.enable(api, "chief", true),
  ]);
  expect(results.every((r) => r.enabled && r.needsReopen)).toBe(true);
  expect(setMetadata).toHaveBeenCalledOnce();
  expect(closeSession).toHaveBeenCalledOnce();
  service.sessionOpened("chief");
  expect((await service.enable(api, "chief", true)).needsReopen).toBeFalsy();
});

it("inherits the chief's current model even when a provider cannot list custom models", async () => {
  const { paseo } = await setup();
  const listModels = vi.fn(async () => {
    throw new Error("Catalog offline");
  });
  const parent = {
    cwd: "/docs",
    provider: "example",
    model: "custom",
    availableModes: [],
    currentModeId: null,
  };
  const result = await workerConfig(
    { ...paseo, providers: { ...paseo.providers, listModels } },
    parent,
    { role: "worker", spaceModel: null, spaceProvider: null },
  );
  expect(result.config.provider).toBe("example/custom");
  expect(listModels).not.toHaveBeenCalled();
});

it("records the latest offline turn even when both prompts ended without a summary", async () => {
  const { service, paseo, refresh, dispatch, refetch, waitForFinish } = await setup();
  const task = await dispatch();
  await service.resume(paseo, task.id, "old");
  await service.turnEnded(paseo, task.id, { kind: "completed" }, "old");
  refresh.mockResolvedValue({
    agent: { status: "idle", lastUserMessageAt: new Date().toISOString(), pendingPermissions: [] },
  });
  refetch.mockResolvedValue({ entries: [{ turnId: "offline" }] });
  waitForFinish.mockResolvedValue({ status: "idle" });
  await service.settle(paseo);
  await service.turnEnded(paseo, task.id, { kind: "failed", error: { message: "late" } }, "old");
  expect((await service.view("a")).assignments[0]).toMatchObject({
    turnId: "offline",
    status: "needs_summary",
  });
  await service.settle(paseo);
  expect(waitForFinish).toHaveBeenCalledOnce();
});

it("loads chief tools when the only background item is a passive heartbeat", async () => {
  const { service, paseo, refresh } = await setup();
  const closeSession = vi.fn();
  const agent = {
    status: "idle",
    metadata: {},
    labels: {},
    workspaceId: "a",
    pendingPermissions: [],
    backgroundWork: { count: 1, runningCount: 0, heartbeatCount: 1 },
  };
  refresh.mockResolvedValue({ agent });
  const api = {
    ...paseo,
    agents: { ref: () => ({ id: "chief", refresh, setMetadata: vi.fn(), closeSession }) },
  } as unknown as PaseoApi;
  try {
    await service.enable(api, "chief", true);
    expect(closeSession).toHaveBeenCalledWith(null);
  } finally {
    service.dispose();
  }
});
it("creates a worktree workspace from an existing workspace directory with the stable key", async () => {
  const { root, service, paseo, refresh, createWorkspace } = await setup();
  vi.stubEnv("PASEO_HOME", path.join(root, "home"));
  refresh.mockResolvedValue({ agent: { workspaceId: "a" } });
  const worktree = {
    workspaceId: "a",
    action: "branch-off" as const,
    refName: "main",
    branchName: "feat/bunny",
    worktreeSlug: "bunny-wt",
  };
  const first = await service.createWorkspace(
    paseo,
    "chief",
    { title: "Worktree project", worktree },
    "wt-1",
  );
  await service.createWorkspace(paseo, "chief", { title: "Worktree project", worktree }, "wt-1");
  expect(createWorkspace.mock.calls[0]).toEqual(createWorkspace.mock.calls[1]);
  expect(createWorkspace).toHaveBeenCalledWith({
    title: "Worktree project",
    source: {
      kind: "worktree",
      cwd: "/a",
      action: "branch-off",
      refName: "main",
      branchName: "feat/bunny",
      worktreeSlug: "bunny-wt",
    },
    idempotencyKey: "bunny:workspace:chief:wt-1",
  });
  expect(first).toEqual({ workspaceId: "created", name: "New project", directory: "/created" });
  expect(await readdir(root)).not.toContain("home-bunny-workspaces");

  createWorkspace.mockRejectedValueOnce(new Error("Not a git repository"));
  await expect(
    service.createWorkspace(paseo, "chief", { title: "Worktree project", worktree }, "wt-1"),
  ).rejects.toThrow("Not a git repository");
  await expect(
    service.createWorkspace(
      paseo,
      "chief",
      { title: "Both", directory: "/a", worktree },
      "wt-both",
    ),
  ).rejects.toThrow(/目录或 worktree/);
  expect((await service.view("a")).spaces).toHaveLength(1);
});

it("refuses an unavailable worktree source without falling back to the chief workspace", async () => {
  const { service, paseo, refresh, createWorkspace, workspaceRef } = await setup();
  refresh.mockResolvedValue({ agent: { workspaceId: "a" } });
  workspaceRef.mockImplementationOnce((id) => ({
    refresh: async () => ({ id, name: "Archived", workspaceDirectory: "/a", archivingAt: "now" }),
    agents: { create: vi.fn() },
  }));
  await expect(
    service.createWorkspace(
      paseo,
      "chief",
      { title: "Worktree project", worktree: { workspaceId: "a" } },
      "wt-missing",
    ),
  ).rejects.toThrow(/来源工作区不可用/);
  expect(createWorkspace).not.toHaveBeenCalled();
  workspaceRef.mockImplementationOnce(() => ({
    refresh: async () => null,
    agents: { create: vi.fn() },
  }));
  await expect(
    service.createWorkspace(
      paseo,
      "chief",
      { title: "Worktree project", worktree: { workspaceId: "gone" } },
      "wt-gone",
    ),
  ).rejects.toThrow(/来源工作区不可用/);
  expect(createWorkspace).not.toHaveBeenCalled();
  expect((await service.view("a")).spaces).toHaveLength(1);
});

it("cleans old closed tasks in the target workspace only and validates availability", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const { service, paseo, space, ledger, refresh, workspaceRef } = await setup();
    const make = (workspaceId: string, spaceId: string, title: string) =>
      ledger.createAssignment(workspaceId, {
        spaceId,
        title,
        brief: "Do it",
        role: "worker",
        coordinatorAgentId: "chief",
      });
    const old = await make("a", space.id, "Old");
    await ledger.summarize(old.id, { callerId: "chief", summary: "done", paths: ["a.md"] });
    const otherSpace = await service.createSpace(paseo, "b", { name: "Other", goal: "Keep" });
    const otherOld = await make("b", otherSpace.id, "Other old");
    await ledger.summarize(otherOld.id, { callerId: "chief", summary: "done", paths: [] });

    vi.setSystemTime(new Date("2026-01-02T01:00:00Z"));
    expect(() => cleanupAssignments.input.parse({ workspaceId: "a", spaceId: space.id })).toThrow();
    refresh.mockResolvedValueOnce({ agent: { metadata: { "bunny.assignment": "job" } } });
    await expect(
      service.cleanup(paseo, "a", { spaceId: space.id, agentId: "child" }),
    ).rejects.toThrow(/子代理/);
    expect((await service.view("a")).assignments).toHaveLength(1);
    refresh.mockResolvedValueOnce({
      agent: { id: "chief", workspaceId: "a", labels: {}, metadata: {} },
    });
    const removed = await service.cleanup(paseo, "a", { spaceId: space.id, agentId: "chief" });
    expect(removed.removedAssignmentIds).toEqual([old.id]);
    expect((await service.view("b")).assignments.map((item) => item.id)).toEqual([otherOld.id]);

    refresh.mockResolvedValueOnce({
      agent: { id: "chief", workspaceId: "b", labels: {}, metadata: {} },
    });
    workspaceRef.mockImplementationOnce((id) => ({
      refresh: async () => ({ id, name: "Gone", workspaceDirectory: "", archivingAt: "now" }),
      agents: { create: vi.fn() },
    }));
    await expect(service.cleanup(paseo, "b", { agentId: "chief" })).rejects.toThrow(/已归档/);
    expect((await service.view("b")).assignments).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it("creates a space idempotently for a requestId and creates a new space for a new intent", async () => {
  const { service, paseo } = await setup();
  const first = await service.createSpace(paseo, "a", {
    name: "Notes",
    goal: "Review",
    requestId: "space-1",
  });
  const retry = await service.createSpace(paseo, "a", {
    name: "Notes",
    goal: "Review",
    requestId: "space-1",
  });
  expect(retry.id).toBe(first.id);
  expect((await service.view("a")).spaces.map((item) => item.id)).toEqual([
    expect.any(String),
    first.id,
  ]);
  const next = await service.createSpace(paseo, "a", {
    name: "Notes",
    goal: "Review",
    requestId: "space-2",
  });
  expect(next.id).not.toBe(first.id);
  expect((await service.view("a")).spaces).toHaveLength(3);
});

it("sets and clears a long task line only for available workspaces", async () => {
  const { service, paseo, space, dispatch, workspaceRef } = await setup();
  const task = await dispatch();
  expect((await service.setLongTask(paseo, "a", space.id, task.id)).longTaskId).toBe(task.id);
  expect((await service.setLongTask(paseo, "a", space.id, null)).longTaskId).toBeNull();
  workspaceRef.mockImplementationOnce((id) => ({
    refresh: async () => ({ id, name: "Gone", workspaceDirectory: "", archivingAt: "now" }),
    agents: { create: vi.fn() },
  }));
  await expect(service.setLongTask(paseo, "a", space.id, task.id)).rejects.toThrow(/已归档/);
  expect((await service.view("a")).spaces[0]?.longTaskId).toBeNull();
});

it("retries a failed task with a new attempt key and reports launch failures as failed", async () => {
  const { service, paseo, dispatch, refresh, agentCreate, send, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "model-a",
    cwd: "/a",
    availableModes: [],
    currentModeId: null,
    pendingPermissions: [],
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const task = await dispatch();
  await ledger.finish(task.id, "failed", "boom");
  const retried = await service.retry(paseo, {
    workspaceId: "a",
    agentId: "chief",
    assignmentId: task.id,
  });
  expect(retried).toMatchObject({
    status: "running",
    agentId: "child-new",
    attempt: 1,
    error: null,
  });
  expect(agentCreate).toHaveBeenCalledWith(
    expect.objectContaining({
      parent: "chief",
      idempotencyKey: `bunny:${task.id}:1`,
      labels: expect.objectContaining({ "bunny/assignment": task.id }),
      metadata: expect.objectContaining({ "bunny.assignment": task.id }),
    }),
  );
  expect(send).toHaveBeenCalledWith(expect.stringContaining("Edit"));

  const second = await dispatch();
  await ledger.finish(second.id, "failed", "boom");
  agentCreate.mockRejectedValueOnce(new Error("spawn failed"));
  await expect(
    service.retry(paseo, { workspaceId: "a", agentId: "chief", assignmentId: second.id }),
  ).rejects.toThrow("spawn failed");
  expect((await service.view("a")).assignments.find((item) => item.id === second.id)).toMatchObject(
    { status: "failed", error: "spawn failed", attempt: 1 },
  );
});

it("dispatches concurrent retries once and leaves unavailable or succeeded tasks untouched", async () => {
  const { service, paseo, dispatch, refresh, agentCreate, ledger, workspaceRef } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "model-a",
    cwd: "/a",
    availableModes: [],
    currentModeId: null,
    pendingPermissions: [],
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const task = await dispatch();
  await ledger.finish(task.id, "failed", "boom");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  agentCreate.mockImplementationOnce(async () => {
    await gate;
    return { id: "child-retry", send: vi.fn(async () => {}) };
  });
  const first = service.retry(paseo, {
    workspaceId: "a",
    agentId: "chief",
    assignmentId: task.id,
  });
  await vi.waitFor(() => expect(agentCreate).toHaveBeenCalledTimes(1));
  await expect(
    service.retry(paseo, { workspaceId: "a", agentId: "chief", assignmentId: task.id }),
  ).rejects.toThrow(/失败或已取消/);
  release();
  await expect(first).resolves.toMatchObject({ status: "running", agentId: "child-retry" });
  expect(agentCreate).toHaveBeenCalledTimes(1);

  const succeeded = await dispatch();
  await ledger.summarize(succeeded.id, { callerId: "chief", summary: "done", paths: [] });
  await expect(
    service.retry(paseo, { workspaceId: "a", agentId: "chief", assignmentId: succeeded.id }),
  ).rejects.toThrow(/失败或已取消/);

  const canceled = await dispatch();
  await ledger.finish(canceled.id, "canceled", "stop");
  workspaceRef.mockImplementationOnce((id) => ({
    refresh: async () => ({ id, name: "Gone", workspaceDirectory: "", archivingAt: "now" }),
    agents: { create: vi.fn() },
  }));
  await expect(
    service.retry(paseo, { workspaceId: "a", agentId: "chief", assignmentId: canceled.id }),
  ).rejects.toThrow(/已归档/);
  expect(
    (await service.view("a")).assignments.find((item) => item.id === canceled.id),
  ).toMatchObject({ status: "canceled", attempt: 0 });
});
it("ignores stale child events after retry and tolerates hooks for cleaned tasks", async () => {
  const { service, paseo, space, dispatch, refresh, agentCreate, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "model-a",
    cwd: "/a",
    availableModes: [],
    currentModeId: null,
    pendingPermissions: [],
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const task = await dispatch();
  await ledger.finish(task.id, "failed", "boom");
  await service.retry(paseo, {
    workspaceId: "a",
    agentId: "chief",
    assignmentId: task.id,
  });
  expect(agentCreate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      metadata: expect.objectContaining({ "bunny.attempt": 1 }),
    }),
  );
  await service.resume(paseo, task.id, "old-turn", { agentId: "child", attempt: 0 });
  await service.finish(paseo, task.id, "canceled", "old archived", undefined, undefined, {
    agentId: "child",
    attempt: 0,
  });
  await service.turnEnded(
    paseo,
    task.id,
    { kind: "failed", error: { message: "old" } },
    "old-turn",
    "child",
    0,
  );
  expect((await service.view("a")).assignments.find((item) => item.id === task.id)).toMatchObject({
    status: "running",
    agentId: "child-new",
    attempt: 1,
  });
  await service.turnEnded(paseo, task.id, { kind: "completed" }, "new-turn", "child-new", 1);
  expect((await service.view("a")).assignments.find((item) => item.id === task.id)).toMatchObject({
    status: "needs_summary",
    turnId: "new-turn",
  });

  const removed = await ledger.createAssignment("a", {
    spaceId: space.id,
    title: "Removed",
    brief: "Do it",
    role: "worker",
    coordinatorAgentId: "chief",
  });
  await ledger.summarize(removed.id, {
    callerId: "chief",
    summary: "done",
    paths: ["removed.md"],
  });
  await ledger.cleanup("a", { cutoff: new Date(Date.now() + 1000).toISOString() });
  await expect(
    service.resume(paseo, removed.id, "late-turn", { agentId: "old-child", attempt: 0 }),
  ).resolves.toBeUndefined();
  await expect(
    service.turnEnded(paseo, removed.id, { kind: "completed" }, "late-turn", "old-child", 0),
  ).resolves.toBeUndefined();
  await expect(
    service.finish(paseo, removed.id, "canceled", "archived", undefined, undefined, {
      agentId: "old-child",
      attempt: 0,
    }),
  ).resolves.toBeUndefined();
});
