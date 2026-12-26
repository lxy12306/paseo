import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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
  fleetWorkspace,
} from "../shared/contracts.js";

const roots: string[] = [];
const services: BunnyService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.dispose()));
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true })));
});

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "bunny-service-"));
  roots.push(root);
  const ledger = new Ledger(path.join(root, "ledger.json"));
  const service = new BunnyService(ledger);
  services.push(service);
  const append = vi.fn();
  const refresh = vi.fn();
  const waitForFinish = vi.fn();
  const startTurn = vi
    .fn<(prompt: string) => Promise<string>>()
    .mockRejectedValue(new Error("No brief turn configured"));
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
        startTurn,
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
    startTurn,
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

it("binds the matter workspace and reconciles only the matching fixed workflow receipt", async () => {
  const { root, service, paseo, space, ledger, workspaceRef, refresh, agentCreate, send } =
    await setup();
  const matter = path.join(root, "matter");
  const chiefDirectory = path.join(root, "chief");
  await Promise.all([mkdir(matter), mkdir(chiefDirectory)]);
  await writeFile(path.join(matter, "flow.py"), "print('matter')");
  await writeFile(path.join(chiefDirectory, "flow.py"), "print('chief')");
  workspaceRef.mockImplementation((id) => ({
    refresh: async () => ({
      id,
      name: id,
      workspaceDirectory: id === "a" ? matter : chiefDirectory,
    }),
    agents: { create: agentCreate },
  }));
  const chief = {
    id: "chief",
    status: "idle",
    workspaceId: "b",
    provider: "codex",
    model: "model-a",
    cwd: chiefDirectory,
    availableModes: [],
    pendingPermissions: [],
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  await expect(
    service.bindWorkflow(paseo, {
      agentId: "chief",
      workspaceId: "b",
      spaceId: space.id,
      path: "flow.py",
    }),
  ).rejects.toThrow("不一致");
  await expect(
    service.bindWorkflow(paseo, {
      agentId: "chief",
      workspaceId: "a",
      spaceId: space.id,
      path: "../chief/flow.py",
    }),
  ).rejects.toThrow("相对");
  await service.bindWorkflow(paseo, {
    agentId: "chief",
    workspaceId: "a",
    spaceId: space.id,
    path: "flow.py",
  });
  const newLedger = new Ledger(path.join(root, "ledger.json"));
  expect((await newLedger.readView("a")).spaces[0]?.workflow?.path).toBe("flow.py");
  const input = {
    workspaceId: "a",
    coordinatorAgentId: "chief",
    spaceId: space.id,
    title: "Fixed",
    brief: "Run the stored source",
    mode: "workflow" as const,
    requestId: "same-request",
    expectedWorkflowPath: "flow.py",
  };
  const [first, second] = await Promise.all([
    service.createAssignment(paseo, input),
    service.createAssignment(paseo, input),
  ]);
  expect(second.id).toBe(first.id);
  expect(agentCreate).toHaveBeenCalledTimes(1);
  const requestId = first.workflow!.requestId;
  expect(agentCreate).toHaveBeenCalledWith(
    expect.objectContaining({
      metadata: {
        "bunny.workflowRequest": expect.objectContaining({
          workspaceId: "a",
          path: "flow.py",
          runId: requestId,
        }),
      },
    }),
  );
  expect(send).not.toHaveBeenCalled();
  const receipt = (status: string, runId: string, retryAttempt?: number) => ({
    agent: {
      ...chief,
      workspaceId: "a",
      metadata: {
        "bunny.workflowReceipt": { requestId, runId, status, retryAttempt, summary: "real result" },
      },
    },
  });
  refresh.mockResolvedValue(receipt("done", "1f12f440-0ba0-4ef0-9b1a-1ae6fb195d46"));
  await service.settle(paseo);
  expect((await ledger.locateAssignment(first.id))?.assignment.status).toBe("queued");
  refresh.mockResolvedValue(receipt("approval", requestId));
  await service.settle(paseo);
  expect((await ledger.locateAssignment(first.id))?.assignment.workflow?.stage).toBe("approval");
  refresh.mockResolvedValue(receipt("failed", requestId));
  await service.settle(paseo);
  expect(
    (await new Ledger(path.join(root, "ledger.json")).locateAssignment(first.id))?.assignment,
  ).toMatchObject({
    workflow: { runId: requestId, stage: "failed" },
    status: "failed",
  });
  const failedGeneration = (await ledger.readView("a")).spaces[0]?.briefRefresh?.requested ?? 0;
  refresh.mockResolvedValue(receipt("done", requestId));
  await service.settle(paseo);
  expect((await ledger.locateAssignment(first.id))?.assignment.status).toBe("failed");
  refresh.mockResolvedValue(receipt("done", requestId, 1));
  await service.settle(paseo);
  expect(
    (await new Ledger(path.join(root, "ledger.json")).locateAssignment(first.id))?.assignment,
  ).toMatchObject({
    workflow: { runId: requestId, stage: "done" },
    status: "succeeded",
    summary: "real result",
  });
  const terminal = await ledger.locateAssignment(first.id);
  const briefGeneration = (await ledger.readView("a")).spaces[0]?.briefRefresh?.requested;
  expect(briefGeneration).toBeGreaterThan(failedGeneration);
  for (const lateStatus of ["failed", "running", "done"]) {
    const repeated = receipt(lateStatus, requestId, lateStatus === "done" ? 1 : 0);
    expect(
      await ledger.updateWorkflow(first.id, {
        ...repeated.agent.metadata["bunny.workflowReceipt"],
        status: lateStatus as "failed" | "running" | "done",
      }),
    ).toBeUndefined();
  }
  const late = receipt("running", requestId);
  refresh.mockResolvedValue(late);
  await service.settle(paseo);
  expect(
    await ledger.updateWorkflow(first.id, {
      ...late.agent.metadata["bunny.workflowReceipt"],
      status: "running",
    }),
  ).toBeUndefined();
  expect(await new Ledger(path.join(root, "ledger.json")).locateAssignment(first.id)).toEqual(
    terminal,
  );
  expect((await ledger.readView("a")).spaces[0]?.briefRefresh?.requested).toBe(briefGeneration);
  refresh.mockResolvedValue({ agent: chief });
  await service.createAssignment(paseo, { ...input, title: "Ordinary", mode: "agent" });
  expect(send).toHaveBeenCalledTimes(1);
  await service.deleteAssignment(paseo, {
    workspaceId: "a",
    agentId: "chief",
    assignmentId: first.id,
  });
  await expect(service.createAssignment(paseo, input)).rejects.toThrow("记录已删除");
  expect(agentCreate).toHaveBeenCalledTimes(2);
});

it("rewrites the current brief through the chief and retries a conflict without redispatching", async () => {
  const {
    service,
    paseo,
    ledger,
    space,
    dispatch,
    refresh,
    startTurn,
    waitForFinish,
    agentCreate,
    send,
  } = await setup();
  const task = await dispatch();
  expect((await ledger.readView("a")).spaces[0]?.briefRefresh).toBeUndefined();
  await ledger.writeContext("a", space.id, 1, "Original brief");
  refresh.mockResolvedValue({
    agent: { id: "chief", workspaceId: "a", status: "idle", pendingPermissions: [] },
  });
  startTurn.mockResolvedValueOnce("brief-first").mockResolvedValueOnce("brief-retry");
  let resolveFirst!: (result: { status: string; lastMessage: string }) => void;
  waitForFinish.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
  );
  await service.summarize(paseo, "child", { assignmentId: task.id, summary: "Published" });
  await vi.waitFor(() => expect(waitForFinish).toHaveBeenCalledWith(undefined, "brief-first"));
  expect(startTurn).toHaveBeenCalledWith(
    expect.stringContaining('"currentBrief":"Original brief"'),
  );
  expect((await ledger.readView("a")).spaces[0]?.briefRefresh?.state).toBe("running");
  await service.summarize(paseo, "child", { assignmentId: task.id, summary: "Published" });
  await ledger.writeContext("a", space.id, 2, "Human edit");
  resolveFirst({ status: "idle", lastMessage: "Stale replacement" });
  await vi.waitFor(async () =>
    expect((await ledger.readView("a")).spaces[0]).toMatchObject({
      context: "Human edit",
      revision: 3,
      briefRefresh: { state: "failed", requested: 1 },
    }),
  );
  waitForFinish.mockResolvedValueOnce({ status: "idle", lastMessage: "Complete replacement" });
  await service.retryBriefRefresh(paseo, "a", space.id);
  await vi.waitFor(async () =>
    expect((await ledger.readView("a")).spaces[0]).toMatchObject({
      context: "Complete replacement",
      revision: 4,
      briefRefresh: { state: "saved", error: null },
    }),
  );
  expect(startTurn).toHaveBeenCalledTimes(2);
  expect(startTurn).toHaveBeenLastCalledWith(
    expect.stringContaining('"currentBrief":"Human edit"'),
  );
  expect(agentCreate).not.toHaveBeenCalled();
  refresh.mockResolvedValue({
    agent: {
      id: "chief",
      workspaceId: "a",
      status: "idle",
      provider: "codex",
      model: "model-a",
      cwd: "/a",
      availableModes: [],
      pendingPermissions: [],
      labels: {},
      metadata: {},
    },
  });
  await service.createAssignment(paseo, {
    workspaceId: "a",
    coordinatorAgentId: "chief",
    spaceId: space.id,
    title: "Next",
    brief: "Read brief",
  });
  expect(agentCreate).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(expect.stringContaining("Brief:\nComplete replacement"));
});

it("rewrites from the saved brief when another task ends during a rewrite", async () => {
  const {
    service,
    paseo,
    ledger,
    space,
    dispatch,
    refresh,
    startTurn,
    waitForFinish,
    agentCreate,
  } = await setup();
  const first = await dispatch();
  const second = await dispatch();
  await ledger.writeContext("a", space.id, 1, "Original brief");
  refresh.mockResolvedValue({
    agent: { id: "chief", workspaceId: "a", status: "idle", pendingPermissions: [] },
  });
  startTurn.mockResolvedValueOnce("first-rewrite").mockResolvedValueOnce("second-rewrite");
  let finishFirst!: (result: { status: string; lastMessage: string }) => void;
  waitForFinish
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = resolve;
        }),
    )
    .mockResolvedValueOnce({ status: "idle", lastMessage: "Combined brief" });

  await service.finish(paseo, first.id, "failed", "First result");
  await vi.waitFor(() => expect(waitForFinish).toHaveBeenCalledWith(undefined, "first-rewrite"));
  await service.finish(paseo, second.id, "canceled", "Second result");
  expect(startTurn).toHaveBeenCalledTimes(1);
  expect((await ledger.readView("a")).spaces[0]?.briefRefresh).toMatchObject({
    state: "running",
    requested: 2,
    started: 1,
  });
  finishFirst({ status: "idle", lastMessage: "First rewrite" });

  await vi.waitFor(async () =>
    expect((await ledger.readView("a")).spaces[0]).toMatchObject({
      context: "Combined brief",
      revision: 4,
      briefRefresh: { state: "saved", requested: 2, started: 2 },
    }),
  );
  expect(startTurn).toHaveBeenCalledTimes(2);
  expect(startTurn).toHaveBeenLastCalledWith(
    expect.stringContaining('"currentBrief":"First rewrite"'),
  );
  expect(startTurn).toHaveBeenLastCalledWith(expect.stringContaining('"error":"Second result"'));
  expect(agentCreate).not.toHaveBeenCalled();
});

it.each([false, true])(
  "retries a failed brief save without calling the chief again (failed status write: %s)",
  async (failStatusWrite) => {
    const { service, paseo, ledger, space, dispatch, refresh, startTurn, waitForFinish } =
      await setup();
    const task = await dispatch();
    await ledger.writeContext("a", space.id, 1, "Original brief");
    refresh.mockResolvedValue({
      agent: { id: "chief", workspaceId: "a", status: "idle", pendingPermissions: [] },
    });
    startTurn.mockResolvedValue("rewrite");
    waitForFinish.mockResolvedValue({ status: "idle", lastMessage: "Completed rewrite" });
    vi.spyOn(ledger, "settleBriefRefresh").mockRejectedValueOnce(
      new Error("Injected write failure"),
    );

    if (failStatusWrite)
      vi.spyOn(ledger, "failBriefSave").mockRejectedValueOnce(
        new Error("Injected status write failure"),
      );

    await service.finish(paseo, task.id, "failed", "Worker failed");
    await vi.waitFor(async () =>
      expect((await ledger.readView("a")).spaces[0]).toMatchObject({
        context: "Original brief",
        briefRefresh: { state: "failed", error: expect.stringContaining("Injected write failure") },
      }),
    );
    await service.retryBriefRefresh(paseo, "a", space.id);
    await vi.waitFor(async () =>
      expect((await ledger.readView("a")).spaces[0]).toMatchObject({
        context: "Completed rewrite",
        briefRefresh: { state: "saved", error: null },
      }),
    );
    expect(startTurn).toHaveBeenCalledTimes(1);
  },
);

it("recovers a completed brief after two write failures before retry without redispatch", async () => {
  const { root, service, paseo, ledger, space, dispatch, refresh, startTurn, waitForFinish } =
    await setup();
  const task = await dispatch();
  await ledger.writeContext("a", space.id, 1, "Original brief");
  refresh.mockResolvedValue({
    agent: { id: "chief", workspaceId: "a", status: "idle", pendingPermissions: [] },
  });
  startTurn.mockResolvedValueOnce("preserved-rewrite");
  waitForFinish.mockResolvedValueOnce({ status: "idle", lastMessage: "Preserved rewrite" });
  vi.spyOn(ledger, "settleBriefRefresh").mockRejectedValueOnce(new Error("Injected write failure"));
  const failedStatusWrite = vi
    .spyOn(ledger, "failBriefSave")
    .mockRejectedValueOnce(new Error("Injected status write failure"));

  await service.finish(paseo, task.id, "failed", "Worker failed");
  await vi.waitFor(() => expect(failedStatusWrite).toHaveBeenCalledTimes(1));
  await service.dispose();

  const recoveredLedger = new Ledger(path.join(root, "ledger.json"));
  const recovered = new BunnyService(recoveredLedger);
  services.push(recovered);
  await recovered.recoverBriefRefreshes(paseo);
  expect(
    (await recoveredLedger.readView("a")).spaces.find((item) => item.id === space.id),
  ).toMatchObject({
    context: "Original brief",
    revision: 2,
    briefRefresh: { state: "failed", error: expect.stringContaining("Injected write failure") },
  });
  await recovered.retryBriefRefresh(paseo, "a", space.id);
  await vi.waitFor(async () =>
    expect(
      (await recoveredLedger.readView("a")).spaces.find((item) => item.id === space.id),
    ).toMatchObject({
      context: "Preserved rewrite",
      revision: 3,
      briefRefresh: { state: "saved", error: null },
    }),
  );
  expect(startTurn).toHaveBeenCalledTimes(1);
  expect(startTurn).toHaveBeenCalledWith(
    expect.stringContaining('"currentBrief":"Original brief"'),
  );

  const conflictSpace = await recovered.createSpace(paseo, "a", {
    name: "Conflict docs",
    goal: "Keep the latest human edit",
  });
  const conflictTask = await recoveredLedger.attachAgent(
    (
      await recoveredLedger.createAssignment("a", {
        spaceId: conflictSpace.id,
        title: "Conflict task",
        brief: "Conflict brief",
        role: "worker",
        coordinatorAgentId: "chief",
      })
    ).id,
    { id: "child-conflict", provider: "codex", model: "example" },
  );
  await recoveredLedger.writeContext("a", conflictSpace.id, 1, "Original conflict brief");
  startTurn.mockResolvedValueOnce("conflicting-rewrite");
  waitForFinish.mockResolvedValueOnce({ status: "idle", lastMessage: "Conflicting rewrite" });
  vi.spyOn(recoveredLedger, "settleBriefRefresh").mockRejectedValueOnce(
    new Error("Injected conflict write failure"),
  );
  const conflictStatusWrite = vi
    .spyOn(recoveredLedger, "failBriefSave")
    .mockRejectedValueOnce(new Error("Injected conflict status failure"));
  await recovered.finish(paseo, conflictTask.id, "failed", "Worker failed");
  await vi.waitFor(() => expect(conflictStatusWrite).toHaveBeenCalledTimes(1));
  await recovered.dispose();

  const conflictedLedger = new Ledger(path.join(root, "ledger.json"));
  const conflicted = new BunnyService(conflictedLedger);
  services.push(conflicted);
  await conflictedLedger.writeContext("a", conflictSpace.id, 2, "Human edit");
  await conflicted.recoverBriefRefreshes(paseo);
  await conflicted.retryBriefRefresh(paseo, "a", conflictSpace.id);
  await vi.waitFor(async () =>
    expect(
      (await conflictedLedger.readView("a")).spaces.find((item) => item.id === conflictSpace.id),
    ).toMatchObject({
      context: "Human edit",
      revision: 3,
      briefRefresh: { state: "failed", error: expect.stringContaining("简报已被编辑") },
    }),
  );
  expect(startTurn).toHaveBeenCalledTimes(2);
  startTurn.mockResolvedValueOnce("latest-rewrite");
  waitForFinish.mockResolvedValueOnce({ status: "idle", lastMessage: "Latest rewrite" });
  await conflicted.retryBriefRefresh(paseo, "a", conflictSpace.id);
  await vi.waitFor(async () =>
    expect(
      (await conflictedLedger.readView("a")).spaces.find((item) => item.id === conflictSpace.id),
    ).toMatchObject({
      context: "Latest rewrite",
      revision: 4,
      briefRefresh: { state: "saved", error: null },
    }),
  );
  expect(startTurn).toHaveBeenCalledTimes(3);
  expect(startTurn).toHaveBeenLastCalledWith(
    expect.stringContaining('"currentBrief":"Human edit"'),
  );
});

it("waits for an in-flight brief recovery write during dispose without redispatch", async () => {
  const { root, service, paseo, ledger, space, dispatch, refresh, startTurn, waitForFinish } =
    await setup();
  const task = await dispatch();
  await ledger.writeContext("a", space.id, 1, "Original brief");
  refresh.mockResolvedValue({
    agent: { id: "chief", workspaceId: "a", status: "idle", pendingPermissions: [] },
  });
  startTurn.mockResolvedValueOnce("in-flight-rewrite");
  waitForFinish.mockResolvedValueOnce({ status: "idle", lastMessage: "In-flight rewrite" });
  vi.spyOn(ledger, "settleBriefRefresh").mockRejectedValueOnce(new Error("Injected write failure"));
  let releaseInFlight!: (error: Error) => void;
  const inFlight = new Promise<never>((_, reject) => {
    releaseInFlight = reject;
  });
  let inFlightStarted = false;
  const failedStatusWrite = vi
    .spyOn(ledger, "failBriefSave")
    .mockRejectedValueOnce(new Error("Injected status write failure"))
    .mockImplementationOnce(() => {
      inFlightStarted = true;
      return inFlight;
    });

  await service.finish(paseo, task.id, "failed", "Worker failed");
  await vi.waitFor(() => expect(failedStatusWrite).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(inFlightStarted).toBe(true), { timeout: 2_000 });
  let disposeDone = false;
  const disposing = service.dispose().then(() => {
    disposeDone = true;
    return disposeDone;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(disposeDone).toBe(false);
  releaseInFlight(new Error("Injected in-flight recovery failure"));
  await disposing;

  const state = service as unknown as {
    briefSaveRetries: Set<unknown>;
    briefSaveRecoveries: Map<unknown, unknown>;
  };
  expect(state.briefSaveRetries.size).toBe(0);
  expect(state.briefSaveRecoveries.size).toBe(0);
  const writesAfterDispose = failedStatusWrite.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(failedStatusWrite.mock.calls.length).toBe(writesAfterDispose);
  const stoppedLedger = new Ledger(path.join(root, "ledger.json"));
  expect(
    (await stoppedLedger.readView("a")).spaces.find((item) => item.id === space.id),
  ).toMatchObject({
    context: "Original brief",
    revision: 2,
    briefRefresh: { state: "failed", error: expect.stringContaining("Injected write failure") },
  });

  const recoveredLedger = new Ledger(path.join(root, "ledger.json"));
  const recovered = new BunnyService(recoveredLedger);
  services.push(recovered);
  await recovered.recoverBriefRefreshes(paseo);
  await recovered.retryBriefRefresh(paseo, "a", space.id);
  await vi.waitFor(async () =>
    expect(
      (await recoveredLedger.readView("a")).spaces.find((item) => item.id === space.id),
    ).toMatchObject({
      context: "In-flight rewrite",
      revision: 3,
      briefRefresh: { state: "saved", error: null },
    }),
  );
  expect(startTurn).toHaveBeenCalledTimes(1);
});

it("keeps the current brief and leaves the chief's active turn alone", async () => {
  const { service, paseo, ledger, space, dispatch, refresh, startTurn } = await setup();
  const task = await dispatch();
  await ledger.writeContext("a", space.id, 1, "Keep this brief");
  refresh.mockResolvedValue({ agent: { id: "chief", status: "running", pendingPermissions: [] } });
  await service.finish(paseo, task.id, "failed", "Worker failed");
  await vi.waitFor(async () =>
    expect((await ledger.readView("a")).spaces[0]).toMatchObject({
      context: "Keep this brief",
      revision: 2,
      briefRefresh: { state: "failed", error: expect.stringContaining("主管正在忙") },
    }),
  );
  expect(startTurn).not.toHaveBeenCalled();
});

it("reports workspace creation evidence and activity from directory and worktree records", async () => {
  const { service, paseo, list, root } = await setup();
  vi.stubEnv("PASEO_HOME", path.join(root, "home"));
  const dir = path.join(root, "home-bunny-workspaces", "workspace-" + "a".repeat(24));
  const time = "2026-06-03T20:00:00Z";
  const snapshots = {
    subscription: (await list()).subscription,
    pageInfo: { nextCursor: null },
    entries: [
      {
        id: "old",
        name: "Same",
        workspaceDirectory: dir,
        workspaceKind: "local_checkout",
        createdAt: "2026-06-01T20:00:00Z",
        updatedAt: "2026-06-02T20:00:00Z",
        lastUserMessageAt: time,
      },
      { id: "worktree", name: "Same", workspaceDirectory: dir, workspaceKind: "worktree" },
      {
        id: "created",
        name: "Same",
        workspaceDirectory: "/some/worktree",
        workspaceKind: "worktree",
        creationSource: "bunny",
        metadata: { "bunny.createdWorkspace": false },
        activityAt: time,
      },
      {
        id: "bunny-directory",
        name: "Same",
        workspaceDirectory: "/explicit/Bunny",
        workspaceKind: "directory",
        creationSource: "bunny",
        metadata: { "bunny.createdWorkspace": false },
      },
      {
        id: "host-directory",
        name: "Same",
        workspaceDirectory: "/explicit/host",
        workspaceKind: "directory",
        creationSource: "other",
        metadata: { "bunny.createdWorkspace": true },
      },
      {
        id: "same-name",
        name: "Same",
        workspaceDirectory: path.join(root, path.basename(dir)),
        workspaceKind: "directory",
      },
    ] as Awaited<ReturnType<typeof list>>["entries"],
  };
  list.mockResolvedValue(snapshots);
  const workspaces = (await service.fleet(paseo)).workspaces;
  expect(workspaces.find((item) => item.id === "old")).toMatchObject({
    creationSource: "unknown",
    activityAt: time,
  });
  expect(workspaces.find((item) => item.id === "worktree")?.creationSource).toBe("unknown");
  expect(workspaces.find((item) => item.id === "same-name")?.creationSource).toBe("unknown");
  expect(workspaces.find((item) => item.id === "host-directory")).toMatchObject({
    creationSource: "other",
  });
  expect(workspaces.find((item) => item.id === "bunny-directory")).toMatchObject({
    creationSource: "bunny",
    source: "bunny",
  });
  expect(workspaces.find((item) => item.id === "created")).toMatchObject({
    creationSource: "bunny",
    source: "bunny",
    activityAt: time,
    spaces: [],
  });
  const oldWorkspace = snapshots.entries.find((item) => item.id === "old")!;
  Object.assign(oldWorkspace, { metadata: { "bunny.createdWorkspace": true } });
  const updated = (await service.fleet(paseo)).workspaces;
  expect(updated.find((item) => item.id === "old")?.creationSource).toBe("unknown");
  const oldSchema = fleetWorkspace.omit({ creationSource: true });
  const oldBunny = oldSchema.parse({
    ...workspaces.find((item) => item.id === "created"),
    source: "bunny",
  });
  expect(fleetWorkspace.parse(oldBunny)).toMatchObject({ source: "bunny" });
  expect(fleetWorkspace.parse(oldBunny).creationSource).toBeUndefined();
  const oldUnmarked = oldSchema.parse(workspaces.find((item) => item.id === "old"));
  expect(fleetWorkspace.parse(oldUnmarked).creationSource).toBeUndefined();
});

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
    await service.dispose();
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
    await service.dispose();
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
    expect(child.map((tool) => tool.name)).toEqual([
      "bunny_assignment_summary",
      "bunny_decision_create",
      "bunny_decision_list",
      "bunny_decision_from_provider",
    ]);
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
    metadata: { "bunny.createdWorkspace": true },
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
    metadata: { "bunny.createdWorkspace": true },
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
    await service.dispose();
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
    await service.dispose();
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
    metadata: { "bunny.createdWorkspace": true },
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

it("creates, lists and notifies decisions with workspace binding and idempotency", async () => {
  const { root, service, paseo, space, dispatch, refresh, append } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    cwd: "/a",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const task = await dispatch();
  const input = {
    spaceId: space.id,
    assignmentId: task.id,
    kind: "permission" as const,
    title: "Run deploy",
    summary: "Deploy to production",
    subject: "shell",
    args: { command: "deploy" },
    risk: { level: "high" as const, reasons: ["production"], source: "rule" },
    options: [
      { id: "approve", kind: "approve", label: "Approve", scopePreview: "deploy" },
      { id: "reject", kind: "reject", label: "Reject", scopePreview: "" },
    ],
    idempotencyKey: "dec-1",
  };
  const created = await service.createDecision(paseo, "chief", input);
  expect(created).toMatchObject({
    workspaceId: "a",
    spaceId: space.id,
    assignmentId: task.id,
    agentId: "child",
    provider: "codex",
    status: "pending",
    risk: { level: "high" },
  });
  expect(append).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "plugin",
      id: created.id,
      kind: "bunny-decision",
      data: expect.objectContaining({
        title: "Run deploy",
        risk: expect.objectContaining({ level: "high" }),
      }),
    }),
  );
  const notified = await service.view("a");
  expect(
    notified.attention
      .filter((item) => item.decisionId === created.id)
      .every((item) => item.lastNotifiedAt),
  ).toBe(true);
  const retry = await service.createDecision(paseo, "chief", input);
  expect(retry.id).toBe(created.id);
  expect(append).toHaveBeenCalledTimes(2);
  await expect(
    service.createDecision(paseo, "chief", {
      ...input,
      workspaceId: "b",
      idempotencyKey: "dec-2",
    }),
  ).rejects.toThrow(/工作区不一致/);
  expect(
    (await service.listDecisions(paseo, { workspaceId: "a", assignmentId: task.id })).map(
      (item) => item.id,
    ),
  ).toEqual([created.id]);
  expect(
    (await service.listAttention(paseo, { workspaceId: "a", decisionId: created.id }))
      .map((item) => item.state)
      .sort(),
  ).toEqual(["needs-you", "waiting"]);
  const reloaded = await new Ledger(path.join(root, "ledger.json")).view("a");
  expect(reloaded.decisions.map((item) => item.id)).toEqual([created.id]);
});

it("lets a child request confirmation only under its bound assignment", async () => {
  const { service, paseo, space, dispatch, refresh } = await setup();
  const first = await dispatch();
  const second = await dispatch();
  const child = {
    id: "child",
    workspaceId: "a",
    provider: "codex",
    model: "example",
    cwd: "/a",
    labels: { "bunny/role": "worker" },
    metadata: { "bunny.assignment": first.id },
  };
  refresh.mockResolvedValue({ agent: child });
  const created = await service.createDecision(paseo, "child", {
    kind: "permission",
    title: "Ask the user",
    subject: "shell",
    args: { command: "ls" },
  });
  expect(created).toMatchObject({
    workspaceId: "a",
    spaceId: space.id,
    assignmentId: first.id,
    agentId: "child",
    provider: "codex",
  });
  await expect(
    service.createDecision(paseo, "child", {
      assignmentId: second.id,
      kind: "permission",
      title: "Wrong task",
      subject: "shell",
    }),
  ).rejects.toThrow(/绑定/);
  await expect(
    service.createDecision(paseo, "child", {
      workspaceId: "b",
      kind: "permission",
      title: "Wrong workspace",
      subject: "shell",
    }),
  ).rejects.toThrow(/工作区不一致/);
});

it("responds, cancels and batches decisions without changing the task state", async () => {
  const { service, paseo, space, dispatch, refresh } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const task = await dispatch();
  const base = {
    spaceId: space.id,
    assignmentId: task.id,
    kind: "confirmation" as const,
    subject: "task",
  };
  const first = await service.createDecision(paseo, "chief", { ...base, title: "One" });
  const second = await service.createDecision(paseo, "chief", { ...base, title: "Two" });
  const third = await service.createDecision(paseo, "chief", { ...base, title: "Three" });
  const response = await service.respondDecision(paseo, {
    workspaceId: "a",
    decisionId: first.id,
    optionId: "approve",
    note: "ok",
    decidedBy: "user",
    source: "panel",
    idempotencyKey: "resp-1",
  });
  expect(response).toMatchObject({
    outcome: "decided",
    applied: true,
    decision: { status: "approved" },
  });
  expect(
    (
      await service.respondDecision(paseo, {
        workspaceId: "a",
        decisionId: first.id,
        optionId: "approve",
        note: "ok",
        decidedBy: "user",
        source: "panel",
        idempotencyKey: "resp-1",
      })
    ).outcome,
  ).toBe("replayed");
  expect(
    await service.respondDecision(paseo, {
      workspaceId: "a",
      decisionId: first.id,
      optionId: "reject",
      decidedBy: "other",
      source: "panel",
      idempotencyKey: "resp-2",
    }),
  ).toMatchObject({ outcome: "already_decided", applied: false });
  const batch = await service.reviewBatch(paseo, {
    workspaceId: "a",
    decisionIds: [second.id, third.id, first.id],
    action: "approve",
    note: "batch",
    decidedBy: "user",
    source: "panel",
    idempotencyKey: "batch-1",
  });
  expect(batch.batch).toMatchObject({ status: "partial", summary: "2 of 3 approved" });
  expect(batch.decisions.find((item) => item.id === second.id)?.status).toBe("approved");
  const attention = await service.listAttention(paseo, {
    workspaceId: "a",
    decisionId: second.id,
  });
  expect(attention.every((item) => item.state === "done")).toBe(true);
  expect(
    (
      await service.ackAttention(paseo, {
        workspaceId: "a",
        attentionId: attention[0]!.id,
        ackedBy: "user",
      })
    ).applied,
  ).toBe(true);
  expect(
    await service.cancelDecision(paseo, {
      workspaceId: "a",
      decisionId: third.id,
      actor: "user",
      source: "panel",
    }),
  ).toMatchObject({ outcome: "already_decided", applied: false, decision: { status: "approved" } });
  const view = await service.view("a");
  expect(view.assignments.find((item) => item.id === task.id)).toMatchObject({
    status: "running",
    agentId: "child",
  });
  expect(view.assignments.find((item) => item.id === task.id)?.summary).toContain("One");
  expect(view.deliverables).toEqual([]);
});

it("registers decision RPCs and exposes chief and child decision tools", async () => {
  const { root, paseo, refresh, space } = await setup();
  const addHook = vi.fn();
  const handle = vi.fn();
  const dispose = contribute({
    dataDirectory: root,
    addHook,
    handle,
  } as unknown as PluginServerContext);
  try {
    const names = handle.mock.calls.map(([contract]) => contract.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "bunny.decision.create",
        "bunny.decision.list",
        "bunny.decision.respond",
        "bunny.decision.cancel",
        "bunny.attention.list",
        "bunny.attention.ack",
        "bunny.review.batch",
      ]),
    );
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
    expect(chief.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "bunny_decision_create",
        "bunny_decision_list",
        "bunny_decision_from_provider",
        "bunny_decision_respond",
        "bunny_decision_cancel",
      ]),
    );
    expect(child.map((tool) => tool.name)).toEqual([
      "bunny_assignment_summary",
      "bunny_decision_create",
      "bunny_decision_list",
      "bunny_decision_from_provider",
    ]);
    const chiefAgent = {
      id: "chief",
      workspaceId: "a",
      provider: "codex",
      model: "m",
      labels: {},
      metadata: {},
    };
    refresh.mockResolvedValue({ agent: chiefAgent });
    const createCall = handle.mock.calls.find(
      ([contract]) => contract.name === "bunny.decision.create",
    )!;
    const created = await createCall[1](
      createCall[0].input.parse({
        agentId: "chief",
        workspaceId: "a",
        spaceId: space.id,
        kind: "confirmation",
        title: "RPC decision",
        subject: "rpc",
      }),
      { paseo },
    );
    expect(created).toMatchObject({ workspaceId: "a", spaceId: space.id, status: "pending" });
    const listCall = handle.mock.calls.find(
      ([contract]) => contract.name === "bunny.decision.list",
    )!;
    const listed = await listCall[1](listCall[0].input.parse({ workspaceId: "a" }), { paseo });
    expect(listed.decisions.map((item: { id: string }) => item.id)).toContain(created.id);
    const respondCall = handle.mock.calls.find(
      ([contract]) => contract.name === "bunny.decision.respond",
    )!;
    const responded = await respondCall[1](
      respondCall[0].input.parse({
        workspaceId: "a",
        decisionId: created.id,
        optionId: "approve",
        decidedBy: "user",
        idempotencyKey: "rpc-1",
      }),
      { paseo },
    );
    expect(responded).toMatchObject({
      outcome: "decided",
      applied: true,
      decision: { status: "approved" },
    });
  } finally {
    dispose();
  }
});

it("deduplicates concurrent decision notifications and retries failed timeline appends", async () => {
  const { service, paseo, space, dispatch, refresh, append } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const task = await dispatch();
  const input = {
    spaceId: space.id,
    assignmentId: task.id,
    kind: "permission" as const,
    title: "Deploy",
    subject: "shell",
    args: { command: "deploy" },
    idempotencyKey: "concurrent-1",
  };
  const [first, second] = await Promise.all([
    service.createDecision(paseo, "chief", input),
    service.createDecision(paseo, "chief", input),
  ]);
  expect(first.id).toBe(second.id);
  expect(append).toHaveBeenCalledTimes(2);
  append.mockRejectedValueOnce(new Error("timeline offline"));
  const failed = await service.createDecision(paseo, "chief", {
    ...input,
    title: "Retry notify",
    idempotencyKey: "concurrent-2",
  });
  expect(append).toHaveBeenCalledTimes(4);
  const retried = await service.createDecision(paseo, "chief", {
    ...input,
    title: "Retry notify",
    idempotencyKey: "concurrent-2",
  });
  expect(retried.id).toBe(failed.id);
  expect(append).toHaveBeenCalledTimes(6);
  const notified = await service.view("a");
  expect(
    notified.attention
      .filter((item) => item.decisionId === failed.id)
      .every((item) => item.lastNotifiedAt),
  ).toBe(true);
  await service.respondDecision(paseo, {
    workspaceId: "a",
    decisionId: first.id,
    optionId: "approve",
    decidedBy: "user",
    source: "panel",
    idempotencyKey: "respond-1",
  });
  expect(append).toHaveBeenCalledWith(
    expect.objectContaining({
      id: first.id,
      kind: "bunny-decision",
      data: expect.objectContaining({ status: "approved" }),
    }),
  );
});

it("lets a child list only its bound assignment decisions", async () => {
  const { root, service, paseo, space, dispatch, refresh } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const first = await dispatch();
  const second = await dispatch();
  const firstDecision = await service.createDecision(paseo, "chief", {
    spaceId: space.id,
    assignmentId: first.id,
    kind: "confirmation",
    title: "First decision",
    subject: "first",
  });
  await service.createDecision(paseo, "chief", {
    spaceId: space.id,
    assignmentId: second.id,
    kind: "confirmation",
    title: "Second decision",
    subject: "second",
  });
  const addHook = vi.fn();
  const handle = vi.fn();
  const dispose = contribute({
    dataDirectory: root,
    addHook,
    handle,
  } as unknown as PluginServerContext);
  try {
    const open = addHook.mock.calls.find(([name]) => name === "agent.open.before")![1];
    const opened = await open({
      request: {
        agentId: "child",
        labels: { "bunny/role": "worker" },
        metadata: {},
        tools: [],
        capabilities: { tools: true, appendSystemPrompt: true },
      },
    });
    const tool = opened.tools.find(
      (item: AgentToolDefinition) => item.name === "bunny_decision_list",
    )!;
    const child = {
      id: "child",
      workspaceId: "a",
      labels: { "bunny/role": "worker" },
      metadata: { "bunny.assignment": first.id },
    };
    const context = {
      agent: child,
      paseo,
      signal: new AbortController().signal,
    } as AgentToolContext;
    const result = await tool.execute(tool.input.parse({}), context);
    const listed = JSON.parse(result.text!) as { id: string }[];
    expect(listed.map((item) => item.id)).toEqual([firstDecision.id]);
    await expect(
      tool.execute(tool.input.parse({ assignmentId: second.id }), context),
    ).rejects.toThrow(/assignment/);
    const providerTool = opened.tools.find(
      (item: AgentToolDefinition) => item.name === "bunny_decision_from_provider",
    )!;
    refresh.mockResolvedValue({ agent: child });
    const event = {
      providerRequestId: "child-provider-1",
      kind: "command",
      command: "echo hi",
    };
    const fromProvider = JSON.parse(
      (await providerTool.execute(providerTool.input.parse(event), context)).text!,
    ) as { id: string; assignmentId: string; agentId: string; provider: string };
    expect(fromProvider).toMatchObject({
      assignmentId: first.id,
      agentId: "child",
      provider: "codex",
    });
    const providerRetry = JSON.parse(
      (await providerTool.execute(providerTool.input.parse(event), context)).text!,
    ) as { id: string };
    expect(providerRetry.id).toBe(fromProvider.id);
  } finally {
    dispose();
  }
});

it("updates linked task summaries and timeline status after decisions resolve", async () => {
  const { service, paseo, space, dispatch, refresh, append } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const task = await dispatch();
  const base = {
    spaceId: space.id,
    assignmentId: task.id,
    kind: "confirmation" as const,
    subject: "task",
  };
  const approved = await service.createDecision(paseo, "chief", { ...base, title: "Approve me" });
  await service.respondDecision(paseo, {
    workspaceId: "a",
    decisionId: approved.id,
    optionId: "approve",
    note: "ship",
    decidedBy: "user",
    source: "panel",
    idempotencyKey: "approve-1",
  });
  let view = await service.view("a");
  expect(view.assignments.find((item) => item.id === task.id)).toMatchObject({
    status: "running",
    agentId: "child",
  });
  expect(view.assignments.find((item) => item.id === task.id)?.summary).toContain("approved");
  expect(append).toHaveBeenCalledWith(
    expect.objectContaining({
      id: approved.id,
      data: expect.objectContaining({ status: "approved" }),
    }),
  );
  const cancelled = await service.createDecision(paseo, "chief", { ...base, title: "Cancel me" });
  await service.cancelDecision(paseo, {
    workspaceId: "a",
    decisionId: cancelled.id,
    actor: "user",
    source: "panel",
    reason: "stop",
  });
  view = await service.view("a");
  expect(view.assignments.find((item) => item.id === task.id)?.summary).toContain("cancelled");
  expect(append).toHaveBeenCalledWith(
    expect.objectContaining({
      id: cancelled.id,
      data: expect.objectContaining({ status: "cancelled" }),
    }),
  );
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const expiring = await service.createDecision(paseo, "chief", {
      ...base,
      title: "Expire me",
      expiresAt: "2026-01-01T00:01:00Z",
    });
    vi.setSystemTime(new Date("2026-01-01T00:02:00Z"));
    const listed = await service.listDecisions(paseo, { workspaceId: "a" });
    expect(listed.find((item) => item.id === expiring.id)?.status).toBe("expired");
    view = await service.view("a");
    expect(view.assignments.find((item) => item.id === task.id)?.summary).toContain("expired");
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        id: expiring.id,
        data: expect.objectContaining({ status: "expired" }),
      }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("keeps archived workspace decisions closable and resolves pending attention", async () => {
  const { service, paseo, space, refresh, workspaceRef } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const base = { spaceId: space.id, kind: "confirmation" as const, subject: "archive" };
  const respond = await service.createDecision(paseo, "chief", { ...base, title: "Respond" });
  const cancel = await service.createDecision(paseo, "chief", { ...base, title: "Cancel" });
  const expire = await service.createDecision(paseo, "chief", { ...base, title: "Expire" });
  const batch = await service.createDecision(paseo, "chief", { ...base, title: "Batch" });
  workspaceRef.mockImplementation((id: string) => ({
    refresh: async () => ({ id, name: "Archived", workspaceDirectory: "/a", archivingAt: "now" }),
    agents: { create: vi.fn() },
  }));
  expect(
    await service.respondDecision(paseo, {
      workspaceId: "a",
      decisionId: respond.id,
      optionId: "approve",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "archived-respond",
    }),
  ).toMatchObject({ outcome: "decided", applied: true, decision: { status: "approved" } });
  expect(
    await service.cancelDecision(paseo, {
      workspaceId: "a",
      decisionId: cancel.id,
      actor: "user",
      source: "panel",
    }),
  ).toMatchObject({ outcome: "closed", applied: true, decision: { status: "cancelled" } });
  expect(
    await service.expireDecision(paseo, {
      workspaceId: "a",
      decisionId: expire.id,
      actor: "system",
      source: "expiry",
    }),
  ).toMatchObject({ outcome: "closed", applied: true, decision: { status: "expired" } });
  const reviewed = await service.reviewBatch(paseo, {
    workspaceId: "a",
    decisionIds: [batch.id],
    action: "approve",
    decidedBy: "user",
    source: "panel",
    idempotencyKey: "archived-batch",
  });
  expect(reviewed.batch.status).toBe("completed");
  const view = await service.view("a");
  for (const id of [respond.id, cancel.id, expire.id, batch.id]) {
    expect(
      view.attention
        .filter((item) => item.decisionId === id)
        .every((item) => !["needs-you", "waiting"].includes(item.state)),
    ).toBe(true);
  }
});

it("records agent self-approval with agent source instead of human confirmation", async () => {
  const { service, paseo, space, refresh } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const decision = await service.createDecision(paseo, "chief", {
    spaceId: space.id,
    kind: "confirmation",
    title: "Self approval",
    subject: "self",
  });
  const response = await service.respondDecision(paseo, {
    workspaceId: "a",
    decisionId: decision.id,
    optionId: "approve",
    note: "agent decided",
    decidedBy: "chief",
    source: "agent",
    idempotencyKey: "self-1",
  });
  expect(response.decision).toMatchObject({
    status: "approved",
    decision: {
      decidedBy: "chief",
      source: "agent",
      note: "agent decided",
    },
  });
  const view = await service.view("a");
  expect(view.audit.find((item) => item.action === "decision.respond")).toMatchObject({
    actor: "chief",
    source: "agent",
    result: "approved",
  });
});

it("creates provider decisions through the reachable adapter path with binding and idempotency", async () => {
  const { service, paseo, space, dispatch, refresh, append } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const event = {
    workspaceId: "a",
    spaceId: space.id,
    providerRequestId: "codex-req-1",
    kind: "command" as const,
    command: "npm test && npm run build",
    risk: { level: "medium" as const },
  };
  const created = await service.createDecisionFromProvider(paseo, "chief", event);
  expect(created).toMatchObject({
    workspaceId: "a",
    spaceId: space.id,
    provider: "codex",
    providerRequestId: "codex-req-1",
    subject: "shell",
    risk: { level: "medium" },
    parseStatus: "ok",
  });
  expect(created.actionHash).toMatch(/^[0-9a-f]{64}$/);
  expect(append).toHaveBeenCalledWith(
    expect.objectContaining({
      id: created.id,
      kind: "bunny-decision",
      data: expect.objectContaining({ status: "pending" }),
    }),
  );
  const retry = await service.createDecisionFromProvider(paseo, "chief", event);
  expect(retry.id).toBe(created.id);
  expect(append).toHaveBeenCalledTimes(1);

  const task = await dispatch();
  const child = {
    id: "child",
    workspaceId: "a",
    provider: "codex",
    model: "example",
    cwd: "/a",
    labels: { "bunny/role": "worker" },
    metadata: { "bunny.assignment": task.id },
  };
  refresh.mockResolvedValue({ agent: child });
  const childEvent = {
    providerRequestId: "codex-req-child",
    kind: "mcp-tool" as const,
    mcpServer: "github",
    toolName: "create_issue",
    args: { title: "bug" },
  };
  const childDecision = await service.createDecisionFromProvider(paseo, "child", childEvent);
  expect(childDecision).toMatchObject({
    workspaceId: "a",
    spaceId: space.id,
    assignmentId: task.id,
    agentId: "child",
    provider: "codex",
    providerRequestId: "codex-req-child",
  });
  expect((await service.createDecisionFromProvider(paseo, "child", childEvent)).id).toBe(
    childDecision.id,
  );
  const attention = await service.listAttention(paseo, {
    workspaceId: "a",
    decisionId: childDecision.id,
  });
  expect(attention.length).toBeGreaterThan(0);
  expect(attention.every((item) => item.lastNotifiedAt)).toBe(true);
});

it("retries a missing decision timeline after notification and status publish failures", async () => {
  const { service, paseo, space, refresh, append } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const input = {
      spaceId: space.id,
      kind: "confirmation" as const,
      title: "Retry timeline",
      subject: "retry timeline",
      expiresAt: "2026-01-01T00:01:00Z",
      idempotencyKey: "timeline-retry",
    };
    append.mockRejectedValueOnce(new Error("timeline offline"));
    const decision = await service.createDecision(paseo, "chief", input);
    expect(decision.status).toBe("pending");
    expect(append).toHaveBeenCalledTimes(1);
    let view = await service.view("a");
    expect(
      view.attention
        .filter((item) => item.decisionId === decision.id)
        .every((item) => !item.lastNotifiedAt),
    ).toBe(true);

    vi.setSystemTime(new Date("2026-01-01T00:02:00Z"));
    append.mockRejectedValueOnce(new Error("timeline still offline"));
    view = await service.view("a");
    expect(view.decisions.find((item) => item.id === decision.id)?.status).toBe("expired");
    expect(append).toHaveBeenCalledTimes(2);
    expect(
      view.attention
        .filter((item) => item.decisionId === decision.id)
        .every((item) => !item.lastNotifiedAt),
    ).toBe(true);

    append.mockResolvedValue(undefined);
    const retried = await service.createDecision(paseo, "chief", input);
    expect(retried.id).toBe(decision.id);
    expect(retried.status).toBe("expired");
    const calls = append.mock.calls.filter(([arg]) => arg.id === decision.id);
    expect(calls.at(-1)?.[0]).toMatchObject({
      id: decision.id,
      kind: "bunny-decision",
      data: { status: "expired" },
    });
    view = await service.view("a");
    expect(
      view.attention
        .filter((item) => item.decisionId === decision.id)
        .every((item) => item.lastNotifiedAt),
    ).toBe(true);
    expect(
      view.audit
        .filter((item) => item.decisionId === decision.id)
        .map((item) => item.action)
        .filter((action) => action.startsWith("decision.")),
    ).toEqual(["decision.create", "decision.expire"]);
  } finally {
    vi.useRealTimers();
  }
});

it("publishes expiry when time crosses between the expiry check and the view read", async () => {
  const { service, paseo, space, refresh, append, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  vi.useFakeTimers();
  const realView = ledger.view.bind(ledger);
  const viewSpy = vi.spyOn(ledger, "view");
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const decision = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Race expiry",
      subject: "race expiry",
      expiresAt: "2026-01-01T00:01:00Z",
    });
    expect(append.mock.calls.filter(([arg]) => arg.id === decision.id)).toHaveLength(1);
    viewSpy.mockImplementation(async (workspaceId, onExpired) => {
      vi.setSystemTime(new Date("2026-01-01T00:02:00Z"));
      return realView(workspaceId, onExpired);
    });
    const view = await service.view("a");
    expect(view.decisions.find((item) => item.id === decision.id)?.status).toBe("expired");
    const calls = append.mock.calls.filter(([arg]) => arg.id === decision.id);
    expect(calls.at(-1)?.[0]).toMatchObject({
      id: decision.id,
      kind: "bunny-decision",
      data: { status: "expired" },
    });
    const stored = await ledger.readView("a");
    expect(
      stored.attention
        .filter((item) => item.decisionId === decision.id)
        .every((item) => item.state === "expired"),
    ).toBe(true);
    expect(
      stored.audit
        .filter((item) => item.decisionId === decision.id)
        .map((item) => item.action)
        .filter((action) => action.startsWith("decision.")),
    ).toEqual(["decision.create", "decision.expire"]);
  } finally {
    viewSpy.mockRestore();
    vi.useRealTimers();
  }
});

it("republishes a failed status update after the initial notification succeeded", async () => {
  const { service, paseo, space, refresh, append, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const decision = await service.createDecision(paseo, "chief", {
    spaceId: space.id,
    kind: "confirmation",
    title: "Republish status",
    subject: "republish status",
  });
  expect(append.mock.calls.filter(([arg]) => arg.id === decision.id)).toHaveLength(1);
  let view = await service.view("a");
  expect(view.decisions.find((item) => item.id === decision.id)?.lastPublishedStatus).toBe(
    "pending",
  );
  expect(
    view.attention
      .filter((item) => item.decisionId === decision.id)
      .every((item) => item.lastNotifiedAt),
  ).toBe(true);

  append.mockRejectedValueOnce(new Error("timeline offline"));
  const responded = await service.respondDecision(paseo, {
    workspaceId: "a",
    decisionId: decision.id,
    optionId: "approve",
    decidedBy: "user",
    source: "panel",
    idempotencyKey: "e1-approved",
  });
  expect(responded.decision.status).toBe("approved");
  expect(append.mock.calls.filter(([arg]) => arg.id === decision.id)).toHaveLength(2);
  expect((await ledger.readView("a")).decisions[0]?.lastPublishedStatus).toBe("pending");

  view = await service.view("a");
  expect(view.decisions.find((item) => item.id === decision.id)?.lastPublishedStatus).toBe(
    "approved",
  );
  const calls = append.mock.calls.filter(([arg]) => arg.id === decision.id);
  expect(calls).toHaveLength(3);
  expect(calls.at(-1)?.[0]).toMatchObject({
    id: decision.id,
    kind: "bunny-decision",
    data: { status: "approved" },
  });
  await service.view("a");
  expect(append.mock.calls.filter(([arg]) => arg.id === decision.id)).toHaveLength(3);
});

it("retries a failed automatic expiry publish on the publication timer", async () => {
  const { service, paseo, space, refresh, append, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const decision = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Auto retry",
      subject: "auto retry",
      expiresAt: "2026-01-01T00:01:00Z",
    });
    expect(append.mock.calls.filter(([arg]) => arg.id === decision.id)).toHaveLength(1);
    append.mockRejectedValueOnce(new Error("timeline offline"));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(async () => {
      const stored = await ledger.readView("a");
      expect(stored.decisions.find((item) => item.id === decision.id)).toMatchObject({
        status: "expired",
        lastPublishedStatus: "pending",
      });
    });
    expect(append.mock.calls.filter(([arg]) => arg.id === decision.id)).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(async () => {
      const stored = await ledger.readView("a");
      expect(stored.decisions.find((item) => item.id === decision.id)?.lastPublishedStatus).toBe(
        "expired",
      );
    });
    const calls = append.mock.calls.filter(([arg]) => arg.id === decision.id);
    expect(calls).toHaveLength(3);
    expect(calls.at(-1)?.[0]).toMatchObject({
      id: decision.id,
      kind: "bunny-decision",
      data: { status: "expired" },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(append.mock.calls.filter(([arg]) => arg.id === decision.id)).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

it("automatically retries the initial pending notification on the publish timer", async () => {
  const { service, paseo, space, refresh, append, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    append.mockRejectedValueOnce(new Error("timeline offline"));
    const decision = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Initial retry",
      subject: "initial retry",
    });
    expect(append.mock.calls.filter(([arg]) => arg.id === decision.id)).toHaveLength(1);
    let stored = await ledger.readView("a");
    expect(
      stored.decisions.find((item) => item.id === decision.id)?.lastPublishedStatus,
    ).toBeNull();
    expect(
      stored.attention
        .filter((item) => item.decisionId === decision.id)
        .every((item) => !item.lastNotifiedAt),
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(async () => {
      const current = await ledger.readView("a");
      expect(current.decisions.find((item) => item.id === decision.id)?.lastPublishedStatus).toBe(
        "pending",
      );
      expect(
        current.attention
          .filter((item) => item.decisionId === decision.id)
          .every((item) => item.lastNotifiedAt),
      ).toBe(true);
    });
    const calls = append.mock.calls.filter(([arg]) => arg.id === decision.id);
    expect(calls).toHaveLength(2);
    expect(calls.at(-1)?.[0]).toMatchObject({
      id: decision.id,
      kind: "bunny-decision",
      data: { status: "pending" },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(append.mock.calls.filter(([arg]) => arg.id === decision.id)).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it("backs off and stops publication retries after repeated failures", async () => {
  const { service, paseo, space, refresh, append, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const realSetImmediate = setImmediate;
  vi.useFakeTimers();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const decision = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Backoff",
      subject: "backoff",
    });
    const count = () => append.mock.calls.filter(([arg]) => arg.id === decision.id).length;
    expect(count()).toBe(1);
    append.mockRejectedValue(new Error("timeline offline"));
    await service.respondDecision(paseo, {
      workspaceId: "a",
      decisionId: decision.id,
      optionId: "approve",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "f2-backoff",
    });
    expect(count()).toBe(2);
    const expectCalls = async (expected: number) => {
      for (let index = 0; index < 100 && count() !== expected; index++) {
        await new Promise<void>((resolve) => realSetImmediate(resolve));
      }
      expect(count()).toBe(expected);
    };
    await vi.advanceTimersByTimeAsync(1_000);
    await expectCalls(3);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(count()).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    await expectCalls(4);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(count()).toBe(4);
    await vi.advanceTimersByTimeAsync(1);
    await expectCalls(5);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(count()).toBe(5);
    await vi.advanceTimersByTimeAsync(1);
    await expectCalls(6);
    await vi.advanceTimersByTimeAsync(15_999);
    expect(count()).toBe(6);
    await vi.advanceTimersByTimeAsync(1);
    await expectCalls(7);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(count()).toBe(7);
    expect(
      (await ledger.readView("a")).decisions.find((item) => item.id === decision.id)
        ?.lastPublishedStatus,
    ).toBe("pending");
  } finally {
    errorSpy.mockRestore();
    vi.useRealTimers();
  }
});

it("treats archived targets as handled instead of retrying forever", async () => {
  const { service, paseo, space, refresh, append, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const decision = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Archived target",
      subject: "archived target",
    });
    const count = () => append.mock.calls.filter(([arg]) => arg.id === decision.id).length;
    expect(count()).toBe(1);
    append.mockRejectedValue(new Error("timeline offline"));
    refresh.mockResolvedValue({ agent: { ...chief, archivedAt: "now" } });
    await service.respondDecision(paseo, {
      workspaceId: "a",
      decisionId: decision.id,
      optionId: "approve",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "f2-archived",
    });
    expect(count()).toBe(2);
    expect(
      (await ledger.readView("a")).decisions.find((item) => item.id === decision.id)
        ?.lastPublishedStatus,
    ).toBe("approved");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(count()).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it("publishes to every decision target and retries a failed child target", async () => {
  const { service, paseo, space, dispatch, refresh, append, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const task = await dispatch();
  const baseRef = paseo.agents.ref.bind(paseo.agents);
  const lastByTarget = new Map<string, { data?: { status?: string } }>();
  let failChild = true;
  const agents = paseo.agents as unknown as {
    ref: (id: string) => {
      timeline: {
        append: (input: { data?: { status?: string } }) => Promise<unknown>;
      };
      [key: string]: unknown;
    };
  };
  agents.ref = (id: string) => {
    const handle = baseRef(id) as unknown as {
      timeline: {
        append: (input: { data?: { status?: string } }) => Promise<unknown>;
      };
      [key: string]: unknown;
    };
    return {
      ...handle,
      timeline: {
        ...handle.timeline,
        append: async (input: { data?: { status?: string } }) => {
          if (id === "child" && failChild) throw new Error("child timeline offline");
          lastByTarget.set(id, input);
          return append(input);
        },
      },
    };
  };
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const decision = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      assignmentId: task.id,
      kind: "confirmation",
      title: "Every target",
      subject: "every target",
    });
    expect(lastByTarget.get("chief")?.data?.status).toBe("pending");
    expect(lastByTarget.get("child")).toBeUndefined();
    let stored = await ledger.readView("a");
    expect(
      stored.decisions.find((item) => item.id === decision.id)?.lastPublishedStatus,
    ).toBeNull();
    expect(
      stored.attention
        .filter((item) => item.decisionId === decision.id)
        .every((item) => !item.lastNotifiedAt),
    ).toBe(true);

    failChild = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(async () => {
      const current = await ledger.readView("a");
      expect(current.decisions.find((item) => item.id === decision.id)?.lastPublishedStatus).toBe(
        "pending",
      );
      expect(
        current.attention
          .filter((item) => item.decisionId === decision.id)
          .every((item) => item.lastNotifiedAt),
      ).toBe(true);
    });
    expect(lastByTarget.get("chief")?.data?.status).toBe("pending");
    expect(lastByTarget.get("child")?.data?.status).toBe("pending");

    failChild = true;
    await service.respondDecision(paseo, {
      workspaceId: "a",
      decisionId: decision.id,
      optionId: "approve",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "f3-1",
    });
    stored = await ledger.readView("a");
    expect(stored.decisions.find((item) => item.id === decision.id)?.lastPublishedStatus).toBe(
      "pending",
    );
    expect(lastByTarget.get("chief")?.data?.status).toBe("approved");
    expect(lastByTarget.get("child")?.data?.status).toBe("pending");

    failChild = false;
    const view = await service.view("a");
    expect(view.decisions.find((item) => item.id === decision.id)?.lastPublishedStatus).toBe(
      "approved",
    );
    expect(lastByTarget.get("chief")?.data?.status).toBe("approved");
    expect(lastByTarget.get("child")?.data?.status).toBe("approved");
    const calls = append.mock.calls.filter(([arg]) => arg.id === decision.id);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(append.mock.calls.filter(([arg]) => arg.id === decision.id)).toHaveLength(calls.length);
  } finally {
    vi.useRealTimers();
  }
});

it("retries transient append errors instead of treating active targets as archived", async () => {
  const { service, paseo, space, refresh, append, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  vi.useFakeTimers();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    for (const [title, message] of [
      ["Service unavailable", "Service unavailable"],
      ["Not found", "not found"],
    ] as const) {
      const decision = await service.createDecision(paseo, "chief", {
        spaceId: space.id,
        kind: "confirmation",
        title,
        subject: title,
      });
      const count = () => append.mock.calls.filter(([arg]) => arg.id === decision.id).length;
      expect(count()).toBe(1);
      append.mockRejectedValueOnce(new Error(message));
      await service.respondDecision(paseo, {
        workspaceId: "a",
        decisionId: decision.id,
        optionId: "approve",
        decidedBy: "user",
        source: "panel",
        idempotencyKey: `g1-${title}`,
      });
      expect(count()).toBe(2);
      expect(
        (await ledger.readView("a")).decisions.find((item) => item.id === decision.id)
          ?.lastPublishedStatus,
      ).toBe("pending");
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(async () => {
        const stored = await ledger.readView("a");
        expect(stored.decisions.find((item) => item.id === decision.id)?.lastPublishedStatus).toBe(
          "approved",
        );
      });
      expect(count()).toBe(3);
    }
  } finally {
    errorSpy.mockRestore();
    vi.useRealTimers();
  }
});

it("keeps publication retry budgets isolated per decision", async () => {
  const { service, paseo, space, refresh, append, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const realSetImmediate = setImmediate;
  vi.useFakeTimers();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const first = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Budget A",
      subject: "budget a",
    });
    const second = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Budget B",
      subject: "budget b",
    });
    const count = (id: string) => append.mock.calls.filter(([arg]) => arg.id === id).length;
    const flush = async () => {
      for (let index = 0; index < 20; index++) {
        await new Promise<void>((resolve) => realSetImmediate(resolve));
      }
    };
    append.mockRejectedValue(new Error("timeline offline"));
    await service.respondDecision(paseo, {
      workspaceId: "a",
      decisionId: first.id,
      optionId: "approve",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "g2-a",
    });
    let expected = 2;
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await flush();
      expected += 1;
      expect(count(first.id)).toBe(expected);
    }
    expect(count(first.id)).toBe(7);
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(count(first.id)).toBe(7);

    await service.respondDecision(paseo, {
      workspaceId: "a",
      decisionId: second.id,
      optionId: "approve",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "g2-b",
    });
    expect(count(second.id)).toBe(2);
    append.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(999);
    await flush();
    expect(count(second.id)).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(count(second.id)).toBe(3);
    expect(
      (await ledger.readView("a")).decisions.find((item) => item.id === second.id)
        ?.lastPublishedStatus,
    ).toBe("approved");
  } finally {
    errorSpy.mockRestore();
    vi.useRealTimers();
  }
});

it("does not reset another decision's retry backoff when one decision publishes", async () => {
  const { service, paseo, space, refresh, append, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const realSetImmediate = setImmediate;
  vi.useFakeTimers();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const first = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Backoff A",
      subject: "backoff a",
    });
    const second = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Backoff B",
      subject: "backoff b",
    });
    const count = (id: string) => append.mock.calls.filter(([arg]) => arg.id === id).length;
    const flush = async () => {
      for (let index = 0; index < 20; index++) {
        await new Promise<void>((resolve) => realSetImmediate(resolve));
      }
    };
    let failFirst = true;
    let failSecond = true;
    append.mockImplementation(async (input: { id?: string }) => {
      if (failFirst && input.id === first.id) throw new Error("first offline");
      if (failSecond && input.id === second.id) throw new Error("second offline");
    });
    await service.respondDecision(paseo, {
      workspaceId: "a",
      decisionId: first.id,
      optionId: "approve",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "g2-backoff-a",
    });
    await service.respondDecision(paseo, {
      workspaceId: "a",
      decisionId: second.id,
      optionId: "approve",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "g2-backoff-b",
    });
    expect(count(first.id)).toBe(2);
    expect(count(second.id)).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(count(first.id)).toBe(3);
    expect(count(second.id)).toBe(3);

    failFirst = false;
    await service.view("a");
    expect(
      (await ledger.readView("a")).decisions.find((item) => item.id === first.id)
        ?.lastPublishedStatus,
    ).toBe("approved");
    const afterViewSecond = count(second.id);
    expect(afterViewSecond).toBe(4);
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(count(second.id)).toBe(4);
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(count(second.id)).toBe(5);
    await vi.advanceTimersByTimeAsync(3_999);
    await flush();
    expect(count(second.id)).toBe(5);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(count(second.id)).toBe(6);
  } finally {
    errorSpy.mockRestore();
    vi.useRealTimers();
  }
});

it("caps long decision expiry timers and still expires at the deadline", async () => {
  const { service, paseo, space, refresh, append, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  vi.useFakeTimers();
  const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const decision = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Long expiry",
      subject: "long expiry",
      expiresAt,
    });
    expect(decision.status).toBe("pending");
    const delays = setTimeoutSpy.mock.calls
      .map((call) => call[1])
      .filter((delay): delay is number => typeof delay === "number");
    expect(delays.every((delay) => delay <= 2_147_483_647)).toBe(true);
    expect(delays).toContain(2_147_483_647);
    expect(append.mock.calls.filter(([arg]) => arg.id === decision.id)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_147_483_647);
    expect(
      (await service.view("a")).decisions.find((item) => item.id === decision.id)?.status,
    ).toBe("pending");
    expect(append.mock.calls.filter(([arg]) => arg.id === decision.id)).toHaveLength(1);
    const remaining = Date.parse(expiresAt) - Date.now();
    expect(remaining).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(remaining + 1);
    await vi.waitFor(async () => {
      const stored = await ledger.readView("a");
      expect(stored.decisions.find((item) => item.id === decision.id)).toMatchObject({
        status: "expired",
        lastPublishedStatus: "expired",
      });
    });
    const view = await service.view("a");
    expect(view.decisions.find((item) => item.id === decision.id)?.status).toBe("expired");
    const calls = append.mock.calls.filter(([arg]) => arg.id === decision.id);
    expect(calls.at(-1)?.[0]).toMatchObject({
      id: decision.id,
      kind: "bunny-decision",
      data: { status: "expired" },
    });
  } finally {
    setTimeoutSpy.mockRestore();
    vi.useRealTimers();
  }
});

it("publishes expired decision timelines when service reads trigger expiry", async () => {
  const { service, paseo, space, dispatch, refresh, append, ledger } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const task = await dispatch();
    const make = (title: string, expiresAt: string, withTask = true) =>
      service.createDecision(paseo, "chief", {
        spaceId: space.id,
        ...(withTask ? { assignmentId: task.id } : {}),
        kind: "confirmation",
        title,
        subject: title,
        expiresAt,
      });
    const assertExpiredTimeline = (id: string) => {
      const calls = append.mock.calls.filter(([arg]) => arg.id === id);
      expect(calls.at(-1)?.[0]).toMatchObject({
        id,
        kind: "bunny-decision",
        data: { status: "expired" },
      });
    };

    const bindingExpired = await make("Binding expiry", "2026-01-01T00:01:00Z");
    vi.setSystemTime(new Date("2026-01-01T00:02:00Z"));
    await make("After binding expiry", "2026-01-01T00:05:00Z");
    assertExpiredTimeline(bindingExpired.id);
    let view = await ledger.view("a");
    expect(view.decisions.find((item) => item.id === bindingExpired.id)?.status).toBe("expired");
    expect(
      view.attention
        .filter((item) => item.decisionId === bindingExpired.id)
        .every((item) => item.state === "expired"),
    ).toBe(true);
    expect(
      view.audit
        .filter((item) => item.decisionId === bindingExpired.id)
        .map((item) => item.action)
        .filter((action) => action.startsWith("decision.")),
    ).toEqual(["decision.create", "decision.expire"]);

    const notifyExpired = await make("Notify expiry", "2026-01-01T00:03:00Z", false);
    vi.setSystemTime(new Date("2026-01-01T00:04:00Z"));
    await make("After notify expiry", "2026-01-01T00:08:00Z", false);
    assertExpiredTimeline(notifyExpired.id);

    const contextExpired = await make("Context expiry", "2026-01-01T00:05:00Z");
    vi.setSystemTime(new Date("2026-01-01T00:06:00Z"));
    await service.readContext(paseo, "a", space.id);
    assertExpiredTimeline(contextExpired.id);

    const failedTask = await dispatch();
    await ledger.finish(failedTask.id, "failed", "boom");
    const retryExpired = await make("Retry expiry", "2026-01-01T00:07:00Z");
    vi.setSystemTime(new Date("2026-01-01T00:08:00Z"));
    await service.retry(paseo, {
      workspaceId: "a",
      agentId: "chief",
      assignmentId: failedTask.id,
    });
    assertExpiredTimeline(retryExpired.id);

    Object.assign(paseo, {
      providers: {
        listModels: async () => ({ models: [{ id: "model-x", isSelectable: true }] }),
      },
    });
    const modelExpired = await make("Model expiry", "2026-01-01T00:09:00Z");
    vi.setSystemTime(new Date("2026-01-01T00:10:00Z"));
    await service.setWorkerModel("a", space.id, { model: "model-x" }, "/a", "codex", paseo);
    assertExpiredTimeline(modelExpired.id);
    view = await service.view("a");
    expect(view.decisions.find((item) => item.id === modelExpired.id)?.status).toBe("expired");
  } finally {
    vi.useRealTimers();
  }
});

it("returns expired state when a decision is created already due", async () => {
  const { service, paseo, space, refresh, append } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const created = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Already due",
      subject: "already due",
      expiresAt: "2026-01-01T00:00:00.000Z",
    });
    expect(created.status).toBe("expired");
    const createdCall = append.mock.calls.findLast(([arg]) => arg.id === created.id);
    expect(createdCall?.[0]).toMatchObject({
      id: created.id,
      kind: "bunny-decision",
      data: { status: "expired" },
    });
    const view = await service.view("a");
    expect(view.decisions.find((item) => item.id === created.id)?.status).toBe("expired");
    expect(
      view.attention
        .filter((item) => item.decisionId === created.id)
        .every((item) => item.state === "expired"),
    ).toBe(true);
    expect(
      view.attention
        .filter((item) => item.decisionId === created.id)
        .every((item) => item.lastNotifiedAt),
    ).toBe(true);
    expect(
      view.audit
        .filter((item) => item.decisionId === created.id)
        .map((item) => item.action)
        .filter((action) => action.startsWith("decision.")),
    ).toEqual(["decision.create", "decision.expire"]);

    const provider = await service.createDecisionFromProvider(paseo, "chief", {
      spaceId: space.id,
      providerRequestId: "past-provider",
      kind: "command",
      command: "echo hi",
      expiresAt: "2026-01-01T00:00:00.000Z",
    });
    expect(provider.status).toBe("expired");
    const providerCall = append.mock.calls.findLast(([arg]) => arg.id === provider.id);
    expect(providerCall?.[0]).toMatchObject({
      id: provider.id,
      kind: "bunny-decision",
      data: { status: "expired" },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("expires due decisions through view and fleet with timeline updates", async () => {
  const { service, paseo, space, refresh, append } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const viewExpired = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      kind: "confirmation",
      title: "View expiry",
      subject: "view expiry",
      expiresAt: "2026-01-01T00:01:00Z",
    });
    vi.setSystemTime(new Date("2026-01-01T00:02:00Z"));
    const view = await service.view("a");
    expect(view.decisions.find((item) => item.id === viewExpired.id)?.status).toBe("expired");
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        id: viewExpired.id,
        data: expect.objectContaining({ status: "expired" }),
      }),
    );

    const fleetExpired = await service.createDecision(paseo, "chief", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Fleet expiry",
      subject: "fleet expiry",
      expiresAt: "2026-01-01T00:03:00Z",
    });
    vi.setSystemTime(new Date("2026-01-01T00:04:00Z"));
    const fleet = await service.fleet(paseo);
    expect(
      fleet.workspaces
        .find((item) => item.id === "a")
        ?.decisions.find((item) => item.id === fleetExpired.id)?.status,
    ).toBe("expired");
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        id: fleetExpired.id,
        data: expect.objectContaining({ status: "expired" }),
      }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("keeps oversized decision timeline payloads under 64KB", async () => {
  const { service, paseo, space, refresh, append } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const options = Array.from({ length: 20 }, (_, index) => ({
    id: `opt-${index}`,
    kind: "approve",
    label: `L${index}`.padEnd(500, "x"),
    scopePreview: "S".repeat(4000),
  }));
  const decision = await service.createDecision(paseo, "chief", {
    spaceId: space.id,
    kind: "permission",
    title: "T".repeat(500),
    summary: "M".repeat(8000),
    subject: "shell",
    args: { command: "deploy" },
    risk: {
      level: "critical",
      reasons: Array.from({ length: 20 }, () => "R".repeat(1000)),
      source: "rule",
    },
    options,
    idempotencyKey: "huge-1",
  });
  const call = append.mock.calls.find(([arg]) => arg.id === decision.id);
  expect(call).toBeDefined();
  expect(Buffer.byteLength(JSON.stringify(call![0].data), "utf8")).toBeLessThan(64 * 1024);
  const view = await service.view("a");
  expect(
    view.attention
      .filter((item) => item.decisionId === decision.id)
      .every((item) => item.lastNotifiedAt),
  ).toBe(true);
  expect(view.decisions[0]?.options).toHaveLength(20);
});

it("passes expire idempotency keys through the service", async () => {
  const { service, paseo, space, refresh } = await setup();
  const chief = {
    id: "chief",
    workspaceId: "a",
    provider: "codex",
    model: "m",
    labels: {},
    metadata: {},
  };
  refresh.mockResolvedValue({ agent: chief });
  const decision = await service.createDecision(paseo, "chief", {
    spaceId: space.id,
    kind: "confirmation",
    title: "Expire service",
    subject: "expire service",
  });
  const input = {
    workspaceId: "a",
    decisionId: decision.id,
    actor: "user",
    source: "panel",
    idempotencyKey: "svc-expire",
  };
  expect(await service.expireDecision(paseo, input)).toMatchObject({
    outcome: "closed",
    applied: true,
    decision: { status: "expired" },
  });
  expect(await service.expireDecision(paseo, input)).toMatchObject({
    outcome: "closed",
    applied: false,
    decision: { status: "expired" },
  });
  expect(
    await service.expireDecision(paseo, { ...input, idempotencyKey: "svc-expire-other" }),
  ).toMatchObject({ outcome: "already_closed", applied: false });
});
