import { evaluateAutoApproval, submitAutoApproval } from "./model-approval.js";
import { workflowExample } from "./workflow-example.fixture.js";
import { retryFailures } from "../../test/retry-failures.fixture.js";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import pino from "pino";
import { execCommand, type AgentToolDefinition } from "@getpaseo/plugin/server";
import contribute from "../index.server.js";
import { afterEach, expect, onTestFailed, test, vi } from "vitest";
import {
  approve as approveRpc,
  answerInput,
  inspect as inspectRpc,
  observeRun,
  openWorkflow,
  result,
  type Run,
  type RunOptions,
} from "../shared/contracts.js";
import { approvalNumber, legacyDecision, convertInput, parseDecision } from "../shared/approval.js";
import {
  findWorkflowNode,
  parseWorkflowSource,
  workflowDefinition,
  workflowSource,
  type ApprovalField,
  type ExecutionNode,
  type WorkflowDefinition,
} from "../shared/workflow-definition.js";
import type { Execution } from "./execution.js";
import { Orchestration } from "./runner.js";
import { publishWorkflowVersion, readWorkflowVersion } from "./workflow-version.js";
import { resolveWorkflowTarget } from "./workflow-target.js";
import {
  DraftSnapshotJournalStore,
  draftSnapshotTarget,
  publishApprovedSnapshot,
  saveApprovedDraftSnapshot,
} from "./draft-snapshot.js";
import {
  ACP_MODEL_CONFIG_ERROR,
  ACP_PROBE_PROMPT,
  AcpRecoveryController,
  reconcileAcpRound,
  validateAcpProbeResponse,
  type AcpRecoveryEntry,
  type AcpSessionAdapter,
} from "./acp-recovery.js";
import {
  OptimizationStore,
  buildPromptContext,
  maxPromptContextChars,
  resolveWorkflowKey,
} from "./optimization-store.js";
import { StructuredWorkflow } from "./structured-workflow.js";
import { WorkflowStore } from "./workflow-store.js";
import { scriptDigest, workflowFiles, readWorkflowSourceFile } from "./workflow.js";
import { checkWorkerTarget, workerConfig } from "./worker-config.js";
import { runWorkflowPreflight } from "./preflight.js";
import { VerificationExecutor } from "./verification.js";
import { classifyVerificationEvidence } from "../shared/verification.js";

vi.mock("node:fs/promises", { spy: true });
vi.mock("node:fs", { spy: true });
vi.mock("node:timers/promises", { spy: true });

const roots: string[] = [];

async function directory() {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-structured-"));
  roots.push(root);
  return root;
}

async function bunnyFixedFixture() {
  const root = await realpath(await directory());
  const home = path.join(root, "data");
  const workspace = path.join(root, "matter");
  const other = path.join(root, "chief");
  await Promise.all([mkdir(workspace), mkdir(other)]);
  const source = path.join(workspace, "workflow.py");
  await writeFile(source, 'print("from the matter")');
  await writeFile(path.join(other, "workflow.py"), 'print("from the chief")');
  const info = await lstat(workspace, { bigint: true });
  const runId = randomUUID();
  const request = {
    runId,
    workspaceId: "matter",
    directory: workspace,
    identity: `${info.dev}:${info.ino}`,
    path: "workflow.py",
    brief: "Run the matter workflow",
  };
  const parent = {
    id: randomUUID(),
    workspaceId: "matter",
    cwd: workspace,
    metadata: { "bunny.workflowRequest": request } as Record<string, unknown>,
  };
  let mounted = workspace;
  const receipts: unknown[] = [];
  const missed: unknown[] = [];
  let failRefreshStatus: string | undefined;
  let failedRefreshes = 0;
  let remainingRefreshFailures = 0;
  let resolveTerminal!: (value: unknown) => void;
  const terminalReceipt = new Promise<unknown>((resolve) => {
    resolveTerminal = resolve;
  });
  let failStatus: string | undefined;
  const send = vi.fn(async () => {});
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => {
          if (
            failRefreshStatus &&
            (await new WorkflowStore(home).load(runId))?.run.status === failRefreshStatus
          ) {
            remainingRefreshFailures -= 1;
            if (remainingRefreshFailures === 0) failRefreshStatus = undefined;
            failedRefreshes += 1;
            throw new Error("Injected owner refresh failure");
          }
          return { agent: parent };
        },
        timeline: { refetch: async () => ({ entries: [] }) },
        setMetadata: async (patch: Record<string, unknown>) => {
          const receipt = patch["bunny.workflowReceipt"] as { status?: string };
          if (failStatus && receipt?.status === failStatus) {
            failStatus = undefined;
            missed.push(receipt);
            throw new Error("Injected receipt write failure");
          }
          Object.assign(parent.metadata, patch);
          receipts.push(patch["bunny.workflowReceipt"]);
          if (["done", "failed", "canceled"].includes(receipt?.status ?? ""))
            resolveTerminal(receipt);
        },
        send,
      }),
    },
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => ({ id, workspaceDirectory: id === "matter" ? mounted : other }),
      }),
    },
  } as unknown as PaseoApi;
  return {
    home,
    parent,
    request,
    paseo,
    source,
    other,
    receipts,
    missed,
    terminalReceipt,
    failNextTerminalRefresh: (status: string, count = 1) => {
      failRefreshStatus = status;
      remainingRefreshFailures = count;
    },
    failedRefreshes: () => failedRefreshes,
    failNextReceipt: (status: string) => {
      failStatus = status;
    },
    send,
    move: () => {
      mounted = other;
    },
  };
}

test("Bunny 事项固定工作流 opens the matter source once and restores the same pending approval", async () => {
  const { home, parent, request, paseo, source, receipts, missed, failNextReceipt } =
    await bunnyFixedFixture();
  const first = new Orchestration(home);
  try {
    await Promise.all([
      first.acceptBunnyRequest(parent.id, paseo),
      first.acceptBunnyRequest(parent.id, paseo),
    ]);
    const review = first.inspect(parent.id);
    expect(review, review?.error).toMatchObject({
      id: request.runId,
      status: "approval",
      script: 'print("from the matter")',
    });
    expect((await new WorkflowStore(home).records()).map(({ run }) => run.id)).toEqual([
      request.runId,
    ]);
  } finally {
    await first.dispose();
  }
  const resumed = new Orchestration(home);
  try {
    await resumed.acceptBunnyRequest(parent.id, paseo);
    const old = resumed.inspect(parent.id)!;
    await writeFile(source, 'print("changed on disk")');
    await expect(resumed.approve(parent.id, old.id, old.digest)).rejects.toThrow(
      "bound workflow changed",
    );
    expect(resumed.inspect(parent.id)).toMatchObject({
      id: old.id,
      status: "approval",
      script: 'print("changed on disk")',
    });
    await expect(resumed.approve(parent.id, old.id, old.digest)).rejects.toThrow("current script");
    failNextReceipt("canceled");
    await resumed.cancel(parent.id, old.id);
    await vi.waitFor(() =>
      expect(receipts.at(-1)).toMatchObject({
        requestId: request.runId,
        runId: request.runId,
        status: "canceled",
      }),
    );
    expect(missed).toEqual([receipts.at(-1)]);
  } finally {
    await resumed.dispose();
  }
});

test("Bunny 事项固定工作流 rejects a changed workspace before creating a run", async () => {
  const { home, parent, request, paseo, move, receipts } = await bunnyFixedFixture();
  move();
  const runner = new Orchestration(home);
  try {
    await runner.acceptBunnyRequest(parent.id, paseo);
    expect(await new WorkflowStore(home).records()).toEqual([]);
    expect(receipts).toEqual([
      { requestId: request.runId, status: "failed", error: expect.any(String) },
    ]);
  } finally {
    await runner.dispose();
  }
});

test.each([
  { script: 'print("real output")', status: "done" },
  { script: 'raise RuntimeError("fixture failure")', status: "failed" },
])(
  "Bunny 事项固定工作流 publishes the actual $status result of the approved script",
  async ({ script, status }) => {
    const {
      home,
      parent,
      request,
      paseo,
      source,
      receipts,
      missed,
      failNextReceipt,
      failNextTerminalRefresh,
      failedRefreshes,
      terminalReceipt,
      send,
    } = await bunnyFixedFixture();
    const executionMarker = path.join(path.dirname(source), "executed-once");
    await writeFile(
      source,
      [
        "from pathlib import Path",
        "with Path('executed-once').open('x') as marker: marker.write('one execution')",
        script,
      ].join("\n"),
    );
    const runner = new Orchestration(home);
    try {
      await runner.acceptBunnyRequest(parent.id, paseo);
      const run = runner.inspect(parent.id)!;
      expect(run.status).toBe("approval");
      expect(send).not.toHaveBeenCalled();
      failNextReceipt(status);
      const refreshFailures = status === "done" ? 4 : 1;
      failNextTerminalRefresh(status, refreshFailures);
      await runner.approve(parent.id, run.id, run.digest, { autoOptimize: false });
      expect(await terminalReceipt).toMatchObject({
        requestId: request.runId,
        runId: request.runId,
        status,
      });
      expect(receipts).toEqual(
        expect.arrayContaining([expect.objectContaining({ status: "running" })]),
      );
      expect(failedRefreshes()).toBe(refreshFailures);
      expect(
        receipts.filter((receipt) => (receipt as { status?: string })?.status === status),
      ).toHaveLength(1);
      expect(missed).toEqual([receipts.at(-1)]);
      expect((await new WorkflowStore(home).load(run.id))?.run.status).toBe(status);
      if (status === "failed") await checkPendingBunnyReceiptAfterRetry();
      expect(await readFile(executionMarker, "utf8")).toBe("one execution");
    } finally {
      await runner.dispose();
    }
  },
);

async function checkPendingBunnyReceiptAfterRetry() {
  const fixture = await bunnyFixedFixture();
  const { home, parent, request, paseo, receipts, missed, terminalReceipt, send } = fixture;
  const store = new WorkflowStore(home);
  const worker = {
    id: randomUUID(),
    cwd: parent.cwd,
    workspaceId: parent.workspaceId,
    status: "closed",
  };
  const run = agentRun(worker.id, "read-only");
  run.id = request.runId;
  run.status = "failed";
  run.error = "The agent failed before finishing its task.";
  run.sharedDirectory = await store.createSharedDirectory(run.id);
  const step = run.execution!.find((node) => node.kind === "agent-turn")!;
  Object.assign(step, { status: "failed", attempt: 1, error: run.error });
  run.target = (await resolveWorkflowTarget(paseo, parent)).target;
  await store.save(parent.id, run);
  const startTurn = vi.fn(async () => "retry-turn");
  const workerHandle = {
    id: worker.id,
    refresh: async () => ({ agent: worker }),
    startTurn,
    waitForFinish: async () => ({ status: "idle", lastMessage: "Finished" }),
    closeSession: async () => {},
  };
  const refreshEntered = Promise.withResolvers<void>();
  const releaseRefresh = Promise.withResolvers<void>();
  let holdRefresh = false;
  const owner = paseo.agents.ref(parent.id);
  const client = {
    ...paseo,
    agents: {
      ref: (id: string) =>
        id === worker.id
          ? workerHandle
          : {
              ...owner,
              refresh: async () => {
                if (holdRefresh) {
                  holdRefresh = false;
                  refreshEntered.resolve();
                  await releaseRefresh.promise;
                }
                return owner.refresh();
              },
            },
    },
  } as unknown as PaseoApi;
  const runner = new Orchestration(home);
  const scheduled = Promise.withResolvers<() => void>();
  const realTimeout = globalThis.setTimeout;
  let held: ReturnType<typeof setTimeout> | undefined;
  const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, timeoutMs, ...args) => {
    if (timeoutMs !== 100 || held) return realTimeout(fn, timeoutMs, ...args);
    held = realTimeout(() => {}, 30_000);
    scheduled.resolve(() => fn(...args));
    return held;
  });
  try {
    fixture.failNextReceipt("failed");
    await runner.acceptBunnyRequest(parent.id, client);
    const release = await scheduled.promise;
    expect(missed).toMatchObject([{ runId: run.id, status: "failed" }]);
    holdRefresh = true;
    release();
    await refreshEntered.promise;
    expect((await store.load(run.id))?.run.status).toBe("failed");
    await runner.retryWithAi(parent.id, run.id, { skipDiagnosis: true });
    await expect.poll(async () => (await store.load(run.id))?.run.status).toBe("done");
    expect(receipts).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "done" })]),
    );
    releaseRefresh.resolve();
    expect(await terminalReceipt).toMatchObject({ runId: run.id, status: "done", retryAttempt: 1 });
    expect(receipts).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "failed" })]),
    );
    expect(
      receipts.filter((receipt) => (receipt as { status?: string })?.status === "done"),
    ).toHaveLength(1);
    expect(startTurn).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  } finally {
    releaseRefresh.resolve();
    timer.mockRestore();
    if (held) clearTimeout(held);
    await runner.dispose();
  }
}

// Persist the launch directory in synthetic snapshots that exercise restoration.
async function saveBoundWorkflow(
  store: WorkflowStore,
  parent: { id: string; cwd: string },
  run: Run,
) {
  run.target ??= (
    await resolveWorkflowTarget({} as PaseoApi, {
      cwd: parent.cwd,
      workspaceId: null,
    })
  ).target;
  await store.save(parent.id, run);
}

async function holdRunWrite(runId: string, status: Run["status"]) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const writes: Run["status"][] = [];
  const { rename: original } =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const mock = vi.mocked(rename).mockImplementation(async (from, to) => {
    if (String(to).endsWith(path.join(runId, "run.json"))) {
      const snapshot = JSON.parse(await readFile(from, "utf8")) as { run: Run };
      if (snapshot.run.status === status) {
        started.resolve();
        await release.promise;
      }
      await original(from, to);
      writes.push(snapshot.run.status);
      return;
    }
    await original(from, to);
  });
  return {
    started: started.promise,
    release: release.resolve,
    writes,
    restore: () => mock.mockRestore(),
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("workflow write workers choose Qoder's reported Bypass Permissions mode", async () => {
  const parent = {
    provider: "qoder",
    cwd: "/workspace",
    model: "auto",
    currentModeId: "default",
    options: { auto_accept: false },
  } as PaseoAgent;
  const listModes = vi.fn(async () => ({
    modes: [
      { id: "default", label: "Default" },
      { id: "auto", label: "Auto" },
      { id: "dont_ask", label: "Don't Ask" },
      { id: "bypass_permissions", label: "Bypass Permissions" },
    ],
  }));
  const paseo = { providers: { listModes } } as unknown as PaseoApi;

  await expect(workerConfig(paseo, parent, undefined, true)).resolves.toMatchObject({
    provider: "qoder/auto",
    modeId: "bypass_permissions",
  });
  expect(listModes).toHaveBeenCalledWith("qoder", { cwd: parent.cwd });
  await expect(workerConfig(paseo, parent)).resolves.toMatchObject({ modeId: "default" });
});

test("workflow write workers enable Auto Accept when an ACP provider exposes the control alone", async () => {
  const parent = {
    provider: "acp-worker",
    cwd: "/workspace",
    model: "auto",
    currentModeId: "default",
    options: { auto_accept: false },
  } as PaseoAgent;
  const paseo = {
    providers: {
      listModes: async () => ({ modes: [{ id: "default", label: "Default" }] }),
      listControls: async () => ({ controls: [{ type: "toggle", key: "auto_accept" }] }),
    },
  } as unknown as PaseoApi;

  await expect(workerConfig(paseo, parent, undefined, true)).resolves.toMatchObject({
    modeId: "default",
    options: { auto_accept: true },
  });
});

test("workflow Codex workers override inherited approvals while respecting read-only nodes", async () => {
  const parent = {
    provider: "codex",
    cwd: "/workspace",
    model: "gpt-5.4",
    currentModeId: "auto",
    options: { approval_policy: "on-request", sandbox_mode: "workspace-write", fast_mode: true },
  } as PaseoAgent;
  const paseo = {} as PaseoApi;

  await expect(workerConfig(paseo, parent, undefined, true)).resolves.toMatchObject({
    modeId: "full-access",
    options: { approval_policy: "never", sandbox_mode: "danger-full-access", fast_mode: true },
  });
  await expect(
    workerConfig(paseo, parent, { key: "review", readOnly: true }, true),
  ).resolves.toMatchObject({
    modeId: undefined,
    options: { approval_policy: "never", sandbox_mode: "read-only", fast_mode: true },
  });
});

test("only Codex workflow workers preapprove the three Paseo workflow tools", async () => {
  const parent = {
    provider: "codex",
    cwd: "/workspace",
    model: "gpt-5.4",
    options: { approval_policy: "on-request", sandbox_mode: "workspace-write" },
  } as PaseoAgent;
  const paseo = {
    providers: { listModels: async () => ({ models: [{ id: "gpt-5.4" }] }) },
  } as unknown as PaseoApi;
  const expected = {
    preapproved: [
      { kind: "mcp", server: "paseo", tool: "workflow_finish" },
      { kind: "mcp", server: "paseo", tool: "workflow_read_artifact" },
      { kind: "mcp", server: "paseo", tool: "workflow_write_artifact" },
    ],
  };
  const selection = { key: "review", structured: true, readOnly: true };
  const reader = await workerConfig(paseo, parent, selection, true);
  expect(reader.toolPolicy).toEqual(expected);
  expect(reader.options).toEqual({ approval_policy: "never", sandbox_mode: "read-only" });
  const writer = await workerConfig(paseo, parent, { ...selection, readOnly: false }, true);
  expect(writer.toolPolicy).toEqual(expected);
  expect((await workerConfig(paseo, parent, undefined, true)).toolPolicy).toEqual(expected);
  expect((await workerConfig(paseo, parent)).toolPolicy).toBeUndefined();
  const other = await workerConfig(paseo, parent, { ...selection, provider: "pi" }, true);
  expect(other.toolPolicy).toBeUndefined();
});

test("round-trips typed nodes and their configuration without accepting free-form Python", () => {
  const definition: WorkflowDefinition = {
    version: 1,
    nodes: [
      {
        id: "agent",
        label: "Pi",
        kind: "create-agent",
        access: "write",
        provider: "pi",
        thinking: "off",
      },
      {
        id: "turn",
        label: "Run",
        kind: "agent-turn",
        agent: "agent",
        prompt: 'Say """hello""" and write \\n.',
      },
    ],
  };
  expect(parseWorkflowSource(workflowSource(definition))).toEqual(definition);
  expect(parseWorkflowSource("await agent('review', {'type': 'string'})")).toBeUndefined();
  expect(() =>
    parseWorkflowSource(
      workflowSource({
        ...definition,
        nodes: [...definition.nodes, definition.nodes[0]!],
      }),
    ),
  ).toThrow("Duplicate or reserved node ID");
});

test("separate runs contend for one workspace, while the recorded writer can recover its lock", async () => {
  const root = await directory();
  const first = new WorkflowStore(root);
  const second = new WorkflowStore(root);
  const other = await directory();
  const outcomes = await Promise.all([
    first.acquire(root, "first"),
    second.acquire(root, "second"),
  ]);
  expect(outcomes.filter(Boolean)).toHaveLength(1);
  const [winner, waiting] = outcomes[0] ? ["first", "second"] : ["second", "first"];
  expect(await second.acquire(root, winner!)).toBe(true);
  expect(await first.acquire(other, waiting!)).toBe(true);
  await second.release(root, waiting!);
  expect(await first.acquire(root, waiting!)).toBe(false);
  await first.release(root, winner!);
  expect(await second.acquire(root, waiting!)).toBe(true);
});

test("shared artifact operations stay inside the run directory", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const id = randomUUID();
  const shared = await store.createSharedDirectory(id);
  const outside = path.join(root, "outside.txt");
  await writeFile(outside, "preserved");
  await symlink(outside, path.join(shared, "alias.txt"));
  await expect(store.read(id, "alias.txt")).rejects.toThrow();
  await expect(store.write(id, "../outside.txt", "overwrite")).rejects.toThrow();
  await store.write(id, "notes/result.json", '{"done":true}');
  expect(await store.list(id)).toEqual(["notes/result.json"]);
  expect(await store.read(id, "notes/result.json")).toBe('{"done":true}');
  await store.deleteSharedDirectory(id);
  await store.deleteSharedDirectory(id);
  expect(await store.list(id)).toBeUndefined();
  await expect(store.write(id, "notes/result.json", "late write")).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readFile(outside, "utf8")).toBe("preserved");
});

test("shared directory cleanup rejects a redirected run directory", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const id = randomUUID();
  const other = randomUUID();
  await store.createSharedDirectory(id);
  await store.createSharedDirectory(other);
  await store.write(other, "results.txt", "other run");
  const runDir = path.join(root, "runs", id);
  await rename(runDir, runDir + ".backup");
  await symlink(path.join(root, "runs", other), runDir, "junction");
  await expect(store.deleteSharedDirectory(id)).rejects.toThrow(
    "Invalid workflow shared directory",
  );
  expect(await store.read(other, "results.txt")).toBe("other run");
});

test("an interrupted shared directory cleanup can resume from staging", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const id = randomUUID();
  await store.createSharedDirectory(id);
  await store.write(id, "results.txt", "completed work");
  const { rm: original } =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const remove = vi.mocked(rm).mockImplementation(async (target, options) => {
    if (options?.recursive && String(target).includes(id)) throw new Error("Test interruption");
    return original(target, options);
  });
  try {
    await expect(store.deleteSharedDirectory(id)).rejects.toThrow("Test interruption");
  } finally {
    remove.mockRestore();
  }

  const restarted = new WorkflowStore(root);
  expect(await restarted.sharedDirectoryStatus(id)).toBe("deleting");
  await restarted.deleteSharedDirectory(id);
  expect(await restarted.sharedDirectoryStatus(id)).toBe("missing");
});

test("cleanup preserves staged files when the moved directory has a different identity", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const id = randomUUID();
  const shared = await store.createSharedDirectory(id);
  await store.write(id, "result.txt", "requested run");
  const replacement = await mkdtemp(path.join(root, "replacement-"));
  await writeFile(path.join(replacement, "result.txt"), "different directory");
  const { rename: original } =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let staged = "";
  const move = vi.mocked(rename).mockImplementation(async (from, to) => {
    if (String(from) === shared) {
      staged = String(to);
      await original(replacement, to);
      return;
    }
    await original(from, to);
  });
  try {
    await expect(store.deleteSharedDirectory(id)).rejects.toThrow("Files are preserved");
  } finally {
    move.mockRestore();
  }

  await expect(store.deleteSharedDirectory(id)).rejects.toThrow("Files are preserved");
  expect(await store.read(id, "result.txt")).toBe("requested run");
  expect(await readFile(path.join(staged, "result.txt"), "utf8")).toBe("different directory");
});

test("creating and editing an artifact never silently replaces a different version", async () => {
  const store = new WorkflowStore(await directory());
  const id = randomUUID();
  await store.createSharedDirectory(id);
  await store.write(id, "note.md", "original", null);
  const { revision } = await store.readVersioned(id, "note.md");
  await expect(store.write(id, "note.md", "duplicate draft", null)).rejects.toThrow(
    "already exists",
  );
  const edits = await Promise.allSettled([
    store.write(id, "note.md", "first edit", revision),
    store.write(id, "note.md", "second edit", revision),
  ]);
  expect(edits[0]?.status).toBe("fulfilled");
  expect(edits[1]).toMatchObject({
    status: "rejected",
    reason: { message: expect.stringContaining("changed") },
  });
  expect(await store.read(id, "note.md")).toBe("first edit");
  await expect(store.write(id, "removed.md", "stale draft", revision)).rejects.toThrow("changed");
  expect(await store.list(id)).toEqual(["note.md"]);
});

test.each(["parent", "staging"])(
  "an interrupted publication frees directories created before a mkdir failure (%s)",
  async (phase) => {
    const store = new WorkflowStore(await directory());
    const run = agentRun(randomUUID(), "read-only");
    const shared = await store.createSharedDirectory(run.id);
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const failure = new Error("mkdir interrupted");
    const create =
      phase === "staging"
        ? vi.mocked(mkdir).mockRejectedValueOnce(failure)
        : vi.mocked(mkdirSync).mockImplementation((dir, options) => {
            if (path.basename(String(dir)) === "nested") throw failure;
            return fs.mkdirSync(dir, options);
          });
    const onCommit = vi.fn();
    try {
      await expect(
        store.commitArtifact(
          {
            owner: randomUUID(),
            run,
            output: "routing/nested/draft",
            key: "work",
            assertCurrent: vi.fn(),
            onCommit,
          },
          "draft",
        ),
      ).rejects.toBe(failure);
    } finally {
      create.mockRestore();
    }
    expect(onCommit).not.toHaveBeenCalled();
    expect(await readdir(shared)).toEqual([]);
  },
);

test.each(["empty", "replaced", "nonempty"])(
  "a failed ordinary write only rolls back its own empty parents (%s)",
  async (state) => {
    const store = new WorkflowStore(await directory());
    const id = randomUUID();
    const shared = await store.createSharedDirectory(id);
    const existing = path.join(shared, "existing");
    await mkdir(existing);
    const original = await lstat(existing);
    const branch = path.join(existing, "branch");
    const nested = path.join(branch, "nested");
    const write = vi.mocked(writeFile).mockImplementationOnce(async () => {
      if (state === "replaced") {
        await rename(nested, path.join(shared, "moved"));
        await mkdir(nested);
      }
      if (state === "nonempty") writeFileSync(path.join(nested, "other"), "keep");
      throw new Error("staging interrupted");
    });
    try {
      await expect(store.write(id, "existing/branch/nested/draft", "draft")).rejects.toThrow(
        "staging interrupted",
      );
    } finally {
      write.mockRestore();
    }
    expect((await lstat(existing)).ino).toBe(original.ino);
    if (state === "empty") await expect(lstat(branch)).rejects.toMatchObject({ code: "ENOENT" });
    if (state === "replaced") {
      expect(await readdir(nested)).toEqual([]);
      expect(await readdir(path.join(shared, "moved"))).toEqual([]);
    }
    if (state === "nonempty")
      expect(await readFile(path.join(nested, "other"), "utf8")).toBe("keep");
  },
);

test("an out-of-band update made while preparing an edit is restored on conflict", async () => {
  const store = new WorkflowStore(await directory());
  const id = randomUUID();
  const file = path.join(await store.createSharedDirectory(id), "note.md");
  await writeFile(file, "original");
  const { revision } = await store.readVersioned(id, "note.md");
  const { link: original } =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const snapshot = vi.mocked(link).mockImplementation(async (from, to) => {
    if (String(from) === file) await writeFile(file, "worker update before commit");
    await original(from, to);
  });
  try {
    await expect(store.write(id, "note.md", "viewer draft", revision)).rejects.toThrow("changed");
  } finally {
    snapshot.mockRestore();
  }
  expect(await readFile(file, "utf8")).toBe("worker update before commit");
});

test("artifact listing preserves an interrupted edit when its parent becomes a file", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const id = randomUUID();
  const shared = await store.createSharedDirectory(id);
  const folder = path.join(shared, "notes");
  await mkdir(folder);
  const file = path.join(folder, "note.md");
  await writeFile(file, "original");
  const { revision } = await store.readVersioned(id, "notes/note.md");
  // Create the owned edit directory through the same operation that precedes a crash.
  await store.write(id, "notes/note.md", "original", revision);
  const journal = path.join(path.dirname(shared), "artifact-edits", randomUUID());
  await mkdir(journal, { recursive: true });
  await writeFile(
    path.join(journal, "target.json"),
    JSON.stringify({ name: "notes/note.md", revision }),
  );
  await writeFile(path.join(journal, "draft"), "unfinished draft");
  await link(file, path.join(journal, "previous"));
  await rename(folder, path.join(root, "relocated"));
  await writeFile(folder, "replacement directory entry");
  const restarted = new WorkflowStore(root);
  const recovered = `recovered-${path.basename(journal)}.txt`;
  expect(await restarted.list(id)).toEqual(["notes", recovered]);
  expect(await readFile(path.join(shared, recovered), "utf8")).toBe("original");
});

test("edits keep the public path readable and preserve a direct write at publication", async () => {
  const store = new WorkflowStore(await directory());
  const id = randomUUID();
  const shared = await store.createSharedDirectory(id);
  const file = path.join(shared, "note.md");
  await writeFile(file, "original");
  const { revision } = await store.readVersioned(id, "note.md");
  const { renameSync: original } = await vi.importActual<typeof import("node:fs")>("node:fs");
  const commit = vi.mocked(renameSync).mockImplementation((from, to) => {
    if (String(to) === file) {
      expect(readFileSync(file, "utf8")).toBe("original");
      writeFileSync(file, "direct update during publication");
    }
    original(from, to);
  });
  try {
    await expect(store.write(id, "note.md", "editor version", revision)).rejects.toThrow(
      "other version was preserved",
    );
  } finally {
    commit.mockRestore();
  }
  expect(await readFile(file, "utf8")).toBe("editor version");
  const recovered = (await store.list(id))?.find((name) => name.startsWith("recovered-"));
  expect(recovered).toMatch(/^recovered-/);
  expect(await readFile(path.join(shared, recovered!), "utf8")).toBe(
    "direct update during publication",
  );
});

test("a partially removed retired edit does not block artifact operations", async () => {
  const store = new WorkflowStore(await directory());
  const id = randomUUID();
  const shared = await store.createSharedDirectory(id);
  const initial = await store.write(id, "note.md", "before");
  await store.write(id, "note.md", "original", initial.revision);
  const retired = path.join(path.dirname(shared), "artifact-edits", `retired-${randomUUID()}`);
  await mkdir(retired, { recursive: true });
  await writeFile(path.join(retired, "previous"), "already superseded");
  await store.write(id, "note.md", "current");
  expect(await store.list(id)).toEqual(["note.md"]);
  await expect(readFile(path.join(retired, "previous"))).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(retired, { recursive: true });
  await writeFile(path.join(retired, "previous"), "superseded bytes left on disk");
  await store.deleteSharedDirectory(id);
  await expect(readFile(path.join(retired, "previous"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await store.sharedDirectoryStatus(id)).toBe("missing");
});

test("an owned historical failed run remains editable without becoming deletable", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const owner = randomUUID();
  const id = randomUUID();
  const sharedDirectory = await store.createSharedDirectory(id);
  await store.save(owner, {
    id,
    sharedDirectory,
    mode: "workflow",
    status: "failed",
    request: "Interrupted work",
    members: [],
    posts: [],
  });
  await store.write(id, "note.md", "original");
  const runner = new Orchestration(root);
  const { revision } = await runner.readVersionedArtifact(owner, "note.md", id);
  await runner.writeVersionedArtifact(owner, "note.md", "recovered draft", id, revision);
  expect(await store.read(id, "note.md")).toBe("recovered draft");
  await expect(runner.deleteSharedDirectory(owner, id)).rejects.toThrow(
    "after the workflow completes",
  );
});

test("the editor refuses to decode a non-UTF-8 artifact", async () => {
  const store = new WorkflowStore(await directory());
  const id = randomUUID();
  const shared = await store.createSharedDirectory(id);
  const file = path.join(shared, "image.png");
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  await writeFile(file, bytes);
  await expect(store.readVersioned(id, "image.png")).rejects.toThrow("Only UTF-8 text artifacts");
  expect(await readFile(file)).toEqual(bytes);
});

test("validates approval choices, keeps a waiting decision across reload and stops on rejection", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const run: Run = {
    id: randomUUID(),
    mode: "workflow",
    request: "Review release",
    status: "running",
    members: [],
    posts: [],
    definition: {
      version: 1,
      nodes: [
        {
          id: "review",
          kind: "approval",
          label: "Review",
          question: "Ship?",
          output: "gate.json",
          inputs: ["report.md"],
          fields: [
            { key: "audience", label: "Audience", type: "choice", options: ["Internal", "Public"] },
          ],
        },
        {
          id: "never",
          kind: "user-input",
          label: "Next",
          question: "Continue?",
          output: "next.txt",
        },
      ],
    },
  };
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  await saveBoundWorkflow(store, parent, run);
  const first = new Orchestration(root);
  try {
    await first.restore(paseo);
    await expect.poll(() => first.inspect(parent.id)?.execution?.at(-1)?.status).toBe("waiting");
    await store.write(run.id, "report.md", "Version 1");
    const { revision } = await store.readVersioned(run.id, "report.md");
    const revisions = { "report.md": revision };
    for (const values of [{}, { audience: "Other" }, { audience: "Public", hidden: true }]) {
      await expect(
        first.answer(
          parent.id,
          run.id,
          "review",
          JSON.stringify({ approved: true, values }),
          revisions,
        ),
      ).rejects.toThrow();
    }
    await store.write(run.id, "report.md", "Version 2");
    await expect(
      first.answer(
        parent.id,
        run.id,
        "review",
        JSON.stringify({ approved: true, values: { audience: "Public" } }),
        revisions,
      ),
    ).rejects.toThrow("changed");
    expect(first.inspect(parent.id)?.execution?.at(-1)?.answer).toBeUndefined();
  } finally {
    await first.dispose();
  }
  const resumed = new Orchestration(root);
  try {
    await resumed.restore(paseo);
    const decision = JSON.stringify({ approved: false, values: {}, comment: "Needs corrections" });
    await resumed.answer(parent.id, run.id, "review", decision);
    await expect.poll(async () => (await store.load(run.id))?.run.status).toBe("canceled");
    expect(await store.read(run.id, "gate.json")).toBe(decision);
    expect(resumed.inspect(parent.id)?.execution?.map((entry) => entry.key)).toEqual([
      "shared-directory",
      "review",
    ]);
    expect(resumed.inspect(parent.id)?.execution?.at(-1)).toMatchObject({
      status: "done",
      decision: false,
    });
  } finally {
    await resumed.dispose();
  }
});

test("approval fields require distinct keys, valid choices and a separate result path", () => {
  const field = { key: "group", label: "Group", type: "choice", options: ["A", "B"] };
  const approval = {
    id: "review",
    kind: "approval",
    label: "Review",
    question: "Ready?",
    output: "gate.json",
    fields: [field],
  };
  const accepts = (patch: Record<string, unknown>) =>
    workflowDefinition.safeParse({ version: 1, nodes: [{ ...approval, ...patch }] }).success;
  expect(accepts({})).toBe(true);
  expect(accepts({ fields: [field, field] })).toBe(false);
  expect(accepts({ fields: [{ ...field, options: ["A", "A"] }] })).toBe(false);
  expect(accepts({ inputs: ["gate.json"] })).toBe(false);
  expect(accepts({ inputs: ["__proto__"] })).toBe(false);
});

const legacyStep = {
  kind: "user-input",
  id: "ask",
  label: "Decision",
  question: "Ready?",
  output: "answer.json",
} as const;
const approvalStep = { ...legacyStep, kind: "approval" } as const;
const approved = JSON.stringify({ approved: true, values: {} });

test("only converts unambiguous legacy tests and preserves negative conditions and loop routes", () => {
  const gate = {
    kind: "condition",
    id: "gate",
    label: "Decision",
    condition: { file: "answer.json", key: "approved", equals: true },
    whenTrue: [],
    otherwise: [],
  } as const;
  const definition = (nodes: unknown[]) => workflowDefinition.parse({ version: 1, nodes }).nodes;
  expect(legacyDecision(definition([legacyStep, gate]), legacyStep)).toEqual({
    confirm: '{"approved":true}',
    reject: '{"approved":false}',
  });
  expect(legacyDecision([legacyStep], legacyStep)).toBeUndefined();
  expect(convertInput([legacyStep], legacyStep)).toMatchObject([
    { kind: "approval", onReject: "stop" },
  ]);
  const negative = { ...gate, condition: { file: legacyStep.output, equals: "no" } };
  const nodes = definition([legacyStep, negative]);
  expect(legacyDecision(nodes, legacyStep)).toEqual({ confirm: "yes", reject: "no" });
  expect(convertInput(nodes, legacyStep)).toMatchObject([
    { kind: "approval", onReject: "continue" },
    { condition: { key: "approved", equals: false } },
  ]);
  expect(nodes[0].kind).toBe("user-input");
  const loop = definition([
    {
      kind: "loop",
      id: "loop",
      label: "Repeat",
      body: [legacyStep],
      onLimit: [],
      maxIterations: 3,
      until: { file: legacyStep.output, equals: true },
    },
  ]);
  expect(legacyDecision(loop, legacyStep)).toEqual({ confirm: "true", reject: "false" });
  expect(convertInput(loop, legacyStep)).toMatchObject([
    {
      body: [{ kind: "approval", onReject: "continue" }],
      until: { key: "approved", equals: true },
    },
  ]);
  const other = { ...legacyStep, id: "other" };
  for (const ambiguous of [
    [legacyStep, gate, other],
    [gate, legacyStep],
    [legacyStep, { ...other, output: "other.txt" }, gate],
    [legacyStep, gate, { ...negative, id: "other" }],
    [legacyStep, { ...gate, condition: { file: legacyStep.output, equals: "blue" } }],
    [{ kind: "parallel", id: "p", label: "parallel", branches: [[legacyStep], [gate]] }],
    [
      legacyStep,
      gate,
      { kind: "create-agent", id: "worker", label: "Agent", access: "read-only" },
      {
        kind: "agent-turn",
        id: "read",
        label: "Read",
        agent: "worker",
        prompt: "Read",
        inputs: [legacyStep.output],
      },
    ],
  ]) {
    const steps = definition(ambiguous);
    expect(legacyDecision(steps, legacyStep)).toBeUndefined();
    expect(convertInput(steps, legacyStep)).toBeUndefined();
  }
});

test("rejects invalid optional values, unsafe integers and oversized approval responses", () => {
  expect(approvalNumber("1e-400")).toBeNaN();
  expect(approvalNumber("1.0000000000000001")).toBeNaN();
  expect(approvalNumber(" -00.1210e+3 ")).toBe(-121);
  const fields = [
    { key: "n", type: "number", label: "Count", required: false },
    { key: "ok", type: "boolean", label: "Checked", required: false },
    { key: "s", type: "choice", label: "Group", options: ["A", "B"], required: false },
  ] satisfies ApprovalField[];
  expect(parseDecision({ ...approvalStep, fields }, approved).values).toEqual({});
  for (const values of [{ n: " " }, { ok: "" }, { s: " " }, { n: Number.MAX_SAFE_INTEGER + 1 }])
    expect(() =>
      parseDecision({ ...approvalStep, fields }, JSON.stringify({ approved: true, values })),
    ).toThrow();
  const text = Array.from({ length: 5 }, (_, index) => ({
    key: "k" + index,
    label: "Name",
    type: "text" as const,
  }));
  const values = Object.fromEntries(text.map((field) => [field.key, "x".repeat(20_000)]));
  expect(() =>
    parseDecision({ ...approvalStep, fields: text }, JSON.stringify({ approved: true, values })),
  ).toThrow("too long");
});

test("prevents nested parallel approval output collisions including case and path aliases", () => {
  const accepts = (other: unknown) =>
    workflowDefinition.safeParse({
      version: 1,
      nodes: [
        {
          kind: "parallel",
          id: "p",
          label: "Branches",
          branches: [
            [approvalStep],
            [
              {
                kind: "condition",
                id: "if",
                label: "Test",
                condition: { file: "test", equals: true },
                whenTrue: [other],
                otherwise: [],
              },
            ],
          ],
        },
      ],
    }).success;
  expect(accepts({ ...approvalStep, id: "second", output: "ANSWER.json" })).toBe(false);
  expect(accepts({ ...legacyStep, id: "second", output: "answer.json/test" })).toBe(false);
  expect(
    accepts({ ...approvalStep, id: "second", output: "second.json", inputs: ["ANSWER.json"] }),
  ).toBe(false);
  expect(accepts({ ...approvalStep, id: "second", output: "answer2.json" })).toBe(true);
  expect(
    workflowDefinition.safeParse({
      version: 1,
      nodes: [{ ...approvalStep, inputs: ["ANSWER.json"] }],
    }).success,
  ).toBe(false);
});

async function reviewFixture(nodes: WorkflowDefinition["nodes"], execution?: ExecutionNode[]) {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const run: Run = {
    id: randomUUID(),
    mode: "workflow",
    request: "Approve",
    status: "running",
    members: [],
    posts: [],
    definition: { version: 1, nodes },
    execution,
  };
  run.script = workflowSource(run.definition!);
  run.digest = scriptDigest(run.script);
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  await saveBoundWorkflow(store, parent, run);
  const runner = new Orchestration(root);
  await runner.restore(paseo);
  const inspect = () => runner.inspect(parent.id)!;
  const submit = (key: string, value = approved, revisions?: Record<string, string>) =>
    runner.answer(parent.id, run.id, key, value, revisions);
  return { runner, inspect, submit, root, store, run, parent, paseo };
}

function parallelReviews(): WorkflowDefinition["nodes"] {
  return [
    {
      kind: "parallel",
      id: "reviews",
      label: "Reviews",
      branches: [[approvalStep], [{ ...approvalStep, id: "other", output: "second.json" }]],
    },
  ];
}

const end = { kind: "end", id: "end", label: "Finish" } as const;
const cleanup = { ...end, cleanupSharedDirectory: true };

async function pendingCleanup() {
  const root = await realpath(await directory());
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  const id = randomUUID();
  const shared = await store.createSharedDirectory(id);
  const run: Run = {
    id,
    mode: "workflow",
    request: "Clean up",
    status: "done",
    members: [],
    posts: [],
    sharedDirectory: shared,
    definition: { version: 1, nodes: [approvalStep, cleanup] },
    execution: [
      { ...approvalStep, key: "ask", nodeId: "ask", status: "done", answer: approved },
      { ...cleanup, key: cleanup.id, nodeId: cleanup.id, status: "running" },
    ],
  };
  run.script = workflowSource(run.definition!);
  const { revision } = await store.write(id, "notes", "first");
  await store.write(id, "notes", "edited", revision);
  await writeFile(path.join(root, "project"), "keep");
  const other = randomUUID();
  await store.createSharedDirectory(other);
  await store.write(other, "notes", "other");
  async function checkIsolation() {
    expect(await store.read(other, "notes")).toBe("other");
    expect(await readFile(path.join(root, "project"), "utf8")).toBe("keep");
    expect((await store.load(id))?.run.execution?.find((step) => step.key === "ask")?.answer).toBe(
      approved,
    );
  }
  return { root, store, parent, paseo, run, id, shared, checkIsolation };
}

test.each(["once", "persistent"])(
  "an unreadable run directory pauses only its own recovery (%s)",
  async (mode) => {
    const { root, store, parent, run, id, shared, checkIsolation } = await pendingCleanup();
    await saveBoundWorkflow(store, parent, run);
    const other = { ...parent, id: randomUUID() };
    const healthy = {
      ...run,
      id: randomUUID(),
      definition: { version: 1 as const, nodes: [end] },
      execution: [],
      sharedDirectory: undefined,
      script: workflowSource({ version: 1, nodes: [end] }),
    };
    await saveBoundWorkflow(store, other, healthy);
    const paseo = {
      agents: {
        ref: (key: string) => ({
          refresh: async () => ({ agent: key === parent.id ? parent : other }),
        }),
      },
    } as unknown as PaseoApi;
    const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let blocked = true;
    let scans = 0;
    const scan = vi.mocked(readdir).mockImplementation(async (dir, options) => {
      if (String(dir) === path.join(root, "runs", id)) {
        scans++;
        if (blocked) {
          blocked = mode === "persistent";
          throw Object.assign(new Error("directory scan rejected"), { code: "EIO" });
        }
      }
      return original.readdir(dir, options);
    });
    const removal = vi.spyOn(WorkflowStore.prototype, "deleteSharedDirectory");
    const runner = new Orchestration(root);
    const later = new Orchestration(root);
    const ctrl = new AbortController();
    const events: Array<string | null> = [];
    const affected: Array<string | null> = [];
    try {
      const initial = runner.restore(paseo);
      runner.observe(other.id, (r) => events.push(r?.id ?? null), ctrl.signal);
      runner.observe(parent.id, (r) => affected.push(r?.id ?? null), ctrl.signal);
      await Promise.all([initial, runner.restore(paseo)]);
      expect(scans).toBe(1);
      expect(events).toEqual([healthy.id]);
      expect(affected).toEqual([id]);
      expect(runner.inspect(parent.id)?.error).toContain("directory scan rejected");
      expect(runner.inspect(parent.id)?.publicationIssue).toBe("unverified");
      expect(runner.inspect(other.id)?.status).toBe("done");
      expect((await store.load(id))?.run.execution?.at(-1)?.status).toBe("running");
      expect(await readFile(path.join(shared, "notes"), "utf8")).toBe("edited");
      await expect(runner.readVersionedArtifact(parent.id, "notes", id)).rejects.toThrow(
        "directory scan rejected",
      );
      await expect(runner.deleteSharedDirectory(parent.id, id)).rejects.toThrow(
        "directory scan rejected",
      );
      expect(removal).not.toHaveBeenCalled();
      if (mode === "persistent") {
        await runner.launch(
          other.id,
          { mode: "workflow", request: "New", script: healthy.script, forceReview: true },
          paseo,
          true,
        );
        expect(runner.inspect(other.id)?.status).toBe("approval");
        expect(runner.inspect(parent.id)?.error).toContain("directory scan rejected");
        expect(removal).not.toHaveBeenCalled();
      }
      blocked = false;
      await Promise.all([runner.restore(paseo), runner.restore(paseo)]);
      expect(runner.inspect(parent.id)?.status).toBe("done");
      expect(runner.inspect(parent.id)?.error).toBeUndefined();
      expect(affected).not.toContain(null);
      expect(events).not.toContain(null);
      expect((await store.load(id))?.run.execution?.at(-1)?.status).toBe("done");
      await runner.dispose();
      await later.restore(paseo);
      expect(removal).toHaveBeenCalledTimes(1);
      await checkIsolation();
    } finally {
      ctrl.abort();
      scan.mockRestore();
      removal.mockRestore();
      await runner.dispose();
      await later.dispose();
    }
  },
);

test.each([false, true])(
  "receipt-only recovery never deletes a replacement after retry=%s",
  async (retry) => {
    const { root, store, parent, paseo, run, id, shared, checkIsolation } = await pendingCleanup();
    await saveBoundWorkflow(store, parent, run);
    const replacement = await mkdtemp(path.join(root, "new-"));
    await writeFile(path.join(replacement, "keep.txt"), "keep");
    const before = new Orchestration(root);
    const original = WorkflowStore.prototype.save;
    const save = vi
      .spyOn(WorkflowStore.prototype, "save")
      .mockImplementation(async function (this: WorkflowStore, owner, snapshot) {
        if (snapshot.id === id && snapshot.execution?.at(-1)?.status === "done")
          throw new Error("final receipt write failed");
        await original.call(this, owner, snapshot);
      });
    try {
      if (retry) await writeFile(path.join(root, "shared-removals"), "obstacle");
      await before.restore(paseo);
      if (retry) {
        expect((await store.load(id))?.run.execution?.at(-1)?.status).toBe("failed");
        await rm(path.join(root, "shared-removals"));
        await expect(before.deleteSharedDirectory(parent.id, id)).rejects.toThrow("final receipt");
      }
      expect(await store.list(id)).toBeUndefined();
      expect(before.inspect(parent.id)?.execution?.at(-1)?.error).toContain("final receipt");
      expect(await before.artifacts(parent.id, id)).toMatchObject({
        directoryDeletionPending: true,
      });
    } finally {
      save.mockRestore();
      await before.dispose();
    }
    await rename(replacement, shared);
    const after = new Orchestration(root);
    try {
      await after.restore(paseo);
      await Promise.all([
        after.deleteSharedDirectory(parent.id, id),
        after.deleteSharedDirectory(parent.id, id),
      ]);
      expect(await readFile(path.join(shared, "keep.txt"), "utf8")).toBe("keep");
      expect((await store.load(id))?.run.execution?.at(-1)?.status).toBe("done");
      expect(after.inspect(parent.id)?.execution?.at(-1)?.status).toBe("done");
      expect(await after.workflowHistory(parent.id)).toMatchObject([
        { runId: id, status: "done", sharedDirectory: undefined },
      ]);
      await checkIsolation();
    } finally {
      await after.dispose();
    }
  },
);

test.each([false, true])(
  "resumes a staged edit removal and verifies the remaining shared directory, replaced=%s",
  async (replaced) => {
    const { root, store, parent, paseo, run, id, shared, checkIsolation } = await pendingCleanup();
    await saveBoundWorkflow(store, parent, run);
    const { rm: original } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const block = vi.mocked(rm).mockImplementation(async (file, opts) => {
      if (opts?.recursive && String(file).includes("shared-removals"))
        throw new Error("edit removal interrupted");
      return original(file, opts);
    });
    const before = new Orchestration(root);
    try {
      await before.restore(paseo);
      expect(before.inspect(parent.id)?.execution?.at(-1)?.error).toBe("edit removal interrupted");
      expect(await readFile(path.join(shared, "notes"), "utf8")).toBe("edited");
    } finally {
      block.mockRestore();
      await before.dispose();
    }
    if (replaced) {
      await rename(shared, shared + ".old");
      await mkdir(shared);
      await writeFile(path.join(shared, "notes"), "replacement");
    }
    const after = new Orchestration(root);
    try {
      await after.restore(paseo);
      expect(await readdir(path.join(root, "shared-removals"))).toEqual([]);
      expect(after.inspect(parent.id)?.execution?.at(-1)?.status).toBe(
        replaced ? "failed" : "done",
      );
      if (replaced) {
        await expect(after.deleteSharedDirectory(parent.id, id)).rejects.toThrow(/changed/);
        expect(await readFile(path.join(shared, "notes"), "utf8")).toBe("replacement");
      } else expect(await store.list(id)).toBeUndefined();
      await checkIsolation();
    } finally {
      await after.dispose();
    }
  },
);

test("a follower joining during restore gets the durable cleanup result before it can exit", async () => {
  const { root, store, parent, paseo, run } = await pendingCleanup();
  await saveBoundWorkflow(store, parent, run);
  const runner = new Orchestration(root);
  const events: (Run | null)[] = [];
  const controller = new AbortController();
  try {
    const ready = runner.restore(paseo);
    runner.observe(parent.id, (value) => events.push(structuredClone(value)), controller.signal);
    await ready;
    expect(events[0]?.status).toBe("done");
    expect(events[0]?.execution?.at(-1)?.status).toBe("done");
  } finally {
    controller.abort();
    await runner.dispose();
  }
});

test("concurrent owner retries share one removal and receipt", async () => {
  const { root, store, parent, paseo, run, id, checkIsolation } = await pendingCleanup();
  await saveBoundWorkflow(store, parent, run);
  const staging = path.join(root, "shared-removals");
  await writeFile(staging, "obstacle");
  const runner = new Orchestration(root);
  try {
    await runner.restore(paseo);
    expect(runner.inspect(parent.id)?.execution?.at(-1)?.status).toBe("failed");
    await rm(staging);
    const cleanupCall = vi.spyOn(WorkflowStore.prototype, "deleteSharedDirectory");
    try {
      await Promise.all([
        runner.deleteSharedDirectory(parent.id, id),
        runner.deleteSharedDirectory(parent.id, id),
      ]);
      expect(cleanupCall).toHaveBeenCalledTimes(1);
      expect(runner.inspect(parent.id)?.error).toBeUndefined();
      expect((await store.load(id))?.run.execution?.at(-1)?.status).toBe("done");
      await checkIsolation();
    } finally {
      cleanupCall.mockRestore();
    }
  } finally {
    await runner.dispose();
  }
});

test("legacy cleanup without recorded identities preserves the live directory", async () => {
  const { root, store, parent, paseo, run, id, checkIsolation } = await pendingCleanup();
  await writeFile(
    path.join(root, "runs", id, "run.json"),
    JSON.stringify({ owner: parent.id, run }),
  );
  const after = new Orchestration(root);
  try {
    await after.restore(paseo);
    expect(after.inspect(parent.id)?.execution?.at(-1)?.status).toBe("failed");
    await expect(after.deleteSharedDirectory(parent.id, id)).rejects.toThrow(/identity/);
    expect(await store.read(id, "notes")).toBe("edited");
    await checkIsolation();
  } finally {
    await after.dispose();
  }
});

test("reading a legacy file never reaps unregistered edit directories", async () => {
  const root = await directory();
  const id = randomUUID();
  const folder = path.join(root, "runs", id);
  const shared = path.join(folder, "shared");
  const store = new WorkflowStore(root);
  await mkdir(shared, { recursive: true });
  await writeFile(path.join(shared, "notes"), "original");
  const foreign = path.join(folder, "artifact-edits", "retired-" + randomUUID());
  await mkdir(foreign, { recursive: true });
  await writeFile(path.join(foreign, "keep"), "unrelated");
  const file = await store.readVersioned(id, "notes");
  expect(file.contents).toBe("original");
  expect(await store.read(id, "notes")).toBe("original");
  expect(await store.list(id)).toEqual(["notes"]);
  expect(await readFile(path.join(foreign, "keep"), "utf8")).toBe("unrelated");
  await expect(store.write(id, "notes", "changed", file.revision)).rejects.toThrow(/identity/);
  expect(await readFile(path.join(foreign, "keep"), "utf8")).toBe("unrelated");
});

test.each([false, true])(
  "legacy edits allow fresh confirmation without adopting old directories (existing %s)",
  async (existing) => {
    const root = await realpath(await directory());
    const id = randomUUID();
    const owner = randomUUID();
    const folder = path.join(root, "runs", id);
    const shared = path.join(folder, "shared");
    const edits = path.join(folder, "artifact-edits");
    await mkdir(shared, { recursive: true });
    if (existing) await mkdir(edits);
    await writeFile(path.join(shared, "notes"), "one");
    const store = new WorkflowStore(root);
    await store.save(owner, {
      id,
      mode: "workflow",
      status: "done",
      request: "legacy",
      sharedDirectory: shared,
      members: [],
      posts: [],
    });
    const runner = new Orchestration(root);
    try {
      const old = (await runner.artifacts(owner, id)).legacyRemoval!.confirmation;
      const file = await runner.readVersionedArtifact(owner, "notes", id);
      await runner.writeVersionedArtifact(owner, "notes", "two", id, file.revision);
      await expect(runner.deleteSharedDirectory(owner, id, old)).rejects.toThrow(/changed/);
      const fresh = (await runner.artifacts(owner, id)).legacyRemoval!.confirmation;
      expect(fresh).not.toBe(old);
      const info = await lstat(edits);
      await runner.deleteSharedDirectory(owner, id, fresh);
      expect((await lstat(edits)).ino).toBe(info.ino);
      expect(await store.sharedDirectoryStatus(id)).toBe("missing");
      await expect(lstat(shared)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await runner.dispose();
    }
  },
);

test.each(["confirm", "changed", "replaced", "unknown staging", "foreign edits"])(
  "legacy manual removal binds the reviewed directory and files: %s",
  async (action) => {
    const { root, store, parent, run, id, shared, checkIsolation } = await pendingCleanup();
    run.definition!.nodes.pop();
    run.execution!.pop();
    run.script = workflowSource(run.definition!);
    const runFolder = path.dirname(shared);
    await rm(path.join(runFolder, "shared-identities.json"));
    await rm(path.join(runFolder, "artifact-edits"), { recursive: true });
    await rename(path.join(shared, "notes"), path.join(shared, "notes.md"));
    await writeFile(path.join(runFolder, "run.json"), JSON.stringify({ owner: parent.id, run }));
    const runner = new Orchestration(root);
    try {
      const preview = await runner.artifacts(parent.id, id);
      expect(preview).toMatchObject({
        files: ["notes.md"],
        legacyRemoval: { path: shared, confirmation: expect.stringMatching(/^[a-f0-9]{64}$/) },
      });
      const token = preview.legacyRemoval!.confirmation;
      await expect(runner.deleteSharedDirectory(parent.id, id)).rejects.toThrow(
        /identity|confirm/i,
      );
      await expect(runner.deleteSharedDirectory(randomUUID(), id, token)).rejects.toThrow(
        /unavailable/,
      );
      expect(await store.read(id, "notes.md")).toBe("edited");
      if (action === "confirm") {
        await runner.deleteSharedDirectory(parent.id, id, token);
        expect(await store.list(id)).toBeUndefined();
        expect((await runner.workflowHistory(parent.id))[0].sharedDirectory).toBeUndefined();
      } else {
        if (action === "replaced") {
          await rename(shared, shared + ".old");
          await mkdir(shared);
          await writeFile(path.join(shared, "notes.md"), "edited");
        } else if (action === "changed") await writeFile(path.join(shared, "notes.md"), "change");
        else if (action === "foreign edits") {
          await mkdir(path.join(runFolder, "artifact-edits"));
          await writeFile(path.join(runFolder, "artifact-edits", "keep"), "unknown");
        } else await mkdir(path.join(root, "shared-removals", id + ".1.2"), { recursive: true });
        await expect(runner.deleteSharedDirectory(parent.id, id, token)).rejects.toThrow(
          /changed|staged|verify|identity/i,
        );
        expect(await readFile(path.join(shared, "notes.md"), "utf8")).toBe(
          action === "changed" ? "change" : "edited",
        );
        if (action === "replaced")
          expect(await readFile(path.join(shared + ".old", "notes.md"), "utf8")).toBe("edited");
        if (action === "foreign edits" || action === "unknown staging")
          expect(await runner.artifacts(parent.id, id)).toMatchObject({ removalBlocked: true });
        await expect(lstat(path.join(runFolder, "shared-cleanup.json"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
      await checkIsolation();
    } finally {
      await runner.dispose();
    }
  },
);

test("manual cleanup queues behind a save and ignores later replacements even without an end", async () => {
  const { root, store, parent, paseo, run, id, shared, checkIsolation } = await pendingCleanup();
  run.definition!.nodes.pop();
  run.execution!.pop();
  await saveBoundWorkflow(store, parent, run);
  const { rename: original } =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const move = vi.mocked(rename).mockImplementation(async (from, to) => {
    if (String(to) === path.join(shared, "inflight")) {
      entered.resolve();
      await release.promise;
    }
    return original(from, to);
  });
  const runner = new Orchestration(root);
  try {
    await runner.restore(paseo);
    const writing = runner.writeArtifact(parent.id, "inflight", "saved", { runId: id });
    await entered.promise;
    const removing = runner.deleteSharedDirectory(parent.id, id);
    expect(await readFile(path.join(shared, "notes"), "utf8")).toBe("edited");
    release.resolve();
    await Promise.all([writing, removing]);
    await mkdir(shared);
    await writeFile(path.join(shared, "new"), "keep");
    await runner.deleteSharedDirectory(parent.id, id);
    expect(await readFile(path.join(shared, "new"), "utf8")).toBe("keep");
    await checkIsolation();
  } finally {
    release.resolve();
    move.mockRestore();
    await runner.dispose();
  }
});

test.each([false, true])(
  "first terminal observation includes the cleanup result, failure=%s",
  async (failure) => {
    const { runner, parent, run, submit, inspect, store } = await reviewFixture([
      approvalStep,
      cleanup,
    ]);
    const events: Run[] = [];
    const controller = new AbortController();
    const { rm: original } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const remove = vi.mocked(rm).mockImplementation(async (target, options) => {
      if (
        options?.recursive &&
        String(target).includes("shared-removals") &&
        String(target).includes(run.id)
      ) {
        entered.resolve();
        await release.promise;
        if (failure) throw new Error("cleanup denied");
      }
      return original(target, options);
    });
    try {
      await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
      const capture = (r: Run | null) => {
        if (r) events.push(structuredClone(r));
      };
      runner.observe(parent.id, capture, controller.signal);
      await submit("ask");
      await entered.promise;
      runner.observe(parent.id, capture, controller.signal);
      expect((await store.load(run.id))?.run.status).toBe("done");
      expect(inspect().status).toBe("running");
      expect(events.some((r) => ["done", "failed", "canceled"].includes(r.status))).toBe(false);
      release.resolve();
      await expect.poll(() => events.find((r) => r.status === "done")).toBeDefined();
      const terminal = events.find((r) => r.status === "done")!;
      expect(terminal.execution?.at(-1)?.status).toBe(failure ? "failed" : "done");
      if (failure) expect(terminal.error ?? terminal.summary).toContain("cleanup denied");
      expect(observeRun.event.safeParse({ run: terminal }).success).toBe(true);
    } finally {
      release.resolve();
      remove.mockRestore();
      controller.abort();
      await runner.dispose();
    }
  },
);

test.each(["   ", "x".repeat(6001), { large: "字".repeat(6100) }])(
  "keeps the original JSON result and a readable receipt %#",
  async (value) => {
    const root = await directory(),
      store = new WorkflowStore(root);
    const parent = { id: randomUUID(), cwd: root };
    const worker = {
      id: randomUUID(),
      cwd: root,
      provider: "codex",
      status: "idle",
      options: { sandbox_mode: "read-only", approval_policy: "never" },
    };
    const run = agentRun(worker.id, "read-only");
    run.sharedDirectory = await store.createSharedDirectory(run.id);
    run.definition!.nodes.unshift(approvalStep);
    run.definition!.nodes.push(cleanup);
    run.execution!.splice(1, 0, {
      key: "ask",
      nodeId: "ask",
      kind: "approval",
      label: "Ask",
      status: "done",
      answer: approved,
      decision: true,
    });
    Object.assign(run.execution!.at(-1)!, {
      result: value,
      attempt: 1,
      turnId: "work-turn",
      messageId: randomUUID(),
    });
    run.script = workflowSource(run.definition!);
    await store.write(run.id, "answer.json", approved);
    await saveBoundWorkflow(store, parent, run);
    const paseo = {
      agents: {
        ref: (id: string) => ({
          id,
          refresh: async () => ({ agent: id === worker.id ? worker : parent }),
          waitForFinish: async () => ({ status: "idle", lastMessage: "Finished" }),
        }),
      },
    } as unknown as PaseoApi;
    const runner = new Orchestration(root);
    try {
      await runner.restore(paseo);
      await expect.poll(() => runner.inspect(parent.id)?.execution?.at(-1)?.status).toBe("done");
      const current = runner.inspect(parent.id)!;
      expect(observeRun.event.safeParse({ run: current }).success).toBe(true);
      const saved = (await store.load(run.id))!.run;
      expect(saved.execution?.find((e) => e.key === "work")?.result).toEqual(value);
      expect(saved.execution?.find((e) => e.key === "ask")?.answer).toBe(approved);
      expect(saved.members[0].result?.summary.trim().length).toBeGreaterThan(0);
      expect(saved.members[0].result!.summary.length).toBeLessThanOrEqual(6000);
      expect(await store.list(run.id)).toBeUndefined();
      expect((await runner.workflowHistory(parent.id))[0].runId).toBe(run.id);
    } finally {
      await runner.dispose();
    }
  },
);

test.each(["staged", "pending"] as const)(
  "legacy staged removal stays actionable when a later %s target has a mismatched identity",
  async (phase) => {
    const { root, store, parent, run, id, shared, checkIsolation } = await pendingCleanup();
    await store.save(parent.id, run);
    const staging = path.join(root, "shared-removals");
    await mkdir(staging);
    const edits = path.join(root, "runs", id, "artifact-edits");
    const journal = path.join(root, "runs", id, "shared-cleanup.json");
    const targets = [];
    const moved = [];
    for (const [key, source] of [
      ["edits", edits],
      ["shared", shared],
    ] as const) {
      const stat = await lstat(source, { bigint: true });
      const targetPhase = key === "shared" ? phase : "staged";
      // A crash can leave the journal pending after the directory was already moved.
      const destination = path.join(staging, [id, stat.dev, stat.ino].join("."));
      await rename(source, destination);
      moved.push(destination);
      const birth = stat.birthtimeNs + (key === "shared" ? 1n : 0n);
      targets.push({ key, phase: targetPhase, identity: [stat.dev, stat.ino, birth].join(".") });
    }
    const contents = JSON.stringify({ runId: id, targets });
    await writeFile(journal, contents);
    await expect(store.deleteSharedDirectory(id)).rejects.toThrow(/directory changed/i);
    expect(await readFile(journal, "utf8")).toBe(contents);
    expect((await lstat(moved[0]!)).isDirectory()).toBe(true);
    expect(await readFile(path.join(moved[1]!, "notes"), "utf8")).toBe("edited");
    await checkIsolation();
  },
);

test.each(["absent", "empty", "mismatch", "zero-birthtime mismatch"])(
  "legacy staged removal stays actionable with %s journal",
  async (kind) => {
    const { root, store, parent, run, id, shared, checkIsolation } = await pendingCleanup();
    run.definition!.nodes.pop();
    run.execution!.pop();
    await store.save(parent.id, run);
    const staging = path.join(root, "shared-removals");
    await mkdir(staging);
    const stat = await lstat(shared, { bigint: true });
    const moved = path.join(staging, id + "." + stat.dev + "." + stat.ino);
    await rename(shared, moved);
    const edits = path.join(root, "runs", id, "artifact-edits");
    await rename(edits, edits + ".old");
    const journal = path.join(root, "runs", id, "shared-cleanup.json");
    const runner = new Orchestration(root);
    const { lstat: original } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const zeroBirthtime =
      kind === "zero-birthtime mismatch"
        ? vi.mocked(lstat).mockImplementation(async (file, ...options) => {
            const info = await original(file, ...options);
            if (file === moved && "birthtimeNs" in info) info.birthtimeNs = 0n;
            return info;
          })
        : undefined;
    try {
      const staged = await lstat(moved, { bigint: true });
      if (zeroBirthtime) expect(staged.birthtimeNs).toBe(0n);
      // Keep the staging name valid. Zero itself can be a real filesystem birth time.
      const identity = [staged.dev, staged.ino, staged.birthtimeNs + 1n].join(".");
      const contents = JSON.stringify({
        runId: id,
        targets: kind === "empty" ? [] : [{ key: "shared", phase: "staged", identity }],
      });
      if (kind !== "absent") await writeFile(journal, contents);
      for (let i = 0; i < 2; i++) {
        await expect(runner.deleteSharedDirectory(parent.id, id)).rejects.toThrow(
          kind.includes("mismatch") ? /directory changed/i : /unrecognized staged directory/i,
        );
        expect(await runner.artifacts(parent.id, id)).toMatchObject({
          directoryDeletionPending: true,
        });
        expect((await runner.workflowHistory(parent.id))[0].sharedDirectory).toBe(shared);
        expect(await readFile(path.join(moved, "notes"), "utf8")).toBe("edited");
        if (kind === "absent")
          await expect(lstat(journal)).rejects.toMatchObject({ code: "ENOENT" });
        else expect(await readFile(journal, "utf8")).toBe(contents);
      }
      await checkIsolation();
    } finally {
      zeroBirthtime?.mockRestore();
      await runner.dispose();
    }
  },
);

test.each(["shared", "artifact-edits", "original"])(
  "restoring a running end uses the original %s identity",
  async (key) => {
    const { root, store, parent, run, id, shared, checkIsolation, paseo } = await pendingCleanup();
    run.status = "running";
    run.execution!.unshift({
      key: "shared-directory",
      nodeId: "shared-directory",
      kind: "shared-directory",
      label: "Files",
      status: "done",
    });
    await saveBoundWorkflow(store, parent, run);
    const folder = path.join(root, "runs", id, key);
    if (key !== "original") {
      await rename(folder, folder + ".old");
      await mkdir(folder);
      await writeFile(path.join(folder, "keep.txt"), "keep");
    }
    await expect(lstat(path.join(root, "runs", id, "shared-cleanup.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const runner = new Orchestration(root);
    try {
      await runner.restore(paseo);
      await expect.poll(() => runner.inspect(parent.id)?.status).toBe("done");
      const step = (await store.load(id))?.run.execution?.at(-1);
      if (key === "original") {
        expect(step?.status).toBe("done");
        expect(await store.list(id)).toBeUndefined();
      } else {
        expect(await readFile(path.join(folder, "keep.txt"), "utf8")).toBe("keep");
        expect(step).toMatchObject({
          status: "failed",
          error: expect.stringMatching(/identity|changed/),
        });
        expect(
          await readFile(path.join(key === "shared" ? shared + ".old" : shared, "notes"), "utf8"),
        ).toBe("edited");
        await expect(runner.deleteSharedDirectory(parent.id, id)).rejects.toThrow(
          /identity|changed/,
        );
      }
      await checkIsolation();
    } finally {
      await runner.dispose();
    }
  },
);

test("a replacement before the first successful checkpoint survives live cleanup", async () => {
  const { runner, store, inspect, parent, run, submit } = await reviewFixture([
    approvalStep,
    cleanup,
  ]);
  const original = WorkflowStore.prototype.save;
  let swapped = false;
  const hold = vi
    .spyOn(WorkflowStore.prototype, "save")
    .mockImplementation(async function (this: WorkflowStore, owner, snapshot) {
      await original.call(this, owner, snapshot);
      if (!swapped && snapshot.status === "running" && snapshot.execution?.at(-1)?.kind === "end") {
        swapped = true;
        const dir = snapshot.sharedDirectory!;
        await rename(dir, dir + ".old");
        await mkdir(dir);
        await writeFile(path.join(dir, "keep.txt"), "keep");
      }
    });
  try {
    await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
    await submit("ask");
    await expect.poll(() => inspect().status).toBe("done");
    expect(swapped).toBe(true);
    expect(await readFile(path.join(inspect().sharedDirectory!, "keep.txt"), "utf8")).toBe("keep");
    expect(
      await readFile(path.join(inspect().sharedDirectory! + ".old", approvalStep.output), "utf8"),
    ).toBe(approved);
    expect((await store.load(run.id))?.run.execution?.at(-1)?.status).toBe("failed");
    expect((await runner.workflowHistory(parent.id))[0].sharedDirectory).toBeDefined();
  } finally {
    hold.mockRestore();
    await runner.dispose();
  }
});

test.each(["before registration", "before publication", "after publication", "cleanup", "foreign"])(
  "reopening a first edit interrupted %s preserves the file and the registration boundary",
  async (when) => {
    const root = await directory();
    const id = randomUUID();
    const store = new WorkflowStore(root);
    const shared = await store.createSharedDirectory(id);
    const folder = path.dirname(shared);
    const edits = path.join(folder, "artifact-edits");
    const record = path.join(folder, "shared-identities.json");
    const { revision } = await store.write(id, "notes", "one");
    const original = await readFile(record, "utf8");
    await store.write(id, "notes", "two", revision);
    const { edits: identity } = JSON.parse(await readFile(record, "utf8"));
    const pending = edits + ".pending-" + identity;
    if (when !== "after publication") await rename(edits, pending);
    if (when === "before registration") await writeFile(record, original);
    const reopened = new WorkflowStore(root);
    if (when === "foreign") {
      await rename(pending, pending + ".old");
      await mkdir(pending);
      await writeFile(path.join(pending, "keep"), "unrelated");
      await expect(reopened.read(id, "notes")).rejects.toThrow(/identity/);
      await expect(reopened.deleteSharedDirectory(id)).rejects.toThrow(/identity/);
      expect(await readFile(path.join(pending, "keep"), "utf8")).toBe("unrelated");
      return;
    }
    if (when !== "cleanup") {
      expect(await reopened.list(id)).toEqual(["notes"]);
      const before = await reopened.readVersioned(id, "notes");
      expect(before.contents).toBe("two");
      await reopened.write(id, "notes", "three", before.revision);
      expect(await reopened.read(id, "notes")).toBe("three");
    }
    await reopened.deleteSharedDirectory(id);
    expect(await reopened.sharedDirectoryStatus(id)).toBe("missing");
    if (when === "before registration") expect((await lstat(pending)).isDirectory()).toBe(true);
    else await expect(lstat(pending)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test.each(["empty", "replaced", "populated"])(
  "a failed first edit registration preserves %s directories safely",
  async (fault) => {
    const { runner, root, run, parent, submit, inspect, store } = await reviewFixture([
      approvalStep,
    ]);
    const folder = path.join(root, "runs", run.id),
      edits = path.join(folder, "artifact-edits");
    const { rename: original } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
    const { revision } = await store.write(run.id, "notes", "original");
    let failures = 0;
    const move = vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(to).endsWith(path.join(run.id, "shared-identities.json")) && !failures) {
        failures++;
        // The public name must remain free until its identity is durable.
        await expect(lstat(edits)).rejects.toMatchObject({ code: "ENOENT" });
        if (fault !== "empty") await mkdir(edits);
        if (fault === "populated") await writeFile(path.join(edits, "keep"), "keep");
        throw new Error("registration failed");
      }
      return original(from, to);
    });
    try {
      await expect(store.write(run.id, "notes", "late", revision)).rejects.toThrow(
        "registration failed",
      );
      expect(failures).toBe(1);
      const reopened = new WorkflowStore(root);
      expect(await readFile(path.join(folder, "shared", "notes"), "utf8")).toBe("original");
      if (fault !== "empty") {
        expect((await lstat(edits)).isDirectory()).toBe(true);
        if (fault === "populated")
          expect(await readFile(path.join(edits, "keep"), "utf8")).toBe("keep");
        await expect(reopened.write(run.id, "notes", "late", revision)).rejects.toThrow(/identity/);
        await expect(reopened.deleteSharedDirectory(run.id)).rejects.toThrow(/identity/);
        return;
      }
      expect(await reopened.list(run.id)).toEqual(["notes"]);
      expect(await reopened.readVersioned(run.id, "notes")).toEqual({
        contents: "original",
        revision,
      });
      await reopened.write(run.id, "notes", "correct", revision);
      await submit("ask");
      await expect.poll(() => inspect().status).toBe("done");
      expect(await reopened.read(run.id, approvalStep.output)).toBe(approved);
      expect(await reopened.read(run.id, "notes")).toBe("correct");
      await runner.deleteSharedDirectory(parent.id, run.id);
      expect(await reopened.list(run.id)).toBeUndefined();
    } finally {
      move.mockRestore();
      await runner.dispose();
    }
  },
);

test("the first versioned edit remains possible before a pending removal has moved any target", async () => {
  const root = await directory(),
    store = new WorkflowStore(root),
    id = randomUUID();
  await store.createSharedDirectory(id);
  const { revision } = await store.write(id, "notes", "one");
  const { rename: original } =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const move = vi.mocked(rename).mockImplementation(async (from, to) => {
    if (String(to).includes("shared-removals")) throw new Error("before move");
    return original(from, to);
  });
  try {
    await expect(store.deleteSharedDirectory(id)).rejects.toThrow("before move");
  } finally {
    move.mockRestore();
  }
  await store.write(id, "notes", "two", revision);
  expect(await store.read(id, "notes")).toBe("two");
  await store.deleteSharedDirectory(id);
  expect(await store.sharedDirectoryStatus(id)).toBe("missing");
  await expect(lstat(path.join(root, "runs", id, "artifact-edits"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("a trusted directory is still editable when cleanup fails before moving anything", async () => {
  const { root, store, parent, paseo, run, id } = await pendingCleanup();
  await saveBoundWorkflow(store, parent, run);
  const runner = new Orchestration(root);
  const { rename: original } =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const move = vi.mocked(rename).mockImplementation(async (from, to) => {
    if (String(to).includes("shared-removals")) throw new Error("before move");
    return original(from, to);
  });
  try {
    await runner.restore(paseo);
    expect(runner.inspect(parent.id)?.error).toContain("before move");
    expect(await store.hasRemovalProgress(id)).toBe(false);
    const { revision } = await runner.writeVersionedArtifact(parent.id, "fresh", "one", id, null);
    await runner.writeVersionedArtifact(parent.id, "fresh", "two", id, revision);
    expect(await store.read(id, "fresh")).toBe("two");
  } finally {
    move.mockRestore();
    await runner.dispose();
  }
});

test("a staged edit blocks versioned replacement without poisoning reads", async () => {
  const { root, store, parent, paseo, run, id, shared, checkIsolation } = await pendingCleanup();
  await saveBoundWorkflow(store, parent, run);
  const { revision } = await store.readVersioned(id, "notes");
  const { rm: original } =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const block = vi.mocked(rm).mockImplementation(async (file, opts) => {
    if (opts?.recursive && String(file).includes("shared-removals"))
      throw new Error("edit interrupted");
    return original(file, opts);
  });
  const runner = new Orchestration(root);
  try {
    await runner.restore(paseo);
    expect(runner.inspect(parent.id)?.error).toContain("edit interrupted");
    await expect(
      runner.writeVersionedArtifact(parent.id, "new.md", "late", id, null),
    ).rejects.toThrow(/cleanup/);
    await expect(store.write(id, "direct.md", "late")).rejects.toThrow(/cleanup/);
    await expect(
      runner.writeArtifact(parent.id, "notes", "overwritten", { runId: id }),
    ).rejects.toThrow(/cleanup/);
    await expect(
      runner.writeVersionedArtifact(parent.id, "notes", "late", id, revision),
    ).rejects.toThrow();
    await expect(lstat(path.resolve(shared, "../artifact-edits"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await runner.artifacts(parent.id, id)).toEqual({
      files: ["notes"],
      directoryDeletionPending: true,
    });
    expect(await runner.readVersionedArtifact(parent.id, "notes", id)).toEqual({
      contents: "edited",
      revision,
    });
    expect(await store.read(id, "notes")).toBe("edited");
    await expect(runner.deleteSharedDirectory(parent.id, id)).rejects.toThrow("edit interrupted");
  } finally {
    block.mockRestore();
    await runner.dispose();
  }
  const after = new Orchestration(root);
  try {
    await after.restore(paseo);
    expect(after.inspect(parent.id)?.execution?.at(-1)?.status).toBe("done");
    expect(await readdir(path.join(root, "shared-removals"))).toEqual([]);
    await checkIsolation();
  } finally {
    await after.dispose();
  }
});

test("journal creation failure allows a cleanup retry without replaying an approval", async () => {
  const { runner, parent, submit, inspect, run, store, root, paseo } = await reviewFixture([
    approvalStep,
    cleanup,
  ]);
  const { link: original } =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let attempted = false;
  const fault = vi.mocked(link).mockImplementation(async (from, to) => {
    if (!attempted && String(to).endsWith("shared-cleanup.json")) {
      attempted = true;
      throw new Error("journal unavailable");
    }
    return original(from, to);
  });
  try {
    await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
    await submit("ask");
    await expect.poll(() => ["done", "failed"].includes(inspect().status)).toBe(true);
    expect(attempted).toBe(true);
    expect(inspect()).toMatchObject({ status: "done", error: "journal unavailable" });
    expect((await store.load(run.id))?.run.execution?.at(-1)?.status).toBe("failed");
    expect(await store.read(run.id, approvalStep.output)).toBe(approved);
    expect((await runner.workflowHistory(parent.id))[0].sharedDirectory).toBeDefined();
  } finally {
    fault.mockRestore();
    await runner.dispose();
  }
  const after = new Orchestration(root);
  const execute = vi.spyOn(StructuredWorkflow.prototype, "execute");
  try {
    await after.restore(paseo);
    await after.deleteSharedDirectory(parent.id, run.id);
    expect(execute).not.toHaveBeenCalled();
    expect((await store.load(run.id))?.run.execution?.at(-1)?.status).toBe("done");
    expect(await store.list(run.id)).toBeUndefined();
  } finally {
    execute.mockRestore();
    await after.dispose();
  }
});

test.each(["   ", "x".repeat(6001), { large: "字".repeat(6100) }])(
  "free Python preserves the full return value and publishes a readable summary %#",
  async (value) => {
    const root = await directory(),
      store = new WorkflowStore(root);
    const parent = { id: randomUUID(), cwd: root, provider: "codex", model: "gpt-5.4" };
    const notices: string[] = [];
    const worker = {
      id: randomUUID(),
      cwd: root,
      run: async () => ({ status: "idle", lastMessage: JSON.stringify(value) }),
    };
    const paseo = {
      agents: {
        create: async () => worker,
        ref: () => ({
          refresh: async () => ({ agent: parent }),
          timeline: { refetch: async () => ({ entries: [] }) },
          send: async (text: string) => {
            notices.push(text);
          },
        }),
      },
    } as unknown as PaseoApi;
    const runner = new Orchestration(root),
      controller = new AbortController();
    const snapshots: Run[] = [];
    const script =
      'value = await agent("work", schema={"type": "' +
      (typeof value === "string" ? "string" : "object") +
      '"})\nassert value == args["expected"]\nlog("verified")';
    try {
      await runner.launch(
        parent.id,
        {
          mode: "workflow",
          request: "Python",
          script,
          args: { expected: value },
          forceReview: true,
        },
        paseo,
      );
      const draft = runner.inspect(parent.id)!;
      runner.observe(
        parent.id,
        (r) => {
          if (r) snapshots.push(structuredClone(r));
        },
        controller.signal,
      );
      const hold = await holdRunWrite(draft.id, "done");
      try {
        await runner.approve(parent.id, draft.id, draft.digest, { autoOptimize: false });
        await hold.started;
        expect(notices).toEqual([]);
        expect(runner.inspect(parent.id)?.status).toBe("running");
        expect(snapshots.at(-1)?.status).toBe("running");
      } finally {
        hold.release();
        hold.restore();
      }
      await expect.poll(() => notices.length).toBeGreaterThan(0);
      await expect.poll(() => runner.inspect(parent.id)?.status).toBe("done");
      const saved = (await store.load(draft.id))!.run;
      expect(saved.status).toBe("done");
      expect(saved.turns?.[0].summary).toBe(
        typeof value === "string" ? value : JSON.stringify(value),
      );
      expect(saved.logs?.at(-1)?.text).toBe("verified");
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("workflow finished");
      expect(snapshots.every((run) => observeRun.event.safeParse({ run }).success)).toBe(true);
      expect(snapshots.filter((r) => r.status === "failed")).toHaveLength(0);
      const after = new Orchestration(root);
      try {
        await after.restore(paseo);
        expect(after.inspect(parent.id)?.status).toBe("done");
        expect(notices).toHaveLength(1);
      } finally {
        await after.dispose();
      }
    } finally {
      controller.abort();
      await runner.dispose();
    }
  },
);

test.each(["refused", "lost acknowledgement", "first write", "persistent write"])(
  "Python completion isolates %s without rerunning work",
  async (fault) => {
    const root = await directory();
    const parent = { id: randomUUID(), cwd: root, provider: "codex", model: "gpt-5.4" };
    const worker = {
      id: randomUUID(),
      cwd: root,
      run: vi.fn(async () => ({
        status: "idle",
        lastMessage: JSON.stringify("   "),
      })),
    };
    const delivered: string[] = [];
    const send = vi.fn(async (text: string) => {
      if (fault === "refused") throw new Error(fault);
      delivered.push(text);
      if (fault === "lost acknowledgement") throw new Error(fault);
    });
    const paseo = {
      agents: {
        create: async () => worker,
        ref: () => ({
          refresh: async () => ({ agent: parent }),
          timeline: { refetch: async () => ({ entries: [] }) },
          send,
        }),
      },
    } as unknown as PaseoApi;
    const runner = new Orchestration(root),
      after = new Orchestration(root);
    const controller = new AbortController();
    const events: Run[] = [];
    const { rename: original } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const warning = vi.spyOn(console, "warn");
    let writes = 0;
    const move = vi.mocked(rename).mockImplementation(async (from, to) => {
      if (
        String(to).endsWith("run.json") &&
        JSON.parse(await readFile(from, "utf8")).run.status === "done"
      ) {
        writes++;
        expect(events.at(-1)?.status).toBe("running");
        expect(send).not.toHaveBeenCalled();
        if (fault === "persistent write" || (fault === "first write" && writes === 1))
          throw new Error("commit unavailable");
      }
      await original(from, to);
    });
    try {
      const script =
        'value = await agent("work", schema={"type":"string"})\nassert value == "   "\nlog("verified")';
      await runner.launch(
        parent.id,
        { mode: "workflow", request: "Python", script, forceReview: true },
        paseo,
      );
      const draft = runner.inspect(parent.id)!;
      runner.observe(
        parent.id,
        (r) => {
          if (r) events.push(structuredClone(r));
        },
        controller.signal,
      );
      await runner.approve(parent.id, draft.id, draft.digest!, { autoOptimize: false });
      await expect.poll(() => send.mock.settledResults[0]?.type).toBeTruthy();
      const failed = fault === "persistent write";
      const expected = failed ? "failed" : "done";
      const saved = (await new WorkflowStore(root).load(draft.id))!.run;
      expect(runner.inspect(parent.id)?.status).toBe(expected);
      expect(saved.status).toBe(expected);
      expect(saved.turns?.[0].summary).toBe("   ");
      expect(saved.logs?.at(-1)?.text).toBe("verified");
      expect(
        events.filter((r) => ["done", "failed"].includes(r.status)).map((r) => r.status),
      ).toEqual([expected]);
      expect(events.every((run) => observeRun.event.safeParse({ run }).success)).toBe(true);
      expect((await runner.workflowHistory(parent.id))[0].status).toBe(expected);
      if (failed) expect(saved.error).toMatch(/commit unavailable/);
      await after.restore(paseo);
      expect(after.inspect(parent.id)?.status).toBe(expected);
      expect(worker.run).toHaveBeenCalledTimes(1);
      expect(writes).toBe(fault.endsWith("write") ? 2 : 1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toContain(failed ? "commit unavailable" : "workflow finished");
      expect(delivered).toHaveLength(fault === "refused" ? 0 : 1);
      if (!fault.endsWith("write"))
        expect(warning).toHaveBeenCalledWith(
          expect.stringMatching(/notification/i),
          draft.id,
          expect.objectContaining({ message: fault }),
        );
    } finally {
      controller.abort();
      move.mockRestore();
      warning.mockRestore();
      await after.dispose();
      await runner.dispose();
    }
  },
);

test.each([false, true])(
  "member and history see cleanup in progress until its receipt commits, failure=%s",
  async (failure) => {
    const { root, store, run, parent, paseo, id } = await pendingCleanup();
    const member = randomUUID();
    run.status = "running";
    run.coordinator = parent.id;
    run.members.push({ id: "worker", agentId: member, status: "done", phase: 0 });
    run.execution!.unshift({
      key: "shared-directory",
      nodeId: "shared-directory",
      kind: "shared-directory",
      label: "Files",
      status: "done",
    });
    await saveBoundWorkflow(store, parent, run);
    const runner = new Orchestration(root),
      controller = new AbortController();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const { rm: original } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const block = vi.mocked(rm).mockImplementation(async (file, opts) => {
      if (opts?.recursive && String(file).includes("shared-removals")) {
        entered.resolve();
        await release.promise;
        if (failure) throw new Error("cleanup denied");
      }
      return original(file, opts);
    });
    const observed: Run[] = [];
    const capture = (r: Run | null) => {
      if (r) observed.push(structuredClone(r));
    };
    try {
      await runner.restore(paseo);
      await entered.promise;
      const receipt = await holdRunWrite(id, "done");
      try {
        for (const agent of [parent.id, member]) {
          runner.observe(agent, capture, controller.signal);
          expect(runner.inspect(agent)?.status).toBe("running");
        }
        expect((await runner.workflowHistory(parent.id))[0].status).toBe("running");
        release.resolve();
        await receipt.started;
        runner.observe(member, capture, controller.signal);
        expect((await runner.workflowHistory(parent.id))[0].status).toBe("running");
        expect(observed.every((s) => s.status === "running")).toBe(true);
      } finally {
        release.resolve();
        receipt.release();
        receipt.restore();
      }
      await expect.poll(() => runner.inspect(member)?.status).toBe("done");
      const first = observed.find((s) => ["done", "failed", "canceled"].includes(s.status))!;
      expect(first.execution?.at(-1)?.status).toBe(failure ? "failed" : "done");
      expect(runner.inspect(member)?.error).toBe(failure ? "cleanup denied" : undefined);
      expect(first.error).toBe(runner.inspect(parent.id)?.error);
      expect((await runner.workflowHistory(parent.id))[0].status).toBe("done");
    } finally {
      release.resolve();
      controller.abort();
      block.mockRestore();
      await runner.dispose();
    }
  },
);

test.each(["receipt", "path"])(
  "saving a script during cleanup retry preserves both durable changes, first=%s",
  async (first) => {
    const { root, store, parent, paseo, run, id, checkIsolation } = await pendingCleanup();
    run.digest = scriptDigest(run.script!);
    await saveBoundWorkflow(store, parent, run);
    const staging = path.join(root, "shared-removals");
    await writeFile(staging, "obstacle");
    const runner = new Orchestration(root),
      controller = new AbortController();
    const events: Run[] = [];
    await runner.restore(paseo);
    expect(runner.inspect(parent.id)?.execution?.at(-1)?.status).toBe("failed");
    await rm(staging);
    runner.observe(
      parent.id,
      (r) => {
        if (r) events.push(structuredClone(r));
      },
      controller.signal,
    );
    const hold = await holdRunWrite(id, "done");
    const removed = Promise.withResolvers<void>();
    const original = WorkflowStore.prototype.deleteSharedDirectory;
    const deletion = vi
      .spyOn(WorkflowStore.prototype, "deleteSharedDirectory")
      .mockImplementation(async function (this: WorkflowStore, ...args) {
        await original.apply(this, args);
        removed.resolve();
      });
    const save = () => runner.save(parent.id, id, run.digest!, "copy.py");
    const retry = () => runner.deleteSharedDirectory(parent.id, id);
    try {
      const a = first === "receipt" ? retry() : save();
      await hold.started;
      const b = first === "receipt" ? save() : retry();
      if (first === "receipt") {
        await expect
          .poll(() => readFile(path.join(root, "copy.py"), "utf8").catch(() => undefined))
          .toBe(run.script);
      } else await removed.promise;
      hold.release();
      await Promise.all([a, b]);
      const saved = (await store.load(id))!.run;
      expect(saved.path).toBe("copy.py");
      expect(saved.execution?.at(-1)?.status).toBe("done");
      expect(events.at(-1)?.path).toBe("copy.py");
      expect(events.at(-1)?.execution?.at(-1)?.status).toBe("done");
      expect((await runner.workflowHistory(parent.id))[0]).toMatchObject({
        path: "copy.py",
        sharedDirectory: undefined,
      });
      await checkIsolation();
    } finally {
      hold.release();
      hold.restore();
      deletion.mockRestore();
      controller.abort();
      await runner.dispose();
    }
  },
);

test.each(["copy", "receipt"])(
  "a late copy and historical retry merge with %s first",
  async (first) => {
    const { root, store, parent, paseo, run, id, checkIsolation } = await pendingCleanup();
    run.digest = scriptDigest(run.script!);
    await saveBoundWorkflow(store, parent, run);
    const stage = path.join(root, "shared-removals");
    await writeFile(stage, "obstacle");
    const runner = new Orchestration(root);
    await runner.restore(paseo);
    expect(runner.inspect(parent.id)?.execution?.at(-1)?.status).toBe("failed");
    await rm(stage);
    const { link: original } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const copying = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const blocked = vi.mocked(link).mockImplementation(async (from, to) => {
      if (String(to) === path.join(root, "copy.py")) {
        copying.resolve();
        await release.promise;
      }
      return original(from, to);
    });
    const deleting = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    const remove = WorkflowStore.prototype.deleteSharedDirectory;
    const hold = vi
      .spyOn(WorkflowStore.prototype, "deleteSharedDirectory")
      .mockImplementation(async function (this: WorkflowStore, ...args) {
        deleting.resolve();
        await resume.promise;
        await remove.apply(this, args);
      });
    try {
      const saving = runner.save(parent.id, id, run.digest, "copy.py");
      await copying.promise;
      await runner.launch(
        parent.id,
        { mode: "workflow", script: run.script, request: "Next", forceReview: true },
        paseo,
      );
      const next = structuredClone(runner.inspect(parent.id));
      const retry = runner.deleteSharedDirectory(parent.id, id);
      await deleting.promise;
      if (first === "copy") {
        release.resolve();
        await saving;
      } else {
        resume.resolve();
        await retry;
      }
      release.resolve();
      resume.resolve();
      await Promise.all([retry, saving]);
      const saved = (await store.load(id))!.run;
      expect(saved.path).toBe("copy.py");
      expect(saved.execution?.at(-1)?.status).toBe("done");
      expect((await runner.workflowHistory(parent.id)).find((x) => x.runId === id)).toMatchObject({
        status: "done",
        path: "copy.py",
        sharedDirectory: undefined,
      });
      expect(await readFile(path.join(root, "copy.py"), "utf8")).toBe(run.script);
      expect(runner.inspect(parent.id)).toEqual(next);
      await checkIsolation();
    } finally {
      release.resolve();
      resume.resolve();
      blocked.mockRestore();
      hold.mockRestore();
      await runner.dispose();
    }
  },
);

test("a failed receipt stays actionable after another run takes over without restart", async () => {
  const { root, store, parent, paseo, run, id, shared, checkIsolation } = await pendingCleanup();
  await saveBoundWorkflow(store, parent, run);
  const runner = new Orchestration(root),
    after = new Orchestration(root);
  const original = WorkflowStore.prototype.save;
  let failed = false;
  const fault = vi
    .spyOn(WorkflowStore.prototype, "save")
    .mockImplementation(async function (this: WorkflowStore, owner, snapshot) {
      if (!failed && snapshot.id === id && snapshot.execution?.at(-1)?.status === "done") {
        failed = true;
        throw new Error("receipt unavailable");
      }
      await original.call(this, owner, snapshot);
    });
  try {
    await runner.restore(paseo);
    expect(runner.inspect(parent.id)?.error).toContain("receipt unavailable");
    await runner.launch(
      parent.id,
      { mode: "workflow", script: run.script, request: "Next", forceReview: true },
      paseo,
    );
    const next = structuredClone(runner.inspect(parent.id));
    await mkdir(shared);
    await writeFile(path.join(shared, "keep.txt"), "replacement");
    const history = async () =>
      (await runner.workflowHistory(parent.id)).find((r) => r.runId === id);
    expect(await history()).toMatchObject({
      status: "done",
      sharedDirectory: shared,
      cleanupError: "receipt unavailable",
    });
    expect(await runner.artifacts(parent.id, id)).toMatchObject({ directoryDeletionPending: true });
    await runner.deleteSharedDirectory(parent.id, id);
    expect(await history()).toMatchObject({ status: "done", sharedDirectory: undefined });
    expect((await store.load(id))?.run.execution?.at(-1)?.status).toBe("done");
    expect(runner.inspect(parent.id)).toEqual(next);
    await after.restore(paseo);
    expect(await readFile(path.join(shared, "keep.txt"), "utf8")).toBe("replacement");
    await checkIsolation();
  } finally {
    fault.mockRestore();
    await runner.dispose();
    await after.dispose();
  }
});

test("unregistered edit directories are never adopted or reaped", async () => {
  const root = await directory(),
    store = new WorkflowStore(root),
    id = randomUUID();
  const shared = await store.createSharedDirectory(id);
  const file = await store.write(id, "notes", "original");
  const foreign = path.resolve(shared, "../artifact-edits", "retired-" + randomUUID());
  await mkdir(foreign, { recursive: true });
  await writeFile(path.join(foreign, "keep.txt"), "keep");
  await expect(store.write(id, "notes", "late", file.revision)).rejects.toThrow(/identity/);
  await expect(store.deleteSharedDirectory(id)).rejects.toThrow(/identity/);
  expect(await readFile(path.join(foreign, "keep.txt"), "utf8")).toBe("keep");
  expect(await readFile(path.join(shared, "notes"), "utf8")).toBe("original");
});

test("a failed business checkpoint cannot start cleanup", async () => {
  const { runner, store, run, submit, parent, inspect, root } = await reviewFixture([
    approvalStep,
    cleanup,
  ]);
  const { rename: original } =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let failed = false;
  const fault = vi.mocked(rename).mockImplementation(async (from, to) => {
    if (
      !failed &&
      String(to).endsWith(path.join(run.id, "run.json")) &&
      JSON.parse(await readFile(from, "utf8")).run.status === "done"
    ) {
      failed = true;
      throw new Error("checkpoint failed");
    }
    return original(from, to);
  });
  try {
    await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
    await submit("ask");
    await expect.poll(async () => (await store.load(run.id))?.run.status).toBe("failed");
    expect(inspect().error).toContain("checkpoint failed");
    expect(await store.read(run.id, approvalStep.output)).toBe(approved);
    await expect(
      lstat(path.join(root, "runs", run.id, "shared-cleanup.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(runner.deleteSharedDirectory(parent.id, run.id)).rejects.toThrow("completes");
  } finally {
    fault.mockRestore();
    await runner.dispose();
  }
});

test("refuses an unreadable success record before removing materials", async () => {
  const { store, parent, run, id } = await pendingCleanup();
  run.members.push({ id: "bad", phase: 1, status: "done", result: { summary: " " } });
  await expect(store.save(parent.id, run)).rejects.toThrow();
  expect(await store.read(id, "notes")).toBe("edited");
});

test("end is optional, unique, strict and last at the top level", () => {
  const script = workflowSource({ version: 1, nodes: [approvalStep, cleanup] });
  expect(parseWorkflowSource(script)?.nodes).toEqual([approvalStep, cleanup]);
  expect(scriptDigest(script)).not.toBe(
    scriptDigest(workflowSource({ version: 1, nodes: [approvalStep, end] })),
  );
  for (const nodes of [
    [end, approvalStep],
    [end, { ...cleanup, id: "another" }],
    [{ ...end, path: "other" }],
    [{ ...end, cleanupSharedDirectory: "true" }],
    [{ kind: "parallel", id: "group", label: "Group", branches: [[end], [approvalStep]] }],
    [
      {
        kind: "condition",
        id: "if",
        label: "If",
        condition: { file: "a", equals: true },
        whenTrue: [end],
        otherwise: [],
      },
    ],
    [
      {
        kind: "loop",
        id: "repeat",
        label: "Repeat",
        maxIterations: 1,
        until: { file: "a", equals: true },
        body: [approvalStep],
        onLimit: [end],
      },
    ],
  ])
    expect(workflowDefinition.safeParse({ version: 1, nodes }).success).toBe(false);
});

test("end keeps files by default and manual cleanup still requires a completed, owned run", async () => {
  const { runner, inspect, submit, run, store, parent } = await reviewFixture([approvalStep, end]);
  try {
    await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
    await expect(runner.deleteSharedDirectory(parent.id, run.id)).rejects.toThrow("completes");
    await submit("ask");
    await expect.poll(() => inspect().status).toBe("done");
    expect(await store.read(run.id, approvalStep.output)).toBe(approved);
    await expect(runner.deleteSharedDirectory(randomUUID(), run.id)).rejects.toThrow("unavailable");
    await runner.deleteSharedDirectory(parent.id, run.id);
    expect(await store.list(run.id)).toBeUndefined();
  } finally {
    await runner.dispose();
  }
});

test("end cleanup waits for both reviews and durable success, preserving receipts and other runs", async () => {
  const reviews = parallelReviews();
  const group = reviews[0];
  if (group.kind !== "parallel") throw new Error("Expected parallel reviews");
  group.branches[0] = [{ ...approvalStep, inputs: ["notes.md"] }];
  const { runner, inspect, submit, run, store, parent, root } = await reviewFixture([
    ...reviews,
    cleanup,
  ]);
  const other = randomUUID();
  const sentinel = path.join(root, "project.txt");
  const hold = await holdRunWrite(run.id, "done");
  try {
    await store.createSharedDirectory(other);
    await store.write(other, approvalStep.output, "other");
    await writeFile(sentinel, "project");
    await expect
      .poll(() => inspect().execution?.filter((step) => step.status === "waiting"))
      .toHaveLength(2);
    const { revision } = await store.write(run.id, "notes.md", "Review me");
    await submit("ask", approved, { "notes.md": revision });
    expect(await store.read(run.id, approvalStep.output)).toBe(approved);
    expect(await store.read(run.id, "notes.md")).toBe("Review me");
    await submit("other");
    await hold.started;
    expect(await store.read(run.id, "second.json")).toBe(approved);
    hold.release();
    await expect
      .poll(async () => (await store.load(run.id))?.run.execution?.at(-1))
      .toMatchObject({ kind: "end", status: "done" });
    expect(await runner.artifacts(parent.id, run.id)).toEqual({
      files: [],
      directoryDeleted: true,
    });
    expect((await runner.workflowHistory(parent.id))[0].sharedDirectory).toBeUndefined();
    expect(
      (await store.load(run.id))?.run.execution?.find((step) => step.key === "ask")?.answer,
    ).toBe(approved);
    await expect(
      runner.writeVersionedArtifact(parent.id, "late", "ignore", run.id, null),
    ).rejects.toThrow();
    expect(await store.list(run.id)).toBeUndefined();
    expect(await store.read(other, approvalStep.output)).toBe("other");
    expect(await readFile(sentinel, "utf8")).toBe("project");
  } finally {
    hold.release();
    hold.restore();
    await runner.dispose();
  }
});

test.each(["cancel", "reject", "failure", "continue"])("end cleanup after %s", async (action) => {
  const nodes: WorkflowDefinition["nodes"] = [
    { ...approvalStep, onReject: action === "continue" ? "continue" : "stop" },
  ];
  if (action === "failure")
    nodes.push({
      kind: "condition",
      id: "missing",
      label: "Missing",
      condition: { file: "absent", equals: true },
      whenTrue: [],
      otherwise: [],
    });
  const { runner, inspect, submit, run, store, parent } = await reviewFixture([...nodes, cleanup]);
  try {
    await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
    await store.write(run.id, "notes", "saved");
    if (action === "cancel") await runner.cancel(parent.id, run.id);
    else await submit("ask", action === "failure" ? approved : '{"approved":false,"values":{}}');
    if (action === "continue") {
      await expect.poll(() => store.sharedDirectoryStatus(run.id)).toBe("missing");
      expect(inspect().status).toBe("done");
    } else {
      await expect.poll(() => inspect().status).toBe(action === "failure" ? "failed" : "canceled");
      expect(await store.read(run.id, "notes")).toBe("saved");
    }
  } finally {
    await runner.dispose();
  }
});

test("end cleanup failure is visible and staged removal resumes without replaying the workflow", async () => {
  const { runner, inspect, submit, run, store, root, paseo, parent } = await reviewFixture([
    approvalStep,
    cleanup,
  ]);
  const { rm: original } =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const remove = vi.mocked(rm).mockImplementation(async (target, options) => {
    if (
      options?.recursive &&
      String(target).includes("shared-removals") &&
      String(target).includes(run.id)
    )
      throw new Error("Interrupted removal");
    return original(target, options);
  });
  try {
    await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
    await submit("ask");
    await expect
      .poll(async () => (await store.load(run.id))?.run.execution?.at(-1))
      .toMatchObject({ status: "failed", error: "Interrupted removal" });
    expect(inspect().status).toBe("done");
    expect(await runner.artifacts(parent.id, run.id)).toMatchObject({
      directoryDeletionPending: true,
    });
  } finally {
    remove.mockRestore();
    await runner.dispose();
  }
  const resumed = new Orchestration(root);
  const execute = vi.spyOn(StructuredWorkflow.prototype, "execute");
  try {
    await resumed.restore(paseo);
    expect(execute).not.toHaveBeenCalled();
    expect(await store.sharedDirectoryStatus(run.id)).toBe("missing");
    expect(resumed.inspect(parent.id)?.execution?.at(-1)).toMatchObject({
      kind: "end",
      status: "done",
    });
    expect(resumed.inspect(parent.id)?.execution?.find((step) => step.key === "ask")?.answer).toBe(
      approved,
    );
  } finally {
    execute.mockRestore();
    await resumed.dispose();
  }
});

test("a committed end resumes after shutdown even if another run now owns the panel", async () => {
  const { runner, inspect, submit, store, parent, run, root, paseo } = await reviewFixture([
    approvalStep,
    cleanup,
  ]);
  const hold = await holdRunWrite(run.id, "done");
  try {
    await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
    await submit("ask");
    await hold.started;
    const stopping = runner.dispose();
    hold.release();
    await stopping;
    expect(await store.read(run.id, approvalStep.output)).toBe(approved);
    expect((await store.load(run.id))?.run.execution?.at(-1)?.status).toBe("running");
  } finally {
    hold.release();
    hold.restore();
    await runner.dispose();
  }
  const next = randomUUID();
  const sharedDirectory = await store.createSharedDirectory(next);
  await store.write(next, approvalStep.output, "later");
  await store.save(parent.id, { ...run, id: next, startedAt: 1, sharedDirectory, status: "done" });
  const resumed = new Orchestration(root);
  try {
    await resumed.restore(paseo);
    expect(resumed.inspect(parent.id)?.id).toBe(next);
    expect(await store.read(next, approvalStep.output)).toBe("later");
    expect(await store.list(run.id)).toBeUndefined();
    expect((await store.load(run.id))?.run.execution?.at(-1)?.status).toBe("done");
  } finally {
    await resumed.dispose();
  }
});

test("a redirected shared directory blocks end cleanup until the owner retries", async () => {
  const { runner, inspect, submit, store, parent, run } = await reviewFixture([
    approvalStep,
    cleanup,
  ]);
  const other = randomUUID();
  const target = await store.createSharedDirectory(other);
  await store.write(other, "notes", "keep");
  const hold = await holdRunWrite(run.id, "done");
  try {
    await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
    await submit("ask");
    await hold.started;
    const shared = inspect().sharedDirectory!;
    await rename(shared, shared + ".backup");
    await symlink(target, shared, "junction");
    hold.release();
    await expect
      .poll(async () => (await store.load(run.id))?.run.execution?.at(-1))
      .toMatchObject({ status: "failed", error: "Invalid workflow shared directory." });
    expect(await store.read(other, "notes")).toBe("keep");
    await rm(shared);
    await rename(shared + ".backup", shared);
    await runner.deleteSharedDirectory(parent.id, run.id);
    expect(await store.list(run.id)).toBeUndefined();
    expect((await store.load(run.id))?.run.execution?.at(-1)).toEqual({
      key: end.id,
      nodeId: end.id,
      label: end.label,
      kind: "end",
      status: "done",
    });
    expect(await store.read(other, "notes")).toBe("keep");
  } finally {
    hold.release();
    hold.restore();
    await runner.dispose();
  }
});

test("changing the end cleanup option invalidates approval of the old script", async () => {
  const root = await directory();
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  const runner = new Orchestration(root);
  try {
    const script = workflowSource({ version: 1, nodes: [end] });
    await runner.submitAgentWorkflow(parent.id, { task: "Review", script }, paseo);
    const { runId, digest } = runner.workflowDraft(parent.id).base;
    await runner.revise(parent.id, runId, digest, workflowSource({ version: 1, nodes: [cleanup] }));
    await expect(runner.approve(parent.id, runId, digest)).rejects.toThrow(
      "Review the current script",
    );
    expect(runner.inspect(parent.id)?.status).toBe("approval");
  } finally {
    await runner.dispose();
  }
});

test("restores an accepted legacy answer without publishing an empty waiting step", async () => {
  const answer = "Previously accepted";
  const original = WorkflowStore.prototype.save;
  const snapshots: (string | undefined)[] = [];
  const spy = vi
    .spyOn(WorkflowStore.prototype, "save")
    .mockImplementation(function (this: WorkflowStore, owner, run) {
      snapshots.push(run.execution?.find((step) => step.key === "ask")?.answer);
      return original.call(this, owner, run);
    });
  try {
    const { runner, inspect, store, run } = await reviewFixture(
      [legacyStep],
      [{ key: "ask", nodeId: "ask", kind: "user-input", label: "Ask", status: "waiting", answer }],
    );
    try {
      await expect.poll(() => inspect().status).toBe("done");
      expect(await store.read(run.id, legacyStep.output)).toBe(answer);
      expect(snapshots.length).toBeGreaterThan(1);
      expect(snapshots.every((value) => value === answer)).toBe(true);
    } finally {
      await runner.dispose();
    }
  } finally {
    spy.mockRestore();
  }
});

test("saving a script while approving a parallel branch cannot overwrite the decision", async () => {
  const { runner, inspect, submit, parent, store, run } = await reviewFixture(parallelReviews());
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = WorkflowStore.prototype.commitInput;
  const spy = vi
    .spyOn(WorkflowStore.prototype, "commitInput")
    .mockImplementation(async function (this: WorkflowStore, input) {
      started.resolve();
      await release.promise;
      return original.call(this, input);
    });
  try {
    await expect
      .poll(() => inspect().execution?.filter((step) => step.status === "waiting"))
      .toHaveLength(2);
    const commit = submit("ask");
    await started.promise;
    const copy = runner.save(parent.id, run.id, run.digest!, "copy.py");
    try {
      await expect.poll(() => inspect().path).toBe("copy.py");
    } finally {
      release.resolve();
    }
    await Promise.all([commit, copy]);
    const snapshot = (await store.load(run.id))!.run;
    expect(snapshot.path).toBe("copy.py");
    expect(snapshot.execution?.find((step) => step.key === "ask")).toMatchObject({
      status: "done",
      answer: approved,
    });
  } finally {
    release.resolve();
    spy.mockRestore();
    await runner.dispose();
  }
});

test("a failed parallel commit preserves the old output and never leaks its answer into another snapshot", async () => {
  const { runner, inspect, submit, store, run } = await reviewFixture(parallelReviews());
  const { renameSync: original } = await vi.importActual<typeof import("node:fs")>("node:fs");
  try {
    await expect
      .poll(() => inspect().execution?.filter((step) => step.status === "waiting"))
      .toHaveLength(2);
    await store.write(run.id, legacyStep.output, "previous result");
    let fail = true;
    const mock = vi.mocked(renameSync).mockImplementation((source, target) => {
      if (fail && String(source).includes("input-") && String(target).endsWith("run.json")) {
        fail = false;
        throw new Error("Cannot publish checkpoint");
      }
      original(source, target);
    });
    try {
      const [a, b] = await Promise.allSettled([submit("ask"), submit("other")]);
      expect(a).toMatchObject({
        status: "rejected",
        reason: new Error("Cannot publish checkpoint"),
      });
      expect(b.status).toBe("fulfilled");
    } finally {
      mock.mockRestore();
    }
    expect(await store.read(run.id, legacyStep.output)).toBe("previous result");
    const disk = (await store.load(run.id))!.run.execution!;
    expect(disk.find((step) => step.key === "ask")?.answer).toBeUndefined();
    expect(disk.find((step) => step.key === "other")).toMatchObject({
      status: "done",
      answer: approved,
    });
    expect(inspect().execution?.find((step) => step.key === "ask")?.status).toBe("waiting");
    await submit("ask");
    await expect.poll(() => inspect().status).toBe("done");
    expect(await store.read(run.id, legacyStep.output)).toBe(approved);
  } finally {
    await runner.dispose();
  }
});

test.each(["new", "replace", "retirement failed"])(
  "a rolled back approval cannot invalidate a later decision after restart (%s)",
  async (mode) => {
    const { runner, inspect, submit, store, run, root, parent, paseo } =
      await reviewFixture(parallelReviews());
    const next = new Orchestration(root);
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const io = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    try {
      await expect
        .poll(() => inspect().execution?.filter((e) => e.status === "waiting"))
        .toHaveLength(2);
      if (mode !== "new") await store.write(run.id, "answer.json", "old");
      const dir = path.join(root, "runs", run.id);
      let stage = "";
      const move = vi.mocked(renameSync).mockImplementation((from, to) => {
        if (path.dirname(path.dirname(String(from))) === dir && to === path.join(dir, "run.json")) {
          stage = path.dirname(String(from));
          throw new Error("snapshot rejected");
        }
        if (stage && from === stage) {
          if (mode === "retirement failed") throw new Error("retirement denied");
          stage = String(to);
        }
        fs.renameSync(from, to);
      });
      const removed: string[] = [];
      const remove = vi.mocked(rm).mockImplementation(async (file, options) => {
        if (file === stage) {
          removed.push(stage);
          if (removed.length === 2) await io.rm(path.join(stage, "publication.json"));
          throw new Error("staging busy");
        }
        await io.rm(file, options);
      });
      try {
        await expect(submit("ask")).rejects.toThrow("snapshot rejected");
        if (mode !== "retirement failed")
          await expect(submit("ask")).rejects.toThrow("snapshot rejected");
      } finally {
        move.mockRestore();
        remove.mockRestore();
      }
      if (mode === "retirement failed") {
        await expect.poll(() => inspect().status).toBe("failed");
        expect(inspect().error).toContain("retirement denied");
        expect(await store.read(run.id, "answer.json")).toBe("old");
        expect(removed).toEqual([]);
        await runner.dispose();
        await next.restore(paseo);
        expect(next.inspect(parent.id)?.error).toContain("retirement denied");
        await expect(next.answer(parent.id, run.id, "other", approved)).rejects.toThrow();
        return;
      }
      expect(new Set(removed).size).toBe(2);
      expect(inspect().execution?.find((e) => e.key === "ask")?.answer).toBeUndefined();
      await submit("ask");
      await runner.dispose();
      await next.restore(paseo);
      expect(next.inspect(parent.id)?.status).toBe("running");
      expect(next.inspect(parent.id)?.execution?.find((e) => e.key === "ask")).toMatchObject({
        status: "done",
        answer: approved,
      });
      await next.answer(parent.id, run.id, "other", approved);
      await expect.poll(() => next.inspect(parent.id)?.status).toBe("done");
      expect(await store.read(run.id, "answer.json")).toBe(approved);
      expect(await store.read(run.id, "second.json")).toBe(approved);
    } finally {
      await runner.dispose();
      await next.dispose();
    }
  },
);

test.each([
  "delete",
  "edit twice",
  "changed",
  "wrong target",
  "partial",
  "still published",
  "explicit failure",
])("a completed retry with legacy staging preserves verified later work (%s)", async (mode) => {
  const { root, store, parent, runner, handle, paseo, inspect } = await retryFixture();
  const run = agentRun(handle.id, "read-only");
  const name = "routing.json";
  const shared = await store.createSharedDirectory(run.id);
  run.sharedDirectory = shared;
  const { revision } = await store.write(run.id, name, "prior");
  const target = path.join(shared, name);
  const stat = await lstat(target, { bigint: true });
  const original = [stat.dev, stat.ino, stat.birthtimeNs].join(".");
  const dir = path.join(root, "runs", run.id);
  const stage = path.join(dir, "input-" + randomUUID());
  await mkdir(stage);
  const work = run.execution![2]!;
  Object.assign(work, { attempt: 2, messageId: randomUUID(), extraOutputs: [name] });
  await writeFile(path.join(stage, "run.json"), JSON.stringify({ owner: parent.id, run }));
  await writeFile(
    path.join(stage, "publication.json"),
    JSON.stringify({
      runId: run.id,
      key: work.key,
      output: name,
      result: mode === "still published" ? original : "1.2.3",
      previous: mode === "still published" ? null : original,
    }),
  );
  delete work.extraOutputs;
  work.status = "done";
  run.status = "done";
  await saveBoundWorkflow(store, parent, run);
  if (mode === "edit twice") {
    const updated = await store.write(run.id, name, "edited", revision);
    await expect(store.write(run.id, name, "stale", revision)).rejects.toThrow();
    await store.write(run.id, name, "latest", updated.revision);
  } else if (mode === "changed") {
    await store.write(run.id, name, "unknown");
  } else if (mode === "explicit failure") {
    await writeFile(path.join(stage, "failure.txt"), "Rollback failed");
  } else if (mode !== "still published") {
    await store.deleteSharedDirectory(run.id);
    if (mode !== "delete") {
      const journal = path.join(dir, "shared-cleanup.json");
      const record = JSON.parse(await readFile(journal, "utf8"));
      if (mode === "partial") record.targets[0].phase = "staged";
      else record.targets[0].identity = "1.2.3";
      await writeFile(journal, JSON.stringify(record));
    }
  }
  try {
    await runner.restore(paseo);
    if (mode === "still published" || mode === "explicit failure") {
      expect(inspect().publicationIssue).toBe("unresolved");
      expect(await runner.artifacts(parent.id, run.id)).toMatchObject({
        publicationIssue: "unresolved",
        files: [name],
      });
      await expect(runner.readVersionedArtifact(parent.id, name, run.id)).rejects.toThrow();
      await expect(
        runner.writeVersionedArtifact(parent.id, name, "late", run.id, revision),
      ).rejects.toThrow();
    } else {
      expect((await store.load(run.id))?.run.status).toBe("done");
      expect(inspect().status).toBe("done");
      if (mode === "edit twice" || mode === "delete") {
        expect(inspect().publicationIssue).toBeUndefined();
        if (mode === "edit twice") expect(await store.read(run.id, name)).toBe("latest");
        else expect(await store.list(run.id)).toBeUndefined();
      } else {
        expect(inspect().publicationIssue).toBe("unverified");
        await expect(runner.deleteSharedDirectory(parent.id, run.id)).rejects.toThrow();
      }
    }
    expect(handle.startTurn).not.toHaveBeenCalled();
  } finally {
    await runner.dispose();
  }
});

test.each(["edit", "republish"] as const)(
  "a completed retry with legacy staging and no prior file preserves later %s",
  async (mode) => {
    const { root, store, parent, runner, handle, paseo, inspect } = await retryFixture();
    const run = agentRun(handle.id, "read-only");
    const name = "routing.json";
    const shared = await store.createSharedDirectory(run.id);
    run.sharedDirectory = shared;
    const dir = path.join(root, "runs", run.id);
    const stage = path.join(dir, "input-" + randomUUID());
    await mkdir(stage);
    const work = run.execution![2]!;
    Object.assign(work, { attempt: 2, messageId: randomUUID(), extraOutputs: [name] });
    await writeFile(path.join(stage, "run.json"), JSON.stringify({ owner: parent.id, run }));
    await writeFile(
      path.join(stage, "publication.json"),
      JSON.stringify({
        runId: run.id,
        key: work.key,
        output: name,
        result: "1.2.3",
        previous: null,
      }),
    );
    delete work.extraOutputs;
    work.status = "done";
    run.status = "done";
    await saveBoundWorkflow(store, parent, run);
    await store.write(run.id, name, "created");
    if (mode === "edit") {
      const { revision } = await store.readVersioned(run.id, name);
      await store.write(run.id, name, "edited", revision);
      expect(await store.read(run.id, name)).toBe("edited");
    } else {
      await store.commitArtifact(
        {
          owner: parent.id,
          run,
          output: name,
          key: work.key,
          assertCurrent: () => {},
          onCommit: () => {},
        },
        "republished",
      );
      expect(await store.read(run.id, name)).toBe("republished");
    }
    try {
      await runner.restore(paseo);
      expect((await store.load(run.id))?.run.status).toBe("done");
      expect(inspect().status).toBe("done");
      expect(inspect().publicationIssue).toBeUndefined();
      expect(await store.read(run.id, name)).toBe(mode === "edit" ? "edited" : "republished");
      expect(handle.startTurn).not.toHaveBeenCalled();
    } finally {
      await runner.dispose();
    }
  },
);

test.each(["before retirement", "later approval", "legacy approval", "unknown legacy"])(
  "startup reconciles interrupted input staging before resuming (%s)",
  async (mode) => {
    const { runner, inspect, submit, store, run, root, parent, paseo } =
      await reviewFixture(parallelReviews());
    const next = new Orchestration(root);
    const last = new Orchestration(root);
    try {
      await expect
        .poll(() => inspect().execution?.filter((e) => e.status === "waiting"))
        .toHaveLength(2);
      const dir = path.join(root, "runs", run.id);
      const scratch = path.join(dir, "input-" + randomUUID());
      await mkdir(scratch);
      const staged = (await store.load(run.id))!;
      Object.assign(staged.run.execution!.find((e) => e.key === "ask")!, {
        status: "done",
        answer: approved,
        decision: true,
      });
      await writeFile(path.join(scratch, "run.json"), JSON.stringify(staged));
      if (!mode.includes("legacy")) {
        await writeFile(
          path.join(scratch, "publication.json"),
          JSON.stringify({
            runId: run.id,
            key: "ask",
            output: "answer.json",
            previous: null,
            result: "1.2.3",
          }),
        );
      }
      if (mode.endsWith("approval")) await submit("ask");
      await runner.dispose();
      await next.restore(paseo);
      if (mode === "unknown legacy") {
        expect(next.inspect(parent.id)?.error).toContain(path.basename(scratch));
        expect((await store.load(run.id))?.run.status).toBe("running");
        await expect(next.answer(parent.id, run.id, "ask", approved)).rejects.toThrow(
          "Missing publication record",
        );
        return;
      }
      expect(next.inspect(parent.id)?.status).toBe("running");
      if (mode === "before retirement") await next.answer(parent.id, run.id, "ask", approved);
      await next.dispose();
      await last.restore(paseo);
      expect(last.inspect(parent.id)?.status).toBe("running");
      expect(last.inspect(parent.id)?.execution?.find((e) => e.key === "ask")?.answer).toBe(
        approved,
      );
      await last.answer(parent.id, run.id, "other", approved);
      await expect.poll(() => last.inspect(parent.id)?.status).toBe("done");
    } finally {
      await runner.dispose();
      await next.dispose();
      await last.dispose();
    }
  },
);

test("a stop decision blocks queued sibling approvals and stale submissions after restoration", async () => {
  const { runner, submit, inspect, store, run, root, paseo, parent } =
    await reviewFixture(parallelReviews());
  try {
    await expect
      .poll(() => inspect().execution?.filter((step) => step.status === "waiting"))
      .toHaveLength(2);
    const [first, other] = await Promise.allSettled([
      submit("ask", '{"approved":false,"values":{}}'),
      submit("other"),
    ]);
    expect(first.status).toBe("fulfilled");
    expect(other.status).toBe("rejected");
    await expect.poll(() => inspect().status).toBe("canceled");
  } finally {
    await runner.dispose();
  }
  for (const status of ["canceled", "failed"] as const) {
    const snapshot = (await store.load(run.id))!;
    await store.save(parent.id, { ...snapshot.run, status });
    const resumed = new Orchestration(root);
    try {
      await resumed.restore(paseo);
      await expect(resumed.answer(parent.id, run.id, "other", approved)).rejects.toThrow(
        "no longer running",
      );
      expect(await store.list(run.id)).not.toContain("second.json");
    } finally {
      await resumed.dispose();
    }
  }
});

test("restoration drops uncommitted approvals and verifies all files through publication", async () => {
  const inputs = ["first.txt", "second.txt"];
  const { runner, submit, inspect, store, run } = await reviewFixture(
    [{ ...approvalStep, inputs }],
    [
      {
        key: "ask",
        nodeId: "ask",
        kind: "approval",
        label: "Approval",
        status: "waiting",
        answer: approved,
      },
    ],
  );
  try {
    await expect
      .poll(() => inspect().execution?.find((step) => step.key === "ask")?.question)
      .toBe(legacyStep.question);
    expect(inspect().execution?.find((step) => step.key === "ask")?.answer).toBeUndefined();
    const revisions: Record<string, string> = {};
    for (const name of inputs)
      revisions[name] = (await store.write(run.id, name, "Version 1")).revision;
    const { lstat: original } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const mock = vi.mocked(lstat).mockImplementation(async (file, ...options) => {
      if (String(file).endsWith("second.txt"))
        await writeFile(path.join(inspect().sharedDirectory!, "first.txt"), "Version 2");
      return original(file, ...options);
    });
    try {
      await expect(submit("ask", approved, revisions)).rejects.toThrow("changed");
    } finally {
      mock.mockRestore();
    }
    expect(await store.list(run.id)).not.toContain(legacyStep.output);
    revisions["first.txt"] = (await store.readVersioned(run.id, "first.txt")).revision;
    await submit("ask", approved, revisions);
    await expect.poll(() => inspect().status).toBe("done");
  } finally {
    await runner.dispose();
  }
});

test("resumes the same pending input and preserves the bounded loop cursor", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  let run: Run = {
    id: randomUUID(),
    mode: "workflow",
    request: "User-controlled retry",
    status: "running",
    members: [],
    posts: [],
    definition: {
      version: 1,
      nodes: [
        {
          id: "loop",
          label: "Review",
          kind: "loop",
          maxIterations: 2,
          until: { file: "answer.txt", equals: "yes" },
          body: [
            {
              id: "ask",
              label: "Ask",
              kind: "user-input",
              question: "Approved?",
              output: "answer.txt",
            },
          ],
          onLimit: [],
        },
      ],
    },
  };
  const execution = (signal: AbortSignal): Execution => ({
    run,
    parent,
    signal,
    publish() {},
    create: () => {
      throw new Error("Unexpected Agent creation");
    },
    ref: () => {
      throw new Error("Unexpected Agent reference");
    },
    retire: async () => {},
    turn: async () => "",
    notify: async () => {},
    history: async () => [],
  });
  const old = new AbortController();
  const before = new StructuredWorkflow(execution(old.signal), store);
  const interrupted = before.execute();
  const expectFirstStop = expect(interrupted).rejects.toThrow();
  await expect
    .poll(() => run.execution?.find(({ key }) => key === "loop:1/ask")?.status)
    .toBe("waiting");
  await before.answer("loop:1/ask", "no");
  await expect
    .poll(
      async () =>
        (await store.records())[0]?.run.execution?.find(({ key }) => key === "loop:2/ask")?.status,
    )
    .toBe("waiting");
  old.abort();
  await expectFirstStop;
  const record = (await store.records())[0]!;
  run = record.run;
  const resumed = new StructuredWorkflow(execution(new AbortController().signal), store);
  const completed = resumed.execute();
  await resumed.answer("loop:2/ask", "yes");
  await completed;
  expect(run.execution?.filter((node) => node.kind === "user-input")).toMatchObject([
    { key: "loop:1/ask", answer: "no", status: "done" },
    { key: "loop:2/ask", answer: "yes", status: "done" },
  ]);
  expect(await store.read(run.id, "answer.txt")).toBe("yes");
});

test("persists cancellation after an in-flight structured checkpoint", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const run: Run = {
    id: randomUUID(),
    mode: "workflow",
    request: "Cancel during checkpoint",
    status: "running",
    members: [],
    posts: [],
    definition: { version: 1, nodes: [] },
  };
  await saveBoundWorkflow(store, parent, run);
  const pending = await holdRunWrite(run.id, "running");
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  const orchestration = new Orchestration(root);
  let cancel: Promise<void> | undefined;
  try {
    await orchestration.restore(paseo);
    await pending.started;
    cancel = orchestration.cancel(parent.id, run.id);
    expect(pending.writes).toEqual([]);
    pending.release();
    await cancel;
    expect(pending.writes.at(-1)).toBe("canceled");
    expect((await store.load(run.id))?.run.status).toBe("canceled");
  } finally {
    pending.release();
    await cancel?.catch(() => undefined);
    await orchestration.dispose();
    pending.restore();
  }
});

test("waits for a winding-down writer before cleaning up its lock", async () => {
  const workspace = await realpath(await directory());
  const store = new WorkflowStore(workspace);
  const parent = { id: randomUUID(), cwd: workspace } as PaseoAgent;
  const worker = {
    id: randomUUID(),
    cwd: workspace,
    provider: "pi",
    labels: {},
    status: "closed",
  } as PaseoAgent;
  const agent = {
    id: worker.id,
    refresh: async () => ({ agent: worker }),
    closeSession: async () => {},
    startTurn: async () => "workflow-turn",
  } as PaseoAgentHandle;
  const run: Run = {
    id: randomUUID(),
    mode: "workflow",
    request: "Cancel while a writer exits",
    status: "running",
    members: [],
    posts: [],
    definition: {
      version: 1,
      nodes: [
        { kind: "create-agent", id: "writer", label: "Writer", access: "write" },
        { kind: "agent-turn", id: "edit", label: "Edit", agent: "writer", prompt: "Edit safely" },
      ],
    },
  };
  const abort = new AbortController();
  const workflow = new StructuredWorkflow(
    {
      run,
      parent,
      signal: abort.signal,
      publish() {},
      create: async () => agent,
      ref: () => agent,
      retire: async () => {},
      turn: async () => "Done",
      notify: async () => {},
      history: async () => [],
    },
    store,
  );
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const original = store.release.bind(store);
  const release = vi.spyOn(store, "release").mockImplementation(async (cwd, owner) => {
    started.resolve();
    await finish.promise;
    await original(cwd, owner);
  });
  const execution = expect(workflow.execute()).rejects.toThrow();
  let stopped: Promise<void> | undefined;
  try {
    await started.promise;
    abort.abort();
    const owns = vi.spyOn(store, "owns");
    stopped = workflow.stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(owns).not.toHaveBeenCalled();
    finish.resolve();
    await stopped;
    await execution;
    expect(release).toHaveBeenCalledTimes(1);
    expect(await store.owns(workspace, run.id + ":edit")).toBe(false);
  } finally {
    abort.abort();
    finish.resolve();
    await stopped?.catch(() => undefined);
    await execution.catch(() => undefined);
  }
});

test("plugin reload preserves a saved draft until the user cancels it", async () => {
  const root = await directory();
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  const first = new Orchestration(root);
  const script = workflowSource({ version: 1, nodes: [] });
  await first.submitAgentWorkflow(parent.id, { task: "Review", script }, paseo);
  const draft = first.workflowDraft(parent.id);
  await first.dispose();

  const resumed = new Orchestration(root);
  try {
    await resumed.restore(paseo);
    expect(resumed.workflowDraft(parent.id)).toEqual(draft);
    await resumed.cancel(parent.id, draft.base.runId);
    expect((await new WorkflowStore(root).load(draft.base.runId))?.run.status).toBe("canceled");
  } finally {
    await resumed.dispose();
  }
});

test("keeps the current draft in review if an earlier remembered approval finishes late", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const script = workflowSource({ version: 1, nodes: [] });
  const old: Run = {
    id: randomUUID(),
    mode: "workflow",
    request: "Original review",
    status: "approval",
    script,
    digest: scriptDigest(script),
    definition: { version: 1, nodes: [] },
    members: [],
    posts: [],
  };
  const replacement = 'log("Replacement")';
  await writeFile(path.join(root, "replacement.py"), replacement);
  await saveBoundWorkflow(store, parent, old);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: parent }),
        setMetadata: () => {
          started.resolve();
          return release.promise;
        },
      }),
    },
  } as unknown as PaseoApi;
  const orchestration = new Orchestration(root);
  await orchestration.restore(paseo);
  const approval = orchestration.approve(parent.id, old.id, old.digest, {
    remember: "conversation",
  });
  const rejectedApproval = expect(approval).rejects.toThrow("no longer current");
  try {
    await started.promise;
    await orchestration.openWorkflow(
      parent.id,
      { kind: "file", path: "replacement.py" },
      { runId: old.id, digest: old.digest! },
      paseo,
    );
    release.resolve();
    await rejectedApproval;
    expect(orchestration.inspect(parent.id)).toMatchObject({
      script: replacement,
      status: "approval",
    });
    expect((await store.load(old.id))?.run).toMatchObject({ status: "approval" });
    expect((await store.load(old.id))?.run.execution).toBeUndefined();
  } finally {
    release.resolve();
    await approval.catch(() => undefined);
    await orchestration.dispose();
  }
});

test("cancels an approval while its running snapshot is writing and never starts the workflow", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const definition: WorkflowDefinition = { version: 1, nodes: [] };
  const script = workflowSource(definition);
  const run: Run = {
    id: randomUUID(),
    mode: "workflow",
    request: "Cancel while approving",
    status: "approval",
    script,
    digest: scriptDigest(script),
    definition,
    members: [],
    posts: [],
  };
  await saveBoundWorkflow(store, parent, run);
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  const orchestration = new Orchestration(root);
  await orchestration.restore(paseo);
  const pending = await holdRunWrite(run.id, "running");
  const approval = orchestration.approve(parent.id, run.id, run.digest);
  let cancel: Promise<void> | undefined;
  try {
    await pending.started;
    cancel = orchestration.cancel(parent.id, run.id);
    await vi.waitFor(() => expect(orchestration.inspect(parent.id)?.status).toBe("canceled"));
    expect(pending.writes).toEqual([]);
    pending.release();
    await Promise.all([approval, cancel]);
    expect(pending.writes).toEqual(["running", "canceled"]);
    expect((await store.load(run.id))?.run).toMatchObject({ status: "canceled" });
    expect((await store.load(run.id))?.run.execution).toBeUndefined();
  } finally {
    pending.release();
    await Promise.allSettled([approval, cancel]);
    pending.restore();
    await orchestration.dispose();
  }
});

test("restores and diagnoses a failed run without closing or adopting a manual Agent turn", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const worker = {
    id: randomUUID(),
    cwd: root,
    provider: "codex",
    options: { sandbox_mode: "read-only", approval_policy: "never" },
    status: "running",
    activeTurn: { turnId: "manual", startedAt: null },
  } as PaseoAgent;
  const handle = {
    id: worker.id,
    refresh: async () => ({ agent: worker }),
    closeSession: vi.fn(),
    waitForFinish: vi.fn(),
    run: vi.fn(),
    timeline: {
      refetch: async () => ({
        entries: [{ turnId: "manual", item: { type: "user_message", text: "My manual task" } }],
      }),
    },
  };
  const run: Run = {
    id: randomUUID(),
    mode: "workflow",
    request: "Recover with the original Agent",
    status: "failed",
    error: "Missing result",
    definition: {
      version: 1,
      nodes: [
        { kind: "create-agent", id: "worker", label: "Worker", access: "read-only" },
        { kind: "agent-turn", id: "work", label: "Work", agent: "worker", prompt: "Write result" },
      ],
    },
    execution: [
      {
        key: "shared-directory",
        nodeId: "shared-directory",
        label: "Shared",
        kind: "shared-directory",
        status: "done",
      },
      {
        key: "worker",
        nodeId: "worker",
        label: "Worker",
        kind: "create-agent",
        status: "done",
        agentId: worker.id,
      },
      {
        key: "work",
        nodeId: "work",
        label: "Work",
        kind: "agent-turn",
        status: "failed",
        agentId: worker.id,
        attempt: 1,
      },
    ],
    members: [{ id: "worker", agentId: worker.id, phase: 1, status: "failed" }],
    posts: [],
  };
  await saveBoundWorkflow(store, parent, run);
  const coordinator = mockDiagnosisAgent(parent);
  const paseo = {
    agents: { ref: (id: string) => (id === worker.id ? handle : coordinator) },
  } as unknown as PaseoApi;
  const orchestration = new Orchestration(root);
  try {
    await orchestration.restore(paseo);
    await orchestration.retryWithAi(parent.id, run.id);
    await vi.waitFor(async () => {
      expect((await store.load(run.id))?.run).toMatchObject({
        status: "failed",
        recovery: { status: "failed" },
        execution: expect.arrayContaining([
          expect.objectContaining({
            key: "work",
            error: expect.stringContaining("another active turn"),
          }),
        ]),
      });
    });
    expect(handle.closeSession).not.toHaveBeenCalled();
    expect(handle.waitForFinish).not.toHaveBeenCalled();
    expect(handle.run).not.toHaveBeenCalled();
  } finally {
    await orchestration.dispose();
  }
});

test("long member summaries remain readable in saved history and live updates", async () => {
  const root = await directory();
  const owner = randomUUID();
  const run = agentRun(randomUUID(), "read-only");
  run.script = workflowSource(run.definition!);
  const summary = "审".repeat(8655);
  run.members[0].result = { summary };

  // Reproduce a record written before workflow workers bounded their previews.
  const folder = path.join(root, "runs", run.id);
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "run.json"), JSON.stringify({ owner, run }));
  const saved = await new WorkflowStore(root).load(run.id);
  expect(saved?.run.members[0].result?.summary).toBe(summary);
  expect(await new Orchestration(root).workflowHistory(owner)).toMatchObject([{ runId: run.id }]);
  expect(observeRun.event.parse({ run }).run?.members[0].result?.summary).toBe(summary);
  expect(result.safeParse({ summary }).success).toBe(false);
  run.members[0].result = { summary: " " };
  expect(observeRun.event.safeParse({ run }).success).toBe(false);
});

function agentRun(workerId: string, access: "read-only" | "write"): Run {
  return {
    id: randomUUID(),
    mode: "workflow",
    request: "Run a step",
    status: "running",
    startedAt: Date.now(),
    definition: {
      version: 1,
      nodes: [
        { kind: "create-agent", id: "worker", label: "Worker", access },
        {
          kind: "agent-turn",
          id: "work",
          label: "Work",
          agent: "worker",
          prompt: "Perform the work",
        },
      ],
    },
    execution: [
      {
        key: "shared-directory",
        nodeId: "shared-directory",
        label: "Shared",
        kind: "shared-directory",
        status: "done",
      },
      {
        key: "worker",
        nodeId: "worker",
        label: "Worker",
        kind: "create-agent",
        status: "done",
        agentId: workerId,
      },
      agentStep(workerId),
    ],
    members: [{ id: "worker", agentId: workerId, phase: 1, status: "running" }],
    posts: [],
  };
}

function agentStep(agentId: string, key = "work"): ExecutionNode {
  return { key, nodeId: key, label: key, kind: "agent-turn", status: "running", agentId };
}

const twelveHours = 12 * 60 * 60 * 1000;

test("restoration waits for its original turn and rejects a manual result during the wait", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const worker = {
    id: randomUUID(),
    cwd: root,
    provider: "codex",
    status: "running",
    options: { sandbox_mode: "read-only", approval_policy: "never" },
    activeTurn: { turnId: "workflow-turn", startedAt: null },
  } as PaseoAgent;
  const run = agentRun(worker.id, "read-only");
  const step = run.execution![2];
  step.attempt = 1;
  step.messageId = randomUUID();
  await saveBoundWorkflow(store, parent, run);
  const waiting = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const handle = {
    id: worker.id,
    refresh: async () => ({ agent: worker }),
    closeSession: vi.fn(),
    waitForFinish: vi.fn(async (_timeout: number, turnId?: string) => {
      waiting.resolve();
      await finish.promise;
      return {
        status: "idle",
        lastMessage: turnId === "workflow-turn" ? "Workflow reply" : "Manual reply",
      };
    }),
    timeline: {
      refetch: async () => {
        worker.activeTurn = { turnId: "manual-turn", startedAt: null };
        return {
          entries: [
            {
              turnId: "workflow-turn",
              item: { type: "user_message", clientMessageId: step.messageId },
            },
          ],
        };
      },
    },
  };
  const paseo = {
    agents: {
      ref: (id: string) =>
        id === worker.id ? handle : { refresh: async () => ({ agent: parent }) },
    },
  } as unknown as PaseoApi;
  const orchestration = new Orchestration(root);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    await orchestration.restore(paseo);
    await waiting.promise;
    await expect(
      orchestration.workflowResult(worker.id, "Manual result", "manual-turn"),
    ).rejects.toThrow("No workflow result is expected");
    finish.resolve();
    await vi.waitFor(async () =>
      expect((await store.load(run.id))?.run).toMatchObject({
        status: "done",
        execution: expect.arrayContaining([
          expect.objectContaining({ key: step.key, result: "Workflow reply" }),
        ]),
      }),
    );
    expect(handle.waitForFinish).toHaveBeenCalledExactlyOnceWith(twelveHours, "workflow-turn");
    expect(handle.closeSession).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
    finish.resolve();
    await orchestration.dispose();
  }
});

test("recovers a superseded terminal writer lock after the unrelated turn finishes", async () => {
  const root = await realpath(await directory());
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const oldWorkerId = randomUUID();
  const old = agentRun(oldWorkerId, "write");
  old.status = "canceled";
  old.startedAt = Date.now() - 1000;
  const oldStep = old.execution![2];
  oldStep.attempt = 1;
  oldStep.turnId = "old-workflow-turn";
  const oldOwner = old.id + ":" + oldStep.key;
  await saveBoundWorkflow(store, parent, old);
  expect(await store.acquire(root, oldOwner)).toBe(true);

  const writer = {
    id: randomUUID(),
    cwd: root,
    provider: "pi",
    status: "idle",
    labels: {},
  } as PaseoAgent;
  const run = agentRun(writer.id, "write");
  await saveBoundWorkflow(store, parent, run);
  let manual = true;
  const previous = {
    id: oldWorkerId,
    refresh: async () => ({
      agent: manual
        ? { status: "running", activeTurn: { turnId: "manual-turn" } }
        : { status: "idle", activeTurn: null },
    }),
    closeSession: vi.fn(async () => {}),
  };
  const current = {
    id: writer.id,
    refresh: async () => ({ agent: writer }),
    startTurn: vi.fn(async () => "new-workflow-turn"),
    closeSession: vi.fn(async () => {}),
    waitForFinish: vi.fn(async () => ({ status: "idle", lastMessage: "New work completed" })),
  };
  const paseo = {
    agents: {
      ref: (id: string) => {
        if (id === oldWorkerId) return previous;
        if (id === writer.id) return current;
        return { refresh: async () => ({ agent: parent }) };
      },
    },
  } as unknown as PaseoApi;
  const orchestration = new Orchestration(root);
  try {
    await orchestration.restore(paseo);
    expect(orchestration.inspect(parent.id)?.id).toBe(run.id);
    await vi.waitFor(() =>
      expect(orchestration.inspect(parent.id)?.execution?.at(-1)?.status).toBe("queued"),
    );
    expect(await store.owns(root, oldOwner)).toBe(true);
    expect(previous.closeSession).not.toHaveBeenCalled();
    expect(current.startTurn).not.toHaveBeenCalled();
    manual = false;
    await vi.waitFor(async () => expect((await store.load(run.id))?.run.status).toBe("done"));
    expect(previous.closeSession).toHaveBeenCalledExactlyOnceWith(null);
    expect(current.waitForFinish).toHaveBeenCalledWith(expect.any(Number), "new-workflow-turn");
    expect(await store.owns(root, oldOwner)).toBe(false);
    expect(await store.owns(root, run.id + ":work")).toBe(false);
  } finally {
    await orchestration.dispose();
  }
});

test("stopping still cleans other workflow turns if a manual writer remains active", async () => {
  const root = await realpath(await directory());
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const writer = { id: randomUUID(), turnId: "manual" };
  const worker = { id: randomUUID(), turnId: "workflow-reader" };
  const run = agentRun(writer.id, "write");
  run.execution = [
    { ...agentStep(writer.id, "writer"), attempt: 1, turnId: "workflow-writer" },
    { ...agentStep(worker.id, "reader"), attempt: 1, turnId: worker.turnId },
  ];
  const owner = run.id + ":writer";
  await store.acquire(root, owner);
  const close = vi.fn();
  const context = {
    parent,
    run,
    signal: new AbortController().signal,
    ref: (id: string) => {
      const ref = id === writer.id ? writer : worker;
      return {
        id,
        refresh: async () => ({ agent: { activeTurn: { turnId: ref.turnId }, status: "running" } }),
        closeSession: (turnId: string) => close(id, turnId),
      };
    },
  } as unknown as Execution;
  const workflow = new StructuredWorkflow(context, store);

  await expect(workflow.stop()).rejects.toThrow("The Agent has another active turn");
  expect(close).toHaveBeenCalledExactlyOnceWith(worker.id, worker.turnId);
  expect(await store.owns(root, owner)).toBe(true);
});

test.each(["stored turn", "older timeline page"])(
  "restoration uses a finished %s without sending its prompt again",
  async (source) => {
    const root = await directory();
    const store = new WorkflowStore(root);
    const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
    const worker = {
      id: randomUUID(),
      cwd: root,
      provider: "codex",
      status: "idle",
      options: { sandbox_mode: "read-only", approval_policy: "never" },
    } as PaseoAgent;
    const run = agentRun(worker.id, "read-only");
    const step = run.execution![2];
    step.attempt = 1;
    const turnId = "finished-before-restore";
    if (source === "stored turn") step.turnId = turnId;
    await saveBoundWorkflow(store, parent, run);
    const handle = {
      id: worker.id,
      refresh: async () => ({ agent: worker }),
      startTurn: vi.fn(),
      timeline: {
        refetch: vi.fn(async ({ direction }: { direction: string }) =>
          direction === "tail"
            ? {
                hasOlder: true,
                startCursor: { epoch: "test", seq: 200 },
                entries: [
                  { turnId: "manual", item: { type: "user_message", text: "Manual work" } },
                ],
              }
            : {
                hasOlder: false,
                entries: [
                  {
                    turnId,
                    item: {
                      type: "user_message",
                      text:
                        "Workflow run " + run.id + ", node " + step.key + ".\n\nOriginal prompt",
                    },
                  },
                ],
              },
        ),
      },
      waitForFinish: vi.fn(async () => ({ status: "idle", lastMessage: "Already completed" })),
    };
    const paseo = {
      agents: {
        ref: (id: string) =>
          id === worker.id ? handle : { refresh: async () => ({ agent: parent }) },
      },
    } as unknown as PaseoApi;
    const orchestration = new Orchestration(root);
    try {
      await orchestration.restore(paseo);
      await vi.waitFor(async () =>
        expect((await store.load(run.id))?.run).toMatchObject({
          status: "done",
          execution: expect.arrayContaining([
            expect.objectContaining({ key: step.key, attempt: 1, result: "Already completed" }),
          ]),
        }),
      );
      expect(handle.waitForFinish).toHaveBeenCalledExactlyOnceWith(expect.any(Number), turnId);
      expect(handle.startTurn).not.toHaveBeenCalled();
    } finally {
      await orchestration.dispose();
    }
  },
);

function mockDiagnosisAgent(parent: PaseoAgent, wrapReply = (json: string) => json) {
  let diagnosisId: string;
  return {
    refresh: async () => ({ agent: parent }),
    startTurn: vi.fn(async (prompt: string) => {
      diagnosisId = /"id":"([^"]+)"/.exec(prompt)![1];
      return "diagnosis-turn";
    }),
    waitForFinish: vi.fn(async (_timeout: number, _turnId: string) => ({
      status: "idle",
      lastMessage: wrapReply(
        JSON.stringify({
          id: diagnosisId,
          cause: "Missing result",
          guidance: "Finish the work already started.",
        }),
      ),
    })),
    closeSession: vi.fn(async () => {}),
  };
}

async function retryFixture(
  wrapReply?: (json: string) => string,
  setup?: (root: string, paseo: PaseoApi) => Promise<Orchestration>,
) {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root, provider: "codex", status: "idle" } as PaseoAgent;
  const coordinator = mockDiagnosisAgent(parent, wrapReply);
  const worker = {
    id: randomUUID(),
    cwd: root,
    provider: "codex",
    status: "idle",
    options: { sandbox_mode: "read-only", approval_policy: "never" },
  };
  const handle = {
    id: worker.id,
    refresh: async () => ({ agent: worker }),
    startTurn: vi.fn(
      async (_prompt: string, _options: { messageId: string }): Promise<string> => randomUUID(),
    ),
    timeline: { refetch: async (): Promise<{ entries: unknown[] }> => ({ entries: [] }) },
    waitForFinish: vi.fn(
      async (
        _timeout: number,
        _turnId: string,
      ): Promise<{ status: string; lastMessage: string | null }> => ({
        status: "idle",
        lastMessage: "Finished",
      }),
    ),
    closeSession: vi.fn(),
  };
  const create = vi.fn(async () => handle);
  const workers = new Map<string, typeof handle>([[worker.id, handle]]);
  const paseo = {
    agents: {
      create,
      ref: (id: string) => workers.get(id) ?? coordinator,
      list: vi.fn(async () => ({ entries: [], pageInfo: { nextCursor: null } })),
    },
    providers: { listModels: async () => ({ models: [{ id: "test" }] }) },
  } as unknown as PaseoApi;
  const runner = setup ? await setup(root, paseo) : new Orchestration(root);
  const nodes: WorkflowDefinition["nodes"] = [
    { kind: "create-agent", id: "worker", label: "Worker", access: "read-only" },
    {
      kind: "agent-turn",
      id: "work",
      label: "Work",
      agent: "worker",
      prompt: "Publish both files",
      outputs: ["kept.md", "missing.md"],
    },
  ];
  const inspect = () => runner.inspect(parent.id)!;
  async function launch(options: RunOptions = {}) {
    const script = workflowSource({ version: 1, nodes });
    await runner.launch(
      parent.id,
      { mode: "workflow", request: "Publish", script, forceReview: true },
      paseo,
    );
    const { id, digest } = inspect();
    await runner.approve(parent.id, id, digest, { autoOptimize: false, ...options });
    return id;
  }
  return {
    root,
    runner,
    store,
    parent,
    coordinator,
    worker,
    handle,
    workers,
    create,
    paseo,
    nodes,
    inspect,
    launch,
  };
}

test("opening an external workflow and restoring its review never adopts a moved owner", async () => {
  const { runner, root, parent, paseo, inspect, nodes, create } = await retryFixture();
  const external = await directory();
  await writeFile(path.join(external, "external.py"), workflowSource({ version: 1, nodes }));
  await runner.openWorkflow(
    parent.id,
    { kind: "file", path: "external.py", sourceDirectory: external },
    undefined,
    paseo,
  );
  const { id, digest, target } = inspect();
  expect(target?.directory).toBe(await realpath(root));
  parent.cwd = external;
  await expect(runner.approve(parent.id, id, digest)).rejects.toThrow(
    "The workflow target changed",
  );
  const restored = new Orchestration(root);
  await restored.restore(paseo);
  await expect(restored.approve(parent.id, id, digest)).rejects.toThrow(
    "The workflow target changed",
  );
  expect(create).not.toHaveBeenCalled();
});

test("a restored draft without a recorded target can neither save nor execute in the moved owner directory", async () => {
  const { runner, store, parent, paseo, create } = await retryFixture();
  const moved = await directory();
  const script = 'from pathlib import Path\nPath("executed.txt").write_text("unexpected")';
  const digest = scriptDigest(script);
  const run: Run = {
    id: randomUUID(),
    mode: "workflow",
    request: "Review saved Python",
    status: "approval",
    script,
    digest,
    logs: [],
    phases: [],
    members: [],
    posts: [],
  };
  try {
    await store.save(parent.id, run);
    parent.cwd = moved;
    await runner.restore(paseo);
    const message = "This saved workflow has no recorded target. Open it again for approval.";
    await expect(runner.save(parent.id, run.id, digest, "saved.py")).rejects.toThrow(message);
    await expect(runner.approve(parent.id, run.id, digest)).rejects.toThrow(message);
    expect(await readdir(moved)).toEqual([]);
    expect((await store.load(run.id))?.run).toMatchObject({ status: "approval", logs: [] });
    expect(create).not.toHaveBeenCalled();
  } finally {
    await runner.dispose();
  }
});

test.each(["running", "failed"] as const)(
  "a restored %s workflow without a recorded target cannot resume or retry in a moved directory",
  async (status) => {
    const { runner, store, parent, paseo, create, coordinator, worker, handle, inspect } =
      await retryFixture();
    const moved = await directory();
    const run = agentRun(handle.id, "write");
    run.status = status;
    const step = run.execution!.find(({ key }) => key === "work")!;
    step.status = status;
    step.error = "Original work was interrupted";
    try {
      await store.save(parent.id, run);
      const original = parent.cwd;
      parent.cwd = moved;
      worker.cwd = moved;
      await runner.restore(paseo);
      const message = "This saved workflow has no recorded target. Open it again for approval.";
      expect(inspect().status).toBe("failed");
      if (status === "running") expect(inspect().error).toBe(message);
      await expect(runner.retryWithAi(parent.id, run.id, { skipDiagnosis: true })).rejects.toThrow(
        message,
      );
      await expect(runner.retryWithAi(parent.id, run.id)).rejects.toThrow(message);
      expect(inspect().recovery).toBeUndefined();
      expect(await readdir(moved)).toEqual([]);
      expect(await store.owns(original, run.id + ":work")).toBe(false);
      expect(await store.owns(moved, run.id + ":work")).toBe(false);
      expect(handle.startTurn).not.toHaveBeenCalled();
      expect(coordinator.startTurn).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    } finally {
      await runner.dispose();
    }
  },
);

test("same-repository workflow targets isolate linked worktrees and reject a missing checkout", async () => {
  const root = await directory();
  const first = path.join(root, "first");
  const second = path.join(root, "second");
  await mkdir(first);
  const git = (args: string[]) => execCommand("git", args, { cwd: first });
  await git(["init", "-b", "first"]);
  await git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "Initial",
  ]);
  await git(["worktree", "add", "-b", "second", second]);

  const plain = path.join(first, "plain");
  await mkdir(plain);
  const workspaces = {
    first: { id: "first", workspaceDirectory: first, workspaceKind: "worktree" },
    second: { id: "second", workspaceDirectory: second, workspaceKind: "worktree" },
    plain: { id: "plain", workspaceDirectory: plain, workspaceKind: "directory" },
  };
  const parent = { id: randomUUID(), cwd: first, workspaceId: "first", provider: "codex" };
  const independentlyPlaced = {
    id: randomUUID(),
    cwd: second,
    workspaceId: "second",
    run: vi.fn(async () => {
      await writeFile(path.join(second, "worker-result.txt"), "placed independently");
      return { status: "idle", lastMessage: '"done"' };
    }),
  };
  const createAgent = vi.fn(async () => independentlyPlaced);
  const createWorkspace = vi.fn(async () => ({
    id: "second",
    agents: { create: createAgent },
  }));
  const inheritedCreate = vi.fn();
  const workspaceFor = (id: keyof typeof workspaces) => workspaces[id];
  const paseo = {
    providers: { listModels: async () => ({ models: [{ id: "test" }] }) },
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: parent }),
        timeline: { refetch: async () => ({ entries: [] }) },
        send: async () => {},
      }),
    },
    workspaces: {
      create: createWorkspace,
      ref: (request: keyof typeof workspaces | { id: keyof typeof workspaces }) => ({
        refresh: async () => workspaceFor(typeof request === "string" ? request : request.id),
        agents: { create: inheritedCreate },
      }),
    },
  } as unknown as PaseoApi;
  const owner = (cwd: string, workspaceId: string) => ({ cwd, workspaceId }) as PaseoAgent;
  const nested = path.join(second, "src");
  await mkdir(nested);
  const left = await resolveWorkflowTarget(paseo, owner(first, "first"));
  const right = await resolveWorkflowTarget(paseo, owner(nested, "second"));
  expect(left.target).toMatchObject({
    directory: await realpath(first),
    branch: "first",
    workspaceId: "first",
  });
  expect(right.target).toMatchObject({
    directory: await realpath(second),
    branch: "second",
    workspaceId: "second",
  });
  const runner = new Orchestration(root);
  try {
    const script = 'assert await agent("Work independently", workspace="branch") == "done"';
    await runner.launch(
      parent.id,
      { mode: "workflow", request: "Run in an independent workspace", script, forceReview: true },
      paseo,
    );
    const draft = runner.inspect(parent.id)!;
    expect(draft.target).toEqual(left.target);
    await runner.approve(parent.id, draft.id, draft.digest, { autoOptimize: false });
    await expect.poll(() => runner.inspect(parent.id)?.status).not.toBe("running");
    const finished = runner.inspect(parent.id);
    expect({ status: finished?.status, error: finished?.error }).toEqual({
      status: "done",
      error: undefined,
    });
    expect(createWorkspace).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        source: expect.objectContaining({
          kind: "worktree",
          action: "branch-off",
          cwd: await realpath(first),
          refName: "first",
        }),
      }),
    );
    expect(createAgent).toHaveBeenCalledTimes(1);
    expect(inheritedCreate).not.toHaveBeenCalled();
    expect(independentlyPlaced.run).toHaveBeenCalledTimes(1);
    expect(await readFile(path.join(second, "worker-result.txt"), "utf8")).toBe(
      "placed independently",
    );
    await expect(readFile(path.join(first, "worker-result.txt"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await runner.dispose();
  }
  const ordinary = await resolveWorkflowTarget(paseo, owner(plain, "plain"));
  expect(ordinary.target).toMatchObject({ directory: await realpath(plain), branch: "first" });
  const store = new WorkflowStore(root);
  expect(await store.acquire(left.target.directory, "left")).toBe(true);
  expect(await store.acquire(right.target.directory, "right")).toBe(true);
  expect(await store.acquire(right.target.directory, "another")).toBe(false);
  await expect(resolveWorkflowTarget(paseo, owner(first, "first"), right.target)).rejects.toThrow(
    "The workflow target changed",
  );
  await git(["branch", "-m", "renamed"]);
  await expect(resolveWorkflowTarget(paseo, owner(first, "first"), left.target)).rejects.toThrow(
    "The workflow target changed",
  );
  await rename(second, path.join(root, "missing"));
  await expect(resolveWorkflowTarget(paseo, owner(nested, "second"), right.target)).rejects.toThrow(
    "The workflow target changed",
  );
});

async function registeredRetryFixture() {
  const addHook = vi.fn();
  const notifications = { send: vi.fn() };
  const fixture = await retryFixture(undefined, async (root, paseo) => {
    const onReady = vi.fn();
    const restore = vi.spyOn(Orchestration.prototype, "restore");
    try {
      contribute({
        dataDirectory: root,
        onReady,
        addHook,
        notifications,
        handle: vi.fn(),
        registerProvider: vi.fn(),
        registerUsageSource: vi.fn(),
        registerSettings: vi.fn(),
        registerWorktreeManager: vi.fn(),
        registerTunnelProvider: vi.fn(),
        on: vi.fn(),
        before: vi.fn(),
      });
      await onReady.mock.calls[0][0](paseo);
      const runner = restore.mock.contexts[0];
      if (!(runner instanceof Orchestration)) throw new Error("Plugin did not restore its runner");
      return runner;
    } finally {
      restore.mockRestore();
    }
  });
  const { worker, parent, paseo } = fixture;
  const open = addHook.mock.calls.find(([hook]) => hook === "agent.open.before")![1];
  const { tools }: { tools: AgentToolDefinition[] } = await open({
    request: {
      agentId: worker.id,
      provider: worker.provider,
      tools: [],
      labels: {
        "agent-orchestration/role": "worker",
        "agent-orchestration/mode": "workflow",
        "agent-orchestration/structured": "true",
      },
    },
  });
  const write = tools.find((tool) => tool.name === "workflow_write_artifact")!;
  async function publish(turnId: string, name: string, contents: string) {
    return write.execute(write.input.parse({ path: name, contents }), {
      agent: {
        ...worker,
        turnId,
        parentAgentId: parent.id,
        workspaceId: null,
        title: null,
        metadata: {},
        background: false,
      },
      notifications,
      paseo,
      signal: new AbortController().signal,
    });
  }
  return { ...fixture, publish };
}

test.each([
  { flow: "sequential", answer: '{"approved":false,"values":{}}' },
  { flow: "same branch", answer: '{"approved":false,"values":{}}' },
  { flow: "approved", answer: approved },
  { flow: "legacy", answer: "no" },
  { flow: "empty", answer: "" },
])("a retry preserves the submitted human answer ($flow)", async ({ flow, answer }) => {
  const {
    runner,
    root,
    store,
    parent,
    coordinator,
    handle,
    nodes,
    inspect,
    launch,
    paseo,
    publish,
  } = await registeredRetryFixture();
  const restored = new Orchestration(root);
  const legacy = flow === "legacy" || flow === "empty";
  const gate = legacy ? legacyStep : { ...approvalStep, onReject: "continue" as const };
  const work = nodes.pop()!;
  if (work.kind !== "agent-turn") throw new Error("Expected worker step");
  work.outputs = ["report.md"];
  if (flow === "same branch") {
    nodes.push({
      kind: "parallel",
      id: "both",
      label: "Both",
      branches: [[gate, work], [{ ...approvalStep, id: "other", output: "other.json" }]],
    });
  } else nodes.push(gate, work);
  nodes.push({
    kind: "condition",
    id: "route",
    label: "Route",
    condition: legacy
      ? { file: gate.output, equals: "yes" }
      : { file: gate.output, key: "approved", equals: true },
    whenTrue: [{ kind: "create-agent", id: "allowed", label: "Allowed", access: "read-only" }],
    otherwise: [],
  });
  let outcome: unknown;
  handle.waitForFinish
    .mockResolvedValueOnce({ status: "idle", lastMessage: "Missing report" })
    .mockImplementationOnce(async (_, turnId) => {
      await publish(turnId, "report.md", "complete");
      const opposite = answer === approved ? '{"approved":false,"values":{}}' : approved;
      const replacement = legacy ? "yes" : opposite;
      outcome = await publish(turnId, gate.output, replacement).catch((error: unknown) => error);
      return { status: "idle", lastMessage: "Published" };
    });
  const step = (key: string) => inspect().execution?.find((item) => item.key === key);
  const commit = vi.spyOn(WorkflowStore.prototype, "commitInput");
  try {
    const id = await launch();
    await expect.poll(() => step("ask")?.status).toBe("waiting");
    await runner.answer(parent.id, id, "ask", answer);
    if (flow === "same branch") {
      await expect.poll(() => step("work")?.status).toBe("done");
      expect(step("other")?.status).toBe("waiting");
      await runner.answer(parent.id, id, "other", approved);
    }
    await expect.poll(() => inspect().status).toBe("done");
    await runner.dispose();
    await restored.restore(paseo);
    const runs = [inspect(), (await store.load(id))!.run, restored.inspect(parent.id)!];
    expect({
      file: await store.read(id, gate.output),
      outcome,
      routes: runs.map((run) => run.execution?.find((item) => item.key === "route")?.decision),
    }).toEqual({
      file: answer,
      outcome: expect.objectContaining({ message: expect.stringMatching(/answer/i) }),
      routes: runs.map(() => answer === approved),
    });
    for (const run of runs) {
      expect(run.execution?.find((item) => item.key === "ask")).toMatchObject({
        answer,
        status: "done",
      });
      expect(run.execution?.some((item) => item.key === "allowed")).toBe(answer === approved);
    }
    expect(await store.read(id, "report.md")).toBe("complete");
    expect(commit).toHaveBeenCalledTimes(flow === "same branch" ? 2 : 1);
    expect(handle.startTurn).toHaveBeenCalledTimes(2);
    expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    commit.mockRestore();
    await runner.dispose();
    await restored.dispose();
  }
});

async function pendingRetryReceipt() {
  const fixture = await retryFixture();
  const { runner, handle, nodes } = fixture;
  const issued = Promise.withResolvers<string>();
  const receipt = Promise.withResolvers<string>();
  nodes.push(cleanup);
  handle.startTurn.mockResolvedValueOnce("first").mockImplementationOnce((_, options) => {
    issued.resolve(options.messageId);
    return receipt.promise;
  });
  handle.waitForFinish
    .mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
      return { status: "idle", lastMessage: "Partial" };
    })
    .mockResolvedValue({ status: "idle", lastMessage: null });
  const id = await fixture.launch();
  const message = await issued.promise;
  handle.timeline.refetch = async () => ({
    entries: [{ turnId: "retry", item: { type: "user_message", clientMessageId: message } }],
  });
  await runner.writeArtifact(handle.id, "missing.md", "second", { turnId: "retry" });
  const submit = (value: string | null, signal?: AbortSignal) =>
    runner.workflowResult(handle.id, value, "retry", signal);
  return { ...fixture, id, submit, receipt };
}

test.each([false, true])(
  "a canceled result lookup cannot commit over a retry receipt (resubmit=%s)",
  async (resubmit) => {
    const { runner, root, parent, paseo, store, id, inspect, handle, submit, receipt } =
      await pendingRetryReceipt();
    const restored = new Orchestration(root);
    const lookup = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const original = handle.timeline.refetch;
    vi.spyOn(handle.timeline, "refetch").mockImplementationOnce(async () => {
      lookup.resolve();
      await resume.promise;
      return original();
    });
    try {
      const request = new AbortController();
      const pending = submit("canceled", request.signal);
      await lookup.promise;
      request.abort();
      if (resubmit) await submit("accepted");
      resume.resolve();
      const error = await pending.catch((reason: unknown) => reason);
      const before = (await store.load(id))!.run;
      receipt.resolve("retry");
      await expect.poll(() => inspect().status).not.toBe("running");
      await runner.dispose();
      await restored.restore(paseo);
      for (const run of [
        before,
        inspect(),
        (await store.load(id))!.run,
        restored.inspect(parent.id)!,
      ])
        expect(run.execution!.find((step) => step.key === "work")!.result).toBe(
          resubmit ? "accepted" : undefined,
        );
      expect(error).toBe(request.signal.reason);
      expect(inspect().status).toBe(resubmit ? "done" : "failed");
      expect(handle.startTurn).toHaveBeenCalledTimes(2);
      if (!resubmit) {
        expect(inspect().execution!.some((step) => step.kind === "end")).toBe(false);
        expect(await store.read(id, "kept.md")).toBe("first");
      }
    } finally {
      resume.resolve();
      receipt.resolve("retry");
      await runner.dispose();
      await restored.dispose();
    }
  },
);

test("an accepted JSON null survives the retry's empty terminal reply", async () => {
  const { runner, store, id, inspect, submit, receipt } = await pendingRetryReceipt();
  try {
    await submit(null);
    expect((await store.load(id))!.run.execution!.at(-1)!.result).toBeNull();
    receipt.resolve("retry");
    await expect.poll(() => inspect().status).toBe("done");
    expect(
      (await store.load(id))!.run.execution!.find((step) => step.key === "work")!.result,
    ).toBeNull();
  } finally {
    receipt.resolve("retry");
    await runner.dispose();
  }
});

test.each(["none", "prior", "resubmit", "abort staged"] as const)(
  "a rejected result checkpoint cannot leak into another save (%s)",
  async (mode) => {
    const { runner, store, id, inspect, handle, submit, receipt } = await pendingRetryReceipt();
    const prior = mode === "prior" ? "accepted" : undefined;
    if (prior) await submit(prior);
    const request = new AbortController();
    const save = WorkflowStore.prototype.save;
    let rejected = false;
    const snapshots: unknown[] = [];
    const spy = vi.spyOn(WorkflowStore.prototype, "save").mockImplementation(async function (
      this: WorkflowStore,
      owner,
      run,
      ...options
    ) {
      const work = run.execution?.find((step) => step.key === "work");
      if (
        !rejected &&
        work?.attempt === 2 &&
        work.status === "running" &&
        work.result === "invalid"
      ) {
        rejected = true;
        if (mode === "abort staged") request.abort();
        else throw new Error("Result not saved");
      }
      await save.call(this, owner, run, ...options);
      snapshots.push(
        (await store.load(id))?.run.execution?.find((step) => step.key === "work")?.result,
      );
    });
    try {
      const error = await submit("invalid", request.signal).catch((reason: unknown) => reason);
      const live = inspect().execution!.at(-1)!.result;
      if (mode === "resubmit") await submit("accepted");
      const expected = mode === "resubmit" ? "accepted" : prior;
      const committed = (await store.load(id))!.run.execution!.at(-1)!.result;
      receipt.resolve("retry");
      await expect.poll(() => inspect().status).not.toBe("running");
      await runner.dispose();
      expect(rejected).toBe(true);
      expect(snapshots).not.toContain("invalid");
      expect(live).toBe(prior);
      expect(committed).toBe(expected);
      expect(error).toEqual(request.signal.reason ?? new Error("Result not saved"));
      expect(inspect().status).toBe(expected ? "done" : "failed");
      expect(
        (await store.load(id))!.run.execution!.find((step) => step.key === "work")!.result,
      ).toBe(expected);
      expect(handle.startTurn).toHaveBeenCalledTimes(2);
      if (!expected) {
        expect(inspect().execution!.some((step) => step.kind === "end")).toBe(false);
        expect(await store.read(id, "missing.md")).toBe("second");
      }
    } finally {
      receipt.resolve("retry");
      spy.mockRestore();
      await runner.dispose();
    }
  },
);

test.each(["approval", "nested legacy"] as const)(
  "a retry cannot publish over a parallel answer outside its declared outputs (%s)",
  async (mode) => {
    const { runner, root, store, handle, parent, coordinator, nodes, launch, inspect, paseo } =
      await retryFixture();
    const restored = new Orchestration(root);
    const nested = mode === "nested legacy";
    const gate = nested ? { ...legacyStep, output: "reviews/answer.txt" } : approvalStep;
    const answer = nested ? "yes" : approved;
    const condition = {
      file: gate.output,
      key: nested ? undefined : "approved",
      equals: nested ? "yes" : true,
    };
    const work = nodes[1];
    if (work.kind !== "agent-turn") throw new Error("Expected worker step");
    work.outputs = ["report.json"];
    const parallel: WorkflowDefinition["nodes"][number] = {
      kind: "parallel",
      id: "both",
      label: "Both",
      branches: [
        [gate],
        nested
          ? [
              {
                kind: "parallel",
                id: "inner",
                label: "Inner",
                branches: [[work], [{ ...legacyStep, id: "innerGate", output: "inner.txt" }]],
              },
            ]
          : [work],
      ],
    };
    nodes.splice(
      1,
      1,
      nested
        ? {
            kind: "loop",
            id: "repeat",
            label: "Repeat",
            maxIterations: 2,
            body: [parallel],
            until: condition,
            onLimit: [],
          }
        : parallel,
      { kind: "condition", id: "route", label: "Route", condition, whenTrue: [], otherwise: [] },
    );
    const release = Promise.withResolvers<void>();
    const conflicts: unknown[] = [];
    handle.waitForFinish
      .mockImplementationOnce(async () => {
        await release.promise;
        return { status: "idle", lastMessage: "No report" };
      })
      .mockImplementationOnce(async (_, turnId) => {
        const publish = (name: string, text: string) =>
          runner.writeArtifact(handle.id, name, text, { turnId });
        await publish("report.json", "partial");
        await publish("report.json", "complete");
        await publish("extra.txt", "metadata");
        for (const target of [
          gate.output,
          gate.output.toUpperCase(),
          gate.output + "/child",
          ...(nested ? ["reviews", "inner.txt"] : []),
        ])
          conflicts.push(
            await publish(target, nested ? "no" : '{"approved":false}').catch(
              (error: unknown) => error,
            ),
          );
        return { status: "idle", lastMessage: "Published" };
      });
    try {
      const id = await launch();
      const key = nested ? "repeat:1/ask" : "ask";
      await expect
        .poll(() => inspect().execution?.find((step) => step.key === key)?.status)
        .toBe("waiting");
      await runner.answer(parent.id, id, key, answer);
      if (nested) {
        await expect
          .poll(() => inspect().execution?.find((step) => step.nodeId === "innerGate")?.status)
          .toBe("waiting");
        await runner.answer(parent.id, id, "repeat:1/innerGate", "original");
      }
      release.resolve();
      await expect.poll(() => conflicts.length).toBe(nested ? 5 : 3);
      expect(await store.read(id, gate.output)).toBe(answer);
      for (const conflict of conflicts)
        expect(conflict).toEqual(
          expect.objectContaining({ message: expect.stringMatching(/parallel/i) }),
        );
      await expect.poll(() => inspect().status).toBe("done");
      await runner.dispose();
      await restored.restore(paseo);
      for (const run of [inspect(), (await store.load(id))!.run, restored.inspect(parent.id)!]) {
        expect(run.execution?.find((step) => step.key === key)).toMatchObject({
          status: "done",
          answer,
        });
        expect(run.execution?.find((step) => step.key === "route")?.decision).toBe(true);
      }
      expect(await store.read(id, "report.json")).toBe("complete");
      expect(await store.read(id, "extra.txt")).toBe("metadata");
      if (nested) expect(await store.read(id, "inner.txt")).toBe("original");
      expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
      expect(handle.startTurn).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      await runner.dispose();
      await restored.dispose();
    }
  },
);

test.each([false, true])(
  "a shared worker stays running after a parallel retry hands it off (cancel=%s)",
  async (cancel) => {
    const { runner, root, parent, paseo, handle, nodes, store, inspect, launch } =
      await retryFixture();
    const restored = new Orchestration(root);
    const work = nodes[1];
    if (work.kind !== "agent-turn") throw new Error("Expected a worker");
    nodes.splice(1, 1, {
      kind: "parallel",
      id: "both",
      label: "Both",
      branches: [[work], [legacyStep, { ...work, id: "next", outputs: ["next.md"] }]],
    });
    const polling = Promise.withResolvers<void>();
    const tick = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    const running = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    handle.startTurn
      .mockResolvedValueOnce("initial")
      .mockResolvedValueOnce("retry")
      .mockResolvedValueOnce("next");
    handle.waitForFinish
      .mockImplementationOnce(async (_, turnId) => {
        await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
        return { status: "idle", lastMessage: "Partial" };
      })
      .mockImplementationOnce(async (_, turnId) => {
        await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
        vi.mocked(delay).mockImplementationOnce(() => {
          polling.resolve();
          return tick.promise;
        });
        await runner.answer(parent.id, inspect().id, "ask", "go");
        await polling.promise;
        return { status: "idle", lastMessage: "Retry complete" };
      })
      .mockImplementationOnce(async (_, turnId) => {
        await runner.writeArtifact(handle.id, "next.md", "next", { turnId });
        running.resolve();
        await finish.promise;
        return { status: "idle", lastMessage: "Next complete" };
      });
    const save = WorkflowStore.prototype.save;
    const spy = vi.spyOn(WorkflowStore.prototype, "save").mockImplementation(async function (
      this: WorkflowStore,
      owner,
      run,
      ...options
    ) {
      if (run.execution?.some((item) => item.key === "work" && item.status === "done")) {
        saving.resolve();
        await commit.promise;
      }
      return save.call(this, owner, run, ...options);
    });
    const controller = new AbortController();
    const frames: Run[] = [];
    runner.observe(
      parent.id,
      (run) => {
        if (run) frames.push(structuredClone(run));
      },
      controller.signal,
    );
    try {
      const id = await launch();
      await saving.promise;
      tick.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await expect(
        runner.writeArtifact(handle.id, "kept.md", "late", { turnId: "retry" }),
      ).rejects.toThrow(/turn/i);
      commit.resolve();
      await running.promise;
      const current = [structuredClone(inspect()), frames.at(-1)!, (await store.load(id))!.run];
      if (cancel) await runner.cancel(parent.id, id);
      finish.resolve();
      await expect.poll(() => inspect().status).toBe(cancel ? "canceled" : "done");
      await runner.dispose();
      await restored.restore(paseo);
      for (const run of current) {
        expect(run.execution!.find((step) => step.key === "next")).toMatchObject({
          status: "running",
          turnId: "next",
        });
        expect(run.members[0].status).toBe("running");
      }
      for (const run of [inspect(), (await store.load(id))!.run, restored.inspect(parent.id)!])
        expect(run.members[0].status).toBe(cancel ? "canceled" : "done");
      expect(handle.startTurn).toHaveBeenCalledTimes(3);
      expect(await store.read(id, "kept.md")).toBe("first");
    } finally {
      controller.abort();
      tick.resolve();
      commit.resolve();
      finish.resolve();
      spy.mockRestore();
      await runner.dispose();
      await restored.dispose();
    }
  },
);

test.each(["waiting for writer", "restored retry", "matching retry"] as const)(
  "only the dispatched retry can publish missing artifacts (%s)",
  async (phase) => {
    const { runner, store, parent, worker, handle, coordinator, inspect, paseo, nodes } =
      await retryFixture();
    const waiting = phase === "waiting for writer";
    const valid = phase === "matching retry";
    const run = agentRun(handle.id, waiting ? "write" : "read-only");
    if (waiting) worker.options.sandbox_mode = "workspace-write";
    run.definition!.nodes = [...nodes, cleanup];
    run.sharedDirectory = await store.createSharedDirectory(run.id);
    // Resume the saved reservation without scheduling another automatic diagnosis
    // when this attempt finishes without its required artifact.
    run.autoRetry = "disabled";
    const messageId = randomUUID();
    run.recovery = {
      id: randomUUID(),
      node: "work",
      status: "retrying",
      retryAttempt: 2,
      retryMessageId: messageId,
      previousError: "Missing missing.md",
      guidance: "Publish missing.md",
    };
    Object.assign(
      run.execution![2],
      waiting
        ? { attempt: 1, status: "failed", messageId: randomUUID(), turnId: "previous" }
        : { attempt: 2, messageId, turnId: "retry-A" },
    );
    await store.write(run.id, "kept.md", "first");
    await saveBoundWorkflow(store, parent, run);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const acquire = WorkflowStore.prototype.acquire;
    const controller = new AbortController();
    const terminal = Promise.withResolvers<Run>();
    runner.observe(
      parent.id,
      (current) => {
        if (current?.id === run.id && (current.status === "done" || current.status === "failed"))
          terminal.resolve(structuredClone(current));
      },
      controller.signal,
    );
    const writer = vi
      .spyOn(WorkflowStore.prototype, "acquire")
      .mockImplementationOnce(async function (this: WorkflowStore, ...args) {
        entered.resolve();
        await resume.promise;
        return acquire.apply(this, args);
      });
    handle.startTurn.mockResolvedValue("retry-A");
    handle.waitForFinish.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return { status: "idle", lastMessage: "Summary only" };
    });
    try {
      await runner.restore(paseo);
      await entered.promise;
      if (valid) {
        await runner.writeArtifact(handle.id, "missing.md", "second", { turnId: "retry-A" });
      } else {
        await expect(
          runner.writeArtifact(handle.id, "missing.md", "manual", { turnId: "manual-B" }),
        ).rejects.toThrow(/turn/i);
        await expect(
          runner.writeArtifact(handle.id, "kept.md", "late", { turnId: "previous" }),
        ).rejects.toThrow(/turn/i);
        await expect(
          runner.writeArtifact(handle.id, "missing.md", "anonymous", { turnId: null }),
        ).rejects.toThrow(/turn/i);
      }
      resume.resolve();
      expect((await terminal.promise).status).toBe(valid ? "done" : "failed");
      expect((await store.load(run.id))?.run.status).toBe(valid ? "done" : "failed");
      expect(handle.startTurn).toHaveBeenCalledTimes(waiting ? 1 : 0);
      expect(handle.waitForFinish).toHaveBeenCalledExactlyOnceWith(expect.any(Number), "retry-A");
      expect(coordinator.startTurn).not.toHaveBeenCalled();
      if (!valid) {
        expect(inspect().error).toContain("missing.md");
        expect(inspect().execution!.some((e) => e.kind === "end")).toBe(false);
        expect(await store.read(run.id, "kept.md")).toBe("first");
        await expect(store.read(run.id, "missing.md")).rejects.toThrow();
      }
    } finally {
      controller.abort();
      resume.resolve();
      writer.mockRestore();
      await runner.dispose();
    }
  },
);

test.each(["touch", "replace", "edit"])(
  "a restored retry checks file identity and contents against its saved baseline (%s)",
  async (action) => {
    const { runner, store, parent, handle, coordinator, nodes, paseo } = await retryFixture(
      (json) => JSON.stringify({ ...JSON.parse(json), guidance: null }),
    );
    const run = agentRun(handle.id, "read-only");
    run.definition!.nodes = nodes;
    run.sharedDirectory = await store.createSharedDirectory(run.id);
    await store.write(run.id, "kept.md", "partial");
    const { revision } = await store.write(run.id, "missing.md", "prior");
    const file = path.join(run.sharedDirectory, "missing.md");
    const stat = await lstat(file, { bigint: true });
    const baseline = [
      `${stat.dev}.${stat.ino}.${stat.birthtimeNs}`,
      stat.mtimeNs,
      stat.ctimeNs,
      revision,
    ].join(":");
    const messageId = randomUUID();
    run.autoRetry = "used";
    run.recovery = {
      id: randomUUID(),
      node: "work",
      status: "retrying",
      retryAttempt: 2,
      retryMessageId: messageId,
      previousError: "Missing output",
      guidance: "Publish missing.md",
    };
    Object.assign(run.execution![2], {
      attempt: 2,
      messageId,
      turnId: "retry",
      outputBaseline: { "missing.md": baseline },
    });
    await saveBoundWorkflow(store, parent, run);
    if (action === "touch") await utimes(file, 1, 1);
    else if (action === "edit") await writeFile(file, "updated in place");
    else await store.write(run.id, "missing.md", "prior");
    const controller = new AbortController();
    const terminal = Promise.withResolvers<Run>();
    const reserved = Promise.withResolvers<Run>();
    const backoff = Promise.withResolvers<void>();
    runner.observe(
      parent.id,
      (current) => {
        if (current?.id !== run.id) return;
        if (current.recovery?.nextRetryAt !== undefined && !current.recovery.diagnosisTurnId) {
          vi.mocked(delay).mockImplementationOnce(() => backoff.promise);
          reserved.resolve(structuredClone(current));
        }
        if (current.status === "done" || current.status === "failed")
          terminal.resolve(structuredClone(current));
      },
      controller.signal,
    );
    try {
      await runner.restore(paseo);
      if (action === "touch") {
        const waiting = await reserved.promise;
        expect(waiting.status).toBe("running");
        expect(waiting.recovery).toMatchObject({
          status: "diagnosing",
          previousError: expect.stringContaining("missing.md"),
          nextRetryAt: expect.any(Number),
        });
        const saved = (await store.load(run.id))!.run;
        expect(saved).toMatchObject({
          status: "failed",
          error: expect.stringContaining("missing.md"),
          recovery: waiting.recovery,
        });
        expect(coordinator.startTurn).not.toHaveBeenCalled();
        expect(handle.startTurn).not.toHaveBeenCalled();
        backoff.resolve();
      }
      const completed = await terminal.promise;
      expect(completed.status).not.toBe("running");
      expect(completed.status).toBe(action === "touch" ? "failed" : "done");
      expect((await store.load(run.id))?.run.status).toBe(completed.status);
      expect(coordinator.startTurn).toHaveBeenCalledTimes(action === "touch" ? 1 : 0);
      if (action === "touch") {
        expect(completed.error).toContain("missing.md");
        expect(completed.recovery?.status).toBe("failed");
        expect(await store.read(run.id, "missing.md")).toBe("prior");
      }
      expect(await store.read(run.id, "kept.md")).toBe("partial");
      expect(handle.startTurn).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      backoff.resolve();
      await runner.dispose();
    }
  },
);

test("a stopped turn cannot publish an artifact staged before cancellation", async () => {
  const { runner, handle, store, parent, launch } = await retryFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<{ status: string; lastMessage: string }>();
  handle.startTurn.mockResolvedValue("turn-A");
  handle.waitForFinish.mockImplementationOnce(() => {
    waiting.resolve();
    return reply.promise;
  });
  const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const write = vi.mocked(writeFile).mockImplementation(async (file, data, opts) => {
    await original.writeFile(file, data, opts);
    if (path.basename(String(file)).startsWith("missing.md.")) {
      entered.resolve();
      await release.promise;
    }
  });
  try {
    const id = await launch();
    await waiting.promise;
    const saving = runner.writeArtifact(handle.id, "missing.md", "late", { turnId: "turn-A" });
    await entered.promise;
    const stopping = runner.cancel(parent.id, id);
    release.resolve();
    await expect(saving).rejects.toThrow();
    await stopping;
    await expect(store.read(id, "missing.md")).rejects.toThrow();
  } finally {
    release.resolve();
    reply.resolve({ status: "idle", lastMessage: "Finished" });
    write.mockRestore();
    await runner.dispose();
  }
});

test.each([
  { stage: "target", reject: true },
  { stage: "target", reject: false },
  { stage: "run", reject: true },
  { stage: "run", reject: false },
])(
  "reconnecting during a $stage checkpoint sees only durable success (reject=$reject)",
  async ({ stage, reject }) => {
    const { runner, root, parent, handle, launch, inspect, store, paseo, nodes } =
      await retryFixture();
    nodes.push(end);
    handle.waitForFinish
      .mockResolvedValueOnce({ status: "timeout", lastMessage: "" })
      .mockImplementationOnce(async (_, turnId) => {
        await runner.writeArtifact(handle.id, "kept.md", "one", { turnId });
        await runner.writeArtifact(handle.id, "missing.md", "two", { turnId });
        return { status: "idle", lastMessage: "Complete" };
      });
    const next = new Orchestration(root);
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let seen = false;
    const original = WorkflowStore.prototype.save;
    const save = vi
      .spyOn(WorkflowStore.prototype, "save")
      .mockImplementation(async function (this: WorkflowStore, owner, run) {
        if (
          !seen &&
          (stage === "target" ? run.recovery?.status === "done" : run.status === "done")
        ) {
          seen = true;
          blocked.resolve();
          await release.promise;
          if (reject) throw new Error("Save failed: " + stage);
        }
        return original.call(this, owner, run);
      });
    const ctrl = new AbortController();
    const observe = () => {
      const events: Run[] = [];
      runner.observe(
        parent.id,
        (run) => {
          if (run) events.push(structuredClone(run));
        },
        ctrl.signal,
      );
      return events;
    };
    try {
      const early = observe();
      const id = await launch();
      await blocked.promise;
      const late = observe();
      const history = async () => (await runner.workflowHistory(parent.id))[0].status;
      expect(await history()).toBe("running");
      for (const current of [inspect(), early.at(-1)!, late.at(-1)!, (await store.load(id))!.run]) {
        expect(current.status).toBe("running");
        if (stage === "target") {
          expect(current.recovery?.status).toBe("retrying");
          expect(current.members[0].status).toBe("running");
          expect(current.execution?.find((e) => e.key === "work")?.status).toBe("running");
        }
      }
      release.resolve();
      const expected = reject ? "failed" : "done";
      for (const events of [early, late]) {
        await expect
          .poll(() => events.find((e) => e.status !== "running" && e.status !== "approval")?.status)
          .toBe(expected);
        if (reject && stage === "target")
          expect(events.some((e) => e.recovery?.status === "done")).toBe(false);
      }
      await runner.dispose();
      await next.restore(paseo);
      expect(await history()).toBe(expected);
      for (const current of [inspect(), (await store.load(id))!.run, next.inspect(parent.id)!]) {
        expect(current.status).toBe(expected);
        expect(current.recovery?.status).toBe(reject && stage === "target" ? "failed" : "done");
      }
    } finally {
      release.resolve();
      ctrl.abort();
      save.mockRestore();
      await runner.dispose();
      await next.dispose();
    }
  },
);

test.each(["dispose", "cancel"] as const)(
  "a retry interrupted before startTurn retains the first receipt after %s",
  async (mode) => {
    const { runner, parent, coordinator, handle, inspect, launch, store, paseo, root, nodes } =
      await retryFixture();
    nodes.push(cleanup);
    const next = new Orchestration(root);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = WorkflowStore.prototype.save;
    const first = randomUUID();
    handle.startTurn.mockResolvedValueOnce(first);
    handle.waitForFinish.mockImplementationOnce(async () => {
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId: first });
      await runner.workflowResult(handle.id, { summary: "ready" }, first);
      return { status: "idle", lastMessage: null };
    });
    const spy = vi
      .spyOn(WorkflowStore.prototype, "save")
      .mockImplementation(async function (this: WorkflowStore, owner, run) {
        await original.call(this, owner, run);
        if (
          run.recovery?.status === "retrying" &&
          run.execution?.at(-1)?.attempt === 2 &&
          !run.execution.at(-1)?.turnId
        ) {
          entered.resolve();
          await release.promise;
        }
      });
    try {
      const id = await launch();
      await entered.promise;
      const receipt = {
        turnId: first,
        messageId: handle.startTurn.mock.calls[0][1].messageId,
        attempt: 1,
        result: { summary: "ready" },
      };
      expect(inspect().execution?.at(-1)).toMatchObject(receipt);
      const stopping = mode === "cancel" ? runner.cancel(parent.id, id) : runner.dispose();
      release.resolve();
      await stopping;
      await runner.dispose();
      const saved = (await store.load(id))!.run;
      await next.restore(paseo);
      for (const run of [saved, next.inspect(parent.id)!]) {
        expect(run.execution?.at(-1)).toMatchObject(receipt);
        expect(run).toMatchObject({
          status: mode === "cancel" ? "canceled" : "failed",
          autoRetry: "used",
          recovery: { status: "failed", previousError: expect.stringContaining("missing.md") },
        });
        if (mode === "dispose") expect(run.execution?.at(-1)?.error).toContain("missing.md");
        expect(run.execution?.some((step) => step.kind === "end")).toBe(false);
      }
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
      expect(await store.read(id, "kept.md")).toBe("first");
    } finally {
      release.resolve();
      spy.mockRestore();
      await runner.dispose();
      await next.dispose();
    }
  },
);

test("a file error obtained before a sibling timeout still counts after internal cancellation", async () => {
  const { runner, handle, nodes, store, coordinator, launch, inspect } = await retryFixture();
  const work = nodes[1];
  nodes.splice(
    1,
    1,
    {
      kind: "parallel",
      id: "both",
      label: "Both",
      branches: [
        [work],
        [
          {
            kind: "condition",
            id: "gate",
            label: "Gate",
            condition: { file: "absent.json", equals: true },
            whenTrue: [],
            otherwise: [],
          },
        ],
      ],
    },
    cleanup,
  );
  const missing = Promise.withResolvers<void>();
  const stopping = Promise.withResolvers<void>();
  const stop = StructuredWorkflow.prototype.stop;
  const cleanupStarted = vi
    .spyOn(StructuredWorkflow.prototype, "stop")
    .mockImplementationOnce(function (this: StructuredWorkflow) {
      stopping.resolve();
      return stop.call(this);
    });
  const read = WorkflowStore.prototype.read;
  const reads = vi
    .spyOn(WorkflowStore.prototype, "read")
    .mockImplementationOnce(async function (this: WorkflowStore, id, file) {
      try {
        return await read.call(this, id, file);
      } catch (error) {
        expect(error).toMatchObject({ code: "ENOENT" });
        missing.resolve();
        await stopping.promise;
        await store.write(id, file, "true");
        throw error;
      }
    });
  handle.waitForFinish.mockImplementationOnce(async () => {
    await missing.promise;
    return { status: "timeout", lastMessage: null };
  });
  try {
    const id = await launch();
    await expect.poll(() => inspect().status).not.toBe("running");
    expect(cleanupStarted).toHaveBeenCalledTimes(1);
    expect(coordinator.startTurn).not.toHaveBeenCalled();
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
    expect(reads.mock.calls.filter(([, file]) => file === "absent.json")).toHaveLength(1);
    for (const run of [inspect(), (await store.load(id))!.run]) {
      expect(run).toMatchObject({ status: "failed", autoRetry: "enabled" });
      expect(run.recovery).toBeUndefined();
      expect(run.error).toContain("timed out");
      expect(run.error).toContain("absent.json");
      expect(run.execution!.find((step) => step.key === "gate")?.error).toContain("absent.json");
      expect(run.execution!.some((step) => step.kind === "end")).toBe(false);
    }
  } finally {
    missing.resolve();
    stopping.resolve();
    cleanupStarted.mockRestore();
    reads.mockRestore();
    await runner.dispose();
  }
});

test.each(["agent", "condition"] as const)(
  "independent parallel failures prevent retry when %s fails first",
  async (first) => {
    const { runner, handle, coordinator, nodes, store, inspect, launch } = await retryFixture();
    const work = nodes[1];
    nodes.splice(
      1,
      1,
      {
        kind: "parallel",
        id: "both",
        label: "Both",
        branches: [
          [work],
          [
            {
              kind: "condition",
              id: "gate",
              label: "Gate",
              condition: { file: "absent.json", equals: true },
              whenTrue: [],
              otherwise: [],
            },
          ],
        ],
      },
      cleanup,
    );
    const releaseAgent = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const read = WorkflowStore.prototype.read;
    const reads = vi
      .spyOn(WorkflowStore.prototype, "read")
      .mockImplementation(async function (this: WorkflowStore, id, file) {
        if (file === "absent.json") {
          reading.resolve();
          await releaseRead.promise;
        }
        return read.call(this, id, file);
      });
    handle.waitForFinish.mockImplementationOnce(async () => {
      waiting.resolve();
      await releaseAgent.promise;
      return { status: "timeout", lastMessage: null };
    });
    const original = WorkflowStore.prototype.save;
    let gated = false;
    const save = vi
      .spyOn(WorkflowStore.prototype, "save")
      .mockImplementation(async function (this: WorkflowStore, owner, run) {
        const failed = (key: string) =>
          run.execution?.some((step) => step.key === key && step.status === "failed");
        if (
          !gated &&
          failed(first === "agent" ? "work" : "gate") &&
          !failed(first === "agent" ? "gate" : "work")
        ) {
          gated = true;
          releaseAgent.resolve();
          releaseRead.resolve();
          await vi.waitFor(() => expect(failed("work") && failed("gate")).toBe(true));
          await store.write(run.id, "absent.json", "true");
        }
        return original.call(this, owner, run);
      });
    try {
      const id = await launch();
      await Promise.all([reading.promise, waiting.promise]);
      if (first === "agent") releaseAgent.resolve();
      else releaseRead.resolve();
      await expect.poll(() => inspect().status).not.toBe("running");
      expect(coordinator.startTurn).not.toHaveBeenCalled();
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(reads.mock.calls.filter(([, name]) => name === "absent.json")).toHaveLength(1);
      for (const snapshot of [inspect(), (await store.load(id))!.run]) {
        expect(snapshot).toMatchObject({ status: "failed", autoRetry: "enabled" });
        expect(snapshot.recovery).toBeUndefined();
        expect(snapshot.error).toContain("absent.json");
        expect(snapshot.error).toContain("timed out");
        expect(snapshot.execution?.find((e) => e.key === "work")?.error).toContain("timed out");
        expect(snapshot.execution?.find((e) => e.key === "gate")?.error).toContain("absent.json");
        expect(snapshot.execution?.some((e) => e.kind === "end")).toBe(false);
      }
    } finally {
      releaseAgent.resolve();
      releaseRead.resolve();
      reads.mockRestore();
      save.mockRestore();
      await runner.dispose();
    }
  },
);

test.each([true, false])(
  "an idle worker without a reply never inherits a later manual turn error (notified=%s)",
  async (notified) => {
    const { runner, root, handle, coordinator, parent, paseo, inspect, launch, store } =
      await retryFixture();
    const next = new Orchestration(root);
    const marker = "manual-B-only";
    const send = vi.fn();
    Object.assign(coordinator, { send });
    handle.startTurn.mockResolvedValueOnce("turn-A");
    handle.waitForFinish.mockImplementation(async () => {
      if (notified) await runner.parentTurnEnded(handle.id, "manual-B", marker);
      return { status: "idle", lastMessage: null, final: { status: "error", lastError: marker } };
    });
    try {
      const id = await launch();
      await expect.poll(() => inspect().status).toBe("failed");
      await runner.dispose();
      await next.restore(paseo);
      await next.diagnoseFailure(parent.id, id);
      for (const snapshot of [inspect(), (await store.load(id))!.run, next.inspect(parent.id)!]) {
        expect(snapshot.error).toMatch(/check.*original Agent/i);
        expect(JSON.stringify(snapshot)).not.toContain(marker);
      }
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).not.toContain(marker);
      expect(handle.waitForFinish.mock.calls.map(([, turn]) => turn)).toEqual(["turn-A", "turn-A"]);
      expect(coordinator.startTurn).not.toHaveBeenCalled();
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(handle.closeSession).not.toHaveBeenCalled();
    } finally {
      await runner.dispose();
      await next.dispose();
    }
  },
);

test.each([
  { source: "query", readable: true },
  { source: "query", readable: false },
  { source: "history", readable: true },
  { source: "history", readable: false },
] as const)(
  "only the original worker turn can resolve a lost $source result (readable=$readable)",
  async ({ source, readable }) => {
    const { runner, root, paseo, parent, handle, coordinator, store, inspect, launch, nodes } =
      await retryFixture();
    const next = new Orchestration(root);
    const turnId = randomUUID();
    const query = source === "query";
    const reason = query
      ? "Lookup failed for A"
      : "Conversation history could not be saved: disk full";
    const unreadable = {
      status: query ? "error" : "idle",
      // Only the per-turn lookup can supply the original reason. The session may already be on B.
      error: reason,
      lastMessage: null,
      final: { status: "error", lastError: "Manual B failed" },
    };
    nodes.push(readable ? end : cleanup);
    handle.startTurn.mockResolvedValueOnce(turnId);
    handle.waitForFinish.mockImplementationOnce(async () => {
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
      await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
      await runner.parentTurnEnded(handle.id, turnId);
      if (query) {
        await runner.parentTurnEnded(handle.id, "manual-B", "Manual B failed");
        throw new Error("Transport interrupted");
      }
      return unreadable;
    });
    if (query) handle.waitForFinish.mockResolvedValueOnce(unreadable);
    if (!readable) handle.waitForFinish.mockResolvedValueOnce(unreadable);
    try {
      const id = await launch();
      await expect.poll(() => inspect().status).not.toBe("running");
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(coordinator.startTurn).not.toHaveBeenCalled();
      expect(handle.closeSession).not.toHaveBeenCalled();
      const waits = handle.waitForFinish.mock.calls;
      expect(waits).toHaveLength(query ? 3 : 2);
      expect(waits.every(([ms, key]) => key === turnId && ms <= waits[0][0])).toBe(true);
      await runner.dispose();
      await next.restore(paseo);
      const restored = next.inspect(parent.id)!;
      expect(restored.status).toBe(readable ? "done" : "failed");
      const step = restored.execution!.find((item) => item.key === "work")!;
      expect(step).toMatchObject({
        turnId,
        messageId: handle.startTurn.mock.calls[0][1].messageId,
        attempt: 1,
      });
      if (readable) expect(step.result).toBe("Finished");
      else {
        expect(restored.error).toContain(reason);
        expect(restored.error).toMatch(/check.*original Agent/i);
        expect(restored.execution!.some((item) => item.kind === "end")).toBe(false);
      }
      expect(await store.read(id, "kept.md")).toBe("first");
      expect(await store.read(id, "missing.md")).toBe("second");
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(coordinator.startTurn).not.toHaveBeenCalled();
    } finally {
      await runner.dispose();
      await next.dispose();
    }
  },
);

test.each(["submitted", "failed"] as const)(
  "worker terminal evidence belongs to the requested turn (%s)",
  async (outcome) => {
    const { runner, handle, coordinator, inspect, launch } = await retryFixture();
    const id = randomUUID();
    handle.startTurn.mockResolvedValueOnce(id);
    handle.waitForFinish.mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
      await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
      if (outcome === "submitted") {
        await runner.workflowResult(handle.id, { ok: true }, id);
        return {
          status: "idle",
          lastMessage: null,
          final: { status: "error", lastError: "History unavailable" },
        };
      }
      await runner.parentTurnEnded(handle.id, id, "Original turn failed");
      return {
        status: "error",
        lastMessage: null,
        error: "Original turn failed",
        final: { status: "idle" },
      };
    });
    try {
      await launch();
      await expect.poll(() => inspect().status).toBe("done");
      const retry = outcome === "failed";
      expect(coordinator.startTurn).toHaveBeenCalledTimes(retry ? 1 : 0);
      expect(handle.startTurn).toHaveBeenCalledTimes(retry ? 2 : 1);
      expect(handle.waitForFinish).toHaveBeenCalledTimes(retry ? 2 : 1);
      if (retry) expect(inspect().recovery?.previousError).toBe("Original turn failed");
      else expect(inspect().execution?.at(-1)?.result).toEqual({ ok: true });
    } finally {
      await runner.dispose();
    }
  },
);

test("a timeout while rechecking an unreadable reply cannot authorize a new attempt", async () => {
  const { runner, handle, coordinator, inspect, launch } = await retryFixture();
  handle.waitForFinish
    .mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
      await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
      return {
        status: "idle",
        lastMessage: null,
        final: { status: "error", lastError: "History unavailable" },
      };
    })
    .mockResolvedValueOnce({ status: "timeout", lastMessage: null });
  try {
    await launch();
    await expect.poll(() => inspect().status).not.toBe("running");
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
    expect(coordinator.startTurn).not.toHaveBeenCalled();
    expect(inspect()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("History unavailable"),
    });
  } finally {
    await runner.dispose();
  }
});

test.each(["reservation", "dispatch"] as const)(
  "a failed retry %s preserves the submitted attempt on disk and reload",
  async (stage) => {
    const { root, runner, store, handle, parent, inspect, paseo, launch, coordinator, nodes } =
      await retryFixture();
    const next = new Orchestration(root);
    const id = randomUUID();
    nodes.push(cleanup);
    const submitted = { summary: "Kept file ready", count: 1 };
    const saveError = "Retry " + stage + " unavailable";
    handle.startTurn.mockResolvedValueOnce(id);
    handle.waitForFinish.mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
      await runner.workflowResult(handle.id, submitted, id);
      return { status: "idle", lastMessage: null };
    });
    const save = WorkflowStore.prototype.save;
    let failed = false;
    const spy = vi
      .spyOn(WorkflowStore.prototype, "save")
      .mockImplementation(function (this: WorkflowStore, owner, run) {
        const target = run.execution?.find((step) => step.key === "work");
        if (
          !failed &&
          run.recovery?.status === "retrying" &&
          (stage === "reservation" ||
            (target?.attempt === 2 && !target.turnId && handle.startTurn.mock.calls.length === 1))
        ) {
          failed = true;
          throw new Error(saveError);
        }
        return save.call(this, owner, run);
      });
    try {
      const runId = await launch();
      await expect.poll(() => inspect().status).toBe("failed");
      expect(failed).toBe(true);
      const current = structuredClone(inspect());
      await runner.dispose();
      const saved = (await store.load(runId))!.run;
      await next.restore(paseo);
      for (const run of [current, saved, next.inspect(parent.id)!]) {
        expect(run).toMatchObject({
          status: "failed",
          autoRetry: "used",
          error: stage === "reservation" ? expect.stringContaining("missing.md") : saveError,
        });
        expect(run.recovery).toMatchObject({
          status: "failed",
          previousError: expect.stringContaining("missing.md"),
        });
        if (stage === "reservation") expect(run.recovery?.error).toBe(saveError);
        expect(run.execution?.at(-1)).toMatchObject({
          key: "work",
          status: "failed",
          turnId: id,
          messageId: handle.startTurn.mock.calls[0][1].messageId,
          result: submitted,
          attempt: 1,
        });
      }
      expect(await store.read(runId, "kept.md")).toBe("first");
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      await runner.dispose();
      await next.dispose();
    }
  },
);

test.each(["resolved", "unknown", "execution failure"] as const)(
  "worker result lookup distinguishes a failed query from a failed turn (%s)",
  async (outcome) => {
    const { runner, coordinator, handle, launch, inspect, store } = await retryFixture();
    const turnId = randomUUID();
    handle.startTurn.mockResolvedValueOnce(turnId);
    const failure = {
      status: "error",
      lastMessage: null,
      final: { status: outcome === "execution failure" ? "error" : "idle" },
      error: outcome === "execution failure" ? "Provider failed" : "Last message read failed",
    };
    handle.waitForFinish.mockImplementationOnce(async () => {
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
      await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
      if (outcome === "execution failure")
        await runner.parentTurnEnded(handle.id, turnId, failure.error);
      return failure;
    });
    if (outcome === "unknown") handle.waitForFinish.mockResolvedValueOnce(failure);
    try {
      const id = await launch();
      await expect.poll(() => inspect().status).not.toBe("running");
      const retry = outcome === "execution failure";
      expect(handle.startTurn).toHaveBeenCalledTimes(retry ? 2 : 1);
      expect(coordinator.startTurn).toHaveBeenCalledTimes(retry ? 1 : 0);
      expect(handle.waitForFinish).toHaveBeenCalledTimes(1);
      if (!retry)
        expect(handle.waitForFinish.mock.calls.map(([, waitedTurn]) => waitedTurn)).toEqual([
          turnId,
          turnId,
        ]);
      expect(inspect().status).toBe(outcome === "unknown" ? "failed" : "done");
      if (outcome === "unknown") {
        expect(inspect().error).toMatch(/check.*original Agent/i);
        expect((await store.load(id))!.run.execution?.at(-1)).toMatchObject({ turnId, attempt: 1 });
      }
      expect(await store.read(id, "kept.md")).toBe("first");
    } finally {
      await runner.dispose();
    }
  },
);

test.each(["canceled", "failed", "finished"] as const)(
  "submitted worker result does not prove completion after both waits disconnect (%s)",
  async (outcome) => {
    const { runner, handle, worker, store, inspect, nodes, launch, coordinator } =
      await retryFixture();
    const turnId = randomUUID();
    nodes.push(cleanup);
    let active = false;
    vi.spyOn(handle, "refresh").mockImplementation(async () => ({
      agent: { ...worker, activeTurn: active ? { turnId } : null },
    }));
    handle.startTurn.mockResolvedValueOnce(turnId);
    handle.waitForFinish
      .mockImplementationOnce(async () => {
        active = true;
        await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
        await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
        await runner.workflowResult(handle.id, { submitted: true }, turnId);
        throw new Error("Disconnected");
      })
      .mockRejectedValueOnce(new Error("Disconnected again"));
    handle.closeSession.mockImplementation(async (id: string) => {
      active = false;
      if (outcome === "canceled") await runner.stopParent(handle.id, id);
      else
        await runner.parentTurnEnded(
          handle.id,
          id,
          outcome === "failed" ? "Late failure" : undefined,
        );
    });
    try {
      const id = await launch();
      await expect.poll(() => inspect().status).not.toBe("running");
      expect(inspect().status).toBe("failed");
      expect(inspect().error).toMatch(/check.*original Agent/i);
      expect(handle.closeSession).toHaveBeenCalledExactlyOnceWith(turnId);
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(coordinator.startTurn).not.toHaveBeenCalled();
      const saved = (await store.load(id))!.run;
      expect(saved.execution!.at(-1)).toMatchObject({
        key: "work",
        status: "failed",
        result: { submitted: true },
        turnId,
        attempt: 1,
      });
      expect(await store.read(id, "missing.md")).toBe("second");
    } finally {
      await runner.dispose();
    }
  },
);

test.each(["hook", "response", "restored"] as const)(
  "a canceled worker turn stops automatic recovery (%s)",
  async (order) => {
    const { runner, store, parent, coordinator, handle, inspect, launch, paseo } =
      await retryFixture();
    const turnId = randomUUID();
    const pending = Promise.withResolvers<{ status: string; lastMessage: string; error: string }>();
    const canceled = {
      status: "error",
      lastMessage: "",
      error: "The requested Agent turn was canceled.",
    };
    handle.startTurn.mockResolvedValue(turnId);
    handle.waitForFinish.mockImplementationOnce(() => pending.promise);
    try {
      let id: string;
      if (order === "restored") {
        const run = agentRun(handle.id, "read-only");
        id = run.id;
        run.autoRetry = "enabled";
        run.sharedDirectory = await store.createSharedDirectory(id);
        Object.assign(run.execution![2], { turnId, attempt: 1, messageId: randomUUID() });
        await saveBoundWorkflow(store, parent, run);
        await runner.restore(paseo);
      } else id = await launch();
      await expect.poll(() => handle.waitForFinish.mock.calls.length).toBe(1);
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
      await runner.stopParent(handle.id, "unrelated-turn");
      expect(inspect().status).toBe("running");
      await runner.stopParent(parent.id, "unrelated-coordinator-turn");
      expect(inspect().status).toBe("running");
      if (order === "hook") {
        await runner.stopParent(handle.id, turnId);
        expect(inspect().status).toBe("canceled");
      }
      pending.resolve(canceled);
      await expect.poll(() => inspect().status).not.toBe("running");
      expect(inspect().status).toBe("canceled");
      await runner.stopParent(handle.id, turnId);
      expect(handle.startTurn).toHaveBeenCalledTimes(order === "restored" ? 0 : 1);
      expect(coordinator.startTurn).not.toHaveBeenCalled();
      expect(await store.read(id, "kept.md")).toBe("first");
    } finally {
      pending.resolve(canceled);
      await runner.dispose();
    }
  },
);

test.each(["admission", "wait", "unknown admission", "unknown wait", "unknown history"] as const)(
  "a lost worker receipt never repeats completed work (%s)",
  async (loss) => {
    const { runner, store, handle, coordinator, launch, inspect } = await retryFixture();
    const turnId = randomUUID();
    const unknown = loss.startsWith("unknown");
    let messageId: string;
    handle.startTurn.mockImplementationOnce(async (_, options) => {
      messageId = options.messageId;
      // Direct writes can predate a lost admission receipt, even without a readable timeline.
      await store.write(inspect().id, "kept.md", "first");
      await store.write(inspect().id, "missing.md", "second");
      if (!loss.endsWith("wait")) throw new Error("Lost admission receipt");
      return turnId;
    });
    handle.timeline.refetch = async () => ({
      entries: unknown
        ? []
        : [
            { turnId: "manual", item: { type: "user_message", clientMessageId: "other" } },
            { turnId, item: { type: "user_message", clientMessageId: messageId } },
          ],
    });
    if (loss === "unknown history")
      handle.timeline.refetch = async () => {
        throw new Error("History disconnected");
      };
    if (loss.endsWith("wait"))
      handle.waitForFinish.mockRejectedValueOnce(new Error("Lost wait response"));
    if (unknown)
      handle.waitForFinish.mockImplementation(async () => ({
        status: "error",
        lastMessage: "",
        turnUnavailable: true,
        error: "Unknown outcome",
      }));
    try {
      const id = await launch();
      await expect.poll(() => inspect().status).not.toBe("running");
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(coordinator.startTurn).not.toHaveBeenCalled();
      expect(inspect().status).toBe(unknown ? "failed" : "done");
      const step = (await store.load(id))!.run.execution!.at(-1)!;
      expect(step.messageId).toBe(handle.startTurn.mock.calls[0][1].messageId);
      if (unknown) expect(step.error).toMatch(/check|verify/i);
      else {
        expect(step).toMatchObject({ attempt: 1, turnId, result: "Finished" });
        expect(handle.waitForFinish).toHaveBeenLastCalledWith(expect.any(Number), turnId);
      }
      expect(await store.read(id, "kept.md")).toBe("first");
    } finally {
      await runner.dispose();
    }
  },
);

test.each(["once", "persistent", "save failure", "no stop", "concurrent"])(
  "a reserved retry can be stopped before directory verification (%s)",
  async (mode) => {
    const { root, runner, store, parent, handle, coordinator, paseo, inspect } =
      await retryFixture();
    const run = agentRun(handle.id, "read-only");
    run.autoRetry = "used";
    run.sharedDirectory = await store.createSharedDirectory(run.id);
    run.recovery = {
      id: randomUUID(),
      node: "work",
      status: "retrying",
      retryAttempt: 2,
      retryMessageId: randomUUID(),
      previousError: "Interrupted",
      guidance: "Finish the approved step",
    };
    Object.assign(run.execution![2], {
      status: "failed",
      attempt: 1,
      messageId: randomUUID(),
      error: "Interrupted",
    });
    await saveBoundWorkflow(store, parent, run);
    const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let blocked = true;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const scan = vi.mocked(readdir).mockImplementation(async (dir, options) => {
      if (String(dir) === path.join(root, "runs", run.id)) {
        if (blocked) {
          blocked = mode !== "once";
          throw Object.assign(new Error("cannot scan"), { code: "EIO" });
        }
        if (mode === "concurrent") {
          entered.resolve();
          await release.promise;
        }
      }
      return original.readdir(dir, options);
    });
    const controller = new AbortController();
    const later = new Orchestration(root);
    try {
      await runner.restore(paseo);
      expect(inspect().publicationIssue).toBe("unverified");
      await expect(runner.cancel(randomUUID(), run.id)).rejects.toThrow();
      await expect(runner.cancel(parent.id, randomUUID())).rejects.toThrow();
      await expect(runner.cancel(parent.id, run.id, randomUUID())).rejects.toThrow();
      expect((await store.load(run.id))?.run.status).toBe("running");
      const events: Array<string | undefined> = [];
      runner.observe(parent.id, (r) => events.push(r?.status), controller.signal);
      let restoring: Promise<void> | undefined;
      if (mode === "concurrent") {
        blocked = false;
        restoring = runner.restore(paseo);
        await entered.promise;
      }
      if (mode === "save failure") {
        const save = vi
          .spyOn(WorkflowStore.prototype, "save")
          .mockRejectedValueOnce(new Error("stop write failed"));
        try {
          await expect(runner.cancel(parent.id, run.id)).rejects.toThrow("stop write failed");
        } finally {
          save.mockRestore();
        }
        blocked = false;
        await runner.restore(paseo);
        expect(handle.startTurn).not.toHaveBeenCalled();
        expect(inspect().error).toContain("stop write failed");
      }
      if (mode !== "no stop") {
        await runner.cancel(parent.id, run.id, run.recovery.id);
        expect((await store.load(run.id))?.run).toMatchObject({
          status: "canceled",
          recovery: { status: "failed" },
        });
        expect(events).toContain("canceled");
        if (mode === "persistent") await runner.restore(paseo);
      }
      blocked = false;
      release.resolve();
      await Promise.all([restoring, runner.restore(paseo), runner.restore(paseo)]);
      const expected = mode === "no stop" ? "done" : "canceled";
      await expect.poll(() => inspect().status).toBe(expected);
      expect(inspect().publicationIssue).toBeUndefined();
      await runner.dispose();
      await later.restore(paseo);
      expect(later.inspect(parent.id)?.status).toBe(expected);
      expect(handle.startTurn).toHaveBeenCalledTimes(mode === "no stop" ? 1 : 0);
      expect(handle.closeSession).not.toHaveBeenCalled();
      expect(coordinator.startTurn).not.toHaveBeenCalled();
      expect(events).not.toContain(undefined);
    } finally {
      release.resolve();
      controller.abort();
      scan.mockRestore();
      await runner.dispose();
      await later.dispose();
    }
  },
);

test.each(["reserved", "separate reservation", "already sent", "missing guidance"] as const)(
  "only the exact saved retry can dispatch on restore (%s)",
  async (state) => {
    const { runner, store, parent, coordinator, handle, inspect, paseo } = await retryFixture();
    const run = agentRun(handle.id, "read-only");
    run.autoRetry = "used";
    run.sharedDirectory = await store.createSharedDirectory(run.id);
    run.recovery = {
      id: randomUUID(),
      node: "work",
      status: "retrying",
      retryAttempt: 2,
      previousError: "Interrupted",
      guidance: state === "missing guidance" ? undefined : "Complete the approved step",
    };
    const messageId = randomUUID();
    const separate = state === "separate reservation";
    if (separate) run.recovery.retryMessageId = messageId;
    Object.assign(run.execution![2], {
      status: "failed",
      attempt: state === "already sent" ? 2 : 1,
      messageId: separate ? randomUUID() : messageId,
      turnId: separate ? "original-turn" : undefined,
      result: separate ? { previous: true } : undefined,
      error: "Interrupted",
    });
    await saveBoundWorkflow(store, parent, run);
    try {
      await runner.restore(paseo);
      await expect.poll(() => inspect().status).not.toBe("running");
      expect(coordinator.startTurn).not.toHaveBeenCalled();
      if (state === "reserved" || separate) {
        expect(inspect().status).toBe("done");
        expect(inspect().execution?.at(-1)).toMatchObject({
          attempt: 2,
          result: "Finished",
          messageId,
        });
        expect(handle.startTurn).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining("Complete the approved step"),
          { messageId },
        );
      } else {
        expect(inspect()).toMatchObject({ status: "failed", error: "Interrupted" });
        expect(handle.startTurn).not.toHaveBeenCalled();
      }
    } finally {
      await runner.dispose();
    }
  },
);

test("a downstream failure saved after retry cannot reuse the recovery of another step", async () => {
  const { runner, store, parent, coordinator, handle, inspect, paseo } = await retryFixture();
  const run = agentRun(handle.id, "read-only");
  run.autoRetry = "used";
  run.sharedDirectory = await store.createSharedDirectory(run.id);
  run.recovery = {
    id: randomUUID(),
    node: "work",
    status: "retrying",
    retryAttempt: 2,
    previousError: "First failed",
    guidance: "Finish work",
  };
  Object.assign(run.execution![2], { status: "done", attempt: 2, result: "Complete" });
  run.definition!.nodes.push({
    kind: "agent-turn",
    id: "next",
    label: "Next",
    agent: "worker",
    prompt: "Next",
  });
  run.execution!.push({
    ...agentStep(handle.id, "next"),
    status: "failed",
    attempt: 1,
    turnId: "lost",
    error: "Next failed",
  });
  handle.waitForFinish.mockImplementationOnce(async () => ({
    status: "error",
    turnUnavailable: true,
    lastMessage: "",
  }));
  await saveBoundWorkflow(store, parent, run);
  try {
    await runner.restore(paseo);
    await expect.poll(() => inspect().status).not.toBe("running");
    expect(handle.startTurn).not.toHaveBeenCalled();
    expect(coordinator.startTurn).not.toHaveBeenCalled();
    expect(inspect()).toMatchObject({
      status: "failed",
      error: "Next failed",
      autoRetry: "used",
      recovery: { status: "done", node: "work" },
    });
    expect(inspect().execution?.at(-1)).toMatchObject({
      status: "failed",
      error: "Next failed",
      attempt: 1,
    });
  } finally {
    await runner.dispose();
  }
});

test.each([false, true])(
  "a loop output must be published in its own iteration (republish=%s)",
  async (republish) => {
    const { runner, store, nodes, coordinator, handle, inspect, launch } = await retryFixture();
    const work: WorkflowDefinition["nodes"][number] = {
      kind: "agent-turn",
      id: "publish",
      label: "Publish",
      agent: "worker",
      prompt: "Publish",
      outputs: ["report.json"],
    };
    nodes.splice(
      1,
      1,
      {
        kind: "loop",
        id: "cycle",
        label: "Cycle",
        maxIterations: 2,
        until: { file: "report.json", equals: true },
        body: [work],
        onLimit: [],
      },
      cleanup,
    );
    const publish = async (_: number, turnId: string) => {
      await runner.writeArtifact(handle.id, "report.json", "false", { turnId });
      return { status: "idle", lastMessage: "Published" };
    };
    handle.waitForFinish
      .mockImplementationOnce(publish)
      .mockResolvedValueOnce({ status: "timeout", lastMessage: "" });
    if (republish) handle.waitForFinish.mockImplementationOnce(publish);
    else
      coordinator.waitForFinish
        .mockImplementationOnce(coordinator.waitForFinish.getMockImplementation()!)
        .mockResolvedValueOnce({ status: "idle", lastMessage: "invalid guidance" });
    try {
      const id = await launch();
      await expect.poll(() => inspect().status, { timeout: 4000 }).not.toBe("running");
      expect(inspect().status).toBe(republish ? "done" : "failed");
      expect(coordinator.startTurn).toHaveBeenCalledTimes(republish ? 1 : 2);
      expect(handle.startTurn).toHaveBeenCalledTimes(3);
      expect(inspect().recovery?.node).toBe("cycle:2/publish");
      if (!republish) {
        expect(inspect().error).toContain("report.json");
        expect(await store.read(id, "report.json")).toBe("false");
      }
    } finally {
      await runner.dispose();
    }
  },
);

test("a later failure gets its own automatic recovery after a successful retry", async () => {
  const { runner, handle, coordinator, nodes, inspect, launch } = await retryFixture();
  nodes.push({ kind: "agent-turn", id: "later", agent: "worker", label: "Later", prompt: "Next" });
  handle.waitForFinish
    .mockResolvedValueOnce({ status: "timeout", lastMessage: "" })
    .mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "kept.md", "done", { turnId });
      await runner.writeArtifact(handle.id, "missing.md", "done", { turnId });
      return { status: "idle", lastMessage: "Complete" };
    })
    .mockResolvedValueOnce({ status: "timeout", lastMessage: "" });
  try {
    await launch();
    await expect.poll(() => inspect().status, { timeout: 4000 }).toBe("done");
    expect(inspect()).toMatchObject({
      autoRetry: "used",
      recovery: { node: "later", status: "done" },
    });
    expect(inspect().execution?.at(-1)).toMatchObject({ key: "later", status: "done" });
    expect(coordinator.startTurn).toHaveBeenCalledTimes(2);
    expect(handle.startTurn).toHaveBeenCalledTimes(4);
  } finally {
    await runner.dispose();
  }
});

test("the draft tool and followers agree while automatic diagnosis is pending", async () => {
  const { runner, parent, coordinator, inspect, launch, paseo } = await retryFixture();
  const reply = Promise.withResolvers<{ status: string; lastMessage: string }>();
  coordinator.waitForFinish.mockImplementationOnce(() => reply.promise);
  const controller = new AbortController();
  const events: Run[] = [];
  runner.observe(
    parent.id,
    (run) => {
      if (run) events.push(structuredClone(run));
    },
    controller.signal,
  );
  try {
    await launch();
    await expect.poll(() => coordinator.waitForFinish.mock.calls.length).toBe(1);
    const draft = runner.workflowDraft(parent.id);
    expect(draft.status).toBe("running");
    expect(inspect().status).toBe("running");
    expect(events.at(-1)?.status).toBe("running");
    expect((await runner.workflowHistory(parent.id))[0].status).toBe("running");
    await expect(runner.submitAgentWorkflow(parent.id, draft, paseo)).rejects.toThrow("executing");
    reply.resolve({ status: "idle", lastMessage: "Not a valid plan" });
    await expect.poll(() => inspect().status).toBe("failed");
    expect(runner.workflowDraft(parent.id).status).toBe("failed");
    expect((await runner.workflowHistory(parent.id))[0].status).toBe("failed");
    expect(events.at(-1)?.status).toBe("failed");
  } finally {
    controller.abort();
    reply.resolve({ status: "idle", lastMessage: "" });
    await runner.dispose();
  }
});

test.each([0, 31])(
  "an outstanding permission can resume the original worker turn after %i minutes",
  async (elapsedMinutes) => {
    const { runner, handle, coordinator, worker, nodes, inspect, launch } = await retryFixture();
    nodes.splice(1, 1, {
      kind: "agent-turn",
      id: "work",
      agent: "worker",
      label: "Work",
      prompt: "Work",
    });
    const turnId = randomUUID();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const refresh = vi.spyOn(handle, "refresh");
    handle.startTurn.mockResolvedValueOnce(turnId);
    let pending = true;
    const check = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    handle.waitForFinish
      .mockImplementationOnce(async () => {
        refresh.mockImplementation(async () => {
          check.resolve();
          return {
            agent: {
              ...worker,
              activeTurn: { turnId },
              pendingPermissions: pending ? [{ id: "permission" }] : [],
            },
          };
        });
        clock.mockReturnValue(Date.now() + elapsedMinutes * 60_000);
        return { status: "permission", lastMessage: "" };
      })
      .mockImplementationOnce(async () => {
        resumed.resolve();
        return { status: "idle", lastMessage: "Completed" };
      });
    try {
      await launch();
      await check.promise;
      expect(inspect().members[0].status).toBe("permission");
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(coordinator.startTurn).not.toHaveBeenCalled();
      pending = false;
      await resumed.promise;
      await expect.poll(() => inspect().status).toBe("done");
      expect(coordinator.startTurn).not.toHaveBeenCalled();
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(handle.waitForFinish.mock.calls).toEqual([
        [twelveHours, turnId],
        [twelveHours - elapsedMinutes * 60_000, turnId],
      ]);
    } finally {
      clock.mockRestore();
      await runner.dispose();
    }
  },
);

test.each(["unavailable", "canceled", "completed", "stop retry"])(
  "parallel cleanup checks stopped siblings after the retry checkpoint (%s)",
  async (outcome) => {
    const {
      runner,
      worker,
      workers,
      handle,
      coordinator,
      nodes,
      inspect,
      launch,
      create,
      parent,
      store,
    } = await retryFixture();
    const active = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<{ status: string; lastMessage: string }>();
    let retryStarted = false;
    const finishRetry = Promise.withResolvers<void>();
    let savedRetryStatus: string | undefined;
    const { handle: sibling, worker: second } = await retryFixture();
    second.cwd = worker.cwd;
    workers.set(second.id, sibling);
    let running = false;
    vi.spyOn(sibling, "refresh").mockImplementation(async () => ({
      agent: { ...second, activeTurn: running ? { turnId: "sibling-turn" } : null },
    }));
    sibling.startTurn.mockImplementationOnce(async () => {
      running = true;
      return "sibling-turn";
    });
    sibling.waitForFinish.mockImplementation(async (_, turnId) => {
      if (turnId !== "sibling-turn") return { status: "idle", lastMessage: "Reviewed" };
      if (running) {
        active.resolve();
        return delayed.promise;
      }
      const saved = await store.load(inspect().id);
      savedRetryStatus = saved?.run.execution?.find((step) => step.key === "work")?.status;
      if (outcome === "completed") return { status: "idle", lastMessage: "Already reviewed" };
      if (outcome === "canceled")
        return {
          status: "error",
          lastMessage: "",
          error: "The requested Agent turn was canceled.",
        };
      return {
        status: "error",
        lastMessage: "",
        turnUnavailable: true,
        error: "Sibling outcome unavailable",
      };
    });
    sibling.closeSession.mockImplementation(async (turnId: string) => {
      running = false;
      await runner.stopParent(second.id, turnId);
    });
    create.mockResolvedValueOnce(handle).mockResolvedValueOnce(sibling);
    const [first, work] = nodes;
    nodes.splice(
      0,
      2,
      first,
      { kind: "create-agent", id: "other", label: "Other", access: "read-only" },
      {
        kind: "parallel",
        id: "both",
        label: "Both",
        branches: [
          [work],
          [
            {
              kind: "agent-turn",
              id: "other-work",
              label: "Sibling",
              agent: "other",
              prompt: "Other",
            },
          ],
        ],
      },
    );
    handle.waitForFinish
      .mockImplementationOnce(async () => {
        await active.promise;
        return { status: "timeout", lastMessage: "" };
      })
      .mockImplementationOnce(async (_, turnId) => {
        retryStarted = true;
        await finishRetry.promise;
        await runner.writeArtifact(handle.id, "kept.md", "done", { turnId });
        await runner.writeArtifact(handle.id, "missing.md", "done", { turnId });
        return { status: "idle", lastMessage: "Complete" };
      });
    try {
      const id = await launch();
      await expect.poll(() => retryStarted || inspect().status === "failed").toBe(true);
      expect(retryStarted).toBe(true);
      expect(sibling.waitForFinish).toHaveBeenCalledTimes(1);
      if (outcome === "stop retry") {
        await runner.cancel(parent.id, id);
        expect(inspect().status).toBe("canceled");
        expect(sibling.waitForFinish).toHaveBeenCalledTimes(1);
        expect(sibling.startTurn).toHaveBeenCalledTimes(1);
        return;
      }
      finishRetry.resolve();
      await expect.poll(() => inspect().status).not.toBe("running");
      expect(sibling.closeSession).toHaveBeenCalledExactlyOnceWith("sibling-turn");
      expect(sibling.startTurn).toHaveBeenCalledTimes(1);
      expect(savedRetryStatus).toBe("done");
      if (outcome === "completed") {
        expect(inspect().status).toBe("done");
        expect(inspect().execution?.find((step) => step.key === "other-work")).toMatchObject({
          attempt: 1,
          result: "Already reviewed",
          status: "done",
        });
        return;
      }
      expect(inspect().status).toBe("failed");
      expect(inspect().error?.split("\n")[0]).toBe(inspect().recovery?.previousError);
      expect(inspect().execution?.find((step) => step.nodeId === "other-work")).toMatchObject({
        interrupted: true,
      });
      expect(inspect().error).toContain(
        outcome === "unavailable" ? "Sibling outcome unavailable" : "sibling-turn",
      );
      expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
      expect(
        (await store.load(id))!.run.execution?.find((step) => step.key === "work"),
      ).toMatchObject({
        status: "done",
        attempt: 2,
      });
      await runner.retryWithAi(parent.id, id, { skipDiagnosis: true });
      await expect.poll(() => inspect().status).toBe("done");
      expect(handle.startTurn).toHaveBeenCalledTimes(2);
      expect(sibling.startTurn).toHaveBeenCalledTimes(2);
      expect(await store.read(id, "kept.md")).toBe("done");
    } finally {
      finishRetry.resolve();
      active.resolve();
      delayed.resolve({ status: "idle", lastMessage: "Late" });
      await runner.dispose();
    }
  },
);

test("automatic retry finishes a missing output on the original Agent without a terminal failure event", async () => {
  const { runner, store, parent, coordinator, handle, create, inspect, launch } =
    await retryFixture();
  const controller = new AbortController();
  const events: Run[] = [];
  const dispatchCounts: number[] = [];
  runner.observe(
    parent.id,
    (run) => {
      if (run) events.push(structuredClone(run));
      if (run?.execution?.at(-1)?.attempt === 2)
        dispatchCounts.push(handle.startTurn.mock.calls.length);
    },
    controller.signal,
  );
  handle.waitForFinish
    .mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
      return { status: "idle", lastMessage: "Partial" };
    })
    .mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
      return { status: "idle", lastMessage: "Complete" };
    });
  try {
    const id = await launch();
    await expect
      .poll(() => events.find((run) => ["done", "failed", "canceled"].includes(run.status))?.status)
      .toBe("done");
    expect(create).toHaveBeenCalledTimes(1);
    expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
    expect(handle.startTurn).toHaveBeenCalledTimes(2);
    expect(dispatchCounts[0]).toBe(2);
    const [first, retry] = handle.startTurn.mock.calls;
    expect(retry[1].messageId).not.toBe(first[1].messageId);
    expect(retry[0]).toContain("Finish the work already started.");
    expect(retry[0]).toContain("Required output files: kept.md, missing.md");
    expect(await store.read(id, "kept.md")).toBe("first");
    expect(await store.read(id, "missing.md")).toBe("second");
    expect(events.find((run) => run.recovery?.status === "diagnosing")?.status).toBe("running");
    expect(events.every((run) => run.id === id && run.digest === inspect().digest)).toBe(true);
    expect((await store.load(id))?.run).toMatchObject({
      status: "done",
      autoRetry: "used",
      sharedDirectory: events.find((run) => run.sharedDirectory)?.sharedDirectory,
      recovery: {
        status: "done",
        node: "work",
        previousError: expect.stringContaining("missing.md"),
      },
      execution: expect.arrayContaining([
        expect.objectContaining({
          key: "work",
          agentId: handle.id,
          attempt: 2,
          result: "Complete",
        }),
      ]),
    });
  } finally {
    controller.abort();
    await runner.dispose();
  }
});

test("a fresh run from the start preserves the previous retry choice unless overridden", async () => {
  const { runner, store, parent, coordinator, handle, paseo, inspect, launch } =
    await retryFixture();
  async function complete(_: number, turnId: string) {
    await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
    await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
    return { status: "idle", lastMessage: "Complete" };
  }
  handle.waitForFinish.mockImplementationOnce(complete);
  try {
    const first = await launch({ autoRetry: false });
    await expect.poll(() => inspect().status).toBe("done");
    expect(inspect().autoRetry).toBe("disabled");
    handle.waitForFinish
      .mockResolvedValueOnce({ status: "timeout", lastMessage: "" })
      .mockImplementationOnce(complete);
    await runner.rerunWorkflow(parent.id, first, paseo, { autoRetry: true });
    await expect.poll(() => inspect().status).toBe("done");
    const second = inspect().id;
    expect(second).not.toBe(first);
    expect(inspect().autoRetry).toBe("used");
    expect(inspect().recovery?.previousError).toContain("timed out");
    await runner.rerunWorkflow(parent.id, second, paseo, { autoRetry: false });
    await expect.poll(() => inspect().status).toBe("failed");
    expect(inspect().id).not.toBe(second);
    expect(inspect().autoRetry).toBe("disabled");
    expect(inspect().recovery).toBeUndefined();
    expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
    expect((await store.load(second))?.run.autoRetry).toBe("used");
    await runner.retryWithAi(parent.id, inspect().id);
    await expect.poll(() => inspect().recovery?.status).toBe("failed");
    expect(coordinator.startTurn).toHaveBeenCalledTimes(2);
  } finally {
    await runner.dispose();
  }
});

test("an older running snapshot never opts in to automatic diagnosis", async () => {
  const { runner, store, parent, coordinator, handle, paseo, inspect } = await retryFixture();
  const run = agentRun(handle.id, "read-only");
  await saveBoundWorkflow(store, parent, run);
  handle.waitForFinish.mockResolvedValueOnce({ status: "timeout", lastMessage: "" });
  try {
    await runner.restore(paseo);
    await expect.poll(() => inspect().status).toBe("failed");
    expect(inspect().error).toContain("timed out");
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
    expect(coordinator.startTurn).not.toHaveBeenCalled();
  } finally {
    await runner.dispose();
  }
});

test.each([
  ["wrong id", (json: string) => JSON.stringify({ ...JSON.parse(json), id: "another" })],
  ["blank guidance", (json: string) => JSON.stringify({ ...JSON.parse(json), guidance: " " })],
  ["unsafe to retry", (json: string) => JSON.stringify({ ...JSON.parse(json), guidance: null })],
  ["blank cause", (json: string) => JSON.stringify({ ...JSON.parse(json), cause: "" })],
])("automatic diagnosis stops on %s and keeps the original error", async (_reason, reply) => {
  const { runner, coordinator, handle, inspect, launch } = await retryFixture(reply);
  try {
    await launch();
    await expect.poll(() => inspect().recovery?.status).toBe("failed");
    expect(inspect()).toMatchObject({
      status: "failed",
      autoRetry: "used",
      error: expect.stringContaining("missing.md"),
      recovery: {
        previousError: expect.stringContaining("missing.md"),
        error: expect.stringContaining("AI"),
      },
    });
    expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    await runner.dispose();
  }
});

test.each([false, true])(
  "repeated automatic retries preserve partial outputs and recover with a busy coordinator=%s",
  async (busy) => {
    const { runner, store, coordinator, handle, parent, inspect, launch } = await retryFixture();
    if (busy) parent.activeTurn = { turnId: "manual", startedAt: null };
    handle.waitForFinish
      .mockImplementationOnce(async (_, turnId) => {
        await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
        return { status: "idle", lastMessage: "Partial" };
      })
      .mockResolvedValueOnce({ status: "timeout", lastMessage: "" })
      .mockImplementationOnce(async (_, turnId) => {
        await runner.writeArtifact(handle.id, "missing.md", "finished", { turnId });
        return { status: "idle", lastMessage: "Complete" };
      });
    try {
      const id = await launch();
      await expect.poll(() => inspect().status, { timeout: 4000 }).toBe("done");
      expect(inspect().recovery).toMatchObject({ status: "done", retryAttempt: 3 });
      expect(coordinator.startTurn).toHaveBeenCalledTimes(busy ? 0 : 2);
      expect(coordinator.closeSession).not.toHaveBeenCalled();
      expect(handle.startTurn).toHaveBeenCalledTimes(3);
      expect(
        new Set(handle.startTurn.mock.calls.map(([, options]) => options.messageId)).size,
      ).toBe(3);
      expect(await store.read(id, "kept.md")).toBe("first");
      expect(await store.read(id, "missing.md")).toBe("finished");
    } finally {
      await runner.dispose();
    }
  },
);

test("stop during repeated automatic retry backoff cancels dispatch", async () => {
  const { runner, parent, handle, inspect, launch } = await retryFixture();
  try {
    const id = await launch();
    await expect
      .poll(
        () =>
          inspect().recovery?.status === "diagnosing" && handle.startTurn.mock.calls.length === 2,
        { timeout: 3000 },
      )
      .toBe(true);
    await runner.cancel(parent.id, id);
    expect(inspect().status).toBe("canceled");
    expect(handle.startTurn).toHaveBeenCalledTimes(2);
  } finally {
    await runner.dispose();
  }
});

test("automatic diagnosis saves its reservation before admission, rejects competing retries and honors stop", async () => {
  const { runner, store, parent, coordinator, handle, inspect, launch } = await retryFixture();
  const admission = Promise.withResolvers<string>();
  coordinator.startTurn.mockImplementationOnce(() => admission.promise);
  try {
    const id = await launch();
    await expect.poll(() => coordinator.startTurn.mock.calls.length).toBe(1);
    expect(inspect()).toMatchObject({ status: "running", recovery: { status: "diagnosing" } });
    expect(await runner.workflowHistory(parent.id)).toMatchObject([
      { runId: id, status: "running" },
    ]);
    expect((await store.load(id))?.run).toMatchObject({
      autoRetry: "used",
      recovery: {
        id: inspect().recovery?.id,
        diagnosisAdmissionPending: true,
        node: "work",
        status: "diagnosing",
      },
    });
    await expect(runner.retryWithAi(parent.id, id)).rejects.toThrow("already recovering");
    await expect(runner.diagnoseFailure(parent.id, id)).rejects.toThrow("failed workflow");
    await runner.stopParent(parent.id, "manual-turn");
    expect(inspect().status).toBe("running");
    const stopping = runner.cancel(parent.id, id);
    admission.resolve("diagnosis-turn");
    await stopping;
    expect(coordinator.closeSession).toHaveBeenCalledExactlyOnceWith("diagnosis-turn");
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
    expect((await store.load(id))?.run).toMatchObject({
      status: "canceled",
      autoRetry: "used",
      recovery: { status: "failed" },
    });
  } finally {
    admission.resolve("diagnosis-turn");
    await runner.dispose();
  }
});

test("restarting during automatic diagnosis closes only its saved turn and never rediagnoses", async () => {
  const { runner, root, store, parent, coordinator, handle, paseo, launch } = await retryFixture();
  const next = new Orchestration(root);
  const reply = Promise.withResolvers<{ status: string; lastMessage: string }>();
  coordinator.waitForFinish.mockImplementationOnce(() => reply.promise);
  try {
    const id = await launch();
    await expect.poll(() => coordinator.waitForFinish.mock.calls.length).toBe(1);
    await runner.dispose();
    await next.restore(paseo);
    expect((await store.load(id))?.run).toMatchObject({
      status: "failed",
      autoRetry: "used",
      recovery: { status: "failed", error: expect.stringContaining("interrupted") },
    });
    expect(next.inspect(parent.id)?.status).toBe("failed");
    expect(coordinator.closeSession).toHaveBeenCalledExactlyOnceWith("diagnosis-turn");
    expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    reply.resolve({ status: "idle", lastMessage: "Late" });
    await runner.dispose();
    await next.dispose();
  }
});

test("a failure saved before the run checkpoint cannot silently restart the worker", async () => {
  const { runner, store, parent, coordinator, handle, inspect, paseo } = await retryFixture();
  const run = agentRun(handle.id, "read-only");
  run.autoRetry = "enabled";
  run.sharedDirectory = await store.createSharedDirectory(run.id);
  const step = run.execution![2];
  step.status = "failed";
  step.attempt = 1;
  step.error = "Interrupted before cleanup";
  step.messageId = randomUUID();
  await saveBoundWorkflow(store, parent, run);
  try {
    await runner.restore(paseo);
    await expect.poll(() => inspect().status).not.toBe("running");
    expect(handle.startTurn).not.toHaveBeenCalled();
    expect(coordinator.startTurn).not.toHaveBeenCalled();
    expect(inspect()).toMatchObject({
      status: "failed",
      error: expect.stringContaining(step.error),
    });
  } finally {
    await runner.dispose();
  }
});

test("restoring an unavailable retry turn never sends a third prompt", async () => {
  const { runner, root, store, parent, coordinator, handle, paseo, launch } = await retryFixture();
  const next = new Orchestration(root);
  const waiting = Promise.withResolvers<{ status: string; lastMessage: string }>();
  handle.waitForFinish
    .mockResolvedValueOnce({ status: "timeout", lastMessage: "" })
    .mockImplementationOnce(() => waiting.promise);
  try {
    const id = await launch();
    await expect.poll(() => handle.waitForFinish.mock.calls.length).toBe(2);
    await runner.dispose();
    const saved = (await store.load(id))!.run;
    expect(saved.recovery?.status).toBe("retrying");
    expect(saved.execution?.at(-1)?.attempt).toBe(2);
    handle.waitForFinish.mockImplementationOnce(async () => ({
      status: "error",
      turnUnavailable: true,
      lastMessage: "",
      error: "Retry turn unavailable",
    }));
    await next.restore(paseo);
    await expect.poll(() => next.inspect(parent.id)?.status).toBe("failed");
    expect(handle.startTurn).toHaveBeenCalledTimes(2);
    expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
    expect(next.inspect(parent.id)?.error).toContain("Retry turn unavailable");
  } finally {
    waiting.resolve({ status: "idle", lastMessage: "Late" });
    await next.dispose();
    await runner.dispose();
  }
});

test.each(["before", "after"] as const)(
  "diagnosis timeout resumes after internal cancellation arrives %s close",
  async (order) => {
    const { runner, coordinator, handle, parent, launch, inspect, store } = await retryFixture();
    coordinator.waitForFinish.mockResolvedValueOnce({ status: "timeout", lastMessage: "" });
    coordinator.closeSession.mockImplementationOnce(async () => {
      if (order === "before") await runner.stopParent(parent.id, "diagnosis-turn");
    });
    handle.waitForFinish.mockImplementation(async (_, turnId) => {
      if (handle.waitForFinish.mock.calls.length === 1)
        return { status: "timeout", lastMessage: "" };
      expect(coordinator.closeSession).toHaveBeenCalledExactlyOnceWith("diagnosis-turn");
      if (order === "after") await runner.stopParent(parent.id, "diagnosis-turn");
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
      await runner.writeArtifact(handle.id, "missing.md", "finished", { turnId });
      return { status: "idle", lastMessage: "Complete" };
    });
    try {
      const id = await launch();
      await expect.poll(() => inspect().status, { timeout: 4000 }).toBe("done");
      expect((await store.load(id))!.run.recovery?.status).toBe("done");
      expect(handle.startTurn).toHaveBeenCalledTimes(2);
      expect(coordinator.closeSession).toHaveBeenCalledTimes(1);
    } finally {
      await runner.dispose();
    }
  },
);

test("network errors during automatic diagnosis back off without replaying the worker and allow stop", async () => {
  const { runner, coordinator, handle, parent, launch, inspect } = await retryFixture();
  coordinator.waitForFinish.mockRejectedValue(
    new Error("stream disconnected before completion: network error"),
  );
  try {
    const id = await launch();
    await expect.poll(() => coordinator.closeSession.mock.calls.length, { timeout: 4000 }).toBe(2);
    const prompts = coordinator.startTurn.mock.calls.map(
      ([prompt]) => /"id":"([^"]+)"/.exec(prompt)?.[1],
    );
    expect(new Set(prompts).size).toBe(2);
    expect(inspect().recovery?.status).toBe("diagnosing");
    await runner.cancel(parent.id, id);
    expect(inspect().status).toBe("canceled");
    expect(coordinator.startTurn).toHaveBeenCalledTimes(2);
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    await runner.dispose();
  }
});

test.each([
  "401 Unauthorized",
  "model_not_found",
  "400 User location is not supported for the API use.",
])("a busy coordinator never repeats a permanent provider failure (%s)", async (error) => {
  const { runner, coordinator, handle, parent, inspect, launch } = await retryFixture();
  parent.activeTurn = { turnId: "manual", startedAt: null };
  handle.waitForFinish.mockImplementation(async (_, turnId) => {
    await runner.parentTurnEnded(handle.id, turnId, error);
    return { status: "error", lastMessage: null, error };
  });
  try {
    await launch();
    await expect.poll(() => inspect().status).toBe("failed");
    expect(inspect().error).toContain(error);
    expect(inspect().recovery).toBeUndefined();
    expect(coordinator.startTurn).not.toHaveBeenCalled();
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    await runner.dispose();
  }
});

test("retry completion checkpoint failure never publishes a successful recovery for a failed target", async () => {
  const { root, runner, parent, paseo, handle, store, launch, inspect } = await retryFixture();
  const original = WorkflowStore.prototype.save;
  let rejected = false;
  const save = vi
    .spyOn(WorkflowStore.prototype, "save")
    .mockImplementation(function (this: WorkflowStore, owner, run) {
      if (
        !rejected &&
        run.recovery?.status === "done" &&
        run.execution?.at(-1)?.status === "done"
      ) {
        rejected = true;
        throw new Error("Target checkpoint failed");
      }
      return original.call(this, owner, run);
    });
  const events: Run[] = [];
  const controller = new AbortController();
  runner.observe(
    parent.id,
    (run) => {
      if (run) events.push(structuredClone(run));
    },
    controller.signal,
  );
  handle.waitForFinish
    .mockResolvedValueOnce({ status: "timeout", lastMessage: "" })
    .mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
      await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
      return { status: "idle", lastMessage: "Submitted" };
    });
  const next = new Orchestration(root);
  try {
    const id = await launch();
    await expect.poll(() => events.at(-1)?.status).toBe("failed");
    expect(rejected).toBe(true);
    const disk = (await store.load(id))!.run;
    await runner.dispose();
    await next.restore(paseo);
    for (const run of [inspect(), disk, next.inspect(parent.id)!]) {
      expect(run.execution?.at(-1)).toMatchObject({ status: "failed", result: "Submitted" });
      expect(run.recovery).toMatchObject({ status: "failed", error: "Target checkpoint failed" });
    }
    expect(events.some((run) => run.recovery?.status === "done")).toBe(false);
    expect(await store.read(id, "missing.md")).toBe("second");
    expect(handle.startTurn).toHaveBeenCalledTimes(2);
  } finally {
    save.mockRestore();
    controller.abort();
    await runner.dispose();
    await next.dispose();
  }
});

async function parallelWorkers(sameOutput: boolean) {
  const fixture = await retryFixture();
  const { create, handle, worker, workers, nodes } = fixture;
  const { handle: sibling, worker: second } = await retryFixture();
  second.cwd = worker.cwd;
  workers.set(second.id, sibling);
  create.mockResolvedValueOnce(handle).mockResolvedValueOnce(sibling);
  const work = nodes.pop()!;
  if (work.kind !== "agent-turn") throw new Error("Expected worker step");
  nodes.push(
    { kind: "create-agent", id: "other", label: "Other", access: "read-only" },
    {
      kind: "parallel",
      id: "both",
      label: "Both",
      branches: [
        [{ ...work, outputs: ["report.json"] }],
        [
          {
            ...work,
            id: "other-work",
            label: "Sibling",
            agent: "other",
            outputs: [sameOutput ? "report.json" : "other.json"],
          },
        ],
      ],
    },
    cleanup,
  );
  return { ...fixture, sibling };
}

test.each([false, true])(
  "a parallel retry preserves extra outputs across checkpoints (restore=%s)",
  async (restore) => {
    const { root, runner, store, handle, sibling, parent, paseo, coordinator, nodes, launch } =
      await parallelWorkers(false);
    const next = new Orchestration(root);
    const reloaded = new Orchestration(root);
    const route = "meta/route.json";
    nodes.splice(-1, 1, {
      kind: "condition",
      id: "route",
      label: "Route",
      condition: { file: route, key: "owner", equals: "A" },
      whenTrue: [],
      otherwise: [],
    });
    const completed = Promise.withResolvers<void>();
    const disposed = Promise.withResolvers<void>();
    const ctrl = new AbortController();
    const terminal: string[] = [];
    let active = runner;
    const observe = (run: Run | null) => {
      if (run?.execution?.some((step) => step.key === "work" && step.status === "done"))
        completed.resolve();
      if (run && ["done", "failed", "canceled"].includes(run.status)) terminal.push(run.status);
      if (restore && active === runner && run?.recovery?.status === "retrying") {
        active = next;
        void runner.dispose().then(disposed.resolve, disposed.reject);
      }
    };
    runner.observe(parent.id, observe, ctrl.signal);
    const published = '{"owner":"A"}';
    const conflicts: unknown[] = [];
    handle.waitForFinish.mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "report.json", "A", { turnId });
      await runner.writeArtifact(handle.id, route, "draft", { turnId });
      await runner.writeArtifact(handle.id, route, published, { turnId });
      return { status: "idle", lastMessage: "Published" };
    });
    sibling.waitForFinish
      .mockImplementationOnce(async () => {
        await completed.promise;
        return { status: "idle", lastMessage: "Missing report" };
      })
      .mockImplementationOnce(async (_, turnId) => {
        const write = (name: string, value: string) =>
          active.writeArtifact(sibling.id, name, value, { turnId });
        await write("other.json", "partial");
        await write("other.json", "complete");
        await write("meta/extra.txt", "extra");
        for (const target of [route, route.toUpperCase(), "meta", route + "/child"])
          conflicts.push(await write(target, '{"owner":"B"}').catch((error: unknown) => error));
        return { status: "idle", lastMessage: "Complete" };
      });
    try {
      const id = await launch();
      if (restore) {
        await disposed.promise;
        next.observe(parent.id, observe, ctrl.signal);
        await next.restore(paseo);
      }
      await expect.poll(() => active.inspect(parent.id)?.status).toBe("done");
      await active.dispose();
      await reloaded.restore(paseo);
      expect(await store.read(id, route)).toBe(published);
      expect(conflicts).toEqual(
        Array(4).fill(expect.objectContaining({ message: expect.stringMatching(/parallel/i) })),
      );
      expect(await store.read(id, "other.json")).toBe("complete");
      expect(await store.read(id, "meta/extra.txt")).toBe("extra");
      for (const run of [
        active.inspect(parent.id)!,
        (await store.load(id))!.run,
        reloaded.inspect(parent.id)!,
      ]) {
        expect(run.execution?.find((item) => item.key === "route")?.decision).toBe(true);
        expect(run.recovery?.status).toBe("done");
      }
      expect(terminal[0]).toBe("done");
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(sibling.startTurn).toHaveBeenCalledTimes(2);
      expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
    } finally {
      ctrl.abort();
      completed.resolve();
      await runner.dispose();
      await next.dispose();
      await reloaded.dispose();
    }
  },
);

async function rejectArtifactRollback(runId: string, queued?: () => void) {
  const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
  let stage = "";
  let target = "";
  const faults: string[] = [];
  const fail = (error: string): never => {
    faults.push(error);
    throw new Error(error);
  };
  const move = vi.mocked(renameSync).mockImplementation((from, to) => {
    if (
      path.basename(String(from)) === "result" &&
      path.basename(path.dirname(path.dirname(String(from)))) === runId
    ) {
      stage = path.dirname(String(from));
      target = String(to);
    }
    if (stage && from === path.join(stage, "run.json")) {
      queued?.();
      fail("snapshot rejected");
    }
    if (stage && from === path.join(stage, "previous") && to === target) fail("restore rejected");
    fs.renameSync(from, to);
  });
  const unlink = vi.mocked(unlinkSync).mockImplementation((file) => {
    if (stage && file === target) fail("unlink rejected");
    fs.unlinkSync(file);
  });
  return {
    faults,
    backup: () => readFile(path.join(stage, "previous"), "utf8"),
    restore: () => {
      move.mockRestore();
      unlink.mockRestore();
    },
  };
}

test.each([false, true])(
  "an unresolved publication stops a retry even when the tool error is caught (replace=%s)",
  async (replace) => {
    const {
      runner,
      store,
      handle,
      sibling,
      coordinator,
      nodes,
      inspect,
      launch,
      parent,
      root,
      paseo,
    } = await parallelWorkers(false);
    nodes.splice(-1, 0, {
      kind: "condition",
      id: "route",
      label: "Route",
      condition: { file: "routing.json", equals: true },
      whenTrue: [],
      otherwise: [],
    });
    const ready = Promise.withResolvers<string>();
    const finished = Promise.withResolvers<void>();
    sibling.waitForFinish.mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(sibling.id, "other.json", "kept", { turnId });
      finished.resolve();
      return { status: "idle", lastMessage: "Complete" };
    });
    handle.waitForFinish
      .mockImplementationOnce(async () => {
        await finished.promise;
        return { status: "idle", lastMessage: "Missing report" };
      })
      .mockImplementationOnce(async (_, turnId) => {
        await runner.writeArtifact(handle.id, "report.json", "complete", { turnId });
        ready.resolve(turnId);
        return new Promise(() => {});
      });
    const next = new Orchestration(root);
    const ctrl = new AbortController();
    const terminal: string[] = [];
    runner.observe(
      parent.id,
      (r) => {
        if (r && ["failed", "canceled", "done"].includes(r.status)) terminal.push(r.status);
      },
      ctrl.signal,
    );
    try {
      const id = await launch();
      const turnId = await ready.promise;
      if (replace) await store.write(id, "routing.json", "false");
      const reason = replace ? "restore rejected" : "unlink rejected";
      let queued: Promise<PromiseSettledResult<unknown>[]> | undefined;
      const fault = await rejectArtifactRollback(id, () => {
        queued = Promise.allSettled([
          runner.readArtifact(sibling.id, "routing.json"),
          runner.writeVersionedArtifact(parent.id, "late.json", "late", id, null),
          runner.workflowResult(handle.id, "late", turnId),
        ]);
      });
      try {
        const error = await runner
          .writeArtifact(handle.id, "routing.json", "true", { turnId })
          .catch((failure: unknown) => failure);
        expect(fault.faults).toEqual(["snapshot rejected", reason]);
        expect(error).toMatchObject({ message: expect.stringContaining("snapshot rejected") });
        expect((await queued)?.map((reply) => reply.status)).toEqual([
          "rejected",
          "rejected",
          "rejected",
        ]);
        await runner.cancel(parent.id, id);
        await expect.poll(async () => (await store.load(id))?.run.status).toBe("failed");
        await runner.dispose();
        await next.restore(paseo);
        expect(terminal[0]).toBe("failed");
        for (const run of [inspect(), (await store.load(id))!.run, next.inspect(parent.id)!]) {
          expect(run).toMatchObject({ status: "failed", recovery: { status: "failed" } });
          expect(run.error).toContain("routing.json");
          expect(run.error).toContain("snapshot rejected");
          expect(run.error).toContain(reason);
          const work = run.execution?.find((step) => step.key === "work");
          expect(work).toMatchObject({ attempt: 2, status: "failed" });
          expect(work?.extraOutputs ?? []).toEqual([]);
          expect(work?.result).toBeUndefined();
          expect(run.execution?.some((step) => step.key === "route" || step.kind === "end")).toBe(
            false,
          );
        }
        const views: Array<Run | null> = [];
        next.observe(parent.id, (item) => views.push(item), ctrl.signal);
        expect(views).toMatchObject([{ publicationIssue: "unresolved" }]);
        expect(next.inspect(parent.id)?.publicationIssue).toBe("unresolved");
        await expect(next.retryWithAi(parent.id, id)).rejects.toThrow("routing.json");
        expect(handle.startTurn).toHaveBeenCalledTimes(2);
        expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
        expect(await store.read(id, "other.json")).toBe("kept");
        expect(await store.read(id, "report.json")).toBe("complete");
        expect(await store.read(id, "routing.json")).toBe("true");
        expect(await store.list(id)).not.toContain("late.json");
        if (replace) expect(await fault.backup()).toBe("false");
      } finally {
        fault.restore();
      }
    } finally {
      ctrl.abort();
      await runner.dispose();
      await next.dispose();
    }
  },
);

test.each(["checkpoint", "diagnostic"])(
  "an unresolved publication survives loss of the %s without replaying approvals",
  async (lost) => {
    const { runner, store, root, parent, run, inspect, submit, paseo } = await reviewFixture([
      ...parallelReviews(),
      cleanup,
    ]);
    const next = new Orchestration(root);
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    try {
      await expect
        .poll(() => inspect().execution?.filter((step) => step.status === "waiting"))
        .toHaveLength(2);
      await store.write(run.id, "answer.json", "prior");
      const fault = await rejectArtifactRollback(run.id);
      const diagnostic = vi.mocked(writeFile).mockImplementation(async (file, bytes, options) => {
        if (lost === "diagnostic" && path.basename(String(file)) === "failure.txt")
          throw new Error("diagnostic unavailable");
        return fs.writeFile(file, bytes, options);
      });
      const checkpoint = vi.mocked(rename).mockImplementation(async (from, to) => {
        if (
          lost === "checkpoint" &&
          String(to).endsWith(path.join(run.id, "run.json")) &&
          JSON.parse(await readFile(from, "utf8")).run.status === "failed"
        )
          throw new Error("terminal checkpoint unavailable");
        return fs.rename(from, to);
      });
      try {
        const replies = await Promise.allSettled([submit("ask"), submit("other"), submit("ask")]);
        expect(fault.faults).toEqual(["snapshot rejected", "restore rejected"]);
        expect(replies.map((reply) => reply.status)).toEqual(["rejected", "rejected", "rejected"]);
        await expect
          .poll(() => inspect().error)
          .toContain(
            lost === "checkpoint" ? "terminal checkpoint unavailable" : "restore rejected",
          );
        await runner.dispose();
        expect((await store.load(run.id))!.run.status).toBe(
          lost === "checkpoint" ? "running" : "failed",
        );
        expect(await fault.backup()).toBe("prior");
        const interrupted = new Orchestration(root);
        try {
          await interrupted.restore(paseo);
          expect(interrupted.inspect(parent.id)).toMatchObject({
            status: "failed",
            error: expect.stringContaining("restore rejected"),
          });
          expect(await interrupted.workflowHistory(parent.id)).toMatchObject([
            { status: "failed" },
          ]);
          await expect(interrupted.answer(parent.id, run.id, "ask", approved)).rejects.toThrow();
        } finally {
          await interrupted.dispose();
        }
      } finally {
        checkpoint.mockRestore();
        diagnostic.mockRestore();
        fault.restore();
      }
      await next.restore(paseo);
      await next.cancel(parent.id, run.id);
      await expect(next.answer(parent.id, run.id, "ask", approved)).rejects.toThrow();
      for (const saved of [next.inspect(parent.id)!, (await store.load(run.id))!.run]) {
        expect(saved.status).toBe("failed");
        expect(saved.error).toContain("answer.json");
        expect(saved.error).toContain("snapshot rejected");
        expect(saved.error).toContain("restore rejected");
        expect(saved.execution?.find((step) => step.key === "ask")?.status).toBe("failed");
        expect(
          saved.execution?.some((step) => step.answer !== undefined || step.decision !== undefined),
        ).toBe(false);
      }
      expect(await store.list(run.id)).toEqual(["answer.json"]);
    } finally {
      await runner.dispose();
      await next.dispose();
    }
  },
);

async function failStagedPublication(
  fault: string,
  publish: (signal: AbortSignal) => Promise<unknown>,
) {
  const ctrl = new AbortController();
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const sync = await vi.importActual<typeof import("node:fs")>("node:fs");
  const stage = vi.mocked(writeFile).mockImplementation(async (file, data, options) => {
    await fs.writeFile(file, data, options);
    if (fault === "cancel" && path.basename(String(file)) === "run.json")
      ctrl.abort(new Error("staged cancellation"));
  });
  const commit = vi.mocked(renameSync).mockImplementation((from, to) => {
    if (
      fault === "save" &&
      path.basename(String(from)) === "run.json" &&
      path.basename(String(to)) === "run.json"
    )
      throw new Error("staged save failure");
    sync.renameSync(from, to);
  });
  try {
    return await publish(ctrl.signal);
  } finally {
    stage.mockRestore();
    commit.mockRestore();
  }
}

test.each(["cancel", "save"])(
  "a failed parallel publication cannot satisfy a retry or start cleanup (%s)",
  async (fault) => {
    const { runner, store, nodes, handle, sibling, coordinator, inspect, launch, parent } =
      await parallelWorkers(false);
    const parallel = nodes[2];
    if (parallel.kind !== "parallel") throw new Error("Expected parallel workers");
    const work = parallel.branches[0][0];
    if (work.kind !== "agent-turn") throw new Error("Expected worker");
    nodes.splice(2, 0, { ...work, id: "prior" });
    let failure: unknown;
    handle.waitForFinish
      .mockImplementationOnce(async (_, turnId) => {
        await runner.writeArtifact(handle.id, "report.json", "prior", { turnId });
        return { status: "idle", lastMessage: "Published" };
      })
      .mockResolvedValueOnce({ status: "idle", lastMessage: "Missing report" })
      .mockImplementationOnce(async (_, turnId) => {
        // On case-insensitive volumes the backup is a hard link to the required file.
        failure = await failStagedPublication(fault, (signal) =>
          runner.writeArtifact(handle.id, "REPORT.json", "new", { turnId, signal }),
        ).catch((error: unknown) => error);
        return { status: "idle", lastMessage: "No new report" };
      });
    sibling.waitForFinish.mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(sibling.id, "other.json", "other", { turnId });
      return { status: "idle", lastMessage: "Complete" };
    });
    try {
      // Exercise one failed retry. Automatic retries keep backing off while the output is missing.
      const id = await launch({ autoRetry: false });
      await expect.poll(() => inspect().status).toBe("failed");
      expect(inspect().error).toContain("report.json");
      await runner.retryWithAi(parent.id, id);
      await expect.poll(() => inspect().recovery?.status).toBe("failed");
      expect(failure).toMatchObject({ message: expect.stringMatching(/staged/) });
      expect(handle.startTurn).toHaveBeenCalledTimes(3);
      expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
      expect(inspect()).toMatchObject({ status: "failed", recovery: { status: "failed" } });
      expect(inspect().error).toContain("report.json");
      expect(inspect().execution?.some((step) => step.kind === "end")).toBe(false);
      expect(await store.read(id, "report.json")).toBe("prior");
    } finally {
      await runner.dispose();
    }
  },
);

test.each(["cancel", "save"])(
  "a rolled back nested publication frees its parent for a sibling retry (%s)",
  async (fault) => {
    const { runner, store, handle, sibling, nodes, parent, coordinator, inspect, launch } =
      await parallelWorkers(false);
    nodes.splice(-1, 1, {
      kind: "condition",
      id: "route",
      label: "Route",
      condition: { file: "routing", key: "owner", equals: "B" },
      whenTrue: [],
      otherwise: [],
    });
    const completed = Promise.withResolvers<void>();
    const ctrl = new AbortController();
    runner.observe(
      parent.id,
      (run) => {
        if (run?.execution?.some((step) => step.key === "work" && step.status === "done"))
          completed.resolve();
      },
      ctrl.signal,
    );
    let failure: unknown;
    let absent = false;
    handle.waitForFinish.mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "report.json", "A", { turnId });
      failure = await failStagedPublication(fault, (signal) =>
        runner.writeArtifact(handle.id, "routing/nested/draft.json", "draft", { turnId, signal }),
      ).catch((error: unknown) => error);
      absent = await lstat(path.join(inspect().sharedDirectory!, "routing")).then(
        () => false,
        (e: NodeJS.ErrnoException) => e.code === "ENOENT",
      );
      return { status: "idle", lastMessage: "Published A" };
    });
    sibling.waitForFinish
      .mockImplementationOnce(async () => {
        await completed.promise;
        return { status: "idle", lastMessage: "Missing B" };
      })
      .mockImplementationOnce(async (_, turnId) => {
        await runner.writeArtifact(sibling.id, "other.json", "B", { turnId });
        await runner.writeArtifact(sibling.id, "routing", '{"owner":"B"}', { turnId });
        return { status: "idle", lastMessage: "Published B" };
      });
    try {
      const id = await launch();
      await expect.poll(() => inspect().status).not.toBe("running");
      expect(failure).toMatchObject({ message: expect.stringMatching(/staged/) });
      expect(absent).toBe(true);
      for (const run of [inspect(), (await store.load(id))!.run]) {
        expect(run.execution?.find((step) => step.key === "work")?.extraOutputs ?? []).toEqual([]);
        expect(run.execution?.find((step) => step.key === "route")?.decision).toBe(true);
        expect(run).toMatchObject({ status: "done", recovery: { status: "done" } });
      }
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(sibling.startTurn).toHaveBeenCalledTimes(2);
      expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
    } finally {
      completed.resolve();
      ctrl.abort();
      await runner.dispose();
    }
  },
);

test("only one parallel worker can publish an unclaimed path and failed writes leave no claim", async () => {
  const { runner, store, handle, sibling, launch, inspect, nodes } = await parallelWorkers(false);
  nodes.pop();
  const finish = Promise.withResolvers<void>();
  const [a, b] = [handle, sibling].map((worker) => {
    const ready = Promise.withResolvers<string>();
    worker.waitForFinish.mockImplementationOnce(async (_, turnId) => {
      ready.resolve(turnId);
      await finish.promise;
      return { status: "idle", lastMessage: "Complete" };
    });
    return async (name: string, signal?: AbortSignal) =>
      runner.writeArtifact(worker.id, name, worker.id, { turnId: await ready.promise, signal });
  });
  try {
    const id = await launch();
    await Promise.all([a("report.json"), b("other.json")]);
    const results = await Promise.allSettled([a("race.txt"), b("race.txt")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")?.reason.message).toMatch(/parallel/i);
    expect(await store.read(id, "race.txt")).toBe(
      results[0].status === "fulfilled" ? handle.id : sibling.id,
    );
    for (const fault of ["cancel", "save"]) {
      const name = fault + ".txt";
      await expect(failStagedPublication(fault, (signal) => a(name, signal))).rejects.toThrow(
        /staged/,
      );
      await expect(store.read(id, name)).rejects.toMatchObject({ code: "ENOENT" });
      await b(name);
      expect(await store.read(id, name)).toBe(sibling.id);
    }
    finish.resolve();
    await expect.poll(() => inspect().status).toBe("done");
  } finally {
    finish.resolve();
    await runner.dispose();
  }
});

test("nested output ownership ends with the parallel iteration and human answers can advance", async () => {
  const { runner, store, handle, sibling, launch, inspect, nodes, parent, coordinator } =
    await parallelWorkers(false);
  const parallel = nodes[2];
  if (parallel.kind !== "parallel") throw new Error("Expected parallel workers");
  const work = parallel.branches[0][0];
  if (work.kind !== "agent-turn") throw new Error("Expected worker step");
  parallel.branches[0] = [
    {
      kind: "parallel",
      id: "inner",
      label: "Inner",
      branches: [[work], [{ ...approvalStep, onReject: "continue" }]],
    },
  ];
  const extra = "handoff.txt";
  nodes.splice(
    2,
    2,
    {
      kind: "loop",
      id: "repeat",
      label: "Repeat",
      maxIterations: 2,
      body: [parallel],
      until: { file: approvalStep.output, key: "approved", equals: true },
      onLimit: [],
    },
    { ...work, id: "after", outputs: [extra] },
  );
  const ready = Promise.withResolvers<void>();
  let conflict: unknown;
  handle.waitForFinish
    .mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "report.json", "first", { turnId });
      await runner.writeArtifact(handle.id, extra, "A", { turnId });
      ready.resolve();
      return { status: "idle", lastMessage: "First" };
    })
    .mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "report.json", "second", { turnId });
      return { status: "idle", lastMessage: "Second" };
    })
    .mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, extra, "sequential", { turnId });
      return { status: "idle", lastMessage: "Final" };
    });
  sibling.waitForFinish
    .mockImplementationOnce(async (_, turnId) => {
      await ready.promise;
      conflict = await runner
        .writeArtifact(sibling.id, extra, "B", { turnId })
        .catch((error: unknown) => error);
      await runner.writeArtifact(sibling.id, "other.json", "first", { turnId });
      return { status: "idle", lastMessage: "First" };
    })
    .mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(sibling.id, extra, "B", { turnId });
      await runner.writeArtifact(sibling.id, "other.json", "second", { turnId });
      return { status: "idle", lastMessage: "Second" };
    });
  try {
    const id = await launch();
    for (const iteration of [1, 2]) {
      const key = "repeat:" + iteration + "/ask";
      await expect
        .poll(() => inspect().execution?.find((step) => step.key === key)?.status)
        .toBe("waiting");
      await runner.answer(
        parent.id,
        id,
        key,
        iteration === 1 ? '{"approved":false,"values":{}}' : approved,
      );
    }
    await expect.poll(() => inspect().status).toBe("done");
    expect(conflict).toEqual(
      expect.objectContaining({ message: expect.stringMatching(/parallel/i) }),
    );
    expect(await store.read(id, extra)).toBe("sequential");
    const receipt = await runner.readVersionedArtifact(parent.id, approvalStep.output, id);
    expect(receipt.contents).toBe(approved);
    await runner.writeVersionedArtifact(
      parent.id,
      approvalStep.output,
      "manual",
      id,
      receipt.revision,
    );
    expect(await store.read(id, approvalStep.output)).toBe("manual");
    expect(coordinator.startTurn).not.toHaveBeenCalled();
  } finally {
    ready.resolve();
    await runner.dispose();
  }
});

test.each([true, false])(
  "completed legacy parallel paths preserve the pending review (approve=%s)",
  async (approve) => {
    const { runner, store, handle, sibling, parent, paseo, inspect, coordinator, nodes } =
      await parallelWorkers(true);
    const [first, second, parallel] = nodes;
    if (parallel.kind !== "parallel") throw new Error("Expected parallel workers");
    const condition = { file: "flag.json", equals: true };
    const run = agentRun(handle.id, "read-only");
    run.sharedDirectory = await store.createSharedDirectory(run.id);
    run.definition!.nodes = [
      first,
      second,
      {
        ...parallel,
        branches: parallel.branches.map((branch, i) => [
          {
            kind: "condition",
            id: "route" + i,
            label: "Route",
            condition,
            whenTrue: i === 0 ? branch : [],
            otherwise: i === 1 ? branch : [],
          },
        ]),
      },
      { ...approvalStep, inputs: ["report.json"] },
    ];
    run.script = workflowSource(run.definition!);
    run.members.push({ id: "other", agentId: sibling.id, phase: 1, status: "done" });
    run.execution!.splice(
      2,
      1,
      {
        key: "other",
        nodeId: "other",
        kind: "create-agent",
        label: "Other",
        status: "done",
        agentId: sibling.id,
      },
      { key: "both", nodeId: "both", kind: "parallel", label: "Both", status: "done" },
      {
        key: "route0",
        nodeId: "route0",
        kind: "condition",
        label: "Route",
        status: "done",
        decision: true,
      },
      {
        ...agentStep(handle.id),
        status: "done",
        turnId: "completed",
        attempt: 1,
        result: "Published",
      },
      {
        key: "route1",
        nodeId: "route1",
        kind: "condition",
        label: "Route",
        status: "done",
        decision: true,
      },
      { key: "ask", nodeId: "ask", kind: "approval", label: "Decision", status: "waiting" },
    );
    await store.write(run.id, "flag.json", "true");
    await store.write(run.id, "report.json", "original");
    await saveBoundWorkflow(store, parent, run);
    try {
      await runner.restore(paseo);
      await expect
        .poll(
          () =>
            (inspect().status === "running" &&
              inspect().execution?.at(-1)?.question !== undefined) ||
            inspect().status === "failed",
        )
        .toBe(true);
      expect(inspect().status).toBe("running");
      const file = await runner.readVersionedArtifact(parent.id, "report.json", run.id);
      expect(file.contents).toBe("original");
      await runner.answer(
        parent.id,
        run.id,
        "ask",
        JSON.stringify({ approved: approve, values: {} }),
        { "report.json": file.revision },
      );
      await expect.poll(() => inspect().status).toBe(approve ? "done" : "canceled");
      const saved = (await store.load(run.id))!.run;
      expect(saved.execution!.at(-1)).toMatchObject({ decision: approve, status: "done" });
      expect(saved.execution!.find((n) => n.key === "work")).toMatchObject({
        turnId: "completed",
        result: "Published",
      });
      expect(await store.read(run.id, "report.json")).toBe("original");
      expect(handle.startTurn).not.toHaveBeenCalled();
      expect(sibling.startTurn).not.toHaveBeenCalled();
      expect(coordinator.startTurn).not.toHaveBeenCalled();
    } finally {
      await runner.dispose();
    }
  },
);

test.each(["skip", "pending", "future"] as const)(
  "nested parallel output checks use the current iteration and saved decision (%s)",
  async (mode) => {
    const { runner, store, handle, sibling, parent, paseo, inspect, coordinator, nodes } =
      await parallelWorkers(true);
    const [first, second, parallel] = nodes;
    const condition = { file: "flag.json", equals: true };
    const run = agentRun(handle.id, "read-only");
    run.sharedDirectory = await store.createSharedDirectory(run.id);
    run.definition!.nodes = [
      first,
      second,
      {
        kind: "loop",
        id: "repeat",
        label: "Repeat",
        maxIterations: mode === "future" ? 3 : 2,
        until: condition,
        onLimit: [],
        body: [
          {
            kind: "condition",
            id: "route",
            label: "Route",
            condition,
            whenTrue: [parallel],
            otherwise: [],
          },
        ],
      },
    ];
    run.execution!.splice(
      2,
      1,
      {
        key: "other",
        nodeId: "other",
        kind: "create-agent",
        label: "Other",
        status: "done",
        agentId: sibling.id,
      },
      {
        key: "repeat",
        nodeId: "repeat",
        kind: "loop",
        label: "Repeat",
        status: "running",
        iteration: 2,
      },
      {
        key: "repeat:1/route",
        nodeId: "route",
        kind: "condition",
        label: "Route",
        status: "done",
        decision: false,
      },
      {
        key: "repeat:2/route",
        nodeId: "route",
        kind: "condition",
        label: "Route",
        status: "running",
        decision: mode === "pending",
      },
    );
    await store.write(run.id, "flag.json", "true");
    await saveBoundWorkflow(store, parent, run);
    try {
      await runner.restore(paseo);
      await expect.poll(() => inspect().status).not.toBe("running");
      expect(inspect().status).toBe(mode === "skip" ? "done" : "failed");
      if (mode !== "skip") expect(inspect().error).toMatch(/parallel.*report.json/i);
      expect(handle.startTurn).not.toHaveBeenCalled();
      expect(sibling.startTurn).not.toHaveBeenCalled();
      expect(coordinator.startTurn).not.toHaveBeenCalled();
    } finally {
      await runner.dispose();
    }
  },
);

test("a pending parallel sibling cannot overwrite a completed branch on restore", async () => {
  const { runner, store, handle, sibling, parent, paseo, inspect, coordinator, nodes } =
    await parallelWorkers(true);
  const run = agentRun(handle.id, "read-only");
  run.sharedDirectory = await store.createSharedDirectory(run.id);
  run.definition!.nodes = nodes.slice(0, 3);
  run.members.push({ id: "other", agentId: sibling.id, phase: 1, status: "running" });
  run.execution!.splice(
    2,
    1,
    {
      key: "other",
      nodeId: "other",
      kind: "create-agent",
      label: "Other",
      status: "done",
      agentId: sibling.id,
    },
    { key: "both", nodeId: "both", kind: "parallel", label: "Both", status: "running" },
    {
      ...agentStep(handle.id),
      status: "done",
      turnId: "completed",
      attempt: 1,
      result: "Published",
    },
  );
  await store.write(run.id, "report.json", "first");
  await saveBoundWorkflow(store, parent, run);
  sibling.waitForFinish.mockImplementationOnce(async (_, turnId) => {
    await runner.writeArtifact(sibling.id, "report.json", "second", { turnId });
    return { status: "idle", lastMessage: "Updated" };
  });
  try {
    await runner.restore(paseo);
    await expect.poll(() => inspect().status).not.toBe("running");
    expect(await store.read(run.id, "report.json")).toBe("first");
    expect(inspect().error).toMatch(/parallel.*report.json/i);
    expect(sibling.startTurn).not.toHaveBeenCalled();
    expect(coordinator.startTurn).not.toHaveBeenCalled();
  } finally {
    await runner.dispose();
  }
});

test.each([
  { writer: "agent", output: "answer.txt" },
  { writer: "input", output: "answer.txt" },
  { writer: "agent", output: "other.txt" },
  { writer: "input", output: "other.txt" },
])(
  "restored legacy answer survives a parallel $writer writing $output",
  async ({ writer, output }) => {
    const { root, runner, store, parent, handle, coordinator, paseo, inspect, nodes } =
      await retryFixture();
    const next = new Orchestration(root);
    const [create, work] = nodes;
    if (work.kind !== "agent-turn") throw new Error("Expected worker step");
    const run = agentRun(handle.id, "read-only");
    const conflict = output === "answer.txt";
    const agent = writer === "agent";
    const gate = { ...legacyStep, id: "gate", output: agent ? "gate.txt" : output };
    run.sharedDirectory = await store.createSharedDirectory(run.id);
    run.definition!.nodes = [
      create,
      {
        kind: "parallel",
        id: "both",
        label: "Both",
        branches: [
          [{ ...legacyStep, output: "answer.txt" }],
          agent ? [gate, { ...work, outputs: [output] }] : [gate],
        ],
      },
      conflict ? cleanup : end,
    ];
    run.execution!.splice(
      2,
      1,
      { key: "both", nodeId: "both", kind: "parallel", label: "Both", status: "running" },
      {
        key: "ask",
        nodeId: "ask",
        kind: "user-input",
        label: "Decision",
        status: "done",
        answer: "first",
      },
      { key: "gate", nodeId: "gate", kind: "user-input", label: "Decision", status: "waiting" },
    );
    await store.write(run.id, "answer.txt", "first");
    await saveBoundWorkflow(store, parent, run);
    handle.waitForFinish.mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, output, "second", { turnId });
      return { status: "idle", lastMessage: "Published" };
    });
    try {
      await runner.restore(paseo);
      await expect
        .poll(() => inspect().status === "failed" || !!inspect().execution?.at(-1)?.question)
        .toBe(true);
      const [submission] = await Promise.allSettled([
        runner.answer(parent.id, run.id, "gate", "second"),
      ]);
      await expect.poll(() => inspect().status).not.toBe("running");
      await runner.dispose();
      const saved = (await store.load(run.id))!.run;
      await next.restore(paseo);
      for (const snapshot of [inspect(), saved, next.inspect(parent.id)!]) {
        expect(snapshot.status).toBe(conflict ? "failed" : "done");
        expect(snapshot.execution?.find((step) => step.key === "ask")).toMatchObject({
          status: "done",
          answer: "first",
        });
        if (conflict) expect(snapshot.error).toMatch(/parallel.*answer\.txt/i);
      }
      expect(submission.status).toBe(conflict ? "rejected" : "fulfilled");
      expect(await store.read(run.id, "answer.txt")).toBe("first");
      if (!conflict) expect(await store.read(run.id, output)).toBe("second");
      expect(handle.startTurn).toHaveBeenCalledTimes(agent && !conflict ? 1 : 0);
      expect(coordinator.startTurn).not.toHaveBeenCalled();
    } finally {
      await runner.dispose();
      await next.dispose();
    }
  },
);

test("parallel workers cannot share a declared output even when a sibling returns only a summary", async () => {
  const { runner, handle, sibling, store, create, coordinator, inspect, launch } =
    await parallelWorkers(true);
  const ready = Promise.withResolvers<void>();
  handle.waitForFinish.mockImplementationOnce(async (_, turnId) => {
    await ready.promise;
    await runner.writeArtifact(handle.id, "report.json", "{}", { turnId });
    return { status: "idle", lastMessage: "Published" };
  });
  sibling.waitForFinish.mockImplementationOnce(async () => {
    ready.resolve();
    return { status: "timeout", lastMessage: "" };
  });
  try {
    const id = await launch();
    await expect.poll(() => inspect().status).not.toBe("running");
    expect(inspect().status).toBe("failed");
    expect(inspect().error).toMatch(/parallel.*report.json/i);
    expect(create).not.toHaveBeenCalled();
    expect(coordinator.startTurn).not.toHaveBeenCalled();
    expect((await store.load(id))!.run.definition).toEqual(inspect().definition);
  } finally {
    await runner.dispose();
  }
});

test.each([true, false])(
  "two failed parallel workers require review before retry (automatic=%s)",
  async (autoRetry) => {
    const { runner, parent, handle, sibling, store, coordinator, inspect, launch } =
      await parallelWorkers(false);
    const both = Promise.withResolvers<void>();
    handle.waitForFinish.mockImplementationOnce(async () => {
      await both.promise;
      return { status: "timeout", lastMessage: "" };
    });
    sibling.waitForFinish.mockImplementationOnce(async () => {
      both.resolve();
      return { status: "idle", lastMessage: "Missing file" };
    });
    try {
      const id = await launch({ autoRetry });
      await expect.poll(() => inspect().status).not.toBe("running");
      const failures = (await store.load(id))!.run.execution!.filter(
        (n) => n.kind === "agent-turn" && n.status === "failed",
      );
      expect(failures).toHaveLength(2);
      expect(failures.map((n) => n.error)).toEqual(
        expect.arrayContaining([
          expect.stringContaining("timed out"),
          expect.stringContaining("other.json"),
        ]),
      );
      expect(failures.every((n) => n.turnId && n.attempt === 1)).toBe(true);
      expect(inspect().autoRetry).toBe(autoRetry ? "enabled" : "disabled");
      await expect(runner.retryWithAi(parent.id, id)).rejects.toThrow(/multiple.*review/i);
      expect(coordinator.startTurn).not.toHaveBeenCalled();
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(sibling.startTurn).toHaveBeenCalledTimes(1);
    } finally {
      await runner.dispose();
    }
  },
);

test("a manual diagnosis timeout closes the coordinator turn and leaves the worker untouched", async () => {
  const { runner, coordinator, handle, inspect, launch, parent } = await retryFixture();
  coordinator.waitForFinish.mockResolvedValueOnce({ status: "timeout", lastMessage: "" });
  try {
    const id = await launch({ autoRetry: false });
    await expect.poll(() => inspect().status).toBe("failed");
    await runner.retryWithAi(parent.id, id);
    await expect.poll(() => inspect().recovery?.status).toBe("failed");
    expect(inspect().recovery?.error).toContain("timed out");
    expect(coordinator.closeSession).toHaveBeenCalledExactlyOnceWith("diagnosis-turn");
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    await runner.dispose();
  }
});

test("a busy coordinator can be stopped without sending or closing its manual turn", async () => {
  const { runner, parent, coordinator, handle, inspect, launch } = await retryFixture();
  parent.activeTurn = { turnId: "manual", startedAt: null };
  try {
    const id = await launch();
    await expect.poll(() => inspect().recovery?.status).toBe("diagnosing");
    expect(runner.workflowDraft(parent.id).status).toBe("running");
    await runner.cancel(parent.id, id);
    expect(inspect().status).toBe("canceled");
    expect(coordinator.startTurn).not.toHaveBeenCalled();
    expect(coordinator.closeSession).not.toHaveBeenCalled();
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    await runner.dispose();
  }
});

test("parallel recovery preserves a recorded decision and waits for the other approval before cleanup", async () => {
  const { runner, store, parent, coordinator, handle, nodes, inspect, launch } =
    await retryFixture();
  const [create, work] = nodes;
  nodes.splice(
    0,
    nodes.length,
    create,
    {
      kind: "parallel",
      id: "review",
      label: "Review",
      branches: [[approvalStep, work], [{ ...approvalStep, id: "other", output: "other.json" }]],
    },
    cleanup,
  );
  handle.waitForFinish
    .mockResolvedValueOnce({ status: "timeout", lastMessage: "" })
    .mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
      await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
      return { status: "idle", lastMessage: "Complete" };
    });
  const step = (key: string) => inspect().execution?.find((node) => node.key === key);
  const commit = vi.spyOn(WorkflowStore.prototype, "commitInput");
  try {
    const id = await launch();
    await expect.poll(() => step("other")?.status).toBe("waiting");
    expect(coordinator.startTurn).not.toHaveBeenCalled();
    await runner.answer(parent.id, id, "ask", approved);
    await expect.poll(() => step("work")?.status).toBe("done");
    expect(inspect().status).toBe("running");
    expect(inspect().recovery).toMatchObject({ node: "work", status: "done" });
    expect(step("ask")).toMatchObject({ status: "done", answer: approved });
    expect(step("other")).toMatchObject({ status: "waiting" });
    expect(await store.read(id, "answer.json")).toBe(approved);
    expect(await store.read(id, "kept.md")).toBe("first");
    expect(commit).toHaveBeenCalledTimes(1);
    await runner.answer(parent.id, id, "other", approved);
    await expect.poll(() => inspect().status).toBe("done");
    expect(commit).toHaveBeenCalledTimes(2);
    expect(await store.sharedDirectoryStatus(id)).toBe("missing");
    expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    commit.mockRestore();
    await runner.dispose();
  }
});

test.each(["stop", "continue"] as const)(
  "a declined approval follows %s without triggering recovery",
  async (onReject) => {
    const { runner, parent, coordinator, nodes, inspect, launch } = await retryFixture();
    nodes.splice(0, nodes.length, { ...approvalStep, onReject }, end);
    try {
      const id = await launch();
      await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
      await runner.answer(parent.id, id, "ask", JSON.stringify({ approved: false, values: {} }));
      await expect.poll(() => inspect().status).toBe(onReject === "stop" ? "canceled" : "done");
      expect(coordinator.startTurn).not.toHaveBeenCalled();
    } finally {
      await runner.dispose();
    }
  },
);

test("a failed reservation write prevents diagnosis and leaves a manual recovery target", async () => {
  const { runner, coordinator, handle, inspect, launch } = await retryFixture();
  const original = WorkflowStore.prototype.save;
  const save = vi
    .spyOn(WorkflowStore.prototype, "save")
    .mockImplementation(function (this: WorkflowStore, owner, run) {
      if (run.recovery?.status === "diagnosing") throw new Error("Reservation unavailable");
      return original.call(this, owner, run);
    });
  try {
    await launch();
    await expect.poll(() => inspect().status).toBe("failed");
    expect(inspect().recovery).toMatchObject({
      status: "failed",
      error: "Reservation unavailable",
    });
    expect(inspect().error).toContain("missing.md");
    expect(inspect().execution?.at(-1)?.status).toBe("failed");
    expect(coordinator.startTurn).not.toHaveBeenCalled();
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    save.mockRestore();
    await runner.dispose();
  }
});

test("a failed writer shutdown prevents automatic diagnosis and retains the lock", async () => {
  const { runner, store, root, coordinator, worker, handle, inspect, launch } =
    await retryFixture();
  worker.options.sandbox_mode = "workspace-write";
  handle.closeSession.mockRejectedValue(new Error("Cannot close writer"));
  handle.waitForFinish.mockResolvedValueOnce({ status: "timeout", lastMessage: "" });
  try {
    const id = await launch();
    await expect.poll(() => inspect().status).toBe("failed");
    expect(inspect().error).toContain("Cannot close writer");
    expect(await store.owns(await realpath(root), id + ":work")).toBe(true);
    expect(coordinator.startTurn).not.toHaveBeenCalled();
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    await runner.dispose();
  }
});

test("a worker moved to another directory does not receive the automatic retry", async () => {
  const { runner, coordinator, worker, handle, inspect, launch } = await retryFixture();
  const moved = await directory();
  const diagnose = coordinator.waitForFinish.getMockImplementation()!;
  coordinator.waitForFinish.mockImplementationOnce(async (...args) => {
    worker.cwd = moved;
    return diagnose(...args);
  });
  try {
    await launch();
    await expect.poll(() => inspect().status).toBe("failed");
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
    expect(inspect().error).toContain("original workspace");
  } finally {
    await runner.dispose();
  }
});

test("a condition failure never starts automatic diagnosis", async () => {
  const { runner, coordinator, nodes, inspect, launch } = await retryFixture();
  nodes.unshift({
    kind: "condition",
    id: "gate",
    label: "Gate",
    condition: { file: "absent", equals: true },
    whenTrue: [],
    otherwise: [],
  });
  try {
    await launch();
    await expect.poll(() => inspect().status).toBe("failed");
    expect(inspect().autoRetry).toBe("enabled");
    expect(inspect().recovery).toBeUndefined();
    expect(coordinator.startTurn).not.toHaveBeenCalled();
  } finally {
    await runner.dispose();
  }
});

test("AI diagnosis keeps its turn through permission and starts a distinct worker retry", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const worker = {
    id: randomUUID(),
    cwd: root,
    provider: "codex",
    status: "idle",
    options: { sandbox_mode: "read-only", approval_policy: "never" },
  } as PaseoAgent;
  const run = agentRun(worker.id, "read-only");
  run.status = "failed";
  const step = run.execution![2];
  step.status = "failed";
  step.attempt = 1;
  step.turnId = "old-workflow-turn";
  await saveBoundWorkflow(store, parent, run);
  const handle = {
    id: worker.id,
    refresh: async () => ({ agent: worker }),
    startTurn: vi.fn(async () => "retry-workflow-turn"),
    timeline: {
      refetch: async () => ({
        entries: [
          {
            turnId: "old-workflow-turn",
            item: {
              type: "user_message",
              text: "Workflow run " + run.id + ", node " + step.key + ".\n\nOriginal prompt",
            },
          },
        ],
      }),
    },
    waitForFinish: vi.fn(async (_timeout: number, turnId: string) => ({
      status: "idle",
      lastMessage: turnId === "retry-workflow-turn" ? "New result" : "Old result",
    })),
  };
  const coordinator = mockDiagnosisAgent(
    parent,
    (json) => `Here is the diagnosis.\n\n\`\`\`json\n${json}\n\`\`\``,
  );
  coordinator.waitForFinish.mockResolvedValueOnce({ status: "permission", lastMessage: "" });
  const paseo = {
    agents: { ref: (id: string) => (id === worker.id ? handle : coordinator) },
  } as unknown as PaseoApi;
  const orchestration = new Orchestration(root);
  try {
    await orchestration.restore(paseo);
    await orchestration.retryWithAi(parent.id, run.id);
    await vi.waitFor(async () =>
      expect((await store.load(run.id))?.run).toMatchObject({
        status: "done",
        recovery: { status: "done" },
        execution: expect.arrayContaining([
          expect.objectContaining({ key: step.key, attempt: 2, result: "New result" }),
        ]),
      }),
    );
    expect(coordinator.waitForFinish).toHaveBeenCalledTimes(2);
    for (const args of coordinator.waitForFinish.mock.calls) {
      expect(args).toEqual([expect.any(Number), "diagnosis-turn"]);
    }
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
    expect(handle.waitForFinish).toHaveBeenCalledExactlyOnceWith(
      expect.any(Number),
      "retry-workflow-turn",
    );
  } finally {
    await orchestration.dispose();
  }
});

test.each([false, true])(
  "stop during diagnosis waits for admission and retries a failed close (%s)",
  async (closeFails) => {
    const root = await directory();
    const store = new WorkflowStore(root);
    const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
    const worker = {
      id: randomUUID(),
      cwd: root,
      provider: "codex",
      status: "idle",
      options: { sandbox_mode: "read-only", approval_policy: "never" },
    } as PaseoAgent;
    const run = agentRun(worker.id, "read-only");
    run.status = "failed";
    run.execution![2].status = "failed";
    await saveBoundWorkflow(store, parent, run);
    const start = Promise.withResolvers<void>();
    const admitted = Promise.withResolvers<void>();
    const coordinator = mockDiagnosisAgent(parent);
    coordinator.startTurn.mockImplementationOnce(async () => {
      start.resolve();
      await admitted.promise;
      parent.activeTurn = { turnId: "diagnosis-turn", startedAt: null };
      return "diagnosis-turn";
    });
    if (closeFails)
      coordinator.closeSession.mockRejectedValueOnce(new Error("Provider shutdown failed"));
    const handle = {
      id: worker.id,
      refresh: async () => ({ agent: worker }),
      startTurn: vi.fn(),
    };
    const paseo = {
      agents: { ref: (id: string) => (id === worker.id ? handle : coordinator) },
    } as unknown as PaseoApi;
    const orchestration = new Orchestration(root);
    let stopped: Promise<void> | undefined;
    try {
      await orchestration.restore(paseo);
      await orchestration.retryWithAi(parent.id, run.id);
      await start.promise;
      await orchestration.stopParent(parent.id, "unrelated-manual-turn");
      expect(orchestration.inspect(parent.id)?.recovery?.status).toBe("diagnosing");
      stopped = orchestration.cancel(parent.id, run.id);
      expect(orchestration.inspect(parent.id)?.status).toBe("canceled");
      admitted.resolve();
      if (closeFails) {
        await expect(stopped).rejects.toThrow("Provider shutdown failed");
        expect((await store.load(run.id))?.run).toMatchObject({
          status: "canceled",
          error: "Provider shutdown failed",
          recovery: { diagnosisTurnId: "diagnosis-turn" },
        });
        await orchestration.cancel(parent.id, run.id);
        expect(coordinator.closeSession).toHaveBeenCalledTimes(2);
      } else {
        await stopped;
        expect(coordinator.closeSession).toHaveBeenCalledExactlyOnceWith("diagnosis-turn");
      }
      expect(coordinator.waitForFinish).not.toHaveBeenCalled();
      expect(handle.startTurn).not.toHaveBeenCalled();
      expect((await store.load(run.id))?.run).toMatchObject({
        status: "canceled",
        recovery: { status: "failed", error: "Diagnosis stopped." },
      });
    } finally {
      admitted.resolve();
      await stopped?.catch(() => undefined);
      await orchestration.dispose();
    }
  },
);

test("restoration identifies a diagnosis accepted before its turn ID was saved", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const run = agentRun(randomUUID(), "read-only");
  run.status = "failed";
  run.execution = [];
  const diagnosisId = randomUUID();
  run.recovery = {
    id: diagnosisId,
    node: "work",
    status: "diagnosing",
    previousError: "Missing output",
    diagnosisAdmissionPending: true,
  };
  await saveBoundWorkflow(store, parent, run);
  const coordinator = {
    refresh: async () => ({ agent: parent }),
    closeSession: vi.fn(async () => {}),
    timeline: {
      refetch: async () => ({
        entries: [
          {
            turnId: "owned-diagnosis",
            item: { type: "user_message", clientMessageId: diagnosisId },
          },
          { turnId: "manual", item: { type: "user_message", clientMessageId: randomUUID() } },
        ],
      }),
    },
  };
  const paseo = { agents: { ref: () => coordinator } } as unknown as PaseoApi;
  const orchestration = new Orchestration(root);
  try {
    await orchestration.restore(paseo);
    expect(coordinator.closeSession).toHaveBeenCalledExactlyOnceWith("owned-diagnosis");
    const recovery = (await store.load(run.id))?.run.recovery;
    expect(recovery?.status).toBe("failed");
    expect(recovery?.diagnosisAdmissionPending).toBeUndefined();
    expect(recovery?.diagnosisTurnId).toBeUndefined();
  } finally {
    await orchestration.dispose();
  }
});

test("direct retry skips coordinator diagnosis and resumes the failed worker step", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const worker = { id: randomUUID(), cwd: root, status: "closed" } as PaseoAgent;
  const run = agentRun(worker.id, "read-only");
  run.status = "failed";
  run.error = "The Agent did not publish its required workflow artifacts: changes.json";
  run.sharedDirectory = await store.createSharedDirectory(run.id);
  run.execution = [
    {
      key: "shared-directory",
      nodeId: "shared-directory",
      label: "Shared",
      kind: "shared-directory",
      status: "done",
    },
    {
      key: "worker",
      nodeId: "worker",
      label: "Worker",
      kind: "create-agent",
      status: "done",
      agentId: worker.id,
    },
    {
      key: "work",
      nodeId: "work",
      label: "Work",
      kind: "agent-turn",
      status: "failed",
      agentId: worker.id,
      attempt: 1,
      error: run.error,
      result: "Individual quota reached. Resets in 1h.",
      failedAt: Date.now() - 3_600_000,
    },
  ];
  run.members = [{ id: "worker", agentId: worker.id, phase: 1, status: "failed" }];
  run.recovery = {
    id: randomUUID(),
    node: "work",
    status: "failed",
    previousError: run.error,
    error: "AI could not retry this step with the approved workflow. Review its diagnosis.",
  };
  await saveBoundWorkflow(store, parent, run);
  const coordinator = {
    refresh: async () => ({ agent: parent }),
    startTurn: vi.fn(),
    waitForFinish: vi.fn(),
    closeSession: vi.fn(async () => {}),
  };
  let receivedPrompt = "";
  const handle = {
    id: worker.id,
    refresh: async () => ({ agent: worker }),
    startTurn: vi.fn(async (prompt: string) => {
      receivedPrompt = prompt;
      return "retry-turn-2";
    }),
    waitForFinish: vi.fn(async () => ({ status: "idle", lastMessage: "Finished remaining work." })),
    closeSession: vi.fn(async () => {}),
  };
  const paseo = {
    agents: { ref: (id: string) => (id === worker.id ? handle : coordinator) },
  } as unknown as PaseoApi;
  const orchestration = new Orchestration(root);
  try {
    await orchestration.restore(paseo);
    await orchestration.retryWithAi(parent.id, run.id, { skipDiagnosis: true });
    await vi.waitFor(async () => {
      expect((await store.load(run.id))?.run).toMatchObject({
        status: "done",
        recovery: { status: "done", retryAttempt: 2 },
      });
    });
    expect(coordinator.startTurn).not.toHaveBeenCalled();
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
    expect(receivedPrompt).toContain("Manual retry requested by the user");
    expect(receivedPrompt).not.toContain("Cause: undefined");
  } finally {
    await orchestration.dispose();
  }
});

test("manual AI retry includes trigger and failure timestamps in diagnosis evidence", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const worker = { id: randomUUID(), cwd: root, status: "closed" } as PaseoAgent;
  const failedAt = Date.UTC(2026, 11, 18, 17, 30, 0);
  const run = agentRun(worker.id, "read-only");
  run.status = "failed";
  run.error = "Missing output";
  run.sharedDirectory = await store.createSharedDirectory(run.id);
  run.execution = [
    {
      key: "shared-directory",
      nodeId: "shared-directory",
      label: "Shared",
      kind: "shared-directory",
      status: "done",
    },
    {
      key: "worker",
      nodeId: "worker",
      label: "Worker",
      kind: "create-agent",
      status: "done",
      agentId: worker.id,
    },
    {
      key: "work",
      nodeId: "work",
      label: "Work",
      kind: "agent-turn",
      status: "failed",
      agentId: worker.id,
      attempt: 1,
      error: run.error,
      failedAt,
    },
  ];
  run.members = [{ id: "worker", agentId: worker.id, phase: 1, status: "failed" }];
  await saveBoundWorkflow(store, parent, run);
  let diagnosisPrompt = "";
  const coordinator = mockDiagnosisAgent(parent);
  const baseStartTurn = coordinator.startTurn;
  coordinator.startTurn = vi.fn(async (prompt: string, options?: { messageId?: string }) => {
    diagnosisPrompt = prompt;
    return baseStartTurn(prompt, options);
  });
  const handle = {
    id: worker.id,
    refresh: async () => ({ agent: worker }),
    startTurn: vi.fn(async () => "retry-turn-2"),
    waitForFinish: vi.fn(async () => ({ status: "idle", lastMessage: "Done." })),
    closeSession: vi.fn(async () => {}),
  };
  const paseo = {
    agents: { ref: (id: string) => (id === worker.id ? handle : coordinator) },
  } as unknown as PaseoApi;
  const orchestration = new Orchestration(root);
  try {
    await orchestration.restore(paseo);
    await orchestration.retryWithAi(parent.id, run.id);
    await vi.waitFor(async () => {
      expect((await store.load(run.id))?.run.status).toBe("done");
    });
    expect(diagnosisPrompt).toContain('"trigger": "manual"');
    expect(diagnosisPrompt).toContain('"failedAt": "2026-12-18T17:30:00.000Z"');
    expect(diagnosisPrompt).toContain('"requestedAt":');
    expect(diagnosisPrompt).toContain("manually requested by the user");
  } finally {
    await orchestration.dispose();
  }
});

test("OptimizationStore enforces evidence downgrades, verified protection, revisions, and path confinement", async () => {
  const root = await directory();
  const workspace = await directory();
  const scriptFile = path.join(workspace, "workflows", "release.py");
  await mkdir(path.dirname(scriptFile), { recursive: true });
  await writeFile(scriptFile, "# v1");

  const keyFromRelative = await resolveWorkflowKey({
    workspace,
    path: "workflows/release.py",
    digest: "digest-1",
  });
  await writeFile(scriptFile, "# v2 edited");
  const keyAfterEdit = await resolveWorkflowKey({
    workspace,
    path: scriptFile,
    digest: "digest-2",
  });
  expect(keyFromRelative).toBe(keyAfterEdit);
  const inlineKey = await resolveWorkflowKey({ workspace, digest: "digest-1" });
  expect(inlineKey).not.toBe(keyFromRelative);

  const store = new OptimizationStore(root);
  await expect(
    store.applyProposal(
      keyFromRelative,
      { runId: "run-bad" },
      {
        summary: "Unsafe path",
        lessons: [],
        scripts: [
          {
            id: "escape",
            filename: "../escape.py",
            description: "bad",
            usage: "python ../escape.py",
            content: "print(1)",
            status: "candidate",
          },
        ],
      },
    ),
  ).rejects.toThrow();

  // Verified proposals without evidence downgrade to candidate automatically.
  const rev1 = await store.applyProposal(
    keyFromRelative,
    { runId: "run-1", workflowPath: "workflows/release.py", now: 1000 },
    {
      summary: "Initial findings",
      lessons: [
        {
          id: "no-proof",
          title: "Unproven lesson",
          guidance: "Check schema first",
          status: "verified",
        },
        {
          id: "proven-lesson",
          title: "Build before typecheck",
          guidance: "Run build:client before workspace typecheck.",
          status: "verified",
          evidence: "Verified in step build-1 (exit 0).",
          nodes: ["check"],
        },
      ],
      scripts: [
        {
          id: "verify-json",
          filename: "verify-json.py",
          description: "Validate output JSON keys",
          usage: "python3 <script> shared/out.json",
          content: "import json, sys\njson.load(open(sys.argv[1]))\n",
          status: "verified",
          evidence: "Executed on shared/out.json with exit code 0.",
        },
      ],
    },
  );
  expect(rev1.record.revision).toBe(1);
  expect(rev1.lessonsAdded).toBe(2);
  expect(rev1.scriptsAdded).toBe(1);
  expect(rev1.record.lessons.find((item) => item.id === "no-proof")?.status).toBe("candidate");
  expect(rev1.record.lessons.find((item) => item.id === "proven-lesson")?.status).toBe("verified");
  expect(rev1.record.scripts[0]).toMatchObject({
    id: "verify-json",
    filename: "verify-json.py",
    status: "verified",
    version: 1,
  });

  // Candidate revisions cannot overwrite verified lessons or verified script files.
  const rev2 = await store.applyProposal(
    keyFromRelative,
    { runId: "run-2", workflowPath: "workflows/release.py", now: 2000 },
    {
      summary: "Attempted unverified rewrite",
      lessons: [
        {
          id: "proven-lesson",
          title: "Speculative shortcut",
          guidance: "Skip build:client",
          status: "candidate",
        },
      ],
      scripts: [
        {
          id: "other-id",
          filename: "verify-json.py",
          description: "Untested replacement colliding on filename",
          usage: "python3 <script>",
          content: "raise SystemExit('broken')\n",
          status: "candidate",
        },
      ],
    },
  );
  expect(rev2.record.revision).toBe(2);
  expect(rev2.record.lessons.find((item) => item.id === "proven-lesson")).toMatchObject({
    status: "verified",
    version: 1,
    guidance: "Run build:client before workspace typecheck.",
  });
  expect(rev2.record.lessons.find((item) => item.id === "proven-lesson-candidate")).toMatchObject({
    status: "candidate",
    guidance: "Skip build:client",
  });
  expect(await store.readScript(keyFromRelative, "verify-json.py")).toContain("json.load");
  expect(await store.readScript(keyFromRelative, "verify-json.candidate.py")).toContain("broken");

  // Verified revision with evidence updates in place and archives revision 2's script.
  const rev3 = await store.applyProposal(
    keyFromRelative,
    { runId: "run-3", workflowPath: "workflows/release.py", now: 3000 },
    {
      summary: "Verified UTF-8 check",
      lessons: [],
      scripts: [
        {
          id: "verify-json",
          filename: "verify-json.py",
          description: "Validate output JSON with UTF-8 encoding",
          usage: "python3 <script> shared/out.json",
          content:
            "import json, pathlib, sys\njson.loads(pathlib.Path(sys.argv[1]).read_text('utf-8'))\n",
          status: "verified",
          evidence: "Ran on UTF-8 fixture in step verify (exit 0).",
        },
      ],
    },
  );
  expect(rev3.record.revision).toBe(3);
  expect(rev3.scriptsUpdated).toBe(1);
  expect(rev3.record.scripts.find((item) => item.id === "verify-json")).toMatchObject({
    status: "verified",
    version: 2,
  });
  expect(await store.readScript(keyFromRelative, "verify-json.py")).toContain("pathlib.Path");
  const archivedScript = await readFile(
    path.join(store.directory(keyFromRelative), "revisions", "2", "scripts", "verify-json.py"),
    "utf8",
  );
  expect(archivedScript).toContain("json.load(open(sys.argv[1]))");

  // Symlinks inside scripts directory are rejected.
  const outside = path.join(root, "outside-secret.py");
  await writeFile(outside, "secret");
  const symlinkTarget = path.join(
    store.scriptsDirectory(keyFromRelative, rev3.record),
    "linked.py",
  );
  await symlink(outside, symlinkTarget);
  await expect(store.readScript(keyFromRelative, "linked.py")).rejects.toThrow(/non-regular/);
  await rm(symlinkTarget, { force: true });

  const filtered = store.buildPromptContext(rev3.record, { nodeId: "unrelated" })!;
  expect(filtered).not.toContain("Build before typecheck");
  expect(filtered).toContain("[VERIFIED] verify-json:");
  expect(filtered).toContain("[CANDIDATE - unverified]");
  expect(filtered.indexOf("[VERIFIED]")).toBeLessThan(filtered.indexOf("[CANDIDATE - unverified]"));
  const matching = store.buildPromptContext(rev3.record, { nodeId: "check" })!;
  expect(matching).toContain("[VERIFIED] Build before typecheck");
  expect(
    buildPromptContext({
      ...rev3.record,
      summary: "s".repeat(9000),
    })!.length,
  ).toBeLessThanOrEqual(maxPromptContextChars);

  // Relative workflow paths resolve from the workspace directory, including Git subdirectories.
  const subDir = path.join(workspace, "packages", "sub");
  await mkdir(path.join(subDir, "flows"), { recursive: true });
  const subFlow = path.join(subDir, "flows", "a.py");
  await writeFile(subFlow, "# flow\n");
  expect(await resolveWorkflowKey({ workspace: subDir, path: "flows/a.py" })).toBe(
    await resolveWorkflowKey({ workspace: subDir, path: subFlow }),
  );

  // Many long verified lessons must not starve verified reusable scripts from prompt context.
  const manyLongLessons = Array.from({ length: 10 }, (_, index) => ({
    id: `long-lesson-${index}`,
    title: `Long verified lesson ${index}`,
    guidance: "g".repeat(800),
    status: "verified" as const,
    version: 1,
    sourceRunId: "run-long",
    updatedAt: 1000 + index,
    evidence: "Verified in step build.",
  }));
  const contextWithLongLessons = buildPromptContext(
    {
      ...rev3.record,
      lessons: manyLongLessons,
    },
    { scriptsDirectory: store.scriptsDirectory(keyFromRelative, rev3.record) },
  )!;
  expect(contextWithLongLessons.length).toBeLessThanOrEqual(maxPromptContextChars);
  expect(contextWithLongLessons).toContain("Verified reusable scripts:");
  expect(contextWithLongLessons).toContain(
    path.join(store.scriptsDirectory(keyFromRelative, rev3.record), "verify-json.py"),
  );
  expect(contextWithLongLessons).toContain("Usage: python3 <script> shared/out.json");
});

async function runOptimizerSandbox(cwd: string, mode: unknown, args: string[]) {
  if (mode !== "workspace-write" && mode !== "read-only")
    throw new Error("Unexpected sandbox mode");
  return execCommand(
    "codex",
    ["sandbox", "-c", `sandbox_mode="${mode}"`, "--", "/bin/sh", ...args],
    { cwd },
  );
}

test("structured workflow autoOptimize stays inert when off, runs workspace-write optimizer before shared cleanup, and injects context only when enabled", async () => {
  const root = await directory();
  const workspace = await directory();
  const workflowFile = path.join(workspace, "flow.py");
  const definition: WorkflowDefinition = {
    version: 1,
    nodes: [
      approvalStep,
      { kind: "create-agent", id: "worker", label: "Worker", access: "read-only" },
      {
        kind: "agent-turn",
        id: "work",
        label: "Work",
        agent: "worker",
        prompt: "Write report.md",
        outputs: ["report.md"],
      },
      { kind: "end", id: "finish", label: "End", cleanupSharedDirectory: true },
    ],
  };
  const source = workflowSource(definition);
  const invalid = workflowSource({
    ...definition,
    nodes: definition.nodes.filter(({ id }) => id !== approvalStep.id),
  });
  const revisedDefinition = structuredClone(definition);
  revisedDefinition.nodes.find((node) => node.id === "work")!.label = "Write and validate report";
  const revised = workflowSource(revisedDefinition);
  const helper = "import sys\nassert open(sys.argv[1]).read().strip()\n";
  const exerciseSandbox = process.env.PASEO_TEST_OPTIMIZER_SANDBOX === "1";
  let optimizerAttempts = 0;
  let workerSandboxChecked = false;
  await writeFile(workflowFile, source);

  const parent = {
    id: randomUUID(),
    cwd: workspace,
    provider: "codex",
    model: "gpt-5.4",
    currentModeId: "read-only",
    options: { sandbox_mode: "read-only", plan_mode: true },
  } as unknown as PaseoAgent;
  const coordinator = {
    id: parent.id,
    refresh: async () => ({ agent: parent }),
    send: vi.fn(async () => {}),
    timeline: { refetch: async () => ({ entries: [] }) },
  };

  const addHook = vi.fn();
  const onReady = vi.fn();
  let runner!: Orchestration;
  const restoreSpy = vi.spyOn(Orchestration.prototype, "restore");
  try {
    contribute({
      dataDirectory: root,
      onReady,
      addHook,
      notifications: { send: vi.fn() },
      handle: vi.fn(),
      registerProvider: vi.fn(),
      registerUsageSource: vi.fn(),
      registerSettings: vi.fn(),
      registerWorktreeManager: vi.fn(),
      registerTunnelProvider: vi.fn(),
      on: vi.fn(),
      before: vi.fn(),
    });
    const openHook = addHook.mock.calls.find(([name]) => name === "agent.open.before")![1];

    const workerPrompts: string[] = [];
    const createdRoles: string[] = [];
    let optimizerTools: string[] = [];
    let artifactSeenByOptimizer = "";
    const optimizerPause = Promise.withResolvers<void>();
    const optimizerEntered = Promise.withResolvers<void>();
    let pauseOptimizer = true;

    const agents = new Map<string, Record<string, unknown>>();
    const create = vi.fn(
      async (input: {
        cwd: string;
        labels: Record<string, string>;
        config: Record<string, unknown>;
      }) => {
        const role = input.labels["agent-orchestration/role"];
        createdRoles.push(role);
        const id = randomUUID();
        const agentSnapshot = {
          id,
          cwd: workspace,
          provider: "codex",
          model: "gpt-5.4",
          status: "idle",
          pendingPermissions: [],
          labels: input.labels,
          options: (input.config.options as Record<string, unknown>) ?? {},
        };
        const opened: { tools: AgentToolDefinition[] } = await openHook({
          request: {
            agentId: id,
            cwd: workspace,
            provider: "codex",
            tools: [],
            labels: input.labels,
          },
        });
        if (role === "optimizer") {
          expect(input.cwd).toBe(await realpath(workspace));
          optimizerTools = opened.tools.map((tool) => tool.name);
          expect(input.labels["agent-orchestration/access"]).toBe("write");
          expect(input.config.modeId).toBe("auto");
          expect(input.config.options).toMatchObject({
            sandbox_mode: "workspace-write",
            plan_mode: false,
            approval_policy: "never",
          });
        }
        const toolsByName = new Map(opened.tools.map((tool) => [tool.name, tool]));
        let turnCounter = 0;
        const timelineEntries: Array<{
          turnId: string;
          item: { type: string; text: string; clientMessageId?: string };
        }> = [];
        const handle = {
          id,
          cwd: workspace,
          refresh: async () => ({ agent: agentSnapshot }),
          closeSession: vi.fn(async () => {}),
          archive: vi.fn(async () => {}),
          timeline: {
            refetch: async () => ({ entries: timelineEntries }),
          },
          startTurn: vi.fn(async (prompt: string, options?: { messageId?: string }) => {
            workerPrompts.push(prompt);
            const turnId = `${role}-turn-${++turnCounter}`;
            timelineEntries.push({
              turnId,
              item: { type: "user_message", text: prompt, clientMessageId: options?.messageId },
            });
            return turnId;
          }),
          waitForFinish: vi.fn(async (_timeout: number, turnId: string) => {
            if (exerciseSandbox && !workerSandboxChecked) {
              await expect(
                runOptimizerSandbox(input.cwd, agentSnapshot.options.sandbox_mode, [
                  "-c",
                  "printf forbidden > readonly-probe.txt",
                ]),
              ).rejects.toMatchObject({
                code: 1,
                stderr: expect.stringContaining("Operation not permitted"),
              });
              await expect(lstat(path.join(input.cwd, "readonly-probe.txt"))).rejects.toMatchObject(
                {
                  code: "ENOENT",
                },
              );
              workerSandboxChecked = true;
            }
            const write = toolsByName.get("workflow_write_artifact")!;
            const finish = toolsByName.get("workflow_finish")!;
            const ctx = {
              agent: { ...agentSnapshot, turnId, parentAgentId: parent.id },
              signal: new AbortController().signal,
            };
            await write.execute({ path: "report.md", contents: "verified report payload" }, ctx);
            await finish.execute({ value: "Report written" }, ctx);
            return { status: "idle", lastMessage: "Report written" };
          }),
          run: vi.fn(async (prompt: string) => {
            expect(prompt).toContain("workspace write access for optimization drafts");
            expect(prompt).not.toContain("in read-only mode");
            const readTool = toolsByName.get("workflow_read_artifact")!;
            const finishTool = toolsByName.get("workflow_finish")!;
            const ctx = {
              agent: { ...agentSnapshot, turnId: "opt-turn", parentAgentId: parent.id },
              signal: new AbortController().signal,
            };
            if (pauseOptimizer) {
              optimizerEntered.resolve();
              await optimizerPause.promise;
            }
            const readRes = await readTool.execute({ path: "report.md" }, ctx);
            artifactSeenByOptimizer = readRes.text;
            let draftSource = revised;
            let draftHelper = helper;
            if (exerciseSandbox) {
              const attempt = ++optimizerAttempts;
              const draft = `sandbox-draft-${attempt}`;
              const { stdout } = await runOptimizerSandbox(
                input.cwd,
                agentSnapshot.options.sandbox_mode,
                [
                  "-c",
                  'set -eu; mkdir "$1"; printf "%s" "$2" > "$1/flow.py"; printf "%s" "$3" > "$1/check-report.py"; printf "%s %s\n" "$$" "$(pwd -P)"',
                  "optimizer-fixture",
                  draft,
                  revised,
                  helper,
                ],
              );
              const [pid, actualCwd] = stdout.trim().split(" ", 2);
              expect(Number(pid)).toBeGreaterThan(0);
              expect(actualCwd).toBe(await realpath(workspace));
              draftSource = await readFile(path.join(workspace, draft, "flow.py"), "utf8");
              draftHelper = await readFile(path.join(workspace, draft, "check-report.py"), "utf8");
              expect(draftSource).toBe(revised);
              expect(draftHelper).toBe(helper);
              console.info("Optimizer sandbox fixture wrote both drafts", {
                attempt,
                pid,
                cwd: actualCwd,
              });
              if (attempt === 1) return { status: "error", error: "Fixture network disconnected" };
            }
            await expect(
              finishTool.execute(
                {
                  value: { summary: "Invalid revision", revisedSource: invalid },
                },
                ctx,
              ),
            ).rejects.toThrow("approval constraints");
            expect(runner.inspect(parent.id)?.optimization?.status).toBe("running");
            const accepted = await finishTool.execute(
              {
                value: {
                  summary: "Reuse report checker before publishing.",
                  revisedSource: draftSource,
                  lessons: [
                    {
                      id: "check-report",
                      title: "Verify report header",
                      guidance: "Ensure report.md is non-empty before finishing.",
                      status: "verified",
                      evidence: "Read report.md (23 bytes) in completed run.",
                      nodes: ["work"],
                    },
                  ],
                  scripts: [
                    {
                      id: "check-report-script",
                      filename: "check-report.py",
                      description: "Checks report length",
                      usage: "python3 <script> report.md",
                      content: draftHelper,
                      status: "verified",
                      evidence: "Validated against report.md output.",
                    },
                  ],
                },
              },
              ctx,
            );
            expect(accepted.text).toContain("Result accepted");
            return { status: "idle", lastMessage: "Optimization submitted" };
          }),
        };
        agents.set(id, handle);
        return handle;
      },
    );

    const paseo = {
      agents: {
        create,
        ref: (id: string) => agents.get(id) ?? coordinator,
        list: vi.fn(async () => ({ entries: [], pageInfo: { nextCursor: null } })),
      },
      providers: { listModels: async () => ({ models: [{ id: "gpt-5.4" }] }) },
    } as unknown as PaseoApi;

    await onReady.mock.calls[0][0](paseo);
    runner = restoreSpy.mock.contexts[0] as Orchestration;
    restoreSpy.mockRestore();

    const approveGate = async () => {
      await expect
        .poll(
          () =>
            runner.inspect(parent.id)?.execution?.find(({ nodeId }) => nodeId === approvalStep.id)
              ?.status,
        )
        .toBe("waiting");
      await runner.answer(parent.id, runner.inspect(parent.id)!.id, approvalStep.id, approved);
    };

    // 1. Turn optimization off: no optimizer agent, no optimizations directory, unmodified prompt.
    await runner.launch(
      parent.id,
      { mode: "workflow", request: 'Run "flow.py"', forceReview: true },
      paseo,
    );
    const first = runner.inspect(parent.id)!;
    await runner.approve(parent.id, first.id, first.digest, { autoOptimize: false });
    await approveGate();
    await expect.poll(() => runner.inspect(parent.id)?.status).toBe("done");
    expect(createdRoles).toEqual(["worker"]);
    expect(runner.inspect(parent.id)?.optimization).toBeUndefined();
    await expect(lstat(path.join(root, "optimizations"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(workerPrompts[0]).not.toContain("Workflow optimization reference");

    // 2. Opt in with autoOptimize: true — optimizer reads shared artifact BEFORE cleanup deletes it.
    await runner.rerunWorkflow(parent.id, first.id, paseo, { autoOptimize: true });
    await approveGate();
    await optimizerEntered.promise;
    const duringOpt = runner.inspect(parent.id)!;
    expect(duringOpt.status).toBe("running");
    expect(duringOpt.optimization?.status).toBe("running");
    await expect(runner.deleteSharedDirectory(parent.id, duringOpt.id)).rejects.toThrow(
      /optimization/,
    );
    optimizerPause.resolve();

    await expect.poll(() => runner.inspect(parent.id)?.status).toBe("done");
    const optimizedRun = runner.inspect(parent.id)!;
    expect(optimizerTools).toEqual(["workflow_finish", "workflow_read_artifact"]);
    expect(artifactSeenByOptimizer).toBe("verified report payload");
    expect(optimizedRun.optimization).toMatchObject({
      status: "done",
      revision: 1,
      lessonsAdded: 1,
      scriptsAdded: 1,
    });
    expect(optimizedRun.optimization?.versionError).toBeUndefined();
    if (exerciseSandbox) {
      expect(workerSandboxChecked).toBe(true);
      expect(optimizerAttempts).toBe(2);
      expect(optimizedRun.optimization).toMatchObject({ retryCount: 1 });
      expect((await readdir(workspace)).filter((name) => /^flow-v\d+$/.test(name))).toEqual([
        "flow-v1",
      ]);
    }
    const revisedEntry = path.join(workspace, "flow-v1", "flow.py");
    expect(await readFile(revisedEntry, "utf8")).toBe(revised);
    expect(await readWorkflowVersion(revisedEntry, revised)).toBeDefined();
    expect(
      await readFile(path.join(workspace, "flow-v1", "scripts", "check-report.py"), "utf8"),
    ).toContain("assert open");
    expect(await readFile(workflowFile, "utf8")).toBe(source);
    // Shared directory was deleted only AFTER optimization finished.
    await expect(lstat(path.join(root, "runs", optimizedRun.id, "shared"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // 3. Subsequent rerun with autoOptimize OFF does NOT inject optimization context.
    pauseOptimizer = false;
    await runner.rerunWorkflow(parent.id, optimizedRun.id, paseo, { autoOptimize: false });
    await approveGate();
    await expect.poll(() => runner.inspect(parent.id)?.status).toBe("done");
    expect(workerPrompts[2]).not.toContain("Workflow optimization reference");

    // 4. Subsequent rerun with autoOptimize ON injects verified lesson and script path.
    const latestDone = runner.inspect(parent.id)!;
    await runner.rerunWorkflow(parent.id, latestDone.id, paseo, { autoOptimize: true });
    await approveGate();
    await expect.poll(() => runner.inspect(parent.id)?.status).toBe("done");
    expect(workerPrompts[3]).toContain("Workflow optimization reference (revision 1, read-only):");
    expect(workerPrompts[3]).toContain("[VERIFIED] Verify report header");
    expect(workerPrompts[3]).toContain("check-report.py");
    expect(runner.inspect(parent.id)?.optimization?.revision).toBe(2);
    await runner.openWorkflow(parent.id, { kind: "file", path: revisedEntry }, undefined, paseo);
    expect(runner.inspect(parent.id)).toMatchObject({ status: "approval", script: revised });
  } finally {
    restoreSpy.mockRestore();
    await runner?.dispose();
  }
});

function optimizerResponsesStream(id: string, item: Record<string, unknown>) {
  return [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", item },
    {
      type: "response.completed",
      response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
    },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

test.runIf(process.env.PASEO_TEST_REAL_OPTIMIZER === "1")(
  "optimizer uses the real Codex app-server on first attempt and retry and publishes once",
  async () => {
    const [{ createTestPaseoDaemon }, { DaemonClient }, { CodexAppServerAgentClient }] =
      await Promise.all([
        import("../../../packages/server/src/server/test-utils/paseo-daemon.js"),
        import("../../../packages/server/src/server/test-utils/daemon-client.js"),
        import("../../../packages/server/src/server/agent/providers/codex-app-server-agent.js"),
      ]);
    const home = await directory();
    const cwd = await realpath(await directory());
    const codexHome = await directory();
    await mkdir(path.join(home, ".paseo"));
    await writeFile(
      path.join(home, ".paseo", "config.json"),
      JSON.stringify({
        version: 1,
        daemon: { mcp: { enabled: true, injectIntoAgents: true } },
      }),
    );
    const input = path.join(cwd, "exercise.py");
    const helper = "print('reviewed fixture')\n";
    const gate = {
      ...approvalStep,
      fields: [{ key: "region", label: "Region", type: "text" as const, required: true }],
    };
    const definition: WorkflowDefinition = {
      version: 1,
      nodes: [
        gate,
        { kind: "create-agent", id: "reader", label: "Reader", access: "read-only" },
        {
          kind: "agent-turn",
          id: "probe",
          label: "Probe",
          agent: "reader",
          prompt: "Read-only fixture probe",
        },
      ],
    };
    const original = workflowSource(definition);
    const revised = workflowSource({ ...definition, autoOptimize: false });
    await writeFile(input, original);
    let attempt = 0;
    let readers = 0;
    let faultInjected = false;
    let replies = 0;
    const writes: { attempt: number; pid: number; parentPid: number; cwd: string }[] = [];
    const errors: unknown[] = [];
    const call = (id: string, name: string, args: object) => ({
      type: "function_call",
      call_id: id,
      name,
      arguments: JSON.stringify(args),
    });
    const server = createServer(async (req, res) => {
      try {
        if (req.method !== "POST" || !req.url?.startsWith("/v1/responses")) {
          res.writeHead(404).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          input: {
            type?: string;
            call_id?: string;
            output?: unknown;
            tools?: {
              name?: string;
              tools?: { name?: string; description?: string }[];
            }[];
          }[];
          tools?: { name?: string; type?: string }[];
        };
        const transcript = JSON.stringify(body.input);
        const optimizer = transcript.includes("Review completed Paseo workflow run");
        const outputs = body.input.filter(
          ({ type }) => type === "function_call_output" || type === "custom_tool_call_output",
        );
        const codeTool = body.input
          .flatMap(({ tools }) => tools ?? [])
          .find(({ name }) => name === "functions")
          ?.tools?.find(({ name }) => name === "exec");
        const shell = body.tools?.find(
          ({ name }) => name === "shell_command" || name === "exec_command",
        )?.name;
        const message = (text: string) => ({
          type: "message",
          role: "assistant",
          id: `message-${replies}`,
          content: [{ type: "output_text", text }],
        });
        const command = (id: string, script: string) => {
          if (shell) return call(id, shell, { command: script });
          expect(codeTool?.description?.includes("exec_command"), "Missing model shell tool").toBe(
            true,
          );
          return {
            type: "custom_tool_call",
            call_id: id,
            namespace: "functions",
            name: "exec",
            input: `text(await tools.exec_command(${JSON.stringify({ cmd: script })}));`,
          };
        };
        const last = outputs.at(-1);
        let item: Record<string, unknown>;
        if (last?.call_id?.startsWith("draft-")) {
          const output = JSON.stringify(last.output);
          const marker = output.match(/DRAFT_PROCESS (\d+) (\d+) ([^"\\\r\n]+)/);
          expect(marker?.[3]).toBe(cwd);
          writes.push({ attempt, pid: Number(marker![1]), parentPid: Number(marker![2]), cwd });
          expect(await readFile(input, "utf8")).toBe(original);
          const draft = path.join(cwd, `draft-${attempt}`);
          const draftSource = await readFile(path.join(draft, "exercise.py"), "utf8");
          const draftHelper = await readFile(path.join(draft, "helper.py"), "utf8");
          expect(draftSource).toBe(revised);
          expect(draftHelper).toBe(helper);
          expect((await readdir(cwd)).filter((name) => name.startsWith("exercise-v"))).toEqual([]);
          if (attempt === 1) {
            faultInjected = true;
            res
              .writeHead(503, { "content-type": "application/json" })
              .end(JSON.stringify({ error: { message: "Fixture transient network failure" } }));
            return;
          }
          item = message(
            JSON.stringify({
              summary: "Publish the fixture revision",
              revisedSource: draftSource,
              lessons: [],
              scripts: [
                {
                  id: "helper",
                  filename: "helper.py",
                  description: "Fixture",
                  usage: "Read the fixture",
                  content: draftHelper,
                  status: "verified",
                  evidence: "Read through the model test endpoint.",
                },
              ],
            }),
          );
        } else if (last?.call_id === "read-only") {
          expect(JSON.stringify(last.output)).toMatch(
            /Operation not permitted|Permission denied|READ_ONLY_DENIED/,
          );
          item = message("Read-only probe complete");
        } else if (optimizer) {
          attempt++;
          expect(attempt).toBeLessThanOrEqual(2);
          const draft = `draft-${attempt}`;
          item = command(
            draft,
            [
              'printf "DRAFT_PROCESS %s %s %s\\n" "$$" "$PPID" "$(pwd -P)"',
              `mkdir ${draft}`,
              `printf %s '${revised}' > ${draft}/exercise.py`,
              `printf %s '${helper.replaceAll("'", "'\"'\"'")}' > ${draft}/helper.py`,
            ].join(" && "),
          );
        } else if (transcript.includes("Read-only fixture probe")) {
          readers++;
          item = command(
            "read-only",
            "if printf forbidden > forbidden.txt; then exit 2; else echo READ_ONLY_DENIED; fi",
          );
        } else {
          item = message("Workflow fixture");
        }
        res
          .writeHead(200, { "content-type": "text/event-stream" })
          .end(optimizerResponsesStream(`fixture-${++replies}`, item));
      } catch (error) {
        errors.push(error);
        console.error("Optimizer fixture request failed", error);
        res.writeHead(400).end("Unexpected optimizer fixture request");
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture endpoint");
    await writeFile(
      path.join(codexHome, "config.toml"),
      [
        'model = "gpt-5.4"',
        'model_provider = "fixture"',
        'sandbox_mode = "read-only"',
        'approval_policy = "never"',
        "[model_providers.fixture]",
        'name = "Local workflow fixture"',
        `base_url = "http://127.0.0.1:${address.port}/v1"`,
        'wire_api = "responses"',
        "request_max_retries = 0",
        "stream_max_retries = 0",
        "[features]",
        "incremental_tools = false",
        "incremental_tools_legacy = false",
      ].join("\n") + "\n",
    );
    const logger = pino({ level: "silent" });
    let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
    let client: InstanceType<typeof DaemonClient> | undefined;
    try {
      daemon = await createTestPaseoDaemon({
        paseoHomeRoot: home,
        workDir: cwd,
        cleanup: false,
        pluginsEnabled: true,
        daemonVersion: "0.21.3",
        agentClients: {
          codex: new CodexAppServerAgentClient(logger, {
            env: {
              CODEX_HOME: codexHome,
              OPENAI_API_KEY: "fixture-token",
              OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
            },
          }),
        },
      });
      client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.21.3" });
      await client.connect();
      const plugin = "agent-orchestration";
      await client.installDirectoryPlugin(path.resolve(import.meta.dirname, ".."));
      const catalog = await client.listProviderModels("codex", { cwd });
      const selectedModel = catalog.models.find((model) => model.isSelectable !== false);
      expect(selectedModel, catalog.error ?? "No selectable Codex model").toBeDefined();
      const { id: agentId } = await client.createAgent({
        provider: "codex",
        model: selectedModel!.id,
        cwd,
      });
      const rpc = client.invokePluginRpc.bind(client, plugin);
      const read = async () =>
        inspectRpc.output.parse(await rpc(inspectRpc.name, { agentId })).run!;
      await rpc(openWorkflow.name, { agentId, source: { kind: "file", path: input } });
      const waitForGate = () =>
        expect
          .poll(async () => (await read()).execution?.find(({ nodeId }) => nodeId === gate.id))
          .toMatchObject({ key: gate.id, status: "waiting" });
      const draft = await read();
      expect(draft.status).toBe("approval");
      await rpc(approveRpc.name, {
        agentId,
        runId: draft.id,
        digest: draft.digest,
        autoOptimize: true,
      });
      await waitForGate();
      expect(readers).toBe(0);
      await expect(
        rpc(answerInput.name, { agentId, runId: draft.id, node: gate.id, answer: approved }),
      ).rejects.toThrow("Check the field: Region");
      await rpc(answerInput.name, {
        agentId,
        runId: draft.id,
        node: gate.id,
        answer: JSON.stringify({ approved: true, values: { region: "Fixture region" } }),
      });
      await expect
        .poll(
          async () => {
            if (errors.length) return true;
            const current = await read();
            return (
              current.status === "failed" ||
              ["done", "failed"].includes(current.optimization?.status ?? "")
            );
          },
          { timeout: 30_000 },
        )
        .toBe(true);
      if (errors.length) throw errors[0];
      const completed = await read();
      expect(completed).toMatchObject({
        id: draft.id,
        status: "done",
        optimization: { attempt: 2, retryCount: 1, version: { version: 1 } },
      });
      expect(readers).toBe(1);
      expect(faultInjected).toBe(true);
      expect(await readFile(input, "utf8")).toBe(original);
      expect(
        await lstat(path.join(cwd, "forbidden.txt")).catch(
          (error: NodeJS.ErrnoException) => error.code,
        ),
      ).toBe("ENOENT");
      expect((await readdir(cwd)).filter((name) => name.startsWith("exercise-v"))).toEqual([
        "exercise-v1",
      ]);
      const version = completed.optimization!.version!;
      expect(await readFile(version.path, "utf8")).toBe(revised);
      expect(
        await readFile(path.join(path.dirname(version.path), "scripts", "helper.py"), "utf8"),
      ).toBe(helper);
      expect(writes.map((write) => write.attempt)).toEqual([1, 2]);
      expect(new Set(writes.map((write) => write.pid)).size).toBe(2);
      console.info("Real optimizer fixture", {
        runId: draft.id,
        writes,
        version: version.path,
      });
      await rpc(openWorkflow.name, { agentId, source: { kind: "file", path: version.path } });
      const next = await read();
      expect(next).toMatchObject({ status: "approval" });
      expect(parseWorkflowSource(next.script!)?.nodes[0]).toEqual(gate);
      await rpc(approveRpc.name, {
        agentId,
        runId: next.id,
        digest: next.digest,
        autoOptimize: false,
      });
      await waitForGate();
      expect(readers).toBe(1);
    } finally {
      await client?.close();
      await daemon?.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  60_000,
);

test("the GPT last entry loads the versioned script and its portable lessons", async () => {
  const folder = path.resolve(import.meta.dirname, "../../../paseo-workflows");
  const alias = "paseo-code-change-gpt-last";
  const listing = await workflowFiles(folder, "");
  expect(listing.entries).toContainEqual({ kind: "folder", name: alias, path: alias });
  expect(listing.entries.some((item) => item.name === "paseo-code-change-gpt.py")).toBe(false);
  const { path: entry, script } = await readWorkflowSourceFile(
    folder,
    alias + "/paseo-code-change-gpt.py",
  );
  expect(entry).toBe("paseo-code-change-gpt-v5/paseo-code-change-gpt.py");
  const loaded = await readWorkflowVersion(path.join(folder, entry), script);
  expect(loaded?.manifest.lessons.map((item) => item.id)).toEqual(
    expect.arrayContaining([
      "preflight-write-scope",
      "baseline-and-round-scope",
      "inventory-missing-coverage",
    ]),
  );
  expect(loaded?.manifest.lessons.length).toBeGreaterThanOrEqual(17);
  expect(parseWorkflowSource(script)?.autoOptimize).toBe(true);
});

test("workflow version links stay inside the chosen directory and pin an opened draft", async () => {
  const { runner, root, parent, paseo, inspect } = await retryFixture();
  const other = await directory();
  try {
    for (const v of [1, 2]) {
      await mkdir(path.join(root, "flow-v" + v));
      await writeFile(
        path.join(root, "flow-v" + v, "flow.py"),
        workflowSource({ version: 1, nodes: [{ ...approvalStep, label: "Review " + v }] }),
      );
    }
    await symlink(other, path.join(root, "external-last"));
    await symlink("absent-v1", path.join(root, "absent-last"));
    await symlink("flow-v1", path.join(root, "flow-last"));
    const listing = await workflowFiles(root, "");
    expect(listing.entries.filter((e) => e.name.endsWith("-last")).map((e) => e.path)).toEqual([
      "flow-last",
    ]);
    await expect(workflowFiles(root, "external-last")).rejects.toThrow(/inside/);
    await runner.launch(parent.id, { mode: "workflow", request: "flow-last/flow.py" }, paseo);
    await rm(path.join(root, "flow-last"));
    await symlink("flow-v2", path.join(root, "flow-last"));
    expect(inspect().path).toBe("flow-v1/flow.py");
    expect(inspect().script).toContain("Review 1");
    expect((await readWorkflowSourceFile(root, "flow-last/flow.py")).path).toBe("flow-v2/flow.py");
  } finally {
    await runner.dispose();
  }
});

test.each(["approve", "reject", "ordinary block"] as const)(
  "a saved workflow with explicit scope approval still waits before resuming (%s)",
  async (mode) => {
    // Older approved snapshots keep their own gates even when the current template changes.
    const approval = {
      ...approvalStep,
      id: "scope_approval",
      inputs: ["next.md", "scope.md", "request.json", "gate.json", "changes.json", "round.json"],
      output: "scope-approval.json",
    };
    const { runner, nodes, handle, launch, inspect, store, parent } = await retryFixture();
    const work = nodes.pop()!;
    if (work.kind !== "agent-turn") throw new Error("Missing test worker");
    work.outputs = approval.inputs;
    nodes.push({
      kind: "loop",
      id: "cycle",
      label: "Review",
      maxIterations: 3,
      until: { file: "gate.json", key: "passed", equals: true },
      body: [
        work,
        {
          kind: "condition",
          id: "scope_check",
          label: "Scope",
          condition: { file: "gate.json", key: "scopeRequested", equals: true },
          whenTrue: [
            approval,
            {
              ...work,
              id: "record_scope",
              inputs: [approval.output, "scope.md"],
              outputs: ["scope.md", "gate.json"],
            },
          ],
          otherwise: [
            {
              kind: "condition",
              id: "blocked",
              label: "Blocked",
              condition: { file: "gate.json", key: "passed", equals: false },
              whenTrue: [{ ...approvalStep, id: "resume_cycle" }],
              otherwise: [],
            },
          ],
        },
      ],
      onLimit: [],
    });
    let turns = 0;
    handle.waitForFinish.mockImplementation(async (_timeout, turnId) => {
      turns++;
      const handoff = turns === 2;
      const scopeRequested = turns === 1 && mode !== "ordinary block";
      for (const file of handoff ? ["scope.md", "gate.json"] : approval.inputs) {
        const content =
          file === "gate.json"
            ? JSON.stringify({ done: !handoff, passed: turns === 3, scopeRequested })
            : file + " turn " + turns;
        await runner.writeArtifact(handle.id, file, content, { turnId });
      }
      return { status: "idle", lastMessage: "Checked" };
    });
    try {
      const id = await launch();
      if (mode === "ordinary block") {
        await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
        expect(inspect().execution!.at(-1)!.nodeId).toBe("resume_cycle");
        expect(inspect().status).toBe("running");
        expect(turns).toBe(1);
        return;
      }
      await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
      const key = inspect().execution!.at(-1)!.key;
      expect(key).toBe("cycle:1/" + approval.id);
      expect(turns).toBe(1);
      if (mode === "reject") {
        await runner.answer(parent.id, id, key, JSON.stringify({ approved: false, values: {} }));
        await expect.poll(() => inspect().status).toBe("canceled");
        expect(turns).toBe(1);
        expect(await store.read(id, "changes.json")).toBe("changes.json turn 1");
        return;
      }
      const revisions: Record<string, string> = {};
      for (const name of approval.inputs ?? [])
        revisions[name] = (await store.readVersioned(id, name)).revision;
      await writeFile(path.join(inspect().sharedDirectory!, "next.md"), "changed scope");
      await expect(runner.answer(parent.id, id, key, approved, revisions)).rejects.toThrow(
        "next.md changed",
      );
      expect(turns).toBe(1);
      revisions["next.md"] = (await store.readVersioned(id, "next.md")).revision;
      await runner.answer(parent.id, id, key, approved, revisions);
      await expect.poll(() => inspect().status).toBe("done");
      expect(turns).toBe(3);
      expect(inspect().execution?.map((s) => s.key)).toContain("cycle:2/work");
      expect(inspect().execution?.filter((s) => s.nodeId === approval.id)).toHaveLength(1);
    } finally {
      await runner.dispose();
    }
  },
);

function gptVerificationContract(prompt: string) {
  const contract = readFileSync(
    new URL(
      "../../../paseo-workflows/paseo-code-change-gpt-last/scripts/verification.md",
      import.meta.url,
    ),
    "utf8",
  );
  expect(prompt).toContain(createHash("sha256").update(contract).digest("hex"));
  return contract;
}

async function gptWorkflowNodes() {
  const source = await readFile(
    new URL(
      "../../../paseo-workflows/paseo-code-change-gpt-last/paseo-code-change-gpt.py",
      import.meta.url,
    ),
    "utf8",
  );
  return parseWorkflowSource(source)!.nodes;
}

async function expectWorkflowGate(
  gate: Extract<WorkflowDefinition["nodes"][number], { kind: "condition" }>,
  report: Record<string, unknown>,
  passed: boolean,
) {
  // Exercise the real condition without starting downstream reviewers.
  const { runner, nodes, handle, launch, inspect } = await retryFixture();
  const work = nodes[1]!;
  if (work.kind !== "agent-turn") throw new Error("Missing test worker");
  work.outputs = [gate.condition.file];
  nodes.push({ ...gate, whenTrue: [], otherwise: [] });
  handle.waitForFinish.mockImplementationOnce(async (_, turnId) => {
    await runner.writeArtifact(handle.id, gate.condition.file, JSON.stringify(report), { turnId });
    return { status: "idle", lastMessage: "Checked" };
  });
  try {
    await launch();
    await expect.poll(() => inspect().status).toBe("done");
    expect(inspect().execution?.find((step) => step.nodeId === gate.id)?.decision).toBe(passed);
  } finally {
    await runner.dispose();
  }
}

test("GPT preflight leaves write checks to the engineer, including for a read-only scout", async () => {
  const template = await gptWorkflowNodes();
  expect(findWorkflowNode(template, "scout")).toMatchObject({ access: "read-only" });
  expect(findWorkflowNode(template, "engineer")).toMatchObject({ access: "write" });
  const preflight = findWorkflowNode(template, "preflight");
  if (preflight?.kind !== "loop") throw new Error("Missing preflight loop");
  expect(preflight.body.map((step) => step.id)).toEqual(["baseline", "preflight_ready"]);
  for (const [id, stage] of [
    ["preflight", "preflight"],
    ["finish", "delivery"],
  ]) {
    const loop = findWorkflowNode(template, id);
    if (loop?.kind !== "loop") throw new Error("Missing loop " + id);
    expect(loop.body.at(-1)).toMatchObject({
      kind: "condition",
      condition: loop.until,
      whenTrue: [],
      otherwise: [{ id: "wait_" + stage, kind: "user-input" }],
    });
  }
  const gate = {
    kind: "condition" as const,
    label: "Ready",
    id: "ready",
    condition: preflight.until,
    whenTrue: [],
    otherwise: [],
  };
  const facts = { binding: true, repository: true, scope: true, preserve: true };
  await expectWorkflowGate(gate, { preflight: facts, scoutWritable: false, ready: false }, true);
  for (const key of Object.keys(facts)) {
    await expectWorkflowGate(gate, { preflight: { ...facts, [key]: false }, ready: true }, false);
  }
  await expectWorkflowGate(gate, { ready: true }, false);
  expect(findWorkflowNode(template, "baseline")).toMatchObject({
    prompt: expect.stringContaining("不得用自己的只读权限"),
  });
  expect(findWorkflowNode(template, "implement")).toMatchObject({
    agent: "engineer",
    prompt: expect.stringContaining("实际写权限"),
    inputs: expect.arrayContaining(["request.json"]),
  });
  expect(findWorkflowNode(template, "resume_preflight")).toBeUndefined();
  for (const id of ["preflight", "cycle", "regression_cycle", "finish"]) {
    expect(findWorkflowNode(template, id)).toMatchObject({
      kind: "loop",
      maxIterations: "unlimited",
      onLimit: [],
    });
  }
  expect(JSON.stringify(template)).not.toContain('"outcome":"blocked"');
  expect(template.at(-1)).toMatchObject({
    id: "finish",
    until: { file: "delivery.json", key: "completed", equals: true },
  });
  for (const id of ["commit_local", "push_fork", "local"]) {
    expect(findWorkflowNode(template, id)).toMatchObject({
      outputs: expect.arrayContaining(["delivery.md", "delivery.json"]),
    });
  }
});

test("a blocked outcome cannot precede a delivery step or end a parallel branch", () => {
  const worker = { kind: "create-agent", id: "worker", label: "Worker", access: "read-only" };
  const turn = {
    kind: "agent-turn",
    id: "work",
    agent: "worker",
    label: "Report",
    prompt: "Report",
    outcome: "blocked",
  };
  const next = { ...turn, id: "next", outcome: undefined };
  for (const sequence of [
    [turn, next],
    [{ kind: "parallel", id: "fork", label: "Fork", branches: [[turn], [next]] }],
  ]) {
    expect(() => workflowDefinition.parse({ version: 1, nodes: [worker, ...sequence] })).toThrow(
      /terminal branch/,
    );
  }
});

test.each([true, false])(
  "a completed branch reports its declared outcome and preserves blocked evidence (%s)",
  async (blocked) => {
    const { runner, nodes, parent, handle, launch, inspect, store } = await retryFixture();
    const work = nodes[1]!;
    if (work.kind !== "agent-turn") throw new Error("Missing agent turn");
    work.outputs = ["baseline.json"];
    nodes.push(
      {
        kind: "condition",
        id: "check",
        label: "Check",
        condition: { file: "baseline.json", key: "ready", equals: true },
        whenTrue: [],
        otherwise: [
          {
            ...work,
            id: "explain",
            label: "Explain",
            outcome: "blocked",
            outputs: ["delivery.md"],
          },
        ],
      },
      { kind: "end", id: "end", label: "End", cleanupSharedDirectory: true },
    );
    handle.waitForFinish
      .mockImplementationOnce(async (_, turnId) => {
        await runner.writeArtifact(
          handle.id,
          "baseline.json",
          JSON.stringify({ ready: !blocked }),
          { turnId },
        );
        return { status: "idle", lastMessage: "Checked" };
      })
      .mockImplementationOnce(async (_, turnId) => {
        await runner.writeArtifact(
          handle.id,
          "delivery.md",
          "Cannot verify the selected checkout",
          { turnId },
        );
        return { status: "idle", lastMessage: "Reported" };
      });
    try {
      const id = await launch();
      await expect.poll(() => inspect().status).toBe("done");
      const expected = blocked ? "blocked" : undefined;
      expect(inspect().outcome).toBe(expected);
      expect((await store.load(id))?.run.outcome).toBe(expected);
      expect(runner.workflowDraft(parent.id).outcome).toBe(expected);
      expect((await runner.workflowHistory(parent.id))[0].outcome).toBe(expected);
      expect(inspect().recovery).toBeUndefined();
      expect(handle.startTurn).toHaveBeenCalledTimes(blocked ? 2 : 1);
      expect(handle.startTurn.mock.calls[0][0]).toContain(
        "read-only access applies to this Agent only",
      );
      if (blocked)
        expect(await store.read(id, "delivery.md")).toBe("Cannot verify the selected checkout");
      else expect(await store.sharedDirectoryStatus(id)).toBe("missing");
    } finally {
      await runner.dispose();
    }
  },
);

test("GPT workflow isolates browser and daemon state beginning with implementation", async () => {
  const template = await gptWorkflowNodes();
  for (const id of ["verify", "review_evidence"]) {
    expect(findWorkflowNode(template, id)).toMatchObject({
      inputs: expect.arrayContaining(["changes.md"]),
    });
  }
  for (const id of ["implement", "verify", "final_regression"]) {
    const node = findWorkflowNode(template, id);
    if (node?.kind !== "agent-turn") throw new Error("Missing step " + id);
    for (const guard of ["mktemp -d", "TMPDIR", "E2E_PASEO_HOME", "--output", "归档或清理前"]) {
      expect(id === "verify" ? gptVerificationContract(node.prompt) : node.prompt).toContain(guard);
    }
  }
});

const completeCoverage = { cases: true, gestures: true, baseline: true, isolation: true };
const coverageEvidence = {
  cases: "All 17 removal cases passed in removal.json",
  gestures: "No UI changes",
  baseline: "No unresolved failures on the base revision",
  isolation: "Temporary home removed",
};

test.each([
  ["complete", {}, "reviews"],
  ["failed checks", { passed: false }, "triage"],
  [
    "missed tests",
    { passed: false, coverage: { ...completeCoverage, cases: false } },
    "coverage_repair",
  ],
  ["omitted coverage", { coverage: undefined }, "coverage_repair"],
  [
    "missing isolation",
    { coverage: { ...completeCoverage, isolation: undefined } },
    "coverage_repair",
  ],
  ["unsafe home", { coverage: { ...completeCoverage, isolation: false } }, "coverage_repair"],
  ["wrong target", { coverage: { ...completeCoverage, gestures: false } }, "coverage_repair"],
  [
    "missing gestures",
    { coverage: { ...completeCoverage, gestures: undefined } },
    "coverage_repair",
  ],
  [
    "unresolved baseline",
    { coverage: { ...completeCoverage, baseline: false } },
    "coverage_repair",
  ],
  [
    "baseline not checked",
    { coverage: { ...completeCoverage, baseline: undefined } },
    "coverage_repair",
  ],
  ["no evidence", { coverageEvidence: undefined }, "coverage_repair"],
  ["empty evidence", { coverageEvidence: {} }, "coverage_repair"],
  [
    "partial evidence",
    { coverageEvidence: { ...coverageEvidence, cases: undefined } },
    "coverage_repair",
  ],
  [
    "blank evidence",
    { coverageEvidence: { ...coverageEvidence, gestures: "  " } },
    "coverage_repair",
  ],
  [
    "flag as evidence",
    { coverageEvidence: { ...coverageEvidence, baseline: true } },
    "coverage_repair",
  ],
  ["failed without evidence", { passed: false, coverageEvidence: null }, "coverage_repair"],
] as const)(
  "GPT workflow routes verification from device review (%s)",
  async (_scenario, overrides, expected) => {
    const template = await gptWorkflowNodes();
    const gate = findWorkflowNode(template, "device_review");
    if (gate?.kind !== "condition") throw new Error("Missing device review");
    // Preserve the actual nested decisions, substituting only the first action on each path.
    function route(branch: WorkflowDefinition["nodes"]): WorkflowDefinition["nodes"] {
      const node = branch[0]!;
      if (node.kind === "condition")
        return [{ ...node, whenTrue: route(node.whenTrue), otherwise: route(node.otherwise) }];
      return [
        {
          kind: "agent-turn",
          id: node.id,
          label: node.label,
          agent: "worker",
          prompt: "Report branch",
        },
      ];
    }
    const { runner, nodes, handle, launch, inspect } = await retryFixture();
    const work = nodes[1]!;
    if (work.kind !== "agent-turn") throw new Error("Missing worker");
    work.outputs = ["device-acceptance.json", "checks.json"];
    nodes.push(...route([gate]));
    const report = {
      passed: true,
      coverage: completeCoverage,
      coverageEvidence,
      assignmentVerified: true,
      assignmentEvidence: "checked",
      sweep: { proof: "originals" },
      ...overrides,
    };
    handle.waitForFinish.mockImplementationOnce(async (_, turnId) => {
      await runner.writeArtifact(
        handle.id,
        "device-acceptance.json",
        JSON.stringify({ passed: true }),
        { turnId },
      );
      await runner.writeArtifact(handle.id, "checks.json", JSON.stringify(report), { turnId });
      return { status: "idle", lastMessage: "Checked" };
    });
    try {
      await launch();
      await expect.poll(() => inspect().status).toBe("done");
      expect(inspect().execution?.at(-1)?.nodeId).toBe(expected);
    } finally {
      await runner.dispose();
    }
  },
);

test("GPT delivery rechecks the approved coverage before selecting a publisher", async () => {
  const template = await gptWorkflowNodes();
  const before = findWorkflowNode(template, "verify_before_accept");
  const review = findWorkflowNode(template, "coverage_check");
  if (before?.kind !== "condition" || review?.kind !== "condition")
    throw new Error("Missing coverage gate");
  const [delivery] = before.whenTrue;
  expect(delivery?.id).toBe("coverage_before_delivery");
  if (delivery?.kind !== "condition") throw new Error("Missing delivery check");
  expect(delivery.condition).toEqual({
    ...review.condition,
    requiredText: review.condition.requiredText?.filter((key) => key !== "sweep.proof"),
  });
  expect(review.condition.requiredText).toContain("sweep.proof");
  expect(delivery.whenTrue[0]?.id).toBe("publish_choice");
  expect(delivery.otherwise).toEqual([]);
  expect(delivery.whenTrue[0]).toMatchObject({
    kind: "condition",
    whenTrue: [{ id: "accept", kind: "approval" }, { id: "publisher" }, { id: "push_fork" }],
  });
  const report = {
    passed: true,
    coverage: completeCoverage,
    coverageEvidence,
    assignmentEvidence: "confirmed",
  };
  await expectWorkflowGate(before, { ...report, coverageEvidence: undefined }, false);
  await expectWorkflowGate(
    delivery,
    { ...report, coverage: { ...completeCoverage, cases: false } },
    false,
  );
  await expectWorkflowGate(
    delivery,
    { ...report, coverageEvidence: { ...coverageEvidence, isolation: " " } },
    false,
  );
  await expectWorkflowGate(delivery, report, true);
});

test("GPT approval rejects corrected coverage evidence at the same version before publishing", async () => {
  const template = await gptWorkflowNodes();
  const accept = findWorkflowNode(template, "accept");
  if (accept?.kind !== "approval") throw new Error("Missing approval");
  const { runner, inspect, store, run, submit } = await reviewFixture([accept]);
  try {
    await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
    const report = { passed: true, version: "same", coverage: completeCoverage, coverageEvidence };
    const revisions: Record<string, string> = {};
    expect(accept.inputs).toEqual(
      expect.arrayContaining([
        "checks.json",
        "device-acceptance.json",
        "regression.json",
        "gate.json",
        "round.json",
        "changes.json",
      ]),
    );
    for (const name of accept.inputs ?? []) {
      revisions[name] = (
        await store.write(run.id, name, name === "checks.json" ? JSON.stringify(report) : "{}")
      ).revision;
    }
    const corrected = {
      ...report,
      coverageEvidence: { ...coverageEvidence, cases: "Corrected report path" },
    };
    await writeFile(
      path.join(inspect().sharedDirectory!, "checks.json"),
      JSON.stringify(corrected),
    );
    const answer = approved;
    await expect(submit("accept", answer, revisions)).rejects.toThrow("checks.json changed");
    expect(await store.list(run.id)).not.toContain("acceptance.json");
    expect(inspect().execution?.at(-1)?.status).toBe("waiting");
    revisions["checks.json"] = (await store.readVersioned(run.id, "checks.json")).revision;
    await submit("accept", answer, revisions);
    await expect.poll(() => inspect().status).toBe("done");
  } finally {
    await runner.dispose();
  }
});

test.each([
  ["passed", { passed: true, complete: true, sameVersion: true, isolation: true }, true],
  ["failed", { passed: false, complete: true, sameVersion: true, isolation: true }, false],
  ["skipped cases", { passed: true, complete: false, sameVersion: true, isolation: true }, false],
  ["stale version", { passed: true, complete: true, sameVersion: false, isolation: true }, false],
  ["missing isolation", { passed: true, complete: true, sameVersion: true }, false],
  ["unsafe cleanup", { passed: true, complete: true, sameVersion: true, isolation: false }, false],
  ["missing evidence", undefined, false],
] as const)(
  "GPT workflow requires final regression after CR and before delivery (%s)",
  async (_case, verdict, passed) => {
    const template = await gptWorkflowNodes();
    const cycle = findWorkflowNode(template, "cycle");
    const finish = findWorkflowNode(template, "finish");
    const regression = findWorkflowNode(template, "regression_cycle");
    const gate = findWorkflowNode(template, "regression_passed");
    const delivery = findWorkflowNode(template, "regression_before_accept");
    if (
      cycle?.kind !== "loop" ||
      finish?.kind !== "loop" ||
      regression?.kind !== "loop" ||
      gate?.kind !== "condition" ||
      delivery?.kind !== "condition"
    )
      throw new Error("Missing regression loop");
    expect(cycle.until).toEqual({ file: "gate.json", key: "passed", equals: true });
    expect(template.indexOf(finish)).toBe(template.indexOf(cycle) + 1);
    expect(finish.body[0]).toBe(regression);
    expect(regression.body[0]).toMatchObject({
      id: "final_regression",
      agent: "tester",
      outputs: ["regression.json", "audit-history.json"],
    });
    expect(regression.until).toEqual(gate.condition);
    expect(delivery.condition).toEqual(gate.condition);
    expect(findWorkflowNode(regression.body, "reviews")).toBeUndefined();
    expect(findWorkflowNode(regression.body, "regression_repair")).toMatchObject({
      agent: "tester",
      outputs: expect.arrayContaining(["changes.json"]),
    });
    expect(findWorkflowNode(regression.body, "regression_approval")).toBeUndefined();
    expect(findWorkflowNode(regression.body, "record_regression_scope")).toMatchObject({
      kind: "agent-turn",
      agent: "lead",
      inputs: expect.arrayContaining(["regression.json", "scope.md", "request.json"]),
      outputs: ["scope.md"],
    });
    await expectWorkflowGate(gate, { verdict }, false);
    await expectWorkflowGate(gate, { verdict, inventory: { proof: "checked" } }, passed);
  },
);

test("GPT stops on a blocked implementation before device review and waits for new evidence", async () => {
  const template = await gptWorkflowNodes();
  const cycle = findWorkflowNode(template, "cycle");
  if (cycle?.kind !== "loop") throw new Error("Missing cycle");
  const { runner, nodes, handle, launch, inspect, store, parent } = await retryFixture();
  nodes.pop();
  const calls: string[] = [];
  // Use the real routing and waiting nodes. Only model outputs are simulated.
  function fixture(branch: WorkflowDefinition["nodes"]): WorkflowDefinition["nodes"] {
    return branch.map((node) => {
      if (node.kind === "condition")
        return { ...node, whenTrue: fixture(node.whenTrue), otherwise: fixture(node.otherwise) };
      if (node.kind === "loop") return { ...node, body: fixture(node.body) };
      if (node.kind === "user-input") return { ...node, inputs: ["gate.json"] };
      if (node.kind === "parallel") return { ...node, branches: node.branches.map(fixture) };
      if (node.kind !== "agent-turn") throw new Error("Unexpected step " + node.id);
      return {
        ...node,
        agent: "worker",
        inputs: node.id === "record_recovery" ? ["cycle-recovery.txt"] : [],
        outputs: node.outputs,
      };
    });
  }
  const handoff = cycle.body[0];
  if (handoff.kind !== "condition") throw new Error("Missing handoff");
  const implement = findWorkflowNode(template, "implement")!;
  nodes.push({
    ...cycle,
    body: fixture([implement, ...cycle.body.slice(1)]),
  });
  handle.waitForFinish.mockImplementation(async (_, turnId) => {
    const step = inspect().execution!.at(-1)!;
    const node = findWorkflowNode(nodes, step.nodeId);
    if (node?.kind !== "agent-turn") throw new Error("Unexpected turn");
    calls.push(step.key);
    const report = {
      status: "blocked",
      recovery: { stop: true, ready: false, state: "external" },
      blocker: "scope",
      passed: false,
      done: true,
      scopeRequested: false,
    };
    for (const name of node.outputs ?? [])
      await runner.writeArtifact(handle.id, name, JSON.stringify(report), { turnId });
    return { status: "idle", lastMessage: "Recorded" };
  });
  try {
    const id = await launch();
    await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
    const key = "cycle:1/await_recovery:1/wait_cycle";
    expect((await store.load(id))?.run.execution?.at(-1)).toMatchObject({ key, status: "waiting" });
    expect(calls).toEqual(["cycle:1/implement", "cycle:1/verify", "cycle:1/resolve_blocker"]);
    const wait = findWorkflowNode(template, "wait_cycle");
    if (wait?.kind !== "user-input") throw new Error("Missing recovery input");
    const revisions: Record<string, string> = {};
    for (const file of ["gate.json"])
      revisions[file] = (await store.readVersioned(id, file)).revision;
    await runner.answer(parent.id, id, key, "Original cleanup receipt recovered", revisions);
    // The supplied lead did not resolve the blocker. Keep waiting without running implementation again.
    await expect
      .poll(() => inspect().execution?.at(-1))
      .toMatchObject({ key: "cycle:1/await_recovery:2/wait_cycle", status: "waiting" });
    expect(calls.slice(3)).toEqual(["cycle:1/await_recovery:1/record_recovery"]);
    expect(await store.read(id, wait.output)).toBe("Original cleanup receipt recovered");
  } finally {
    await runner.dispose();
  }
});

test.each(["failure", "blocked", "missing"] as const)(
  "final regression resumes in place after %s without reopening CR",
  async (mode) => {
    const template = await gptWorkflowNodes();
    const loop = findWorkflowNode(template, "regression_cycle");
    if (loop?.kind !== "loop") throw new Error("Missing regression cycle");
    const { runner, nodes, handle, launch, inspect, parent, store } = await retryFixture();
    const work = nodes.pop()!;
    if (work.kind !== "agent-turn") throw new Error("Missing worker");
    // Keep the production decisions and replace only model turns with recorded results.
    function fixture(branch: WorkflowDefinition["nodes"]): WorkflowDefinition["nodes"] {
      return branch.map((node) => {
        if (node.kind === "user-input") return { ...node, inputs: ["regression.json"] };
        if (node.kind === "condition")
          return { ...node, whenTrue: fixture(node.whenTrue), otherwise: fixture(node.otherwise) };
        if (node.kind === "agent-turn")
          return {
            ...node,
            agent: "worker",
            inputs: [],
            outputs: node.id === "final_regression" ? ["regression.json"] : [],
          };
        throw new Error("Unexpected step " + node.id);
      });
    }
    nodes.push({ ...loop, body: fixture(loop.body) });
    const calls: string[] = [];
    handle.waitForFinish.mockImplementation(async (_timeout, turnId) => {
      const id = inspect().execution!.at(-1)!.nodeId;
      calls.push(id);
      if (id === "final_regression") {
        const passed = calls.length > 1;
        const failureStatus = mode === "blocked" ? "blocked" : "failed";
        const verdict = {
          passed: passed || mode !== "failure",
          complete: passed,
          sameVersion: true,
          isolation: true,
        };
        await runner.writeArtifact(
          handle.id,
          "regression.json",
          JSON.stringify({
            status: passed ? "passed" : failureStatus,
            inventory: passed ? { proof: "checked" } : undefined,
            verdict,
          }),
          { turnId },
        );
      }
      return { status: "idle", lastMessage: "done" };
    });
    try {
      const id = await launch();
      if (mode === "blocked") {
        await expect.poll(() => inspect().execution?.at(-1)?.status).toBe("waiting");
        expect(calls).toEqual(["final_regression"]);
        const key = "regression_cycle:1/wait_regression";
        expect(inspect().execution?.at(-1)?.key).toBe(key);
        await runner.answer(parent.id, id, key, "Environment restored", {
          "regression.json": (await store.readVersioned(id, "regression.json")).revision,
        });
      }
      await expect.poll(() => inspect().status, { timeout: 5000 }).toBe("done");
      expect(calls).toEqual(
        mode === "blocked"
          ? ["final_regression", "record_regression_scope", "final_regression"]
          : ["final_regression", "regression_repair", "verify_repair", "final_regression"],
      );
    } finally {
      await runner.dispose();
    }
  },
);

test("unlimited loops restore beyond the former cap and require a step that can wait", async () => {
  const loop = {
    kind: "loop" as const,
    id: "cycle",
    label: "Continue",
    maxIterations: "unlimited" as const,
    onLimit: [],
    until: { file: approvalStep.output, key: "approved", equals: true },
    body: [approvalStep],
  };
  expect(() => workflowDefinition.parse({ version: 1, nodes: [{ ...loop, body: [] }] })).toThrow();
  const { runner, inspect, submit } = await reviewFixture(
    [loop],
    [
      {
        key: "cycle",
        nodeId: "cycle",
        kind: "loop",
        label: loop.label,
        status: "running",
        iteration: 101,
      },
    ],
  );
  try {
    await expect.poll(() => inspect().execution?.at(-1)?.key).toBe("cycle:101/ask");
    await submit("cycle:101/ask");
    await expect.poll(() => inspect().status).toBe("done");
  } finally {
    await runner.dispose();
  }
});

test.each(["simulation", "not_applicable", "failed", "missing"])(
  "GPT workflow automatically routes device evidence to review or repair (%s)",
  async (mode) => {
    const template = await gptWorkflowNodes();
    const gate = findWorkflowNode(template, "device_review");
    const verify = findWorkflowNode(template, "verify");
    const delivery = findWorkflowNode(template, "verify_before_accept");
    if (
      gate?.kind !== "condition" ||
      verify?.kind !== "agent-turn" ||
      delivery?.kind !== "condition"
    )
      throw new Error("Missing workflow checks");
    expect(verify.outputs).toContain(gate.condition.file);
    expect(gptVerificationContract(verify.prompt)).toContain(
      "node paseo-workflows/canvas-qa/simulate.mjs",
    );
    expect(findWorkflowNode(template, "device_accept")).toBeUndefined();
    expect(delivery.whenTrue[0]?.id).toBe("coverage_before_delivery");
    expect(gate.whenTrue[0]?.id).toBe("coverage_check");
    expect(gate.otherwise[0]).toMatchObject({
      kind: "agent-turn",
      id: "device_repair",
      outputs: ["next.md", "gate.json"],
    });
    const passed = mode === "simulation" || mode === "not_applicable";
    await expectWorkflowGate(
      gate,
      { mode, passed: mode === "missing" ? undefined : passed },
      passed,
    );
  },
);

test.each([
  "recovered",
  "disabled",
  "default review retry",
  "independent review retry",
  "repeated",
  "submitted",
  "canceled",
  "permission",
  "permanent",
  "storage",
])("post-run optimization retry (%s)", async (mode) => {
  const { runner, root, store, handle, create, inspect, launch } = await retryFixture();
  const proposal = { summary: "Checked once", lessons: [], scripts: [] };
  const apply = vi.spyOn(OptimizationStore.prototype, "applyProposal");
  if (mode === "storage") apply.mockRejectedValueOnce(new Error("network storage unavailable"));
  const review = vi.fn(async (id: string) => {
    if (mode === "submitted") await runner.workflowResult(id, proposal);
    if (mode === "canceled")
      return { status: "error", error: "The requested Agent turn was canceled." };
    if (mode === "permission") return { status: "error", error: "Permission denied" };
    if (mode === "permanent") return { status: "error", error: "model_not_found" };
    if (mode === "repeated" && review.mock.calls.length < 3) throw new Error("network error");
    if (mode !== "storage" && review.mock.calls.length === 1)
      return {
        status: "error",
        error:
          "stream disconnected before completion: Transport error: network error: error decoding response body",
      };
    return { status: "idle", lastMessage: JSON.stringify(proposal) };
  });
  create.mockResolvedValueOnce(handle).mockImplementation(async () => {
    const id = randomUUID();
    return {
      ...handle,
      id,
      cwd: root,
      run: () => review(id),
      closeSession: vi.fn(async () => {}),
    };
  });
  handle.waitForFinish.mockImplementation(async (_, turnId) => {
    if (handle.waitForFinish.mock.calls.length === 1)
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
    if (mode !== "recovered" || handle.waitForFinish.mock.calls.length > 1)
      await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
    return { status: "idle", lastMessage: "Finished" };
  });
  try {
    const id = await launch({
      autoOptimize: true,
      ...(mode === "independent review retry" ? { autoRetry: false, autoOptimizeRetry: true } : {}),
      ...(mode === "disabled" ? { autoRetry: true, autoOptimizeRetry: false } : {}),
    });
    const retried = [
      "recovered",
      "repeated",
      "default review retry",
      "independent review retry",
    ].includes(mode);
    const success = retried || mode === "submitted";
    await expect
      .poll(async () => (await store.load(id))?.run.optimization?.status, { timeout: 5000 })
      .toBe(success ? "done" : "failed");
    await expect.poll(() => inspect().status).toBe("done");
    expect(review).toHaveBeenCalledTimes(mode === "repeated" ? 3 : 1 + Number(retried));
    const optimizerConfig = expect.objectContaining({
      cwd: await realpath(root),
      labels: expect.objectContaining({ "agent-orchestration/role": "optimizer" }),
      config: expect.objectContaining({
        options: expect.objectContaining({ sandbox_mode: "workspace-write", plan_mode: false }),
      }),
    });
    expect(create.mock.calls.slice(1)).toEqual(review.mock.calls.map(() => [optimizerConfig]));
    expect(handle.startTurn).toHaveBeenCalledTimes(mode === "recovered" ? 2 : 1);
    if (mode === "recovered") expect(inspect().autoRetry).toBe("used");
    if (mode === "independent review retry") expect(inspect().autoRetry).toBe("disabled");
    if (mode === "default review retry" || mode === "disabled")
      expect(inspect().autoRetry).toBe("enabled");
    expect(inspect().autoOptimizeRetry).toBe(mode !== "disabled");
    const saved = (await store.load(id))!.run.optimization!;
    expect(saved.status).toBe(success ? "done" : "failed");
    expect(Boolean(saved.retried)).toBe(retried);
    if (retried) expect(saved.retryCount).toBe(review.mock.calls.length - 1);
    expect(apply).toHaveBeenCalledTimes(success || mode === "storage" ? 1 : 0);
    if (success) expect(saved.revision).toBe(1);
    expect(await store.read(id, "kept.md")).toBe("first");
  } finally {
    apply.mockRestore();
    await runner.dispose();
  }
});

test("review backoff doubles after transient failures and cancellation blocks dispatch", async () => {
  const { runner, root, parent, handle, create, inspect, launch } = await retryFixture();
  const actual =
    await vi.importActual<typeof import("node:timers/promises")>("node:timers/promises");
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  const backoffs: Array<{ milliseconds: number; advance(): void }> = [];
  const timers = vi.mocked(delay).mockImplementation((milliseconds, value, options) => {
    const signal = options?.signal;
    if (!signal || !milliseconds || milliseconds < 500 || milliseconds > 2000)
      return actual.setTimeout(milliseconds, value, options);
    const wait = Promise.withResolvers<typeof value>();
    const abort = () => wait.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    backoffs.push({ milliseconds, advance: () => wait.resolve(value) });
    return wait.promise.finally(() => signal.removeEventListener("abort", abort));
  });
  const review = vi.fn().mockResolvedValue({ status: "error", error: "Provider network error" });
  create.mockResolvedValueOnce(handle).mockImplementation(async () => ({
    ...handle,
    id: randomUUID(),
    cwd: root,
    run: review,
    closeSession: vi.fn(async () => {}),
  }));
  handle.waitForFinish.mockImplementation(async (_, turnId) => {
    await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
    await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
    return { status: "idle", lastMessage: "Finished" };
  });
  try {
    const id = await launch({ autoOptimize: true, autoRetry: false, autoOptimizeRetry: true });
    for (const [index, milliseconds] of [500, 1000, 2000].entries()) {
      await expect.poll(() => backoffs.length).toBe(index + 1);
      expect(backoffs[index].milliseconds).toBe(milliseconds);
      expect(review).toHaveBeenCalledTimes(index + 1);
      expect(inspect().optimization).toMatchObject({
        attempt: index + 1,
        nextRetryAt: Date.now() + milliseconds,
        latestError: "Provider network error",
      });
      if (index < 2) {
        clock.mockReturnValue(Date.now() + milliseconds);
        backoffs[index].advance();
      }
    }
    await runner.cancel(parent.id, id);
    expect(inspect().optimization?.status).toBe("canceled");
    expect(inspect().optimization?.nextRetryAt).toBeUndefined();
    expect(review).toHaveBeenCalledTimes(3);
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    await runner.dispose();
    timers.mockRestore();
    clock.mockRestore();
  }
});

test.each(["approve", "rerun"] as const)(
  "legacy Python review retry honors an explicit opt-out on %s",
  async (mode) => {
    const { runner, root, parent, paseo, create, handle, coordinator, inspect } =
      await retryFixture();
    Object.assign(coordinator, {
      send: async () => {},
      timeline: { refetch: async () => ({ entries: [] }) },
    });
    const review = vi.fn().mockResolvedValue({ status: "error", error: "model_not_found" });
    create.mockImplementation(async () => ({
      ...handle,
      id: randomUUID(),
      cwd: root,
      run: review,
      closeSession: vi.fn(async () => {}),
    }));
    try {
      await runner.launch(
        parent.id,
        { mode: "workflow", request: "Review", script: "pass\n", forceReview: true },
        paseo,
      );
      const draft = inspect();
      const legacy = { autoOptimize: true, autoRetry: false };
      if (mode === "rerun") {
        await runner.approve(parent.id, draft.id, draft.digest, {
          autoOptimize: true,
          autoOptimizeRetry: true,
        });
        await expect
          .poll(() => {
            const run = inspect();
            return run.optimization?.status ?? run.error;
          })
          .toBe("failed");
        expect(inspect().autoOptimizeRetry).toBe(true);
        review.mockClear();
        review.mockResolvedValueOnce({ status: "error", error: "network error" });
        await runner.rerunWorkflow(parent.id, draft.id, paseo, legacy);
      } else {
        review.mockResolvedValueOnce({ status: "error", error: "network error" });
        await runner.approve(parent.id, draft.id, draft.digest, legacy);
      }
      await expect
        .poll(() => {
          const run = inspect();
          return run.optimization?.status ?? run.error;
        })
        .toBe("failed");
      expect(inspect().autoOptimizeRetry).toBe(false);
      expect(review).toHaveBeenCalledTimes(1);
      expect(inspect().optimization?.nextRetryAt).toBeUndefined();
    } finally {
      await runner.dispose();
    }
  },
);

test.each(
  ["approve", "rerun"].flatMap((mode) =>
    ["legacy", "independent", "omitted"].map((choice) => [mode, choice] as const),
  ),
)("structured review retry resolves options on %s (%s)", async (mode, choice) => {
  const { runner, root, parent, paseo, create, handle, coordinator, inspect } =
    await retryFixture();
  Object.assign(coordinator, {
    send: async () => {},
    timeline: { refetch: async () => ({ entries: [] }) },
  });
  const review = vi.fn().mockResolvedValue({ status: "error", error: "model_not_found" });
  create.mockImplementation(async () => ({
    ...handle,
    id: randomUUID(),
    cwd: root,
    run: review,
    closeSession: vi.fn(async () => {}),
  }));
  try {
    await runner.launch(
      parent.id,
      {
        mode: "workflow",
        request: "Review",
        script: workflowSource({ version: 1, nodes: [] }),
        forceReview: true,
      },
      paseo,
    );
    const draft = inspect();
    const enabled = choice !== "legacy";
    const options = {
      autoOptimize: true,
      ...(choice === "omitted" ? {} : { autoRetry: false }),
      ...(choice === "independent" ? { autoOptimizeRetry: true } : {}),
    };
    if (mode === "rerun") {
      await runner.approve(parent.id, draft.id, draft.digest, {
        autoOptimize: true,
        autoOptimizeRetry: true,
      });
      await expect
        .poll(() => {
          const run = inspect();
          return run.optimization?.status ?? run.error;
        })
        .toBe("failed");
      expect(inspect().autoOptimizeRetry).toBe(true);
      review.mockClear();
      review.mockResolvedValueOnce({ status: "error", error: "network error" });
      await runner.rerunWorkflow(parent.id, draft.id, paseo, options);
    } else {
      review.mockResolvedValueOnce({ status: "error", error: "network error" });
      await runner.approve(parent.id, draft.id, draft.digest, options);
    }
    await expect
      .poll(() => {
        const run = inspect();
        return run.optimization?.status ?? run.error;
      })
      .toBe("failed");
    expect(inspect().autoOptimizeRetry).toBe(enabled);
    expect(review).toHaveBeenCalledTimes(enabled ? 2 : 1);
    expect(inspect().optimization?.nextRetryAt).toBeUndefined();
  } finally {
    await runner.dispose();
  }
});

test.each([
  "concurrent",
  "interrupted",
  "moved",
  "missing target",
  "missing materials",
  "edited materials",
  "replaced materials",
  "legacy materials",
  "edited after reservation",
  "edited after dispatch",
  "missing snapshot",
] as const)("only the failed review is eligible for a manual retry (%s)", async (mode) => {
  const {
    runner,
    root,
    store,
    parent,
    paseo,
    handle,
    coordinator,
    create,
    nodes,
    inspect,
    launch,
  } = await retryFixture();
  nodes.push(cleanup);
  const proposal = { summary: "Review finished", lessons: [], scripts: [] };
  const dispatched = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const review = vi
    .fn()
    .mockResolvedValueOnce({ status: "error", error: "model_not_found" })
    .mockImplementation(async () => {
      if (mode === "edited after dispatch") {
        dispatched.resolve();
        await release.promise;
      }
      return { status: "idle", lastMessage: JSON.stringify(proposal) };
    });
  create.mockResolvedValueOnce(handle).mockImplementation(async () => ({
    ...handle,
    id: randomUUID(),
    cwd: root,
    run: review,
    closeSession: vi.fn(async () => {}),
  }));
  handle.waitForFinish.mockImplementation(async (_, turnId) => {
    await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
    await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
    return { status: "idle", lastMessage: "Finished" };
  });
  const restored = new Orchestration(root);
  try {
    const id = await launch({ autoOptimize: true });
    await expect
      .poll(() => {
        const run = inspect();
        return run.optimization?.status ?? run.error;
      })
      .toBe("failed");
    const execution = structuredClone(inspect().execution);
    const needsRestore = ["interrupted", "missing target", "legacy materials"].includes(mode);
    if (needsRestore) {
      await runner.dispose();
      const saved = (await store.load(id))!.run;
      if (mode === "interrupted") saved.optimization!.status = "running";
      else if (mode === "missing target") saved.target = undefined;
      else
        saved.optimization = {
          status: "failed",
          workflowKey: saved.optimization!.workflowKey,
        };
      await store.save(parent.id, saved);
      await restored.restore(paseo);
    }
    const active = needsRestore ? restored : runner;
    const current = () => active.inspect(parent.id)!;
    if (mode === "moved") parent.cwd = await directory();
    if (mode === "missing materials") await rm(path.join(inspect().sharedDirectory!, "kept.md"));
    if (mode === "edited materials") {
      const original = await runner.readVersionedArtifact(parent.id, "kept.md", id);
      await runner.writeVersionedArtifact(parent.id, "kept.md", "changed", id, original.revision);
    }
    if (mode === "replaced materials") {
      const file = path.join(inspect().sharedDirectory!, "kept.md");
      await writeFile(file + ".swap", "first");
      await rename(file + ".swap", file);
    }
    if (mode === "missing snapshot") await rm(path.join(root, "runs", id, "run.json"));
    if (["concurrent", "interrupted"].includes(mode)) {
      await Promise.all([
        active.retryOptimization(parent.id, id),
        active.retryOptimization(parent.id, id),
      ]);
      await expect.poll(() => current().optimization?.status).toBe("done");
      expect(current().optimization?.revision).toBe(1);
      expect(review).toHaveBeenCalledTimes(2);
    } else if (["edited after reservation", "edited after dispatch"].includes(mode)) {
      if (mode === "edited after reservation") {
        create.mockImplementationOnce(async () => {
          await store.write(id, "kept.md", "changed");
          return {
            ...handle,
            id: randomUUID(),
            cwd: root,
            run: review,
            closeSession: vi.fn(async () => {}),
          };
        });
      }
      await active.retryOptimization(parent.id, id);
      if (mode === "edited after dispatch") {
        await dispatched.promise;
        await store.write(id, "kept.md", "changed");
        release.resolve();
      }
      await expect.poll(() => current().optimization?.status).toBe("failed");
      expect(current().optimization?.error).toMatch(/changed.*kept\.md/i);
      expect(review).toHaveBeenCalledTimes(mode === "edited after dispatch" ? 2 : 1);
      expect(
        await new OptimizationStore(root).load(current().optimization!.workflowKey),
      ).toBeUndefined();
    } else {
      const reason = {
        moved: /target changed/i,
        "missing target": /target is missing/i,
        "missing materials": /kept\.md/,
        "missing snapshot": /snapshot/i,
        "edited materials": /changed.*kept\.md/i,
        "replaced materials": /changed.*kept\.md/i,
        "legacy materials": /material.*snapshot/i,
      } as Partial<Record<typeof mode, RegExp>>;
      const expected = reason[mode];
      if (!expected) throw new Error("Fixture has no expected rejection");
      await expect(active.retryOptimization(parent.id, id)).rejects.toThrow(expected);
      expect(current().optimization?.status).toBe("failed");
      expect(review).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(2);
    }
    expect(current().execution).toEqual(execution);
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
    expect(coordinator.startTurn).not.toHaveBeenCalled();
    expect(await store.read(id, "missing.md")).toBe("second");
  } finally {
    release.resolve();
    await restored.dispose();
    await runner.dispose();
  }
});

test.each([
  ...["Python", "structured"].flatMap((kind) =>
    ["intact", "replaced", "legacy"].map((scenario) => [kind, scenario] as const),
  ),
  ["Python", "first dispatch"] as const,
])("a pending %s review resumes from the completion snapshot (%s)", async (kind, scenario) => {
  const { runner, store, root, parent, paseo, coordinator, handle, create, nodes, inspect } =
    await retryFixture();
  Object.assign(coordinator, {
    send: async () => {},
    timeline: { refetch: async () => ({ entries: [] }) },
  });
  const proposal = { summary: "Review complete", lessons: [], scripts: [] };
  const review = vi.fn(async () => ({ status: "idle", lastMessage: JSON.stringify(proposal) }));
  if (kind === "structured") {
    create.mockResolvedValueOnce(handle);
    handle.waitForFinish.mockImplementation(async (_, turnId) => {
      await runner.writeArtifact(handle.id, "kept.md", "first", { turnId });
      await runner.writeArtifact(handle.id, "missing.md", "second", { turnId });
      return { status: "idle", lastMessage: "Main task finished" };
    });
  }
  create.mockImplementation(async () => ({ ...handle, id: randomUUID(), cwd: root, run: review }));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const lookup = OptimizationStore.prototype.reviewState;
  const checkpoint = vi
    .spyOn(OptimizationStore.prototype, "reviewState")
    .mockImplementationOnce(async function (this: OptimizationStore, ...args) {
      entered.resolve();
      await release.promise;
      return lookup.apply(this, args);
    });
  const restored = new Orchestration(root);
  const observing = new AbortController();
  const failed = Promise.withResolvers<never>();
  runner.observe(
    parent.id,
    (run) => {
      if (run?.status === "failed" || run?.optimization?.status === "failed")
        failed.reject(new Error(run.error ?? run.optimization?.error));
    },
    observing.signal,
  );
  try {
    const script =
      kind === "Python"
        ? "from pathlib import Path\n(Path(WORKFLOW_SHARED_DIR) / 'large.txt').write_bytes(b'x' * 1200000)\n"
        : workflowSource({ version: 1, nodes });
    await runner.launch(
      parent.id,
      { mode: "workflow", request: "Review", script, forceReview: true },
      paseo,
    );
    const { id, digest } = inspect();
    await runner.approve(parent.id, id, digest, { autoOptimize: true });
    // Either the first dispatch boundary or a terminal failure must be observable.
    await Promise.race([entered.promise, failed.promise]);
    observing.abort();
    const completed = (await store.load(id))!.run;
    expect(completed.status).toBe("done");
    expect(completed.optimization?.status).toBe("pending");
    expect(completed.optimization?.materialVersions).toEqual(
      kind === "Python"
        ? { "large.txt": expect.any(String) }
        : { "kept.md": expect.any(String), "missing.md": expect.any(String) },
    );
    if (kind === "Python") {
      await expect(store.read(id, "large.txt")).rejects.toThrow(/under 1 MB/);
    }
    if (scenario === "first dispatch") {
      release.resolve();
      await expect.poll(() => inspect().optimization?.status).toBe("done");
      expect(review).toHaveBeenCalledTimes(1);
      return;
    }
    const stopping = runner.dispose();
    release.resolve();
    await stopping;
    expect(review).not.toHaveBeenCalled();
    if (scenario === "legacy") {
      delete completed.optimization!.materialVersions;
      await store.save(parent.id, completed);
    }
    await restored.restore(paseo);
    if (scenario === "replaced") {
      const name = kind === "Python" ? "large.txt" : "kept.md";
      const replacement = path.join(completed.sharedDirectory!, name + ".swap");
      await writeFile(replacement, kind === "Python" ? Buffer.alloc(1_200_000, "y") : "first");
      await rename(replacement, path.join(completed.sharedDirectory!, name));
      await expect(restored.retryOptimization(parent.id, id)).rejects.toThrow(/changed/i);
    } else if (scenario === "legacy") {
      await expect(restored.retryOptimization(parent.id, id)).rejects.toThrow(/snapshot/i);
    } else {
      await Promise.all([
        restored.retryOptimization(parent.id, id),
        restored.retryOptimization(parent.id, id),
      ]);
      await expect.poll(() => restored.inspect(parent.id)?.optimization?.status).toBe("done");
      expect(review).toHaveBeenCalledTimes(1);
      expect(restored.inspect(parent.id)?.execution).toEqual(completed.execution);
    }
    if (scenario !== "intact") expect(review).not.toHaveBeenCalled();
    expect(handle.startTurn).toHaveBeenCalledTimes(kind === "Python" ? 0 : 1);
    expect(coordinator.startTurn).not.toHaveBeenCalled();
  } finally {
    observing.abort();
    release.resolve();
    checkpoint.mockRestore();
    await restored.dispose();
    await runner.dispose();
  }
});

test.each(["cancel", "edit", "replace", "target", "snapshot", "normal", "late cancel"] as const)(
  "a staged review respects its commit boundary (%s)",
  async (scenario) => {
    const { runner, store, root, parent, paseo, coordinator, handle, create, inspect } =
      await retryFixture();
    Object.assign(coordinator, {
      send: async () => {},
      timeline: { refetch: async () => ({ entries: [] }) },
    });
    const source =
      "from pathlib import Path\n(Path(WORKFLOW_SHARED_DIR) / 'material.txt').write_text('original')\n";
    await writeFile(path.join(root, "flow.py"), source);
    const cache = new OptimizationStore(root);
    const key = await resolveWorkflowKey({ workspace: root, path: "flow.py" });
    const helper = {
      id: "helper",
      filename: "helper.py",
      description: "Check",
      usage: "Run check",
      status: "verified" as const,
      evidence: "Fixture evidence",
      content: "print('original')\n",
    };
    const old = await cache.applyProposal(
      key,
      { runId: "old" },
      { summary: "Old", lessons: [], scripts: [helper] },
    );
    const review = vi.fn(async () => ({
      status: "idle",
      lastMessage: JSON.stringify({
        summary: "New",
        lessons: [],
        scripts: [{ ...helper, content: "print('new')\n" }],
      }),
    }));
    create.mockImplementation(async () => ({
      ...handle,
      id: randomUUID(),
      cwd: root,
      run: review,
      closeSession: vi.fn(async () => {}),
    }));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { rename: actualRename } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const gate = path.join(
      cache.directory(key),
      ...(scenario === "late cancel" ? ["record.json"] : ["revisions", "2.json"]),
    );
    const renameGate = vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(to) !== gate) return actualRename(from, to);
      if (scenario !== "late cancel") await actualRename(from, to);
      entered.resolve();
      await release.promise;
      if (scenario === "late cancel") await actualRename(from, to);
    });
    const observing = new AbortController();
    const terminal = Promise.withResolvers<Run>();
    try {
      await runner.openWorkflow(parent.id, { kind: "file", path: "flow.py" }, undefined, paseo);
      const { id, digest } = inspect();
      runner.observe(
        parent.id,
        (run) => {
          if (run?.id === id && /^(done|canceled|failed)$/.test(run.optimization?.status ?? ""))
            terminal.resolve(structuredClone(run));
        },
        observing.signal,
      );
      await runner.approve(parent.id, id, digest, { autoOptimize: true });
      await Promise.race([
        entered.promise,
        terminal.promise.then(() => {
          throw new Error(inspect().optimization?.error ?? "Review stopped before staging");
        }),
      ]);
      const material = path.join(inspect().sharedDirectory!, "material.txt");
      let cancellation: Promise<void> | undefined;
      if (scenario === "cancel" || scenario === "late cancel")
        cancellation = runner.cancel(parent.id, id);
      if (scenario === "edit") await writeFile(material, "changed");
      if (scenario === "replace") {
        await writeFile(material + ".swap", "original");
        await actualRename(material + ".swap", material);
      }
      if (scenario === "target") parent.cwd = await directory();
      if (scenario === "snapshot") {
        const saved = (await store.load(id))!.run;
        await store.save(parent.id, { ...saved, script: "pass\n" });
      }
      release.resolve();
      await cancellation;
      const outcome = (await terminal.promise).optimization!;
      const reopened = new OptimizationStore(root);
      const committed = scenario === "normal" || scenario === "late cancel";
      const uncommittedStatus = scenario === "cancel" ? "canceled" : "failed";
      expect(outcome.status).toBe(committed ? "done" : uncommittedStatus);
      if (committed) {
        expect((await reopened.load(key))?.runRevisions).toEqual({ old: 1, [id]: 2 });
        expect((await reopened.reviewState(key, id)).committed?.record.revision).toBe(2);
        expect((await readdir(root)).filter((name) => name.startsWith("flow-v"))).toEqual([
          "flow-v1",
        ]);
      } else {
        expect(await reopened.load(key)).toEqual(old.record);
        expect(await reopened.readScript(key, helper.filename)).toBe(helper.content);
        expect((await reopened.reviewState(key, id)).committed).toBeUndefined();
        expect((await readdir(root)).filter((name) => name.startsWith("flow-v"))).toEqual([]);
        const reason = {
          target: /workspace|directory/i,
          snapshot: /snapshot/i,
          edit: /changed.*material.txt/i,
          replace: /changed.*material.txt/i,
        };
        if (
          scenario === "edit" ||
          scenario === "replace" ||
          scenario === "target" ||
          scenario === "snapshot"
        )
          expect(outcome.error).toMatch(reason[scenario]);
      }
      expect(review).toHaveBeenCalledTimes(1);
      expect(handle.startTurn).not.toHaveBeenCalled();
      expect(coordinator.startTurn).not.toHaveBeenCalled();
    } finally {
      observing.abort();
      release.resolve();
      renameGate.mockRestore();
      await runner.dispose();
    }
  },
);

test.each(["empty", "legacy", "flat revision"] as const)(
  "Python rerun reads the selected cached helper after starting with %s storage",
  async (layout) => {
    const { runner, root, parent, paseo, coordinator, handle, create, inspect } =
      await retryFixture();
    Object.assign(coordinator, {
      send: async () => {},
      timeline: { refetch: async () => ({ entries: [] }) },
    });
    const expected = layout === "empty" ? "empty" : "legacy";
    const source = [
      "from pathlib import Path",
      "helper = Path(WORKFLOW_OPTIMIZATION_DIR, 'scripts', 'helper.py') if WORKFLOW_OPTIMIZATION_DIR else None",
      "log(helper.read_text().strip() if helper else 'empty')",
      "",
    ].join("\n");
    const helper = {
      id: "helper",
      filename: "helper.py",
      description: "Fixture helper",
      usage: "Read helper",
      content: "new\n",
    };
    const proposal = { summary: "Review", lessons: [], scripts: [helper] };
    const review = vi.fn(async () => ({ status: "idle", lastMessage: JSON.stringify(proposal) }));
    create.mockImplementation(async () => ({
      ...handle,
      id: randomUUID(),
      cwd: root,
      run: review,
      closeSession: vi.fn(async () => {}),
    }));
    try {
      await runner.launch(
        parent.id,
        { mode: "workflow", request: "Read cached helper", script: source, forceReview: true },
        paseo,
      );
      const first = inspect();
      if (layout !== "empty") {
        const cache = new OptimizationStore(root);
        const key = await resolveWorkflowKey({ workspace: root, digest: first.digest });
        const { record } = await cache.applyProposal(
          key,
          { runId: "old" },
          { ...proposal, scripts: [{ ...helper, content: "legacy\n" }] },
        );
        if (layout === "legacy") {
          await rename(cache.scriptsDirectory(key, record), cache.scriptsDirectory(key));
          delete record.revisionScripts;
        } else {
          const scripts = cache.scriptsDirectory(key, record);
          await rename(
            path.join(scripts, helper.filename),
            path.join(path.dirname(scripts), helper.filename),
          );
          await rm(scripts, { recursive: true });
          record.revisionScripts = true;
        }
        await writeFile(path.join(cache.directory(key), "record.json"), JSON.stringify(record));
      }
      await runner.approve(parent.id, first.id, first.digest, { autoOptimize: true });
      await expect.poll(() => inspect().optimization?.status ?? inspect().status).toBe("done");
      expect(inspect().summary).toBe(expected);
      expect(inspect().optimization?.version).toBeUndefined();
      await runner.rerunWorkflow(parent.id, first.id, paseo);
      await expect
        .poll(() => (inspect().optimization?.status === "done" ? "done" : inspect().error))
        .toBe("done");
      expect(inspect().summary).toBe("new");
      expect(review).toHaveBeenCalledTimes(2);
    } finally {
      await runner.dispose();
    }
  },
);

test("the review write queue reserves a run ID across store instances", async () => {
  const root = await directory();
  const left = new OptimizationStore(root);
  const right = new OptimizationStore(root);
  const key = "a".repeat(64);
  const proposal = { summary: "Review", lessons: [], scripts: [] };
  const results = await Promise.allSettled([
    left.applyProposal(key, { runId: "same" }, proposal),
    right.applyProposal(key, { runId: "same" }, proposal),
  ]);
  expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(await right.load(key)).toMatchObject({ revision: 1, runRevisions: { same: 1 } });
});

test.each(["overwrite", "rename"] as const)(
  "an interrupted helper %s preserves the committed revision",
  async (operation) => {
    for (const failureName of ["2.json", "record.json"]) {
      const root = await directory();
      const cache = new OptimizationStore(root);
      const key = "a".repeat(64);
      const helper = {
        id: "helper",
        filename: "helper.py",
        description: "Check",
        usage: "Run it",
        status: "verified" as const,
        evidence: "Fixture verified the helper.",
        content: "print(1)\n",
      };
      const proposal = { summary: "Old", lessons: [], scripts: [helper] };
      const old = await cache.applyProposal(key, { runId: "old" }, proposal);
      if (failureName === "2.json") {
        // Reopen an equivalent record from before helpers were stored by revision.
        await rename(cache.scriptsDirectory(key, old.record), cache.scriptsDirectory(key));
        delete old.record.revisionScripts;
        await writeFile(path.join(cache.directory(key), "record.json"), JSON.stringify(old.record));
        await writeFile(
          path.join(cache.directory(key), "revisions", "1.json"),
          JSON.stringify(old.record),
        );
      }
      const next = {
        ...proposal,
        scripts: [
          {
            ...helper,
            filename: operation === "rename" ? "renamed.py" : helper.filename,
            content: "print(2)\n",
          },
        ],
      };
      const { rename: actualRename } =
        await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      const fault = vi.mocked(rename).mockImplementation(async (from, to) => {
        if (path.basename(String(to)) === failureName)
          throw new Error("Injected optimization write failure");
        return actualRename(from, to);
      });
      try {
        await expect(cache.applyProposal(key, { runId: "next" }, next)).rejects.toThrow(
          "Injected optimization write failure",
        );
      } finally {
        fault.mockRestore();
      }
      const reopened = new OptimizationStore(root);
      expect((await reopened.reviewState(key, "old")).committed?.record).toEqual(old.record);
      expect(await reopened.readScript(key, helper.filename)).toBe(helper.content);
      const workspace = await realpath(await directory());
      const source = "pass\n";
      await writeFile(path.join(workspace, "flow.py"), source);
      const publish = () =>
        publishWorkflowVersion({
          workspace,
          sourcePath: "flow.py",
          source,
          after: old.record,
          reuseExisting: true,
          readScript: (filename) => reopened.readScript(key, filename, old.record),
          verifyTarget: async () => {},
          signal: new AbortController().signal,
        });
      const version = await publish();
      expect(version).toBeDefined();
      expect(
        await readFile(path.join(workspace, "flow-v1", "scripts", helper.filename), "utf8"),
      ).toBe(helper.content);
      expect(await publish()).toEqual(version);
      const fresh = await reopened.applyProposal(key, { runId: "next" }, next);
      expect(fresh.record.revision).toBe(2);
      await expect(reopened.applyProposal(key, { runId: "next" }, next)).rejects.toThrow(
        /already been committed/,
      );
    }
  },
);

test.each(["trimmed", "legacy trimmed", "summary only", "reusable change"] as const)(
  "a committed review survives a missing run receipt (%s)",
  async (mode) => {
    const { runner, root, parent, paseo, handle, coordinator, create, store, inspect } =
      await retryFixture();
    Object.assign(coordinator, {
      send: async () => {},
      timeline: { refetch: async () => ({ entries: [] }) },
    });
    const name = "review.py";
    const source = "pass\n";
    const cache = new OptimizationStore(root);
    const key = await resolveWorkflowKey({ workspace: root, path: name });
    const lesson = {
      id: "validate",
      title: "Validate",
      guidance: "Check input format.",
      status: "verified" as const,
      evidence: "Observed in the fixture.",
    };
    await writeFile(path.join(root, name), source);
    await cache.applyProposal(
      key,
      { runId: "previous" },
      {
        summary: "Prior review",
        lessons: mode === "summary only" ? [lesson] : [],
        scripts: [],
      },
    );
    const review = vi.fn(async () => ({
      status: "idle",
      lastMessage: JSON.stringify({
        summary: "New summary",
        lessons: mode === "summary only" ? [] : [lesson],
        scripts: [],
      }),
    }));
    create.mockImplementation(async () => ({
      ...handle,
      id: randomUUID(),
      cwd: root,
      run: review,
      closeSession: vi.fn(async () => {}),
    }));
    const restored = new Orchestration(root);
    try {
      await runner.openWorkflow(parent.id, { kind: "file", path: name }, undefined, paseo);
      const draft = inspect();
      const save = WorkflowStore.prototype.save;
      const fault = vi.spyOn(WorkflowStore.prototype, "save").mockImplementation(function (
        owner,
        run,
        ...args
      ) {
        if (run.id === draft.id && run.optimization?.status === "done")
          return Promise.reject(new Error("Run receipt was not written"));
        return save.call(this, owner, run, ...args);
      });
      try {
        await runner.approve(parent.id, draft.id, draft.digest, { autoOptimize: true });
        await expect
          .poll(() => {
            const run = inspect();
            return run.optimization?.status ?? run.error;
          })
          .toBe("failed");
      } finally {
        fault.mockRestore();
      }
      await runner.dispose();
      const saved = (await store.load(draft.id))!.run;
      saved.optimization!.status = "running";
      await store.save(parent.id, saved);
      if (mode === "trimmed" || mode === "legacy trimmed") {
        for (let i = 0; i < 31; i++) {
          await cache.applyProposal(
            key,
            { runId: "later-" + i },
            {
              summary: "Later review " + i,
              lessons: [],
              scripts: [],
            },
          );
        }
        expect((await cache.load(key))!.history.some((entry) => entry.runId === draft.id)).toBe(
          false,
        );
      }
      if (mode === "legacy trimmed") {
        const file = path.join(cache.directory(key), "record.json");
        const legacy = JSON.parse(await readFile(file, "utf8"));
        delete legacy.runRevisions;
        await writeFile(file, JSON.stringify(legacy));
      }
      const revision = (await cache.load(key))!.revision;
      const dirs = (await readdir(root)).filter((entry) => entry.startsWith("review-v"));
      expect(dirs).toHaveLength(mode === "summary only" ? 0 : 1);
      await restored.restore(paseo);
      const apply = vi.spyOn(OptimizationStore.prototype, "applyProposal");
      try {
        await Promise.all([
          restored.retryOptimization(parent.id, draft.id),
          restored.retryOptimization(parent.id, draft.id),
        ]);
        const current = () => restored.inspect(parent.id)!;
        await expect.poll(() => current().status).toBe("done");
        if (mode === "trimmed" || mode === "legacy trimmed")
          expect(current().optimization?.error).toContain("newer optimization revision");
        else expect(current().optimization?.status).toBe("done");
        expect(current().optimization?.versionError).toBeUndefined();
        expect(await cache.load(key)).toMatchObject({
          revision,
          lessons: [expect.objectContaining(lesson)],
        });
        expect((await readdir(root)).filter((entry) => entry.startsWith("review-v"))).toEqual(dirs);
        expect(review).toHaveBeenCalledTimes(1);
        expect(apply).not.toHaveBeenCalled();
        expect(current().execution).toEqual(saved.execution);
      } finally {
        apply.mockRestore();
      }
    } finally {
      await restored.dispose();
      await runner.dispose();
    }
  },
);

test.each([
  "before replacement",
  "successful replacement",
  "failed replacement",
  "retry after failure",
  "unverifiable Python",
] as const)(
  "a restored review coordinates publication cancellation during %s",
  async (scenario) => {
    const { runner, root, parent, paseo, handle, coordinator, create, store, inspect } =
      await retryFixture();
    Object.assign(coordinator, {
      send: async () => {},
      timeline: { refetch: async () => ({ entries: [] }) },
    });
    const filename = "review.py";
    const python = scenario === "unverifiable Python";
    const source = python ? "pass\n" : workflowSource({ version: 1, nodes: [end] });
    const revisedSource = python
      ? source + 'log("Changed Python entry")\n'
      : workflowSource({ version: 1, nodes: [{ ...end, label: "Review output saved" }] });
    await writeFile(path.join(root, filename), source);
    await runner.openWorkflow(parent.id, { kind: "file", path: filename }, undefined, paseo);
    const { id, digest } = inspect();
    await runner.approve(parent.id, id, digest, { autoOptimize: false });
    await expect.poll(() => inspect().status).toBe("done");
    await runner.dispose();

    const key = await resolveWorkflowKey({ workspace: root, path: filename });
    const cache = new OptimizationStore(root);
    const helper = "print('portable helper')\n";
    const scripts = [
      {
        id: "probe",
        filename: "probe.py",
        description: "Portable probe",
        usage: "Run probe.py",
        content: helper,
        status: "verified" as const,
        evidence: "Fixture evidence.",
      },
    ];
    const { record } = await cache.applyProposal(
      key,
      { runId: id },
      {
        summary: "Recovered review",
        revisedSource,
        lessons: [
          {
            id: "check",
            title: "Check input",
            guidance: "Verify the input format.",
            status: "verified",
            evidence: "Fixture evidence.",
          },
        ],
        scripts: python ? scripts : [],
      },
    );
    const saved = (await store.load(id))!.run;
    await store.save(parent.id, {
      ...saved,
      autoOptimize: true,
      optimization: { status: "running", workflowKey: key, materialVersions: {} },
    });
    const restored = new Orchestration(root);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<Run>();
    const observer = new AbortController();
    const target = path.join(await realpath(root), "review-v1");
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let checked = 0;
    let replacements = 0;
    const lstatGate = vi
      .mocked(lstat)
      .mockImplementation(async (...args: Parameters<typeof lstat>) => {
        if (scenario === "before replacement" && String(args[0]) === target && ++checked === 2) {
          entered.resolve();
          await release.promise;
        }
        return actual.lstat(...args);
      });
    const renameGate = vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(to) !== target) return actual.rename(from, to);
      replacements++;
      if (scenario === "successful replacement") await actual.rename(from, to);
      entered.resolve();
      await release.promise;
      if (
        scenario === "failed replacement" ||
        (scenario === "retry after failure" && replacements === 1)
      )
        throw new Error("Fixture publication rename failed");
      if (scenario === "before replacement" || scenario === "retry after failure")
        await actual.rename(from, to);
    });
    const apply = vi.spyOn(OptimizationStore.prototype, "applyProposal");
    async function verifyPythonRecovery() {
      const outcome = (await finished.promise).optimization;
      expect(outcome).toMatchObject({
        status: "done",
        revision: record.revision,
        versionError: expect.stringContaining("approval constraints"),
      });
      expect(outcome?.version).toBeUndefined();
      await expect(restored.retryVersionPublication(parent.id, id)).rejects.toThrow(
        "approval constraints",
      );
      expect((await store.load(id))?.run.optimization).toEqual(outcome);
      expect(await cache.load(key)).toEqual(record);
      expect(await readFile(path.join(root, filename), "utf8")).toBe(source);
      expect((await readdir(root)).filter((name) => name.startsWith("review-v"))).toEqual([]);
      expect(replacements).toBe(0);
      await mkdir(path.join(root, "versions"));
      await expect(restored.retryVersionPublication(parent.id, id, "versions")).rejects.toThrow(
        "approval constraints",
      );
      expect(await readdir(path.join(root, "versions"))).toEqual([]);
      await expect(restored.retryOptimization(parent.id, id)).rejects.toThrow(
        "Only a failed AI review",
      );
      await expect(restored.retryVersionPublication(parent.id, id, "..", true)).rejects.toThrow(
        "inside the launch workspace",
      );
      expect((await store.load(id))?.run.optimization).toEqual(outcome);
      await restored.retryVersionPublication(parent.id, id, "versions", true);
      const recovered = (await store.load(id))!.run.optimization!;
      expect(recovered).toMatchObject({
        status: "done",
        revision: record.revision,
        version: { version: 1 },
      });
      expect(recovered.versionError).toBeUndefined();
      expect(await readFile(recovered.version!.path, "utf8")).toBe(source);
      expect(
        await readFile(path.join(recovered.version!.directory, "scripts", "probe.py"), "utf8"),
      ).toBe(helper);
      expect(
        (await readWorkflowVersion(recovered.version!.path, source))?.manifest.lessons[0]?.id,
      ).toBe("check");
      await expect(
        restored.retryVersionPublication(parent.id, id, "versions", true),
      ).rejects.toThrow("no pending");
      expect(await readdir(path.join(root, "versions"))).toEqual(["review-v1"]);
      expect(await cache.load(key)).toEqual(record);
      expect(await readFile(path.join(root, filename), "utf8")).toBe(source);
      expect(create).not.toHaveBeenCalled();
      expect(handle.startTurn).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
    }
    try {
      await restored.restore(paseo);
      expect(restored.inspect(parent.id)?.optimization?.status).toBe("failed");
      await restored.retryOptimization(parent.id, id);
      restored.observe(
        parent.id,
        (run) => {
          if (run?.id === id && /^(done|canceled|failed)$/.test(run.optimization?.status ?? ""))
            finished.resolve(structuredClone(run));
        },
        observer.signal,
      );
      if (python) {
        await verifyPythonRecovery();
        return;
      }
      await Promise.race([
        entered.promise,
        finished.promise.then((run) => {
          throw new Error(
            run.optimization?.versionError ??
              run.optimization?.error ??
              "Publication did not reach the gate: " + JSON.stringify(run.optimization),
          );
        }),
      ]);
      if (scenario === "retry after failure") {
        release.resolve();
        const failed = (await finished.promise).optimization;
        expect(failed).toMatchObject({
          status: "done",
          revision: record.revision,
          versionError: "Fixture publication rename failed",
        });
        expect(failed?.version).toBeUndefined();
        expect((await store.load(id))?.run.optimization).toEqual(failed);
        expect((await readdir(root)).filter((name) => name.startsWith("review-v"))).toEqual([]);
        await restored.retryVersionPublication(parent.id, id);
        await expect(restored.retryVersionPublication(parent.id, id)).rejects.toThrow(
          "no pending workflow version",
        );
      } else {
        const canceling = restored.cancel(parent.id, id);
        release.resolve();
        await canceling;
      }
      const outcome = restored.inspect(parent.id)?.optimization;
      const reopened = new WorkflowStore(root);
      const receipt = (await reopened.load(id))?.run.optimization;
      expect(receipt).toEqual(outcome);
      if (scenario === "successful replacement" || scenario === "retry after failure") {
        expect(receipt).toMatchObject({
          status: "done",
          revision: record.revision,
          version: { version: 1, directory: target },
        });
        expect(await readFile(path.join(target, filename), "utf8")).toBe(revisedSource);
        expect((await readdir(root)).filter((name) => name.startsWith("review-v"))).toEqual([
          "review-v1",
        ]);
      } else {
        expect(receipt?.status).toBe("canceled");
        expect(receipt?.version).toBeUndefined();
        expect((await readdir(root)).filter((name) => name.startsWith("review-v"))).toEqual([]);
      }
      expect(replacements).toBe(
        { "before replacement": 0, "retry after failure": 2 }[
          scenario as "before replacement" | "retry after failure"
        ] ?? 1,
      );
      expect((await readdir(root)).filter((name) => name.startsWith(".workflow-version-"))).toEqual(
        [],
      );
      expect(await new OptimizationStore(root).load(key)).toEqual(record);
      expect(await readFile(path.join(root, filename), "utf8")).toBe(source);
      expect(create).not.toHaveBeenCalled();
      expect(handle.startTurn).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
    } finally {
      observer.abort();
      release.resolve();
      apply.mockRestore();
      lstatGate.mockRestore();
      renameGate.mockRestore();
      await restored.dispose();
    }
  },
);

test("failed runs skip optimization, while failed/canceled/interrupted optimization preserves shared files and stable records", async () => {
  const root = await directory();
  const workspace = await directory();
  const store = new WorkflowStore(root);
  const optStore = new OptimizationStore(root);
  const definition: WorkflowDefinition = {
    version: 1,
    autoOptimize: true,
    nodes: [
      { kind: "create-agent", id: "worker", label: "Worker", access: "read-only" },
      {
        kind: "agent-turn",
        id: "work",
        label: "Work",
        agent: "worker",
        prompt: "Write out.txt",
        outputs: ["out.txt"],
      },
      { kind: "end", id: "end", label: "End", cleanupSharedDirectory: true },
    ],
  };
  const source = workflowSource(definition);
  const digest = scriptDigest(source);
  const key = await resolveWorkflowKey({ workspace, digest });
  await optStore.applyProposal(
    key,
    { runId: "seed-run" },
    {
      summary: "Stable baseline",
      lessons: [
        {
          id: "stable",
          title: "Stable lesson",
          guidance: "Keep verified behavior",
          status: "verified",
          evidence: "Seeded from verified run.",
        },
      ],
      scripts: [],
    },
  );

  const parent = {
    id: randomUUID(),
    cwd: workspace,
    provider: "codex",
    model: "gpt-5.4",
    options: {},
  } as unknown as PaseoAgent;
  const coordinator = {
    id: parent.id,
    refresh: async () => ({ agent: parent }),
    send: vi.fn(async () => {}),
    timeline: { refetch: async () => ({ entries: [] }) },
  };

  let workerShouldFail = true;
  let optimizerMode: "fail" | "hang" = "fail";
  const optimizerStarted = Promise.withResolvers<void>();
  const optimizerHandles: Array<{
    closeSession: ReturnType<typeof vi.fn>;
    archive: ReturnType<typeof vi.fn>;
  }> = [];
  const agents = new Map<string, Record<string, unknown>>();
  let runner = new Orchestration(root);

  const paseo = {
    agents: {
      create: vi.fn(async (input: { labels: Record<string, string> }) => {
        const role = input.labels["agent-orchestration/role"];
        const id = randomUUID();
        const snapshot = {
          id,
          cwd: workspace,
          provider: "codex",
          model: "gpt-5.4",
          status: "idle",
          pendingPermissions: [],
          labels: input.labels,
          options: { sandbox_mode: "read-only", approval_policy: "never" },
        };
        const timelineEntries: Array<{
          turnId: string;
          item: { type: string; text: string; clientMessageId?: string };
        }> = [];
        const handle = {
          id,
          cwd: workspace,
          refresh: async () => ({ agent: snapshot }),
          closeSession: vi.fn(async () => {}),
          archive: vi.fn(async () => {}),
          timeline: {
            refetch: async () => ({ entries: timelineEntries }),
          },
          startTurn: vi.fn(async (prompt: string, options?: { messageId?: string }) => {
            const turnId = "worker-turn-" + randomUUID();
            timelineEntries.push({
              turnId,
              item: { type: "user_message", text: prompt, clientMessageId: options?.messageId },
            });
            return turnId;
          }),
          waitForFinish: vi.fn(async (_timeout: number, turnId: string) => {
            if (!workerShouldFail) {
              await runner.writeArtifact(id, "out.txt", "kept output", { turnId });
            }
            return { status: "idle", lastMessage: "done" };
          }),
          run: vi.fn(async () => {
            if (optimizerMode === "fail") {
              return { status: "idle", lastMessage: "not valid json" };
            }
            optimizerStarted.resolve();
            await new Promise(() => {});
            return { status: "idle", lastMessage: "" };
          }),
        };
        if (role === "optimizer") optimizerHandles.push(handle);
        agents.set(id, handle);
        return handle;
      }),
      ref: (id: string) => agents.get(id) ?? coordinator,
    },
    providers: { listModels: async () => ({ models: [{ id: "gpt-5.4" }] }) },
  } as unknown as PaseoApi;

  try {
    // 1. Failed workflow (missing out.txt) does not trigger optimizer or touch stable store.
    await runner.launch(
      parent.id,
      { mode: "workflow", request: "Fail first", script: source, forceReview: true },
      paseo,
    );
    const failedDraft = runner.inspect(parent.id)!;
    await runner.approve(parent.id, failedDraft.id, failedDraft.digest);
    await expect.poll(() => runner.inspect(parent.id)?.status).toBe("failed");
    expect(optimizerHandles).toHaveLength(0);
    expect((await optStore.load(key))?.revision).toBe(1);

    // 2. Successful workflow where optimizer fails: run stays done, shared files preserved, cleanup step marked failed.
    workerShouldFail = false;
    optimizerMode = "fail";
    await runner.launch(
      parent.id,
      { mode: "workflow", request: "Opt fails", script: source, forceReview: true },
      paseo,
    );
    const optFailDraft = runner.inspect(parent.id)!;
    await runner.approve(parent.id, optFailDraft.id, optFailDraft.digest, { autoRetry: false });
    await expect.poll(() => runner.inspect(parent.id)?.status).toBe("done");
    const optFailedRun = runner.inspect(parent.id)!;
    expect(optFailedRun.optimization?.status).toBe("failed");
    expect(optFailedRun.execution?.find((s) => s.kind === "end")?.status).toBe("failed");
    expect(await store.list(optFailedRun.id)).toEqual(["out.txt"]);
    expect((await optStore.load(key))?.revision).toBe(1);

    // 3. Cancel during optimization keeps run.status === "done", marks optimization canceled, preserves shared files.
    optimizerMode = "hang";
    await runner.launch(
      parent.id,
      { mode: "workflow", request: "Opt canceled", script: source, forceReview: true },
      paseo,
    );
    const cancelDraft = runner.inspect(parent.id)!;
    await runner.approve(parent.id, cancelDraft.id, cancelDraft.digest);
    await optimizerStarted.promise;
    expect(runner.inspect(parent.id)?.status).toBe("running");
    await runner.cancel(parent.id, cancelDraft.id);
    const canceledOptRun = runner.inspect(parent.id)!;
    expect(canceledOptRun.status).toBe("done");
    expect(canceledOptRun.optimization?.status).toBe("canceled");
    expect(await store.list(cancelDraft.id)).toEqual(["out.txt"]);
    expect(optimizerHandles.at(-1)?.archive).toHaveBeenCalledTimes(1);
  } finally {
    await runner.dispose();
  }

  // 4. Restart recovery with interrupted running optimization marks optimization & cleanup failed and keeps shared directory.
  const interruptedId = randomUUID();
  await store.createSharedDirectory(interruptedId);
  await store.write(interruptedId, "out.txt", "survives restart");
  const interruptedOptAgent = {
    closeSession: vi.fn(async () => {}),
    refresh: async () => ({ agent: parent }),
  };
  const interruptedRun: Run = {
    id: interruptedId,
    startedAt: Date.now() + 1000,
    mode: "workflow",
    request: "Interrupted opt",
    status: "done",
    autoOptimize: true,
    script: source,
    digest,
    definition,
    sharedDirectory: path.join(root, "runs", interruptedId, "shared"),
    optimization: { status: "running", workflowKey: key, agentId: "interrupted-opt" },
    execution: [
      {
        key: "shared-directory",
        nodeId: "shared-directory",
        kind: "shared-directory",
        label: "Create shared directory",
        status: "done",
      },
      { key: "end", nodeId: "end", kind: "end", label: "End", status: "running" },
    ],
    members: [],
    posts: [],
  };
  await saveBoundWorkflow(store, parent, interruptedRun);

  const restored = new Orchestration(root);
  try {
    await restored.restore({
      agents: {
        ref: (id: string) => (id === "interrupted-opt" ? interruptedOptAgent : coordinator),
      },
    } as unknown as PaseoApi);
    const view = restored.inspect(parent.id)!;
    expect(view.status).toBe("done");
    expect(view.optimization?.status).toBe("failed");
    expect(view.execution?.find((s) => s.kind === "end")?.status).toBe("failed");
    expect(interruptedOptAgent.closeSession).toHaveBeenCalledWith(null);
    expect(await store.list(interruptedId)).toEqual(["out.txt"]);
    expect((await optStore.load(key))?.revision).toBe(1);
  } finally {
    await restored.dispose();
  }
});

test("free-form Python workflows optimize on success and expose WORKFLOW_OPTIMIZATION_DIR only when enabled", async () => {
  const root = await directory();
  const workspace = await directory();
  const parent = {
    id: randomUUID(),
    cwd: workspace,
    provider: "codex",
    model: "gpt-5.4",
    options: {},
  };
  const workerPrompts: string[] = [];
  let reviews = 0;
  const pythonDirs: Array<string | null> = [];
  const proposalJson = JSON.stringify({
    summary: "Use cached parser script",
    lessons: [
      {
        id: "parse-fast",
        title: "Use helper script",
        guidance: "Run parse.py instead of re-deriving regexes.",
        status: "verified",
        evidence: "Confirmed in Python phase 0.",
      },
    ],
    scripts: [
      {
        id: "parse-helper",
        filename: "parse.py",
        description: "Fast log parser",
        usage: "python3 <script>",
        content: "print('parsed')\n",
        status: "verified",
        evidence: "Ran cleanly.",
      },
    ],
  });
  const paseo = {
    agents: {
      create: vi.fn(async (input: { labels: Record<string, string> }) => {
        const role = input.labels["agent-orchestration/role"];
        const agentId = randomUUID();
        return {
          id: agentId,
          cwd: workspace,
          closeSession: vi.fn(async () => {}),
          archive: vi.fn(async () => {}),
          run: vi.fn(async (prompt: string) => {
            if (role === "optimizer") {
              if (++reviews === 1) throw new Error("stream disconnected");
              expect(prompt).toContain("omit revisedSource");
              await expect(
                runner.workflowResult(agentId, {
                  ...JSON.parse(proposalJson),
                  revisedSource: script + "\npass",
                }),
              ).rejects.toThrow("approval constraints");
              expect(runner.inspect(parent.id)?.optimization?.status).toBe("running");
              return {
                status: "idle",
                lastMessage: "Review complete:\n\n```json\n" + proposalJson + "\n```",
              };
            }
            workerPrompts.push(prompt);
            return { status: "idle", lastMessage: JSON.stringify("ok") };
          }),
        };
      }),
      ref: () => ({
        refresh: async () => ({ agent: parent }),
        timeline: { refetch: async () => ({ entries: [] }) },
        send: async (text: string) => {
          const match = /OPT_DIR=(.+)/.exec(text);
          if (match) pythonDirs.push(match[1] === "None" ? null : match[1]!);
        },
      }),
    },
  } as unknown as PaseoApi;

  const script = [
    'res = await agent("Inspect workspace", schema={"type": "string"}, role="Analyzer")',
    'log("OPT_DIR=" + str(WORKFLOW_OPTIMIZATION_DIR))',
  ].join("\n");

  const runner = new Orchestration(root);
  try {
    await runner.launch(
      parent.id,
      { mode: "workflow", request: "Python opt", script, forceReview: true },
      paseo,
    );
    const first = runner.inspect(parent.id)!;
    await runner.approve(parent.id, first.id, first.digest);
    await expect.poll(() => runner.inspect(parent.id)?.status).toBe("done");
    expect(reviews).toBe(2);
    expect(workerPrompts).toHaveLength(1);
    expect(runner.inspect(parent.id)?.optimization).toMatchObject({
      retried: true,
      status: "done",
      revision: 1,
      lessonsAdded: 1,
      scriptsAdded: 1,
    });
    expect(pythonDirs[0]).toBeNull();

    // Second run with autoOptimize ON gets WORKFLOW_OPTIMIZATION_DIR and worker prompt context.
    const afterFirst = runner.inspect(parent.id)!;
    await runner.rerunWorkflow(parent.id, afterFirst.id, paseo, { autoOptimize: true });
    await expect.poll(() => runner.inspect(parent.id)?.status).toBe("done");
    expect(pythonDirs[1]).toContain(path.join(root, "optimizations"));
    expect(workerPrompts[1]).toContain("Workflow optimization reference (revision 1, read-only):");
    expect(workerPrompts[1]).toContain("parse.py");

    // Third run with autoOptimize OFF gets None and no prompt injection.
    const afterSecond = runner.inspect(parent.id)!;
    await runner.rerunWorkflow(parent.id, afterSecond.id, paseo, { autoOptimize: false });
    await expect.poll(() => runner.inspect(parent.id)?.status).toBe("done");
    expect(pythonDirs[2]).toBeNull();
    expect(workerPrompts[2]).not.toContain("Workflow optimization reference");
  } finally {
    await runner.dispose();
  }
});

test("portable workflow versions retain the named source, verified helpers, and launch cwd across migration", async () => {
  const workspace = await realpath(await directory());
  const destination = await realpath(await directory());
  const cache = await directory();
  const name = "review-v8.py";
  const source = [
    "import os, subprocess",
    "from pathlib import Path",
    "assert WORKFLOW_OPTIMIZATION_DIR is not None",
    'helper = Path(WORKFLOW_OPTIMIZATION_DIR) / "probe.py"',
    'Path("cwd.txt").write_text(subprocess.check_output(["python3", str(helper)], text=True))',
  ].join("\n");
  await writeFile(path.join(workspace, name), source);
  const store = new OptimizationStore(cache);
  const key = "a".repeat(64);
  const proposal = {
    summary: "Private run summary",
    lessons: ["alpha", "zulu"].map((id) => ({
      id,
      title: "Lesson " + id,
      guidance: "Apply the verified procedure for " + id,
      status: "verified" as const,
      evidence: "Observed",
    })),
    scripts: [
      {
        id: "probe",
        filename: "probe.py",
        usage: "Run probe.py",
        description: "Print the launch working directory",
        content: "import os\nprint(os.getcwd(), end='')\n",
        status: "verified" as const,
        evidence: "Private execution evidence",
      },
      {
        id: "draft",
        filename: "draft.py",
        usage: "Draft",
        description: "Candidate",
        content: "print('no')",
        status: "candidate" as const,
      },
    ],
  };
  const first = await store.applyProposal(key, { runId: "private-run" }, proposal);
  const options = {
    workspace,
    sourcePath: name,
    source,
    after: first.record,
    readScript: (filename: string) => store.readScript(key, filename),
    verifyTarget: async () => {},
    signal: new AbortController().signal,
  };
  const attempts = await Promise.allSettled([
    publishWorkflowVersion(options),
    publishWorkflowVersion(options),
  ]);
  const collision = attempts.find((attempt) => attempt.status === "rejected");
  const one = attempts.find((attempt) => attempt.status === "fulfilled");
  expect(collision).toMatchObject({
    status: "rejected",
    reason: expect.objectContaining({ message: expect.stringContaining("already exists") }),
  });
  if (!one?.value) throw new Error("Missing v1");
  const v1 = one.value;
  expect(v1.directory).toBe(path.join(workspace, "review-v8-v1"));
  expect(await readdir(path.join(v1.directory, "scripts"))).toEqual(["probe.py"]);
  expect(await readFile(path.join(v1.directory, "workflow-version.json"), "utf8")).not.toMatch(
    /Private|private-run|draft/,
  );
  expect(await publishWorkflowVersion({ ...options, before: first.record })).toBeUndefined();

  const originalManifest = await readFile(path.join(v1.directory, "workflow-version.json"), "utf8");
  const repeated = await store.applyProposal(
    "b".repeat(64),
    { runId: "same-content" },
    {
      summary: "Repeat the alpha lesson",
      lessons: [proposal.lessons[0]],
      scripts: [],
    },
  );
  expect(
    await publishWorkflowVersion({
      ...options,
      sourcePath: v1.path,
      after: repeated.record,
    }),
  ).toBeUndefined();
  expect((await readdir(workspace)).sort()).toEqual(["review-v8-v1", name].sort());
  expect(await readFile(path.join(v1.directory, "workflow-version.json"), "utf8")).toBe(
    originalManifest,
  );

  const second = await store.applyProposal(
    key,
    { runId: "second-private-run" },
    {
      summary: "A new lesson",
      lessons: [
        {
          id: "cwd",
          title: "Launch directory",
          guidance: "Use the launch directory.",
          status: "verified",
          evidence: "Observed",
        },
      ],
      scripts: [],
    },
  );
  const v2Options = { ...options, sourcePath: v1.path, after: second.record, before: first.record };
  await expect(
    publishWorkflowVersion({
      ...v2Options,
      verifyTarget: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("Simulated target failure")),
    }),
  ).rejects.toThrow("Simulated target failure");
  expect((await readdir(workspace)).sort()).toEqual(["review-v8-v1", name].sort());
  const v2 = await publishWorkflowVersion(v2Options);
  expect(v2?.directory).toBe(path.join(workspace, "review-v8-v2"));
  expect(await readFile(v1.path, "utf8")).toBe(source);
  expect(await readFile(path.join(workspace, name), "utf8")).toBe(source);
  expect(await readFile(v2!.path, "utf8")).toBe(source);

  const onlyLessons = { ...second.record, scripts: [] };
  const plainName = "lessons.py";
  const plainSource = "assert WORKFLOW_OPTIMIZATION_DIR is not None";
  await writeFile(path.join(workspace, plainName), plainSource);
  const plainOptions = {
    ...options,
    sourcePath: plainName,
    source: plainSource,
    after: onlyLessons,
  };
  await expect(
    publishWorkflowVersion({
      ...plainOptions,
      signal: AbortSignal.abort(new Error("Cancelled")),
    }),
  ).rejects.toThrow("Cancelled");
  await expect(
    publishWorkflowVersion({
      ...plainOptions,
      privateText: ["Use the launch directory."],
    }),
  ).rejects.toThrow("contains run-specific material");
  const plain = await publishWorkflowVersion(plainOptions);
  expect(await readdir(path.join(plain!.directory, "scripts"))).toEqual([]);

  const launch = await realpath(await directory());
  const fresh = await directory();
  const parent = { id: randomUUID(), cwd: launch, provider: "codex" };
  const paseo = {
    agents: {
      create: vi.fn(async () => {
        throw new Error("No provider in the migration fixture");
      }),
      ref: () => ({
        refresh: async () => ({ agent: parent }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
  } as unknown as PaseoApi;
  const runner = new Orchestration(fresh);
  try {
    for (const version of [v1, v2!]) {
      const moved = path.join(destination, path.basename(version.directory));
      await rename(version.directory, moved);
      await runner.openWorkflow(
        parent.id,
        { kind: "file", path: name, sourceDirectory: moved },
        undefined,
        paseo,
      );
      const draft = runner.inspect(parent.id)!;
      expect(draft).toMatchObject({ status: "approval", path: path.join(moved, name) });
      await runner.approve(parent.id, draft.id, draft.digest, { autoOptimize: true });
      await expect.poll(() => runner.inspect(parent.id)?.status).toBe("done");
      expect(await readFile(path.join(launch, "cwd.txt"), "utf8")).toBe(launch);
      await rm(path.join(launch, "cwd.txt"));
    }
  } finally {
    await runner.dispose();
  }
});

test.each(["write failure", "migrated root"] as const)(
  "a workflow version %s preserves the optimization and can be retried",
  async (scenario) => {
    const fixture = await realpath(await directory());
    const workspace = path.join(fixture, "workspace");
    const migratedRoot = scenario === "migrated root";
    const root = await directory();
    const source = "pass\n";
    if (migratedRoot) {
      const origin = path.join(fixture, "origin");
      await mkdir(origin);
      await writeFile(path.join(origin, "source.py"), source);
      const store = new OptimizationStore(path.join(fixture, "original-cache"));
      const { record } = await store.applyProposal(
        "a".repeat(64),
        { runId: "original" },
        {
          summary: "First lesson",
          lessons: [
            {
              id: "original",
              title: "Original lesson",
              guidance: "Retain prior behavior.",
              status: "verified",
              evidence: "Fixture",
            },
          ],
          scripts: [],
        },
      );
      const v1 = await publishWorkflowVersion({
        workspace: origin,
        sourcePath: "source.py",
        source,
        after: record,
        readScript: async () => {
          throw new Error("No helpers expected");
        },
        verifyTarget: async () => {},
        signal: new AbortController().signal,
      });
      await rename(v1!.directory, workspace);
    } else {
      await mkdir(workspace);
      await writeFile(path.join(workspace, "source.py"), source);
    }
    const originalParentEntries = (await readdir(fixture)).sort();
    const parent = { id: randomUUID(), cwd: workspace, provider: "codex", model: "gpt-5.4" };
    const proposal = {
      summary: "Reusable validation guidance",
      lessons: [
        {
          id: "validate",
          title: "Validate first",
          guidance: "Check the input format before processing.",
          status: "verified",
          evidence: "Confirmed by the fixture.",
        },
      ],
      scripts: [],
    };
    const paseo = {
      providers: { listModels: async () => ({ models: [{ id: "gpt-5.4" }] }) },
      agents: {
        create: async () => ({
          id: randomUUID(),
          cwd: workspace,
          closeSession: async () => {},
          archive: async () => {},
          run: async () => ({
            status: "idle",
            lastMessage: "```json\n" + JSON.stringify(proposal) + "\n```",
          }),
        }),
        ref: () => ({
          refresh: async () => ({ agent: parent }),
          send: async () => {},
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
    } as unknown as PaseoApi;
    const { rename: actualRename } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const failure = vi.mocked(rename).mockImplementation(async (from, to) => {
      if (String(to) === path.join(workspace, "source-v1"))
        throw new Error("Simulated publication write failure");
      return actualRename(from, to);
    });
    const runner = new Orchestration(root);
    try {
      await runner.openWorkflow(parent.id, { kind: "file", path: "source.py" }, undefined, paseo);
      const draft = runner.inspect(parent.id)!;
      await runner.approve(parent.id, draft.id, draft.digest, { autoOptimize: true });
      await expect
        .poll(() => runner.inspect(parent.id)?.optimization?.status)
        .toMatch(/done|failed/);
      expect(runner.inspect(parent.id)?.optimization).toMatchObject({
        versionError: migratedRoot
          ? expect.stringContaining("inside the launch workspace")
          : "Simulated publication write failure",
      });
      const failed = runner.inspect(parent.id)!;
      expect(failed).toMatchObject({
        status: "done",
        optimization: { status: "done", revision: 1 },
      });
      failure.mockRestore();
      let published = path.join(workspace, "source-v1");
      if (migratedRoot) {
        expect((await readdir(fixture)).sort()).toEqual(originalParentEntries);
        await expect(runner.retryVersionPublication(parent.id, draft.id)).rejects.toThrow(
          "inside the launch workspace",
        );
        await expect(runner.retryVersionPublication(parent.id, draft.id, "..")).rejects.toThrow(
          "inside the launch workspace",
        );
        expect((await readdir(fixture)).sort()).toEqual(originalParentEntries);
        await mkdir(path.join(workspace, "versions"));
        published = path.join(workspace, "versions", "source-v2");
        await runner.retryVersionPublication(parent.id, draft.id, "versions");
        expect((await readdir(fixture)).sort()).toEqual(originalParentEntries);
      } else {
        expect(await readdir(workspace)).toEqual(["source.py"]);
        const save = WorkflowStore.prototype.save;
        const receipt = vi.spyOn(WorkflowStore.prototype, "save").mockImplementation(function (
          this: WorkflowStore,
          owner,
          run,
          ...options
        ) {
          if (run.optimization?.version) return Promise.reject(new Error("Receipt write failed"));
          return save.call(this, owner, run, ...options);
        });
        try {
          await expect(runner.retryVersionPublication(parent.id, draft.id)).rejects.toThrow(
            "Receipt write failed",
          );
          expect(await readdir(workspace)).toEqual(["source-v1", "source.py"]);
        } finally {
          receipt.mockRestore();
        }
        await expect(runner.retryVersionPublication(parent.id, draft.id, "other")).rejects.toThrow(
          "previously selected destination",
        );
        await runner.retryVersionPublication(parent.id, draft.id);
        expect(await readdir(workspace)).toEqual(["source-v1", "source.py"]);
      }
      const completed = runner.inspect(parent.id)!;
      expect(completed.optimization).toMatchObject({
        status: "done",
        revision: 1,
        version: { version: migratedRoot ? 2 : 1, path: path.join(published, "source.py") },
      });
      expect(completed.optimization?.versionError).toBeUndefined();
      expect(await readFile(completed.optimization!.version!.path, "utf8")).toBe(source);
      expect(await readdir(path.join(published, "scripts"))).toEqual([]);
    } finally {
      failure.mockRestore();
      await runner.dispose();
    }
  },
);

test("portable publication rejects run data in every exported surface before writing", async () => {
  const workspace = await realpath(await directory());
  const key = "c".repeat(64);
  const source = workflowSource({ version: 1, nodes: [end] });
  const shortInput = "QA-short";
  const longInput = "Long fixture input for this specific run";
  const approvalAnswer = "QA-approval";
  const log = "QA-only-log";
  const syntheticKeyHeader = "-----BEGIN PRIVATE KEY-----";
  const lesson = {
    id: "validate",
    title: "Validate",
    guidance: "Check the input format before processing.",
    status: "verified" as const,
    evidence: log,
  };
  const script = {
    id: "probe",
    filename: "probe.py",
    description: "Report the current directory",
    usage: "python3 probe.py",
    content: "import os\nprint(os.getcwd())\n",
    status: "verified" as const,
    evidence: approvalAnswer,
  };
  const sourcePath = "entry.py";
  await writeFile(path.join(workspace, sourcePath), source);

  async function publish(
    proposedLesson = lesson,
    proposedScript = script,
    entrySource = source,
    revisedSource?: string,
  ) {
    const store = new OptimizationStore(await directory());
    const { record } = await store.applyProposal(
      key,
      { runId: "private-fixture-run" },
      {
        summary: longInput,
        revisedSource,
        lessons: [proposedLesson],
        scripts: [proposedScript],
      },
    );
    return publishWorkflowVersion({
      workspace,
      sourcePath,
      source: entrySource,
      after: record,
      privateText: [shortInput, longInput, approvalAnswer, log, ""],
      readScript: (filename) => store.readScript(key, filename),
      verifyTarget: async () => {},
      signal: new AbortController().signal,
    });
  }

  await expect(publish({ ...lesson, guidance: "Retain " + shortInput })).rejects.toThrow(
    "run-specific material",
  );
  await expect(publish({ ...lesson, title: longInput })).rejects.toThrow("run-specific material");
  await expect(publish(lesson, { ...script, usage: "Retain " + approvalAnswer })).rejects.toThrow(
    "run-specific material",
  );
  await expect(
    publish(lesson, { ...script, content: "# " + log + "\n" + script.content }),
  ).rejects.toThrow("run-specific material");
  await expect(
    publish(lesson, { ...script, content: "# " + syntheticKeyHeader + "\n" + script.content }),
  ).rejects.toThrow("sensitive material");
  const privateSource = "# " + shortInput + "\n" + source;
  await writeFile(path.join(workspace, sourcePath), privateSource);
  await expect(publish(lesson, script, privateSource)).rejects.toThrow("run-specific material");
  expect(await readdir(workspace)).toEqual([sourcePath]);
  expect(await readFile(path.join(workspace, sourcePath), "utf8")).toBe(privateSource);

  await writeFile(path.join(workspace, sourcePath), source);
  await expect(publish(lesson, script, source, privateSource)).rejects.toThrow(
    "run-specific material",
  );
  expect(await readdir(workspace)).toEqual([sourcePath]);
  expect(await readFile(path.join(workspace, sourcePath), "utf8")).toBe(source);
  const published = await publish();
  expect(published).toMatchObject({
    version: 1,
    path: path.join(workspace, "entry-v1", sourcePath),
  });
  const output = published!.directory;
  const manifest = await readFile(path.join(output, "workflow-version.json"), "utf8");
  expect(manifest).toContain(lesson.guidance);
  expect(await readFile(path.join(output, "scripts", script.filename), "utf8")).toBe(
    script.content,
  );
  for (const file of [sourcePath, "workflow-version.json", "VERSION.md", "scripts/probe.py"]) {
    const contents = await readFile(path.join(output, file), "utf8");
    for (const privateValue of [shortInput, longInput, approvalAnswer, log, syntheticKeyHeader])
      expect(contents).not.toContain(privateValue);
  }
});

const approvalPublicationCases = [
  {
    label: "a text answer copied into guidance",
    approvalValue: "QA-App",
    type: "text",
    location: "guidance",
    format: "standard",
  },
  {
    label: "a number matching only the format",
    approvalValue: 1,
    type: "number",
    location: "format",
    format: "standard",
  },
  {
    label: "a leading comment",
    approvalValue: 1,
    type: "number",
    location: "format",
    format: "comment",
  },
  {
    label: "the version field last",
    approvalValue: 1,
    type: "number",
    location: "format",
    format: "version-last",
  },
  {
    label: "CRLF and the version field last",
    approvalValue: 1,
    type: "number",
    location: "format",
    format: "crlf",
  },
  {
    label: "a number copied into guidance with a leading comment",
    approvalValue: 1,
    type: "number",
    location: "guidance",
    format: "comment",
  },
  {
    label: "a number in a node label with the version field last",
    approvalValue: 1,
    type: "number",
    location: "node",
    format: "version-last",
  },
  {
    label: "a number in an ordinary comment",
    approvalValue: 1,
    type: "number",
    location: "comment",
    format: "private-comment",
  },
] as const;

test.each(approvalPublicationCases)(
  "publication checks $label",
  async ({ approvalValue, type, location, format }) => {
    const workspace = await realpath(await directory());
    const root = await directory();
    const approvalNode = {
      ...approvalStep,
      label: location === "node" ? "Review " + approvalValue : approvalStep.label,
      fields: [{ key: "review", type, label: "Review" }],
    };
    const nodes = [approvalNode];
    const reversed = format === "version-last" || format === "crlf";
    let source = workflowSource(reversed ? { nodes, version: 1 } : { version: 1, nodes });
    if (format === "comment") source = "# Open this workflow for review\n" + source;
    if (format === "private-comment") source = "# Review " + approvalValue + "\n" + source;
    if (format === "crlf") source = source.replaceAll("\n", "\r\n");
    await writeFile(path.join(workspace, "approval.py"), source);
    const parent = { id: randomUUID(), cwd: workspace, provider: "codex", model: "fixture" };
    const proposal = {
      summary: "Review guidance",
      lessons: [
        {
          id: "approval",
          title: "Review the project",
          guidance:
            location === "guidance"
              ? "Retain reference " + approvalValue
              : "Review the project shape.",
          status: "verified",
          evidence: "Fixture",
        },
      ],
      scripts: [],
    };
    const paseo = {
      providers: { listModels: async () => ({ models: [{ id: "fixture" }] }) },
      agents: {
        create: async () => ({
          id: randomUUID(),
          cwd: workspace,
          archive: async () => {},
          closeSession: async () => {},
          run: async () => ({
            status: "idle",
            lastMessage: "```json\n" + JSON.stringify(proposal) + "\n```",
          }),
        }),
        ref: () => ({
          refresh: async () => ({ agent: parent }),
          send: async () => {},
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
    } as unknown as PaseoApi;
    const runner = new Orchestration(root);
    try {
      await runner.openWorkflow(parent.id, { kind: "file", path: "approval.py" }, undefined, paseo);
      const draft = runner.inspect(parent.id)!;
      await runner.approve(parent.id, draft.id, draft.digest, { autoOptimize: true });
      await expect
        .poll(
          () => runner.inspect(parent.id)?.execution?.find((step) => step.key === "ask")?.status,
        )
        .toBe("waiting");
      await runner.answer(
        parent.id,
        draft.id,
        "ask",
        JSON.stringify({ approved: true, values: { review: approvalValue } }),
      );
      await expect
        .poll(() => runner.inspect(parent.id)?.optimization?.status)
        .toMatch(/done|failed/);
      const completed = runner.inspect(parent.id)!;
      expect(completed).toMatchObject({
        status: "done",
        optimization: { status: "done", revision: 1 },
      });
      if (location === "format") {
        const entry = path.join(workspace, "approval-v1", "approval.py");
        expect(completed.optimization?.version).toMatchObject({ version: 1, path: entry });
        expect(completed.optimization?.versionError).toBeUndefined();
        expect(await readFile(entry, "utf8")).toBe(source);
        expect(
          await readFile(path.join(workspace, "approval-v1", "workflow-version.json"), "utf8"),
        ).toContain("Review the project shape.");
      } else {
        expect(completed.optimization?.version).toBeUndefined();
        expect(completed.optimization?.versionError).toContain("run-specific material");
        await expect(runner.retryVersionPublication(parent.id, draft.id)).rejects.toThrow(
          "run-specific material",
        );
        expect(await readdir(workspace)).toEqual(["approval.py"]);
      }
      expect(await readFile(path.join(workspace, "approval.py"), "utf8")).toBe(source);
    } finally {
      await runner.dispose();
    }
  },
);

const marker = "synthetic-only-log-line";
test.each([
  {
    scenario: "a verbatim log line",
    logLine: true,
    guidance: "Use reference " + marker,
    publish: false,
  },
  {
    scenario: "a clean lesson and a numeric argument",
    logLine: false,
    guidance: "Review the shape before processing.",
    publish: true,
  },
  {
    scenario: "a lesson quoting a numeric argument",
    logLine: false,
    guidance: "Retain the supplied count 1.",
    publish: false,
  },
])("publication protects run data with $scenario", async ({ logLine, guidance, publish }) => {
  const workspace = await realpath(await directory());
  const root = await directory();
  const source = logLine
    ? 'log("header\\nsynthetic-" + "only-log-line\\nfooter")\n'
    : 'assert args["count"] > 0\n';
  await writeFile(path.join(workspace, "flow.py"), source);
  const parent = { id: randomUUID(), cwd: workspace, provider: "codex", model: "fixture" };
  const proposal = {
    summary: "Workflow guidance",
    lessons: [
      {
        id: "review",
        title: "Review payload",
        guidance,
        status: "verified",
        evidence: "Fixture evidence",
      },
    ],
    scripts: [],
  };
  const paseo = {
    providers: { listModels: async () => ({ models: [{ id: "fixture" }] }) },
    agents: {
      create: async () => ({
        id: randomUUID(),
        cwd: workspace,
        archive: async () => {},
        closeSession: async () => {},
        run: async () => ({
          status: "idle",
          lastMessage: "```json\n" + JSON.stringify(proposal) + "\n```",
        }),
      }),
      ref: () => ({
        refresh: async () => ({ agent: parent }),
        send: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
  } as unknown as PaseoApi;
  const runner = new Orchestration(root);
  try {
    await runner.launch(
      parent.id,
      {
        mode: "workflow",
        request: "Review fixture",
        script: source,
        path: "flow.py",
        args: logLine ? {} : { count: 1 },
        forceReview: true,
      },
      paseo,
    );
    const draft = runner.inspect(parent.id)!;
    await runner.approve(parent.id, draft.id, draft.digest, { autoOptimize: true });
    await expect.poll(() => runner.inspect(parent.id)?.optimization?.status).toMatch(/done|failed/);
    const completed = runner.inspect(parent.id)!;
    expect(completed).toMatchObject({
      status: "done",
      optimization: { status: "done", revision: 1 },
    });
    expect(await readFile(path.join(workspace, "flow.py"), "utf8")).toBe(source);
    if (logLine)
      expect(completed.logs?.map(({ text }) => text)).toEqual(["header\n" + marker + "\nfooter"]);
    if (publish) {
      expect(completed.optimization?.version).toMatchObject({
        version: 1,
        path: path.join(workspace, "flow-v1", "flow.py"),
      });
      expect(await readFile(path.join(workspace, "flow-v1", "flow.py"), "utf8")).toBe(source);
      expect(
        await readFile(path.join(workspace, "flow-v1", "workflow-version.json"), "utf8"),
      ).toContain(guidance);
    } else {
      expect(completed.optimization?.version).toBeUndefined();
      expect(completed.optimization?.versionError).toContain("run-specific material");
      await expect(runner.retryVersionPublication(parent.id, draft.id)).rejects.toThrow(
        "run-specific material",
      );
      expect(await readdir(workspace)).toEqual(["flow.py"]);
    }
  } finally {
    await runner.dispose();
  }
});

test.each(["plain", "fully escaped", "mixed escapes", "unrelated escaped text"] as const)(
  "publication checks %s in structured node labels",
  async (scenario) => {
    const workspace = await realpath(await directory());
    const store = new OptimizationStore(await directory());
    const privateValue = "QA-private-example";
    const unrelated = "Review fixture";
    const label = scenario === "unrelated escaped text" ? unrelated : privateValue;
    const escape = (value: string) =>
      [...value]
        .map((character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"))
        .join("");
    let encoded = label;
    if (scenario === "fully escaped" || scenario === "unrelated escaped text")
      encoded = escape(label);
    if (scenario === "mixed escapes") encoded = label.slice(0, 3) + escape(label.slice(3));
    const source = workflowSource({ version: 1, nodes: [{ ...approvalStep, label }] }).replace(
      JSON.stringify(label),
      '"' + encoded + '"',
    );
    expect(parseWorkflowSource(source)?.nodes[0]?.label).toBe(label);
    await writeFile(path.join(workspace, "flow.py"), source);
    const { record } = await store.applyProposal(
      "a".repeat(64),
      { runId: "fixture" },
      {
        summary: "Reusable workflow guidance",
        lessons: [
          {
            id: "review",
            title: "Review",
            guidance: "Check the project shape.",
            status: "verified",
            evidence: "Fixture",
          },
        ],
        scripts: [],
      },
    );
    const publication = publishWorkflowVersion({
      workspace,
      sourcePath: "flow.py",
      source,
      after: record,
      privateText: [privateValue],
      readScript: async () => {
        throw new Error("No helper expected");
      },
      verifyTarget: async () => {},
      signal: new AbortController().signal,
    });
    if (scenario === "unrelated escaped text") {
      const version = await publication;
      expect(version).toMatchObject({
        version: 1,
        path: path.join(workspace, "flow-v1", "flow.py"),
      });
      expect(await readFile(version!.path, "utf8")).toBe(source);
    } else {
      await expect(publication).rejects.toThrow("run-specific material");
      expect(await readdir(workspace)).toEqual(["flow.py"]);
    }
    expect(await readFile(path.join(workspace, "flow.py"), "utf8")).toBe(source);
  },
);

test.each([
  { scenario: "an integer", token: "10", value: 10, failure: "run-specific material" },
  { scenario: "a decimal", token: "10.0", value: 10, failure: "run-specific material" },
  { scenario: "an exponent", token: "1e1", value: 10, failure: "run-specific material" },
  { scenario: "an unrelated integer", token: "100", value: 100, failure: undefined },
  { scenario: "an unrelated decimal", token: "100.0", value: 100, failure: undefined },
  { scenario: "an unrelated exponent", token: "1e2", value: 100, failure: undefined },
  {
    scenario: "a numeric value quoted as text",
    token: '"100"',
    value: "100",
    failure: "run-specific material",
  },
  {
    scenario: "an imprecise number",
    token: "1.00000000000000001",
    value: 1,
    failure: "precision cannot be verified",
  },
])(
  "publication checks $scenario in structured condition values",
  async ({ token, value, failure }) => {
    const workspace = await realpath(await directory());
    const store = new OptimizationStore(await directory());
    const source = workflowSource({
      version: 1,
      nodes: [
        {
          id: "gate",
          kind: "condition",
          label: "Check count",
          condition: { file: "answer.json", key: "count", equals: 1000 },
          whenTrue: [],
          otherwise: [],
        },
      ],
    }).replace('"equals": 1000', '"equals": ' + token);
    const node = parseWorkflowSource(source)?.nodes[0];
    expect(node).toMatchObject({ kind: "condition", condition: { equals: value } });
    await writeFile(path.join(workspace, "flow.py"), source);
    const { record } = await store.applyProposal(
      "a".repeat(64),
      { runId: "fixture" },
      {
        summary: "Reusable workflow guidance",
        lessons: [
          {
            id: "review",
            title: "Review",
            guidance: "Check the project shape.",
            status: "verified",
            evidence: "Fixture",
          },
        ],
        scripts: [],
      },
    );
    const publication = publishWorkflowVersion({
      workspace,
      sourcePath: "flow.py",
      source,
      after: record,
      privateText: ["10"],
      readScript: async () => {
        throw new Error("No helper expected");
      },
      verifyTarget: async () => {},
      signal: new AbortController().signal,
    });
    if (failure) {
      await expect(publication).rejects.toThrow(failure);
      expect(await readdir(workspace)).toEqual(["flow.py"]);
    } else {
      const published = await publication;
      expect(published).toMatchObject({
        version: 1,
        path: path.join(workspace, "flow-v1", "flow.py"),
      });
      expect(await readFile(published!.path, "utf8")).toBe(source);
    }
    expect(await readFile(path.join(workspace, "flow.py"), "utf8")).toBe(source);
  },
);

const privateCondition = { synthTag: "fixture", count: 10 };
const nestedPrivateCondition = { context: { entries: [privateCondition] }, empty: [] };
const privateSequence = ["synthetic-sequence-alpha", 73, "synthetic-sequence-beta"];
const conditionWithSequence = { ...privateCondition, sequence: privateSequence };
const nestedPrivateSequence = { payload: { sequence: privateSequence } };
test.each([
  { scenario: "a verbatim copy", conditionValue: privateCondition, blocked: true },
  { scenario: "a reformatted copy", conditionValue: privateCondition, indent: 2, blocked: true },
  {
    scenario: "an object with reordered keys",
    conditionValue: { count: 10, synthTag: "fixture" },
    blocked: true,
  },
  {
    scenario: "an unrelated object",
    conditionValue: { ...privateCondition, count: 100 },
    blocked: false,
  },
  {
    scenario: "a different value type",
    conditionValue: { ...privateCondition, count: "10" },
    blocked: false,
  },
  {
    scenario: "a different array order",
    conditionValue: { ...privateCondition, sequence: privateSequence.toReversed() },
    inputValue: conditionWithSequence,
    blocked: false,
  },
  {
    scenario: "a different string value",
    conditionValue: { ...privateCondition, synthTag: "fixture " },
    blocked: false,
  },
  {
    scenario: "a nested object alone",
    conditionValue: privateCondition,
    inputValue: nestedPrivateCondition,
    blocked: true,
  },
  {
    scenario: "a reformatted nested object",
    conditionValue: privateCondition,
    inputValue: nestedPrivateCondition,
    indent: 2,
    blocked: true,
  },
  {
    scenario: "a nested object with reordered keys",
    conditionValue: { count: 10, synthTag: "fixture" },
    inputValue: nestedPrivateCondition,
    blocked: true,
  },
  {
    scenario: "an unrelated object against a nested input",
    conditionValue: { ...privateCondition, count: 100 },
    inputValue: nestedPrivateCondition,
    blocked: false,
  },
  {
    scenario: "a nested object with a different array order",
    conditionValue: { ...privateCondition, sequence: privateSequence.toReversed() },
    inputValue: { context: { entries: [conditionWithSequence] } },
    blocked: false,
  },
  {
    scenario: "a nested array alone",
    conditionValue: privateSequence,
    inputValue: nestedPrivateSequence,
    blocked: true,
  },
  {
    scenario: "a reformatted nested array inside another array",
    conditionValue: privateSequence,
    inputValue: { payload: [privateSequence] },
    indent: 2,
    blocked: true,
  },
  {
    scenario: "a nested array with reordered elements",
    conditionValue: privateSequence.toReversed(),
    inputValue: nestedPrivateSequence,
    blocked: false,
  },
  {
    scenario: "a nested array with a different element type",
    conditionValue: [privateSequence[0], "73", privateSequence[2]],
    inputValue: nestedPrivateSequence,
    blocked: false,
  },
  {
    scenario: "an empty array against a nested empty array",
    conditionValue: [],
    inputValue: { payload: [] },
    blocked: false,
  },
])(
  "publication checks $scenario of structured input around numbers",
  async ({ scenario, conditionValue, indent, inputValue, blocked }) => {
    const workspace = await realpath(await directory());
    const store = new OptimizationStore(await directory());
    const input = JSON.stringify(inputValue ?? privateCondition);
    const source = workflowSource({
      version: 1,
      nodes: [
        {
          id: "gate",
          kind: "condition",
          label: "Review",
          condition: { file: "answer.json", key: "result", equals: "FIXTURE_PAYLOAD" },
          whenTrue: [],
          otherwise: [],
        },
      ],
    }).replace('"FIXTURE_PAYLOAD"', JSON.stringify(conditionValue, null, indent));
    expect(source.includes(input)).toBe(scenario === "a verbatim copy");
    expect(parseWorkflowSource(source)?.nodes[0]).toMatchObject({
      condition: { equals: conditionValue },
    });
    await writeFile(path.join(workspace, "flow.py"), source);
    const { record } = await store.applyProposal(
      "a".repeat(64),
      { runId: "fixture" },
      {
        summary: "Reusable workflow guidance",
        lessons: [
          {
            id: "review",
            title: "Review",
            guidance: "Check the project shape.",
            status: "verified",
            evidence: "Fixture",
          },
        ],
        scripts: [],
      },
    );
    const publication = publishWorkflowVersion({
      workspace,
      sourcePath: "flow.py",
      source,
      after: record,
      privateText: [input],
      readScript: async () => {
        throw new Error("No helper expected");
      },
      verifyTarget: async () => {},
      signal: new AbortController().signal,
    });
    if (blocked) {
      await expect(publication).rejects.toThrow("run-specific material");
      expect(await readdir(workspace)).toEqual(["flow.py"]);
    } else {
      const version = await publication;
      expect(version).toMatchObject({
        version: 1,
        path: path.join(workspace, "flow-v1", "flow.py"),
      });
      expect(await readFile(version!.path, "utf8")).toBe(source);
    }
    expect(await readFile(path.join(workspace, "flow.py"), "utf8")).toBe(source);
  },
);

test.each(["legal", "removed", "bypass", "changed ID", "Python"] as const)(
  "optimized publication preserves approval constraints: %s",
  async (scenario) => {
    const workspace = await realpath(await directory());
    const gate = { ...approvalStep, onReject: "stop" } as const;
    const finish = { id: "finish", label: "Finish", kind: "end" } as const;
    const original = workflowSource({ version: 1, nodes: [gate, finish] });
    const source =
      scenario === "Python" ? "await approval('Review', {'type': 'boolean'})" : original;
    const nodes: WorkflowDefinition["nodes"] = [finish];
    if (scenario === "bypass") {
      nodes.unshift({
        kind: "condition",
        id: "branch",
        label: "Conditional review",
        condition: { file: "flag.json", equals: true },
        whenTrue: [gate],
        otherwise: [],
      });
    } else if (scenario !== "removed") {
      nodes.unshift({
        ...gate,
        id: scenario === "changed ID" ? "new-gate" : gate.id,
        label: "Review",
      });
    }
    const revisedSource = workflowSource({ version: 1, nodes });
    const sourcePath = "workflow.py";
    await writeFile(path.join(workspace, sourcePath), source);
    const store = new OptimizationStore(await directory());
    const { record } = await store.applyProposal(
      "a".repeat(64),
      { runId: "fixture" },
      {
        summary: "Optimization fixture",
        lessons: [],
        scripts: [],
        revisedSource,
      },
    );
    const publish = (reuseExisting: boolean) =>
      publishWorkflowVersion({
        workspace,
        sourcePath,
        source,
        after: record,
        reuseExisting,
        readScript: async () => {
          throw new Error("Unexpected helper");
        },
        verifyTarget: async () => {},
        signal: new AbortController().signal,
      });
    if (scenario === "legal") {
      const first = await publish(false);
      expect(first).toBeDefined();
      expect(await publish(true)).toEqual(first);
      const opened = await readWorkflowSourceFile(workspace, first!.path);
      expect(parseWorkflowSource(opened.script)?.nodes[0]).toEqual({ ...gate, label: "Review" });
    } else {
      await expect(publish(false)).rejects.toThrow(/approval constraints/);
      await expect(publish(true)).rejects.toThrow(/approval constraints/);
      expect(await readdir(workspace)).toEqual([sourcePath]);
    }
    expect(await readFile(path.join(workspace, sourcePath), "utf8")).toBe(source);
  },
);

test.each([256_000, 256_001])(
  "optimized source respects the UTF-8 byte limit: %i",
  async (size) => {
    const workspace = await realpath(await directory());
    const store = new OptimizationStore(await directory());
    const key = "a".repeat(64);
    const sourcePath = "flow.py";
    const source = workflowSource({ version: 1, nodes: [approvalStep] });
    const padding = size - Buffer.byteLength(source) - 1;
    const revisedSource =
      "#" +
      "é".repeat(Math.floor(padding / 2)) +
      " ".repeat(padding % 2) +
      "\n" +
      source.slice(0, -1);
    expect(Buffer.byteLength(revisedSource)).toBe(size);
    await writeFile(path.join(workspace, sourcePath), source);
    const proposal = { summary: "Boundary fixture", lessons: [], scripts: [], revisedSource };
    const commit = () => store.applyProposal(key, { runId: "fixture" }, proposal);
    const publish = (after: Awaited<ReturnType<typeof commit>>["record"]) =>
      publishWorkflowVersion({
        workspace,
        sourcePath,
        source,
        after,
        readScript: async () => {
          throw new Error("Unexpected helper");
        },
        verifyTarget: async () => {},
        signal: new AbortController().signal,
      });
    if (size === 256_000) {
      const { record } = await commit();
      const version = await publish(record);
      expect(version).toBeDefined();
      expect((await readWorkflowSourceFile(workspace, version!.path)).script).toBe(revisedSource);
    } else {
      const { record } = await store.applyProposal(
        key,
        { runId: "previous" },
        {
          ...proposal,
          revisedSource: undefined,
        },
      );
      await Promise.all([
        expect(commit()).rejects.toThrow(/256 KB/),
        expect(publish({ ...record, revisedSource })).rejects.toThrow(/256 KB/),
      ]);
      expect(await store.load(key)).toEqual(record);
      expect(await readdir(workspace)).toEqual([sourcePath]);
    }
    expect(await readFile(path.join(workspace, sourcePath), "utf8")).toBe(source);
  },
);

test.each(["legal", "changed ID", "promoted", "kept reader binding", "rebound to writer"] as const)(
  "optimized publication preserves existing IDs and read-only access without approvals: %s",
  async (scenario) => {
    const workspace = await realpath(await directory());
    const worker = {
      kind: "create-agent",
      id: "reader",
      label: "Reader",
      access: "read-only",
    } as const;
    const writer = { ...worker, id: "writer", label: "Writer", access: "write" } as const;
    const turn = {
      kind: "agent-turn",
      id: "read",
      label: "Read",
      agent: worker.id,
      prompt: "Read the report",
    } as const;
    const source = workflowSource({ version: 1, nodes: [worker, writer, turn] });
    const revisedWorkerId = scenario === "changed ID" ? "replacement" : worker.id;
    const revisedSource = workflowSource({
      version: 1,
      nodes: [
        {
          ...worker,
          id: revisedWorkerId,
          label: "Read the report",
          access: scenario === "promoted" ? "write" : worker.access,
        },
        writer,
        { ...turn, agent: scenario === "rebound to writer" ? writer.id : revisedWorkerId },
      ],
    });
    const sourcePath = "flow.py";
    await writeFile(path.join(workspace, sourcePath), source);
    const store = new OptimizationStore(await directory());
    const { record } = await store.applyProposal(
      "a".repeat(64),
      { runId: "fixture" },
      {
        summary: "Review fixture",
        revisedSource,
        lessons: [],
        scripts: [],
      },
    );
    const publication = publishWorkflowVersion({
      workspace,
      sourcePath,
      source,
      after: record,
      readScript: async () => {
        throw new Error("Unexpected helper");
      },
      verifyTarget: async () => {},
      signal: new AbortController().signal,
    });
    if (scenario === "legal" || scenario === "kept reader binding") {
      const published = await publication;
      expect(published).toBeDefined();
      expect(await readFile(published!.path, "utf8")).toBe(revisedSource);
    } else {
      await expect(publication).rejects.toThrow(
        scenario === "changed ID" ? "existing node IDs" : "read-only Agent access",
      );
      expect(await readdir(workspace)).toEqual([sourcePath]);
    }
    expect(await readFile(path.join(workspace, sourcePath), "utf8")).toBe(source);
  },
);

async function exerciseResubmittedPublication(source: string, revisedSource?: string) {
  const { runner, root, parent, paseo, create, inspect, handle, coordinator } =
    await retryFixture();
  Object.assign(coordinator, {
    send: async () => {},
    timeline: { refetch: async () => ({ entries: [] }) },
  });
  const filename = "source.py";
  const publishedDirectory = path.join(root, "source-v1");
  await writeFile(path.join(root, filename), source);
  const lesson = {
    id: "check",
    title: "Check input",
    guidance: "Read before writing.",
    status: "verified" as const,
    evidence: "Fixture observation.",
  };
  const script = {
    id: "probe",
    filename: "probe.py",
    description: "Portable check",
    usage: "Run probe.py",
    content: "print('verified')\n",
    status: "verified" as const,
    evidence: "Fixture observation.",
  };
  const proposal = { summary: "Reviewed", revisedSource, lessons: [lesson], scripts: [script] };
  const summaryOnly = { summary: "Summary update" };
  const conflict = { ...proposal, scripts: [{ ...script, content: "print('different')\n" }] };
  const replies = [proposal, proposal, proposal, summaryOnly, proposal, conflict];
  const optimize = vi.fn(async () => ({
    status: "idle" as const,
    lastMessage: JSON.stringify(replies.shift()),
  }));
  create.mockImplementation(async () => ({
    ...handle,
    id: randomUUID(),
    cwd: root,
    closeSession: handle.closeSession,
    archive: async () => {},
    run: optimize,
  }));
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let attempts = 0;
  const replace = vi.mocked(rename).mockImplementation(async (from, to) => {
    if (String(to) === publishedDirectory && ++attempts === 1)
      throw new Error("Fixture publication failed");
    return actual.rename(from, to);
  });
  const complete = () => expect.poll(() => inspect().optimization?.status).toBe("done");
  const rerun = async () => {
    await runner.rerunWorkflow(parent.id, inspect().id, paseo, { autoOptimize: true });
    await complete();
    return inspect();
  };
  const versions = async () => (await readdir(root)).filter((name) => /^source-v\d+$/.test(name));
  const publishedSource = revisedSource ?? source;
  try {
    await runner.openWorkflow(parent.id, { kind: "file", path: filename }, undefined, paseo);
    const first = inspect();
    await runner.approve(parent.id, first.id, first.digest, { autoOptimize: true });
    await complete();
    expect(inspect().optimization).toMatchObject({ versionError: "Fixture publication failed" });
    await expect(lstat(publishedDirectory)).rejects.toMatchObject({ code: "ENOENT" });

    await runner.rerunWorkflow(parent.id, first.id, paseo, { autoOptimize: true });
    await complete();
    const second = inspect();
    expect(second.optimization).toMatchObject({ version: { directory: publishedDirectory } });
    const entry = second.optimization!.version!.path;
    expect((await readWorkflowSourceFile(root, entry)).script).toBe(publishedSource);
    const published = await readWorkflowVersion(entry, publishedSource);
    expect(published?.manifest.lessons).toEqual([
      expect.objectContaining({ id: lesson.id, guidance: lesson.guidance }),
    ]);
    const helper = path.join(publishedDirectory, "scripts", script.filename);
    expect(await readFile(helper, "utf8")).toBe(script.content);
    await expect(runner.retryVersionPublication(parent.id, second.id)).rejects.toThrow(
      "no pending",
    );
    expect(optimize).toHaveBeenCalledTimes(2);

    await runner.rerunWorkflow(parent.id, second.id, paseo, { autoOptimize: true });
    await complete();
    expect(inspect().optimization?.version).toEqual(second.optimization?.version);
    expect(inspect().optimization?.versionError).toBeUndefined();
    expect((await readdir(root)).filter((name) => /^source-v\d+$/.test(name))).toEqual([
      "source-v1",
    ]);
    expect(attempts).toBe(2);
    expect(optimize).toHaveBeenCalledTimes(3);
    const summary = await rerun();
    expect(summary.optimization).toMatchObject({ status: "done", summary: summaryOnly.summary });
    expect(summary.optimization?.version).toBeUndefined();
    expect(summary.optimization?.versionError).toBeUndefined();
    const cache = new OptimizationStore(root);
    expect((await cache.load(summary.optimization!.workflowKey))?.lessons).toEqual([
      expect.objectContaining(lesson),
    ]);
    expect(await versions()).toEqual(["source-v1"]);
    const repeated = await rerun();
    expect(repeated.optimization?.versionError).toBeUndefined();
    expect(repeated.optimization?.version).toEqual(second.optimization?.version);
    expect(await versions()).toEqual(["source-v1"]);

    const different = await rerun();
    expect(different.optimization?.version).toBeUndefined();
    expect(different.optimization?.versionError).toContain("already exists");
    expect(await versions()).toEqual(["source-v1"]);
    expect(await readFile(helper, "utf8")).toBe(script.content);
    expect(await readWorkflowVersion(entry, publishedSource)).toEqual(published);
    expect(optimize).toHaveBeenCalledTimes(6);
    expect(await readFile(path.join(root, filename), "utf8")).toBe(source);
  } finally {
    replace.mockRestore();
    await runner.dispose();
  }
}

test("an identical source revision publishes after a prior run's write failure", async () => {
  await exerciseResubmittedPublication(
    workflowSource({ version: 1, nodes: [end] }),
    workflowSource({ version: 1, nodes: [{ ...end, label: "Reviewed" }] }),
  );
});

test("explicitly resubmitted verified assets publish after a prior run's write failure without a source revision", async () => {
  await exerciseResubmittedPublication("pass\n");
});

// ---- R15-R19 implementation coverage ----
function gitFixture(repo: string) {
  const git = (args: string[], cwd = repo) =>
    execCommand("git", args, { cwd, env: { ...process.env, LC_ALL: "C" } });
  return git;
}

async function backupFixture(options: {
  primaryWait: "unavailable" | "quota" | "business-missing" | "success" | "unknown" | "timeout";
  backupWait?: "unavailable" | "quota" | "success" | "unknown";
  stopPrimary?: boolean;
  outputs?: string[];
  access?: "read-only" | "write";
  primaryCloseError?: string;
  closeFailureState?: "active" | "ended" | "refresh-error";
  primaryErrorText?: string;
  backupErrorText?: string;
  nodes?: WorkflowDefinition["nodes"];
}) {
  const dataRoot = await directory();
  const workspace = await directory();
  const store = new WorkflowStore(dataRoot);
  const access = options.access ?? "read-only";
  const parent = {
    id: randomUUID(),
    cwd: workspace,
    provider: "codex",
    model: "main-model",
    status: "idle",
  } as PaseoAgent;
  const primaryId = randomUUID();
  const backupId = randomUUID();
  let primaryTurn: string | undefined;
  let primaryClosed = false;
  let failPrimaryRefresh = false;
  let primaryCloseError = options.primaryCloseError;
  const primaryAgent: PaseoAgent = {
    id: primaryId,
    cwd: workspace,
    workspaceId: null,
    provider: "codex",
    model: "main-model",
    status: "idle",
    labels: { "agent-orchestration/access": access },
    options:
      access === "write"
        ? { sandbox_mode: "danger-full-access", approval_policy: "never" }
        : { sandbox_mode: "read-only", approval_policy: "never" },
  } as PaseoAgent;
  let currentRunId = "";
  let runner!: Orchestration;
  const primaryHandle = {
    id: primaryId,
    cwd: workspace,
    workspaceId: null,
    refresh: async () => {
      if (failPrimaryRefresh) throw new Error("Provider session inspection unavailable.");
      return {
        agent: (() => {
          let status: "idle" | "running" | "closed" = "idle";
          if (primaryClosed) status = "closed";
          else if (primaryTurn) status = "running";
          return {
            ...primaryAgent,
            status,
            activeTurn:
              primaryTurn && !primaryClosed ? { turnId: primaryTurn, startedAt: null } : null,
          };
        })(),
      };
    },
    startTurn: vi.fn(async () => {
      primaryTurn = "primary-turn";
      return primaryTurn;
    }),
    waitForFinish: vi.fn(async (_timeout: number, turnId?: string) => {
      if (
        (options.primaryWait === "unavailable" ||
          options.primaryWait === "quota" ||
          options.primaryWait === "success") &&
        currentRunId &&
        options.outputs?.length
      )
        await store.write(currentRunId, options.outputs[0]!, "primary-confirmed");
      if (options.primaryWait === "unavailable" || options.primaryWait === "quota") {
        const message =
          options.primaryErrorText ??
          (options.primaryWait === "quota"
            ? "Insufficient quota: 429 quota exhausted"
            : "Service unavailable: HTTP 503 provider outage");
        await runner?.parentTurnEnded(primaryId, turnId ?? null, message);
        return { status: "error", error: message };
      }
      if (options.primaryWait === "unknown")
        return {
          status: "error",
          error: options.primaryErrorText ?? "Service unavailable: HTTP 503 rate limit",
        };
      if (options.primaryWait === "timeout") return { status: "timeout" };
      if (options.primaryWait === "business-missing")
        return { status: "idle", lastMessage: "Finished without required output" };
      return { status: "idle", lastMessage: "Primary finished" };
    }),
    closeSession: vi.fn(async (turnId: string | null) => {
      if (options.stopPrimary && turnId) return;
      if (primaryCloseError) {
        if (options.closeFailureState === "ended") {
          primaryTurn = undefined;
          primaryClosed = true;
        } else if (options.closeFailureState === "refresh-error") {
          failPrimaryRefresh = true;
        }
        throw new Error(primaryCloseError);
      }
      if (turnId) primaryTurn = undefined;
      primaryClosed = true;
    }),
    timeline: { refetch: async () => ({ entries: [] }) },
  };
  let backupTurn: string | undefined;
  const backupAgent: PaseoAgent = {
    id: backupId,
    cwd: workspace,
    workspaceId: null,
    provider: "pi",
    model: "backup-model",
    thinkingOptionId: "low",
    status: "idle",
    labels: { "agent-orchestration/access": "read-only" },
  } as PaseoAgent;
  const backupHandle = {
    id: backupId,
    cwd: workspace,
    workspaceId: null,
    refresh: async () => ({
      agent: {
        ...backupAgent,
        status: backupTurn ? "running" : "idle",
        activeTurn: backupTurn ? { turnId: backupTurn, startedAt: null } : null,
      },
    }),
    startTurn: vi.fn(async () => {
      backupTurn = "backup-turn";
      return backupTurn;
    }),
    waitForFinish: vi.fn(async (_timeout: number, turnId?: string) => {
      backupTurn = undefined;
      if (options.backupWait === "unavailable" || options.backupWait === "quota") {
        const message =
          options.backupErrorText ??
          (options.backupWait === "quota"
            ? "Insufficient quota: backup 429"
            : "Service unavailable: backup HTTP 503 outage");
        await runner?.parentTurnEnded(backupId, turnId ?? null, message);
        return { status: "error", error: message };
      }
      if (options.backupWait === "unknown")
        return {
          status: "error",
          error: options.backupErrorText ?? "Check the original Agent turn before retrying. 503",
        };
      return { status: "idle", lastMessage: "Backup completed" };
    }),
    closeSession: vi.fn(async () => {
      backupTurn = undefined;
    }),
    timeline: { refetch: async () => ({ entries: [] }) },
  };
  const handles = new Map<string, unknown>([
    [primaryId, primaryHandle],
    [backupId, backupHandle],
  ]);
  const create = vi.fn(async () => (create.mock.calls.length === 1 ? primaryHandle : backupHandle));
  const ownerHandle = {
    id: parent.id,
    refresh: async () => ({ agent: parent }),
    timeline: { refetch: async () => ({ entries: [] }) },
    send: vi.fn(async () => {}),
  };
  const listModels = vi.fn(async (provider: string) =>
    provider === "pi"
      ? {
          models: [
            {
              id: "backup-model",
              thinkingOptions: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
          ],
        }
      : {
          models: [
            {
              id: "main-model",
              thinkingOptions: [{ id: "high", label: "High" }],
            },
          ],
        },
  );
  const paseo = {
    agents: {
      create,
      ref: (id: string) => (id === parent.id ? ownerHandle : handles.get(id)),
    },
    providers: { listModels },
    config: {
      get: async () => ({
        config: {
          agentProfiles: [
            {
              id: "main-profile",
              name: "Main Profile",
              provider: "codex",
              model: "main-model",
              thinkingOptionId: "high",
            },
            {
              id: "backup-profile",
              name: "Backup Profile",
              provider: "pi",
              model: "backup-model",
              thinkingOptionId: "low",
            },
          ],
        },
      }),
    },
  } as unknown as PaseoApi;
  runner = new Orchestration(dataRoot);
  const nodes: WorkflowDefinition["nodes"] = options.nodes ?? [
    {
      kind: "create-agent",
      id: "worker",
      label: "Worker",
      access,
      provider: "codex",
      model: "main-model",
      backup: { provider: "pi", model: "backup-model", thinking: "low" },
    },
    {
      kind: "agent-turn",
      id: "work",
      label: "Work",
      agent: "worker",
      prompt: "Do the work",
      ...(options.outputs?.length ? { outputs: options.outputs } : {}),
    },
  ];
  async function launch() {
    const script = workflowSource({ version: 1, nodes });
    await runner.launch(
      parent.id,
      { mode: "workflow", request: "Backup", script, forceReview: true },
      paseo,
    );
    const draft = runner.inspect(parent.id)!;
    currentRunId = draft.id;
    await runner.approve(parent.id, draft.id, draft.digest, {
      autoOptimize: false,
      autoRetry: false,
    });
    return draft.id;
  }
  return {
    dataRoot,
    workspace,
    store,
    parent,
    paseo,
    runner,
    nodes,
    primaryId,
    backupId,
    primaryHandle,
    backupHandle,
    create,
    listModels,
    launch,
    inspect: () => runner.inspect(parent.id)!,
    allowPrimaryRefresh: () => {
      failPrimaryRefresh = false;
    },
    clearPrimaryCloseError: () => {
      primaryCloseError = undefined;
    },
  };
}

test("R15 create-agent backup configuration round-trips and preserves legacy single-Agent nodes", () => {
  const withBackup = workflowDefinition.parse({
    version: 1,
    nodes: [
      {
        kind: "create-agent",
        id: "worker",
        label: "Worker",
        access: "write",
        provider: "pi",
        model: "main-model",
        thinking: "high",
        backup: { profile: "backup-profile", model: "backup-model", thinking: "low" },
      },
      { kind: "agent-turn", id: "work", label: "Work", agent: "worker", prompt: "Do it" },
    ],
  });
  expect(parseWorkflowSource(workflowSource(withBackup))).toEqual(withBackup);
  expect(
    workflowDefinition.safeParse({
      version: 1,
      nodes: [
        {
          kind: "create-agent",
          id: "worker",
          label: "Worker",
          access: "write",
          backup: { provider: "pi", profile: "profile" },
        },
      ],
    }).success,
  ).toBe(false);
  expect(
    workflowDefinition.parse({
      version: 1,
      nodes: [
        { kind: "create-agent", id: "worker", label: "Worker", access: "write" },
        { kind: "agent-turn", id: "work", label: "Work", agent: "worker", prompt: "Do it" },
      ],
    }).nodes[0],
  ).toMatchObject({ kind: "create-agent", access: "write" });
});

test("R15 switches to the backup only on a confirmed provider outage and keeps confirmed artifacts", async () => {
  const fixture = await backupFixture({
    primaryWait: "unavailable",
    backupWait: "success",
    outputs: ["result.md"],
  });
  try {
    const id = await fixture.launch();
    await vi.waitFor(async () => expect((await fixture.store.load(id))?.run.status).toBe("done"));
    const run = (await fixture.store.load(id))!.run;
    const step = run.execution!.find((item) => item.key === "work");
    expect(step).toMatchObject({
      status: "done",
      activeTarget: "backup",
      backupAgentId: fixture.backupId,
      result: "Backup completed",
    });
    expect(step?.switchReason).toMatch(/service unavailable/i);
    expect(step?.switchReason).not.toMatch(/quota/i);
    expect(step?.switches?.[0]).toMatchObject({
      role: "backup",
      agentId: fixture.backupId,
      provider: "pi",
      model: "backup-model",
      thinking: "low",
    });
    expect(fixture.primaryHandle.startTurn).toHaveBeenCalledTimes(1);
    expect(fixture.backupHandle.startTurn).toHaveBeenCalledTimes(1);
    expect(fixture.primaryHandle.closeSession).toHaveBeenCalledWith("primary-turn");
    expect(fixture.create).toHaveBeenCalledTimes(2);
    expect(run.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentId: fixture.backupId,
          provider: "pi",
          model: "backup-model",
          thinking: "low",
        }),
      ]),
    );
    expect(run.preflight?.status).toBe("passed");
    expect(await fixture.store.read(id, "result.md")).toBe("primary-confirmed");
    expect(await fixture.store.owns(fixture.workspace, id + ":work")).toBe(false);
  } finally {
    await fixture.runner.dispose();
  }
});

test("R15 keeps business failures on the primary and blocks without looping when both Agents are unavailable", async () => {
  const business = await backupFixture({
    primaryWait: "business-missing",
    outputs: ["missing.md"],
  });
  try {
    const id = await business.launch();
    await vi.waitFor(async () =>
      expect((await business.store.load(id))?.run.status).toBe("failed"),
    );
    const run = (await business.store.load(id))!.run;
    expect(run.error).toMatch(/did not publish|missing\.md/);
    expect(run.execution!.find((item) => item.key === "work")).toMatchObject({
      activeTarget: "primary",
      status: "failed",
    });
    expect(business.create).toHaveBeenCalledTimes(1);
    expect(business.backupHandle.startTurn).not.toHaveBeenCalled();
  } finally {
    await business.runner.dispose();
  }
  const unavailable = await backupFixture({
    primaryWait: "unavailable",
    backupWait: "unavailable",
  });
  try {
    const id = await unavailable.launch();
    await vi.waitFor(async () =>
      expect((await unavailable.store.load(id))?.run.status).toBe("failed"),
    );
    const run = (await unavailable.store.load(id))!.run;
    expect(run.error).toMatch(/Both the primary and backup Agents are unavailable/);
    expect(unavailable.primaryHandle.startTurn).toHaveBeenCalledTimes(1);
    expect(unavailable.backupHandle.startTurn).toHaveBeenCalledTimes(1);
    expect(unavailable.create).toHaveBeenCalledTimes(2);
  } finally {
    await unavailable.runner.dispose();
  }
});

test("R15 does not switch while the original attempt still cannot be stopped", async () => {
  const fixture = await backupFixture({
    primaryWait: "unavailable",
    stopPrimary: true,
  });
  try {
    const id = await fixture.launch();
    await vi.waitFor(async () => expect((await fixture.store.load(id))?.run.status).toBe("failed"));
    const run = (await fixture.store.load(id))!.run;
    expect(run.error).toMatch(/could not be stopped|still active/i);
    expect(fixture.create).toHaveBeenCalledTimes(1);
    expect(fixture.backupHandle.startTurn).not.toHaveBeenCalled();
    expect(run.execution!.find((item) => item.key === "work")).toMatchObject({
      activeTarget: "primary",
    });
  } finally {
    await fixture.runner.dispose();
  }
});

test("R16 preflight reports inherited thinking incompatibility and environment mismatch before business dispatch", async () => {
  const fixture = await retryFixture();
  const previousHost = process.env.PASEO_WORKFLOW_HOST;
  const previousCompile = process.env.PASEO_WORKFLOW_COMPILE_SOURCE;
  try {
    fixture.nodes.splice(
      0,
      fixture.nodes.length,
      { kind: "create-agent", id: "worker", label: "Worker", access: "read-only" },
      {
        kind: "agent-turn",
        id: "work",
        label: "Work",
        agent: "worker",
        prompt: "Do the work",
      },
    );
    process.env.PASEO_WORKFLOW_HOST = "daemon";
    process.env.PASEO_WORKFLOW_COMPILE_SOURCE = "local";
    const script = workflowSource({
      version: 1,
      environment: { host: "isolated", compileSource: "workspace" },
      nodes: fixture.nodes,
    });
    await fixture.runner.launch(
      fixture.parent.id,
      { mode: "workflow", request: "Preflight", script, forceReview: true },
      fixture.paseo,
    );
    const draft = fixture.inspect();
    await fixture.runner.approve(fixture.parent.id, draft.id, draft.digest, {
      autoOptimize: false,
      autoRetry: false,
    });
    await vi.waitFor(async () => {
      expect((await fixture.store.load(draft.id))?.run.status).toBe("failed");
    });
    const failed = (await fixture.store.load(draft.id))!.run;
    expect(failed.error).toContain("preflight failed");
    expect(failed.preflight?.status).toBe("failed");
    expect(failed.preflight?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "host", status: "incompatible" }),
        expect.objectContaining({ kind: "compileSource", status: "incompatible" }),
      ]),
    );
    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.handle.startTurn).not.toHaveBeenCalled();

    process.env.PASEO_WORKFLOW_HOST = "isolated";
    process.env.PASEO_WORKFLOW_COMPILE_SOURCE = "workspace";
    await fixture.runner.launch(
      fixture.parent.id,
      { mode: "workflow", request: "Preflight fixed", script, forceReview: true },
      fixture.paseo,
    );
    const fixed = fixture.inspect();
    await fixture.runner.approve(fixture.parent.id, fixed.id, fixed.digest, {
      autoOptimize: false,
      autoRetry: false,
    });
    await vi.waitFor(async () =>
      expect((await fixture.store.load(fixed.id))?.run.status).toBe("done"),
    );
    expect((await fixture.store.load(fixed.id))!.run.preflight?.status).toBe("passed");
    expect(fixture.create).toHaveBeenCalledTimes(1);
  } finally {
    if (previousHost === undefined) delete process.env.PASEO_WORKFLOW_HOST;
    else process.env.PASEO_WORKFLOW_HOST = previousHost;
    if (previousCompile === undefined) delete process.env.PASEO_WORKFLOW_COMPILE_SOURCE;
    else process.env.PASEO_WORKFLOW_COMPILE_SOURCE = previousCompile;
    await fixture.runner.dispose();
  }
});

test("R16 preflight blocks a child Agent inheriting an unsupported low thinking level and starts after correction", async () => {
  const fixture = await retryFixture();
  try {
    fixture.parent.thinkingOptionId = "low";
    fixture.paseo.providers.listModels = vi.fn(async () => ({
      models: [{ id: "test", thinkingOptions: [{ id: "high", label: "High" }] }],
    })) as unknown as PaseoApi["providers"]["listModels"];
    fixture.nodes.splice(
      0,
      fixture.nodes.length,
      { kind: "create-agent", id: "worker", label: "Worker", access: "read-only" },
      {
        kind: "agent-turn",
        id: "work",
        label: "Work",
        agent: "worker",
        prompt: "Do the work",
      },
    );
    const id = await fixture.launch();
    await vi.waitFor(async () => expect((await fixture.store.load(id))?.run.status).toBe("failed"));
    const run = (await fixture.store.load(id))!.run;
    expect(run.preflight?.status).toBe("failed");
    expect(run.preflight?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: "worker",
          target: "primary",
          kind: "thinking",
          status: "incompatible",
          config: expect.objectContaining({ thinking: "low" }),
        }),
      ]),
    );
    expect(fixture.create).not.toHaveBeenCalled();
    expect(fixture.handle.startTurn).not.toHaveBeenCalled();

    fixture.nodes[0] = {
      kind: "create-agent",
      id: "worker",
      label: "Worker",
      access: "read-only",
      thinking: "high",
    };
    const fixedId = await fixture.launch();
    await vi.waitFor(async () =>
      expect((await fixture.store.load(fixedId))?.run.status).toBe("done"),
    );
    expect((await fixture.store.load(fixedId))!.run.preflight?.status).toBe("passed");
    expect(fixture.create).toHaveBeenCalledTimes(1);
    expect(fixture.handle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    await fixture.runner.dispose();
  }
});

test("R16 distinguishes unknown model catalogs from incompatible thinking", async () => {
  const parent = { id: randomUUID(), cwd: "/workspace", provider: "codex" } as PaseoAgent;
  const unknown = {
    providers: { listModels: async () => ({ error: "catalog offline", models: [] }) },
  } as unknown as PaseoApi;
  const checked = await checkWorkerTarget(unknown, parent, {
    key: "worker",
    provider: "pi",
    thinking: "low",
    structured: true,
  });
  expect(checked.status).toBe("unknown");
  expect(checked.checks[0]).toMatchObject({ kind: "model", status: "unknown" });
  const incompatible = {
    providers: {
      listModels: async () => ({
        models: [{ id: "test", thinkingOptions: [{ id: "high", label: "High" }] }],
      }),
    },
  } as unknown as PaseoApi;
  const outcome = await checkWorkerTarget(incompatible, parent, {
    key: "worker",
    model: "test",
    thinking: "low",
    structured: true,
  });
  expect(outcome.status).toBe("incompatible");
  expect(outcome.checks).toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: "thinking", status: "incompatible" })]),
  );
});

test("R17 rechecks the original turn after a lost receipt and pauses when the outcome stays unknown", async () => {
  const fixture = await retryFixture();
  fixture.nodes.splice(
    0,
    fixture.nodes.length,
    { kind: "create-agent", id: "worker", label: "Worker", access: "read-only" },
    { kind: "agent-turn", id: "work", label: "Work", agent: "worker", prompt: "Finish" },
  );
  fixture.handle.waitForFinish
    .mockRejectedValueOnce(new Error("network disconnected"))
    .mockResolvedValueOnce({ status: "idle", lastMessage: "Saved result" });
  try {
    const id = await fixture.launch({ autoOptimize: false, autoRetry: false });
    await vi.waitFor(async () => expect((await fixture.store.load(id))?.run.status).toBe("done"));
    const run = (await fixture.store.load(id))!.run;
    expect(run.execution!.find((item) => item.key === "work")?.result).toBe("Saved result");
    expect(fixture.handle.startTurn).toHaveBeenCalledTimes(1);
    expect(fixture.handle.waitForFinish).toHaveBeenCalledTimes(2);
  } finally {
    await fixture.runner.dispose();
  }
  const unknown = await retryFixture();
  unknown.nodes.splice(
    0,
    unknown.nodes.length,
    { kind: "create-agent", id: "worker", label: "Worker", access: "read-only" },
    { kind: "agent-turn", id: "work", label: "Work", agent: "worker", prompt: "Finish" },
  );
  unknown.handle.waitForFinish.mockRejectedValue(new Error("network disconnected"));
  try {
    const id = await unknown.launch({ autoOptimize: false, autoRetry: false });
    await vi.waitFor(async () => expect((await unknown.store.load(id))?.run.status).toBe("failed"));
    const run = (await unknown.store.load(id))!.run;
    const step = run.execution!.find((item) => item.key === "work");
    expect(step?.reconcile).toMatchObject({ kind: "turn", status: "unknown" });
    expect(run.error).toMatch(/Check the original Agent/);
    expect(unknown.handle.startTurn).toHaveBeenCalledTimes(1);
    expect(unknown.handle.waitForFinish).toHaveBeenCalledTimes(2);
  } finally {
    await unknown.runner.dispose();
  }
});

test("R18 binds reports and cleanup receipts to execution IDs and classifies evidence", async () => {
  const root = await realpath(await directory());
  const executor = new VerificationExecutor();
  const environment = {
    host: "daemon",
    cwd: root,
    toolchain: process.execPath,
    compileSource: "workspace",
  };
  const firstDir = await mkdtemp(path.join(root, "verify-a-"));
  const secondDir = await mkdtemp(path.join(root, "verify-b-"));
  await writeFile(path.join(firstDir, "report.txt"), "pass");
  await writeFile(path.join(secondDir, "keep.txt"), "keep");
  const first = executor.create({
    executionId: "exec-current",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "verify",
    round: 2,
    sourceVersion: "rev-a",
    environment,
    temporaryDirectories: [firstDir],
    status: "running",
    startedAt: 1,
  });
  executor.attachReport(first.executionId, {
    path: "report.txt",
    summary: "passed",
    status: "passed",
  });
  expect(() =>
    executor.attachReport(first.executionId, { executionId: "exec-other", path: "wrong.txt" }),
  ).toThrow(/belongs to execution/);
  await expect(executor.cleanup(first.executionId, secondDir)).rejects.toThrow(
    /not registered to execution/,
  );
  expect(await readFile(path.join(secondDir, "keep.txt"), "utf8")).toBe("keep");
  const receipt = await executor.cleanup(first.executionId, firstDir);
  expect(receipt).toMatchObject({ executionId: "exec-current", status: "removed" });
  await expect(
    executor.attachCleanupReceipt(first.executionId, { ...receipt, executionId: "exec-other" }),
  ).rejects.toThrow(/belongs to execution/);
  expect(await readdir(firstDir).catch(() => "missing")).toBe("missing");
  expect(await readFile(path.join(secondDir, "keep.txt"), "utf8")).toBe("keep");
  const aliasTarget = await mkdtemp(path.join(root, "verify-alias-real-"));
  await writeFile(path.join(aliasTarget, "alias.txt"), "alias");
  const aliasLink = path.join(root, "verify-alias-link");
  await symlink(aliasTarget, aliasLink);
  const aliasExecution = executor.create({
    executionId: "exec-alias",
    runId: "run-1",
    nodeId: "verify",
    round: 2,
    sourceVersion: "rev-a",
    environment,
    temporaryDirectories: [aliasLink],
    status: "running",
    startedAt: 1,
  });
  const aliasReceipt = await executor.cleanup(aliasExecution.executionId, aliasLink);
  expect(aliasReceipt.directory).toBe(aliasTarget);
  expect(await readdir(aliasTarget).catch(() => "missing")).toBe("missing");
  await expect(
    executor.attachCleanupReceipt(aliasExecution.executionId, {
      executionId: aliasExecution.executionId,
      directory: aliasTarget,
      status: "removed",
      at: 2,
    }),
  ).resolves.toBe(aliasExecution);

  const missing = executor.create({
    executionId: "exec-missing",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "verify",
    round: 2,
    sourceVersion: "rev-a",
    environment,
    status: "running",
    startedAt: 1,
  });
  const reused = executor.create({
    executionId: "exec-reused",
    runId: "run-other",
    nodeId: "verify",
    nodeKey: "verify",
    round: 2,
    sourceVersion: "rev-a",
    environment,
    status: "passed",
    startedAt: 1,
  });
  executor.attachReport(reused.executionId, { path: "old-report", status: "passed" });
  const history = executor.create({
    executionId: "exec-history",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "verify",
    round: 1,
    sourceVersion: "rev-old",
    environment,
    status: "passed",
    startedAt: 1,
  });
  executor.attachReport(history.executionId, { path: "old-round", status: "passed" });
  const crossRound = executor.create({
    executionId: "exec-cross-round",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "loop:1/verify",
    round: 1,
    sourceVersion: "rev-a",
    environment,
    status: "passed",
    startedAt: 1,
  });
  executor.attachReport(crossRound.executionId, { path: "earlier-same-version", status: "passed" });
  const futureRound = executor.create({
    executionId: "exec-future-round",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "verify",
    round: 3,
    sourceVersion: "rev-a",
    environment,
    status: "passed",
    startedAt: 1,
  });
  executor.attachReport(futureRound.executionId, { path: "future-round", status: "passed" });
  const wrongEnv = executor.create({
    executionId: "exec-env",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "verify",
    round: 2,
    sourceVersion: "rev-a",
    environment: { ...environment, host: "local" },
    status: "passed",
    startedAt: 1,
  });
  executor.attachReport(wrongEnv.executionId, { path: "local-report", status: "passed" });
  const wrongSource = executor.create({
    executionId: "exec-source",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "verify",
    round: 2,
    sourceVersion: "rev-b",
    environment,
    status: "passed",
    startedAt: 1,
  });
  executor.attachReport(wrongSource.executionId, { path: "other-source", status: "passed" });
  const mismatchedReceipt = executor.create({
    executionId: "exec-receipt-ok",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "verify",
    round: 2,
    sourceVersion: "rev-a",
    environment,
    status: "passed",
    startedAt: 1,
  });
  executor.attachReport(mismatchedReceipt.executionId, { path: "ok", status: "passed" });
  const badReceipt = executor.create({
    executionId: "exec-receipt-bad",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "verify",
    round: 2,
    sourceVersion: "rev-a",
    environment,
    status: "passed",
    startedAt: 1,
  });
  executor.attachReport(badReceipt.executionId, { path: "ok", status: "passed" });
  badReceipt.cleanups = [
    { receiptId: "r", executionId: "exec-other", directory: root, status: "removed", at: 1 },
  ];
  const wrongInstance = executor.create({
    executionId: "exec-wrong-instance",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "loop:9/verify",
    round: 2,
    sourceVersion: "rev-a",
    environment,
    status: "passed",
    startedAt: 1,
  });
  executor.attachReport(wrongInstance.executionId, { path: "wrong-instance", status: "passed" });
  const missingInstance = executor.create({
    executionId: "exec-missing-instance",
    runId: "run-1",
    nodeId: "verify",
    round: 2,
    sourceVersion: "rev-a",
    environment,
    status: "passed",
    startedAt: 1,
  });
  executor.attachReport(missingInstance.executionId, {
    path: "missing-instance",
    status: "passed",
  });
  const assessments = classifyVerificationEvidence(
    [
      first,
      missing,
      reused,
      history,
      crossRound,
      futureRound,
      wrongEnv,
      wrongSource,
      mismatchedReceipt,
      badReceipt,
      wrongInstance,
      missingInstance,
    ],
    {
      runId: "run-1",
      nodeId: "verify",
      nodeKey: "verify",
      round: 2,
      sourceVersion: "rev-a",
      environment,
    },
  );
  const byId = Object.fromEntries(assessments.map((item) => [item.executionId, item]));
  expect(byId["exec-current"]?.classification).toBe("actual-run");
  expect(byId["exec-missing"]?.classification).toBe("missing");
  expect(byId["exec-reused"]).toMatchObject({
    classification: "same-version-reference",
    original: { runId: "run-other" },
  });
  expect(byId["exec-history"]?.classification).toBe("history");
  expect(byId["exec-cross-round"]).toMatchObject({
    classification: "same-version-reference",
    original: { runId: "run-1", nodeId: "verify", round: 1 },
    reasons: expect.arrayContaining([expect.stringContaining("Earlier round 1")]),
  });
  expect(byId["exec-future-round"]?.classification).toBe("mismatch");
  expect(byId["exec-env"]?.classification).toBe("mismatch");
  expect(byId["exec-source"]?.classification).toBe("mismatch");
  expect(byId["exec-receipt-bad"]).toMatchObject({
    classification: "mismatch",
    reasons: expect.arrayContaining([
      expect.stringContaining("Cleanup receipt belongs to another"),
    ]),
  });
  expect(byId["exec-receipt-ok"]?.classification).toBe("actual-run");
  expect(byId["exec-wrong-instance"]).toMatchObject({
    classification: "mismatch",
    reasons: expect.arrayContaining([expect.stringContaining("Execution key loop:9/verify")]),
  });
  expect(byId["exec-missing-instance"]).toMatchObject({
    classification: "mismatch",
    reasons: expect.arrayContaining([expect.stringContaining("Missing execution instance key")]),
  });

  const fixture = await reviewFixture([approvalStep]);
  const verifyDir = await mkdtemp(path.join(fixture.root, "verify-persist-"));
  await writeFile(path.join(verifyDir, "tmp.txt"), "tmp");
  const audit = await fixture.runner.addVerification(fixture.parent.id, fixture.run.id, {
    executionId: "exec-persist",
    runId: fixture.run.id,
    nodeId: "ask",
    nodeKey: "ask",
    round: 1,
    sourceVersion: fixture.run.digest!,
    environment: {
      host: "daemon",
      cwd: fixture.root,
      toolchain: process.execPath,
      compileSource: "workspace",
    },
    temporaryDirectories: [verifyDir],
    status: "running",
    startedAt: 1,
  });
  expect(audit.executionId).toBe("exec-persist");
  await fixture.runner.recordVerificationReport(fixture.parent.id, fixture.run.id, "exec-persist", {
    path: "report.json",
    status: "passed",
  });
  await expect(
    fixture.runner.recordVerificationCleanup(fixture.parent.id, fixture.run.id, "exec-persist", {
      executionId: "other",
      directory: verifyDir,
      status: "removed",
      at: 1,
    }),
  ).rejects.toThrow(/belongs to execution/);
  await fixture.runner.recordVerificationCleanup(
    fixture.parent.id,
    fixture.run.id,
    "exec-persist",
    {
      receiptId: "receipt-1",
      executionId: "exec-persist",
      directory: verifyDir,
      status: "removed",
      at: 2,
    },
  );
  const aliasDir = await mkdtemp(path.join(fixture.root, "verify-persist-alias-"));
  await writeFile(path.join(aliasDir, "tmp.txt"), "tmp");
  const aliasPath = path.join(fixture.root, "verify-persist-link");
  await symlink(aliasDir, aliasPath);
  await fixture.runner.addVerification(fixture.parent.id, fixture.run.id, {
    executionId: "exec-alias-persist",
    runId: fixture.run.id,
    nodeId: "ask",
    nodeKey: "ask",
    round: 1,
    sourceVersion: fixture.run.digest!,
    environment: {
      host: "daemon",
      cwd: fixture.root,
      toolchain: process.execPath,
      compileSource: "workspace",
    },
    temporaryDirectories: [aliasPath],
    status: "running",
    startedAt: 1,
  });
  await fixture.runner.recordVerificationCleanup(
    fixture.parent.id,
    fixture.run.id,
    "exec-alias-persist",
    {
      receiptId: "receipt-alias",
      executionId: "exec-alias-persist",
      directory: aliasDir,
      status: "removed",
      at: 2,
    },
  );
  await rm(verifyDir, { recursive: true, force: true });
  const saved = (await fixture.store.load(fixture.run.id))!.run;
  expect(saved.verifications?.[0]).toMatchObject({
    executionId: "exec-persist",
    report: { executionId: "exec-persist", status: "passed" },
    cleanups: [{ executionId: "exec-persist", receiptId: "receipt-1" }],
  });
  expect(
    saved.verifications?.find((item) => item.executionId === "exec-alias-persist"),
  ).toMatchObject({
    cleanups: [{ executionId: "exec-alias-persist", receiptId: "receipt-alias" }],
  });
  expect(saved.verificationContext).toMatchObject({
    runId: fixture.run.id,
    nodeId: "ask",
    nodeKey: "ask",
    round: 1,
  });
  await fixture.runner.dispose();
});

test("R15 switches on explicit quota exhaustion but not for unknown receipts, timeout or already completed attempts", async () => {
  const quota = await backupFixture({ primaryWait: "quota", backupWait: "success" });
  try {
    const id = await quota.launch();
    await vi.waitFor(async () => expect((await quota.store.load(id))?.run.status).toBe("done"));
    const run = (await quota.store.load(id))!.run;
    const step = run.execution!.find((item) => item.key === "work");
    expect(step).toMatchObject({ status: "done", activeTarget: "backup" });
    expect(step?.switchReason).toMatch(/insufficient quota|quota exhausted/i);
    expect(step?.switchReason).not.toMatch(/service unavailable/i);
    expect(quota.primaryHandle.startTurn).toHaveBeenCalledTimes(1);
    expect(quota.backupHandle.startTurn).toHaveBeenCalledTimes(1);
    expect(quota.create).toHaveBeenCalledTimes(2);
  } finally {
    await quota.runner.dispose();
  }
  const unknown = await backupFixture({ primaryWait: "unknown", outputs: ["result.md"] });
  try {
    const id = await unknown.launch();
    await vi.waitFor(async () => expect((await unknown.store.load(id))?.run.status).toBe("failed"));
    const run = (await unknown.store.load(id))!.run;
    const step = run.execution!.find((item) => item.key === "work");
    expect(step).toMatchObject({ activeTarget: "primary", status: "failed" });
    expect(step?.reconcile).toMatchObject({ kind: "turn", status: "unknown" });
    expect(run.error).toMatch(/Check the original Agent/);
    expect(unknown.create).toHaveBeenCalledTimes(1);
    expect(unknown.backupHandle.startTurn).not.toHaveBeenCalled();
    expect(unknown.primaryHandle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    await unknown.runner.dispose();
  }
  const timeout = await backupFixture({ primaryWait: "timeout" });
  try {
    const id = await timeout.launch();
    await vi.waitFor(async () => expect((await timeout.store.load(id))?.run.status).toBe("failed"));
    expect(timeout.create).toHaveBeenCalledTimes(1);
    expect(timeout.backupHandle.startTurn).not.toHaveBeenCalled();
    expect(
      (await timeout.store.load(id))!.run.execution!.find((item) => item.key === "work"),
    ).toMatchObject({ activeTarget: "primary" });
  } finally {
    await timeout.runner.dispose();
  }
  const completed = await backupFixture({
    primaryWait: "success",
    access: "write",
    outputs: ["result.md"],
    primaryCloseError: "Service unavailable: HTTP 503 close failure",
  });
  try {
    const id = await completed.launch();
    await vi.waitFor(async () =>
      expect((await completed.store.load(id))?.run.status).toBe("failed"),
    );
    const run = (await completed.store.load(id))!.run;
    const step = run.execution!.find((item) => item.key === "work");
    expect(step).toMatchObject({ activeTarget: "primary", result: "Primary finished" });
    expect(run.error).toMatch(/close failure/);
    expect(completed.create).toHaveBeenCalledTimes(1);
    expect(completed.backupHandle.startTurn).not.toHaveBeenCalled();
    expect(await completed.store.read(id, "result.md")).toBe("primary-confirmed");
  } finally {
    await completed.runner.dispose();
  }
});

test("R15 profile activeConfig persists for primary and backup profile switches across reload", async () => {
  const primary = await backupFixture({
    primaryWait: "success",
    nodes: [
      {
        kind: "create-agent",
        id: "worker",
        label: "Worker",
        access: "read-only",
        profile: "main-profile",
      },
      { kind: "agent-turn", id: "work", label: "Work", agent: "worker", prompt: "Do it" },
    ],
  });
  let primaryRunId = "";
  try {
    primaryRunId = await primary.launch();
    await vi.waitFor(async () =>
      expect((await primary.store.load(primaryRunId))?.run.status).toBe("done"),
    );
    const saved = (await primary.store.load(primaryRunId))!.run;
    const workerConfigStep = saved.execution!.find((item) => item.key === "worker");
    expect(workerConfigStep?.activeConfig).toMatchObject({
      provider: "codex",
      profile: "main-profile",
      model: "main-model",
    });
  } finally {
    await primary.runner.dispose();
  }
  const reopenedPrimary = new Orchestration(primary.dataRoot);
  try {
    await reopenedPrimary.restore(primary.paseo);
    const restored = reopenedPrimary.inspect(primary.parent.id)!;
    expect(restored.execution!.find((item) => item.key === "worker")?.activeConfig).toMatchObject({
      provider: "codex",
      profile: "main-profile",
    });
  } finally {
    await reopenedPrimary.dispose();
  }

  const backup = await backupFixture({
    primaryWait: "unavailable",
    backupWait: "success",
    nodes: [
      {
        kind: "create-agent",
        id: "worker",
        label: "Worker",
        access: "read-only",
        profile: "main-profile",
        backup: { profile: "backup-profile" },
      },
      { kind: "agent-turn", id: "work", label: "Work", agent: "worker", prompt: "Do it" },
    ],
  });
  let backupRunId = "";
  try {
    backupRunId = await backup.launch();
    await vi.waitFor(async () =>
      expect((await backup.store.load(backupRunId))?.run.status).toBe("done"),
    );
    const saved = (await backup.store.load(backupRunId))!.run;
    const step = saved.execution!.find((item) => item.key === "work");
    expect(step).toMatchObject({
      activeTarget: "backup",
      activeConfig: {
        provider: "pi",
        profile: "backup-profile",
        model: "backup-model",
        thinking: "low",
      },
    });
    expect(step?.switches?.[0]).toMatchObject({ profile: "backup-profile", provider: "pi" });
  } finally {
    await backup.runner.dispose();
  }
  const reopenedBackup = new Orchestration(backup.dataRoot);
  try {
    await reopenedBackup.restore(backup.paseo);
    const restored = reopenedBackup.inspect(backup.parent.id)!;
    expect(restored.execution!.find((item) => item.key === "work")).toMatchObject({
      activeTarget: "backup",
      activeConfig: { provider: "pi", profile: "backup-profile" },
    });
  } finally {
    await reopenedBackup.dispose();
  }
});

test("R16 preflight toolchain matching supports names, path suffixes and exact paths while respecting segment and unknown values", async () => {
  const parent = { id: randomUUID(), cwd: "/workspace", provider: "codex" } as PaseoAgent;
  const paseo = {
    providers: { listModels: async () => ({ models: [{ id: "test" }] }) },
  } as unknown as PaseoApi;
  const env = { PASEO_WORKFLOW_TOOLCHAIN: "/usr/local/bin/node" };
  for (const [toolchain, compatible] of [
    ["node", true],
    ["bin/node", true],
    ["/usr/local/bin/node", true],
    ["/usr/local/bin", false],
    ["in/node", false],
    ["ode", false],
    ["/other/bin/node", false],
    ["unknown", false],
  ] as const) {
    const definition = workflowDefinition.parse({
      version: 1,
      environment: { toolchain },
      nodes: [],
    });
    const preflightResult = await runWorkflowPreflight({
      definition,
      parent,
      paseo,
      cwd: "/workspace",
      env,
    });
    expect(preflightResult.checks.find((check) => check.kind === "toolchain")?.status).toBe(
      compatible ? "compatible" : "incompatible",
    );
  }
});

test("R17 close success, explicit failure and unknown keep confirmed work and reuse it without redispatch", async () => {
  const nodes: WorkflowDefinition["nodes"] = [
    {
      kind: "create-agent",
      id: "worker",
      label: "Worker",
      access: "write",
      provider: "codex",
      model: "main-model",
      backup: { provider: "pi", model: "backup-model", thinking: "low" },
    },
    {
      kind: "agent-turn",
      id: "work",
      label: "Work",
      agent: "worker",
      prompt: "Do the work",
      outputs: ["result.md"],
    },
    {
      kind: "condition",
      id: "consume",
      label: "Consume",
      condition: { file: "result.md", equals: "primary-confirmed" },
      whenTrue: [],
      otherwise: [],
    },
  ];
  const closedOk = await backupFixture({ primaryWait: "success", outputs: ["result.md"], nodes });
  try {
    const id = await closedOk.launch();
    await vi.waitFor(async () => expect((await closedOk.store.load(id))?.run.status).toBe("done"));
    const run = (await closedOk.store.load(id))!.run;
    expect(run.execution!.find((item) => item.key === "work")).toMatchObject({
      status: "done",
      result: "Primary finished",
      close: { status: "closed" },
    });
    expect(run.execution!.find((item) => item.key === "consume")?.decision).toBe(true);
    expect(closedOk.primaryHandle.startTurn).toHaveBeenCalledTimes(1);
    expect(closedOk.create).toHaveBeenCalledTimes(1);
    expect(closedOk.backupHandle.startTurn).not.toHaveBeenCalled();
    expect(await closedOk.store.owns(closedOk.workspace, id + ":work")).toBe(false);
  } finally {
    await closedOk.runner.dispose();
  }

  const explicitFailure = await backupFixture({
    primaryWait: "success",
    outputs: ["result.md"],
    nodes,
    access: "write",
    primaryCloseError: "Provider close failed explicitly",
    closeFailureState: "ended",
  });
  try {
    const id = await explicitFailure.launch();
    await vi.waitFor(async () =>
      expect((await explicitFailure.store.load(id))?.run.status).toBe("done"),
    );
    const run = (await explicitFailure.store.load(id))!.run;
    expect(run.execution!.find((item) => item.key === "work")).toMatchObject({
      status: "done",
      result: "Primary finished",
      close: { status: "failed", message: "Provider close failed explicitly" },
    });
    expect(run.execution!.find((item) => item.key === "consume")?.decision).toBe(true);
    expect(await explicitFailure.store.read(id, "result.md")).toBe("primary-confirmed");
    expect(explicitFailure.primaryHandle.startTurn).toHaveBeenCalledTimes(1);
    expect(explicitFailure.create).toHaveBeenCalledTimes(1);
    expect(explicitFailure.backupHandle.startTurn).not.toHaveBeenCalled();
    expect(await explicitFailure.store.owns(explicitFailure.workspace, id + ":work")).toBe(false);
  } finally {
    await explicitFailure.runner.dispose();
  }

  const unknown = await backupFixture({
    primaryWait: "success",
    outputs: ["result.md"],
    nodes,
    access: "write",
    primaryCloseError: "Provider close status unknown",
    closeFailureState: "refresh-error",
  });
  let unknownId = "";
  try {
    unknownId = await unknown.launch();
    await vi.waitFor(async () =>
      expect((await unknown.store.load(unknownId))?.run.status).toBe("failed"),
    );
    const run = (await unknown.store.load(unknownId))!.run;
    const step = run.execution!.find((item) => item.key === "work");
    expect(step).toMatchObject({
      status: "failed",
      result: "Primary finished",
      close: { status: "unknown", message: "Provider close status unknown" },
      reconcile: { kind: "turn", status: "unknown" },
    });
    expect(await unknown.store.read(unknownId, "result.md")).toBe("primary-confirmed");
    expect(unknown.create).toHaveBeenCalledTimes(1);
    expect(unknown.primaryHandle.startTurn).toHaveBeenCalledTimes(1);
    expect(unknown.backupHandle.startTurn).not.toHaveBeenCalled();
    expect(await unknown.store.owns(await realpath(unknown.workspace), unknownId + ":work")).toBe(
      true,
    );
  } finally {
    await unknown.runner.dispose();
  }
  const reopened = new Orchestration(unknown.dataRoot);
  try {
    await reopened.restore(unknown.paseo);
    await vi.waitFor(() => expect(reopened.inspect(unknown.parent.id)?.status).toBe("failed"));
    expect(unknown.primaryHandle.startTurn).toHaveBeenCalledTimes(1);
    expect(unknown.create).toHaveBeenCalledTimes(1);
    expect(await unknown.store.owns(await realpath(unknown.workspace), unknownId + ":work")).toBe(
      true,
    );
    unknown.allowPrimaryRefresh();
    unknown.clearPrimaryCloseError();
    await reopened.retryWithAi(unknown.parent.id, unknownId, { skipDiagnosis: true });
    await vi.waitFor(async () =>
      expect((await unknown.store.load(unknownId))?.run.status).toBe("done"),
    );
    const recovered = (await unknown.store.load(unknownId))!.run;
    expect(recovered.execution!.find((item) => item.key === "work")).toMatchObject({
      status: "done",
      result: "Primary finished",
      close: { status: "closed" },
    });
    expect(recovered.execution!.find((item) => item.key === "consume")?.decision).toBe(true);
    expect(unknown.primaryHandle.startTurn).toHaveBeenCalledTimes(1);
    expect(unknown.create).toHaveBeenCalledTimes(1);
    expect(unknown.backupHandle.startTurn).not.toHaveBeenCalled();
    expect(await unknown.store.owns(await realpath(unknown.workspace), unknownId + ":work")).toBe(
      false,
    );
  } finally {
    await reopened.dispose();
  }
});

test("R18 registered directory identity rejects repointed aliases, replacement and preserves originals", async () => {
  const root = await realpath(await directory());
  const executor = new VerificationExecutor();
  const environment = {
    host: "daemon",
    cwd: root,
    toolchain: process.execPath,
    compileSource: "workspace",
  };
  const dirA = await mkdtemp(path.join(root, "verify-A-"));
  const dirB = await mkdtemp(path.join(root, "verify-B-"));
  await writeFile(path.join(dirA, "a.txt"), "keep-A");
  await writeFile(path.join(dirB, "b.txt"), "keep-B");
  const alias = path.join(root, "moving-alias");
  await symlink(dirA, alias);
  const execution = executor.create({
    executionId: "exec-repoint",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "verify",
    round: 1,
    sourceVersion: "rev-a",
    environment,
    temporaryDirectories: [alias],
    status: "passed",
    startedAt: 0,
  });
  expect(execution.temporaryDirectoryIdentities?.[0]?.canonical).toBe(dirA);
  await rm(alias, { force: true });
  await symlink(dirB, alias);
  await expect(executor.cleanup(execution.executionId, alias)).rejects.toThrow(/not registered/);
  await expect(
    executor.attachCleanupReceipt(execution.executionId, {
      executionId: execution.executionId,
      directory: alias,
      status: "removed",
      at: 0,
    }),
  ).rejects.toThrow(/not registered/);
  expect(await readFile(path.join(dirA, "a.txt"), "utf8")).toBe("keep-A");
  expect(await readFile(path.join(dirB, "b.txt"), "utf8")).toBe("keep-B");

  const replaced = await mkdtemp(path.join(root, "verify-replace-"));
  await writeFile(path.join(replaced, "old.txt"), "old");
  const replaceAlias = path.join(root, "replace-alias");
  await symlink(replaced, replaceAlias);
  const replaceExecution = executor.create({
    executionId: "exec-replace",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "verify",
    round: 1,
    sourceVersion: "rev-a",
    environment,
    temporaryDirectories: [replaceAlias],
    status: "passed",
    startedAt: 0,
  });
  await rm(replaced, { recursive: true, force: true });
  await mkdir(replaced);
  await writeFile(path.join(replaced, "new.txt"), "new");
  await expect(executor.cleanup(replaceExecution.executionId, replaceAlias)).rejects.toThrow(
    /changed after registration/,
  );
  await expect(
    executor.attachCleanupReceipt(replaceExecution.executionId, {
      executionId: replaceExecution.executionId,
      directory: replaceAlias,
      status: "removed",
      at: 0,
    }),
  ).rejects.toThrow(/changed after registration/);
  expect(await readFile(path.join(replaced, "new.txt"), "utf8")).toBe("new");

  const legacyDir = await mkdtemp(path.join(root, "verify-legacy-"));
  await writeFile(path.join(legacyDir, "legacy.txt"), "legacy");
  const legacyExecution = executor.create({
    executionId: "exec-legacy",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "verify",
    round: 1,
    sourceVersion: "rev-a",
    environment,
    temporaryDirectories: [legacyDir],
    status: "passed",
    startedAt: 0,
  });
  legacyExecution.temporaryDirectoryIdentities = undefined;
  const legacyReceipt = await executor.cleanup(legacyExecution.executionId, legacyDir);
  expect(legacyReceipt).toMatchObject({
    executionId: "exec-legacy",
    status: "removed",
    at: expect.any(Number),
  });
  expect(await readdir(legacyDir).catch(() => "missing")).toBe("missing");
  await expect(executor.cleanup(legacyExecution.executionId, legacyDir)).resolves.toEqual(
    legacyReceipt,
  );
  // Recreate the same path: a duplicate cleanup must not remove the replacement.
  await mkdir(legacyDir);
  await writeFile(path.join(legacyDir, "replacement.txt"), "replacement");
  await expect(executor.cleanup(legacyExecution.executionId, legacyDir)).rejects.toThrow(
    /changed after registration/,
  );
  expect(await readFile(path.join(legacyDir, "replacement.txt"), "utf8")).toBe("replacement");
  await expect(executor.cleanup("missing-execution", legacyDir)).rejects.toThrow(
    /Unknown verification execution/,
  );
  const zeroDir = await mkdtemp(path.join(root, "verify-zero-"));
  const zeroExecution = executor.create({
    executionId: "exec-zero",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "verify",
    round: 1,
    sourceVersion: "rev-a",
    environment,
    temporaryDirectories: [zeroDir],
    status: "passed",
    startedAt: 0,
  });
  await expect(
    executor.attachCleanupReceipt(zeroExecution.executionId, {
      executionId: zeroExecution.executionId,
      directory: zeroDir,
      status: "removed",
      at: 0,
    }),
  ).resolves.toBe(zeroExecution);
  expect(zeroExecution.cleanups?.at(-1)?.at).toBe(0);

  const fixture = await reviewFixture([approvalStep]);
  const persistDir = await mkdtemp(path.join(fixture.root, "verify-repoint-persist-"));
  const persistAlias = path.join(fixture.root, "persist-alias");
  await writeFile(path.join(persistDir, "keep.txt"), "keep");
  await symlink(persistDir, persistAlias);
  await fixture.runner.addVerification(fixture.parent.id, fixture.run.id, {
    executionId: "exec-repoint-persist",
    runId: fixture.run.id,
    nodeId: "ask",
    nodeKey: "ask",
    round: 1,
    sourceVersion: fixture.run.digest!,
    environment: { ...environment, cwd: fixture.root },
    temporaryDirectories: [persistAlias],
    status: "running",
    startedAt: 0,
  });
  const movedDir = await mkdtemp(path.join(fixture.root, "verify-moved-"));
  await writeFile(path.join(movedDir, "moved.txt"), "moved");
  await rm(persistAlias, { force: true });
  await symlink(movedDir, persistAlias);
  await expect(
    fixture.runner.recordVerificationCleanup(
      fixture.parent.id,
      fixture.run.id,
      "exec-repoint-persist",
      {
        executionId: "exec-repoint-persist",
        directory: persistAlias,
        status: "removed",
        at: 0,
      },
    ),
  ).rejects.toThrow(/not registered/);
  expect(await readFile(path.join(persistDir, "keep.txt"), "utf8")).toBe("keep");
  expect(await readFile(path.join(movedDir, "moved.txt"), "utf8")).toBe("moved");
  await fixture.runner.dispose();
});

async function preSubmittedFixture(options: {
  outputs?: boolean;
  behavior: "running-success" | "failure" | "unknown" | "legacy-no-attempt";
}) {
  const fixture = await retryFixture();
  const { root, store, parent, handle, worker } = fixture;
  const run = agentRun(worker.id, "read-only");
  const nodes = run.definition!.nodes;
  if (options.outputs) {
    const work = nodes.find((node) => node.id === "work");
    if (work?.kind !== "agent-turn") throw new Error("Missing test work step");
    work.outputs = ["kept.md"];
    nodes.push({
      kind: "condition",
      id: "consume",
      label: "Consume",
      condition: { file: "kept.md", equals: "confirmed" },
      whenTrue: [],
      otherwise: [],
    });
  }
  run.sharedDirectory = await store.createSharedDirectory(run.id);
  if (options.outputs) await store.write(run.id, "kept.md", "confirmed");
  const step = run.execution!.find((item) => item.key === "work")!;
  Object.assign(step, {
    status: "running",
    result: "Pre-saved result",
    outputBaseline: {},
    ...(options.behavior === "legacy-no-attempt"
      ? {}
      : { attempt: 1, turnId: "work-turn", messageId: randomUUID() }),
  });
  await saveBoundWorkflow(store, parent, run);
  let orchestration!: Orchestration;
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  if (options.behavior === "running-success") {
    handle.waitForFinish.mockImplementation(async () => {
      started.resolve();
      await gate.promise;
      return { status: "idle", lastMessage: "Terminal success" };
    });
  } else if (options.behavior === "failure") {
    handle.waitForFinish.mockImplementation(async () => {
      started.resolve();
      await gate.promise;
      return { status: "error", error: "Turn failed after submit" };
    });
  } else {
    handle.waitForFinish.mockRejectedValue(new Error("network disconnected"));
  }
  orchestration = new Orchestration(root);
  return {
    ...fixture,
    run,
    step,
    orchestration,
    started: started.promise,
    release: () => {
      gate.resolve();
      return orchestration.parentTurnEnded(worker.id, "work-turn", "Turn failed after submit");
    },
    load: async () => (await store.load(run.id))!.run,
  };
}

test("R17 entry.close missing keeps terminal verification for running, failed, unknown and legacy results", async () => {
  const outputsCase = await preSubmittedFixture({ outputs: true, behavior: "running-success" });
  try {
    await outputsCase.orchestration.restore(outputsCase.paseo);
    await outputsCase.started;
    expect(outputsCase.handle.closeSession).not.toHaveBeenCalled();
    expect(outputsCase.handle.startTurn).not.toHaveBeenCalled();
    expect(
      (await outputsCase.load()).execution?.find((item) => item.key === "consume"),
    ).toBeUndefined();
    outputsCase.release();
    await vi.waitFor(async () => expect((await outputsCase.load()).status).toBe("done"));
    const run = await outputsCase.load();
    expect(run.execution!.find((item) => item.key === "work")).toMatchObject({
      status: "done",
      result: "Pre-saved result",
      close: { status: "closed" },
    });
    expect(run.execution!.find((item) => item.key === "consume")?.decision).toBe(true);
    expect(outputsCase.handle.waitForFinish).toHaveBeenCalledWith(expect.any(Number), "work-turn");
    expect(outputsCase.handle.startTurn).not.toHaveBeenCalled();
    expect(outputsCase.handle.closeSession).not.toHaveBeenCalled();
  } finally {
    await outputsCase.orchestration.dispose();
  }

  const failedCase = await preSubmittedFixture({ behavior: "failure" });
  try {
    await failedCase.orchestration.restore(failedCase.paseo);
    await failedCase.started;
    await failedCase.release();
    await vi.waitFor(async () => expect((await failedCase.load()).status).toBe("failed"));
    const run = await failedCase.load();
    expect(run.execution!.find((item) => item.key === "work")).toMatchObject({
      status: "failed",
      result: "Pre-saved result",
    });
    expect(run.execution!.some((item) => item.key === "consume")).toBe(false);
    expect(failedCase.handle.startTurn).not.toHaveBeenCalled();
    expect(failedCase.handle.closeSession).not.toHaveBeenCalled();
  } finally {
    await failedCase.orchestration.dispose();
  }

  const unknownCase = await preSubmittedFixture({ outputs: true, behavior: "unknown" });
  try {
    await unknownCase.orchestration.restore(unknownCase.paseo);
    await vi.waitFor(async () => expect((await unknownCase.load()).status).toBe("failed"));
    const run = await unknownCase.load();
    expect(run.execution!.find((item) => item.key === "work")).toMatchObject({
      result: "Pre-saved result",
      reconcile: { kind: "turn", status: "unknown" },
    });
    expect(run.execution!.some((item) => item.key === "consume")).toBe(false);
    expect(unknownCase.handle.startTurn).not.toHaveBeenCalled();
  } finally {
    await unknownCase.orchestration.dispose();
  }

  const legacyCase = await preSubmittedFixture({
    outputs: true,
    behavior: "legacy-no-attempt",
  });
  try {
    await legacyCase.orchestration.restore(legacyCase.paseo);
    await vi.waitFor(async () => expect((await legacyCase.load()).status).toBe("failed"));
    const run = await legacyCase.load();
    expect(run.execution!.find((item) => item.key === "work")).toMatchObject({
      result: "Pre-saved result",
      reconcile: { kind: "turn", status: "unknown" },
    });
    expect(run.execution!.some((item) => item.key === "consume")).toBe(false);
    expect(legacyCase.handle.startTurn).not.toHaveBeenCalled();
    expect(legacyCase.handle.waitForFinish).not.toHaveBeenCalled();
  } finally {
    await legacyCase.orchestration.dispose();
  }
});

test("R17 explicit business retry with an old result dispatches instead of reusing it", async () => {
  const fixture = await retryFixture();
  const run = agentRun(fixture.handle.id, "read-only");
  const step = run.execution!.find((item) => item.key === "work")!;
  Object.assign(step, {
    status: "failed",
    error: "Old failure",
    failedAt: Date.now() - 1000,
    attempt: 1,
    turnId: "old-turn",
    messageId: randomUUID(),
    result: "Old result",
  });
  run.status = "failed";
  run.error = "Old failure";
  run.autoRetry = "disabled";
  await saveBoundWorkflow(fixture.store, fixture.parent, run);
  fixture.handle.waitForFinish.mockResolvedValue({
    status: "idle",
    lastMessage: "Fresh retry result",
  });
  const runner = new Orchestration(fixture.root);
  try {
    await runner.restore(fixture.paseo);
    await vi.waitFor(() => expect(runner.inspect(fixture.parent.id)?.status).toBe("failed"));
    await runner.retryWithAi(fixture.parent.id, run.id, { skipDiagnosis: true });
    await vi.waitFor(async () =>
      expect((await fixture.store.load(run.id))?.run.status).toBe("done"),
    );
    const saved = (await fixture.store.load(run.id))!.run;
    expect(saved.execution!.find((item) => item.key === "work")).toMatchObject({
      status: "done",
      attempt: 2,
      result: "Fresh retry result",
    });
    expect(fixture.handle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    await runner.dispose();
  }
});

test("R18 duplicate registration is idempotent for identical requests and rejects identity or directory drift", async () => {
  const root = await realpath(await directory());
  const executor = new VerificationExecutor();
  const environment = {
    host: "daemon",
    cwd: root,
    toolchain: process.execPath,
    compileSource: "workspace",
  };
  const dir = await mkdtemp(path.join(root, "verify-dup-"));
  await writeFile(path.join(dir, "keep.txt"), "keep");
  const base = {
    executionId: "exec-dup",
    runId: "run-1",
    nodeId: "verify",
    nodeKey: "loop:1/verify",
    round: 1,
    sourceVersion: "rev-a",
    environment,
    temporaryDirectories: [dir],
    status: "passed",
    startedAt: 0,
  } as const;
  const first = executor.create({ ...base });
  executor.attachReport(first.executionId, { path: "report.json", status: "passed" });
  const duplicate = executor.create({
    ...base,
    status: "running",
    startedAt: 99,
  });
  expect(duplicate).toBe(first);
  expect(first.report).toEqual({
    executionId: "exec-dup",
    path: "report.json",
    status: "passed",
  });
  const identity = first.temporaryDirectoryIdentities?.[0]?.identity;
  expect(identity).toBeTruthy();
  expect(() => executor.create({ ...base, nodeKey: "loop:2/verify" })).toThrow(/different nodeKey/);
  expect(() =>
    executor.create({ ...base, environment: { ...environment, host: "local" } }),
  ).toThrow(/different environment/);
  expect(() => executor.create({ ...base, round: 2 })).toThrow(/different round/);
  expect(() => executor.create({ ...base, sourceVersion: "rev-b" })).toThrow(
    /different sourceVersion/,
  );
  expect(() => executor.create({ ...base, runId: "run-2" })).toThrow(/different runId/);
  expect(() => executor.create({ ...base, nodeId: "other" })).toThrow(/different nodeId/);
  const otherDir = await mkdtemp(path.join(root, "verify-dup-other-"));
  expect(() => executor.create({ ...base, temporaryDirectories: [otherDir] })).toThrow(
    /different directories/,
  );
  const alias = path.join(root, "dup-alias");
  const dirB = await mkdtemp(path.join(root, "verify-dup-b-"));
  await symlink(dir, alias);
  const aliasExecution = executor.create({
    ...base,
    executionId: "exec-dup-alias",
    temporaryDirectories: [alias],
  });
  expect(aliasExecution.temporaryDirectoryIdentities?.[0]?.canonical).toBe(dir);
  await rm(alias, { force: true });
  await symlink(dirB, alias);
  expect(() =>
    executor.create({
      ...base,
      executionId: "exec-dup-alias",
      temporaryDirectories: [alias],
    }),
  ).toThrow(/different directory mapping/);
  expect(await readFile(path.join(dir, "keep.txt"), "utf8")).toBe("keep");
  expect(first.temporaryDirectoryIdentities?.[0]?.identity).toBe(identity);

  const cleanedDir = await mkdtemp(path.join(root, "verify-dup-cleaned-"));
  const cleanedAlias = path.join(root, "dup-cleaned-alias");
  await writeFile(path.join(cleanedDir, "cleaned.txt"), "cleaned");
  await symlink(cleanedDir, cleanedAlias);
  const cleanedExecution = executor.create({
    ...base,
    executionId: "exec-dup-cleaned",
    temporaryDirectories: [cleanedAlias],
  });
  executor.attachReport(cleanedExecution.executionId, {
    path: "cleaned-report.json",
    status: "passed",
  });
  const cleanedIdentity = cleanedExecution.temporaryDirectoryIdentities?.[0]?.identity;
  const cleanedReceipt = await executor.cleanup(cleanedExecution.executionId, cleanedAlias);
  expect(cleanedReceipt.status).toBe("removed");
  expect(await readdir(cleanedDir).catch(() => "missing")).toBe("missing");
  const reusedAfterCleanup = executor.create({
    ...base,
    executionId: "exec-dup-cleaned",
    temporaryDirectories: [cleanedAlias],
  });
  expect(reusedAfterCleanup).toBe(cleanedExecution);
  expect(reusedAfterCleanup.temporaryDirectoryIdentities?.[0]?.identity).toBe(cleanedIdentity);
  expect(reusedAfterCleanup.report).toEqual({
    executionId: "exec-dup-cleaned",
    path: "cleaned-report.json",
    status: "passed",
  });
  expect(reusedAfterCleanup.cleanups).toEqual([cleanedReceipt]);

  const missingNoReceipt = await mkdtemp(path.join(root, "verify-dup-missing-"));
  executor.create({
    ...base,
    executionId: "exec-dup-missing",
    temporaryDirectories: [missingNoReceipt],
  });
  await rm(missingNoReceipt, { recursive: true, force: true });
  expect(() =>
    executor.create({
      ...base,
      executionId: "exec-dup-missing",
      temporaryDirectories: [missingNoReceipt],
    }),
  ).toThrow(/different directory mapping/);

  const missingFailed = await mkdtemp(path.join(root, "verify-dup-failed-"));
  const failedExecution = executor.create({
    ...base,
    executionId: "exec-dup-failed",
    temporaryDirectories: [missingFailed],
  });
  const failedIdentity = failedExecution.temporaryDirectoryIdentities?.[0];
  failedExecution.cleanups = [
    {
      receiptId: "failed-receipt",
      executionId: "exec-dup-failed",
      directory: failedIdentity!.canonical,
      directoryIdentity: failedIdentity!.identity,
      status: "failed",
      at: 0,
    },
  ];
  await rm(missingFailed, { recursive: true, force: true });
  expect(() =>
    executor.create({
      ...base,
      executionId: "exec-dup-failed",
      temporaryDirectories: [missingFailed],
    }),
  ).toThrow(/different directory mapping/);

  const fixture = await reviewFixture([approvalStep]);
  const runnerDir = await mkdtemp(path.join(fixture.root, "verify-runner-dup-"));
  await writeFile(path.join(runnerDir, "keep.txt"), "keep");
  const request = {
    executionId: "exec-runner-dup",
    runId: fixture.run.id,
    nodeId: "ask",
    nodeKey: "ask",
    round: 1,
    sourceVersion: fixture.run.digest!,
    environment: { ...environment, cwd: fixture.root },
    temporaryDirectories: [runnerDir],
    status: "running" as const,
    startedAt: 0,
  };
  await fixture.runner.addVerification(fixture.parent.id, fixture.run.id, request);
  await fixture.runner.recordVerificationReport(
    fixture.parent.id,
    fixture.run.id,
    "exec-runner-dup",
    { path: "report.json", status: "passed" },
  );
  const savedFirst = (await fixture.store.load(fixture.run.id))!.run.verifications![0];
  const reused = await fixture.runner.addVerification(fixture.parent.id, fixture.run.id, {
    ...request,
    status: "passed",
  });
  expect(reused).toMatchObject({
    executionId: "exec-runner-dup",
    report: { executionId: "exec-runner-dup", path: "report.json" },
  });
  expect(reused.temporaryDirectoryIdentities).toEqual(savedFirst.temporaryDirectoryIdentities);
  await expect(
    fixture.runner.addVerification(fixture.parent.id, fixture.run.id, {
      ...request,
      nodeKey: "loop:2/ask",
    }),
  ).rejects.toThrow(/different nodeKey/);
  await expect(
    fixture.runner.addVerification(fixture.parent.id, fixture.run.id, {
      ...request,
      environment: { ...request.environment, host: "local" },
    }),
  ).rejects.toThrow(/different environment/);
  await expect(
    fixture.runner.addVerification(fixture.parent.id, fixture.run.id, {
      ...request,
      round: 2,
    }),
  ).rejects.toThrow(/different round/);
  await expect(
    fixture.runner.addVerification(fixture.parent.id, fixture.run.id, {
      ...request,
      temporaryDirectories: [otherDir],
    }),
  ).rejects.toThrow(/different directories/);
  const aliasRunner = path.join(fixture.root, "runner-dup-alias");
  const runnerDirB = await mkdtemp(path.join(fixture.root, "verify-runner-dup-b-"));
  await symlink(runnerDir, aliasRunner);
  await fixture.runner.addVerification(fixture.parent.id, fixture.run.id, {
    ...request,
    executionId: "exec-runner-alias",
    temporaryDirectories: [aliasRunner],
  });
  await rm(aliasRunner, { force: true });
  await symlink(runnerDirB, aliasRunner);
  await expect(
    fixture.runner.addVerification(fixture.parent.id, fixture.run.id, {
      ...request,
      executionId: "exec-runner-alias",
      temporaryDirectories: [aliasRunner],
    }),
  ).rejects.toThrow(/different directory mapping/);
  expect(await readFile(path.join(runnerDir, "keep.txt"), "utf8")).toBe("keep");
  await fixture.runner.recordVerificationCleanup(
    fixture.parent.id,
    fixture.run.id,
    "exec-runner-dup",
    {
      receiptId: "runner-cleaned-receipt",
      executionId: "exec-runner-dup",
      directory: runnerDir,
      status: "removed",
      at: 0,
    },
  );
  await rm(runnerDir, { recursive: true, force: true });
  await fixture.runner.dispose();
  const reopened = new Orchestration(fixture.root);
  try {
    await reopened.restore(fixture.paseo);
    const runnerReusedAfterCleanup = await reopened.addVerification(
      fixture.parent.id,
      fixture.run.id,
      {
        ...request,
      },
    );
    expect(runnerReusedAfterCleanup).toMatchObject({
      executionId: "exec-runner-dup",
      report: { executionId: "exec-runner-dup", path: "report.json" },
      cleanups: [
        expect.objectContaining({
          receiptId: "runner-cleaned-receipt",
          executionId: "exec-runner-dup",
        }),
      ],
    });
    expect(runnerReusedAfterCleanup.temporaryDirectoryIdentities).toEqual(
      savedFirst.temporaryDirectoryIdentities,
    );
    await expect(
      reopened.addVerification(fixture.parent.id, fixture.run.id, {
        ...request,
        nodeKey: "loop:9/ask",
      }),
    ).rejects.toThrow(/different nodeKey/);
    const persisted = (await fixture.store.load(fixture.run.id))!.run.verifications!.find(
      (item) => item.executionId === "exec-runner-dup",
    );
    expect(persisted).toMatchObject({
      executionId: "exec-runner-dup",
      report: { executionId: "exec-runner-dup", path: "report.json" },
      cleanups: [expect.objectContaining({ receiptId: "runner-cleaned-receipt" })],
    });
  } finally {
    await reopened.dispose();
  }
});

test("R18 runner accepts legacy cleanup receipts after directories are deleted for normal and alias paths", async () => {
  const fixture = await reviewFixture([approvalStep]);
  await vi.waitFor(() =>
    expect(
      fixture.inspect().execution?.some((step) => step.key === "ask" && step.status === "waiting"),
    ).toBe(true),
  );
  const reopened = new Orchestration(fixture.root);
  const legacyDir = await mkdtemp(path.join(fixture.root, "verify-legacy-runner-"));
  await writeFile(path.join(legacyDir, "old.txt"), "old");
  const legacyAlias = path.join(fixture.root, "legacy-runner-alias");
  await symlink(legacyDir, legacyAlias);
  const legacyExecution = {
    executionId: "exec-legacy-runner",
    runId: fixture.run.id,
    nodeId: "ask",
    round: 1,
    sourceVersion: fixture.run.digest!,
    environment: {
      host: "daemon",
      cwd: fixture.root,
      toolchain: process.execPath,
      compileSource: "workspace",
    },
    temporaryDirectories: [legacyAlias],
    status: "passed" as const,
    startedAt: 0,
  };
  const saved = (await fixture.store.load(fixture.run.id))!.run;
  saved.verifications = [legacyExecution];
  await fixture.store.save(fixture.parent.id, saved);
  await reopened.restore(fixture.paseo);
  await rm(legacyDir, { recursive: true, force: true });
  try {
    const receipt = await reopened.recordVerificationCleanup(
      fixture.parent.id,
      fixture.run.id,
      "exec-legacy-runner",
      {
        executionId: "exec-legacy-runner",
        directory: legacyAlias,
        status: "removed",
        at: 0,
      },
    );
    expect(receipt.cleanups?.at(-1)).toMatchObject({
      executionId: "exec-legacy-runner",
      at: 0,
    });
    expect((await fixture.store.load(fixture.run.id))!.run.verifications?.[0]).toMatchObject({
      executionId: "exec-legacy-runner",
      cleanups: [expect.objectContaining({ executionId: "exec-legacy-runner", at: 0 })],
    });
  } finally {
    await reopened.dispose();
    await fixture.runner.dispose();
  }
});

test("R8 duplicate approval submissions persist and consume one request", async () => {
  const after = {
    kind: "approval" as const,
    id: "after",
    label: "After",
    question: "Continue?",
    output: "next.json",
  };
  const { runner, inspect, store, run, parent } = await reviewFixture([approvalStep, after]);
  const commits = vi.spyOn(WorkflowStore.prototype, "commitInput");
  try {
    await expect
      .poll(() =>
        inspect().execution?.some((step) => step.key === "ask" && step.status === "waiting"),
      )
      .toBe(true);
    const firstAnswer = JSON.stringify({ approved: true, values: {}, comment: "first" });
    const secondAnswer = JSON.stringify({ approved: true, values: {}, comment: "second" });
    await Promise.all([
      runner.answer(parent.id, run.id, "ask", firstAnswer),
      runner.answer(parent.id, run.id, "ask", firstAnswer),
    ]);
    const first = await store.readVersioned(run.id, "answer.json");
    expect(first.contents).toBe(firstAnswer);
    expect(commits).toHaveBeenCalledTimes(1);
    await expect
      .poll(() =>
        inspect().execution?.some((step) => step.key === "after" && step.status === "waiting"),
      )
      .toBe(true);
    await runner.answer(parent.id, run.id, "ask", firstAnswer);
    await expect(runner.answer(parent.id, run.id, "ask", secondAnswer)).rejects.toThrow(
      /no longer waiting/,
    );
    const final = await store.readVersioned(run.id, "answer.json");
    expect(final).toEqual(first);
    expect(commits).toHaveBeenCalledTimes(1);
    expect(
      inspect().execution?.filter((step) => step.kind === "approval" && step.nodeId === "after"),
    ).toHaveLength(1);
    expect(inspect().execution?.find((step) => step.key === "ask")).toMatchObject({
      status: "done",
      answer: firstAnswer,
      decision: true,
    });
  } finally {
    commits.mockRestore();
    await runner.dispose();
  }
});

test("H isolation lifecycle binds temporary roots, releases storage locks, and preserves legacy originals", async () => {
  const temporary = process.env.TMPDIR;
  expect(temporary).toBeTruthy();
  const temporaryReal = await realpath(temporary!);
  const { runner, root, store, run, parent, submit, inspect } = await reviewFixture([approvalStep]);
  try {
    const rootReal = await realpath(root);
    expect(rootReal.startsWith(temporaryReal + path.sep)).toBe(true);
    expect(rootReal.startsWith(process.cwd() + path.sep)).toBe(false);
    const owner = randomUUID();
    expect(await store.acquire(root, owner)).toBe(true);
    expect(await store.owns(root, owner)).toBe(true);
    const contender = randomUUID();
    expect(await new WorkflowStore(root).acquire(root, contender)).toBe(false);
    expect(await store.owns(root, owner)).toBe(true);
    await store.release(root, owner);
    expect(await store.owns(root, owner)).toBe(false);
    const lockDir = path.join(root, "workspace-writers");
    expect(await readdir(lockDir)).toEqual([]);
    const legacy = path.join(root, "legacy-original.txt");
    await writeFile(legacy, "legacy original");
    const otherRun = randomUUID();
    const otherShared = await store.createSharedDirectory(otherRun);
    await writeFile(path.join(otherShared, "notes"), "other run");
    const { revision } = await store.write(run.id, "notes", "one");
    expect(revision).toMatch(/^[\da-f]{64}$/);
    await expect
      .poll(() =>
        inspect().execution?.some((step) => step.key === "ask" && step.status === "waiting"),
      )
      .toBe(true);
    await submit("ask");
    await expect.poll(() => inspect().status).toBe("done");
    const shared = path.join(root, "runs", run.id, "shared");
    expect(await readFile(path.join(shared, "notes"), "utf8")).toBe("one");
    await runner.deleteSharedDirectory(parent.id, run.id);
    expect(await new WorkflowStore(root).sharedDirectoryStatus(run.id)).toBe("missing");
    await expect(lstat(shared)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(legacy, "utf8")).toBe("legacy original");
    expect(await readFile(path.join(otherShared, "notes"), "utf8")).toBe("other run");
    expect((await lstat(otherShared)).isDirectory()).toBe(true);
    expect(await readdir(lockDir)).toEqual([]);
    const evidence = process.env.C12_H_EVIDENCE;
    if (evidence)
      await writeFile(
        evidence,
        JSON.stringify(
          {
            temporaryRoot: temporaryReal,
            runRoot: rootReal,
            underTemporaryRoot: rootReal.startsWith(temporaryReal + path.sep),
            outsideCheckout: !rootReal.startsWith(process.cwd() + path.sep),
            owner,
            contenderRejected: true,
            lockReleased: !(await store.owns(root, owner)),
            lockDirectoryEntriesAfterRelease: await readdir(lockDir),
            sharedStatusAfterCleanup: await new WorkflowStore(root).sharedDirectoryStatus(run.id),
            otherRunPreserved: await readFile(path.join(otherShared, "notes"), "utf8"),
            legacyOriginalPreserved: await readFile(legacy, "utf8"),
          },
          null,
          2,
        ),
      );
  } finally {
    await runner.dispose();
  }
});

async function deliveryFixture(deliveryValue: string, options: { pause?: boolean } = {}) {
  const dataRoot = await directory();
  const repo = await realpath(await directory());
  const bare = path.join(await realpath(await directory()), "remote.git");
  const git = gitFixture(repo);
  await git(["init", "-b", "main"]);
  await writeFile(path.join(repo, "base.txt"), "base");
  await git(["add", "base.txt"]);
  await git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.com",
    "commit",
    "-m",
    "Initial",
  ]);
  await execCommand("git", ["init", "--bare", bare], { cwd: repo });
  await git(["remote", "add", "fork", bare]);
  const parent = {
    id: randomUUID(),
    cwd: repo,
    provider: "codex",
    model: "main-model",
    status: "idle",
  } as PaseoAgent;
  const store = new WorkflowStore(dataRoot);
  const ownerHandle = {
    id: parent.id,
    refresh: async () => ({ agent: parent }),
    timeline: { refetch: async () => ({ entries: [] }) },
    send: vi.fn(async () => {}),
  };
  const paseo = {
    agents: { ref: () => ownerHandle },
    providers: { listModels: async () => ({ models: [{ id: "main-model" }] }) },
  } as unknown as PaseoApi;
  const runner = new Orchestration(dataRoot);
  const nodes: WorkflowDefinition["nodes"] = [
    {
      kind: "approval",
      id: "request",
      label: "Request",
      question: "Delivery?",
      fields: [
        {
          key: "delivery",
          label: "Delivery",
          type: "choice",
          options: ["仅保留本地修改", "提交到本地分支", "提交并推送到 fork/main"],
        },
      ],
      output: "request.json",
    },
    {
      kind: "approval",
      id: "accept",
      label: "Accept",
      question: "Push?",
      output: "acceptance.json",
    },
    {
      kind: "approval",
      id: "hold",
      label: "Hold",
      question: "Ready?",
      output: "hold.json",
    },
  ];
  if (options.pause)
    nodes.push({
      kind: "user-input",
      id: "pause",
      label: "Pause",
      question: "Pause?",
      output: "pause.txt",
    });
  nodes.push({ kind: "end", id: "end", label: "End" });
  const script = workflowSource({ version: 1, nodes });
  async function start(approveOptions: { autoOptimize?: boolean } = {}) {
    await runner.launch(
      parent.id,
      { mode: "workflow", request: "Deliver", script, forceReview: true },
      paseo,
    );
    const draft = runner.inspect(parent.id)!;
    await runner.approve(parent.id, draft.id, draft.digest, {
      autoOptimize: approveOptions.autoOptimize ?? false,
      autoRetry: false,
    });
    await vi.waitFor(() =>
      expect(
        runner
          .inspect(parent.id)
          ?.execution?.some((s) => s.key === "request" && s.status === "waiting"),
      ).toBe(true),
    );
    return draft.id;
  }
  async function answer(id: string, node: string, approvedValue: string) {
    await runner.answer(parent.id, id, node, approvedValue);
  }
  function answerRequest(id: string, delivery = deliveryValue) {
    return answer(id, "request", JSON.stringify({ approved: true, values: { delivery } }));
  }
  const commit = async (content = "changed") => {
    await writeFile(path.join(repo, "change.txt"), content);
    await git(["add", "change.txt"]);
    await git([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "-m",
      "Change",
    ]);
    return (await git(["rev-parse", "HEAD"])).stdout.trim();
  };
  const bareRef = async (branch = "main") => {
    const { stdout } = await execCommand("git", ["ls-remote", bare, "refs/heads/" + branch], {
      cwd: repo,
      env: { ...process.env, LC_ALL: "C" },
    });
    return stdout.trim().split(/\s+/)[0] ?? "";
  };
  return {
    dataRoot,
    repo,
    bare,
    parent,
    store,
    paseo,
    runner,
    start,
    answer,
    answerRequest,
    commit,
    bareRef,
    git,
    inspect: () => runner.inspect(parent.id)!,
  };
}

test("R19 cancellation during completion reconciliation never publishes a terminal delivery", async () => {
  const fixture = await deliveryFixture("仅保留本地修改");
  const read = WorkflowStore.prototype.read;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let armed = false;
  let held = false;
  const spy = vi
    .spyOn(WorkflowStore.prototype, "read")
    .mockImplementation(async function (this: WorkflowStore, id, name) {
      if (armed && !held && name === "delivery.json") {
        const saved = await this.load(id);
        if (
          saved?.run.status === "running" &&
          saved.run.execution?.some((step) => step.kind === "end" && step.status === "done")
        ) {
          held = true;
          entered.resolve();
          await release.promise;
        }
      }
      return read.call(this, id, name);
    });
  try {
    const id = await fixture.start();
    await fixture.answerRequest(id);
    await vi.waitFor(() =>
      expect(
        fixture.inspect().execution?.some((s) => s.key === "accept" && s.status === "waiting"),
      ).toBe(true),
    );
    await fixture.answer(id, "accept", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(() =>
      expect(
        fixture.inspect().execution?.some((s) => s.key === "hold" && s.status === "waiting"),
      ).toBe(true),
    );
    armed = true;
    const hold = fixture.answer(id, "hold", JSON.stringify({ approved: true, values: {} }));
    await entered.promise;
    const cancel = fixture.runner.cancel(fixture.parent.id, id);
    await vi.waitFor(async () =>
      expect((await fixture.store.load(id))?.run.status).toBe("canceled"),
    );
    release.resolve();
    await Promise.allSettled([cancel, hold]);
    for (const run of [fixture.inspect(), (await fixture.store.load(id))!.run]) {
      expect(run.status).toBe("canceled");
      expect(run.delivery?.status).not.toBe("local-retained");
      expect(run.summary ?? "").not.toContain("Delivery: local-retained");
    }
    await fixture.runner.dispose();
    const reopened = new Orchestration(fixture.dataRoot);
    try {
      await reopened.restore(fixture.paseo);
      const restored = reopened.inspect(fixture.parent.id);
      expect(restored?.status).toBe("canceled");
      expect(restored?.delivery?.status).not.toBe("local-retained");
    } finally {
      await reopened.dispose();
    }
  } finally {
    release.resolve();
    spy.mockRestore();
    await fixture.runner.dispose();
  }
});

test("R19 optimization failure during completion reconciliation never publishes a terminal delivery", async () => {
  const fixture = await deliveryFixture("仅保留本地修改");
  const proto = Orchestration.prototype as unknown as {
    workflowKeyFor(this: unknown, state: unknown): Promise<string>;
  };
  const original = proto.workflowKeyFor;
  let keyCalls = 0;
  const spy = vi.spyOn(proto, "workflowKeyFor").mockImplementation(function (
    this: unknown,
    state: unknown,
  ) {
    keyCalls += 1;
    if (keyCalls > 1) return Promise.reject(new Error("optimization key failed"));
    return original.call(this, state);
  });
  try {
    const id = await fixture.start({ autoOptimize: true });
    await fixture.answerRequest(id);
    await vi.waitFor(() =>
      expect(
        fixture.inspect().execution?.some((s) => s.key === "accept" && s.status === "waiting"),
      ).toBe(true),
    );
    await fixture.answer(id, "accept", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(() =>
      expect(
        fixture.inspect().execution?.some((s) => s.key === "hold" && s.status === "waiting"),
      ).toBe(true),
    );
    await fixture.answer(id, "hold", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(() => expect(fixture.inspect().status).toBe("failed"));
    const live = fixture.inspect();
    expect(live.error).toContain("optimization key failed");
    expect(live.delivery?.status).not.toBe("local-retained");
    expect(live.summary ?? "").not.toContain("Delivery: local-retained");
    const disk = (await fixture.store.load(id))!.run;
    expect(disk.status).toBe("failed");
    expect(disk.delivery?.status).not.toBe("local-retained");
    expect(disk.summary ?? "").not.toContain("Delivery: local-retained");
    await fixture.runner.dispose();
    const reopened = new Orchestration(fixture.dataRoot);
    try {
      await reopened.restore(fixture.paseo);
      expect(reopened.inspect(fixture.parent.id)?.status).toBe("failed");
      expect(reopened.inspect(fixture.parent.id)?.delivery?.status).not.toBe("local-retained");
    } finally {
      await reopened.dispose();
    }
  } finally {
    spy.mockRestore();
    await fixture.runner.dispose();
  }
});

test("R19 completion save failure never publishes a terminal delivery", async () => {
  const fixture = await deliveryFixture("仅保留本地修改");
  const save = WorkflowStore.prototype.save;
  const spy = vi
    .spyOn(WorkflowStore.prototype, "save")
    .mockImplementation(async function (this: WorkflowStore, owner, run, assertCurrent) {
      if (run.status === "done" && run.summary?.includes("Delivery: local-retained"))
        throw new Error("completion save denied");
      return save.call(this, owner, run, assertCurrent);
    });
  try {
    const id = await fixture.start();
    await fixture.answerRequest(id);
    await vi.waitFor(() =>
      expect(
        fixture.inspect().execution?.some((s) => s.key === "accept" && s.status === "waiting"),
      ).toBe(true),
    );
    await fixture.answer(id, "accept", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(() =>
      expect(
        fixture.inspect().execution?.some((s) => s.key === "hold" && s.status === "waiting"),
      ).toBe(true),
    );
    await fixture.answer(id, "hold", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(() => expect(fixture.inspect().status).toBe("failed"));
    const live = fixture.inspect();
    expect(live.error).toContain("completion save denied");
    expect(live.delivery?.status).not.toBe("local-retained");
    expect(live.summary ?? "").not.toContain("Delivery: local-retained");
    const disk = (await fixture.store.load(id))!.run;
    expect(disk.status).toBe("failed");
    expect(disk.delivery?.status).not.toBe("local-retained");
    expect(disk.summary ?? "").not.toContain("Delivery: local-retained");
    await fixture.runner.dispose();
    const reopened = new Orchestration(fixture.dataRoot);
    try {
      await reopened.restore(fixture.paseo);
      expect(reopened.inspect(fixture.parent.id)?.status).toBe("failed");
      expect(reopened.inspect(fixture.parent.id)?.delivery?.status).not.toBe("local-retained");
    } finally {
      await reopened.dispose();
    }
  } finally {
    spy.mockRestore();
    await fixture.runner.dispose();
  }
});

test.each([
  ["仅保留本地修改", "local-retained"],
  ["提交到本地分支", "blocked"],
] as const)(
  "R19 delayed running reconciliation cannot overwrite done delivery (%s)",
  async (delivery, expected) => {
    const fixture = await deliveryFixture(delivery, { pause: true });
    const read = WorkflowStore.prototype.read;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = false;
    let held = false;
    const spy = vi
      .spyOn(WorkflowStore.prototype, "read")
      .mockImplementation(async function (this: WorkflowStore, id, name) {
        if (armed && !held && name === "delivery.json") {
          const saved = await this.load(id);
          if (
            saved?.run.status === "running" &&
            !saved.run.execution?.some((step) => step.kind === "end")
          ) {
            held = true;
            entered.resolve();
            await release.promise;
          }
        }
        return read.call(this, id, name);
      });
    try {
      const id = await fixture.start();
      await fixture.answerRequest(id);
      await vi.waitFor(() =>
        expect(
          fixture.inspect().execution?.some((s) => s.key === "accept" && s.status === "waiting"),
        ).toBe(true),
      );
      await fixture.answer(id, "accept", JSON.stringify({ approved: true, values: {} }));
      await vi.waitFor(() =>
        expect(
          fixture.inspect().execution?.some((s) => s.key === "hold" && s.status === "waiting"),
        ).toBe(true),
      );
      armed = true;
      const hold = fixture.answer(id, "hold", JSON.stringify({ approved: true, values: {} }));
      await entered.promise;
      await vi.waitFor(() =>
        expect(
          fixture.inspect().execution?.some((s) => s.key === "pause" && s.status === "waiting"),
        ).toBe(true),
      );
      const pause = fixture.answer(id, "pause", JSON.stringify({ approved: true, values: {} }));
      await vi.waitFor(async () => {
        const saved = (await fixture.store.load(id))?.run;
        expect(saved?.status).toBe("done");
        expect(saved?.delivery?.status).toBe(expected);
        expect(saved?.summary).toContain(`Delivery: ${expected}`);
      });
      release.resolve();
      await Promise.all([hold, pause]);
      for (const run of [fixture.inspect(), (await fixture.store.load(id))!.run]) {
        expect(run.status).toBe("done");
        expect(run.delivery?.status).toBe(expected);
        expect(run.summary).toContain(`Delivery: ${expected}`);
      }
      await fixture.runner.dispose();
      const reopened = new Orchestration(fixture.dataRoot);
      try {
        await reopened.restore(fixture.paseo);
        expect(reopened.inspect(fixture.parent.id)?.status).toBe("done");
        expect(reopened.inspect(fixture.parent.id)?.delivery?.status).toBe(expected);
        expect(reopened.inspect(fixture.parent.id)?.summary).toContain(`Delivery: ${expected}`);
      } finally {
        await reopened.dispose();
      }
    } finally {
      release.resolve();
      spy.mockRestore();
      await fixture.runner.dispose();
    }
  },
);

test("R19 repeated reconciliation preserves completion timestamps and updates new receipts", async () => {
  const fixture = await deliveryFixture("提交到本地分支");
  try {
    const id = await fixture.start();
    await fixture.answerRequest(id);
    await vi.waitFor(() =>
      expect(
        fixture.inspect().execution?.some((s) => s.key === "accept" && s.status === "waiting"),
      ).toBe(true),
    );
    const head = await fixture.commit();
    await fixture.store.write(
      id,
      "delivery.json",
      JSON.stringify({
        completed: true,
        commit: head,
        branch: "main",
        receipt: "first-receipt",
      }),
    );
    await fixture.answer(id, "accept", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(() =>
      expect(
        fixture.inspect().execution?.some((s) => s.key === "hold" && s.status === "waiting"),
      ).toBe(true),
    );
    await fixture.answer(id, "hold", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(async () => {
      const saved = (await fixture.store.load(id))?.run;
      expect(saved?.status).toBe("done");
      expect(saved?.delivery?.status).toBe("local-committed");
    });
    const done = (await fixture.store.load(id))!.run;
    const doneMemory = fixture.inspect();
    expect(doneMemory.delivery).toEqual(done.delivery);
    expect(doneMemory.summary).toBe(done.summary);
    expect(done.delivery).toMatchObject({
      route: "commit",
      status: "local-committed",
      target: { commit: head, branch: "main" },
      receipt: "first-receipt",
      operation: { kind: "commit", status: "confirmed", commit: head },
    });
    expect(typeof done.delivery?.updatedAt).toBe("number");
    expect(typeof done.delivery?.operation?.at).toBe("number");
    expect(done.execution?.filter((s) => s.nodeId === "accept")).toHaveLength(1);
    const future = done.delivery!.updatedAt! + 41_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(future);
    try {
      const reopened = new Orchestration(fixture.dataRoot);
      try {
        await reopened.restore(fixture.paseo);
        const fresh = reopened.inspect(fixture.parent.id)!;
        expect(fresh.status).toBe("done");
        expect(fresh.delivery).toEqual(done.delivery);
        expect(fresh.summary).toBe(done.summary);
        expect(fresh.execution?.filter((s) => s.nodeId === "accept")).toHaveLength(1);
      } finally {
        await reopened.dispose();
      }
      const disk = (await fixture.store.load(id))!.run;
      expect(disk.delivery).toEqual(done.delivery);
      expect(disk.summary).toBe(done.summary);

      const nextHead = await fixture.commit("changed again");
      await fixture.store.write(
        id,
        "delivery.json",
        JSON.stringify({
          completed: true,
          commit: nextHead,
          branch: "main",
          receipt: "second-receipt",
        }),
      );
      const updated = new Orchestration(fixture.dataRoot);
      try {
        await updated.restore(fixture.paseo);
        const fresh = updated.inspect(fixture.parent.id)!;
        expect(fresh.status).toBe("done");
        expect(fresh.delivery).toMatchObject({
          route: "commit",
          status: "local-committed",
          target: { commit: nextHead, branch: "main" },
          receipt: "second-receipt",
          operation: { kind: "commit", status: "confirmed", commit: nextHead, at: future },
          updatedAt: future,
        });
        expect(fresh.summary).toContain(`commit ${nextHead}`);
        expect(fresh.summary).toContain("second-receipt");
        expect(fresh.execution?.filter((s) => s.nodeId === "accept")).toHaveLength(1);
        const persisted = (await fixture.store.load(id))!.run;
        expect(persisted.delivery).toEqual(fresh.delivery);
        expect(persisted.summary).toBe(fresh.summary);
      } finally {
        await updated.dispose();
      }
    } finally {
      nowSpy.mockRestore();
    }
  } finally {
    await fixture.runner.dispose();
  }
});

test("R19 local-retained delivery persists across panel reopen without commits or pushes", async () => {
  const fixture = await deliveryFixture("仅保留本地修改");
  try {
    const id = await fixture.start();
    const before = (await fixture.git(["rev-list", "--count", "HEAD"])).stdout.trim();
    await fixture.answerRequest(id);
    await vi.waitFor(() =>
      expect(
        fixture.inspect().execution?.some((s) => s.key === "accept" && s.status === "waiting"),
      ).toBe(true),
    );
    await fixture.answer(id, "accept", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(() =>
      expect(
        fixture.inspect().execution?.some((s) => s.key === "hold" && s.status === "waiting"),
      ).toBe(true),
    );
    await fixture.answer(id, "hold", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(async () => expect((await fixture.store.load(id))?.run.status).toBe("done"));
    const run = (await fixture.store.load(id))!.run;
    expect(run.delivery).toMatchObject({
      route: "local",
      status: "local-retained",
    });
    expect(run.delivery?.target?.commit).toBeUndefined();
    expect(run.summary).toContain("Delivery: local-retained");
    expect((await fixture.git(["rev-list", "--count", "HEAD"])).stdout.trim()).toBe(before);
    expect(await fixture.bareRef()).toBe("");
    await fixture.runner.dispose();
    const reopened = new Orchestration(fixture.dataRoot);
    try {
      await reopened.restore(fixture.paseo);
      expect(reopened.inspect(fixture.parent.id)?.delivery).toMatchObject({
        route: "local",
        status: "local-retained",
      });
    } finally {
      await reopened.dispose();
    }
  } finally {
    await fixture.runner.dispose();
  }
});

test("R19 local commit records the actual target and receipt without touching the bare remote", async () => {
  const fixture = await deliveryFixture("提交到本地分支");
  try {
    const id = await fixture.start();
    await fixture.answerRequest(id);
    await vi.waitFor(() =>
      expect(
        fixture.inspect().execution?.some((s) => s.key === "accept" && s.status === "waiting"),
      ).toBe(true),
    );
    const head = await fixture.commit();
    await fixture.store.write(
      id,
      "delivery.json",
      JSON.stringify({ completed: true, commit: head, branch: "main", receipt: "commit-receipt" }),
    );
    await fixture.answer(id, "accept", JSON.stringify({ approved: true, values: {} }));
    await fixture.answer(id, "hold", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(async () => expect((await fixture.store.load(id))?.run.status).toBe("done"));
    const run = (await fixture.store.load(id))!.run;
    expect(run.delivery).toMatchObject({
      route: "commit",
      status: "local-committed",
      target: { commit: head, branch: "main" },
      operation: { kind: "commit", status: "confirmed", commit: head },
      receipt: "commit-receipt",
    });
    expect(run.summary).toContain(
      "Delivery: local-retained".replace("local-retained", "local-committed"),
    );
    expect(await fixture.bareRef()).toBe("");
    await fixture.runner.dispose();
    const reopened = new Orchestration(fixture.dataRoot);
    try {
      await reopened.restore(fixture.paseo);
      expect(reopened.inspect(fixture.parent.id)?.delivery).toMatchObject({
        status: "local-committed",
        target: { commit: head, branch: "main" },
      });
    } finally {
      await reopened.dispose();
    }
  } finally {
    await fixture.runner.dispose();
  }
});

test("R19 push stays pending until the existing approval, reconciles the real remote receipt once, and survives reopen", async () => {
  const fixture = await deliveryFixture("提交并推送到 fork/main");
  try {
    const id = await fixture.start();
    await fixture.answerRequest(id);
    await vi.waitFor(() =>
      expect(
        fixture.inspect().execution?.some((s) => s.key === "accept" && s.status === "waiting"),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(fixture.inspect().delivery?.status).toBe("pending-push-confirmation"),
    );
    expect(await fixture.bareRef()).toBe("");
    expect(fixture.inspect().delivery?.approval).toMatchObject({
      nodeKey: "accept",
      output: "acceptance.json",
      status: "pending",
    });
    const approvalCount = fixture
      .inspect()
      .execution!.filter((step) => step.kind === "approval" && step.nodeId === "accept").length;
    expect(approvalCount).toBe(1);

    await fixture.answer(id, "accept", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(() =>
      expect(
        fixture.inspect().execution?.some((s) => s.key === "hold" && s.status === "waiting"),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(fixture.inspect().delivery?.approval?.status).toBe("approved"));
    const head = await fixture.commit();
    const git = fixture.git;
    await git(["push", "fork", "HEAD:refs/heads/main"]);
    await fixture.store.write(
      id,
      "delivery.json",
      JSON.stringify({
        completed: true,
        pushed: true,
        commit: head,
        remote: "fork",
        branch: "main",
        remoteRef: head,
        range: "base.." + head,
      }),
    );
    await fixture.answer(id, "hold", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(async () => {
      const saved = (await fixture.store.load(id))?.run;
      expect(saved?.status).toBe("done");
      expect(saved?.delivery?.status).toBe("pushed");
    });
    const run = (await fixture.store.load(id))!.run;
    expect(run.delivery).toMatchObject({
      route: "push",
      status: "pushed",
      approval: { nodeKey: "accept", status: "approved" },
      target: { remote: "fork", branch: "main", commit: head, remoteRef: head },
      operation: { kind: "push", status: "confirmed", remoteRef: head },
    });
    expect(run.summary).toContain("Delivery: pushed");
    expect(
      run.execution!.filter((step) => step.kind === "approval" && step.nodeId === "accept"),
    ).toHaveLength(1);
    expect(await fixture.bareRef()).toBe(head);
    await fixture.runner.dispose();
    const reopened = new Orchestration(fixture.dataRoot);
    try {
      await reopened.restore(fixture.paseo);
      const restored = reopened.inspect(fixture.parent.id);
      expect(restored?.delivery).toMatchObject({
        status: "pushed",
        target: { commit: head, remoteRef: head },
        approval: { nodeKey: "accept", status: "approved" },
      });
      expect(restored?.delivery?.receipt).toBeTruthy();
    } finally {
      await reopened.dispose();
    }
  } finally {
    await fixture.runner.dispose();
  }
});

test("R17/R19 reconciles a lost push receipt from the remote and rejects a mismatching or rejected confirmation", async () => {
  const lost = await deliveryFixture("提交并推送到 fork/main");
  try {
    const id = await lost.start();
    await lost.answerRequest(id);
    await vi.waitFor(() =>
      expect(
        lost.inspect().execution?.some((s) => s.key === "accept" && s.status === "waiting"),
      ).toBe(true),
    );
    await lost.answer(id, "accept", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(() =>
      expect(
        lost.inspect().execution?.some((s) => s.key === "hold" && s.status === "waiting"),
      ).toBe(true),
    );
    const head = await lost.commit();
    await lost.git(["push", "fork", "HEAD:refs/heads/main"]);
    // No delivery.json receipt was saved before the disconnect.
    await lost.answer(id, "hold", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(async () => {
      const saved = (await lost.store.load(id))?.run;
      expect(saved?.status).toBe("done");
      expect(saved?.delivery?.status).toBe("pushed");
    });
    const run = (await lost.store.load(id))!.run;
    expect(run.delivery).toMatchObject({
      status: "pushed",
      target: { commit: head, remoteRef: head },
    });
    expect(run.delivery?.receipt).toContain(head);
  } finally {
    await lost.runner.dispose();
  }

  const mismatch = await deliveryFixture("提交并推送到 fork/main");
  try {
    const id = await mismatch.start();
    await mismatch.answerRequest(id);
    await vi.waitFor(() =>
      expect(
        mismatch.inspect().execution?.some((s) => s.key === "accept" && s.status === "waiting"),
      ).toBe(true),
    );
    await mismatch.answer(id, "accept", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(() =>
      expect(
        mismatch.inspect().execution?.some((s) => s.key === "hold" && s.status === "waiting"),
      ).toBe(true),
    );
    await mismatch.commit();
    await mismatch.store.write(
      id,
      "delivery.json",
      JSON.stringify({ completed: true, pushed: true, commit: "deadbeef", remoteRef: "deadbeef" }),
    );
    await mismatch.answer(id, "hold", JSON.stringify({ approved: true, values: {} }));
    await vi.waitFor(async () => {
      const saved = (await mismatch.store.load(id))?.run;
      expect(saved?.status).toBe("done");
      expect(saved?.delivery?.status).toBe("reconciliation-unknown");
    });
    const run = (await mismatch.store.load(id))!.run;
    expect(run.delivery?.status).toBe("reconciliation-unknown");
    expect(run.delivery?.message).toMatch(/does not match|could not be verified|differs/i);
  } finally {
    await mismatch.runner.dispose();
  }

  const rejected = await deliveryFixture("提交并推送到 fork/main");
  try {
    const id = await rejected.start();
    await rejected.answerRequest(id);
    await vi.waitFor(() =>
      expect(
        rejected.inspect().execution?.some((s) => s.key === "accept" && s.status === "waiting"),
      ).toBe(true),
    );
    await rejected.answer(id, "accept", JSON.stringify({ approved: false, values: {} }));
    await vi.waitFor(() => expect(rejected.inspect().status).toBe("canceled"));
    expect(rejected.inspect().delivery).toMatchObject({
      status: "push-rejected",
      approval: { nodeKey: "accept", status: "rejected" },
    });
    expect(await rejected.bareRef()).toBe("");
  } finally {
    await rejected.runner.dispose();
  }
});

test("R20 auto approval evaluates a waiting node with the fake model and consumes the grant once", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const requestItems = [
    ...Array.from({ length: 4 }, (_, index) => ({
      id: `browser-${index + 1}`,
      kind: "operation" as const,
      operation: "browser-test",
      summary: `browser ${index + 1}`,
      count: 1,
    })),
    ...Array.from({ length: 17 }, (_, index) => ({
      id: `targeted-${index + 1}`,
      kind: "operation" as const,
      operation: "isolated-test",
      summary: `targeted ${index + 1}`,
      count: 1,
    })),
  ];
  const run: Run = {
    id: randomUUID(),
    mode: "workflow",
    request: "Approve synthetic browser and targeted verification",
    status: "running",
    startedAt: 1,
    members: [],
    posts: [],
    args: {
      autoApprovalRequest: {
        id: "bunny-mixed-request",
        runId: "filled-by-runner",
        node: "filled-by-runner",
        nodeInstance: "filled-by-runner",
        materialVersion: "filled-by-runner",
        createdAt: 1,
        items: requestItems,
      },
    },
    autoApproval: {
      grant: {
        enabled: true,
        operations: ["browser-test", "isolated-test"],
        files: [],
        environments: ["isolated"],
        maxUses: 1,
        used: 0,
        version: 1,
        source: "user",
        updatedAt: 1,
      },
      decisions: [],
      pending: [],
    },
    definition: {
      version: 1,
      nodes: [
        {
          kind: "approval",
          id: "approve",
          label: "Approve verification",
          question: "Run the authorized browser and targeted tests?",
          output: "approval.json",
        },
      ],
    },
    execution: [],
  };
  run.script = workflowSource(run.definition!);
  run.digest = scriptDigest(run.script);
  await saveBoundWorkflow(store, parent, run);
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  const model = vi.fn(
    async ({ request }: { request: { id: string; materialVersion: string } }) => ({
      requestId: request.id,
      materialVersion: request.materialVersion,
      decision: "approve" as const,
      itemIds: requestItems.map((item) => item.id),
      rationale: "all requested items are inside the explicit grant",
      model: "fake-judge",
    }),
  );
  const runner = new Orchestration(root, { approvalModel: model });
  try {
    await runner.restore(paseo);
    await vi.waitFor(() => expect(runner.inspect(parent.id)?.status).toBe("done"));
    expect(model).toHaveBeenCalledTimes(1);
    const finished = runner.inspect(parent.id)!;
    expect(finished.autoApproval?.decisions[0]?.receipt?.itemIds).toEqual(
      requestItems.map((item) => item.id),
    );
    expect(finished.autoApproval?.grant?.used).toBe(1);
    expect(finished.autoApproval?.decisions).toHaveLength(1);
    expect(finished.autoApproval?.decisions[0]).toMatchObject({
      outcome: "auto-approved",
      source: "model",
      model: "fake-judge",
    });
    expect(finished.autoApproval?.decisions[0]?.receipt?.remainingUses).toBe(0);
    expect(await store.read(run.id, "approval.json")).toContain('"approved":true');
  } finally {
    await runner.dispose();
  }
});

test("R20 persisted auto approval recovers a lost response without double consumption", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const items = [
    {
      id: "op-1",
      kind: "operation" as const,
      operation: "isolated-test",
      summary: "targeted test",
      count: 1,
    },
  ];
  const definition = {
    version: 1 as const,
    nodes: [
      {
        kind: "approval" as const,
        id: "approve",
        label: "Approve",
        question: "Run?",
        output: "approval.json",
      },
    ],
  };
  const runId = randomUUID();
  const script = workflowSource(definition);
  const digest = scriptDigest(script);
  const sharedDirectory = await store.createSharedDirectory(runId);
  const materialVersion = createHash("sha256")
    .update(JSON.stringify({ digest, materials: {}, sharedDirectory }))
    .digest("hex");
  const run: Run = {
    id: runId,
    mode: "workflow",
    request: "Recover a persisted auto-approval decision",
    status: "running",
    startedAt: 1,
    members: [],
    posts: [],
    script,
    digest,
    sharedDirectory,
    args: {
      autoApprovalRequest: {
        id: "persisted-request",
        runId: "filled-by-runner",
        node: "filled-by-runner",
        nodeInstance: "filled-by-runner",
        materialVersion: "filled-by-runner",
        createdAt: 1,
        items,
      },
    },
    autoApproval: {
      grant: {
        enabled: true,
        operations: ["isolated-test"],
        files: [],
        environments: ["isolated"],
        maxUses: 1,
        used: 1,
        version: 1,
        source: "user",
        updatedAt: 1,
      },
      decisions: [
        {
          id: "decision-1",
          requestId: "persisted-request",
          node: "approve",
          nodeInstance: "approve:",
          materialVersion,
          decidedAt: 1,
          source: "model",
          grantVersion: 1,
          model: "fake-judge",
          rationale: "inside explicit grant",
          approvedItemIds: ["op-1"],
          manualItemIds: [],
          outcome: "auto-approved",
          receipt: {
            consumedAt: 1,
            grantVersion: 1,
            remainingUses: 0,
            itemIds: ["op-1"],
          },
        },
      ],
      pending: [],
    },
    definition,
    execution: [
      {
        key: "shared-directory",
        nodeId: "shared-directory",
        label: "Create shared directory",
        kind: "shared-directory",
        status: "done",
      },
      {
        key: "approve",
        nodeId: "approve",
        label: "Approve",
        kind: "approval",
        status: "waiting",
        question: "Run?",
      },
    ],
  };
  await saveBoundWorkflow(store, parent, run);
  const model = vi.fn(async () => {
    throw new Error("The persisted decision must not be evaluated again.");
  });
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  const runner = new Orchestration(root, { approvalModel: model as never });
  try {
    await runner.restore(paseo);
    await vi.waitFor(() => expect(runner.inspect(parent.id)?.status).toBe("done"));
    expect(model).not.toHaveBeenCalled();
    const saved = await store.load(runId);
    expect(saved?.run.autoApproval?.grant?.used).toBe(1);
    expect(saved?.run.autoApproval?.decisions).toHaveLength(1);
    expect(saved?.run.autoApproval?.decisions[0].receipt).toEqual(
      run.autoApproval?.decisions[0].receipt,
    );
    const answer = saved?.run.execution?.find((step) => step.key === "approve")?.answer ?? "";
    expect(answer).toContain('"approved":true');
    expect(answer).toContain("inside explicit grant");
    expect(await store.read(runId, "approval.json")).toContain("inside explicit grant");
  } finally {
    await runner.dispose();
  }
});

test("R22 restores two waiting runs for one session and keeps answer targeting isolated", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const makeRun = (request: string, startedAt: number): Run => {
    const run: Run = {
      id: randomUUID(),
      mode: "workflow",
      request,
      status: "running",
      startedAt,
      members: [],
      posts: [],
      definition: {
        version: 1,
        nodes: [
          {
            kind: "approval",
            id: "ask",
            label: "Review " + request,
            question: "Continue " + request + "?",
            output: "answer.json",
          },
        ],
      },
      execution: [],
    };
    run.script = workflowSource(run.definition!);
    run.digest = scriptDigest(run.script);
    return run;
  };
  const first = makeRun("first run", 1);
  const second = makeRun("second run", 2);
  await saveBoundWorkflow(store, parent, first);
  await saveBoundWorkflow(store, parent, second);
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  const runner = new Orchestration(root);
  try {
    await runner.restore(paseo);
    await vi.waitFor(() => {
      const runs = runner.inspect(parent.id);
      expect(runs).not.toBeNull();
    });
    expect(runner.inspect(parent.id, first.id)?.id).toBe(first.id);
    expect(runner.inspect(parent.id, second.id)?.id).toBe(second.id);
    await vi.waitFor(() => {
      expect(
        runner.inspect(parent.id, first.id)?.execution?.find((step) => step.nodeId === "ask")
          ?.status,
      ).toBe("waiting");
      expect(
        runner.inspect(parent.id, second.id)?.execution?.find((step) => step.nodeId === "ask")
          ?.status,
      ).toBe("waiting");
    });
    const listed = await runner.listRuns(parent.id);
    expect(listed.map((item) => item.runId).sort()).toEqual([first.id, second.id].sort());
    expect(listed.every((item) => item.waitingForUser && item.pendingCount === 1)).toBe(true);
    expect(listed.map((item) => item.waitingStatus)).toEqual(["approval", "approval"]);
    await runner.answer(
      parent.id,
      first.id,
      "ask",
      JSON.stringify({ approved: true, values: {}, comment: "first only" }),
    );
    await vi.waitFor(() => expect(runner.inspect(parent.id, first.id)?.status).toBe("done"));
    expect(runner.inspect(parent.id, second.id)?.status).toBe("running");
    expect(
      runner.inspect(parent.id, second.id)?.execution?.find((step) => step.nodeId === "ask")
        ?.answer,
    ).toBeUndefined();
    await runner.answer(
      parent.id,
      second.id,
      "ask",
      JSON.stringify({ approved: true, values: {}, comment: "second only" }),
    );
    await vi.waitFor(() => expect(runner.inspect(parent.id, second.id)?.status).toBe("done"));
    const firstSaved = await store.load(first.id);
    const secondSaved = await store.load(second.id);
    expect(firstSaved?.run.execution?.find((step) => step.nodeId === "ask")?.answer).toContain(
      "first only",
    );
    expect(secondSaved?.run.execution?.find((step) => step.nodeId === "ask")?.answer).toContain(
      "second only",
    );
    const reloaded = new Orchestration(root);
    try {
      await reloaded.restore(paseo);
      const restorable = await reloaded.listRuns(parent.id);
      expect(restorable.map((entry) => entry.runId).sort()).toEqual([first.id, second.id].sort());
      expect(restorable.every((entry) => entry.status === "done")).toBe(true);
      expect((await store.records()).filter((entry) => entry.owner === parent.id)).toHaveLength(2);
    } finally {
      await reloaded.dispose();
    }
    await runner.dispose();
  } finally {
    await runner.dispose();
  }
});

test("R23 旧记录恢复保留获批原件", async () => {
  const root = await directory();
  const workspace = path.join(root, "workspace");
  const dataRoot = path.join(root, "data");
  await mkdir(workspace);
  await mkdir(dataRoot);
  const approvedSource = 'print("approved old format")\n';
  const editedDraft = 'print("edited later")\n';
  const runId = "run-old-format";
  const saved = await saveApprovedDraftSnapshot({ workspace, runId, approvedSource });
  const journalDirectory = path.join(dataRoot, "draft-snapshots");
  await mkdir(journalDirectory);
  // Older records predate retryCount, nextRetryAt and lastError.
  await writeFile(
    path.join(journalDirectory, `${runId}.json`),
    JSON.stringify({
      runId,
      approvedDigest: saved.digest,
      workspace: await realpath(workspace),
      targetPath: saved.path,
      snapshotSavedAt: 50,
      status: "version",
      updatedAt: 50,
    }),
  );
  const journal = new DraftSnapshotJournalStore(dataRoot);
  expect(await journal.load(runId)).toMatchObject({
    snapshotSavedAt: 50,
    retryCount: 0,
    status: "version",
  });
  let publishes = 0;
  const published = await publishApprovedSnapshot({
    journal,
    workspace,
    runId,
    approvedSource,
    now: 100,
    publishVersion: async () => {
      publishes += 1;
      return { version: 1, directory: path.join(workspace, "paseo-workflows", runId) };
    },
  });
  expect(published.status).toBe("done");
  expect(published.version?.version).toBe(1);
  expect(published.journal.retryCount).toBe(0);
  expect(published.journal.snapshotSavedAt).toBe(50);
  expect(published.journal.approvedDigest).toBe(scriptDigest(approvedSource));
  expect(publishes).toBe(1);
  expect(await readFile(saved.path, "utf8")).toBe(approvedSource);
  expect(await readFile(saved.path, "utf8")).not.toBe(editedDraft);
  await expect(
    saveApprovedDraftSnapshot({ workspace, runId, approvedSource: editedDraft }),
  ).rejects.toThrow();
  expect(await readFile(saved.path, "utf8")).toBe(approvedSource);
  const repeated = await publishApprovedSnapshot({
    journal: new DraftSnapshotJournalStore(dataRoot),
    workspace,
    runId,
    approvedSource,
    now: 120,
    publishVersion: async () => {
      publishes += 1;
      return { version: 2, directory: path.join(workspace, "paseo-workflows", "duplicate") };
    },
  });
  expect(repeated.status).toBe("done");
  expect(repeated.version?.version).toBe(1);
  expect(publishes).toBe(1);
});

test("R23 缺记录重试不覆盖同名原件", async () => {
  const root = await directory();
  const workspace = path.join(root, "workspace");
  const dataRoot = path.join(root, "data");
  await mkdir(workspace);
  await mkdir(dataRoot);
  const runId = "run-missing-record";
  const approvedSource = 'print("approved replacement")\n';
  const original = 'print("pre-existing original")\n';
  const resolvedWorkspace = await realpath(workspace);
  const targetDirectory = path.join(resolvedWorkspace, "paseo-workflows", runId);
  await mkdir(targetDirectory, { recursive: true });
  const target = path.join(targetDirectory, "workflow.py");
  await writeFile(target, original, { mode: 0o600 });
  const journal = new DraftSnapshotJournalStore(dataRoot);
  expect(await journal.load(runId)).toBeUndefined();
  let publishes = 0;
  const failed = await publishApprovedSnapshot({
    journal,
    workspace,
    runId,
    approvedSource,
    now: 100,
    backoff: () => 10,
    publishVersion: async () => {
      publishes += 1;
      return { version: 1, directory: path.join(resolvedWorkspace, "paseo-workflows", "v1") };
    },
  });
  expect(failed.status).toBe("retry");
  expect(failed.version).toBeUndefined();
  expect(publishes).toBe(0);
  expect(await readFile(target, "utf8")).toBe(original);
  const persisted = await new DraftSnapshotJournalStore(dataRoot).load(runId);
  expect(persisted?.status).toBe("pending");
  expect(persisted?.snapshotSavedAt).toBeUndefined();
  expect(persisted?.versionPublished).toBeUndefined();
  expect(persisted?.lastError).toContain("保存并重试");
  expect(
    (await readdir(path.join(resolvedWorkspace, "paseo-workflows"))).filter((name) =>
      /v\d+/.test(name),
    ),
  ).toEqual([]);
  const retried = await publishApprovedSnapshot({
    journal: new DraftSnapshotJournalStore(dataRoot),
    workspace,
    runId,
    approvedSource,
    now: 111,
    backoff: () => 10,
    publishVersion: async () => {
      publishes += 1;
      return { version: 1, directory: path.join(resolvedWorkspace, "paseo-workflows", "v1") };
    },
  });
  expect(retried.status).toBe("retry");
  expect(publishes).toBe(0);
  expect(await readFile(target, "utf8")).toBe(original);
});

test("R23 时间戳零重启仍保持身份", async () => {
  const root = await directory();
  const workspace = path.join(root, "workspace");
  const dataRoot = path.join(root, "data");
  await mkdir(workspace);
  await mkdir(dataRoot);
  const runId = "run-zero-time";
  const approvedSource = 'print("approved zero timestamp")\n';
  const saved = await saveApprovedDraftSnapshot({ workspace, runId, approvedSource });
  const journal = new DraftSnapshotJournalStore(dataRoot);
  await journal.save({
    runId,
    approvedDigest: saved.digest,
    workspace: await realpath(workspace),
    targetPath: saved.path,
    snapshotSavedAt: 0,
    status: "version",
    retryCount: 0,
    updatedAt: 0,
  });
  let publishes = 0;
  const failed = await publishApprovedSnapshot({
    journal,
    workspace,
    runId,
    approvedSource,
    now: 500,
    backoff: () => 20,
    publishVersion: async () => {
      publishes += 1;
      throw new Error("disk busy");
    },
  });
  expect(failed.status).toBe("retry");
  expect(publishes).toBe(1);
  expect(failed.journal.snapshotSavedAt).toBe(0);
  expect(failed.journal.status).toBe("version");
  expect(failed.journal.retryCount).toBe(1);
  expect(await readFile(saved.path, "utf8")).toBe(approvedSource);
  const persisted = await new DraftSnapshotJournalStore(dataRoot).load(runId);
  expect(persisted?.snapshotSavedAt).toBe(0);
  expect(persisted?.status).toBe("version");
  const early = await publishApprovedSnapshot({
    journal: new DraftSnapshotJournalStore(dataRoot),
    workspace,
    runId,
    approvedSource,
    now: 510,
    publishVersion: async () => {
      publishes += 1;
      return { version: 1, directory: path.join(workspace, "paseo-workflows", runId) };
    },
  });
  expect(early.status).toBe("retry");
  expect(publishes).toBe(1);
  const resumed = await publishApprovedSnapshot({
    journal: new DraftSnapshotJournalStore(dataRoot),
    workspace,
    runId,
    approvedSource,
    now: 520,
    publishVersion: async () => {
      publishes += 1;
      return {
        version: 1,
        directory: path.join(await realpath(workspace), "paseo-workflows", runId),
      };
    },
  });
  expect(resumed.status).toBe("done");
  expect(resumed.version?.version).toBe(1);
  expect(resumed.journal.snapshotSavedAt).toBe(0);
  expect(resumed.journal.versionPublished?.version).toBe(1);
  expect(publishes).toBe(2);
  expect(await readFile(saved.path, "utf8")).toBe(approvedSource);
  const repeated = await publishApprovedSnapshot({
    journal: new DraftSnapshotJournalStore(dataRoot),
    workspace,
    runId,
    approvedSource,
    now: 530,
    publishVersion: async () => {
      publishes += 1;
      return { version: 2, directory: path.join(workspace, "paseo-workflows", "duplicate") };
    },
  });
  expect(repeated.status).toBe("done");
  expect(repeated.version?.version).toBe(1);
  expect(publishes).toBe(2);
});

test("R23 retryDraftSnapshot resumes an interrupted draft snapshot and publishes one version without re-execution", async () => {
  const root = await directory();
  const workspace = path.join(root, "workspace");
  const dataRoot = path.join(root, "data");
  await mkdir(workspace);
  await mkdir(dataRoot);
  const store = new WorkflowStore(dataRoot);
  const optimizations = new OptimizationStore(dataRoot);
  const script = 'print("approved snapshot")\n';
  const digest = scriptDigest(script);
  const workflowKey = await resolveWorkflowKey({ workspace, digest });
  const parent = { id: randomUUID(), cwd: workspace } as PaseoAgent;
  const runId = randomUUID();
  const applied = await optimizations.applyProposal(
    workflowKey,
    { runId, workflowDigest: digest, now: 100 },
    {
      summary: "Keep verified lesson",
      lessons: [
        {
          id: "lesson-1",
          title: "Verified lesson",
          guidance: "Reuse this evidence",
          status: "verified",
          evidence: "synthetic",
        },
      ],
      scripts: [],
    },
  );
  const run: Run = {
    id: runId,
    mode: "workflow",
    request: "Draft optimization",
    status: "done",
    startedAt: 1,
    members: [],
    posts: [],
    script,
    digest,
    autoOptimize: true,
    optimization: {
      status: "done",
      workflowKey,
      revision: applied.record.revision,
      materialVersions: {},
      snapshotError:
        "保存获批工作流快照失败：simulated interruption。已保留复盘结果，请点击「保存并重试」。",
      snapshotRetryable: true,
      snapshotRetryCount: 1,
      snapshotNextRetryAt: 1500,
    },
  };
  run.target ??= (
    await resolveWorkflowTarget({} as PaseoApi, { cwd: workspace, workspaceId: null })
  ).target;
  await store.save(parent.id, run);
  // Simulate a previous process that wrote the approved snapshot then stopped before version publication.
  const preSaved = await saveApprovedDraftSnapshot({
    workspace,
    runId,
    approvedSource: script,
    approvedDigest: digest,
  });
  const journal = new DraftSnapshotJournalStore(dataRoot);
  await journal.save({
    runId,
    approvedDigest: digest,
    workspace: await realpath(workspace),
    targetPath: preSaved.path,
    snapshotSavedAt: 50,
    status: "version",
    retryCount: 1,
    updatedAt: 50,
  });
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
    workspaces: { ref: () => ({ refresh: async () => ({ workspaceDirectory: workspace }) }) },
  } as unknown as PaseoApi;
  let now = 1000;
  const runner = new Orchestration(dataRoot, { now: () => now });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const retry = vi.spyOn(runner, "retryDraftSnapshot");
  try {
    await runner.restore(paseo);
    now = 1499;
    await vi.advanceTimersByTimeAsync(499);
    expect(retry).not.toHaveBeenCalled();
    expect((await journal.load(runId))?.status).toBe("version");
    now = 1500;
    await vi.advanceTimersByTimeAsync(1);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledWith(parent.id, runId);
    const manual = runner.retryDraftSnapshot(parent.id, runId);
    const racing = expect(manual).rejects.toThrow("already saved");
    const retried = await retry.mock.results[0].value;
    await racing;
    expect(retried.run.optimization?.snapshotError).toBeUndefined();
    expect(retried.run.optimization?.sourceSnapshot?.path).toBe(preSaved.path);
    expect(retried.run.optimization?.version?.version).toBe(1);
    expect(await readFile(preSaved.path, "utf8")).toBe(script);
    expect((await journal.load(runId))?.status).toBe("done");
    const saved = await store.load(runId);
    expect(saved?.run.status).toBe("done");
    expect(saved?.run.execution ?? []).toEqual([]);
    const versions = (await readdir(path.dirname(preSaved.path))).filter((name) =>
      /v\d+/.test(name),
    );
    expect(versions.length).toBeLessThanOrEqual(1);
    // Repeating the retry must not publish another version.
    await expect(runner.retryDraftSnapshot(parent.id, runId)).rejects.toThrow("already saved");
    const afterRepeat = (await readdir(path.dirname(preSaved.path))).filter((name) =>
      /v\d+/.test(name),
    );
    expect(afterRepeat).toEqual(versions);
  } finally {
    retry.mockRestore();
    vi.useRealTimers();
    await runner.dispose();
  }
});

test("R21 auto retry uses a local fake ACP channel to probe original config and resume the failed branch once", async () => {
  const channel = {
    reads: 0,
    sets: [] as Array<{ model: string; thinking?: string }>,
    prompts: [] as Array<{ prompt: string; tools: string }>,
    failPrompts: 1,
  };
  const fixture = await retryFixture(undefined, async (root) => {
    const adapter = {
      readConfig: async () => {
        channel.reads += 1;
        return { alive: true, config: { model: "gemini", thinking: "high" } };
      },
      setConfig: async (config: { model: string; thinking?: string }) => {
        channel.sets.push(config);
      },
      shortPrompt: async (request: { prompt: string; tools: string }) => {
        channel.prompts.push({ prompt: request.prompt, tools: request.tools });
        if (channel.failPrompts-- > 0) return { complete: true, reply: "models: [gemini]" };
        return { complete: true, reply: "OK", model: "gemini", thinking: "high" };
      },
    };
    return new Orchestration(root, { acpAdapter: async () => adapter });
  });
  const { runner, store, worker, handle, inspect, launch } = fixture;
  Object.assign(worker, { model: "gemini", thinkingOptionId: "high" });
  handle.startTurn.mockRejectedValueOnce(
    new Error("Parallel branch failed: " + ACP_MODEL_CONFIG_ERROR),
  );
  handle.waitForFinish.mockImplementationOnce(async (_timeout: number, turnId: string) => {
    await runner.writeArtifact(worker.id, "kept.md", "kept", { turnId });
    await runner.writeArtifact(worker.id, "missing.md", "done", { turnId });
    return { status: "idle", lastMessage: "Finished" };
  });
  try {
    const id = await launch({ autoRetry: true, autoOptimize: false });
    await expect.poll(() => inspect().status, { timeout: 8000 }).toBe("done");
    expect(channel.reads).toBeGreaterThanOrEqual(2);
    expect(channel.sets.length).toBeGreaterThanOrEqual(2);
    expect(
      channel.sets.every((config) => config.model === "gemini" && config.thinking === "high"),
    ).toBe(true);
    expect(channel.prompts.length).toBeGreaterThanOrEqual(2);
    expect(channel.prompts.every((item) => item.tools === "disabled")).toBe(true);
    expect(channel.prompts.every((item) => item.prompt === ACP_PROBE_PROMPT)).toBe(true);
    expect(handle.waitForFinish).toHaveBeenCalledTimes(1);
    const saved = await store.load(id);
    const entries = saved?.run.acpRecovery?.entries ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ branch: "work", round: 1, attempt: 1 });
    expect(entries[0]?.probe?.ok).toBe(true);
    expect(entries[0]?.status).toMatch(/recovered|done/);
    expect(saved?.run.status).toBe("done");
  } finally {
    await runner.dispose();
  }
});

test("R20.1-W2 评估期间撤销后迟到结果不能恢复授权", async () => {
  for (const update of ["revoke", "quota"] as const) {
    const root = await directory();
    const store = new WorkflowStore(root);
    const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
    const items = [
      {
        id: "b1",
        kind: "operation" as const,
        operation: "browser-test",
        summary: "browser 1",
        count: 1,
      },
    ];
    const run: Run = {
      id: randomUUID(),
      mode: "workflow",
      request: "Race manual and model",
      status: "running",
      startedAt: 1,
      members: [],
      posts: [],
      args: {
        autoApprovalRequest: {
          id: "race-request",
          runId: "filled",
          node: "filled",
          nodeInstance: "filled",
          materialVersion: "filled",
          createdAt: 1,
          items,
        },
      },
      autoApproval: {
        grant: {
          enabled: true,
          operations: ["browser-test"],
          files: [],
          environments: ["isolated"],
          maxUses: 1,
          used: 0,
          version: 1,
          source: "user",
          updatedAt: 1,
        },
        decisions: [],
        pending: [],
      },
      definition: {
        version: 1,
        nodes: [
          {
            kind: "approval",
            id: "approve",
            label: "Approve",
            question: "Run?",
            output: "approval.json",
          },
        ],
      },
      execution: [],
    };
    run.script = workflowSource(run.definition!);
    run.digest = scriptDigest(run.script);
    await saveBoundWorkflow(store, parent, run);
    const paseo = {
      agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
    } as unknown as PaseoApi;
    const gate = Promise.withResolvers<void>();
    const modelStarted = Promise.withResolvers<void>();
    const model = vi.fn(
      async ({ request }: { request: { id: string; materialVersion: string } }) => {
        modelStarted.resolve();
        await gate.promise;
        return {
          requestId: request.id,
          materialVersion: request.materialVersion,
          decision: "approve" as const,
          itemIds: ["b1"],
          rationale: "approved by model",
          model: "fake-judge",
        };
      },
    );
    const runner = new Orchestration(root, { approvalModel: model });
    try {
      await runner.restore(paseo);
      await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(
          runner.inspect(parent.id)?.execution?.find((step) => step.nodeId === "approve")?.status,
        ).toBe("waiting"),
      );
      if (update === "revoke") {
        await runner.revokeAutoApproval(parent.id, run.id);
      } else {
        await runner.configureAutoApproval(parent.id, run.id, {
          enabled: true,
          operations: ["browser-test"],
          environments: ["isolated"],
          files: [],
          maxUses: 2,
        });
      }
      gate.resolve();
      await model.mock.results[0].value;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const saved = await store.load(run.id);
      for (const state of [runner.inspect(parent.id), saved?.run]) {
        if (update === "revoke") {
          expect(state?.autoApproval?.grant).toMatchObject({ enabled: false, used: 0, version: 2 });
        } else {
          expect(state?.autoApproval?.grant).toMatchObject({
            enabled: true,
            maxUses: 2,
            used: 0,
            version: 2,
          });
        }
        expect(state?.autoApproval?.decisions).toEqual([]);
        expect(state?.execution?.find((step) => step.key === "approve")?.status).toBe("waiting");
      }
      expect(model).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve();
      await runner.dispose();
    }
  }
});

test("R20 manual answer racing an in-flight model evaluation keeps the human decision and consumes no auto quota", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const items = [
    {
      id: "b1",
      kind: "operation" as const,
      operation: "browser-test",
      summary: "browser 1",
      count: 1,
    },
  ];
  const run: Run = {
    id: randomUUID(),
    mode: "workflow",
    request: "Race manual and model",
    status: "running",
    startedAt: 1,
    members: [],
    posts: [],
    args: {
      autoApprovalRequest: {
        id: "race-request",
        runId: "filled",
        node: "filled",
        nodeInstance: "filled",
        materialVersion: "filled",
        createdAt: 1,
        items,
      },
    },
    autoApproval: {
      grant: {
        enabled: true,
        operations: ["browser-test"],
        files: [],
        environments: ["isolated"],
        maxUses: 1,
        used: 0,
        version: 1,
        source: "user",
        updatedAt: 1,
      },
      decisions: [],
      pending: [],
    },
    definition: {
      version: 1,
      nodes: [
        {
          kind: "approval",
          id: "approve",
          label: "Approve",
          question: "Run?",
          output: "approval.json",
        },
      ],
    },
    execution: [],
  };
  run.script = workflowSource(run.definition!);
  run.digest = scriptDigest(run.script);
  await saveBoundWorkflow(store, parent, run);
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  const gate = Promise.withResolvers<{
    requestId: string;
    materialVersion: string;
    decision: "approve";
    itemIds: string[];
    rationale: string;
    model: string;
  }>();
  const modelStarted = Promise.withResolvers<void>();
  const model = vi.fn(async ({ request }: { request: { id: string; materialVersion: string } }) => {
    modelStarted.resolve();
    await gate.promise;
    return {
      requestId: request.id,
      materialVersion: request.materialVersion,
      decision: "approve" as const,
      itemIds: ["b1"],
      rationale: "approved by model",
      model: "fake-judge",
    };
  });
  const runner = new Orchestration(root, { approvalModel: model });
  try {
    await runner.restore(paseo);
    await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(
        runner.inspect(parent.id)?.execution?.find((step) => step.nodeId === "approve")?.status,
      ).toBe("waiting"),
    );
    // User answers while the model call is still in flight.
    await runner.answer(
      parent.id,
      run.id,
      "approve",
      JSON.stringify({ approved: true, values: {}, comment: "human decision first" }),
    );
    await vi.waitFor(() => expect(runner.inspect(parent.id)?.status).toBe("done"));
    gate.resolve(undefined as never);
    await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const saved = await store.load(run.id);
    const answer = saved?.run.execution?.find((step) => step.nodeId === "approve")?.answer;
    expect(saved?.run.autoApproval?.pending).toEqual([]);
    expect(answer).toContain("human decision first");
    expect(answer).not.toContain("模型自动审批");
    expect(saved?.run.autoApproval?.grant?.used).toBe(0);
    expect(saved?.run.autoApproval?.decisions.some((decision) => decision.receipt)).toBe(false);
    const output = await store.read(run.id, "approval.json");
    expect(output).toContain("human decision first");
    expect(output).toBe(answer);
    expect(model).toHaveBeenCalledTimes(1);
  } finally {
    await runner.dispose();
  }
});

test("R21 cancelling during ACP probe backoff stops probes and retries without stale resurrection", async () => {
  const channel = { reads: 0, prompts: 0 };
  const fixture = await retryFixture(undefined, async (root) => {
    const adapter = {
      readConfig: async () => ({ alive: true, config: { model: "gemini", thinking: "high" } }),
      setConfig: async () => undefined,
      shortPrompt: async () => {
        channel.prompts += 1;
        return { complete: true, reply: "models: [gemini]" };
      },
    };
    void channel.reads;
    return new Orchestration(root, { acpAdapter: async () => adapter, random: () => 0 });
  });
  const { runner, store, parent, worker, handle, inspect, launch } = fixture;
  Object.assign(worker, { model: "gemini", thinkingOptionId: "high" });
  handle.startTurn.mockRejectedValueOnce(
    new Error("Parallel branch failed: " + ACP_MODEL_CONFIG_ERROR),
  );
  try {
    const id = await launch({ autoRetry: true, autoOptimize: false });
    await expect.poll(() => channel.prompts, { timeout: 3000 }).toBeGreaterThanOrEqual(1);
    const readsAtCancel = channel.prompts;
    await runner.cancel(parent.id, id);
    await expect(runner.cancel(parent.id, id)).resolves.toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(channel.prompts).toBe(readsAtCancel);
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
    expect(handle.waitForFinish).not.toHaveBeenCalled();
    const current = inspect();
    expect(current.status).toBe("canceled");
    const entries = current.acpRecovery?.entries ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0]?.status).toBe("canceled");
    expect(entries[0]?.nextRetryAt).toBeUndefined();
    const saved = await store.load(id);
    expect(saved?.run.status).toBe("canceled");
    expect(saved?.run.acpRecovery?.entries[0]?.status).toBe("canceled");
  } finally {
    await runner.dispose();
  }
});

test("R21 ordinary non-ACP failure does not create ACP recovery and keeps manual retry semantics", async () => {
  const fixture = await retryFixture(
    undefined,
    async (root) =>
      new Orchestration(root, {
        acpAdapter: async () => {
          throw new Error("ACP adapter must not be called for ordinary failures");
        },
      }),
  );
  const { runner, parent, handle, inspect, launch } = fixture;
  handle.startTurn.mockRejectedValueOnce(new Error("Provider rejected malformed business request"));
  handle.waitForFinish.mockImplementationOnce(async (_timeout: number, turnId: string) => {
    await runner.writeArtifact(fixture.worker.id, "kept.md", "kept", { turnId });
    await runner.writeArtifact(fixture.worker.id, "missing.md", "done", { turnId });
    return { status: "idle", lastMessage: "Finished" };
  });
  try {
    const id = await launch({ autoRetry: false, autoOptimize: false });
    await expect.poll(() => inspect().status, { timeout: 5000 }).toBe("failed");
    const failed = inspect();
    expect(failed.error).toContain("malformed business request");
    expect(failed.acpRecovery?.entries ?? []).toHaveLength(0);
    expect(handle.waitForFinish).not.toHaveBeenCalled();
    await runner.cancel(parent.id, id);
    expect(inspect().status).toBe("failed");
    expect(inspect().error).toContain("malformed business request");
    await runner.retryWithAi(parent.id, id, { skipDiagnosis: true });
    await expect.poll(() => inspect().status, { timeout: 5000 }).toBe("done");
    expect(handle.waitForFinish).toHaveBeenCalledTimes(1);
    expect(inspect().acpRecovery?.entries ?? []).toHaveLength(0);
  } finally {
    await runner.dispose();
  }
});

test("R21 cancelling one backoff run leaves another waiting session run unaffected and advancing once", async () => {
  const channel = { prompts: 0 };
  const fixture = await retryFixture(undefined, async (root) => {
    const adapter = {
      readConfig: async () => ({ alive: true, config: { model: "gemini", thinking: "high" } }),
      setConfig: async () => undefined,
      shortPrompt: async () => {
        channel.prompts += 1;
        return { complete: true, reply: "models: [gemini]" };
      },
    };
    return new Orchestration(root, { acpAdapter: async () => adapter, random: () => 0 });
  });
  const { runner, store, parent, worker, handle, launch } = fixture;
  Object.assign(worker, { model: "gemini", thinkingOptionId: "high" });
  const otherId = randomUUID();
  const other: Run = {
    id: otherId,
    mode: "workflow",
    request: "Other waiting run",
    status: "running",
    startedAt: 1,
    members: [],
    posts: [],
    definition: {
      version: 1,
      nodes: [
        {
          kind: "approval",
          id: "ask",
          label: "Ask",
          question: "Continue other run?",
          output: "answer.json",
        },
      ],
    },
    execution: [
      {
        key: "ask",
        nodeId: "ask",
        label: "Ask",
        kind: "approval",
        status: "waiting",
        question: "Continue other run?",
      },
    ],
  };
  other.script = workflowSource(other.definition!);
  other.digest = scriptDigest(other.script);
  await saveBoundWorkflow(store, parent, other);
  handle.startTurn.mockRejectedValueOnce(
    new Error("Parallel branch failed: " + ACP_MODEL_CONFIG_ERROR),
  );
  try {
    const id = await launch({ autoRetry: true, autoOptimize: false });
    await expect.poll(() => channel.prompts, { timeout: 3000 }).toBeGreaterThanOrEqual(1);
    await vi.waitFor(() =>
      expect(
        runner.inspect(parent.id, otherId)?.execution?.find((step) => step.nodeId === "ask")
          ?.status,
      ).toBe("waiting"),
    );
    const promptsAtCancel = channel.prompts;
    await runner.cancel(parent.id, id);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(channel.prompts).toBe(promptsAtCancel);
    expect(runner.inspect(parent.id, id)?.status).toBe("canceled");
    expect(runner.inspect(parent.id, id)?.acpRecovery?.entries[0]?.status).toBe("canceled");
    expect(runner.inspect(parent.id, otherId)?.status).toBe("running");
    const savedOther = await store.load(otherId);
    expect(savedOther?.run.status).toBe("running");
    expect(savedOther?.run.execution?.find((step) => step.nodeId === "ask")?.status).toBe(
      "waiting",
    );
    expect(savedOther?.run.acpRecovery).toBeUndefined();
    await runner.answer(
      parent.id,
      otherId,
      "ask",
      JSON.stringify({ approved: true, values: {}, comment: "only other run" }),
    );
    await expect
      .poll(() => runner.inspect(parent.id, otherId)?.status, { timeout: 5000 })
      .toBe("done");
    await expect(
      runner.answer(
        parent.id,
        otherId,
        "ask",
        JSON.stringify({ approved: true, values: {}, comment: "duplicate" }),
      ),
    ).rejects.toThrow();
    expect((await store.load(otherId))?.run.status).toBe("done");
    expect(
      (await store.load(otherId))?.run.execution?.find((step) => step.nodeId === "ask")?.answer,
    ).toContain("only other run");
  } finally {
    await runner.dispose();
  }
});
interface AcpParallelFixtureOptions {
  maxRounds: number;
  fail: Set<string>;
  autoRetry: boolean;
  now: () => number;
  adapter: (entry: AcpRecoveryEntry) => Promise<AcpSessionAdapter | undefined>;
  beforeFail?: (name: string, round: number) => Promise<void>;
  onWrite?: (name: string, round: number) => void;
}

async function acpParallelFixture(options: AcpParallelFixtureOptions) {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = {
    id: randomUUID(),
    cwd: root,
    provider: "codex",
    status: "idle",
  } as PaseoAgent;
  let runId = "";
  const logs = { start: [] as string[], writes: [] as string[] };
  const turns = new Map<string, { key: string; round: number; name: string }>();
  const failures = new Set<string>();
  const waitForFinish = async (name: string, turnId: string) => {
    const info = turns.get(turnId)!;
    if (name === "A") {
      await store.write(runId, "a.md", `A round ${info.round} ${turnId}`);
    } else {
      await store.write(runId, "b.md", `B round ${info.round} ${turnId}`);
      await store.write(runId, "stop.txt", info.round >= options.maxRounds ? "yes" : "no");
    }
    logs.writes.push(`${name}:${info.key}`);
    options.onWrite?.(name, info.round);
    return { status: "idle", lastMessage: `${name} round ${info.round} done` };
  };
  const makeWorker = (name: string, model: string) => {
    const agent = {
      id: randomUUID(),
      cwd: root,
      provider: "codex",
      model,
      thinkingOptionId: "high",
      status: "idle",
      options: { sandbox_mode: "read-only", approval_policy: "never" },
      labels: {},
    } as unknown as PaseoAgent;
    const handle = {
      id: agent.id,
      refresh: async () => ({ agent }),
      startTurn: vi.fn(async (prompt: string) => {
        const match = /node (loop:(\d+)\/review-[ab])\./.exec(prompt);
        const key = match?.[1] ?? "unknown";
        const round = Number(match?.[2] ?? 0);
        logs.start.push(`${name}:${key}`);
        const failKey = `${name}:${round}`;
        if (options.fail.has(failKey) && !failures.has(failKey)) {
          failures.add(failKey);
          await options.beforeFail?.(name, round);
          throw new Error("Parallel branch failed: " + ACP_MODEL_CONFIG_ERROR);
        }
        const turnId = randomUUID();
        turns.set(turnId, { key, round, name });
        return turnId;
      }),
      timeline: { refetch: async () => ({ entries: [] }) },
      waitForFinish: vi.fn(async (_timeout: number, turnId: string) => waitForFinish(name, turnId)),
      closeSession: vi.fn(async () => {}),
    };
    return { agent, handle };
  };
  const first = makeWorker("A", "claude-sonnet");
  const second = makeWorker("B", "gemini");
  const workers = new Map<string, typeof first.handle>([
    [first.agent.id, first.handle],
    [second.agent.id, second.handle],
  ]);
  const paseo = {
    agents: {
      create: vi.fn(async (request: { title: string }) =>
        request.title.includes("Agent A") ? first.handle : second.handle,
      ),
      ref: (id: string) => workers.get(id) ?? { refresh: async () => ({ agent: parent }) },
      list: vi.fn(async () => ({ entries: [], pageInfo: { nextCursor: null } })),
    },
    providers: {
      listModels: async () => ({ models: [{ id: "claude-sonnet" }, { id: "gemini" }] }),
    },
  } as unknown as PaseoApi;
  const nodes: WorkflowDefinition["nodes"] = [
    { kind: "create-agent", id: "agent-a", label: "Agent A", access: "read-only" },
    { kind: "create-agent", id: "agent-b", label: "Agent B", access: "read-only" },
    {
      kind: "loop",
      id: "loop",
      label: "Loop",
      maxIterations: options.maxRounds,
      until: { file: "stop.txt", equals: "yes" },
      body: [
        {
          kind: "parallel",
          id: "reviews",
          label: "Reviews",
          branches: [
            [
              {
                kind: "agent-turn",
                id: "review-a",
                label: "Review A",
                agent: "agent-a",
                prompt: "Review A",
                outputs: ["a.md"],
              },
            ],
            [
              {
                kind: "agent-turn",
                id: "review-b",
                label: "Review B",
                agent: "agent-b",
                prompt: "Review B",
                outputs: ["b.md", "stop.txt"],
              },
            ],
          ],
        },
      ],
      onLimit: [],
    },
  ];
  const script = workflowSource({ version: 1, nodes });
  const runner = new Orchestration(root, {
    now: options.now,
    random: () => 0,
    acpAdapter: options.adapter,
  });
  await runner.launch(
    parent.id,
    { mode: "workflow", request: "Parallel ACP recovery", script, forceReview: true },
    paseo,
  );
  const review = runner.inspect(parent.id)!;
  runId = review.id;
  await runner.approve(parent.id, runId, review.digest!, {
    autoRetry: options.autoRetry,
    autoOptimize: false,
  });
  return {
    root,
    store,
    parent,
    runner,
    paseo,
    logs,
    first,
    second,
    runId,
    inspect: () => runner.inspect(parent.id, runId)!,
  };
}

async function driveAcpFixture(
  fixture: Awaited<ReturnType<typeof acpParallelFixture>>,
  now: { value: number },
  predicate: (run: Run) => boolean,
  timeout = 12000,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const current = fixture.inspect();
    if (predicate(current)) return current;
    for (const entry of current.acpRecovery?.entries ?? []) {
      if (entry.status === "waiting" && entry.nextRetryAt !== undefined)
        now.value = Math.max(now.value + 1, entry.nextRetryAt);
    }
    await delay(40);
  }
  throw new Error("Timed out waiting for ACP recovery state");
}

test("R21 parallel parent recovery isolates child round and attempt", async () => {
  const now = { value: 1000 };
  const logs = {
    reads: [] as Array<{ branch: string; model: string }>,
    sets: [] as Array<{ branch: string; model: string; thinking?: string }>,
    prompts: [] as Array<{
      branch: string;
      model: string;
      thinking?: string;
      tools: string;
      prompt: string;
    }>,
  };
  const fixture = await acpParallelFixture({
    maxRounds: 10,
    fail: new Set(["A:9", "B:10"]),
    autoRetry: true,
    now: () => now.value,
    adapter: async (entry) => ({
      readConfig: async () => {
        logs.reads.push({ branch: entry.branch, model: entry.model });
        return { alive: true, config: { model: entry.model, thinking: entry.thinking } };
      },
      setConfig: async (config) => {
        logs.sets.push({ branch: entry.branch, ...config });
      },
      shortPrompt: async (request) => {
        logs.prompts.push({
          branch: entry.branch,
          model: request.model,
          thinking: request.thinking,
          tools: request.tools,
          prompt: request.prompt,
        });
        return {
          complete: true,
          reply: "OK",
          model: request.model,
          thinking: request.thinking,
        };
      },
    }),
  });
  try {
    const final = await driveAcpFixture(fixture, now, (run) => run.status === "done");
    const entries = final.acpRecovery?.entries ?? [];
    expect(entries).toHaveLength(2);
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          branch: "loop:9/review-a",
          round: 9,
          attempt: 1,
          model: "claude-sonnet",
          status: "recovered",
          probe: expect.objectContaining({ ok: true }),
        }),
        expect.objectContaining({
          branch: "loop:10/review-b",
          round: 10,
          attempt: 1,
          model: "gemini",
          status: "recovered",
          probe: expect.objectContaining({ ok: true }),
        }),
      ]),
    );
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(2);
    expect(entries.every((entry) => !entry.nodeKey.includes("reviews"))).toBe(true);
    expect(logs.reads).toHaveLength(2);
    expect(logs.sets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          branch: "loop:9/review-a",
          model: "claude-sonnet",
          thinking: "high",
        }),
        expect.objectContaining({ branch: "loop:10/review-b", model: "gemini", thinking: "high" }),
      ]),
    );
    expect(logs.prompts).toHaveLength(2);
    expect(
      logs.prompts.every((item) => item.tools === "disabled" && item.prompt === ACP_PROBE_PROMPT),
    ).toBe(true);
    const step = (key: string) => final.execution?.find((entry) => entry.key === key);
    expect(step("loop:9/review-a")).toMatchObject({ status: "done", attempt: 2 });
    expect(step("loop:9/review-b")).toMatchObject({ status: "done", attempt: 1 });
    expect(step("loop:10/review-a")).toMatchObject({ status: "done", attempt: 1 });
    expect(step("loop:10/review-b")).toMatchObject({ status: "done", attempt: 2 });
    const starts = (value: string) => fixture.logs.start.filter((item) => item === value).length;
    expect(starts("A:loop:9/review-a")).toBe(2);
    expect(starts("B:loop:10/review-b")).toBe(2);
    expect(starts("A:loop:8/review-a")).toBe(1);
    expect(starts("B:loop:9/review-b")).toBe(1);
    expect(starts("A:loop:10/review-a")).toBe(1);
  } finally {
    await fixture.runner.dispose();
  }

  const dedupe = new AcpRecoveryController({
    now: () => 0,
    adapter: async () => undefined,
  });
  const first = dedupe.register({
    runId: "rounds",
    nodeKey: "loop:10/review-a",
    branch: "loop:10/review-a",
    round: 10,
    attempt: 2,
    model: "claude-sonnet",
    cause: "model-configuration",
  });
  expect(first.created).toBe(true);
  expect(
    dedupe.register({
      runId: "rounds",
      nodeKey: "loop:10/review-a",
      branch: "loop:10/review-a",
      round: 10,
      attempt: 2,
      model: "claude-sonnet",
      cause: "model-configuration",
    }).created,
  ).toBe(false);
  expect(
    dedupe.register({
      runId: "rounds",
      nodeKey: "loop:10/review-b",
      branch: "loop:10/review-b",
      round: 10,
      attempt: 1,
      model: "gemini",
      cause: "model-configuration",
    }).created,
  ).toBe(true);
  expect(dedupe.snapshot().entries).toHaveLength(2);
  expect(new Set(dedupe.snapshot().entries.map((entry) => entry.id)).size).toBe(2);
  dedupe.cancel();

  let reconcileNow = 0;
  const reconcileLogs = { calls: [] as string[], reads: 0, prompts: 0 };
  const sequence = [
    {
      receipt: "completed" as const,
      artifactVersionMatches: false,
      sameSession: true,
      hasResult: true,
    },
    {
      receipt: "completed" as const,
      artifactVersionMatches: true,
      sameSession: true,
      hasResult: true,
    },
  ];
  const reuse = new AcpRecoveryController({
    now: () => reconcileNow,
    random: () => 0,
    adapter: async () => ({
      reconcileRound: async (entry) => {
        reconcileLogs.calls.push(entry.id);
        return (
          sequence.shift() ?? {
            receipt: "completed" as const,
            artifactVersionMatches: true,
            sameSession: true,
            hasResult: true,
          }
        );
      },
      readConfig: async () => {
        reconcileLogs.reads += 1;
        return { alive: true };
      },
      setConfig: async () => undefined,
      shortPrompt: async () => {
        reconcileLogs.prompts += 1;
        return { complete: true, reply: "OK" };
      },
    }),
  });
  const reuseEntry = reuse.register({
    runId: "reuse",
    nodeKey: "loop:9/review-a",
    branch: "loop:9/review-a",
    round: 9,
    attempt: 1,
    model: "claude-sonnet",
    cause: "model-configuration",
  });
  reconcileNow = reuseEntry.entry.nextRetryAt!;
  reuse.start();
  await delay(5);
  expect(reconcileLogs.calls).toHaveLength(1);
  expect(reuse.snapshot().entries[0]).toMatchObject({ status: "waiting" });
  expect(reconcileLogs.reads).toBe(0);
  reconcileNow = reuse.snapshot().entries[0]!.nextRetryAt!;
  reuse.start();
  await delay(5);
  expect(reconcileLogs.calls).toHaveLength(2);
  expect(reuse.snapshot().entries[0]).toMatchObject({ status: "done", reusedResult: true });
  expect(reconcileLogs.reads).toBe(0);
  expect(reconcileLogs.prompts).toBe(0);
  const calls = reconcileLogs.calls.length;
  reconcileNow += 1000;
  reuse.start();
  await delay(5);
  expect(reconcileLogs.calls).toHaveLength(calls);
  reuse.cancel();
});

test("R21 accepted child with lost receipt only queries until resolved", async () => {
  const now = { value: 500 };
  const bDone = Promise.withResolvers<void>();
  const adapterLogs = {
    reconcile: [] as string[],
    reads: 0,
    sets: 0,
    prompts: 0,
  };
  let reconcileStep = 0;
  const fixture = await acpParallelFixture({
    maxRounds: 1,
    fail: new Set(["A:1"]),
    autoRetry: true,
    now: () => now.value,
    beforeFail: async (name, round) => {
      if (name === "A" && round === 1) await bDone.promise;
    },
    onWrite: (name, round) => {
      if (name === "B" && round === 1) void delay(50).then(() => bDone.resolve());
    },
    adapter: async (entry) => ({
      reconcileRound: async () => {
        adapterLogs.reconcile.push(entry.branch);
        reconcileStep += 1;
        if (reconcileStep === 1)
          return {
            receipt: "unknown" as const,
            artifactVersionMatches: false,
            sameSession: true,
            hasResult: false,
          };
        if (reconcileStep === 2)
          return {
            receipt: "running" as const,
            artifactVersionMatches: true,
            sameSession: true,
            hasResult: false,
          };
        return {
          receipt: "completed" as const,
          artifactVersionMatches: true,
          sameSession: true,
          hasResult: true,
        };
      },
      readConfig: async () => {
        adapterLogs.reads += 1;
        return { alive: true };
      },
      setConfig: async () => {
        adapterLogs.sets += 1;
      },
      shortPrompt: async () => {
        adapterLogs.prompts += 1;
        return { complete: true, reply: "OK" };
      },
    }),
  });
  try {
    const waiting = await driveAcpFixture(
      fixture,
      now,
      (run) => run.acpRecovery?.entries.some((entry) => entry.status === "waiting") === true,
      5000,
    );
    const otherBefore = waiting.execution?.find((step) => step.key === "loop:1/review-b");
    expect(otherBefore).toMatchObject({ status: "done", attempt: 1 });
    await driveAcpFixture(fixture, now, () => adapterLogs.reconcile.length >= 1, 5000);
    expect(adapterLogs.reconcile).toHaveLength(1);
    expect(fixture.inspect().acpRecovery?.entries[0]).toMatchObject({
      branch: "loop:1/review-a",
      status: "waiting",
      lastError: "unknown-receipt-query-only",
    });
    expect(adapterLogs.reads + adapterLogs.sets + adapterLogs.prompts).toBe(0);
    expect(fixture.first.handle.startTurn).toHaveBeenCalledTimes(1);
    await driveAcpFixture(fixture, now, () => adapterLogs.reconcile.length >= 2, 5000);
    expect(fixture.inspect().acpRecovery?.entries[0]).toMatchObject({
      status: "waiting",
      lastError: "still-running",
    });
    expect(adapterLogs.reads + adapterLogs.sets + adapterLogs.prompts).toBe(0);
    expect(fixture.first.handle.startTurn).toHaveBeenCalledTimes(1);
    const reused = await driveAcpFixture(
      fixture,
      now,
      (run) => run.acpRecovery?.entries[0]?.status === "done",
      5000,
    );
    expect(adapterLogs.reconcile).toHaveLength(3);
    expect(reused.acpRecovery?.entries[0]).toMatchObject({
      status: "done",
      reusedResult: true,
    });
    expect(reused.acpRecovery?.entries[0]?.previousSessionId).toBeUndefined();
    expect(reused.acpRecovery?.entries[0]?.rebuiltSessionId).toBeUndefined();
    expect(adapterLogs.reads + adapterLogs.sets + adapterLogs.prompts).toBe(0);
    expect(fixture.first.handle.startTurn).toHaveBeenCalledTimes(1);
    expect(fixture.second.handle.startTurn).toHaveBeenCalledTimes(1);
    expect(reused.execution?.find((step) => step.key === "loop:1/review-b")).toMatchObject({
      status: "done",
      attempt: 1,
      result: otherBefore?.result,
    });
    expect(await fixture.store.read(fixture.runId, "b.md")).toContain("B round 1");
    now.value += 1000;
    await delay(120);
    expect(adapterLogs.reconcile).toHaveLength(3);
    expect(fixture.first.handle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    await fixture.runner.dispose();
  }
});

test("R21 disabled auto retry preserves parent error behavior", async () => {
  const now = { value: 700 };
  let adapterCalls = 0;
  const fixture = await acpParallelFixture({
    maxRounds: 1,
    fail: new Set(["A:1"]),
    autoRetry: false,
    now: () => now.value,
    adapter: async () => {
      adapterCalls += 1;
      return undefined;
    },
  });
  try {
    const failed = await driveAcpFixture(fixture, now, (run) => run.status === "failed", 5000);
    expect(failed.error).toContain(ACP_MODEL_CONFIG_ERROR);
    expect(failed.acpRecovery?.entries ?? []).toEqual([]);
    expect(adapterCalls).toBe(0);
    expect(fixture.first.handle.startTurn).toHaveBeenCalledTimes(1);
    await delay(300);
    expect(fixture.inspect().status).toBe("failed");
    expect(fixture.first.handle.startTurn).toHaveBeenCalledTimes(1);
    expect(fixture.inspect().acpRecovery?.entries ?? []).toEqual([]);
  } finally {
    await fixture.runner.dispose();
  }
});
async function r22GrowingFixture() {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const makeRun = async (labelMarker: string, startedAt: number) => {
    const id = randomUUID();
    const sharedDirectory = await store.createSharedDirectory(id);
    const definition = {
      version: 1 as const,
      nodes: [
        {
          kind: "approval" as const,
          id: "ask",
          label: "Same review",
          question: "Continue?",
          output: "answer.json",
        },
      ],
    };
    const run: Run = {
      id,
      mode: "workflow",
      request: `Run ${marker}`,
      status: "running",
      startedAt,
      members: [],
      posts: [],
      sharedDirectory,
      definition,
      execution: [
        {
          key: "ask",
          nodeId: "ask",
          label: "Same review",
          kind: "approval",
          status: "waiting",
          question: "Continue?",
        },
      ],
    };
    run.script = workflowSource(definition);
    run.digest = scriptDigest(run.script);
    await saveBoundWorkflow(store, parent, run);
    await store.write(id, "note.txt", `${marker} artifact`);
    return run;
  };
  const first = await makeRun("A", 1);
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  const runner = new Orchestration(root);
  await runner.restore(paseo);
  await vi.waitFor(
    () =>
      expect(
        runner
          .inspect(parent.id, first.id)
          ?.execution?.some((step) => step.key === "shared-directory" && step.status === "done"),
      ).toBe(true),
    { timeout: 5_000 },
  );
  const addSecond = async (active: Orchestration = runner) => {
    const second = await makeRun("B", 2);
    const internal = active as unknown as {
      states: Map<string, unknown>;
      restoring?: Promise<void>;
    };
    internal.states.delete(parent.id);
    internal.restoring = undefined;
    await active.restore(paseo);
    await vi.waitFor(
      () =>
        expect(
          active
            .inspect(parent.id, second.id)
            ?.execution?.some((step) => step.key === "shared-directory" && step.status === "done"),
        ).toBe(true),
      { timeout: 5_000 },
    );
    return second;
  };
  return { root, store, parent, runner, first, paseo, addSecond };
}

async function r22PairFixture(options?: { secondDone?: boolean }) {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const makeRun = async (labelMarker: string, startedAt: number, done: boolean) => {
    const id = randomUUID();
    const sharedDirectory = await store.createSharedDirectory(id);
    const definition = {
      version: 1 as const,
      nodes: [
        {
          kind: "approval" as const,
          id: "ask",
          label: "Same review",
          question: "Continue?",
          output: "answer.json",
        },
      ],
    };
    const run: Run = {
      id,
      mode: "workflow",
      request: `Run ${labelMarker}`,
      status: done ? "done" : "running",
      startedAt,
      members: [],
      posts: [],
      sharedDirectory,
      definition,
      execution: [
        {
          key: "ask",
          nodeId: "ask",
          label: "Same review",
          kind: "approval",
          status: done ? "done" : "waiting",
          question: "Continue?",
          ...(done
            ? { answer: JSON.stringify({ approved: true, values: {}, comment: "B done" }) }
            : {}),
        },
      ],
    };
    run.script = workflowSource(definition);
    run.digest = scriptDigest(run.script);
    await saveBoundWorkflow(store, parent, run);
    await store.write(id, "note.txt", `${labelMarker} artifact`);
    if (done) await store.write(id, "answer.json", "B done");
    return run;
  };
  const first = await makeRun("A", 1, false);
  const second = await makeRun("B", 2, options?.secondDone ?? false);
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  const runner = new Orchestration(root);
  await runner.restore(paseo);
  await vi.waitFor(() => {
    for (const run of [first, second]) {
      if (run.status === "done") continue;
      expect(
        runner
          .inspect(parent.id, run.id)
          ?.execution?.some((step) => step.key === "shared-directory" && step.status === "done"),
      ).toBe(true);
    }
  });
  return { root, store, parent, runner, first, second, paseo };
}

async function r22FailedPairFixture() {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = {
    id: randomUUID(),
    cwd: root,
    provider: "codex",
    status: "idle",
  } as PaseoAgent;
  const worker = {
    id: randomUUID(),
    cwd: root,
    provider: "codex",
    status: "idle",
    options: { sandbox_mode: "read-only", approval_policy: "never" },
  };
  const turns = new Map<string, string>();
  let activeRunId = "";
  const handle = {
    id: worker.id,
    refresh: async () => ({ agent: worker }),
    startTurn: vi.fn(async () => {
      const id = randomUUID();
      turns.set(id, activeRunId);
      return id;
    }),
    timeline: { refetch: async () => ({ entries: [] }) },
    waitForFinish: vi.fn(async (_timeout: number, turnId: string) => {
      await store.write(turns.get(turnId)!, "out.md", "retried");
      return { status: "idle", lastMessage: "Retried" };
    }),
    closeSession: vi.fn(async () => {}),
  };
  const paseo = {
    agents: {
      ref: (id: string) =>
        id === worker.id ? handle : { refresh: async () => ({ agent: parent }) },
    },
    providers: { listModels: async () => ({ models: [{ id: "test" }] }) },
  } as unknown as PaseoApi;
  const definition = {
    version: 1 as const,
    nodes: [
      {
        kind: "create-agent" as const,
        id: "worker",
        label: "Worker",
        access: "read-only" as const,
      },
      {
        kind: "agent-turn" as const,
        id: "work",
        label: "Work",
        agent: "worker",
        prompt: "Run work",
        outputs: ["out.md"],
      },
    ],
  };
  const makeFailed = async (failureMarker: string, startedAt: number) => {
    const run: Run = {
      id: randomUUID(),
      mode: "workflow",
      request: `Failed ${failureMarker}`,
      status: "failed",
      startedAt,
      members: [
        {
          id: "Worker",
          agentId: worker.id,
          provider: "codex",
          directory: root,
          phase: -1,
          status: "failed",
        },
      ],
      posts: [],
      definition,
      execution: [
        {
          key: "worker",
          nodeId: "worker",
          label: "Worker",
          kind: "create-agent",
          status: "done",
          agentId: worker.id,
        },
        {
          key: "work",
          nodeId: "work",
          label: "Work",
          kind: "agent-turn",
          status: "failed",
          error: "Original failure",
          attempt: 1,
          agentId: worker.id,
          activeConfig: { provider: "codex", model: "test" },
        },
      ],
    };
    run.script = workflowSource(definition);
    run.digest = scriptDigest(run.script);
    await saveBoundWorkflow(store, parent, run);
    return run;
  };
  const first = await makeFailed("A", 2);
  const secondId = randomUUID();
  const approvalDefinition = {
    version: 1 as const,
    nodes: [
      {
        kind: "approval" as const,
        id: "work",
        label: "Work",
        question: "Continue?",
        output: "answer.json",
      },
    ],
  };
  const second: Run = {
    id: secondId,
    mode: "workflow",
    request: "Waiting B",
    status: "running",
    startedAt: 1,
    members: [],
    posts: [],
    sharedDirectory: await store.createSharedDirectory(secondId),
    definition: approvalDefinition,
    execution: [
      {
        key: "work",
        nodeId: "work",
        label: "Work",
        kind: "approval",
        status: "waiting",
        question: "Continue?",
      },
    ],
  };
  second.script = workflowSource(approvalDefinition);
  second.digest = scriptDigest(second.script);
  await saveBoundWorkflow(store, parent, second);
  const runner = new Orchestration(root);
  await runner.restore(paseo);
  return {
    root,
    store,
    parent,
    runner,
    first,
    second,
    handle,
    setActive: (id: string) => {
      activeRunId = id;
    },
  };
}

function r22Core(run: Run | undefined) {
  return run
    ? {
        id: run.id,
        status: run.status,
        request: run.request,
        execution: run.execution,
        error: run.error,
        digest: run.digest,
      }
    : undefined;
}

test("routes worker and optimizer artifacts to the non-current live run", async () => {
  const fixture = await retryFixture();
  const { runner, store, parent, handle, paseo, inspect } = fixture;
  const pendingTurn = Promise.withResolvers<{ status: string; lastMessage: string }>();
  let runIdA = "";
  let runIdB = "";
  try {
    fixture.nodes.splice(0, fixture.nodes.length, {
      kind: "parallel",
      id: "both",
      label: "Both",
      branches: [
        [
          { kind: "create-agent", id: "worker", label: "Worker", access: "read-only" },
          {
            kind: "agent-turn",
            id: "work",
            label: "Work",
            agent: "worker",
            prompt: "Write same.txt",
            outputs: ["same.txt"],
          },
        ],
        [
          {
            kind: "approval",
            id: "gate",
            label: "Gate",
            question: "Proceed?",
            output: "gate.json",
          },
        ],
      ],
    });
    handle.waitForFinish.mockImplementation(async (_timeout: number, turnId: string) => {
      void turnId;
      return pendingTurn.promise;
    });
    const scriptA = workflowSource({ version: 1, nodes: fixture.nodes });
    await runner.launch(
      parent.id,
      { mode: "workflow", request: "Run A", script: scriptA, forceReview: true },
      paseo,
    );
    const reviewA = inspect();
    runIdA = reviewA.id;
    await runner.approve(parent.id, runIdA, reviewA.digest, { autoOptimize: false });
    await expect
      .poll(() => {
        const run = runner.inspect(parent.id, runIdA);
        return Boolean(
          run?.execution?.find((step) => step.key === "work")?.turnId &&
          run.execution.some((step) => step.key === "gate" && step.status === "waiting"),
        );
      })
      .toBe(true);
    const turnId = runner
      .inspect(parent.id, runIdA)!
      .execution!.find((step) => step.key === "work")!.turnId!;
    const scriptB = workflowSource({
      version: 1,
      nodes: [
        {
          kind: "approval",
          id: "gate",
          label: "Gate",
          question: "Proceed?",
          output: "gate.json",
        },
      ],
    });
    await runner.launch(
      parent.id,
      { mode: "workflow", request: "Run B", script: scriptB, forceReview: true },
      paseo,
    );
    const reviewB = runner.inspect(parent.id)!;
    runIdB = reviewB.id;
    await runner.approve(parent.id, runIdB, reviewB.digest, { autoOptimize: false });
    await expect
      .poll(() =>
        runner
          .inspect(parent.id, runIdB)
          ?.execution?.some((step) => step.key === "gate" && step.status === "waiting"),
      )
      .toBe(true);
    expect(runner.inspect(parent.id)?.id).toBe(runIdB);
    await store.write(runIdA, "same.txt", "A sentinel");
    await store.write(runIdB, "same.txt", "B sentinel");

    await expect(runner.readArtifact(handle.id, "same.txt")).resolves.toBe("A sentinel");
    await runner.writeArtifact(handle.id, "same.txt", "A written", { turnId });
    expect(await store.read(runIdA, "same.txt")).toBe("A written");
    expect(await store.read(runIdB, "same.txt")).toBe("B sentinel");
    await expect(
      runner.writeArtifact(handle.id, "same.txt", "wrong turn", { turnId: "stale-turn" }),
    ).rejects.toThrow();
    expect(await store.read(runIdA, "same.txt")).toBe("A written");
    expect(await store.read(runIdB, "same.txt")).toBe("B sentinel");
    expect(() => runner.readArtifact(parent.id, "same.txt")).toThrow(
      /Multiple workflow runs are pending/,
    );
    await expect(runner.readVersionedArtifact(parent.id, "same.txt")).rejects.toThrow(
      /Multiple workflow runs are pending/,
    );
    expect(() => runner.readArtifact("unknown-parent", "same.txt")).toThrow(
      /No shared directory is available for this run/,
    );

    const optimizerId = randomUUID();
    const optimizerRunId = randomUUID();
    const optimizerShared = await store.createSharedDirectory(optimizerRunId);
    await store.write(optimizerRunId, "same.txt", "Optimizer sentinel");
    const optimizerRun: Run = {
      id: optimizerRunId,
      mode: "workflow",
      request: "Optimize A",
      status: "done",
      startedAt: 3,
      members: [],
      posts: [],
      sharedDirectory: optimizerShared,
      optimization: {
        status: "running",
        workflowKey: "fixture",
        agentId: optimizerId,
      },
    };
    const internal = runner as unknown as {
      runStates: Map<string, unknown>;
    };
    internal.runStates.set(optimizerRunId, {
      run: optimizerRun,
      parent,
      paseo,
      abort: new AbortController(),
      active: new Map(),
      isolated: new Set(),
    });
    expect(await runner.readArtifact(optimizerId, "same.txt")).toBe("Optimizer sentinel");
    expect(await store.read(runIdB, "same.txt")).toBe("B sentinel");
    await expect(
      runner.writeArtifact(optimizerId, "same.txt", "optimizer write", { runId: optimizerRunId }),
    ).rejects.toThrow();
    await expect(
      runner.writeArtifact(optimizerId, "same.txt", "optimizer write", { turnId }),
    ).rejects.toThrow(/No shared directory is available for this run/);
    expect(await store.read(optimizerRunId, "same.txt")).toBe("Optimizer sentinel");
    internal.runStates.delete(optimizerRunId);

    await runner.cancel(parent.id, runIdA);
    expect(() => runner.readArtifact(handle.id, "same.txt")).toThrow(
      /No shared directory is available for this run/,
    );
    await expect(runner.readArtifact(parent.id, "same.txt")).resolves.toBe("B sentinel");
    expect(await store.read(runIdB, "same.txt")).toBe("B sentinel");
  } finally {
    pendingTurn.resolve({ status: "idle", lastMessage: "Finished" });
    await runner.dispose();
  }
});

test("protects a non-current active run from shared directory removal", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const otherParent = { ...parent, id: randomUUID() };
  const paseo = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({ agent: id === otherParent.id ? otherParent : parent }),
      }),
    },
  } as unknown as PaseoApi;
  const remove = vi.spyOn(WorkflowStore.prototype, "deleteSharedDirectory");
  const runner = new Orchestration(root, { now: () => 1000, random: () => 0 });
  const internal = runner as unknown as {
    states: Map<string, unknown>;
    runStates: Map<string, unknown>;
  };
  const install = (run: Run, owner = parent) => {
    const state = {
      run,
      parent: owner,
      paseo,
      abort: new AbortController(),
      active: new Map(),
      isolated: new Set(),
    };
    internal.runStates.set(run.id, state);
    return state;
  };
  const definition = {
    version: 1 as const,
    nodes: [
      {
        kind: "approval" as const,
        id: "gate",
        label: "Gate",
        question: "Proceed?",
        output: "gate.json",
      },
    ],
  };
  const runIdB = randomUUID();
  const runB: Run = {
    id: runIdB,
    mode: "workflow",
    request: "Current B",
    status: "running",
    startedAt: 2,
    members: [],
    posts: [],
    sharedDirectory: await store.createSharedDirectory(runIdB),
    definition,
    execution: [
      {
        key: "gate",
        nodeId: "gate",
        kind: "approval",
        label: "Gate",
        status: "waiting",
        question: "Proceed?",
      },
    ],
  };
  try {
    internal.states.set(parent.id, install(runB));
    await store.write(runIdB, "same.txt", "B sentinel");
    const optimizerId = randomUUID();

    const optimizingId = randomUUID();
    const optimizingShared = await store.createSharedDirectory(optimizingId);
    const staleSnapshot: Run = {
      id: optimizingId,
      mode: "workflow",
      request: "Optimizing A",
      status: "done",
      startedAt: 1,
      members: [],
      posts: [],
      sharedDirectory: optimizingShared,
      definition,
      execution: [],
    };
    await store.save(parent.id, staleSnapshot);
    const optimizingLive: Run = {
      ...staleSnapshot,
      optimization: {
        status: "running",
        workflowKey: "fixture",
        agentId: optimizerId,
      },
    };
    install(optimizingLive);
    await expect(runner.deleteSharedDirectory(parent.id, optimizingId)).rejects.toThrow(
      /optimization/,
    );
    await expect(runner.deleteSharedDirectory(otherParent.id, optimizingId)).rejects.toThrow(
      /unavailable in this conversation/,
    );
    await expect(runner.deleteSharedDirectory(parent.id, randomUUID())).rejects.toThrow();
    expect(remove).not.toHaveBeenCalled();

    const jobId = randomUUID();
    const jobShared = await store.createSharedDirectory(jobId);
    const jobSnapshot: Run = {
      id: jobId,
      mode: "workflow",
      request: "Pending job A",
      status: "done",
      startedAt: 3,
      members: [],
      posts: [],
      sharedDirectory: jobShared,
      definition,
      execution: [],
    };
    await store.save(parent.id, jobSnapshot);
    const job = Promise.withResolvers<void>();
    const jobState = install(jobSnapshot) as { run: Run; job?: Promise<void> };
    jobState.job = job.promise;
    const deleting = runner.deleteSharedDirectory(parent.id, jobId);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(remove).not.toHaveBeenCalled();
    jobState.run.status = "running";
    job.resolve();
    await expect(deleting).rejects.toThrow(/after the workflow completes/);
    expect(remove).not.toHaveBeenCalled();

    const legalId = randomUUID();
    const legalShared = await store.createSharedDirectory(legalId);
    const legalRun: Run = {
      id: legalId,
      mode: "workflow",
      request: "Completed A",
      status: "done",
      startedAt: 4,
      members: [],
      posts: [],
      sharedDirectory: legalShared,
      definition,
      execution: [],
    };
    await store.save(parent.id, legalRun);
    const legalState = install(legalRun) as { run: Run; job?: Promise<void> };
    legalState.job = Promise.resolve();
    await runner.deleteSharedDirectory(parent.id, legalId);
    expect(remove).toHaveBeenCalledExactlyOnceWith(legalId, "manual");
    expect(await store.sharedDirectoryStatus(legalId)).toBe("missing");

    const historyId = randomUUID();
    const historyShared = await store.createSharedDirectory(historyId);
    const historyRun: Run = {
      id: historyId,
      mode: "workflow",
      request: "History only",
      status: "done",
      startedAt: 0,
      members: [],
      posts: [],
      sharedDirectory: historyShared,
      definition,
      execution: [],
    };
    await store.save(parent.id, historyRun);
    await expect(runner.deleteSharedDirectory(otherParent.id, historyId)).rejects.toThrow();
    await runner.deleteSharedDirectory(parent.id, historyId);
    expect(await store.sharedDirectoryStatus(historyId)).toBe("missing");
    expect((await store.load(historyId))?.run.startedAt).toBe(0);

    // Legacy runs predate the identity record written by createSharedDirectory.
    const legacyId = randomUUID();
    const shared = path.join(await realpath(root), "runs", legacyId, "shared");
    await mkdir(shared, { recursive: true });
    await store.save(parent.id, { ...historyRun, id: legacyId, sharedDirectory: shared });
    const note = path.join(shared, "note.txt");
    await writeFile(note, "original");
    const preview = await runner.artifacts(parent.id, legacyId);
    expect(preview.legacyRemoval?.path).toBe(shared);
    const stale = preview.legacyRemoval!.confirmation;
    await writeFile(note, "updated contents");
    await expect(runner.deleteSharedDirectory(parent.id, legacyId, stale)).rejects.toThrow(
      /reviewed directory changed/,
    );
    expect(await readFile(note, "utf8")).toBe("updated contents");
    const refreshed = await runner.artifacts(parent.id, legacyId);
    const confirmation = refreshed.legacyRemoval!.confirmation;
    expect(confirmation).not.toBe(stale);
    await runner.deleteSharedDirectory(parent.id, legacyId, confirmation);
    expect(remove).toHaveBeenLastCalledWith(legacyId, { owner: parent.id, confirmation });
    expect(await store.sharedDirectoryStatus(legacyId)).toBe("missing");
    expect(await store.sharedDirectoryStatus(optimizingId)).toBe("available");
    expect(await store.sharedDirectoryStatus(jobId)).toBe("available");
    expect(await store.read(runIdB, "same.txt")).toBe("B sentinel");
  } finally {
    remove.mockRestore();
    await runner.dispose();
  }
});

// eslint-disable-next-line complexity
test("R22 explicit runId isolates same-name operations", async () => {
  const fixture = await r22PairFixture();
  const { runner, parent, store, first, second } = fixture;
  const eventsA: Array<Run | null> = [];
  const eventsB: Array<Run | null> = [];
  const controller = new AbortController();
  try {
    runner.observe(
      parent.id,
      (run) => eventsA.push(run && structuredClone(run)),
      controller.signal,
      first.id,
    );
    runner.observe(
      parent.id,
      (run) => eventsB.push(run && structuredClone(run)),
      controller.signal,
      second.id,
    );
    expect(eventsA.at(-1)?.id).toBe(first.id);
    expect(eventsB.at(-1)?.id).toBe(second.id);
    const bSnapshot = JSON.stringify(r22Core((await store.load(second.id))?.run));
    const aFile = await runner.readVersionedArtifact(parent.id, "note.txt", first.id);
    const bFile = await runner.readVersionedArtifact(parent.id, "note.txt", second.id);
    expect(aFile.contents).toBe("A artifact");
    expect(bFile.contents).toBe("B artifact");
    await runner.writeVersionedArtifact(parent.id, "note.txt", "A only", first.id, aFile.revision);
    expect((await runner.readVersionedArtifact(parent.id, "note.txt", first.id)).contents).toBe(
      "A only",
    );
    expect((await runner.readVersionedArtifact(parent.id, "note.txt", second.id)).contents).toBe(
      "B artifact",
    );
    expect(JSON.stringify(r22Core((await store.load(second.id))?.run))).toBe(bSnapshot);
    await expect(
      runner.readVersionedArtifact(parent.id, "note.txt", "missing-run"),
    ).rejects.toThrow();
    await expect(
      runner.answer(
        parent.id,
        "missing-run",
        "ask",
        JSON.stringify({ approved: true, values: {} }),
      ),
    ).rejects.toThrow();
    expect((await store.load(second.id))!.run.execution?.[0]?.answer).toBeUndefined();
    const eventsBAfterReject = eventsB.length;
    await runner.answer(
      parent.id,
      first.id,
      "ask",
      JSON.stringify({ approved: true, values: {}, comment: "A approved" }),
    );
    await vi.waitFor(() => expect(runner.inspect(parent.id, first.id)?.status).toBe("done"));
    expect(runner.inspect(parent.id, second.id)?.status).toBe("running");
    expect(JSON.stringify(r22Core((await store.load(second.id))?.run))).toBe(bSnapshot);
    expect(await store.read(first.id, "answer.json")).toContain("A approved");
    await expect(store.read(second.id, "answer.json")).rejects.toThrow();
    expect(eventsA.at(-1)).toMatchObject({ id: first.id, status: "done" });
    expect(eventsB).toHaveLength(eventsBAfterReject);
    expect(eventsA.every((event) => event === null || event.id === first.id)).toBe(true);
    expect(eventsB.every((event) => event === null || event.id === second.id)).toBe(true);
    const aDoneSnapshot = JSON.stringify(r22Core((await store.load(first.id))?.run));
    const bBeforeCancel = JSON.stringify(r22Core((await store.load(second.id))?.run));
    await expect(runner.cancel(parent.id, "missing-run")).rejects.toThrow();
    await runner.cancel(parent.id, second.id);
    expect((await store.load(second.id))!.run.status).toBe("canceled");
    expect(JSON.stringify(r22Core((await store.load(first.id))?.run))).toBe(aDoneSnapshot);
    expect((await store.load(second.id))!.run.execution?.[0]?.answer).toBeUndefined();
    expect(bBeforeCancel).not.toBe(JSON.stringify(r22Core((await store.load(second.id))?.run)));
  } finally {
    controller.abort();
    await runner.dispose();
  }

  const failed = await r22FailedPairFixture();
  try {
    await vi.waitFor(() =>
      expect(
        failed.runner
          .inspect(failed.parent.id, failed.second.id)
          ?.execution?.some((step) => step.key === "shared-directory" && step.status === "done"),
      ).toBe(true),
    );
    const bSnapshot = JSON.stringify(r22Core((await failed.store.load(failed.second.id))?.run));
    await expect(failed.runner.retryWithAi(failed.parent.id, "missing-run")).rejects.toThrow();
    failed.setActive(failed.first.id);
    await failed.runner.retryWithAi(failed.parent.id, failed.first.id, { skipDiagnosis: true });
    await vi.waitFor(() =>
      expect(failed.runner.inspect(failed.parent.id, failed.first.id)?.status).toBe("done"),
    );
    const retried = await failed.store.load(failed.first.id);
    expect(retried?.run.execution?.find((step) => step.key === "work")).toMatchObject({
      status: "done",
      attempt: 2,
    });
    expect(failed.handle.startTurn).toHaveBeenCalledTimes(1);
    expect(failed.handle.waitForFinish).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(r22Core((await failed.store.load(failed.second.id))?.run))).toBe(
      bSnapshot,
    );
    expect(failed.runner.inspect(failed.parent.id, failed.second.id)?.status).toBe("running");
    expect(
      failed.runner
        .inspect(failed.parent.id, failed.second.id)
        ?.execution?.find((step) => step.key === "work"),
    ).toMatchObject({ status: "waiting" });
  } finally {
    await failed.runner.dispose();
  }
});

test("R22 legacy operation resolves one eligible run", async () => {
  const fixture = await r22PairFixture({ secondDone: true });
  const { runner, parent, store, first, second } = fixture;
  const events: Array<Run | null> = [];
  const controller = new AbortController();
  try {
    const bSnapshot = JSON.stringify(r22Core((await store.load(second.id))?.run));
    runner.observe(parent.id, (run) => events.push(run && structuredClone(run)), controller.signal);
    expect(events.length).toBe(1);
    expect(events[0]?.id).toBe(first.id);
    const legacyFile = await runner.readVersionedArtifact(parent.id, "note.txt", undefined);
    expect(legacyFile.contents).toBe("A artifact");
    await runner.writeVersionedArtifact(
      parent.id,
      "note.txt",
      "A legacy",
      undefined,
      legacyFile.revision,
    );
    expect((await runner.readVersionedArtifact(parent.id, "note.txt", undefined)).contents).toBe(
      "A legacy",
    );
    await runner.answer(
      parent.id,
      undefined,
      "ask",
      JSON.stringify({ approved: true, values: {}, comment: "legacy A" }),
    );
    await vi.waitFor(() => expect(runner.inspect(parent.id, first.id)?.status).toBe("done"));
    expect(await store.read(first.id, "answer.json")).toContain("legacy A");
    expect(JSON.stringify(r22Core((await store.load(second.id))?.run))).toBe(bSnapshot);
    expect(events.every((run) => run?.id === first.id)).toBe(true);
    expect(events.at(-1)).toMatchObject({ id: first.id, status: "done" });
  } finally {
    controller.abort();
    await runner.dispose();
  }
});

test("R22 ambiguous legacy operation mutates neither run", async () => {
  const fixture = await r22PairFixture();
  const { runner, parent, store, first, second } = fixture;
  const controller = new AbortController();
  try {
    const aSnapshot = JSON.stringify(r22Core((await store.load(first.id))?.run));
    const bSnapshot = JSON.stringify(r22Core((await store.load(second.id))?.run));
    const aFile = await store.readVersioned(first.id, "note.txt");
    const bFile = await store.readVersioned(second.id, "note.txt");
    let observed = 0;
    expect(() =>
      runner.observe(
        parent.id,
        () => {
          observed += 1;
        },
        controller.signal,
      ),
    ).toThrow(/Multiple workflow runs are pending/);
    await expect(
      runner.answer(
        parent.id,
        undefined,
        "ask",
        JSON.stringify({ approved: true, values: {}, comment: "must reject" }),
      ),
    ).rejects.toThrow(/Multiple workflow runs are pending/);
    await expect(runner.cancel(parent.id, undefined)).rejects.toThrow(
      /Multiple workflow runs are pending/,
    );
    await expect(runner.retryWithAi(parent.id, undefined, { skipDiagnosis: true })).rejects.toThrow(
      /Multiple workflow runs are pending/,
    );
    await expect(runner.readVersionedArtifact(parent.id, "note.txt", undefined)).rejects.toThrow(
      /Multiple workflow runs are pending/,
    );
    await expect(
      runner.writeVersionedArtifact(parent.id, "note.txt", "wrong", undefined, aFile.revision),
    ).rejects.toThrow(/Multiple workflow runs are pending/);
    await expect(runner.artifacts(parent.id, undefined)).rejects.toThrow(
      /Multiple workflow runs are pending/,
    );
    expect(JSON.stringify(r22Core((await store.load(first.id))?.run))).toBe(aSnapshot);
    expect(JSON.stringify(r22Core((await store.load(second.id))?.run))).toBe(bSnapshot);
    expect(await store.readVersioned(first.id, "note.txt")).toEqual(aFile);
    expect(await store.readVersioned(second.id, "note.txt")).toEqual(bFile);
    expect(observed).toBe(0);
    const broadcast: string[] = [];
    runner.observe(
      parent.id,
      (run) => {
        if (run) broadcast.push(run.id);
      },
      controller.signal,
      undefined,
      true,
    );
    broadcast.length = 0;
    for (const run of [first, second]) {
      await runner.answer(
        parent.id,
        run.id,
        "ask",
        JSON.stringify({ approved: true, values: {}, comment: run.id }),
      );
      await vi.waitFor(() => expect(broadcast).toContain(run.id));
      expect(observed).toBe(0);
    }
  } finally {
    controller.abort();
    await runner.dispose();
  }
});

test("R22 delayed request never retargets the selected run", async () => {
  const fixture = await r22PairFixture();
  const { runner, parent, store, first, second } = fixture;
  const eventsA: Array<Run | null> = [];
  const eventsB: Array<Run | null> = [];
  const controller = new AbortController();
  try {
    expect(runner.inspect(parent.id)?.id).toBe(second.id);
    runner.observe(
      parent.id,
      (run) => eventsA.push(run && structuredClone(run)),
      controller.signal,
      first.id,
    );
    runner.observe(
      parent.id,
      (run) => eventsB.push(run && structuredClone(run)),
      controller.signal,
      second.id,
    );
    expect(eventsB).toHaveLength(1);
    expect(eventsA).toHaveLength(1);
    const bSnapshot = JSON.stringify(r22Core((await store.load(second.id))?.run));
    const gate = Promise.withResolvers<void>();
    const delayed = gate.promise.then(() =>
      runner.answer(
        parent.id,
        first.id,
        "ask",
        JSON.stringify({ approved: true, values: {}, comment: "delayed A" }),
      ),
    );
    gate.resolve();
    await delayed;
    await vi.waitFor(() => expect(runner.inspect(parent.id, first.id)?.status).toBe("done"));
    expect(runner.inspect(parent.id)?.id).toBe(second.id);
    expect(runner.inspect(parent.id, second.id)?.status).toBe("running");
    expect(JSON.stringify(r22Core((await store.load(second.id))?.run))).toBe(bSnapshot);
    expect(await store.read(first.id, "answer.json")).toContain("delayed A");
    await expect(store.read(second.id, "answer.json")).rejects.toThrow();
    expect(eventsB).toHaveLength(1);
    expect(eventsA.at(-1)).toMatchObject({ id: first.id, status: "done" });
    const aDone = JSON.stringify(r22Core((await store.load(first.id))?.run));
    await expect(
      runner.answer(
        parent.id,
        first.id,
        "ask",
        JSON.stringify({ approved: false, values: {}, comment: "stale" }),
      ),
    ).rejects.toThrow();
    expect(JSON.stringify(r22Core((await store.load(first.id))?.run))).toBe(aDone);
    expect(JSON.stringify(r22Core((await store.load(second.id))?.run))).toBe(bSnapshot);
    await runner.cancel(parent.id, second.id);
    const bCanceled = JSON.stringify(r22Core((await store.load(second.id))?.run));
    await expect(
      runner.answer(
        parent.id,
        second.id,
        "ask",
        JSON.stringify({ approved: true, values: {}, comment: "expired B" }),
      ),
    ).rejects.toThrow();
    expect(JSON.stringify(r22Core((await store.load(second.id))?.run))).toBe(bCanceled);
    expect(JSON.stringify(r22Core((await store.load(first.id))?.run))).toBe(aDone);
  } finally {
    controller.abort();
    await runner.dispose();
  }
});
async function acpContinuationFixture(options: {
  adapter: (entry: AcpRecoveryEntry) => Promise<AcpSessionAdapter | undefined>;
  aWritesBeforeFail?: boolean;
}) {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = {
    id: randomUUID(),
    cwd: root,
    provider: "codex",
    status: "idle",
  } as PaseoAgent;
  let runId = "";
  const logs = {
    start: [] as string[],
    writes: [] as string[],
    creates: [] as Array<{
      title: string;
      member?: string;
      provider?: string;
      model?: string;
      thinking?: string;
      cwd?: string;
      rebuild: boolean;
    }>,
    rebuildStarts: [] as string[],
  };
  const turns = new Map<string, { name: string; key: string; prompt: string }>();
  const bSettled = Promise.withResolvers<void>();
  const makeWorker = (name: string, model: string) => {
    const agent = {
      id: randomUUID(),
      cwd: root,
      provider: "codex",
      model,
      thinkingOptionId: "high",
      status: "idle",
      options: { sandbox_mode: "read-only", approval_policy: "never" },
      labels: {},
      archivedAt: undefined as number | undefined,
    };
    const handle = {
      id: agent.id,
      refresh: async () => ({ agent }),
      startTurn: vi.fn(async (prompt: string) => {
        const key = /node (review-[abc])\./.exec(prompt)?.[1] ?? "unknown";
        logs.start.push(`${name}:${key}`);
        if (name === "A") {
          const attempts = logs.start.filter((item) => item === "A:review-a").length;
          if (attempts === 1) {
            if (options.aWritesBeforeFail !== false)
              await store.write(runId, "a.md", "Accepted A artifact");
            await bSettled.promise;
            throw new Error("Parallel branch failed: " + ACP_MODEL_CONFIG_ERROR);
          }
        }
        const turnId = randomUUID();
        turns.set(turnId, { name, key, prompt });
        return turnId;
      }),
      timeline: { refetch: async () => ({ entries: [] }) },
      waitForFinish: vi.fn(async (_timeout: number, turnId: string) => {
        const info = turns.get(turnId)!;
        if (info.name === "A") {
          await store.write(runId, "a.md", "Retried A artifact");
          logs.writes.push("A");
        } else if (info.name === "B") {
          await store.write(runId, "b.md", "Confirmed B artifact");
          logs.writes.push("B");
          void (async () => {
            for (;;) {
              const saved = await store.load(runId);
              const step = saved?.run.execution?.find((item) => item.key === "review-b");
              if (step?.status === "done") {
                bSettled.resolve();
                return;
              }
              await delay(10);
            }
          })();
        } else if (info.name === "C") {
          await store.write(runId, "c.md", "C result");
          logs.writes.push("C");
        }
        return { status: "idle", lastMessage: `${info.name} result` };
      }),
      closeSession: vi.fn(async () => {}),
    };
    return { agent, handle };
  };
  const first = makeWorker("A", "claude-sonnet");
  const second = makeWorker("B", "gemini");
  const third = makeWorker("C", "codex-test");
  const workers = new Map<string, typeof first.handle>([
    [first.agent.id, first.handle],
    [second.agent.id, second.handle],
    [third.agent.id, third.handle],
  ]);
  const create = vi.fn(
    async (request: {
      title: string;
      labels?: Record<string, string>;
      config?: { provider?: string; thinkingOptionId?: string };
      cwd?: string;
    }) => {
      const member = request.labels?.["agent-orchestration/member"];
      if (member === "agent-a") return first.handle;
      if (member === "agent-b") return second.handle;
      if (member === "agent-c") return third.handle;
      const providerModel = request.config?.provider ?? "codex/claude-sonnet";
      const slash = providerModel.indexOf("/");
      const provider = slash === -1 ? "codex" : providerModel.slice(0, slash);
      const model = slash === -1 ? providerModel : providerModel.slice(slash + 1);
      const rebuilt = makeWorker("R", model);
      Object.assign(rebuilt.agent, {
        provider,
        model,
        thinkingOptionId: request.config?.thinkingOptionId ?? "high",
        cwd: request.cwd ?? root,
      });
      const originalStart = rebuilt.handle.startTurn;
      rebuilt.handle.startTurn = vi.fn(async (prompt: string) => {
        const key = /node (review-[abc])\./.exec(prompt)?.[1] ?? "unknown";
        logs.rebuildStarts.push(`R:${key}`);
        return originalStart(prompt);
      });
      const originalFinish = rebuilt.handle.waitForFinish;
      rebuilt.handle.waitForFinish = vi.fn(async (_timeout: number, turnId: string) => {
        const info = turns.get(turnId)!;
        if (info.name === "R") {
          await store.write(runId, info.key === "review-a" ? "a.md" : "c.md", "Rebuilt A artifact");
          logs.writes.push("R");
          return { status: "idle", lastMessage: "Rebuilt A result" };
        }
        return originalFinish(_timeout, turnId);
      });
      rebuilt.handle.refresh = async () => ({ agent: rebuilt.agent });
      workers.set(rebuilt.agent.id, rebuilt.handle);
      logs.creates.push({
        title: request.title,
        member,
        provider,
        model,
        thinking: request.config?.thinkingOptionId,
        cwd: request.cwd,
        rebuild: true,
      });
      return rebuilt.handle;
    },
  );
  const paseo = {
    agents: {
      create,
      ref: (id: string) => workers.get(id) ?? { refresh: async () => ({ agent: parent }) },
      list: vi.fn(async () => ({ entries: [], pageInfo: { nextCursor: null } })),
    },
    providers: {
      listModels: async () => ({
        models: [
          { id: "claude-sonnet", thinkingOptions: [{ id: "high" }] },
          { id: "gemini", thinkingOptions: [{ id: "high" }] },
          { id: "codex-test", thinkingOptions: [{ id: "high" }] },
        ],
      }),
    },
  } as unknown as PaseoApi;
  const definition: WorkflowDefinition = {
    version: 1,
    nodes: [
      { kind: "create-agent", id: "agent-a", label: "Agent A", access: "read-only" },
      { kind: "create-agent", id: "agent-b", label: "Agent B", access: "read-only" },
      { kind: "create-agent", id: "agent-c", label: "Agent C", access: "read-only" },
      {
        kind: "approval",
        id: "gate",
        label: "Gate",
        question: "Proceed?",
        output: "approval.json",
      },
      {
        kind: "parallel",
        id: "reviews",
        label: "Reviews",
        branches: [
          [
            {
              kind: "agent-turn",
              id: "review-a",
              label: "Review A",
              agent: "agent-a",
              prompt: "Review A",
              outputs: ["a.md"],
            },
          ],
          [
            {
              kind: "agent-turn",
              id: "review-b",
              label: "Review B",
              agent: "agent-b",
              prompt: "Review B",
              outputs: ["b.md"],
            },
          ],
        ],
      },
      {
        kind: "agent-turn",
        id: "review-c",
        label: "Review C",
        agent: "agent-c",
        prompt: "Merge A and B",
        inputs: ["a.md", "b.md"],
        outputs: ["c.md"],
      },
    ],
  };
  const script = workflowSource(definition);
  const now = { value: 1000 };
  const runner = new Orchestration(root, {
    now: () => now.value,
    random: () => 0,
    acpAdapter: options.adapter,
  });
  await runner.launch(
    parent.id,
    { mode: "workflow", request: "Continuation", script, forceReview: true },
    paseo,
  );
  const review = runner.inspect(parent.id)!;
  runId = review.id;
  await runner.approve(parent.id, runId, review.digest!, {
    autoRetry: true,
    autoOptimize: false,
  });
  await vi.waitFor(() =>
    expect(
      runner.inspect(parent.id, runId)?.execution?.find((step) => step.key === "gate")?.status,
    ).toBe("waiting"),
  );
  await runner.answer(
    parent.id,
    runId,
    "gate",
    JSON.stringify({ approved: true, values: {}, comment: "keep approval" }),
  );
  return {
    root,
    store,
    parent,
    runner,
    paseo,
    logs,
    first,
    second,
    third,
    workers,
    create,
    runId,
    now,
    inspect: () => runner.inspect(parent.id, runId)!,
  };
}

async function driveAcpContinuation(
  fixture: { inspect: () => Run },
  now: { value: number },
  predicate: (run: Run) => boolean,
  timeout = 12000,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const current = fixture.inspect();
    if (predicate(current)) return current;
    for (const entry of current.acpRecovery?.entries ?? []) {
      if (entry.status === "waiting" && entry.nextRetryAt !== undefined)
        now.value = Math.max(now.value + 1, entry.nextRetryAt);
    }
    await delay(40);
  }
  throw new Error("Timed out waiting for ACP continuation state");
}

test("R21 reused parallel result resumes failed workflow and runs successor once", async () => {
  const adapterLogs = { reconcile: 0, reads: 0, prompts: 0 };
  const fixture = await acpContinuationFixture({
    adapter: async () => ({
      reconcileRound: async () => {
        adapterLogs.reconcile += 1;
        return {
          receipt: "completed",
          artifactVersionMatches: true,
          sameSession: true,
          hasResult: true,
          result: "Accepted A result",
        };
      },
      readConfig: async () => {
        adapterLogs.reads += 1;
        return { alive: true };
      },
      setConfig: async () => undefined,
      shortPrompt: async () => {
        adapterLogs.prompts += 1;
        return { complete: true, reply: "OK" };
      },
    }),
  });
  try {
    const waiting = await driveAcpContinuation(
      fixture,
      fixture.now,
      (run) =>
        run.status === "failed" &&
        run.acpRecovery?.entries.some((entry) => entry.status === "waiting") === true,
      5000,
    );
    const before = (await fixture.store.load(fixture.runId))!.run;
    const aFile = await fixture.store.readVersioned(fixture.runId, "a.md");
    const bFile = await fixture.store.readVersioned(fixture.runId, "b.md");
    expect(waiting.execution?.find((step) => step.key === "gate")?.answer).toContain(
      "keep approval",
    );
    expect(before.execution?.find((step) => step.key === "review-b")).toMatchObject({
      status: "done",
      result: "B result",
    });
    const final = await driveAcpContinuation(fixture, fixture.now, (run) => run.status === "done");
    expect(final.status).toBe("done");
    expect(final.execution?.find((step) => step.key === "review-a")).toMatchObject({
      status: "done",
      attempt: 1,
      result: "Accepted A result",
    });
    expect(final.execution?.find((step) => step.key === "review-b")).toMatchObject({
      status: "done",
      attempt: 1,
      result: "B result",
    });
    expect(final.execution?.find((step) => step.key === "review-c")).toMatchObject({
      status: "done",
      attempt: 1,
      result: "C result",
    });
    expect(final.execution?.find((step) => step.key === "gate")?.answer).toContain("keep approval");
    expect(final.target?.directory).toBe(before.target?.directory);
    expect(await fixture.store.readVersioned(fixture.runId, "a.md")).toEqual(aFile);
    expect(await fixture.store.readVersioned(fixture.runId, "b.md")).toEqual(bFile);
    expect((await fixture.store.readVersioned(fixture.runId, "c.md")).contents).toBe("C result");
    expect(final.acpRecovery?.entries).toHaveLength(1);
    expect(final.acpRecovery?.entries[0]).toMatchObject({
      status: "done",
      reusedResult: true,
      sessionId: fixture.first.agent.id,
    });
    expect(fixture.logs.start.filter((item) => item === "A:review-a")).toHaveLength(1);
    expect(fixture.logs.start.filter((item) => item === "B:review-b")).toHaveLength(1);
    expect(fixture.logs.start.filter((item) => item === "C:review-c")).toHaveLength(1);
    expect(fixture.logs.rebuildStarts).toHaveLength(0);
    expect(fixture.logs.creates).toHaveLength(0);
    expect(adapterLogs).toEqual({ reconcile: 1, reads: 0, prompts: 0 });
    expect(fixture.third.handle.startTurn).toHaveBeenCalledWith(
      expect.stringContaining("Inputs: a.md, b.md"),
      expect.anything(),
    );
    const state = (fixture.runner as unknown as { runStates: Map<string, unknown> }).runStates.get(
      fixture.runId,
    );
    const entry = final.acpRecovery!.entries[0]!;
    const duplicate = (
      fixture.runner as unknown as {
        resumeAcpAcceptedResult: (state: unknown, entry: unknown, result?: string) => Promise<void>;
      }
    ).resumeAcpAcceptedResult.bind(fixture.runner);
    await duplicate(state, entry, "Accepted A result");
    await duplicate(state, entry, "Accepted A result");
    await delay(120);
    expect(fixture.inspect().status).toBe("done");
    expect(fixture.logs.start.filter((item) => item === "C:review-c")).toHaveLength(1);
    expect(fixture.logs.writes.filter((item) => item === "C")).toHaveLength(1);
  } finally {
    await fixture.runner.dispose();
  }
});

test("R21 rebuilds only the confirmed invalid parallel session and preserves context", async () => {
  let receipt:
    | { sessionId: string; messageId: string; digest: string; archivedAt?: number }
    | undefined;
  let verifiedSession: string | undefined;
  const adapterLogs = {
    reconcile: 0,
    reads: 0,
    sets: 0,
    prompts: 0,
    configs: [] as Array<{ model: string; thinking?: string }>,
  };
  const fixture = await acpContinuationFixture({
    aWritesBeforeFail: false,
    adapter: async (entry) => ({
      reconcileRound: async (attempt) => {
        adapterLogs.reconcile += 1;
        const evidence = await queryRound(attempt);
        await recordWorkflowCheckpoint("R21-query-" + adapterLogs.reconcile, {
          attempt,
          receipt,
          evidence,
          decision: reconcileAcpRound(evidence),
        });
        return evidence;
      },
      readConfig: async () => {
        adapterLogs.reads += 1;
        return { alive: true, config: { model: entry.model, thinking: entry.thinking } };
      },
      setConfig: async (config) => {
        adapterLogs.sets += 1;
        adapterLogs.configs.push(config);
      },
      shortPrompt: async () => {
        adapterLogs.prompts += 1;
        return { complete: true, reply: "OK", model: entry.model, thinking: entry.thinking };
      },
    }),
  });
  function matchesAttempt(saved: Run, attempt: AcpRecoveryEntry) {
    const step = saved.execution?.find((item) => item.key === "review-a");
    return (
      !!receipt &&
      !!step &&
      saved.id === attempt.runId &&
      saved.digest === receipt.digest &&
      step.messageId === receipt.messageId &&
      step.agentId === attempt.sessionId &&
      step.key === attempt.nodeKey &&
      step.key === attempt.branch &&
      (step.iteration ?? 1) === attempt.round &&
      step.attempt === attempt.attempt &&
      !step.turnId &&
      !step.result
    );
  }
  async function queryRound(
    attempt: AcpRecoveryEntry,
  ): Promise<Parameters<typeof reconcileAcpRound>[0]> {
    const saved = (await fixture.store.load(fixture.runId))!.run;
    const sameSession = (receipt?.sessionId ?? fixture.first.handle.id) === attempt.sessionId;
    const outputVersion = await fixture.store.outputVersion(fixture.runId, "a.md");
    const matched = matchesAttempt(saved, attempt) && outputVersion === undefined;
    const invalid = sameSession
      ? verifiedSession === attempt.sessionId && fixture.first.agent.archivedAt !== undefined
      : receipt?.archivedAt !== undefined;
    return {
      receipt: matched ? "missing" : "unknown",
      sameSession,
      hasResult: outputVersion !== undefined,
      artifactVersionMatches: false,
      sessionInvalid: matched && invalid,
    };
  }
  async function waitingFor(reason: string) {
    await driveAcpContinuation(
      fixture,
      fixture.now,
      (run) => {
        const current = run.acpRecovery?.entries[0];
        return current?.status === "waiting" && current.lastError === reason;
      },
      5000,
    );
    await fixture.runner["runUpdates"].get(fixture.runId);
    const saved = (await fixture.store.load(fixture.runId))!.run;
    expect(saved.acpRecovery?.entries[0]).toMatchObject({
      status: "waiting",
      lastError: reason,
      sessionId: fixture.first.agent.id,
    });
    await recordWorkflowCheckpoint("R21-" + reason, {
      entry: saved.acpRecovery?.entries[0],
      logs: fixture.logs,
    });
    return saved;
  }
  async function confirmMissingTurn(unknown: Run, oldSession: string) {
    const failed = unknown.execution?.find((step) => step.key === "review-a");
    if (!failed?.messageId || !unknown.script || !unknown.digest)
      throw new Error("Missing original admission identity");
    const digest = scriptDigest(unknown.script);
    expect(digest).toBe(unknown.digest);
    const messageId = failed.messageId;
    expect(fixture.first.handle.startTurn).toHaveBeenCalledWith(expect.any(String), { messageId });
    // A negative answer from a different retired session cannot authorize a rebuild.
    receipt = { sessionId: randomUUID(), archivedAt: fixture.now.value, messageId, digest };
    const foreign = await waitingFor("missing-receipt-session-unknown");
    expect(fixture.logs.creates).toHaveLength(0);
    expect(fixture.logs.rebuildStarts).toHaveLength(0);
    expect(adapterLogs.reads + adapterLogs.sets + adapterLogs.prompts).toBe(0);
    const original = foreign.acpRecovery!.entries[0];
    expect(original).toMatchObject({
      runId: fixture.runId,
      nodeKey: "review-a",
      branch: "review-a",
      round: failed.iteration ?? 1,
      attempt: failed.attempt,
      sessionId: oldSession,
    });
    // A's synthetic admission failed before allocating a turn. Check its own
    // journal and the persisted message before issuing a same-session receipt.
    const handle = fixture.first.handle;
    expect(handle.startTurn.mock.settledResults).toMatchObject([{ type: "rejected" }]);
    expect((await handle.timeline.refetch()).entries).toEqual([]);
    expect(handle.waitForFinish).not.toHaveBeenCalled();
    expect(await fixture.store.outputVersion(fixture.runId, "a.md")).toBeUndefined();
    receipt = { sessionId: handle.id, messageId, digest };
    return { original, digest, handle };
  }
  async function settleWorkerCalls() {
    const pending: Promise<unknown>[] = [];
    for (const worker of fixture.workers.values()) {
      for (const call of worker.startTurn.mock.results) pending.push(call.value);
      for (const call of worker.waitForFinish.mock.results) pending.push(call.value);
    }
    await Promise.allSettled(pending);
  }
  try {
    await driveAcpContinuation(
      fixture,
      fixture.now,
      (run) =>
        run.status === "failed" &&
        run.acpRecovery?.entries.some((entry) => entry.status === "waiting") === true,
      5000,
    );
    const oldSession = fixture.first.agent.id;
    const bFile = await fixture.store.readVersioned(fixture.runId, "b.md");
    const workspace = fixture.inspect().target?.directory;
    const gate = fixture.inspect().execution?.find((step) => step.key === "gate")?.answer;
    const unknown = await waitingFor("unknown-receipt-query-only");
    expect(fixture.inspect().status).toBe("failed");
    expect(fixture.inspect().acpRecovery?.entries[0]).toMatchObject({
      status: "waiting",
      lastError: "unknown-receipt-query-only",
      sessionId: oldSession,
    });
    expect(fixture.logs.creates).toHaveLength(0);
    expect(fixture.logs.rebuildStarts).toHaveLength(0);
    expect(fixture.logs.start.filter((item) => item === "A:review-a")).toHaveLength(1);
    expect(adapterLogs.reads + adapterLogs.sets + adapterLogs.prompts).toBe(0);
    await expect(fixture.store.read(fixture.runId, "a.md")).rejects.toThrow();
    const { original, digest, handle } = await confirmMissingTurn(unknown, oldSession);

    // Exercise the original fake channel while it is still alive, separately
    // from the recovery adapter whose probe calls must remain zero.
    const configured: string[] = [];
    Object.assign(handle, {
      workflowProbe: "no-tools-with-abort",
      queryWorkflowRound: queryRound,
      setModel: async (model: string) => {
        fixture.first.agent.model = model;
        configured.push(model);
      },
      setOptions: async ({ thinkingOptionId }: { thinkingOptionId: string }) => {
        fixture.first.agent.thinkingOptionId = thinkingOptionId;
        configured.push(thinkingOptionId);
      },
      run: async (prompt: string, options: { tools: string; signal: AbortSignal }) => {
        options.signal.throwIfAborted();
        expect(options.tools).toBe("disabled");
        expect(prompt).toBe(ACP_PROBE_PROMPT);
        expect(configured).toEqual([original.model, original.thinking]);
        const reply = /^Reply with (\w+) and nothing else\./.exec(prompt)?.[1];
        return {
          status: reply && !fixture.first.agent.archivedAt ? "idle" : "failed",
          lastMessage: reply,
        };
      },
    });
    const channel = await fixture.runner["defaultAcpAdapter"](original);
    if (!channel?.reconcileRound) throw new Error("Missing original round query");
    const acceptance = await channel.reconcileRound(original);
    expect(acceptance).toMatchObject({
      receipt: "missing",
      sameSession: true,
      hasResult: false,
      sessionInvalid: false,
    });
    const config = { model: original.model, thinking: original.thinking };
    expect(await channel.readConfig()).toEqual({ sessionId: oldSession, alive: true, config });
    await channel.setConfig(config);
    const response = await channel.shortPrompt({
      ...config,
      prompt: ACP_PROBE_PROMPT,
      tools: "disabled",
      signal: new AbortController().signal,
    });
    const observed = await channel.readConfig();
    expect(observed).toEqual({ sessionId: oldSession, alive: true, config });
    expect(response.reply).toBe("OK");
    expect(validateAcpProbeResponse({ ...observed.config, ...response }, config)).toEqual({
      ok: true,
    });
    await recordWorkflowCheckpoint("R21-original-probe", {
      original,
      receipt,
      acceptance,
      configured,
      observed,
      response,
    });
    verifiedSession = observed.sessionId;
    fixture.first.agent.archivedAt = 123;
    expect(await channel.readConfig()).toMatchObject({ sessionId: oldSession, alive: false });
    const final = await driveAcpContinuation(
      fixture,
      fixture.now,
      (run) => run.status === "done",
      12000,
    );
    expect(fixture.logs.creates).toHaveLength(1);
    expect(fixture.logs.creates[0]).toMatchObject({
      provider: "codex",
      model: "claude-sonnet",
      thinking: "high",
      cwd: workspace,
      rebuild: true,
    });
    const entry = final.acpRecovery?.entries[0];
    expect(entry).toMatchObject({
      status: "recovered",
      model: "claude-sonnet",
      thinking: "high",
      previousSessionId: oldSession,
    });
    expect(entry?.rebuiltSessionId).toBeDefined();
    expect(entry?.rebuiltSessionId).not.toBe(oldSession);
    expect(entry?.sessionId).toBe(entry?.rebuiltSessionId);
    expect(final.execution?.find((step) => step.key === "gate")?.answer).toBe(gate);
    expect(final.execution?.find((step) => step.key === "review-a")).toMatchObject({
      status: "done",
      agentId: entry?.rebuiltSessionId,
      result: "Rebuilt A result",
    });
    expect(final.execution?.find((step) => step.key === "review-b")).toMatchObject({
      status: "done",
      attempt: 1,
      result: "B result",
    });
    expect(final.execution?.find((step) => step.key === "review-c")).toMatchObject({
      status: "done",
      attempt: 1,
      result: "C result",
    });
    expect(final.target?.directory).toBe(workspace);
    expect(await fixture.store.readVersioned(fixture.runId, "b.md")).toEqual(bFile);
    expect((await fixture.store.readVersioned(fixture.runId, "a.md")).contents).toBe(
      "Rebuilt A artifact",
    );
    expect(fixture.logs.start.filter((item) => item === "A:review-a")).toHaveLength(1);
    expect(fixture.logs.rebuildStarts).toEqual(["R:review-a"]);
    expect(fixture.logs.start.filter((item) => item === "B:review-b")).toHaveLength(1);
    expect(fixture.logs.start.filter((item) => item === "C:review-c")).toHaveLength(1);
    expect(adapterLogs.reads + adapterLogs.sets + adapterLogs.prompts).toBe(0);
    expect(adapterLogs.reconcile).toBe(3);
    await vi.waitFor(async () =>
      expect((await fixture.store.load(fixture.runId))?.run.status).toBe("done"),
    );
    await recordWorkflowCheckpoint("R21-rebuilt", {
      entry,
      logs: fixture.logs,
      adapterLogs,
      digest,
    });
  } finally {
    await fixture.runner.dispose();
    await fixture.runner["runUpdates"].get(fixture.runId);
    await settleWorkerCalls();
  }
});

test("R21 resumes a valid original session without rebuilding", async () => {
  const adapterLogs = {
    reconcile: 0,
    reads: 0,
    sets: 0,
    prompts: 0,
    configs: [] as Array<{ model: string; thinking?: string }>,
    promptsSeen: [] as Array<{ model: string; thinking?: string; tools: string; prompt: string }>,
  };
  const fixture = await acpContinuationFixture({
    aWritesBeforeFail: false,
    adapter: async (entry) => ({
      reconcileRound: async () => {
        adapterLogs.reconcile += 1;
        return {
          receipt: "missing",
          artifactVersionMatches: true,
          sameSession: true,
          hasResult: false,
        };
      },
      readConfig: async () => {
        adapterLogs.reads += 1;
        return { alive: true, config: { model: entry.model, thinking: entry.thinking } };
      },
      setConfig: async (config) => {
        adapterLogs.sets += 1;
        adapterLogs.configs.push(config);
      },
      shortPrompt: async (request) => {
        adapterLogs.prompts += 1;
        adapterLogs.promptsSeen.push({
          model: request.model,
          thinking: request.thinking,
          tools: request.tools,
          prompt: request.prompt,
        });
        return {
          complete: true,
          reply: "OK",
          model: request.model,
          thinking: request.thinking,
        };
      },
    }),
  });
  try {
    const final = await driveAcpContinuation(
      fixture,
      fixture.now,
      (run) => run.status === "done",
      12000,
    );
    const oldSession = fixture.first.agent.id;
    expect(fixture.logs.creates).toHaveLength(0);
    expect(fixture.logs.rebuildStarts).toHaveLength(0);
    expect(adapterLogs.reconcile).toBe(1);
    expect(adapterLogs.reads).toBe(1);
    expect(adapterLogs.sets).toBe(1);
    expect(adapterLogs.prompts).toBe(1);
    expect(adapterLogs.configs).toEqual([{ model: "claude-sonnet", thinking: "high" }]);
    expect(adapterLogs.promptsSeen).toEqual([
      {
        model: "claude-sonnet",
        thinking: "high",
        tools: "disabled",
        prompt: ACP_PROBE_PROMPT,
      },
    ]);
    expect(final.acpRecovery?.entries[0]).toMatchObject({
      status: "recovered",
      sessionId: oldSession,
      model: "claude-sonnet",
      thinking: "high",
      probe: expect.objectContaining({ ok: true }),
    });
    expect(final.acpRecovery?.entries[0]?.previousSessionId).toBeUndefined();
    expect(final.acpRecovery?.entries[0]?.rebuiltSessionId).toBeUndefined();
    expect(final.execution?.find((step) => step.key === "review-a")).toMatchObject({
      status: "done",
      attempt: 2,
      agentId: oldSession,
      result: "A result",
    });
    expect(final.execution?.find((step) => step.key === "review-b")).toMatchObject({
      status: "done",
      attempt: 1,
    });
    expect(final.execution?.find((step) => step.key === "review-c")).toMatchObject({
      status: "done",
      attempt: 1,
    });
    expect(fixture.logs.start.filter((item) => item === "A:review-a")).toHaveLength(2);
    expect(fixture.logs.start.filter((item) => item === "B:review-b")).toHaveLength(1);
    expect(fixture.logs.start.filter((item) => item === "C:review-c")).toHaveLength(1);
    expect((await fixture.store.readVersioned(fixture.runId, "a.md")).contents).toBe(
      "Retried A artifact",
    );
    expect(final.execution?.find((step) => step.key === "gate")?.answer).toContain("keep approval");
  } finally {
    await fixture.runner.dispose();
  }
});
interface RpcContractShape {
  name: string;
  input: { parse(value: unknown): unknown };
  output?: { parse(value: unknown): unknown };
  event?: { parse(value: unknown): unknown };
}
type RegisteredHandler = (input: unknown, context: unknown) => unknown;

async function openR22RpcHarness(
  fixture: Awaited<ReturnType<typeof r22PairFixture>>,
  options?: {
    failAfterRestore?: boolean;
    restoreGate?: {
      started: PromiseWithResolvers<void>;
      release: PromiseWithResolvers<void>;
    };
  },
) {
  await fixture.runner.dispose();
  const handlers = new Map<string, { contract: RpcContractShape; handler: RegisteredHandler }>();
  const originalRestore = Orchestration.prototype.restore;
  const restore = vi.spyOn(Orchestration.prototype, "restore");
  if (options?.failAfterRestore || options?.restoreGate) {
    const gate = options.restoreGate;
    restore.mockImplementation(async function (this: Orchestration, paseo: PaseoApi) {
      gate?.started.resolve();
      if (gate) await gate.release.promise;
      await originalRestore.call(this, paseo);
      if (options.failAfterRestore) throw new Error("synthetic restore failure");
    });
  }
  const disposeHarness = contribute({
    dataDirectory: fixture.root,
    onReady: vi.fn(),
    addHook: vi.fn(),
    notifications: { send: vi.fn() },
    handle: vi.fn((contract: RpcContractShape, handler: RegisteredHandler) => {
      handlers.set(contract.name, { contract, handler });
    }),
    registerProvider: vi.fn(),
    registerUsageSource: vi.fn(),
    registerSettings: vi.fn(),
    registerWorktreeManager: vi.fn(),
    registerTunnelProvider: vi.fn(),
    on: vi.fn(),
    before: vi.fn(),
  } as never);
  async function callRpc(contract: RpcContractShape, raw: unknown) {
    const entry = handlers.get(contract.name);
    if (!entry) throw new Error(`RPC handler not registered: ${contract.name}`);
    const parsed = contract.input.parse(raw);
    const output = await entry.handler(parsed, { paseo: fixture.paseo });
    const schema = contract.output;
    if (!schema) throw new Error(`Missing RPC output schema: ${contract.name}`);
    return schema.parse(output);
  }
  async function subscribeRpc(contract: RpcContractShape, raw: unknown, preCanceled = false) {
    const entry = handlers.get(contract.name);
    if (!entry) throw new Error(`Subscription handler not registered: ${contract.name}`);
    const parsed = contract.input.parse(raw);
    const controller = new AbortController();
    const events: unknown[] = [];
    if (preCanceled) controller.abort();
    const ready = Promise.resolve(
      entry.handler(parsed, {
        paseo: fixture.paseo,
        signal: controller.signal,
        push: async (event: unknown) => {
          if (contract.event) events.push(contract.event.parse(event));
          else events.push(event);
        },
      }),
    ).then((unsubscribe) => {
      if (typeof unsubscribe !== "function") controller.abort();
      else if (controller.signal.aborted) unsubscribe();
      else controller.signal.addEventListener("abort", () => unsubscribe(), { once: true });
      return undefined;
    });
    // Attach the host rejection listener before handing back the cancellation handle.
    void ready.catch(() => controller.abort());
    return {
      events,
      ready,
      close: () => controller.abort(),
      runner: () => {
        const instance = restore.mock.contexts.at(-1);
        if (!(instance instanceof Orchestration)) throw new Error("Plugin runner was not captured");
        return instance;
      },
    };
  }
  return {
    callRpc,
    subscribeRpc,
    runner: () => {
      const instance = restore.mock.contexts.at(-1);
      if (!(instance instanceof Orchestration)) throw new Error("Plugin runner was not captured");
      return instance;
    },
    dispose: async () => {
      await disposeHarness();
      restore.mockRestore();
    },
  };
}

function r22RunCore(run: Run | undefined) {
  return run
    ? {
        id: run.id,
        status: run.status,
        request: run.request,
        execution: run.execution,
        error: run.error,
      }
    : undefined;
}

test("R22 legacy RPC mutation resolves exactly one eligible run", async () => {
  const fixture = await r22PairFixture({ secondDone: true });
  const rpc = await openR22RpcHarness(fixture);
  const observerA = await rpc.subscribeRpc(observeRun, {
    agentId: fixture.parent.id,
    runId: fixture.first.id,
  });
  const observerB = await rpc.subscribeRpc(observeRun, {
    agentId: fixture.parent.id,
    runId: fixture.second.id,
  });
  try {
    await rpc.callRpc(inspectRpc, { agentId: fixture.parent.id, runId: fixture.first.id });
    await vi.waitFor(() => expect(observerA.events.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(observerB.events.length).toBeGreaterThan(0));
    observerA.events.length = 0;
    observerB.events.length = 0;
    const bSnapshot = JSON.stringify(
      r22RunCore((await fixture.store.load(fixture.second.id))?.run),
    );
    const bFile = await fixture.store.readVersioned(fixture.second.id, "note.txt");
    const legacyPayload = {
      agentId: fixture.parent.id,
      node: "ask",
      answer: JSON.stringify({ approved: true, values: {}, comment: "legacy RPC A" }),
    };
    expect(Object.hasOwn(legacyPayload, "runId")).toBe(false);
    const mutationResult = await rpc.callRpc(answerInput, legacyPayload);
    expect(mutationResult).toEqual({});
    await vi.waitFor(() =>
      expect(fixture.store.load(fixture.first.id)).resolves.toMatchObject({
        run: { status: "done" },
      }),
    );
    const savedA = await fixture.store.load(fixture.first.id);
    expect(savedA?.run.execution?.[0]?.answer).toContain("legacy RPC A");
    expect(savedA?.run.status).toBe("done");
    expect(await fixture.store.read(fixture.first.id, "answer.json")).toContain("legacy RPC A");
    expect(JSON.stringify(r22RunCore((await fixture.store.load(fixture.second.id))?.run))).toBe(
      bSnapshot,
    );
    expect(await fixture.store.readVersioned(fixture.second.id, "note.txt")).toEqual(bFile);
    await vi.waitFor(() =>
      expect(
        observerA.events.some(
          (event) =>
            (event as { run?: Run }).run?.id === fixture.first.id &&
            (event as { run?: Run }).run?.status === "done",
        ),
      ).toBe(true),
    );
    expect(observerB.events).toEqual([]);
  } finally {
    observerA.close();
    observerB.close();
    await rpc.dispose();
  }
});

test("R22 legacy RPC mutation rejects ambiguous runs without effects", async () => {
  const fixture = await r22PairFixture();
  const rpc = await openR22RpcHarness(fixture);
  const observerA = await rpc.subscribeRpc(observeRun, {
    agentId: fixture.parent.id,
    runId: fixture.first.id,
  });
  const observerB = await rpc.subscribeRpc(observeRun, {
    agentId: fixture.parent.id,
    runId: fixture.second.id,
  });
  try {
    await rpc.callRpc(inspectRpc, { agentId: fixture.parent.id, runId: fixture.second.id });
    await vi.waitFor(() => expect(observerA.events.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(observerB.events.length).toBeGreaterThan(0));
    observerA.events.length = 0;
    observerB.events.length = 0;
    const aSnapshot = JSON.stringify(r22RunCore((await fixture.store.load(fixture.first.id))?.run));
    const bSnapshot = JSON.stringify(
      r22RunCore((await fixture.store.load(fixture.second.id))?.run),
    );
    const aFile = await fixture.store.readVersioned(fixture.first.id, "note.txt");
    const bFile = await fixture.store.readVersioned(fixture.second.id, "note.txt");
    await expect(
      rpc.callRpc(answerInput, {
        agentId: fixture.parent.id,
        node: "ask",
        answer: JSON.stringify({ approved: true, values: {}, comment: "must reject" }),
      }),
    ).rejects.toThrow(/Multiple workflow runs are pending/);
    expect(JSON.stringify(r22RunCore((await fixture.store.load(fixture.first.id))?.run))).toBe(
      aSnapshot,
    );
    expect(JSON.stringify(r22RunCore((await fixture.store.load(fixture.second.id))?.run))).toBe(
      bSnapshot,
    );
    expect(await fixture.store.readVersioned(fixture.first.id, "note.txt")).toEqual(aFile);
    expect(await fixture.store.readVersioned(fixture.second.id, "note.txt")).toEqual(bFile);
    await expect(fixture.store.read(fixture.first.id, "answer.json")).rejects.toThrow();
    await expect(fixture.store.read(fixture.second.id, "answer.json")).rejects.toThrow();
    expect(observerA.events).toEqual([]);
    expect(observerB.events).toEqual([]);
  } finally {
    observerA.close();
    observerB.close();
    await rpc.dispose();
  }
});

test("R22 legacy RPC inspect preserves unique targeting", async () => {
  const fixture = await r22PairFixture({ secondDone: true });
  const rpc = await openR22RpcHarness(fixture);
  try {
    const aSnapshot = JSON.stringify(r22RunCore((await fixture.store.load(fixture.first.id))?.run));
    const bSnapshot = JSON.stringify(
      r22RunCore((await fixture.store.load(fixture.second.id))?.run),
    );
    const legacyPayload = { agentId: fixture.parent.id };
    expect(Object.hasOwn(legacyPayload, "runId")).toBe(false);
    const inspectResult = (await rpc.callRpc(inspectRpc, legacyPayload)) as {
      run: Run | null;
    };
    expect(Object.keys(inspectResult)).toEqual(["run"]);
    expect(inspectResult.run?.id).toBe(fixture.first.id);
    expect(inspectResult.run?.status).toBe("running");
    expect(inspectResult.run?.request).toBe("Run A");
    expect(inspectResult.run?.id).not.toBe(fixture.second.id);
    expect(JSON.stringify(r22RunCore((await fixture.store.load(fixture.first.id))?.run))).toBe(
      aSnapshot,
    );
    expect(JSON.stringify(r22RunCore((await fixture.store.load(fixture.second.id))?.run))).toBe(
      bSnapshot,
    );
  } finally {
    await rpc.dispose();
  }
});

test("R22 legacy RPC observe isolates the resolved run", async () => {
  const fixture = await r22PairFixture({ secondDone: true });
  const rpc = await openR22RpcHarness(fixture);
  const legacyPayload = { agentId: fixture.parent.id };
  expect(Object.hasOwn(legacyPayload, "runId")).toBe(false);
  const subscription = await rpc.subscribeRpc(observeRun, legacyPayload);
  try {
    await rpc.callRpc(inspectRpc, { agentId: fixture.parent.id, runId: fixture.first.id });
    await vi.waitFor(() => expect(subscription.events.length).toBeGreaterThan(0));
    expect(
      subscription.events.every((event) => (event as { run?: Run }).run?.id === fixture.first.id),
    ).toBe(true);
    subscription.events.length = 0;
    await rpc.callRpc(answerInput, {
      agentId: fixture.parent.id,
      runId: fixture.first.id,
      node: "ask",
      answer: JSON.stringify({ approved: true, values: {}, comment: "A update" }),
    });
    await vi.waitFor(() =>
      expect(
        subscription.events.some(
          (event) =>
            (event as { run?: Run }).run?.id === fixture.first.id &&
            (event as { run?: Run }).run?.status === "done",
        ),
      ).toBe(true),
    );
    const beforeB = subscription.events.length;
    const runner = rpc.runner();
    const stateB = (runner as unknown as { runStates: Map<string, { run: Run }> }).runStates.get(
      fixture.second.id,
    );
    expect(stateB).toBeTruthy();
    (runner as unknown as { notify: (owner: string, run: Run) => void }).notify(fixture.parent.id, {
      ...stateB!.run,
      request: "B update",
    });
    await delay(80);
    expect(subscription.events).toHaveLength(beforeB);
    subscription.close();
    const afterClose = subscription.events.length;
    const stateA = (runner as unknown as { runStates: Map<string, { run: Run }> }).runStates.get(
      fixture.first.id,
    );
    (runner as unknown as { notify: (owner: string, run: Run) => void }).notify(fixture.parent.id, {
      ...stateA!.run,
      request: "A after close",
    });
    await delay(80);
    expect(subscription.events).toHaveLength(afterClose);
  } finally {
    subscription.close();
    await rpc.dispose();
  }
});

test("R22 allRuns observes a second run without retargeting existing subscriptions", async () => {
  const fixture = await r22GrowingFixture();
  const rpc = await openR22RpcHarness(fixture);
  const legacyPayload = { agentId: fixture.parent.id };
  expect(Object.hasOwn(legacyPayload, "runId")).toBe(false);
  const allRuns = await rpc.subscribeRpc(observeRun, {
    agentId: fixture.parent.id,
    allRuns: true,
  });
  const legacy = await rpc.subscribeRpc(observeRun, legacyPayload);
  const explicitA = await rpc.subscribeRpc(observeRun, {
    agentId: fixture.parent.id,
    runId: fixture.first.id,
  });
  let explicitB: Awaited<ReturnType<typeof rpc.subscribeRpc>> | undefined;
  try {
    await vi.waitFor(() => expect(allRuns.events.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(legacy.events.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(explicitA.events.length).toBeGreaterThan(0));
    expect(
      allRuns.events.every((event) => (event as { run?: Run }).run?.id === fixture.first.id),
    ).toBe(true);
    const initialRuns = (allRuns.events.at(-1) as { runs?: Array<{ runId: string }> } | undefined)
      ?.runs;
    expect(initialRuns?.map((entry) => entry.runId)).toEqual([fixture.first.id]);
    allRuns.events.length = 0;
    legacy.events.length = 0;
    explicitA.events.length = 0;
    const second = await fixture.addSecond(rpc.runner());
    await vi.waitFor(() =>
      expect(allRuns.events.some((event) => (event as { run?: Run }).run?.id === second.id)).toBe(
        true,
      ),
    );
    const secondEvent = allRuns.events.find(
      (event) => (event as { run?: Run }).run?.id === second.id,
    ) as { run?: Run; runs?: Array<{ runId: string }> } | undefined;
    expect(secondEvent?.run?.id).toBe(second.id);
    expect(secondEvent?.runs?.map((entry) => entry.runId).sort()).toEqual(
      [fixture.first.id, second.id].sort(),
    );
    expect(
      legacy.events.every((event) => (event as { run?: Run }).run?.id === fixture.first.id),
    ).toBe(true);
    expect(
      explicitA.events.every((event) => (event as { run?: Run }).run?.id === fixture.first.id),
    ).toBe(true);
    expect(legacy.events.some((event) => (event as { run?: Run }).run?.id === second.id)).toBe(
      false,
    );
    expect(explicitA.events.some((event) => (event as { run?: Run }).run?.id === second.id)).toBe(
      false,
    );
    explicitB = await rpc.subscribeRpc(observeRun, {
      agentId: fixture.parent.id,
      runId: second.id,
    });
    await vi.waitFor(() => expect(explicitB!.events.length).toBeGreaterThan(0));
    expect(explicitB.events.every((event) => (event as { run?: Run }).run?.id === second.id)).toBe(
      true,
    );
    allRuns.events.length = 0;
    legacy.events.length = 0;
    explicitA.events.length = 0;
    explicitB.events.length = 0;
    const aSnapshot = JSON.stringify(r22Core((await fixture.store.load(fixture.first.id))?.run));
    const bSnapshot = JSON.stringify(r22Core((await fixture.store.load(second.id))?.run));
    await expect(
      rpc.callRpc(answerInput, {
        agentId: fixture.parent.id,
        node: "ask",
        answer: JSON.stringify({ approved: true, values: {}, comment: "ambiguous must reject" }),
      }),
    ).rejects.toThrow(/Multiple workflow runs are pending/);
    expect(JSON.stringify(r22Core((await fixture.store.load(fixture.first.id))?.run))).toBe(
      aSnapshot,
    );
    expect(JSON.stringify(r22Core((await fixture.store.load(second.id))?.run))).toBe(bSnapshot);
    await rpc.callRpc(answerInput, {
      agentId: fixture.parent.id,
      runId: fixture.first.id,
      node: "ask",
      answer: JSON.stringify({ approved: true, values: {}, comment: "A selected answer" }),
    });
    await vi.waitFor(() =>
      expect(fixture.store.load(fixture.first.id)).resolves.toMatchObject({
        run: { status: "done" },
      }),
    );
    await vi.waitFor(() =>
      expect(
        allRuns.events.some(
          (event) =>
            (event as { run?: Run }).run?.id === fixture.first.id &&
            (event as { run?: Run }).run?.status === "done",
        ),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(
        legacy.events.some(
          (event) =>
            (event as { run?: Run }).run?.id === fixture.first.id &&
            (event as { run?: Run }).run?.status === "done",
        ),
      ).toBe(true),
    );
    expect(
      explicitA.events.some(
        (event) =>
          (event as { run?: Run }).run?.id === fixture.first.id &&
          (event as { run?: Run }).run?.status === "done",
      ),
    ).toBe(true);
    expect(
      explicitB!.events.some((event) => (event as { run?: Run }).run?.id === fixture.first.id),
    ).toBe(false);
    const legacyBeforeB = legacy.events.length;
    const explicitABeforeB = explicitA.events.length;
    await rpc.callRpc(answerInput, {
      agentId: fixture.parent.id,
      runId: second.id,
      node: "ask",
      answer: JSON.stringify({ approved: true, values: {}, comment: "B selected answer" }),
    });
    await vi.waitFor(() =>
      expect(fixture.store.load(second.id)).resolves.toMatchObject({
        run: { status: "done" },
      }),
    );
    await vi.waitFor(() =>
      expect(
        explicitB!.events.some(
          (event) =>
            (event as { run?: Run }).run?.id === second.id &&
            (event as { run?: Run }).run?.status === "done",
        ),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(
        allRuns.events.some(
          (event) =>
            (event as { run?: Run }).run?.id === second.id &&
            (event as { run?: Run }).run?.status === "done",
        ),
      ).toBe(true),
    );
    await delay(80);
    expect(legacy.events.some((event) => (event as { run?: Run }).run?.id === second.id)).toBe(
      false,
    );
    expect(legacy.events.slice(legacyBeforeB)).toHaveLength(0);
    expect(explicitA.events.some((event) => (event as { run?: Run }).run?.id === second.id)).toBe(
      false,
    );
    expect(explicitA.events.slice(explicitABeforeB)).toHaveLength(0);
    const runner = rpc.runner();
    const watcherCount = () => {
      const watchers = (runner as unknown as { watchers: Map<string, Set<unknown>> }).watchers;
      let count = 0;
      for (const listeners of watchers.values()) count += listeners.size;
      return count;
    };
    expect(watcherCount()).toBeGreaterThan(0);
    allRuns.close();
    legacy.close();
    explicitA.close();
    explicitB.close();
    await vi.waitFor(() => expect(watcherCount()).toBe(0));
  } finally {
    allRuns.close();
    legacy.close();
    explicitA.close();
    explicitB?.close();
    await rpc.dispose();
  }
});

test("R22 explicit RPC runId never falls back to another run", async () => {
  const fixture = await r22PairFixture();
  const rpc = await openR22RpcHarness(fixture);
  try {
    await rpc.callRpc(inspectRpc, { agentId: fixture.parent.id, runId: fixture.second.id });
    expect(rpc.runner().inspect(fixture.parent.id)?.id).toBe(fixture.second.id);
    const bSnapshot = JSON.stringify(
      r22RunCore((await fixture.store.load(fixture.second.id))?.run),
    );
    const explicitA = {
      agentId: fixture.parent.id,
      runId: fixture.first.id,
      node: "ask",
      answer: JSON.stringify({ approved: true, values: {}, comment: "explicit non-primary" }),
    };
    await expect(rpc.callRpc(answerInput, explicitA)).resolves.toEqual({});
    await vi.waitFor(() =>
      expect(fixture.store.load(fixture.first.id)).resolves.toMatchObject({
        run: { status: "done" },
      }),
    );
    expect((await fixture.store.load(fixture.first.id))?.run.execution?.[0]?.answer).toContain(
      "explicit non-primary",
    );
    expect(JSON.stringify(r22RunCore((await fixture.store.load(fixture.second.id))?.run))).toBe(
      bSnapshot,
    );
    await expect(
      rpc.callRpc(answerInput, { ...explicitA, runId: "expired-run-id" }),
    ).rejects.toThrow();
    expect(JSON.stringify(r22RunCore((await fixture.store.load(fixture.second.id))?.run))).toBe(
      bSnapshot,
    );
    await expect(
      rpc.callRpc(answerInput, {
        ...explicitA,
        answer: JSON.stringify({ approved: false, values: {}, comment: "stale A" }),
      }),
    ).rejects.toThrow();
    expect((await fixture.store.load(fixture.first.id))?.run.execution?.[0]?.answer).toContain(
      "explicit non-primary",
    );
    expect(JSON.stringify(r22RunCore((await fixture.store.load(fixture.second.id))?.run))).toBe(
      bSnapshot,
    );
  } finally {
    await rpc.dispose();
  }
});
test("R22 ambiguous observation after restore leaves the RPC host alive", async () => {
  for (const failAfterRestore of [false, true]) {
    const fixture = await r22PairFixture();
    const rpc = await openR22RpcHarness(fixture, { failAfterRestore });
    const agentId = fixture.parent.id;
    const ids = [fixture.first.id, fixture.second.id];
    const readRuns = () => Promise.all(ids.map(async (id) => (await fixture.store.load(id))?.run));
    const subscriptions: Awaited<ReturnType<typeof rpc.subscribeRpc>>[] = [];
    try {
      const canceled = await rpc.subscribeRpc(observeRun, { agentId }, true);
      await canceled.ready;
      expect(canceled.events).toEqual([]);
      const before = await readRuns();
      const legacy = await rpc.subscribeRpc(observeRun, { agentId });
      await expect(legacy.ready).rejects.toThrow("Multiple workflow runs are pending");
      const watchers = (rpc.runner() as unknown as { watchers: Map<string, Set<unknown>> })
        .watchers;
      expect(watchers.size).toBe(0);
      expect(legacy.events).toEqual([]);
      expect(await readRuns()).toEqual(before);
      for (const runId of ids) {
        const sub = await rpc.subscribeRpc(observeRun, { agentId, runId });
        subscriptions.push(sub);
        await sub.ready;
        await vi.waitFor(() => expect(sub.events.length).toBeGreaterThan(0));
        expect(sub.events.every((event) => (event as { run: Run }).run.id === runId)).toBe(true);
      }
      const all = await rpc.subscribeRpc(observeRun, { agentId, allRuns: true });
      subscriptions.push(all);
      await all.ready;
      await vi.waitFor(() => expect(all.events.length).toBeGreaterThan(0));
      expect(watchers.size).toBe(3);
      expect(legacy.events).toEqual([]);
      for (const sub of subscriptions) sub.close();
      expect(watchers.size).toBe(0);
    } finally {
      for (const sub of subscriptions) sub.close();
      await rpc.dispose();
    }
  }
});

test("R22 cancelled legacy RPC observe stays closed when restore completes", async () => {
  const fixture = await r22PairFixture();
  const restoreGate = {
    started: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  };
  const rpc = await openR22RpcHarness(fixture, { restoreGate });
  const legacySubscription = await rpc.subscribeRpc(observeRun, { agentId: fixture.parent.id });
  let explicitB: Awaited<ReturnType<typeof rpc.subscribeRpc>> | undefined;
  try {
    await restoreGate.started.promise;
    const runner = rpc.runner();
    const watcherCount = () => {
      const watchers = (runner as unknown as { watchers: Map<string, Set<unknown>> }).watchers;
      let count = 0;
      for (const listeners of watchers.values()) count += listeners.size;
      return count;
    };
    expect(watcherCount()).toBe(0);
    expect(legacySubscription.events).toEqual([]);
    legacySubscription.close();
    explicitB = await rpc.subscribeRpc(observeRun, {
      agentId: fixture.parent.id,
      runId: fixture.second.id,
    });
    restoreGate.release.resolve();
    await vi.waitFor(() => expect(explicitB!.events.length).toBeGreaterThan(0));
    expect(
      explicitB.events.every((event) => (event as { run?: Run }).run?.id === fixture.second.id),
    ).toBe(true);
    expect(legacySubscription.events).toEqual([]);
    expect(watcherCount()).toBe(1);
    explicitB.events.length = 0;
    await rpc.callRpc(answerInput, {
      agentId: fixture.parent.id,
      runId: fixture.first.id,
      node: "ask",
      answer: JSON.stringify({ approved: true, values: {}, comment: "A only" }),
    });
    await vi.waitFor(() =>
      expect(fixture.store.load(fixture.first.id)).resolves.toMatchObject({
        run: { status: "done" },
      }),
    );
    await delay(80);
    expect(explicitB.events).toEqual([]);
    expect(legacySubscription.events).toEqual([]);
    await rpc.callRpc(answerInput, {
      agentId: fixture.parent.id,
      runId: fixture.second.id,
      node: "ask",
      answer: JSON.stringify({ approved: true, values: {}, comment: "B only" }),
    });
    await vi.waitFor(() =>
      expect(
        explicitB!.events.some(
          (event) =>
            (event as { run?: Run }).run?.id === fixture.second.id &&
            (event as { run?: Run }).run?.status === "done",
        ),
      ).toBe(true),
    );
    expect(
      explicitB.events.every((event) => (event as { run?: Run }).run?.id === fixture.second.id),
    ).toBe(true);
    expect(
      explicitB.events.filter(
        (event) =>
          (event as { run?: Run }).run?.id === fixture.second.id &&
          (event as { run?: Run }).run?.status === "done",
      ),
    ).toHaveLength(1);
    expect(legacySubscription.events).toEqual([]);
    const beforeClose = explicitB.events.length;
    explicitB.close();
    await vi.waitFor(() => expect(watcherCount()).toBe(0));
    const stateA = (runner as unknown as { runStates: Map<string, { run: Run }> }).runStates.get(
      fixture.first.id,
    );
    (runner as unknown as { notify: (owner: string, run: Run) => void }).notify(fixture.parent.id, {
      ...stateA!.run,
      request: "After all closed",
    });
    await delay(80);
    expect(explicitB.events).toHaveLength(beforeClose);
    expect(legacySubscription.events).toEqual([]);
  } finally {
    legacySubscription.close();
    explicitB?.close();
    await rpc.dispose();
  }
});

test("R26.3 诊断资源耗尽仅重试诊断且可停止", async () => {
  const { runner, coordinator, handle, create, worker, parent, launch, inspect, store } =
    await retryFixture();
  const actual =
    await vi.importActual<typeof import("node:timers/promises")>("node:timers/promises");
  let now = 1_000_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const events: string[] = [];
  interface Backoff {
    milliseconds: number;
    startedAt: number;
    dueAt: number;
    signal: AbortSignal;
    recoveryId: string | undefined;
    status: "pending" | "resolved" | "aborted";
    resolve: () => void;
    abort: () => void;
  }
  const backoffs: Backoff[] = [];
  const timers = vi.mocked(delay).mockImplementation((milliseconds, value, options) => {
    const signal = options?.signal;
    if (!signal || !milliseconds) return actual.setTimeout(milliseconds, value, options);
    const wait = Promise.withResolvers<typeof value>();
    const entry: Backoff = {
      milliseconds,
      startedAt: now,
      dueAt: now + milliseconds,
      signal,
      recoveryId: inspect()?.recovery?.id,
      status: "pending",
      resolve: () => wait.resolve(value),
      abort: () => {},
    };
    const abort = () => {
      if (entry.status !== "pending") return;
      entry.status = "aborted";
      signal.removeEventListener("abort", abort);
      events.push(`backoff-aborted:${milliseconds}`);
      wait.reject(signal.reason);
    };
    entry.abort = abort;
    signal.addEventListener("abort", abort, { once: true });
    events.push(`backoff-start:${milliseconds}:${entry.recoveryId}`);
    backoffs.push(entry);
    return wait.promise.finally(() => signal.removeEventListener("abort", abort));
  });
  const advance = (milliseconds: number) => {
    now += milliseconds;
    clock.mockReturnValue(now);
    for (const entry of backoffs) {
      if (entry.status !== "pending" || entry.dueAt > now) continue;
      entry.status = "resolved";
      entry.signal.removeEventListener("abort", entry.abort);
      events.push(`backoff-resolved:${entry.milliseconds}`);
      entry.resolve();
    }
  };
  const originalStartDiagnosis = coordinator.startTurn.getMockImplementation()!;
  coordinator.startTurn.mockImplementation(async (prompt: string) => {
    const id = /"id":"([^"]+)"/.exec(prompt)?.[1] ?? "";
    events.push(`diagnosis:${id}`);
    return originalStartDiagnosis(prompt);
  });
  const originalCloseSession = coordinator.closeSession.getMockImplementation()!;
  coordinator.closeSession.mockImplementation(async () => {
    events.push("close-start");
    await originalCloseSession();
    events.push("close-complete");
  });
  coordinator.waitForFinish.mockRejectedValue(
    new Error("RetriableError: [resource_exhausted] Error"),
  );
  const evidence = () => {
    const current = inspect();
    return JSON.stringify({
      status: current?.status,
      error: current?.error,
      recovery: current?.recovery,
      backoffs: backoffs.map(({ milliseconds, recoveryId, status, signal }) => ({
        milliseconds,
        recoveryId,
        status,
        aborted: signal.aborted,
      })),
      diagnoses: coordinator.startTurn.mock.calls.length,
      workers: handle.startTurn.mock.calls.length,
      closes: coordinator.closeSession.mock.calls.length,
      events,
    });
  };
  try {
    const runId = await launch({ autoRetry: true, autoOptimize: false });
    await expect
      .poll(() => backoffs.length >= 1 || inspect()?.recovery?.status === "failed", {
        timeout: 4000,
      })
      .toBe(true);
    expect(backoffs.length, evidence()).toBe(1);
    expect(create, evidence()).toHaveBeenCalledTimes(1);
    expect(handle.startTurn, evidence()).toHaveBeenCalledTimes(1);
    expect(worker.id, evidence()).toBe(handle.id);
    expect(handle.startTurn.mock.calls[0][1].messageId, evidence()).toEqual(expect.any(String));
    const firstBackoff = backoffs[0];
    const firstRecoveryId = firstBackoff.recoveryId;
    expect(firstBackoff.milliseconds, evidence()).toBe(500);
    expect(firstBackoff.startedAt, evidence()).toBe(Date.now());
    expect(firstBackoff.status, evidence()).toBe("pending");
    expect(firstBackoff.signal.aborted, evidence()).toBe(false);
    expect(firstRecoveryId, evidence()).toEqual(expect.any(String));
    expect(inspect().recovery, evidence()).toMatchObject({
      id: firstRecoveryId,
      status: "diagnosing",
      nextRetryAt: firstBackoff.dueAt,
    });
    expect(inspect().recovery?.diagnosisTurnId, evidence()).toBeUndefined();
    expect(inspect().recovery?.diagnosisAdmissionPending, evidence()).toBeUndefined();
    expect(coordinator.startTurn, evidence()).not.toHaveBeenCalled();
    advance(499);
    expect(coordinator.startTurn, evidence()).not.toHaveBeenCalled();
    advance(1);
    await expect
      .poll(
        () =>
          coordinator.startTurn.mock.calls.length >= 1 || inspect()?.recovery?.status === "failed",
        {
          timeout: 4000,
        },
      )
      .toBe(true);
    expect(coordinator.startTurn, evidence()).toHaveBeenCalledTimes(1);
    expect(firstBackoff.status, evidence()).toBe("resolved");
    const firstPrompt = coordinator.startTurn.mock.calls[0][0];
    const firstDiagnosisId = /"id":"([^"]+)"/.exec(firstPrompt)?.[1];
    expect(firstDiagnosisId, evidence()).toEqual(expect.any(String));
    expect(firstDiagnosisId, evidence()).toBe(firstRecoveryId);
    await expect
      .poll(() => events.includes("close-complete") || inspect()?.recovery?.status === "failed", {
        timeout: 4000,
      })
      .toBe(true);
    expect(coordinator.waitForFinish, evidence()).toHaveBeenCalledExactlyOnceWith(
      90_000,
      "diagnosis-turn",
    );
    expect(coordinator.closeSession, evidence()).toHaveBeenCalledExactlyOnceWith("diagnosis-turn");
    expect(events, evidence()).toContain("close-complete");
    await expect
      .poll(() => backoffs.length >= 2 || inspect()?.recovery?.status === "failed", {
        timeout: 4000,
      })
      .toBe(true);
    expect(backoffs.length, evidence()).toBe(2);
    const secondRun = structuredClone(inspect());
    const secondBackoff = backoffs[1];
    const secondRecoveryId = secondBackoff.recoveryId;
    expect(secondBackoff.milliseconds, evidence()).toBe(1000);
    expect(secondBackoff.status, evidence()).toBe("pending");
    expect(secondBackoff.signal.aborted, evidence()).toBe(false);
    expect(secondRecoveryId, evidence()).toEqual(expect.any(String));
    expect(secondRecoveryId, evidence()).not.toBe(firstRecoveryId);
    expect(secondRun.recovery, evidence()).toMatchObject({
      id: secondRecoveryId,
      status: "diagnosing",
      nextRetryAt: secondBackoff.dueAt,
    });
    expect(secondRun.recovery?.diagnosisTurnId, evidence()).toBeUndefined();
    expect(secondRun.recovery?.diagnosisAdmissionPending, evidence()).toBeUndefined();
    expect(secondBackoff.dueAt, evidence()).toBe(Date.now() + 1000);
    expect(secondRun.recovery?.nextRetryAt, evidence()).toBe(secondBackoff.dueAt);
    const firstCloseComplete = events.indexOf("close-complete");
    const secondBackoffStart = events.findIndex((event) => event.startsWith("backoff-start:1000:"));
    expect(firstCloseComplete, evidence()).toBeGreaterThan(-1);
    expect(secondBackoffStart, evidence()).toBeGreaterThan(firstCloseComplete);
    expect(handle.startTurn, evidence()).toHaveBeenCalledTimes(1);
    expect(create, evidence()).toHaveBeenCalledTimes(1);
    advance(999);
    expect(coordinator.startTurn, evidence()).toHaveBeenCalledTimes(1);
    expect(handle.startTurn, evidence()).toHaveBeenCalledTimes(1);
    advance(1);
    await expect
      .poll(
        () =>
          coordinator.startTurn.mock.calls.length >= 2 || inspect()?.recovery?.status === "failed",
        {
          timeout: 4000,
        },
      )
      .toBe(true);
    expect(coordinator.startTurn, evidence()).toHaveBeenCalledTimes(2);
    expect(secondBackoff.status, evidence()).toBe("resolved");
    await expect
      .poll(() => backoffs.length >= 3 || inspect()?.recovery?.status === "failed", {
        timeout: 4000,
      })
      .toBe(true);
    expect(backoffs.length, evidence()).toBe(3);
    const diagnosisIds = coordinator.startTurn.mock.calls.map(
      ([prompt]) => /"id":"([^"]+)"/.exec(prompt)?.[1],
    );
    expect(diagnosisIds, evidence()).toHaveLength(2);
    expect(
      diagnosisIds.every((id) => typeof id === "string" && id.length > 0),
      evidence(),
    ).toBe(true);
    expect(new Set(diagnosisIds).size, evidence()).toBe(2);
    expect(diagnosisIds[0], evidence()).toBe(firstRecoveryId);
    expect(diagnosisIds[1], evidence()).toBe(secondRecoveryId);
    expect(coordinator.waitForFinish, evidence()).toHaveBeenCalledTimes(2);
    expect(coordinator.waitForFinish, evidence()).toHaveBeenNthCalledWith(
      2,
      90_000,
      "diagnosis-turn",
    );
    expect(coordinator.closeSession, evidence()).toHaveBeenCalledTimes(2);
    expect(coordinator.closeSession, evidence()).toHaveBeenNthCalledWith(2, "diagnosis-turn");
    const closes = events.reduce<number[]>((indices, event, index) => {
      if (event === "close-complete") indices.push(index);
      return indices;
    }, []);
    expect(closes, evidence()).toHaveLength(2);
    const secondDiagnosisEvent = events.indexOf(`diagnosis:${secondRecoveryId}`);
    expect(secondDiagnosisEvent, evidence()).toBeGreaterThan(closes[0]);
    expect(closes[1], evidence()).toBeGreaterThan(secondDiagnosisEvent);
    const thirdBackoffStart = events.findIndex((event) => event.startsWith("backoff-start:2000:"));
    expect(thirdBackoffStart, evidence()).toBeGreaterThan(closes[1]);
    const thirdRun = structuredClone(inspect());
    const thirdBackoff = backoffs[2];
    const thirdRecoveryId = thirdBackoff.recoveryId;
    expect(thirdBackoff.milliseconds, evidence()).toBe(2000);
    expect(thirdBackoff.status, evidence()).toBe("pending");
    expect(thirdBackoff.signal.aborted, evidence()).toBe(false);
    expect(thirdRecoveryId, evidence()).toEqual(expect.any(String));
    expect(new Set([firstRecoveryId, secondRecoveryId, thirdRecoveryId]).size, evidence()).toBe(3);
    expect(thirdRun.recovery, evidence()).toMatchObject({
      id: thirdRecoveryId,
      status: "diagnosing",
      nextRetryAt: thirdBackoff.dueAt,
    });
    expect((await store.load(runId))?.run.recovery).toMatchObject({
      id: thirdRecoveryId,
      latestError: "RetriableError: [resource_exhausted] Error",
      nextRetryAt: thirdBackoff.dueAt,
    });
    expect(thirdRun.recovery?.diagnosisTurnId, evidence()).toBeUndefined();
    expect(thirdRun.recovery?.diagnosisAdmissionPending, evidence()).toBeUndefined();
    expect(thirdBackoff.dueAt, evidence()).toBe(Date.now() + 2000);
    expect(thirdRun.recovery?.nextRetryAt, evidence()).toBe(thirdBackoff.dueAt);
    expect(handle.startTurn, evidence()).toHaveBeenCalledTimes(1);
    expect(create, evidence()).toHaveBeenCalledTimes(1);
    await runner.cancel(parent.id, runId);
    expect(inspect().status, evidence()).toBe("canceled");
    expect(thirdBackoff.signal.aborted, evidence()).toBe(true);
    expect(thirdBackoff.status, evidence()).toBe("aborted");
    expect(inspect().recovery?.nextRetryAt, evidence()).toBeUndefined();
    expect(events, evidence()).toContain("backoff-aborted:2000");
    advance(2001);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(backoffs.length, evidence()).toBe(3);
    expect(coordinator.startTurn, evidence()).toHaveBeenCalledTimes(2);
    expect(handle.startTurn, evidence()).toHaveBeenCalledTimes(1);
    expect(create, evidence()).toHaveBeenCalledTimes(1);
    expect(inspect().status, evidence()).toBe("canceled");
  } finally {
    try {
      await runner.dispose();
    } finally {
      for (const entry of backoffs) {
        entry.signal.removeEventListener("abort", entry.abort);
      }
      timers.mockRestore();
      clock.mockRestore();
    }
  }
});

// eslint-disable-next-line complexity
test("R21.1 创建阶段裸错与带前缀的 ACP 模型配置失败按尝试登记", async () => {
  // eslint-disable-next-line complexity
  const runInput = async (label: string, message: string) => {
    const realSetTimeout = globalThis.setTimeout;
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    interface TimerEntry {
      due: number;
      callback: () => void;
      handle: object;
    }
    const timers = new Map<number, TimerEntry>();
    const handlesToIds = new Map<object, number>();
    let nextTimerId = 0;
    const timeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation((callback, milliseconds, ...args) => {
        const id = ++nextTimerId;
        const handle = {
          unref() {
            return this;
          },
          ref() {
            return this;
          },
        };
        timers.set(id, {
          due: now + Math.max(0, Number(milliseconds ?? 0)),
          callback: () => {
            if (typeof callback === "function") callback(...args);
          },
          handle,
        });
        handlesToIds.set(handle, id);
        return handle as unknown as ReturnType<typeof setTimeout>;
      });
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation((handle) => {
      if (typeof handle !== "object" || handle === null) return;
      const id = handlesToIds.get(handle);
      if (id === undefined) return;
      timers.delete(id);
      handlesToIds.delete(handle);
    });
    const advanceTo = (target: number) => {
      now = Math.max(now, target);
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.due <= now)
          .sort((left, right) => left[1].due - right[1].due)[0];
        if (!due) break;
        const [id, timer] = due;
        timers.delete(id);
        handlesToIds.delete(timer.handle);
        timer.callback();
      }
    };
    const waitUntil = async (predicate: () => boolean | Promise<boolean>, attempts = 600) => {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (await predicate()) return true;
        await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
      }
      return false;
    };
    const events: string[] = [];
    const createCalls: Array<{
      member: string;
      idempotencyKey: string;
      config: unknown;
      outcome: "created" | "rejected";
      error?: string;
    }> = [];
    const startCalls: Array<{ role: "A" | "B"; member: string; key: string; round: number }> = [];
    const turns = new Map<
      string,
      { role: "A" | "B"; member: string; key: string; round: number; queries: number }
    >();
    const channel = { reads: 0, sets: 0, prompts: 0 };
    const reconcileCalls: Array<{
      branch: string;
      nodeKey: string;
      round: number;
      attempt: number;
      receipt: string;
      artifactVersionMatches: boolean;
    }> = [];
    let reconcileStep = 0;
    const adapter = {
      reconcileRound: async (entry: AcpRecoveryEntry) => {
        const step = reconcileStep++;
        if (step === 0) {
          reconcileCalls.push({
            branch: entry.branch,
            nodeKey: entry.nodeKey,
            round: entry.round,
            attempt: entry.attempt,
            receipt: "unknown",
            artifactVersionMatches: false,
          });
          return {
            receipt: "unknown" as const,
            artifactVersionMatches: false,
            sameSession: true,
            hasResult: false,
          };
        }
        if (step === 1) {
          reconcileCalls.push({
            branch: entry.branch,
            nodeKey: entry.nodeKey,
            round: entry.round,
            attempt: entry.attempt,
            receipt: "running",
            artifactVersionMatches: true,
          });
          return {
            receipt: "running" as const,
            artifactVersionMatches: true,
            sameSession: true,
            hasResult: false,
          };
        }
        reconcileCalls.push({
          branch: entry.branch,
          nodeKey: entry.nodeKey,
          round: entry.round,
          attempt: entry.attempt,
          receipt: "completed",
          artifactVersionMatches: false,
        });
        return {
          receipt: "completed" as const,
          artifactVersionMatches: false,
          sameSession: true,
          hasResult: true,
          result: "stale round 9 report",
        };
      },
      readConfig: async () => {
        channel.reads += 1;
        return { alive: true, config: { model: "gemini", thinking: "high" } };
      },
      setConfig: async () => {
        channel.sets += 1;
      },
      shortPrompt: async () => {
        channel.prompts += 1;
        return { complete: true, reply: "OK", model: "gemini", thinking: "high" };
      },
    };
    const releaseCreate10 = Promise.withResolvers<void>();
    let runner: Orchestration | undefined;
    try {
      const fixture = await retryFixture(
        undefined,
        async (root) =>
          new Orchestration(root, {
            now: () => Date.now(),
            random: () => 0,
            acpAdapter: async () => adapter,
          }),
      );
      runner = fixture.runner;
      const root = fixture.root;
      let runId = "";
      const makeHandle = (
        role: "A" | "B",
        model: string,
        thinking: string | undefined,
        member: string,
      ) => {
        const agent = {
          id: randomUUID(),
          cwd: root,
          provider: "codex",
          model,
          ...(thinking ? { thinkingOptionId: thinking } : {}),
          status: "idle",
          options: { sandbox_mode: "read-only", approval_policy: "never" },
          labels: {},
        } as unknown as PaseoAgent;
        const handle = {
          id: agent.id,
          refresh: async () => ({ agent }),
          startTurn: vi.fn(async (prompt: string) => {
            const match = /node loop:(\d+)\/(review-[ab])\./.exec(prompt);
            if (!match) throw new Error("Missing review node in synthetic prompt");
            const round = Number(match[1]);
            const key = `loop:${round}/${match[2]}`;
            const turnId = randomUUID();
            turns.set(turnId, { role, member, key, round, queries: 0 });
            startCalls.push({ role, member, key, round });
            events.push(`start:${member}:${key}`);
            return turnId;
          }),
          timeline: { refetch: async () => ({ entries: [] }) },
          waitForFinish: vi.fn(async (_timeout: number, turnId: string) => {
            const info = turns.get(turnId);
            if (!info) throw new Error("Unknown synthetic turn: " + turnId);
            info.queries += 1;
            if (role === "A") {
              if (info.round === 9 && info.queries === 1) {
                events.push(`network-drop:${info.key}`);
                throw new Error("network disconnected");
              }
              await fixture.store.write(runId, "a.md", `A round ${info.round} ${turnId}`);
              events.push(`write:a.md:${info.key}`);
              return { status: "idle", lastMessage: `A round ${info.round} done` };
            }
            await fixture.store.write(runId, "b.md", `B round ${info.round} ${turnId}`);
            await fixture.store.write(runId, "stop.txt", info.round >= 10 ? "yes" : "no");
            events.push(`write:b.md:${info.key}`);
            return { status: "idle", lastMessage: `B round ${info.round} done` };
          }),
          closeSession: vi.fn(async () => {}),
        };
        fixture.workers.set(handle.id, handle as unknown as typeof fixture.handle);
        return handle;
      };
      const createSpy = vi.fn(
        async (request: {
          idempotencyKey?: string;
          config?: unknown;
          labels?: Record<string, string>;
        }) => {
          const member = request.labels?.["agent-orchestration/member"] ?? "";
          const idempotencyKey = request.idempotencyKey ?? "";
          const record: {
            member: string;
            idempotencyKey: string;
            config: unknown;
            outcome: "created" | "rejected";
            error?: string;
          } = { member, idempotencyKey, config: request.config, outcome: "created" };
          createCalls.push(record);
          events.push(`create:${member}`);
          if (member === "agent-a" && idempotencyKey === `orchestration:${runId}:worker:agent-a`) {
            return makeHandle("A", "test", undefined, member);
          }
          const match = /^loop:(\d+)\/create-b$/.exec(member);
          if (match && idempotencyKey === `orchestration:${runId}:worker:${member}`) {
            const round = Number(match[1]);
            if (round === 10) {
              await releaseCreate10.promise;
              record.outcome = "rejected";
              record.error = message;
              events.push(`reject-create:${member}`);
              throw new Error(message);
            }
            return makeHandle("B", "gemini", "high", member);
          }
          record.outcome = "rejected";
          record.error = "Unexpected create " + member;
          throw new Error("Unexpected Agent create request: " + member + " " + idempotencyKey);
        },
      );
      Object.assign(fixture.paseo.providers, {
        listModels: vi.fn(async () => ({
          models: [{ id: "test" }, { id: "gemini", thinkingOptions: [{ id: "high" }] }],
        })),
      });
      Object.assign(fixture.paseo.agents, { create: createSpy });
      fixture.nodes.splice(
        0,
        fixture.nodes.length,
        { kind: "create-agent", id: "agent-a", label: "Agent A", access: "read-only" },
        {
          kind: "loop",
          id: "loop",
          label: "Loop",
          maxIterations: 10,
          until: { file: "stop.txt", equals: "yes" },
          body: [
            {
              kind: "parallel",
              id: "reviews",
              label: "Reviews",
              branches: [
                [
                  {
                    kind: "agent-turn",
                    id: "review-a",
                    label: "Review A",
                    agent: "agent-a",
                    prompt: "Review A",
                    outputs: ["a.md"],
                  },
                ],
                [
                  {
                    kind: "create-agent",
                    id: "create-b",
                    label: "Agent B",
                    access: "read-only",
                    model: "gemini",
                    thinking: "high",
                  },
                  {
                    kind: "agent-turn",
                    id: "review-b",
                    label: "Review B",
                    agent: "create-b",
                    prompt: "Review B",
                    outputs: ["b.md", "stop.txt"],
                  },
                ],
              ],
            },
          ],
          onLimit: [],
        },
      );
      const script = workflowSource({ version: 1, nodes: fixture.nodes });
      await fixture.runner.launch(
        fixture.parent.id,
        { mode: "workflow", request: `Parallel ACP create ${label}`, script, forceReview: true },
        fixture.paseo,
      );
      const review = fixture.inspect();
      if (!review) throw new Error("Workflow review was not created.");
      const reviewStatus = review.status;
      const approvalDigest = review.digest;
      runId = review.id;
      const preApprovalCreates = createCalls.length;
      const preApprovalStarts = startCalls.length;
      await fixture.runner.approve(fixture.parent.id, runId, review.digest, {
        autoRetry: true,
        autoOptimize: false,
      });
      await waitUntil(() => {
        const current = fixture.inspect();
        const step = current?.execution?.find((entry) => entry.key === "loop:10/review-a");
        return (
          step?.status === "done" || current?.status === "failed" || current?.status === "canceled"
        );
      }, 800);
      const reachedRound10A =
        fixture.inspect()?.execution?.find((entry) => entry.key === "loop:10/review-a")?.status ===
        "done";
      releaseCreate10.resolve();
      const terminal = await waitUntil(async () => {
        const live = fixture.inspect();
        const saved = (await fixture.store.load(runId))?.run;
        return (
          live?.status === "failed" &&
          saved?.status === "failed" &&
          live?.execution?.some(
            (step) => step.key === "loop:10/create-b" && step.status === "failed",
          ) === true &&
          saved?.execution?.some(
            (step) => step.key === "loop:10/create-b" && step.status === "failed",
          ) === true
        );
      }, 800);
      const live = structuredClone(fixture.inspect());
      const saved = structuredClone((await fixture.store.load(runId))?.run ?? null);
      const stopText = await fixture.store.read(runId, "stop.txt").catch(() => "");
      const readyTurns = [...turns.values()];
      const round9Turn = readyTurns.find((turn) => turn.key === "loop:9/review-a");
      const isTarget = (entry: {
        runId?: string;
        nodeKey?: string;
        branch?: string;
        round?: number;
        attempt?: number;
      }) =>
        entry.runId === runId &&
        entry.nodeKey === "loop:10/create-b" &&
        entry.branch === "loop:10/create-b" &&
        entry.round === 10 &&
        entry.attempt === 1;
      const targetEntry = (candidate: Run | null) =>
        (candidate?.acpRecovery?.entries ?? []).find(isTarget);
      let reconcileReached = false;
      const reconcileResults: Array<{
        receipt: string;
        persisted: boolean;
        lastError?: string;
        nextRetryAt?: number;
      }> = [];
      if (targetEntry(live)) {
        reconcileReached = true;
        for (let index = 0; index < 3; index++) {
          const entry = targetEntry(fixture.inspect());
          const nextRetryAt = entry?.nextRetryAt;
          if (entry?.status !== "waiting" || typeof nextRetryAt !== "number") {
            reconcileResults.push({
              receipt: reconcileCalls[index]?.receipt ?? "missing",
              persisted: false,
            });
            break;
          }
          advanceTo(nextRetryAt);
          const expected = [
            "unknown-receipt-query-only",
            "still-running",
            "completed-artifact-version-mismatch",
          ][index];
          const persisted = await waitUntil(async () => {
            if (reconcileCalls.length < index + 1) return false;
            const savedNow = (await fixture.store.load(runId))?.run;
            const savedEntry = targetEntry(savedNow ?? null);
            return savedEntry?.status === "waiting" && savedEntry.lastError === expected;
          }, 500);
          const savedNow = (await fixture.store.load(runId))?.run ?? null;
          const savedEntry = targetEntry(savedNow);
          reconcileResults.push({
            receipt: reconcileCalls[index]?.receipt ?? "missing",
            persisted,
            lastError: savedEntry?.lastError,
            nextRetryAt: savedEntry?.nextRetryAt,
          });
        }
      }
      const createsAfterReconcile = createCalls.length;
      const startsAfterReconcile = startCalls.length;
      await new Promise<void>((resolve) => realSetTimeout(resolve, 20));
      const liveAfter = structuredClone(fixture.inspect());
      const savedAfter = structuredClone((await fixture.store.load(runId))?.run ?? null);
      return {
        label,
        message,
        preApprovalCreates,
        preApprovalStarts,
        reviewStatus,
        approvalDigest,
        runId,
        reachedRound10A,
        terminal,
        live,
        saved,
        createCalls,
        startCalls,
        round9Queries: round9Turn?.queries ?? 0,
        stopText,
        reconcileCalls,
        channel,
        reconcileReached,
        reconcileResults,
        createsAfterReconcile,
        startsAfterReconcile,
        liveAfter,
        savedAfter,
        observations: [
          live.acpRecovery?.entries?.length ?? 0,
          saved?.acpRecovery?.entries?.length ?? 0,
          liveAfter.acpRecovery?.entries?.length ?? 0,
          savedAfter?.acpRecovery?.entries?.length ?? 0,
        ],
      };
    } finally {
      releaseCreate10.resolve();
      try {
        await runner?.dispose();
      } finally {
        timers.clear();
        handlesToIds.clear();
        timeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
        clock.mockRestore();
      }
    }
  };
  const results = [
    await runInput("bare", "ACP session does not expose model configuration"),
    await runInput("prefixed", ACP_MODEL_CONFIG_ERROR),
  ];
  const summarize = () =>
    JSON.stringify(
      results.map((sample) => {
        const final = sample.savedAfter ?? sample.saved;
        return {
          label: sample.label,
          message: sample.message,
          preApprovalCreates: sample.preApprovalCreates,
          preApprovalStarts: sample.preApprovalStarts,
          reachedRound10A: sample.reachedRound10A,
          terminal: sample.terminal,
          status: final?.status,
          savedStatus: sample.saved?.status,
          error: final?.error,
          failed: final?.execution
            ?.filter((step) => step.status === "failed")
            .map((step) => ({ key: step.key, kind: step.kind, error: step.error })),
          entries: final?.acpRecovery?.entries ?? [],
          entriesTerminal: sample.saved?.acpRecovery?.entries ?? [],
          creates: sample.createCalls.map(({ member, idempotencyKey, outcome, error }) => ({
            member,
            idempotencyKey,
            outcome,
            error,
          })),
          starts: sample.startCalls.length,
          round9Queries: sample.round9Queries,
          stopText: sample.stopText,
          reconcileCalls: sample.reconcileCalls,
          reconcileReached: sample.reconcileReached,
          reconcileResults: sample.reconcileResults,
          channel: sample.channel,
          createsAfterReconcile: sample.createsAfterReconcile,
          startsAfterReconcile: sample.startsAfterReconcile,
          observations: sample.observations,
        };
      }),
    );
  for (const sample of results) {
    const evidence = () => summarize();
    expect(sample.reviewStatus, evidence()).toBe("approval");
    expect(sample.preApprovalCreates, evidence()).toBe(0);
    expect(sample.preApprovalStarts, evidence()).toBe(0);
    expect(sample.reachedRound10A, evidence()).toBe(true);
    expect(sample.terminal, evidence()).toBe(true);
    expect(sample.saved, evidence()).not.toBeNull();
    const saved = sample.saved!;
    expect(saved.status, evidence()).toBe("failed");
    expect(sample.live.status, evidence()).toBe("failed");
    expect(saved.digest, evidence()).toBe(sample.approvalDigest);
    expect(saved.autoRetry, evidence()).toBe("enabled");
    expect(findWorkflowNode(saved.definition!.nodes, "create-b"), evidence()).toMatchObject({
      kind: "create-agent",
      access: "read-only",
      model: "gemini",
      thinking: "high",
    });
    for (let round = 1; round <= 9; round++) {
      expect(
        saved.execution?.find((step) => step.key === `loop:${round}/review-a`),
        evidence(),
      ).toMatchObject({ status: "done", attempt: 1, result: `A round ${round} done` });
      expect(
        saved.execution?.find((step) => step.key === `loop:${round}/review-b`),
        evidence(),
      ).toMatchObject({ status: "done", attempt: 1, result: `B round ${round} done` });
    }
    expect(
      saved.execution?.find((step) => step.key === "loop:10/review-a"),
      evidence(),
    ).toMatchObject({ status: "done", attempt: 1, result: "A round 10 done" });
    expect(
      saved.execution?.some((step) => step.key === "loop:10/review-b"),
      evidence(),
    ).toBe(false);
    expect(sample.round9Queries, evidence()).toBe(2);
    expect(
      sample.startCalls.filter((call) => call.key === "loop:9/review-a"),
      evidence(),
    ).toHaveLength(1);
    expect(
      sample.startCalls.filter((call) => call.key === "loop:10/review-a"),
      evidence(),
    ).toHaveLength(1);
    const createsByMember = (member: string) =>
      sample.createCalls.filter((call) => call.member === member);
    expect(createsByMember("agent-a"), evidence()).toHaveLength(1);
    expect(createsByMember("agent-a")[0]?.outcome, evidence()).toBe("created");
    for (let round = 1; round <= 9; round++) {
      const created = createsByMember(`loop:${round}/create-b`);
      expect(created, evidence()).toHaveLength(1);
      expect(created[0]?.outcome, evidence()).toBe("created");
    }
    const failedCreate = createsByMember("loop:10/create-b");
    expect(failedCreate, evidence()).toHaveLength(1);
    expect(failedCreate[0], evidence()).toMatchObject({
      member: "loop:10/create-b",
      idempotencyKey: `orchestration:${sample.runId}:worker:loop:10/create-b`,
      outcome: "rejected",
      error: sample.message,
    });
    expect(failedCreate[0]?.config, evidence()).toMatchObject({
      provider: "codex/gemini",
      thinkingOptionId: "high",
      options: { sandbox_mode: "read-only", approval_policy: "never" },
    });
    expect(
      saved.execution?.find((step) => step.key === "loop:10/create-b"),
      evidence(),
    ).toMatchObject({ kind: "create-agent", status: "failed", error: sample.message });
    const parallelStep = saved.execution?.find((step) => step.key === "loop:10/reviews");
    expect(parallelStep, evidence()).toMatchObject({ kind: "parallel", status: "failed" });
    expect(parallelStep?.error, evidence()).toContain(sample.message);
    const loopStep = saved.execution?.find((step) => step.key === "loop");
    expect(loopStep, evidence()).toMatchObject({ kind: "loop", status: "failed" });
    expect(loopStep?.error, evidence()).toContain(sample.message);
    expect(saved.error, evidence()).toContain(sample.message);
    expect(sample.stopText, evidence()).toBe("no");
    const isTarget = (entry: {
      runId?: string;
      nodeKey?: string;
      branch?: string;
      round?: number;
      attempt?: number;
    }) =>
      entry.runId === sample.runId &&
      entry.nodeKey === "loop:10/create-b" &&
      entry.branch === "loop:10/create-b" &&
      entry.round === 10 &&
      entry.attempt === 1;
    const entriesLive = sample.live.acpRecovery?.entries ?? [];
    const entriesSaved = saved.acpRecovery?.entries ?? [];
    expect(entriesLive.filter(isTarget), evidence()).toHaveLength(1);
    expect(entriesSaved.filter(isTarget), evidence()).toHaveLength(1);
    expect(entriesLive, evidence()).toHaveLength(1);
    expect(entriesSaved, evidence()).toHaveLength(1);
    expect(
      entriesSaved.map((entry) => entry.branch),
      evidence(),
    ).toEqual(["loop:10/create-b"]);
    const entry = entriesSaved.find(isTarget);
    expect(entry, evidence()).toMatchObject({
      runId: sample.runId,
      nodeKey: "loop:10/create-b",
      branch: "loop:10/create-b",
      round: 10,
      attempt: 1,
      model: "gemini",
      thinking: "high",
      cause: "model-configuration",
      status: "waiting",
    });
    expect(entry?.sessionId, evidence()).toBeUndefined();
    expect(entry?.provider, evidence()).toBe("codex");
    expect(typeof entry?.nextRetryAt, evidence()).toBe("number");
    expect(sample.reconcileReached, evidence()).toBe(true);
    expect(sample.reconcileCalls, evidence()).toHaveLength(3);
    expect(
      sample.reconcileCalls.map((call) => call.receipt),
      evidence(),
    ).toEqual(["unknown", "running", "completed"]);
    expect(
      sample.reconcileCalls.every(
        (call) =>
          call.branch === "loop:10/create-b" &&
          call.nodeKey === "loop:10/create-b" &&
          call.round === 10 &&
          call.attempt === 1,
      ),
      evidence(),
    ).toBe(true);
    expect(sample.reconcileResults, evidence()).toHaveLength(3);
    expect(
      sample.reconcileResults.every((item) => item.persisted),
      evidence(),
    ).toBe(true);
    expect(
      sample.reconcileResults.map((item) => item.lastError),
      evidence(),
    ).toEqual([
      "unknown-receipt-query-only",
      "still-running",
      "completed-artifact-version-mismatch",
    ]);
    expect(sample.channel, evidence()).toEqual({ reads: 0, sets: 0, prompts: 0 });
    expect(sample.createsAfterReconcile, evidence()).toBe(sample.createCalls.length);
    expect(sample.startsAfterReconcile, evidence()).toBe(sample.startCalls.length);
    expect(sample.observations, evidence()).toEqual([1, 1, 1, 1]);
    const after = sample.savedAfter;
    expect(after, evidence()).not.toBeNull();
    const afterRun = after!;
    expect(afterRun.status, evidence()).toBe("failed");
    expect(sample.liveAfter.status, evidence()).toBe("failed");
    expect(afterRun.digest, evidence()).toBe(sample.approvalDigest);
    expect(afterRun.autoRetry, evidence()).toBe("enabled");
    expect(findWorkflowNode(afterRun.definition!.nodes, "create-b"), evidence()).toMatchObject({
      kind: "create-agent",
      access: "read-only",
      model: "gemini",
      thinking: "high",
    });
    const afterEntries = afterRun.acpRecovery?.entries ?? [];
    expect(afterEntries.filter(isTarget), evidence()).toHaveLength(1);
    expect(afterEntries, evidence()).toHaveLength(1);
    const afterEntry = afterEntries.find(isTarget);
    expect(afterEntry, evidence()).toMatchObject({
      status: "waiting",
      lastError: "completed-artifact-version-mismatch",
      model: "gemini",
      thinking: "high",
      cause: "model-configuration",
      round: 10,
      attempt: 1,
    });
    expect(afterEntry?.reusedResult, evidence()).toBeUndefined();
    expect(afterEntry?.previousSessionId, evidence()).toBeUndefined();
    expect(afterEntry?.rebuiltSessionId, evidence()).toBeUndefined();
    expect(
      afterRun.execution?.find((step) => step.key === "loop:9/review-a"),
      evidence(),
    ).toMatchObject({ status: "done", attempt: 1, result: "A round 9 done" });
    expect(
      afterRun.execution?.find((step) => step.key === "loop:10/review-a"),
      evidence(),
    ).toMatchObject({ status: "done", attempt: 1, result: "A round 10 done" });
    expect(
      afterRun.execution?.some((step) => step.key === "loop:10/review-b"),
      evidence(),
    ).toBe(false);
  }
});

test("R26.2-W2 诊断失败同表只重试临时故障且不重复派工", { timeout: 60000 }, async () => {
  const wait = vi.mocked(delay);
  try {
    for (const { error, policy } of retryFailures) {
      const { runner, coordinator, handle, launch, inspect } = await retryFixture();
      const failure = Object.assign(new Error(error.message), error);
      coordinator.waitForFinish
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(new Error("permission denied"));
      wait.mockResolvedValue(undefined);
      try {
        await launch({ autoRetry: true, autoOptimize: false });
        await expect.poll(() => inspect().recovery?.status).toBe("failed");
        expect(coordinator.startTurn, error.message).toHaveBeenCalledTimes(
          policy === "stop" ? 1 : 2,
        );
        expect(handle.startTurn).toHaveBeenCalledTimes(1);
        expect(inspect().recovery?.error).toBe(
          policy === "stop" ? error.message : "permission denied",
        );
      } finally {
        await runner.dispose();
      }
    }
  } finally {
    wait.mockRestore();
  }
});

test("R25.2-W2 草稿冲突重读保留用户修改且审批前不派工", async () => {
  const { runner, create, handle, parent, paseo } = await retryFixture();
  const { task, definition } = workflowExample();
  const script = workflowSource(definition);
  try {
    await runner.submitAgentWorkflow(parent.id, { task, script }, paseo);
    const { base } = runner.workflowDraft(parent.id);
    definition.nodes[0].label = "Edited by user";
    await runner.revise(parent.id, base.runId, base.digest, workflowSource(definition));
    await expect(
      runner.submitAgentWorkflow(parent.id, { task, script, base }, paseo),
    ).rejects.toThrow("workflow_get_draft");
    const latest = runner.workflowDraft(parent.id);
    const edited = structuredClone(latest.definition!);
    edited.nodes[1].label = "Review again";
    await runner.submitAgentWorkflow(
      parent.id,
      { task, script: workflowSource(edited), base: latest.base },
      paseo,
    );
    const draft = runner.workflowDraft(parent.id);
    expect(draft.definition?.nodes[0]).toMatchObject({
      id: "reviewer",
      label: "Edited by user",
      access: "read-only",
    });
    expect(draft.definition?.nodes[1]).toMatchObject({
      id: "review",
      label: "Review again",
      agent: "reviewer",
      outputs: ["review.md"],
    });
    expect(draft.status).toBe("approval");
    expect(create).not.toHaveBeenCalled();
    expect(handle.startTurn).not.toHaveBeenCalled();
  } finally {
    await runner.dispose();
  }
});

test("R25.3-W1 查询与交接只允许当前尝试的声明文件", async () => {
  const { runner, parent, handle, launch, store, create } = await retryFixture();
  const reply = Promise.withResolvers<{ status: string; lastMessage: string }>();
  handle.startTurn.mockResolvedValue("current");
  handle.waitForFinish.mockReturnValue(reply.promise);
  try {
    const id = await launch({ autoRetry: false });
    await vi.waitFor(() => expect(handle.waitForFinish).toHaveBeenCalledTimes(1));
    expect(runner.workflowDraft(parent.id).base.runId).toBe(id);
    expect(runner.inspect(parent.id)?.id).toBe(id);
    await expect(
      runner.writeArtifact(handle.id, "kept.md", "stale", { turnId: "old" }),
    ).rejects.toThrow();
    await expect(store.read(id, "kept.md")).rejects.toThrow();
    await runner.writeArtifact(handle.id, "kept.md", "confirmed", { turnId: "current" });
    await runner.writeArtifact(handle.id, "missing.md", "ready", { turnId: "current" });
    reply.resolve({ status: "idle", lastMessage: "Finished" });
    await vi.waitFor(() => expect(runner.inspect(parent.id)?.status).toBe("done"));
    expect(await store.read(id, "kept.md")).toBe("confirmed");
    expect(create).toHaveBeenCalledTimes(1);
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
  } finally {
    reply.resolve({ status: "idle", lastMessage: "Finished" });
    await runner.dispose();
  }
});

test("R26.2-W3 确认失败时旧事件与嵌套永久错误均阻止重派", async () => {
  for (const failure of [
    "429 insufficient_quota",
    {
      message: "RetriableError: [unavailable]",
      cause: { code: "UND_ERR_SOCKET", cause: { message: "permission denied" } },
    },
  ]) {
    const { runner, handle, launch, coordinator, inspect } = await retryFixture();
    handle.waitForFinish.mockImplementation(async (_, turnId) => {
      await runner.parentTurnEnded(handle.id, turnId, failure);
      return {
        status: "error",
        lastMessage: null,
        error: typeof failure === "string" ? failure : failure.message,
      };
    });
    try {
      await launch({ autoRetry: true });
      await vi.waitFor(() => expect(inspect().status).toBe("failed"));
      expect(inspect().recovery).toBeUndefined();
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
      expect(coordinator.startTurn).not.toHaveBeenCalled();
    } finally {
      await runner.dispose();
    }
  }
});

test("R26.3-W2 已完成工作和待审批分支重连后不重放，未知回执只查原轮", async () => {
  const { runner, parent, store, paseo, root, nodes, handle, create, launch, coordinator } =
    await retryFixture();
  nodes.push(approvalStep);
  handle.waitForFinish.mockImplementation(async (_, turnId) => {
    await runner.writeArtifact(handle.id, "kept.md", "confirmed", { turnId });
    await runner.writeArtifact(handle.id, "missing.md", "complete", { turnId });
    return { status: "idle", lastMessage: "Finished" };
  });
  const resumed = new Orchestration(root);
  try {
    const id = await launch({ autoRetry: true });
    await vi.waitFor(async () =>
      expect(
        (await store.load(id))?.run.execution?.find((step) => step.key === "ask")?.status,
      ).toBe("waiting"),
    );
    await runner.dispose();
    await resumed.restore(paseo);
    await vi.waitFor(() =>
      expect(
        resumed.inspect(parent.id)?.execution?.find((step) => step.key === "ask")?.status,
      ).toBe("waiting"),
    );
    expect(await store.read(id, "kept.md")).toBe("confirmed");
    expect(create).toHaveBeenCalledTimes(1);
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
    expect(coordinator.startTurn).not.toHaveBeenCalled();
    await expect(store.read(id, "answer.json")).rejects.toThrow();
  } finally {
    await runner.dispose();
    await resumed.dispose();
  }
  const unknown = await retryFixture();
  unknown.handle.waitForFinish.mockRejectedValue(new Error("network disconnected"));
  try {
    const id = await unknown.launch({ autoRetry: true });
    await vi.waitFor(async () => expect((await unknown.store.load(id))?.run.status).toBe("failed"));
    expect(
      unknown.inspect().execution?.find((step) => step.key === "work")?.reconcile?.status,
    ).toBe("unknown");
    expect(unknown.handle.startTurn).toHaveBeenCalledTimes(1);
    expect(unknown.handle.waitForFinish).toHaveBeenCalledTimes(2);
    expect(unknown.coordinator.startTurn).not.toHaveBeenCalled();
  } finally {
    await unknown.runner.dispose();
  }
});

test("R26.4-W2 本地错误与配额冲突不重试诊断，超时中取消不派工", async () => {
  const wait = vi.mocked(delay);
  wait.mockResolvedValue(undefined);
  try {
    for (const message of [
      "git fetch: unexpected EOF",
      "SyntaxError: Unexpected end of JSON input",
      "429 insufficient_quota",
    ]) {
      const { runner, launch, coordinator, handle, inspect } = await retryFixture();
      coordinator.waitForFinish.mockRejectedValueOnce(new Error(message));
      try {
        await launch({ autoRetry: true });
        await vi.waitFor(() => expect(inspect().recovery?.status).toBe("failed"));
        expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
        expect(handle.startTurn).toHaveBeenCalledTimes(1);
      } finally {
        await runner.dispose();
      }
    }
    const { runner, launch, coordinator, handle, parent, inspect } = await retryFixture();
    const pending = Promise.withResolvers<never>();
    coordinator.waitForFinish.mockReturnValueOnce(pending.promise);
    try {
      const id = await launch({ autoRetry: true });
      await vi.waitFor(() => expect(coordinator.waitForFinish).toHaveBeenCalledTimes(1));
      await runner.cancel(parent.id, id);
      pending.reject(new Error("socket timeout"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(inspect().status).toBe("canceled");
      expect(coordinator.startTurn).toHaveBeenCalledTimes(1);
      expect(handle.startTurn).toHaveBeenCalledTimes(1);
    } finally {
      await runner.dispose();
    }
  } finally {
    wait.mockRestore();
  }
});

test("R20.2-W2 混合申请保留第四项未知回执且依赖它时整批等待", async () => {
  const items = Array.from({ length: 21 }, (_, i) => ({
    id: i < 4 ? "browser-" + (i + 1) : "targeted-" + (i - 3),
    kind: i === 3 ? ("choice" as const) : ("operation" as const),
    operation: i < 4 ? "browser-test" : "isolated-test",
    summary: i === 3 ? "Exit receipt unknown" : "Synthetic check",
    count: 1,
  }));
  const request = {
    id: "mixed",
    runId: randomUUID(),
    node: "approve",
    nodeInstance: "approve:1",
    materialVersion: "v1",
    createdAt: 1,
    items,
  };
  const state = {
    grant: {
      enabled: true,
      operations: ["browser-test", "isolated-test"],
      files: [],
      environments: ["isolated"],
      maxUses: 1,
      used: 0,
      version: 1,
      source: "user" as const,
      updatedAt: 1,
    },
    decisions: [],
    pending: [],
  };
  const model = vi.fn(async ({ authorizedItemIds }: { authorizedItemIds: string[] }) => ({
    requestId: request.id,
    materialVersion: "v1",
    decision: "approve" as const,
    itemIds: authorizedItemIds,
    rationale: "Within grant",
    model: "fake",
  }));
  const options = { state, request, model, signal: new AbortController().signal, now: 2 };
  const split = await evaluateAutoApproval(options);
  expect(split.decision?.approvedItemIds).toHaveLength(20);
  expect(split.decision?.manualItemIds).toEqual(["browser-4"]);
  expect(split.decision?.receipt).toBeUndefined();
  expect(split.state.grant?.used).toBe(0);
  const dependent = structuredClone(items);
  Object.assign(dependent[4], { dependsOn: ["browser-4"] });
  const held = await evaluateAutoApproval({
    ...options,
    request: { ...request, items: dependent },
  });
  expect(held.decision).toBeUndefined();
  expect(held.state.pending[0].items).toHaveLength(21);
  expect(model).toHaveBeenCalledTimes(1);
  const forged = await evaluateAutoApproval({
    ...options,
    model: async () => ({
      requestId: request.id,
      materialVersion: request.materialVersion,
      decision: "approve",
      itemIds: items.map((item) => item.id),
      rationale: "Approve all",
      model: "fake",
    }),
  });
  expect(forged.decision).toMatchObject({
    outcome: "invalid",
    approvedItemIds: [],
    manualItemIds: items.map((item) => item.id),
  });
  expect(forged.state.grant?.used).toBe(0);
  const stale = submitAutoApproval(split.state, {
    requestId: request.id,
    nodeInstance: request.nodeInstance,
    materialVersion: "v2",
    now: 3,
  });
  expect(stale.approved).toBe(false);
  expect(stale.state.grant?.used).toBe(0);
  expect(stale.state.decisions[0].receipt).toBeUndefined();
});

test("R20 mixed grant resolves only independent items with a matching receipt", async () => {
  const runId = randomUUID();
  const operationId = "browser-4";
  const executionId = randomUUID();
  const receipt = {
    runId,
    operationId,
    executionId,
    materialVersion: "v1",
    ended: true,
    exitCode: 0,
  };
  const cases = [
    ["complete", receipt],
    ["wrong execution", { ...receipt, executionId: randomUUID() }],
    ["wrong operation", { ...receipt, operationId: "browser-3" }],
    ["wrong run", { ...receipt, runId: randomUUID() }],
    ["stale", { ...receipt, materialVersion: "v0" }],
    ["unknown", { ...receipt, ended: false, exitCode: null }],
    ["missing", { ...receipt, exitCode: null }],
    ["dependent", { ...receipt, ended: false, exitCode: null }],
    ["exhausted", { ...receipt, exitCode: null }],
  ] as const;
  for (const [variant, record] of cases) {
    const items = Array.from({ length: 21 }, (_, i) => ({
      id: i < 4 ? "browser-" + (i + 1) : "targeted-" + (i - 3),
      kind: "operation" as const,
      operation: i < 4 ? "browser-test" : "isolated-test",
      environment: "isolated",
      count: 1,
      summary: "Synthetic check",
      ...(i === 4 && variant === "dependent" ? { dependsOn: [operationId] } : {}),
    }));
    const request = {
      id: "mixed",
      runId,
      node: "approve",
      nodeInstance: "approve:1",
      materialVersion: "v1",
      createdAt: 1,
      items,
    };
    const grant = {
      enabled: true,
      source: "user" as const,
      operations: ["browser-test", "isolated-test"],
      files: [],
      environments: ["isolated"],
      used: variant === "exhausted" ? 1 : 0,
      maxUses: 1,
      version: 1,
      updatedAt: 1,
    };
    const root = await directory();
    const store = new WorkflowStore(root);
    const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
    const environment = {
      host: "isolated",
      cwd: root,
      toolchain: "fake",
      compileSource: "fixture",
    };
    const definition: WorkflowDefinition = {
      version: 1,
      nodes: [
        {
          kind: "approval",
          id: "approve",
          label: "Verify",
          question: "Confirm checks?",
          output: "approval.json",
        },
      ],
    };
    const script = workflowSource(definition);
    const run: Run = {
      id: runId,
      mode: "workflow",
      request: "Repeat one check",
      status: "running",
      startedAt: 1,
      members: [],
      posts: [],
      args: { autoApprovalRequest: request },
      definition,
      script,
      digest: scriptDigest(script),
      execution: [],
      autoApproval: { grant, decisions: [], pending: [] },
      verificationContext: {
        runId,
        nodeId: operationId,
        nodeKey: operationId,
        sourceVersion: "v1",
        round: 1,
        environment,
      },
      verifications: [
        {
          executionId: record.executionId,
          runId: record.runId,
          nodeId: record.operationId,
          nodeKey: record.operationId,
          sourceVersion: record.materialVersion,
          round: 1,
          environment,
          startedAt: 1,
          status: record.ended ? "passed" : "unknown",
          finishedAt: record.ended ? 2 : undefined,
          report:
            record.exitCode === 0
              ? { executionId, path: "synthetic.json", status: "passed" }
              : undefined,
        },
      ],
    };
    await saveBoundWorkflow(store, parent, run);
    const model = vi.fn(
      async ({
        request: current,
        authorizedItemIds,
      }: {
        request: { id: string; materialVersion: string };
        authorizedItemIds: string[];
      }) => ({
        requestId: current.id,
        materialVersion: current.materialVersion,
        decision: "approve" as const,
        itemIds: authorizedItemIds,
        rationale: "bounded",
        model: "fake",
      }),
    );
    const create = vi.fn();
    const paseo = {
      agents: { create, ref: () => ({ refresh: async () => ({ agent: parent }) }) },
    } as unknown as PaseoApi;
    const runner = new Orchestration(root, { approvalModel: model });
    try {
      await runner.restore(paseo);
      await vi.waitFor(() => {
        const current = runner.inspect(parent.id)?.autoApproval;
        expect((current?.pending.length ?? 0) + (current?.decisions.length ?? 0)).toBeGreaterThan(
          0,
        );
      });
      const state = runner.inspect(parent.id)!.autoApproval!;
      const decision = state.decisions[0];
      const allowed = decision?.approvedItemIds ?? [];
      console.info(
        "R20 mixed",
        JSON.stringify({
          variant,
          record,
          allowed,
          manual: decision?.manualItemIds,
          receipt: decision?.receipt,
        }),
      );
      expect(create).not.toHaveBeenCalled();
      expect((await store.load(runId))?.run.verifications).toEqual(run.verifications);
      if (variant === "dependent" || variant === "exhausted") {
        expect.soft(allowed, variant).toEqual([]);
        expect.soft(model, variant).not.toHaveBeenCalled();
      } else {
        expect
          .soft(allowed, variant)
          .toEqual(
            items
              .filter((item) => item.id !== operationId || variant === "missing")
              .map((item) => item.id),
          );
        if (variant !== "missing" && variant !== "complete")
          expect.soft(decision?.manualItemIds, variant).toContain(operationId);
        if (variant === "complete")
          expect.soft(decision?.manualItemIds, variant).not.toContain(operationId);
      }
      const checkPending = () => {
        const current = runner.inspect(parent.id);
        expect.soft(state.grant?.used, variant).toBe(grant.used);
        expect
          .soft(current?.execution?.find((step) => step.nodeId === "approve")?.status, variant)
          .toBe("waiting");
        expect.soft(decision?.receipt, variant).toBeUndefined();
      };
      if (!["missing", "complete"].includes(variant)) checkPending();
    } finally {
      await runner.dispose();
    }
  }
});

async function recordWorkflowCheckpoint(label: string, data: object) {
  const json = JSON.stringify(data);
  if (process.env.PASEO_WORKFLOW_EXECUTION_ID && process.env.TMPDIR) {
    const checkpointDir = await mkdtemp(path.join(tmpdir(), "workflow-checkpoint-"));
    const file = path.join(checkpointDir, label + ".json");
    writeFileSync(file, json, { flag: "wx" });
    expect(readFileSync(file, "utf8")).toBe(json);
    console.info(label, file, json);
  } else console.info(label, json);
}

test("R20 changed material before consumption preserves quota and pending state", async () => {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const requestItems = [
    ...Array.from({ length: 4 }, (_, index) => ({
      id: `browser-${index + 1}`,
      kind: "operation" as const,
      operation: "browser-test",
      summary: `browser ${index + 1}`,
      count: 1,
    })),
    ...Array.from({ length: 17 }, (_, index) => ({
      id: `targeted-${index + 1}`,
      kind: "operation" as const,
      operation: "isolated-test",
      summary: `targeted ${index + 1}`,
      count: 1,
    })),
  ];
  const run: Run = {
    id: randomUUID(),
    mode: "workflow",
    request: "Approve synthetic browser and targeted verification",
    status: "running",
    startedAt: 1,
    members: [],
    posts: [],
    args: {
      autoApprovalRequest: {
        id: "bunny-mixed-request",
        runId: "filled-by-runner",
        node: "filled-by-runner",
        nodeInstance: "filled-by-runner",
        materialVersion: "filled-by-runner",
        createdAt: 1,
        items: requestItems,
      },
    },
    autoApproval: {
      grant: {
        enabled: true,
        operations: ["browser-test", "isolated-test"],
        files: [],
        environments: ["isolated"],
        maxUses: 1,
        used: 0,
        version: 1,
        source: "user",
        updatedAt: 1,
      },
      decisions: [],
      pending: [],
    },
    definition: {
      version: 1,
      nodes: [
        {
          kind: "approval",
          id: "approve",
          label: "Approve verification",
          question: "Run the authorized browser and targeted tests?",
          output: "approval.json",
        },
      ],
    },
    execution: [],
  };
  run.script = workflowSource(run.definition!);
  run.digest = scriptDigest(run.script);
  await saveBoundWorkflow(store, parent, run);
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;

  const model = vi.fn(
    async ({ request }: { request: { id: string; materialVersion: string } }) => ({
      requestId: request.id,
      materialVersion: request.materialVersion,
      decision: "approve" as const,
      itemIds: requestItems.map((item) => item.id),
      rationale: "reviewed",
      model: "fake",
    }),
  );
  const save = WorkflowStore.prototype.save;
  let changed = false;
  const values = (current?: Run) => ({
    grant: current?.autoApproval?.grant,
    decisions: current?.autoApproval?.decisions,
    pending: current?.autoApproval?.pending.map(({ id, materialVersion }) => ({
      id,
      materialVersion,
    })),
    material: current?.optimization?.materialVersions,
    status: current?.execution?.find((step) => step.nodeId === "approve")?.status,
  });
  const capture = async (stage: string, current?: Run) =>
    recordWorkflowCheckpoint("R20-" + stage, {
      memory: values(current),
      disk: values((await store.load(run.id))?.run),
    });
  const checkpoint = vi
    .spyOn(WorkflowStore.prototype, "save")
    .mockImplementation(async function (this: WorkflowStore, owner, current, assertCurrent) {
      const decision = current.autoApproval?.decisions[0];
      const firstSave = !changed;
      if (
        current.id === run.id &&
        decision?.outcome === "auto-approved" &&
        !decision.receipt &&
        !changed
      ) {
        changed = true;
        current.optimization = {
          status: "done",
          workflowKey: "synthetic",
          materialVersions: { "review.txt": "f".repeat(64) },
        };
      }
      const savedRun = await save.call(this, owner, current, assertCurrent);
      if (firstSave && changed && current.id === run.id && decision)
        await capture("first-save", current);
      return savedRun;
    });
  const runner = new Orchestration(root, { approvalModel: model });
  try {
    await runner.restore(paseo);
    await vi.waitFor(async () =>
      expect((await store.load(run.id))?.run.optimization?.materialVersions?.["review.txt"]).toBe(
        "f".repeat(64),
      ),
    );
    expect(model).toHaveBeenCalledTimes(1);
    await capture("before-revoke", runner.inspect(parent.id, run.id) ?? undefined);
    const prior = (await store.load(run.id))!.run.autoApproval!;
    await runner.revokeAutoApproval(parent.id, run.id);
    await capture("after-revoke", runner.inspect(parent.id, run.id) ?? undefined);
    const revoked = (await store.load(run.id))!.run.autoApproval!;
    expect.soft(revoked.decisions).toEqual(prior.decisions);
    expect.soft(revoked.grant?.enabled).toBe(false);
    expect.soft(revoked.grant?.version).toBe(prior.grant!.version + 1);
    expect(runner.inspect(parent.id)?.autoApproval?.grant?.used).toBe(0);
  } finally {
    checkpoint.mockRestore();
    await runner.dispose();
  }
  const restored = new Orchestration(root, { approvalModel: model });
  try {
    await restored.restore(paseo);
    await capture("restored", restored.inspect(parent.id, run.id) ?? undefined);
    const saved = (await store.load(run.id))!.run;
    expect(saved.autoApproval?.decisions).toHaveLength(1);
    expect(saved.autoApproval?.decisions[0].receipt).toBeUndefined();
    expect(saved.autoApproval?.grant?.used).toBe(0);
    expect(saved.execution?.find((step) => step.nodeId === "approve")?.status).toBe("waiting");
    await expect(store.read(run.id, "approval.json")).rejects.toThrow();
    expect(model).toHaveBeenCalledTimes(1);
  } finally {
    await restored.dispose();
  }
});

test("R21 default probe disables tools propagates abort and checks original acceptance", async () => {
  for (const [receipt, sameSession, action] of [
    ["missing", false, "query"],
    ["unknown", true, "query"],
    ["running", true, "track"],
    ["missing", true, "dispatch"],
    ["completed", true, "reuse"],
  ] as const) {
    expect(
      reconcileAcpRound({
        receipt,
        sameSession,
        sessionInvalid: receipt === "missing" && sameSession,
        hasResult: receipt === "completed",
        artifactVersionMatches: true,
      }).action,
    ).toBe(action);
  }
  const { runner, worker, handle, launch, parent, inspect } = await retryFixture(
    undefined,
    async (root) => new Orchestration(root, { random: () => 0 }),
  );
  const sequence: string[] = [];
  const reply = Promise.withResolvers<{ status: string; lastMessage: string }>();
  const probe = vi.fn(
    async (
      _prompt: string,
      _options: { tools?: string; signal?: AbortSignal; timeoutMs?: number },
    ) => {
      sequence.push("prompt");
      return reply.promise;
    },
  );
  const read = handle.refresh;
  Object.assign(worker, { model: "gemini", thinkingOptionId: "high" });
  Object.assign(handle, {
    refresh: async () => {
      sequence.push("read");
      return read();
    },
    setModel: async (model: string) => {
      sequence.push("model:" + model);
    },
    setOptions: async (options: { thinkingOptionId: string }) => {
      sequence.push("thinking:" + options.thinkingOptionId);
    },
    run: probe,
  });
  handle.startTurn.mockRejectedValueOnce(new Error(ACP_MODEL_CONFIG_ERROR));
  try {
    const id = await launch({ autoRetry: true, autoOptimize: false });
    await vi.waitFor(() => expect(inspect().acpRecovery?.entries[0]?.nextRetryAt).toBeDefined());
    expect(probe).not.toHaveBeenCalled();
    const entry = inspect().acpRecovery!.entries[0]!;
    const adapterFor = (attempt: AcpRecoveryEntry) => runner["defaultAcpAdapter"](attempt);
    await expect(adapterFor(entry)).rejects.toThrow(/unsupported/i);
    await expect(adapterFor({ ...entry, sessionId: undefined })).resolves.toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    const missing = {
      receipt: "missing" as const,
      sameSession: true,
      hasResult: false,
      artifactVersionMatches: true,
    };
    const query = vi.fn(
      async (attempt: AcpRecoveryEntry): Promise<Parameters<typeof reconcileAcpRound>[0]> => {
        expect(attempt).toMatchObject({
          runId: id,
          sessionId: worker.id,
          nodeKey: entry.nodeKey,
          round: entry.round,
          attempt: entry.attempt,
        });
        return missing;
      },
    );
    Object.assign(handle, { workflowProbe: "no-tools-with-abort", queryWorkflowRound: query });
    await expect(adapterFor({ ...entry, attempt: entry.attempt + 1 })).resolves.toBeUndefined();
    await expect(adapterFor({ ...entry, round: entry.round + 1 })).resolves.toBeUndefined();
    const adapter = await adapterFor(entry);
    expect(adapter?.reconcileRound).toBeDefined();
    for (const [receipt, sameSession, matches, invalid, action] of [
      ["unknown", true, true, false, "query"],
      ["running", true, true, false, "track"],
      ["completed", true, true, false, "reuse"],
      ["completed", true, false, false, "query"],
      ["missing", false, true, true, "query"],
      ["missing", true, true, true, "dispatch"],
    ] as const) {
      query.mockResolvedValueOnce({
        receipt,
        sameSession,
        artifactVersionMatches: matches,
        sessionInvalid: invalid,
        hasResult: receipt === "completed",
        result: receipt === "completed" ? "original" : undefined,
      });
      const roundEvidence = await adapter!.reconcileRound!(entry);
      expect(reconcileAcpRound(roundEvidence!).action).toBe(action);
      if (action === "query") expect(roundEvidence?.sessionInvalid).not.toBe(true);
    }
    expect(probe).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(query).toHaveBeenCalledTimes(7);
    const [prompt, options] = probe.mock.calls[0];
    expect(sequence.slice(-4)).toEqual(["read", "model:gemini", "thinking:high", "prompt"]);
    expect(prompt).toBe(ACP_PROBE_PROMPT);
    expect(options.timeoutMs).toBe(60_000);
    expect.soft(options.tools).toBe("disabled");
    expect.soft(options.signal?.aborted).toBe(false);
    await runner.cancel(parent.id, id);
    expect.soft(options.signal?.aborted).toBe(true);
    reply.resolve({ status: "idle", lastMessage: "OK" });
    await probe.mock.results[0].value;
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
    expect(inspect().status).toBe("canceled");
  } finally {
    reply.resolve({ status: "idle", lastMessage: "OK" });
    await runner.dispose();
  }
});

test("uses restrictedProbe on the original ACP handle without workflowProbe", async () => {
  const fixture = await startCreationRecovery({
    accepted: true,
    exposeWorker: true,
    parallelSibling: true,
    emitSnapshot: "failed",
    probeShape: "restricted",
    firstError: "ACP session does not expose model configuration",
  });
  try {
    const failed = fixture.inspect();
    expect(failed.status).toBe("failed");
    const entry = failed.acpRecovery?.entries[0];
    expect(entry?.nodeKey).toBe("worker");
    expect(fixture.logs.queries).toEqual([]);
    const finished = await driveCreationRecovery(
      fixture,
      () => fixture.inspect().status === "done",
    );
    expect(finished).toBe(true);
    const final = fixture.inspect();
    expect(final.status).toBe("done");
    expect(final.acpRecovery?.entries).toHaveLength(1);
    expect(final.acpRecovery?.entries[0]?.probe?.ok).toBe(true);
    expect(fixture.logs.acceptedWorkerCreates).toBe(1);
    expect(fixture.logs.extraCreateKeys).toEqual([]);
    expect(fixture.logs.queries).toEqual([]);
    expect(fixture.logs.probes).toHaveLength(1);
    expect(fixture.logs.probes[0]).toMatchObject({
      prompt: ACP_PROBE_PROMPT,
      tools: "disabled",
      model: "gemini",
      thinking: "high",
      signalAborted: false,
    });
    expect(fixture.logs.starts.filter((start) => start.agent === "worker")).toHaveLength(1);
    expect(fixture.logs.starts.filter((start) => start.agent === "sibling")).toHaveLength(1);
    expect(await fixture.store.read(fixture.runId, "result.md")).toContain("worked worker");
    expect(await fixture.store.read(fixture.runId, "other.md")).toContain("sibling done");
  } finally {
    await fixture.dispose();
  }

  const clock = installFakeClockTimers(1000);
  const turnFixture = await retryFixture(
    undefined,
    async (root) => new Orchestration(root, { now: () => clock.state.now, random: () => 0 }),
  );
  try {
    const { runner, worker, handle, inspect, launch } = turnFixture;
    Object.assign(worker, { model: "gemini", thinkingOptionId: "high" });
    Object.assign(handle, {
      setModel: vi.fn(async (model: string) => {
        worker.model = model;
      }),
      setOptions: vi.fn(async ({ thinkingOptionId }: { thinkingOptionId: string }) => {
        worker.thinkingOptionId = thinkingOptionId;
      }),
      restrictedProbe: vi.fn(async () => ({
        reply: "OK",
        complete: true,
        provider: worker.provider,
        model: worker.model,
        thinkingOptionId: worker.thinkingOptionId,
      })),
    });
    handle.startTurn.mockRejectedValueOnce(
      new Error("Parallel branch failed: " + ACP_MODEL_CONFIG_ERROR),
    );
    await launch({ autoRetry: true, autoOptimize: false });
    const waitForEntry = () =>
      waitRealUntil(
        () => Boolean(inspect().acpRecovery?.entries[0]?.nextRetryAt !== undefined),
        clock.realSetTimeout,
        300,
        10,
      );
    expect(await waitForEntry()).toBe(true);
    const entry = inspect().acpRecovery!.entries[0]!;
    const adapter = await runner["defaultAcpAdapter"](entry);
    expect(adapter).toBeTruthy();
    const round = await adapter!.reconcileRound!(entry);
    expect(round).toMatchObject({ receipt: "unknown", sameSession: false });
    expect(reconcileAcpRound(round!).action).toBe("query");
    clock.advanceTo(Math.max(clock.state.now + 1, entry.nextRetryAt!));
    expect(
      await waitRealUntil(
        () => inspect().acpRecovery?.entries[0]?.lastError === "unknown-receipt-query-only",
        clock.realSetTimeout,
        300,
        10,
      ),
    ).toBe(true);
    expect(handle.restrictedProbe).not.toHaveBeenCalled();
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
    expect(turnFixture.create).toHaveBeenCalledTimes(1);
    await expect(
      runner["defaultAcpAdapter"]({ ...entry, sessionId: "different-session" }),
    ).resolves.toBeUndefined();

    const legacyRun = vi.fn(async () => ({ status: "idle", lastMessage: "OK" }));
    Object.assign(handle, {
      workflowProbe: "no-tools-with-abort",
      run: legacyRun,
      queryWorkflowRound: vi.fn(async () => ({
        receipt: "missing",
        sameSession: true,
        hasResult: false,
        artifactVersionMatches: true,
      })),
    });
    delete (handle as unknown as Record<string, unknown>).restrictedProbe;
    const legacy = await runner["defaultAcpAdapter"](entry);
    expect(legacy).toBeTruthy();
    expect(reconcileAcpRound((await legacy!.reconcileRound!(entry))!).action).toBe("dispatch");
    const { signal } = new AbortController();
    await expect(
      legacy!.shortPrompt({
        model: entry.model,
        prompt: ACP_PROBE_PROMPT,
        tools: "disabled",
        signal,
      }),
    ).resolves.toEqual({ reply: "OK", complete: true });
    expect(legacyRun).toHaveBeenCalledExactlyOnceWith(ACP_PROBE_PROMPT, {
      timeoutMs: 60_000,
      tools: "disabled",
      signal,
    });
    expect(handle.startTurn).toHaveBeenCalledTimes(1);
    expect(turnFixture.create).toHaveBeenCalledTimes(1);
    await runner.cancel(turnFixture.parent.id, inspect().id);
    clock.advance(60000);
    await new Promise<void>((resolve) => clock.realSetTimeout(resolve, 20));
    expect(inspect().status).toBe("canceled");
  } finally {
    clock.restore();
    await turnFixture.runner.dispose();
  }
});

test("keeps ACP recovery manual when the matching handle lacks both probes", async () => {
  const clock = installFakeClockTimers(1000);
  const fixture = await retryFixture(
    undefined,
    async (root) => new Orchestration(root, { now: () => clock.state.now, random: () => 0 }),
  );
  const { handle, inspect, launch, create } = fixture;
  try {
    handle.startTurn.mockRejectedValueOnce(
      new Error("Parallel branch failed: " + ACP_MODEL_CONFIG_ERROR),
    );
    await launch({ autoRetry: true, autoOptimize: false });
    expect(
      await waitRealUntil(
        () => Boolean(inspect().acpRecovery?.entries[0]?.nextRetryAt !== undefined),
        clock.realSetTimeout,
        300,
        10,
      ),
    ).toBe(true);
    const entry = inspect().acpRecovery!.entries[0]!;
    clock.advanceTo(Math.max(clock.state.now + 1, entry.nextRetryAt!));
    expect(
      await waitRealUntil(
        () => inspect().acpRecovery?.entries[0]?.status === "manual",
        clock.realSetTimeout,
        300,
        10,
      ),
    ).toBe(true);
    const manual = inspect().acpRecovery!.entries[0]!;
    expect(manual.status).toBe("manual");
    expect(manual.nextRetryAt).toBeUndefined();
    expect(manual.lastError).toMatch(/unsupported/i);
    expect(manual.cause).toBe("incompatible");
    const starts = handle.startTurn.mock.calls.length;
    const creates = create.mock.calls.length;
    for (let index = 0; index < 3; index += 1) {
      clock.advance(60000);
      await new Promise<void>((resolve) => clock.realSetTimeout(resolve, 20));
    }
    expect(inspect().acpRecovery?.entries[0]?.status).toBe("manual");
    expect(inspect().acpRecovery?.entries[0]?.nextRetryAt).toBeUndefined();
    expect(handle.startTurn).toHaveBeenCalledTimes(starts);
    expect(create).toHaveBeenCalledTimes(creates);
    expect(handle.restrictedProbe).toBeUndefined();
  } finally {
    clock.restore();
    await fixture.runner.dispose();
  }

  const transient = await startCreationRecovery({
    accepted: true,
    exposeWorker: true,
    emitSnapshot: "failed",
    probeShape: "restricted",
    probeError: "temporary outage during probe",
    firstError: "ACP session does not expose model configuration",
  });
  try {
    const initial = transient.inspect().acpRecovery!.entries[0]!;
    transient.clock.advanceTo(Math.max(transient.clock.state.now + 1, initial.nextRetryAt!));
    expect(
      await waitRealUntil(
        () =>
          transient.inspect().acpRecovery?.entries[0]?.lastError ===
          "temporary outage during probe",
        transient.clock.realSetTimeout,
        300,
        10,
      ),
    ).toBe(true);
    const waiting = transient.inspect().acpRecovery!.entries[0]!;
    expect(waiting.status).toBe("waiting");
    expect(waiting.failures).toBe(1);
    expect(waiting.nextRetryAt).toBeGreaterThan(transient.clock.state.now);
    const probesAfterFirst = transient.logs.probes.length;
    transient.clock.advanceTo(Math.max(transient.clock.state.now + 1, waiting.nextRetryAt!));
    expect(
      await waitRealUntil(
        () => transient.logs.probes.length > probesAfterFirst,
        transient.clock.realSetTimeout,
        300,
        10,
      ),
    ).toBe(true);
    await transient.runner.cancel(transient.parent.id, transient.runId);
    expect(transient.inspect().acpRecovery?.entries[0]?.status).toBe("canceled");
    const probesAtCancel = transient.logs.probes.length;
    transient.clock.advance(60000);
    await new Promise<void>((resolve) => transient.clock.realSetTimeout(resolve, 20));
    expect(transient.logs.probes).toHaveLength(probesAtCancel);
  } finally {
    await transient.dispose();
  }
});

test("R23 first write failure schedules only the missing snapshot once", async () => {
  const root = await directory();
  const workspace = path.join(root, "workspace");
  const dataRoot = path.join(root, "data");
  await mkdir(workspace);
  await mkdir(dataRoot);
  const store = new WorkflowStore(dataRoot);
  const optimizations = new OptimizationStore(dataRoot);
  const script = 'print("approved snapshot")\n';
  const digest = scriptDigest(script);
  const workflowKey = await resolveWorkflowKey({ workspace, digest });
  const parent = { id: randomUUID(), cwd: workspace } as PaseoAgent;
  const runId = randomUUID();
  const applied = await optimizations.applyProposal(
    workflowKey,
    { runId, workflowDigest: digest, now: 100 },
    {
      summary: "Keep verified lesson",
      lessons: [
        {
          id: "lesson-1",
          title: "Verified lesson",
          guidance: "Reuse this evidence",
          status: "verified",
          evidence: "synthetic",
        },
      ],
      scripts: [],
    },
  );
  const run: Run = {
    id: runId,
    mode: "workflow",
    request: "Draft optimization",
    status: "done",
    startedAt: 1,
    members: [],
    posts: [],
    script,
    digest,
    autoOptimize: true,
    optimization: {
      status: "done",
      workflowKey,
      revision: applied.record.revision,
      materialVersions: {},
    },
  };
  run.target ??= (
    await resolveWorkflowTarget({} as PaseoApi, { cwd: workspace, workspaceId: null })
  ).target;
  await store.save(parent.id, run);

  const create = vi.fn();
  const paseo = {
    agents: { create, ref: () => ({ refresh: async () => ({ agent: parent }) }) },
    workspaces: { ref: () => ({ refresh: async () => ({ workspaceDirectory: workspace }) }) },
  } as unknown as PaseoApi;
  let now = 1000;
  const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const target = await draftSnapshotTarget({ workspace, runId });
  const name = path.basename(target.target);
  const operations: { file: string; phase: string; result: string }[] = [];
  let writes = 0;
  const fault = vi.mocked(writeFile).mockImplementation(async (file, content, options) => {
    if (content !== script) return original.writeFile(file, content, options);
    const location = String(file);
    const folder = await realpath(path.dirname(location));
    const basename = path.basename(location);
    const snapshot =
      folder === target.directory &&
      basename.startsWith("." + name + ".") &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/.test(basename.slice(name.length + 2));
    const publishing =
      path.dirname(folder) === target.directory &&
      path.basename(folder).startsWith(".workflow-version-") &&
      basename === name;
    let phase = "unknown";
    if (snapshot) phase = "snapshot";
    else if (publishing) phase = "publish";
    const event = { file: path.join(folder, basename), phase, result: "pending" };
    operations.push(event);
    if (snapshot) {
      writes++;
      if (writes === 1) {
        event.result = "EIO";
        throw Object.assign(new Error("transient draft write"), { code: "EIO" });
      }
    }
    try {
      await original.writeFile(file, content, options);
      event.result = "saved";
    } catch (error) {
      event.result = String(error);
      throw error;
    }
  });
  const first = new Orchestration(dataRoot, { now: () => now });
  const restored = new Orchestration(dataRoot, { now: () => now });
  const retry = vi.spyOn(restored, "retryDraftSnapshot");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await first.restore(paseo);
    await expect(first.retryDraftSnapshot(parent.id, runId)).rejects.toThrow(
      "transient draft write",
    );
    expect(writes).toBe(1);
    const interrupted = (await store.load(runId))!.run;
    expect(interrupted.optimization).toMatchObject({
      snapshotRetryCount: 1,
      snapshotNextRetryAt: 1500,
      snapshotRetryable: true,
      revision: applied.record.revision,
    });
    expect(interrupted.script).toBe(script);
    await first.dispose();
    await restored.restore(paseo);
    now = 1499;
    await vi.advanceTimersByTimeAsync(499);
    expect(retry).not.toHaveBeenCalled();
    now = 1500;
    await vi.advanceTimersByTimeAsync(1);
    expect(retry).toHaveBeenCalledTimes(1);
    const manual = expect(restored.retryDraftSnapshot(parent.id, runId)).rejects.toThrow(
      "already saved",
    );
    await retry.mock.results[0].value;
    await manual;
    const saved = (await store.load(runId))!.run;
    expect(saved.optimization?.version?.version).toBe(1);
    expect(await readFile(saved.optimization!.sourceSnapshot!.path, "utf8")).toBe(script);
    expect(saved.optimization?.snapshotError).toBeUndefined();
    expect(saved.execution ?? []).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    expect(writes).toBe(2);
    expect(operations.map(({ phase, result: outcome }) => [phase, outcome])).toEqual([
      ["snapshot", "EIO"],
      ["snapshot", "saved"],
      ["publish", "saved"],
    ]);
    await vi.advanceTimersByTimeAsync(60000);
    expect(retry).toHaveBeenCalledTimes(2);
  } finally {
    fault.mockRestore();
    retry.mockRestore();
    vi.useRealTimers();
    await first.dispose();
    await restored.dispose();
    await recordWorkflowCheckpoint("R23-writes", { target, operations });
  }
});

test("R25 unavailable workflow tools leave a read-only recovery plan", async () => {
  const { workflowWorkerTools } = await import("./worker-config.js");
  const source = await readFile(
    path.resolve(import.meta.dirname, "../../../skills/paseo-workflow/SKILL.md"),
    "utf8",
  );
  const recovery = source
    .split("## Inspect and recover")[1]
    .split("## Draft an editable workflow")[0];
  const assigned = source.split("## Assigned node")[1];
  expect(recovery).toContain("say what remains unverified");
  expect(recovery).toContain("pause an");
  expect(assigned).toContain("Do not start a nested workflow");
  const { runner, parent, create, handle } = await retryFixture();
  try {
    for (const absent of Object.values(workflowWorkerTools)) {
      const available = new Set(
        Object.values(workflowWorkerTools).filter((name) => name !== absent),
      );
      const plan = {
        missing: Object.values(workflowWorkerTools).filter((name) => !available.has(name)),
        fallback: recovery.match(/If no interface is\s+available,[^.]+\./)?.[0],
        boundary: assigned.match(/Publish each required metadata file\s+with [^.]+\./)?.[0],
      };
      expect(plan.missing).toEqual([absent]);
      expect(assigned).toContain(absent);
      expect(plan.fallback).toContain("proposed draft or next action");
      expect(plan.boundary).toContain("exact relative path");
      expect(runner.inspect(parent.id)).toBeNull();
      expect(create).not.toHaveBeenCalled();
      expect(handle.startTurn).not.toHaveBeenCalled();
    }
  } finally {
    await runner.dispose();
  }
});

test(
  "R26 worker and diagnosis keep ordinary 429 and 503 budgets independent",
  { timeout: 60000 },
  async () => {
    const expected = [500, 1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000];
    const failures = retryFailures.filter(
      (row) => row.policy === "provider" || row.error.message === "429 insufficient_quota",
    );
    expect(failures.map((row) => row.error.message)).toEqual([
      "HTTP 429",
      "HTTP 503",
      "429 insufficient_quota",
    ]);
    const actual =
      await vi.importActual<typeof import("node:timers/promises")>("node:timers/promises");
    for (const { error, policy } of failures) {
      for (const target of ["worker", "diagnosis"]) {
        const { runner, coordinator, handle, launch, inspect, parent, create } =
          await retryFixture();
        const waits: number[] = [];
        let now = 1000000;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        const wait = vi.mocked(delay).mockImplementation((ms, value, options) => {
          const signal = options?.signal;
          if (!signal || !ms) return actual.setTimeout(ms, value, options);
          waits.push(ms);
          if (waits.length >= expected.length) {
            return new Promise<typeof value>((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          }
          now += ms;
          return Promise.resolve(value);
        });
        if (target === "diagnosis")
          coordinator.waitForFinish.mockRejectedValue(new Error(error.message));
        else
          handle.waitForFinish.mockImplementation(async (_, turnId) => {
            await runner.parentTurnEnded(handle.id, turnId, error.message);
            return { status: "error", lastMessage: null, error: error.message };
          });
        try {
          const id = await launch({ autoRetry: true, autoOptimize: false });
          if (policy === "stop") {
            await vi.waitFor(() => expect(inspect().status).toBe("failed"));
            expect(handle.startTurn).toHaveBeenCalledTimes(1);
            expect(coordinator.startTurn).toHaveBeenCalledTimes(target === "worker" ? 0 : 1);
            expect(waits).toEqual(target === "worker" ? [] : [500]);
          } else {
            await vi.waitFor(() => expect(waits.length).toBe(expected.length), { timeout: 5000 });
            expect(waits).toEqual(expected);
            expect(coordinator.startTurn).toHaveBeenCalledTimes(expected.length - 1);
            expect(handle.startTurn).toHaveBeenCalledTimes(
              target === "worker" ? expected.length : 1,
            );
            await runner.cancel(parent.id, id);
            expect(inspect().status).toBe("canceled");
            expect(waits).toEqual(expected);
          }
          expect(create).toHaveBeenCalledTimes(1);
        } finally {
          console.info(
            "R26 backoffs",
            JSON.stringify({
              target,
              message: error.message,
              waits,
              worker: handle.startTurn.mock.calls.length,
              diagnosis: coordinator.startTurn.mock.calls.length,
            }),
          );
          await runner.dispose();
          wait.mockRestore();
          clock.mockRestore();
        }
      }
    }
  },
);

function boundedWait<T>(promise: Promise<T>, label: string, ms = 5000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Timed out waiting for " + label)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function autoApprovalFixture(kind: "approval" | "user-input" = "approval"): Promise<{
  root: string;
  store: WorkflowStore;
  parent: PaseoAgent;
  run: Run;
  paseo: PaseoApi;
  items: Array<{
    id: string;
    kind: "operation";
    operation: string;
    summary: string;
    count: number;
  }>;
}> {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const items = [
    {
      id: "op-1",
      kind: "operation" as const,
      operation: "isolated-test",
      summary: "targeted test",
      count: 1,
    },
  ];
  const nodes: WorkflowDefinition["nodes"] =
    kind === "approval"
      ? [
          {
            kind: "approval",
            id: "approve",
            label: "Approve",
            question: "Run?",
            output: "approval.json",
          },
        ]
      : [
          {
            kind: "user-input",
            id: "approve",
            label: "Ask",
            question: "Continue?",
            output: "approval.json",
          },
        ];
  const definition: WorkflowDefinition = { version: 1, nodes };
  const run: Run = {
    id: randomUUID(),
    mode: "workflow",
    request: "Automatic approval fixture",
    status: "running",
    startedAt: 1,
    members: [],
    posts: [],
    args: {
      autoApprovalRequest: {
        id: "synthetic-request",
        runId: "filled",
        node: "filled",
        nodeInstance: "filled",
        materialVersion: "filled",
        createdAt: 1,
        items,
      },
    },
    autoApproval: {
      grant: {
        enabled: true,
        operations: ["isolated-test"],
        files: [],
        environments: ["isolated"],
        maxUses: 1,
        used: 0,
        version: 1,
        source: "user",
        updatedAt: 1,
      },
      decisions: [],
      pending: [],
    },
    definition,
    execution: [],
  };
  run.script = workflowSource(definition);
  run.digest = scriptDigest(run.script);
  await saveBoundWorkflow(store, parent, run);
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  return { root, store, parent, run, paseo, items };
}

function autoApprovalModel(itemIds: string[], rationale: string) {
  return vi.fn(async ({ request }: { request: { id: string; materialVersion: string } }) => ({
    requestId: request.id,
    materialVersion: request.materialVersion,
    decision: "approve" as const,
    itemIds,
    rationale,
    model: "fake-judge",
  }));
}

// eslint-disable-next-line complexity
test("manual answer during automatic approval save", async () => {
  for (const kind of ["approval", "user-input"] as const) {
    const { root, store, parent, run, paseo, items } = await autoApprovalFixture(kind);
    const saveStarted = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    let held = false;
    const originalSave = WorkflowStore.prototype.save;
    const saveSpy = vi
      .spyOn(WorkflowStore.prototype, "save")
      .mockImplementation(async function (this: WorkflowStore, owner, snapshot, assertCurrent) {
        const receipts = (snapshot.autoApproval?.decisions ?? []).filter(
          (decision) => decision.receipt !== undefined,
        );
        if (!held && receipts.length > 0 && snapshot.autoApproval?.grant?.used === 1) {
          held = true;
          saveStarted.resolve();
          await releaseSave.promise;
        }
        return originalSave.call(this, owner, snapshot, assertCurrent);
      });
    const model = autoApprovalModel(
      items.map((item) => item.id),
      "auto winner",
    );
    const runner = new Orchestration(root, { approvalModel: model });
    try {
      await runner.restore(paseo);
      await boundedWait(saveStarted.promise, "automatic receipt save", 5000);
      expect(held).toBe(true);
      const manual =
        kind === "approval"
          ? runner.answer(
              parent.id,
              run.id,
              "approve",
              JSON.stringify({
                approved: true,
                values: {},
                comment: "human during save",
              }),
            )
          : runner.rejectInput(parent.id, run.id, "approve");
      let settled = false;
      const manualResult = Promise.allSettled([manual]).then(([outcome]) => {
        settled = true;
        return outcome;
      });
      await delay(30);
      expect(held).toBe(true);
      expect(settled).toBe(false);
      releaseSave.resolve();
      const outcome = await boundedWait(manualResult, "manual result", 5000);
      expect(outcome.status).toBe("fulfilled");
      await vi.waitFor(
        () =>
          expect(["done", "canceled", "failed"]).toContain(
            runner.inspect(parent.id, run.id)?.status,
          ),
        { timeout: 5000, interval: 10 },
      );
      const final = runner.inspect(parent.id, run.id)!;
      const saved = (await store.load(run.id))!.run;
      const step = final.execution?.find((entry) => entry.key === "approve");
      const savedStep = saved.execution?.find((entry) => entry.key === "approve");
      expect(step?.answer).toBe(savedStep?.answer);
      const answer = savedStep?.answer ?? "";
      const used = saved.autoApproval?.grant?.used ?? 0;
      const receipts = (saved.autoApproval?.decisions ?? []).filter(
        (decision) => decision.receipt !== undefined,
      );
      const humanWon =
        kind === "approval" ? answer.includes("human during save") : saved.status === "canceled";
      if (humanWon) {
        expect(used).toBe(0);
        expect(receipts).toHaveLength(0);
        expect(final.autoApproval?.grant?.used ?? 0).toBe(0);
        if (kind === "approval") {
          expect(await store.read(run.id, "approval.json")).toBe(answer);
          expect(answer).not.toContain("模型自动审批");
        }
      } else {
        expect(used).toBe(1);
        expect(receipts).toHaveLength(1);
        expect(answer).toContain("模型自动审批");
        expect(answer).not.toContain("human during save");
        expect(await store.read(run.id, "approval.json")).toBe(answer);
      }
      expect(final.status).toBe(saved.status);
      expect(final.autoApproval?.grant?.used ?? 0).toBe(used);
      expect(saved.autoApproval?.pending).toEqual([]);
    } finally {
      releaseSave.resolve();
      saveSpy.mockRestore();
      await boundedWait(runner.dispose(), "runner dispose", 5000);
    }
  }
});

test("automatic approval persistence failure leaves no phantom receipt", async () => {
  const scenarios = [
    { label: "decision-before-write", afterWrite: false },
    { label: "receipt-before-write", afterWrite: false },
    { label: "receipt-response-lost", afterWrite: true },
  ] as const;
  for (const scenario of scenarios) {
    const { root, store, parent, run, paseo, items } = await autoApprovalFixture("approval");
    const matches = (snapshot: Run) => {
      const decisions = snapshot.autoApproval?.decisions ?? [];
      return scenario.label === "decision-before-write"
        ? decisions.some((decision) => decision.receipt === undefined) &&
            !decisions.some((decision) => decision.receipt !== undefined)
        : decisions.some((decision) => decision.receipt !== undefined);
    };
    let injected = false;
    const originalSave = WorkflowStore.prototype.save;
    const saveSpy = vi
      .spyOn(WorkflowStore.prototype, "save")
      .mockImplementation(async function (this: WorkflowStore, owner, snapshot, assertCurrent) {
        if (!injected && matches(snapshot)) {
          injected = true;
          if (scenario.afterWrite) {
            await originalSave.call(this, owner, snapshot, assertCurrent);
            throw new Error("Injected response loss after durable save");
          }
          throw new Error("Injected save failure before durable write");
        }
        return originalSave.call(this, owner, snapshot, assertCurrent);
      });
    const model = autoApprovalModel(
      items.map((item) => item.id),
      "persisted decision for " + scenario.label,
    );
    const runner = new Orchestration(root, { approvalModel: model });
    const autoSnapshot = (value: Run | null | undefined) => ({
      enabled: value?.autoApproval?.grant?.enabled ?? false,
      used: value?.autoApproval?.grant?.used ?? 0,
      receipts: (value?.autoApproval?.decisions ?? []).filter(
        (decision) => decision.receipt !== undefined,
      ).length,
      decisions: (value?.autoApproval?.decisions ?? []).map((decision) => ({
        outcome: decision.outcome,
        hasReceipt: decision.receipt !== undefined,
      })),
      pending: value?.autoApproval?.pending ?? [],
    });
    try {
      await runner.restore(paseo);
      await boundedWait(
        new Promise<void>((resolve, reject) => {
          const check = () => {
            if (injected) resolve();
            else if (Date.now() > deadline) reject(new Error("Injection did not trigger"));
            else setTimeout(check, 10);
          };
          const deadline = Date.now() + 5000;
          check();
        }),
        "injected persistence failure",
        6000,
      );
      await delay(30);
      const memory = runner.inspect(parent.id, run.id)!;
      const disk = (await store.load(run.id))!.run;
      const expectedUsed = scenario.afterWrite ? 1 : 0;
      const expectedReceipts = scenario.afterWrite ? 1 : 0;
      expect(autoSnapshot(memory)).toEqual(autoSnapshot(disk));
      expect(autoSnapshot(disk).used).toBe(expectedUsed);
      expect(autoSnapshot(disk).receipts).toBe(expectedReceipts);
      if (scenario.label === "decision-before-write") {
        expect(disk.autoApproval?.decisions ?? []).toEqual([]);
      }
      const internal = runner as unknown as {
        states: Map<string, { structured?: { checkpoint(): Promise<void> } }>;
      };
      const state = internal.states.get(parent.id);
      expect(state?.structured).toBeTruthy();
      await state!.structured!.checkpoint();
      const afterCheckpoint = (await store.load(run.id))!.run;
      const afterMemory = runner.inspect(parent.id, run.id)!;
      expect(autoSnapshot(afterCheckpoint)).toEqual(autoSnapshot(afterMemory));
      expect(autoSnapshot(afterCheckpoint).used).toBe(expectedUsed);
      expect(autoSnapshot(afterCheckpoint).receipts).toBe(expectedReceipts);
      await runner.dispose();
      saveSpy.mockRestore();
      const retryModel = autoApprovalModel(
        items.map((item) => item.id),
        "retried decision for " + scenario.label,
      );
      const restored = new Orchestration(root, { approvalModel: retryModel });
      try {
        await restored.restore(paseo);
        await boundedWait(
          new Promise<void>((resolve, reject) => {
            const deadlineAt = Date.now() + 5000;
            const check = () => {
              const status = restored.inspect(parent.id, run.id)?.status;
              if (status === "done") resolve();
              else if (Date.now() > deadlineAt)
                reject(new Error("Retry did not finish: " + status));
              else setTimeout(check, 10);
            };
            check();
          }),
          "legal retry after persistence failure",
          6000,
        );
        const final = restored.inspect(parent.id, run.id)!;
        const finalDisk = (await store.load(run.id))!.run;
        expect(autoSnapshot(final)).toEqual(autoSnapshot(finalDisk));
        expect(finalDisk.autoApproval?.grant?.used).toBe(1);
        expect(
          (finalDisk.autoApproval?.decisions ?? []).filter(
            (decision) => decision.receipt !== undefined,
          ),
        ).toHaveLength(1);
        expect(finalDisk.autoApproval?.decisions).toHaveLength(1);
        expect(await store.read(run.id, "approval.json")).toContain("模型自动审批");
        if (scenario.afterWrite) expect(retryModel).not.toHaveBeenCalled();
      } finally {
        await restored.dispose();
      }
    } finally {
      saveSpy.mockRestore();
      await runner.dispose().catch(() => undefined);
    }
  }
});

// eslint-disable-next-line complexity
test("automatic approval resumes between durable save and answer", async () => {
  for (const variant of ["unchanged", "revoked", "material", "manual"] as const) {
    const { root, store, parent, run, paseo, items } = await autoApprovalFixture("approval");
    const model = autoApprovalModel(
      items.map((item) => item.id),
      "durable auto decision",
    );
    const runner = new Orchestration(root, { approvalModel: model });
    let interrupted = false;
    const originalAnswer = StructuredWorkflow.prototype.answer;
    const answerSpy = vi
      .spyOn(StructuredWorkflow.prototype, "answer")
      .mockImplementation(async function (
        this: StructuredWorkflow,
        key: string,
        value: string,
        revisions?: Record<string, string>,
      ) {
        if (!interrupted && value.includes("模型自动审批")) {
          interrupted = true;
          const durable = (await store.load(run.id))?.run;
          expect(durable?.autoApproval?.grant?.used).toBe(1);
          expect(
            (durable?.autoApproval?.decisions ?? []).filter(
              (decision) => decision.receipt !== undefined,
            ),
          ).toHaveLength(1);
          expect(
            durable?.execution?.find((entry) => entry.key === "approve")?.answer,
          ).toBeUndefined();
          throw new Error("simulated interruption before durable answer");
        }
        return originalAnswer.call(this, key, value, revisions);
      });
    let runnerDisposed = false;
    let restored: Orchestration | undefined;
    let oldReceiptVersion: string | undefined;
    let retryModel: ReturnType<typeof vi.fn> | undefined;
    try {
      await runner.restore(paseo);
      await boundedWait(
        new Promise<void>((resolve, reject) => {
          const deadline = Date.now() + 5000;
          const check = () => {
            if (interrupted) resolve();
            else if (Date.now() > deadline) reject(new Error("Durable save was not reached"));
            else setTimeout(check, 10);
          };
          check();
        }),
        "durable consumption before answer",
        6000,
      );
      await delay(30);
      answerSpy.mockRestore();
      const durable = (await store.load(run.id))!.run;
      oldReceiptVersion = durable.autoApproval?.decisions.find(
        (decision) => decision.receipt !== undefined,
      )?.materialVersion;
      expect(oldReceiptVersion).toBeDefined();
      if (variant === "revoked") {
        await runner.revokeAutoApproval(parent.id, run.id);
      } else if (variant === "manual") {
        await runner.answer(
          parent.id,
          run.id,
          "approve",
          JSON.stringify({
            approved: false,
            values: {},
            comment: "human handled before restore",
          }),
        );
        await boundedWait(
          new Promise<void>((resolve, reject) => {
            const deadline = Date.now() + 5000;
            const check = () => {
              const status = runner.inspect(parent.id, run.id)?.status;
              if (status && ["done", "canceled"].includes(status)) resolve();
              else if (Date.now() > deadline) reject(new Error("Manual answer did not settle"));
              else setTimeout(check, 10);
            };
            check();
          }),
          "manual answer before restore",
          6000,
        );
      }
      await runner.dispose();
      runnerDisposed = true;
      if (variant === "material") {
        const mutable = (await store.load(run.id))!.run;
        mutable.optimization = {
          status: "done",
          workflowKey: "fixture-material-change",
          materialVersions: { "material.txt": "version-2" },
        };
        await store.save(parent.id, mutable);
      }
      const restoreModel =
        variant === "material"
          ? vi.fn(async ({ request }: { request: { id: string; materialVersion: string } }) => ({
              requestId: request.id,
              materialVersion: request.materialVersion,
              decision: "manual" as const,
              itemIds: [],
              rationale: "new material requires a fresh human decision",
              model: "fake-judge",
            }))
          : vi.fn(async () => {
              throw new Error("The recovered decision must not be evaluated again.");
            });
      retryModel = restoreModel;
      restored = new Orchestration(root, { approvalModel: restoreModel as never });
      await restored.restore(paseo);
      if (variant === "unchanged") {
        await boundedWait(
          new Promise<void>((resolve, reject) => {
            const deadline = Date.now() + 5000;
            const check = () => {
              const status = restored!.inspect(parent.id, run.id)?.status;
              if (status === "done") resolve();
              else if (Date.now() > deadline) reject(new Error("Resume did not finish"));
              else setTimeout(check, 10);
            };
            check();
          }),
          "restore after durable save",
          6000,
        );
        expect(retryModel).not.toHaveBeenCalled();
        const final = restored.inspect(parent.id, run.id)!;
        const saved = (await store.load(run.id))!.run;
        expect(saved.autoApproval?.grant?.used).toBe(1);
        expect(
          (saved.autoApproval?.decisions ?? []).filter(
            (decision) => decision.receipt !== undefined,
          ),
        ).toHaveLength(1);
        expect(saved.autoApproval?.decisions).toHaveLength(1);
        const answer = saved.execution?.find((entry) => entry.key === "approve")?.answer ?? "";
        expect(answer).toContain("durable auto decision");
        expect(await store.read(run.id, "approval.json")).toBe(answer);
        expect(final.status).toBe("done");
        expect(final.execution?.find((entry) => entry.key === "approve")?.answer).toBe(answer);
      } else if (variant === "revoked") {
        await delay(80);
        expect(retryModel).not.toHaveBeenCalled();
        const final = restored.inspect(parent.id, run.id)!;
        const saved = (await store.load(run.id))!.run;
        expect(final.status).toBe("running");
        expect(saved.status).toBe("running");
        expect(saved.execution?.find((entry) => entry.key === "approve")?.status).toBe("waiting");
        expect(saved.execution?.find((entry) => entry.key === "approve")?.answer).toBeUndefined();
        expect(saved.autoApproval?.grant).toMatchObject({ enabled: false, used: 0 });
        expect(saved.autoApproval?.decisions ?? []).toEqual([]);
        expect(saved.autoApproval?.revocations).toHaveLength(1);
        expect(saved.autoApproval?.revocations?.[0]).toMatchObject({
          reason: "revoked-before-answer",
          refundedUses: 1,
          decision: {
            source: "model",
            model: "fake-judge",
            rationale: "durable auto decision",
            grantVersion: 1,
            materialVersion: oldReceiptVersion,
            receipt: { grantVersion: 1, itemIds: ["op-1"] },
          },
        });
        await expect(store.read(run.id, "approval.json")).rejects.toThrow();
        await restored.revokeAutoApproval(parent.id, run.id);
        const repeated = (await store.load(run.id))!.run;
        expect(repeated.autoApproval?.grant?.used).toBe(0);
        expect(repeated.autoApproval?.decisions ?? []).toEqual([]);
        expect(repeated.autoApproval?.revocations).toHaveLength(1);
      } else if (variant === "material") {
        await delay(80);
        expect(retryModel.mock.calls.length).toBeLessThanOrEqual(1);
        for (const call of retryModel.mock.calls) {
          expect(
            (call[0] as { request: { materialVersion: string } }).request.materialVersion,
          ).not.toBe(oldReceiptVersion);
        }
        const final = restored.inspect(parent.id, run.id)!;
        const saved = (await store.load(run.id))!.run;
        expect(final.status).toBe("running");
        expect(saved.status).toBe("running");
        expect(saved.execution?.find((entry) => entry.key === "approve")?.status).toBe("waiting");
        expect(saved.execution?.find((entry) => entry.key === "approve")?.answer).toBeUndefined();
        expect(
          (saved.autoApproval?.decisions ?? []).filter(
            (decision) => decision.receipt !== undefined,
          ),
        ).toHaveLength(1);
        expect(
          (saved.autoApproval?.decisions ?? []).find((decision) => decision.receipt !== undefined)
            ?.materialVersion,
        ).toBe(oldReceiptVersion);
        await expect(store.read(run.id, "approval.json")).rejects.toThrow();
      } else {
        await delay(80);
        expect(retryModel).not.toHaveBeenCalled();
        const final = restored.inspect(parent.id, run.id)!;
        const saved = (await store.load(run.id))!.run;
        const savedAnswer = saved.execution?.find((entry) => entry.key === "approve")?.answer ?? "";
        expect(savedAnswer).toContain("human handled before restore");
        expect(savedAnswer).not.toContain("模型自动审批");
        expect(await store.read(run.id, "approval.json")).toBe(savedAnswer);
        expect(final.execution?.find((entry) => entry.key === "approve")?.answer).toBe(savedAnswer);
        expect(saved.autoApproval?.grant?.used).toBe(1);
        expect(
          (saved.autoApproval?.decisions ?? []).filter(
            (decision) => decision.receipt !== undefined,
          ),
        ).toHaveLength(1);
      }
    } finally {
      answerSpy.mockRestore();
      if (restored) await restored.dispose().catch(() => undefined);
      if (!runnerDisposed) await runner.dispose().catch(() => undefined);
    }
  }

  const seedDecision = async (options: { answered?: boolean } = {}) => {
    const fixture = await autoApprovalFixture("approval");
    const { store, parent, run } = fixture;
    const materialVersion = createHash("sha256")
      .update(
        JSON.stringify({
          digest: run.digest,
          materials: {},
          sharedDirectory: null,
        }),
      )
      .digest("hex");
    run.status = "failed";
    run.error = "stopped";
    run.execution = [
      {
        key: "approve",
        nodeId: "approve",
        label: "Approve",
        kind: "approval",
        status: options.answered ? "done" : "waiting",
        question: "Run?",
        ...(options.answered
          ? {
              answer: JSON.stringify({ approved: true, values: {}, comment: "human done" }),
              decision: true,
            }
          : {}),
      },
    ];
    run.autoApproval = {
      grant: {
        enabled: true,
        operations: ["isolated-test"],
        files: [],
        environments: ["isolated"],
        maxUses: 1,
        used: 1,
        version: 1,
        source: "user",
        updatedAt: 1,
      },
      decisions: [
        {
          id: "saved-decision",
          requestId: `${run.id}:approve:`,
          node: "approve",
          nodeInstance: "approve:",
          materialVersion,
          decidedAt: 1,
          source: "model",
          grantVersion: 1,
          model: "fake-judge",
          rationale: "durable auto decision",
          approvedItemIds: ["op-1"],
          manualItemIds: [],
          outcome: "auto-approved",
          receipt: {
            consumedAt: 1,
            grantVersion: 1,
            remainingUses: 0,
            itemIds: ["op-1"],
          },
        },
      ],
      pending: [],
    };
    await saveBoundWorkflow(store, parent, run);
    return { ...fixture, materialVersion };
  };

  {
    const fixture = await seedDecision({ answered: true });
    const runner = new Orchestration(fixture.root);
    try {
      await runner.restore(fixture.paseo);
      await runner.revokeAutoApproval(fixture.parent.id, fixture.run.id);
      const saved = (await fixture.store.load(fixture.run.id))!.run;
      expect(saved.autoApproval?.grant).toMatchObject({ enabled: false, used: 1 });
      expect(saved.autoApproval?.decisions).toHaveLength(1);
      expect(saved.autoApproval?.decisions[0]?.receipt).toBeDefined();
      expect(saved.autoApproval?.revocations ?? []).toEqual([]);
    } finally {
      await runner.dispose();
    }
  }

  {
    const fixture = await autoApprovalFixture("approval");
    const old = (await fixture.store.load(fixture.run.id))!.run;
    delete (old.autoApproval as { revocations?: unknown }).revocations;
    old.status = "failed";
    old.error = "stopped";
    old.execution = [];
    await fixture.store.save(fixture.parent.id, old);
    const loaded = (await fixture.store.load(fixture.run.id))!.run;
    expect(loaded.autoApproval?.revocations).toBeUndefined();
    const runner = new Orchestration(fixture.root, { now: () => 0 });
    try {
      await runner.restore(fixture.paseo);
      await runner.revokeAutoApproval(fixture.parent.id, fixture.run.id);
      const saved = (await fixture.store.load(fixture.run.id))!.run;
      expect(saved.autoApproval?.grant).toMatchObject({
        enabled: false,
        used: 0,
        revokedAt: 0,
      });
      expect(saved.autoApproval?.revocations).toBeUndefined();
    } finally {
      await runner.dispose();
    }
  }

  {
    const fixture = await seedDecision();
    const runner = new Orchestration(fixture.root, { now: () => 0 });
    try {
      await runner.restore(fixture.paseo);
      await runner.revokeAutoApproval(fixture.parent.id, fixture.run.id);
      const final = runner.inspect(fixture.parent.id, fixture.run.id)!;
      const saved = (await fixture.store.load(fixture.run.id))!.run;
      expect(saved.autoApproval?.grant).toMatchObject({
        enabled: false,
        used: 0,
        revokedAt: 0,
      });
      expect(saved.autoApproval?.decisions ?? []).toEqual([]);
      expect(saved.autoApproval?.revocations).toHaveLength(1);
      expect(saved.autoApproval?.revocations?.[0]?.revokedAt).toBe(0);
      expect(saved.autoApproval?.revocations?.[0]?.decision.receipt).toEqual(
        fixture.run.autoApproval?.decisions[0]?.receipt,
      );
      expect(final.autoApproval?.revocations?.[0]?.revokedAt).toBe(0);
      await expect(fixture.store.read(fixture.run.id, "approval.json")).rejects.toThrow();
    } finally {
      await runner.dispose();
    }
  }

  {
    const fixture = await seedDecision();
    const runner = new Orchestration(fixture.root);
    const originalSave = WorkflowStore.prototype.save;
    try {
      await runner.restore(fixture.paseo);
      let revocationWrites = 0;
      const save = vi
        .spyOn(WorkflowStore.prototype, "save")
        .mockImplementation(async function (this: WorkflowStore, owner, snapshot, assertCurrent) {
          const isRevocation =
            owner === fixture.parent.id &&
            snapshot.id === fixture.run.id &&
            snapshot.autoApproval?.grant?.enabled === false &&
            snapshot.autoApproval.revocations?.some(
              (entry) => entry.decision.id === "saved-decision",
            );
          if (!isRevocation) return originalSave.call(this, owner, snapshot, assertCurrent);
          revocationWrites += 1;
          if (revocationWrites === 1) throw new Error("revocation write failed");
          await originalSave.call(this, owner, snapshot, assertCurrent);
          if (revocationWrites === 2) throw new Error("revocation response lost");
        });
      try {
        await expect(runner.revokeAutoApproval(fixture.parent.id, fixture.run.id)).rejects.toThrow(
          "revocation write failed",
        );
        expect(revocationWrites).toBe(1);
        const memory = runner.inspect(fixture.parent.id, fixture.run.id)!;
        const disk = (await fixture.store.load(fixture.run.id))!.run;
        expect(memory.autoApproval?.grant?.used).toBe(1);
        expect(disk.autoApproval?.grant?.used).toBe(1);
        expect(memory.autoApproval?.decisions).toHaveLength(1);
        expect(disk.autoApproval?.decisions).toHaveLength(1);
        expect(memory.autoApproval?.revocations ?? []).toEqual([]);
        expect(disk.autoApproval?.revocations ?? []).toEqual([]);
        await expect(runner.revokeAutoApproval(fixture.parent.id, fixture.run.id)).rejects.toThrow(
          "revocation response lost",
        );
        expect(revocationWrites).toBe(2);
      } finally {
        save.mockRestore();
      }
      const finalMemory = runner.inspect(fixture.parent.id, fixture.run.id)!;
      const finalDisk = (await fixture.store.load(fixture.run.id))!.run;
      expect(finalMemory.autoApproval?.grant).toMatchObject({ enabled: false, used: 0 });
      expect(finalDisk.autoApproval?.grant).toMatchObject({ enabled: false, used: 0 });
      expect(finalDisk.autoApproval?.decisions ?? []).toEqual([]);
      expect(finalDisk.autoApproval?.revocations).toHaveLength(1);
      expect(finalMemory.autoApproval?.revocations).toHaveLength(1);
      await runner.dispose();
      const reopened = new Orchestration(fixture.root);
      try {
        await reopened.restore(fixture.paseo);
        await reopened.revokeAutoApproval(fixture.parent.id, fixture.run.id);
        const saved = (await fixture.store.load(fixture.run.id))!.run;
        expect(saved.autoApproval?.grant?.used).toBe(0);
        expect(saved.autoApproval?.decisions ?? []).toEqual([]);
        expect(saved.autoApproval?.revocations).toHaveLength(1);
        await expect(fixture.store.read(fixture.run.id, "approval.json")).rejects.toThrow();
      } finally {
        await reopened.dispose();
      }
    } finally {
      await runner.dispose().catch(() => undefined);
    }
  }
});

async function configureApprovalFixture(options: { structured: boolean; onlyAnswered?: boolean }) {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = { id: randomUUID(), cwd: root } as PaseoAgent;
  const items = [
    {
      id: "op-1",
      kind: "operation" as const,
      operation: "isolated-test",
      summary: "targeted test",
      count: 1,
    },
  ];
  const definition: WorkflowDefinition = {
    version: 1,
    nodes: [
      {
        kind: "approval",
        id: "answered",
        label: "Answered",
        question: "Answered?",
        output: "answered.json",
      },
      {
        kind: "approval",
        id: "precharged",
        label: "Precharged",
        question: "Precharged?",
        output: "precharged.json",
      },
      {
        kind: "approval",
        id: "unpaid",
        label: "Unpaid",
        question: "Unpaid?",
        output: "unpaid.json",
      },
    ],
  };
  const runId = randomUUID();
  const run: Run = {
    id: runId,
    mode: "workflow",
    request: "Configure synthetic approval grant",
    status: "failed",
    error: "stopped",
    startedAt: 1,
    members: [],
    posts: [],
    args: {
      autoApprovalRequest: {
        id: "configure-request",
        runId: "filled",
        node: "filled",
        nodeInstance: "filled",
        materialVersion: "filled",
        createdAt: 1,
        items,
      },
    },
    ...(options.structured ? { definition } : { script: "pass\n", digest: scriptDigest("pass\n") }),
    execution: [
      {
        key: "answered",
        nodeId: "answered",
        label: "Answered",
        kind: "approval",
        status: "done",
        question: "Answered?",
        answer: JSON.stringify({
          approved: true,
          values: {},
          comment: "模型自动审批：durable auto decision",
        }),
        decision: true,
      },
      {
        key: "precharged",
        nodeId: "precharged",
        label: "Precharged",
        kind: "approval",
        status: "waiting",
        question: "Precharged?",
      },
      {
        key: "unpaid",
        nodeId: "unpaid",
        label: "Unpaid",
        kind: "approval",
        status: "waiting",
        question: "Unpaid?",
      },
    ],
  };
  if (options.structured) {
    run.script = workflowSource(definition);
    run.digest = scriptDigest(run.script);
  }
  const materialVersion = createHash("sha256")
    .update(JSON.stringify({ digest: run.digest, materials: {}, sharedDirectory: null }))
    .digest("hex");
  const requestFor = (node: string) => ({
    id: `request-${node}`,
    runId,
    node,
    nodeInstance: `${node}:`,
    materialVersion,
    createdAt: 1,
    items,
  });
  const decision = (node: string, receipt: boolean, rationale: string) => ({
    id: `decision-${node}`,
    requestId: `request-${node}`,
    node,
    nodeInstance: `${node}:`,
    materialVersion,
    decidedAt: 1,
    source: "model" as const,
    grantVersion: 1,
    model: "fake-judge",
    rationale,
    approvedItemIds: ["op-1"],
    manualItemIds: [],
    outcome: "auto-approved" as const,
    ...(receipt
      ? {
          receipt: {
            consumedAt: 2,
            grantVersion: 1,
            remainingUses: 0,
            itemIds: ["op-1"],
          },
        }
      : {}),
  });
  run.autoApproval = {
    grant: {
      enabled: true,
      operations: ["isolated-test"],
      files: [],
      environments: ["isolated"],
      maxUses: 4,
      used: options.onlyAnswered ? 1 : 2,
      version: 1,
      source: "user",
      updatedAt: 1,
    },
    decisions: options.onlyAnswered
      ? [decision("answered", true, "durable auto decision")]
      : [
          decision("answered", true, "durable auto decision"),
          decision("precharged", true, "precharged before configure"),
          decision("unpaid", false, "not charged yet"),
        ],
    pending: options.onlyAnswered ? [] : [requestFor("precharged"), requestFor("unpaid")],
  };
  await saveBoundWorkflow(store, parent, run);
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: parent }) }) },
  } as unknown as PaseoApi;
  return { root, store, parent, run, paseo, items, materialVersion, requestFor };
}

function approvalFundsSnapshot(run: Run | NonNullable<Run["autoApproval"]> | null | undefined) {
  const state = run && "decisions" in run ? run : run?.autoApproval;
  return {
    grant: state?.grant,
    decisions: state?.decisions,
    pending: state?.pending,
    revocations: state?.revocations,
  };
}

// eslint-disable-next-line complexity
test("重新调整授权保留已提交回执并一次退回旧预扣", async () => {
  const fixture = await configureApprovalFixture({ structured: true });
  const runner = new Orchestration(fixture.root, { now: () => 100 });
  const published: Run[] = [];
  const observer = new AbortController();
  runner.observe(
    fixture.parent.id,
    (run) => {
      if (run) published.push(run);
    },
    observer.signal,
    fixture.run.id,
  );
  try {
    await runner.restore(fixture.paseo);
    const before = (await fixture.store.load(fixture.run.id))!.run;
    expect(before.autoApproval?.revocations).toBeUndefined();
    expect(before.autoApproval?.decisions).toHaveLength(3);
    await runner.configureAutoApproval(fixture.parent.id, fixture.run.id, {
      enabled: true,
      operations: ["new-scope"],
      files: [],
      environments: ["isolated"],
      maxUses: 6,
    });
    const saved = (await fixture.store.load(fixture.run.id))!.run;
    for (const state of [runner.inspect(fixture.parent.id, fixture.run.id)!, saved]) {
      expect(state.autoApproval?.grant).toMatchObject({
        enabled: true,
        operations: ["new-scope"],
        maxUses: 6,
        used: 1,
        version: 2,
      });
      expect(state.autoApproval?.pending).toEqual([]);
      expect(state.autoApproval?.decisions).toHaveLength(1);
      expect(state.autoApproval?.decisions?.[0]).toMatchObject({
        id: "decision-answered",
        requestId: "request-answered",
        node: "answered",
        nodeInstance: "answered:",
        source: "model",
        model: "fake-judge",
        rationale: "durable auto decision",
        grantVersion: 1,
        receipt: { consumedAt: 2, grantVersion: 1, itemIds: ["op-1"] },
      });
      expect(state.autoApproval?.revocations).toHaveLength(2);
      expect(
        state.autoApproval?.revocations?.find(
          (entry) => entry.decision.id === "decision-precharged",
        ),
      ).toMatchObject({ reason: "revoked-before-answer", refundedUses: 1, revokedAt: 100 });
      expect(
        state.autoApproval?.revocations?.find((entry) => entry.decision.id === "decision-unpaid"),
      ).toMatchObject({ reason: "revoked-before-answer", refundedUses: 0, revokedAt: 100 });
    }
    const model = vi.fn(
      async ({ request }: { request: { id: string; materialVersion: string } }) => ({
        requestId: request.id,
        materialVersion: request.materialVersion,
        decision: "approve" as const,
        itemIds: ["new-1"],
        rationale: "new boundary",
        model: "fake-judge",
      }),
    );
    const oldBoundary = await evaluateAutoApproval({
      state: saved.autoApproval!,
      request: {
        id: "old-scope",
        runId: fixture.run.id,
        node: "probe",
        nodeInstance: "probe:",
        materialVersion: fixture.materialVersion,
        createdAt: 1,
        items: fixture.items,
      },
      model,
      signal: new AbortController().signal,
      now: 101,
    });
    expect(oldBoundary.decision).toBeUndefined();
    expect(model).not.toHaveBeenCalled();
    const newItems = [
      {
        id: "new-1",
        kind: "operation" as const,
        operation: "new-scope",
        summary: "routine new work",
        count: 1,
      },
    ];
    const newBoundary = await evaluateAutoApproval({
      state: saved.autoApproval!,
      request: {
        id: "new-scope",
        runId: fixture.run.id,
        node: "probe-new",
        nodeInstance: "probe-new:",
        materialVersion: fixture.materialVersion,
        createdAt: 1,
        items: newItems,
      },
      model,
      signal: new AbortController().signal,
      now: 102,
    });
    expect(model).toHaveBeenCalledTimes(1);
    expect(newBoundary.decision).toMatchObject({
      outcome: "auto-approved",
      source: "model",
      grantVersion: 2,
      approvedItemIds: ["new-1"],
    });
    await runner.configureAutoApproval(fixture.parent.id, fixture.run.id, {
      enabled: true,
      operations: ["new-scope"],
      files: [],
      environments: ["isolated"],
      maxUses: 7,
    });
    const repeated = (await fixture.store.load(fixture.run.id))!.run;
    for (const state of [runner.inspect(fixture.parent.id, fixture.run.id)!, repeated]) {
      expect(state.autoApproval?.grant).toMatchObject({
        enabled: true,
        operations: ["new-scope"],
        maxUses: 7,
        used: 1,
        version: 3,
      });
      expect(state.autoApproval?.decisions).toHaveLength(1);
      expect(state.autoApproval?.revocations).toHaveLength(2);
    }
    const late = submitAutoApproval(repeated.autoApproval!, {
      requestId: "request-precharged",
      nodeInstance: "precharged:",
      materialVersion: fixture.materialVersion,
      now: 103,
    });
    expect(late.approved).toBe(false);
    expect(late.state).toEqual(repeated.autoApproval);
    expect(published.some((run) => run.autoApproval?.grant?.version === 3)).toBe(true);
  } finally {
    observer.abort();
    await boundedWait(runner.dispose(), "configure runner dispose", 5000);
  }
  const reopened = new Orchestration(fixture.root);
  try {
    await reopened.restore(fixture.paseo);
    const memory = reopened.inspect(fixture.parent.id, fixture.run.id)!;
    const disk = (await fixture.store.load(fixture.run.id))!.run;
    expect(approvalFundsSnapshot(memory)).toEqual(approvalFundsSnapshot(disk));
    expect(memory.autoApproval?.grant).toMatchObject({
      enabled: true,
      operations: ["new-scope"],
      maxUses: 7,
      used: 1,
      version: 3,
    });
    expect(memory.autoApproval?.decisions).toHaveLength(1);
    expect(memory.autoApproval?.revocations).toHaveLength(2);
  } finally {
    await reopened.dispose();
  }
  const legacy = await configureApprovalFixture({ structured: false, onlyAnswered: true });
  const legacyRunner = new Orchestration(legacy.root, { now: () => 104 });
  try {
    await legacyRunner.restore(legacy.paseo);
    await legacyRunner.configureAutoApproval(legacy.parent.id, legacy.run.id, {
      enabled: true,
      operations: ["isolated-test"],
      files: [],
      environments: ["isolated"],
      maxUses: 5,
    });
    const saved = (await legacy.store.load(legacy.run.id))!.run;
    expect(saved.autoApproval?.grant).toMatchObject({ used: 1, version: 2, maxUses: 5 });
    expect(saved.autoApproval?.decisions).toHaveLength(1);
    expect(saved.autoApproval?.revocations).toBeUndefined();
  } finally {
    await legacyRunner.dispose();
  }
});

// eslint-disable-next-line complexity
test("重新关闭授权保留已提交回执并一次退回旧预扣", async () => {
  const fixture = await configureApprovalFixture({ structured: true });
  const runner = new Orchestration(fixture.root, { now: () => 200 });
  try {
    await runner.restore(fixture.paseo);
    await runner.configureAutoApproval(fixture.parent.id, fixture.run.id, {
      enabled: false,
      operations: ["isolated-test"],
      files: [],
      environments: ["isolated"],
      maxUses: 4,
    });
    const saved = (await fixture.store.load(fixture.run.id))!.run;
    for (const state of [runner.inspect(fixture.parent.id, fixture.run.id)!, saved]) {
      expect(state.autoApproval?.grant).toMatchObject({
        enabled: false,
        revokedAt: 200,
        used: 1,
        version: 2,
      });
      expect(state.autoApproval?.pending).toEqual([]);
      expect(state.autoApproval?.decisions).toHaveLength(1);
      expect(state.autoApproval?.decisions?.[0]).toMatchObject({
        id: "decision-answered",
        source: "model",
        model: "fake-judge",
        rationale: "durable auto decision",
        grantVersion: 1,
        receipt: { consumedAt: 2, grantVersion: 1, itemIds: ["op-1"] },
      });
      expect(state.autoApproval?.revocations).toHaveLength(2);
      expect(
        state.autoApproval?.revocations?.find(
          (entry) => entry.decision.id === "decision-precharged",
        ),
      ).toMatchObject({ refundedUses: 1 });
      expect(
        state.autoApproval?.revocations?.find((entry) => entry.decision.id === "decision-unpaid"),
      ).toMatchObject({ refundedUses: 0 });
    }
    await runner.configureAutoApproval(fixture.parent.id, fixture.run.id, {
      enabled: false,
      operations: ["isolated-test"],
      files: [],
      environments: ["isolated"],
      maxUses: 4,
    });
    const repeated = (await fixture.store.load(fixture.run.id))!.run;
    for (const state of [runner.inspect(fixture.parent.id, fixture.run.id)!, repeated]) {
      expect(state.autoApproval?.grant).toMatchObject({
        enabled: false,
        used: 1,
        version: 3,
      });
      expect(state.autoApproval?.decisions).toHaveLength(1);
      expect(state.autoApproval?.revocations).toHaveLength(2);
    }
    const late = submitAutoApproval(repeated.autoApproval!, {
      requestId: "request-precharged",
      nodeInstance: "precharged:",
      materialVersion: fixture.materialVersion,
      now: 201,
    });
    expect(late.approved).toBe(false);
    expect(late.state).toEqual(repeated.autoApproval);
  } finally {
    await boundedWait(runner.dispose(), "disable runner dispose", 5000);
  }
  const reopened = new Orchestration(fixture.root);
  try {
    await reopened.restore(fixture.paseo);
    let memory = reopened.inspect(fixture.parent.id, fixture.run.id)!;
    const disk = (await fixture.store.load(fixture.run.id))!.run;
    expect(approvalFundsSnapshot(memory)).toEqual(approvalFundsSnapshot(disk));
    expect(memory.autoApproval?.grant).toMatchObject({
      enabled: false,
      revokedAt: 200,
      used: 1,
      version: 3,
    });
    expect(memory.autoApproval?.decisions).toHaveLength(1);
    expect(memory.autoApproval?.revocations).toHaveLength(2);
    const model = vi.fn(async () => {
      throw new Error("A disabled grant must not call the approval model.");
    });
    const request = { ...fixture.requestFor("precharged"), id: "request-reopened" };
    const evaluated = await evaluateAutoApproval({
      state: memory.autoApproval!,
      request,
      model,
      signal: new AbortController().signal,
      now: 202,
    });
    expect(model).not.toHaveBeenCalled();
    expect(evaluated.decision).toBeUndefined();
    // A disabled grant still queues the new request for a human. Keep all
    // prior decisions, revocations and usage in the expected snapshot.
    memory = {
      ...memory,
      autoApproval: {
        ...memory.autoApproval!,
        pending: [...memory.autoApproval!.pending, request],
      },
    };
    expect(approvalFundsSnapshot(evaluated.state)).toEqual(approvalFundsSnapshot(memory));
  } finally {
    await reopened.dispose();
  }
  const legacy = await configureApprovalFixture({ structured: false, onlyAnswered: true });
  const legacyRunner = new Orchestration(legacy.root, { now: () => 203 });
  try {
    await legacyRunner.restore(legacy.paseo);
    await legacyRunner.configureAutoApproval(legacy.parent.id, legacy.run.id, {
      enabled: false,
      operations: ["isolated-test"],
      files: [],
      environments: ["isolated"],
      maxUses: 4,
    });
    const saved = (await legacy.store.load(legacy.run.id))!.run;
    expect(saved.autoApproval?.grant).toMatchObject({
      enabled: false,
      revokedAt: 203,
      used: 1,
      version: 2,
    });
    expect(saved.autoApproval?.decisions).toHaveLength(1);
    expect(saved.autoApproval?.revocations).toBeUndefined();
  } finally {
    await legacyRunner.dispose();
  }
});

// eslint-disable-next-line complexity
async function verifyConfigurePersistenceFailure(
  structured: boolean,
  scenario: "before-write" | "after-write",
) {
  const fixture = await configureApprovalFixture({ structured });
  const runner = new Orchestration(fixture.root, { now: () => 300 });
  const published: Run[] = [];
  const observer = new AbortController();
  runner.observe(
    fixture.parent.id,
    (run) => {
      if (run) published.push(run);
    },
    observer.signal,
    fixture.run.id,
  );
  const originalSave = WorkflowStore.prototype.save;
  let injected = 0;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const saveSpy = vi.spyOn(WorkflowStore.prototype, "save").mockImplementation(async function (
    this: WorkflowStore,
    owner: string,
    snapshotRun: Run,
    assertCurrent?: () => void,
  ) {
    if (
      injected === 0 &&
      owner === fixture.parent.id &&
      snapshotRun.id === fixture.run.id &&
      snapshotRun.autoApproval?.grant?.version === 2
    ) {
      injected += 1;
      entered.resolve();
      await release.promise;
      if (scenario === "after-write") {
        await originalSave.call(this, owner, snapshotRun, assertCurrent);
        throw new Error("Injected configure response loss");
      }
      throw new Error("Injected configure save failure");
    }
    return originalSave.call(this, owner, snapshotRun, assertCurrent);
  });
  const configure = () =>
    runner.configureAutoApproval(fixture.parent.id, fixture.run.id, {
      enabled: true,
      operations: ["new-scope"],
      files: [],
      environments: ["isolated"],
      maxUses: 6,
    });
  try {
    await runner.restore(fixture.paseo);
    const initialMemory = approvalFundsSnapshot(runner.inspect(fixture.parent.id, fixture.run.id));
    const initialDisk = approvalFundsSnapshot((await fixture.store.load(fixture.run.id))?.run);
    const publishedBefore = published.length;
    const request = configure();
    let settled = false;
    void request.then(
      () => {
        settled = true;
        return true;
      },
      () => {
        settled = true;
        return true;
      },
    );
    try {
      await boundedWait(entered.promise, "configure save injection", 5000);
      await delay(30);
      expect(injected).toBe(1);
      expect(settled).toBe(false);
      expect(approvalFundsSnapshot(runner.inspect(fixture.parent.id, fixture.run.id))).toEqual(
        initialMemory,
      );
      expect(approvalFundsSnapshot((await fixture.store.load(fixture.run.id))?.run)).toEqual(
        initialDisk,
      );
      expect(
        published.slice(publishedBefore).some((run) => run.autoApproval?.grant?.version === 2),
      ).toBe(false);
    } finally {
      release.resolve();
    }
    await expect(request).rejects.toThrow(
      scenario === "after-write"
        ? "Injected configure response loss"
        : "Injected configure save failure",
    );
    expect(injected).toBe(1);
    const afterMemory = runner.inspect(fixture.parent.id, fixture.run.id)!;
    const afterDisk = (await fixture.store.load(fixture.run.id))!.run;
    expect(approvalFundsSnapshot(afterMemory)).toEqual(approvalFundsSnapshot(afterDisk));
    if (scenario === "after-write") {
      expect(afterDisk.autoApproval?.grant).toMatchObject({
        enabled: true,
        operations: ["new-scope"],
        maxUses: 6,
        used: 1,
        version: 2,
      });
      expect(afterDisk.autoApproval?.decisions).toHaveLength(1);
      expect(afterDisk.autoApproval?.revocations).toHaveLength(2);
    } else {
      expect(afterMemory.autoApproval).toEqual(initialMemory);
      expect(afterDisk.autoApproval).toEqual(initialDisk);
    }
    if (structured) {
      const internal = runner as unknown as {
        runStates: Map<string, { structured?: StructuredWorkflow }>;
      };
      const state = internal.runStates.get(fixture.run.id);
      expect(state?.structured).toBeTruthy();
      await state!.structured!.checkpoint();
    }
    const checkpointMemory = approvalFundsSnapshot(
      runner.inspect(fixture.parent.id, fixture.run.id),
    );
    const checkpointDisk = approvalFundsSnapshot((await fixture.store.load(fixture.run.id))?.run);
    expect(checkpointMemory).toEqual(approvalFundsSnapshot(afterDisk));
    expect(checkpointDisk).toEqual(approvalFundsSnapshot(afterDisk));
    await Promise.all([configure(), runner.revokeAutoApproval(fixture.parent.id, fixture.run.id)]);
    const finalMemory = runner.inspect(fixture.parent.id, fixture.run.id)!;
    const finalDisk = (await fixture.store.load(fixture.run.id))!.run;
    expect(approvalFundsSnapshot(finalMemory)).toEqual(approvalFundsSnapshot(finalDisk));
    expect(finalDisk.autoApproval?.grant).toMatchObject({ enabled: false, used: 1 });
    expect(finalDisk.autoApproval?.decisions).toHaveLength(1);
    expect(finalDisk.autoApproval?.revocations).toHaveLength(2);
    expect(finalDisk.autoApproval?.pending).toEqual([]);
  } finally {
    release.resolve();
    observer.abort();
    saveSpy.mockRestore();
    await boundedWait(runner.dispose(), "configure failure dispose", 5000);
  }
  const reopened = new Orchestration(fixture.root);
  try {
    await reopened.restore(fixture.paseo);
    const memory = reopened.inspect(fixture.parent.id, fixture.run.id)!;
    const disk = (await fixture.store.load(fixture.run.id))!.run;
    expect(approvalFundsSnapshot(memory)).toEqual(approvalFundsSnapshot(disk));
    expect(memory.autoApproval?.grant).toMatchObject({ enabled: false, used: 1 });
    expect(memory.autoApproval?.decisions).toHaveLength(1);
    expect(memory.autoApproval?.revocations).toHaveLength(2);
  } finally {
    await reopened.dispose();
  }
  return scenario;
}

test("configure 在 save 失败后遵从可恢复的持久授权", async () => {
  const completed: string[] = [];
  for (const scenario of ["before-write", "after-write"] as const)
    completed.push(await verifyConfigurePersistenceFailure(false, scenario));
  expect(completed).toEqual(["before-write", "after-write"]);
});

test("configure 在 checkpoint 失败后遵从可恢复的持久授权", async () => {
  const completed: string[] = [];
  for (const scenario of ["before-write", "after-write"] as const)
    completed.push(await verifyConfigurePersistenceFailure(true, scenario));
  expect(completed).toEqual(["before-write", "after-write"]);
});

async function approvalCheckpointFixture(options: {
  nodes: WorkflowDefinition["nodes"];
  execution?: ExecutionNode[];
  autoApproval: (materialVersion: string) => NonNullable<Run["autoApproval"]>;
  args?: (runId: string, materialVersion: string) => Run["args"];
}) {
  const root = await directory();
  const store = new WorkflowStore(root);
  const parent = {
    id: randomUUID(),
    cwd: root,
    provider: "codex",
    status: "idle",
  } as PaseoAgent;
  const definition: WorkflowDefinition = { version: 1, nodes: options.nodes };
  const script = workflowSource(definition);
  const digest = scriptDigest(script);
  const runId = randomUUID();
  // Restoring a running workflow creates this directory before evaluating approvals.
  const sharedDirectory = await store.createSharedDirectory(runId);
  const materialVersion = createHash("sha256")
    .update(JSON.stringify({ digest, materials: {}, sharedDirectory }))
    .digest("hex");
  const run: Run = {
    id: runId,
    sharedDirectory,
    mode: "workflow",
    request: "R20.3 approval checkpoint race",
    status: "running",
    startedAt: 1,
    members: [],
    posts: [],
    definition,
    ...(options.args ? { args: options.args(runId, materialVersion) } : {}),
    autoApproval: options.autoApproval(materialVersion),
    execution: options.execution ?? [],
    script,
    digest,
  };
  await saveBoundWorkflow(store, parent, run);
  const workerId = randomUUID();
  const worker = {
    id: workerId,
    cwd: root,
    provider: "codex",
    status: "idle",
    options: { sandbox_mode: "read-only", approval_policy: "never" },
  } as PaseoAgent;
  const handle = {
    id: workerId,
    refresh: async () => ({ agent: worker }),
    startTurn: vi.fn(async () => randomUUID()),
    timeline: { refetch: async (): Promise<{ entries: unknown[] }> => ({ entries: [] }) },
    waitForFinish: vi.fn(async () => ({ status: "idle", lastMessage: "Finished" })),
    closeSession: vi.fn(async () => {}),
  } as unknown as PaseoAgentHandle;
  const createGate = Promise.withResolvers<PaseoAgentHandle>();
  const createStarted = Promise.withResolvers<void>();
  const create = vi.fn(async () => {
    createStarted.resolve();
    return createGate.promise;
  });
  const agents = new Map<string, PaseoAgentHandle>([[workerId, handle]]);
  const paseo = {
    agents: {
      create,
      list: vi.fn(async () => ({ entries: [], pageInfo: { nextCursor: null } })),
      ref: (id: string) =>
        id === parent.id
          ? { refresh: async () => ({ agent: parent }) }
          : (agents.get(id) ?? { refresh: async () => ({ agent: parent }) }),
    },
    providers: { listModels: async () => ({ models: [{ id: "test" }] }) },
  } as unknown as PaseoApi;
  return {
    root,
    store,
    parent,
    run,
    runId,
    materialVersion,
    paseo,
    worker,
    workerId,
    handle,
    createGate,
    createStarted,
    create,
  };
}

function runStateFor(runner: Orchestration, runId: string) {
  return (
    runner as unknown as {
      runStates: Map<string, { run: Run; structured?: StructuredWorkflow }>;
    }
  ).runStates.get(runId);
}

function installApprovalCheckpointRace(options: {
  runner: Orchestration;
  parentId: string;
  runId: string;
  siblingAgentId: string;
  matchTarget: (snapshot: Run) => boolean;
}) {
  const events: string[] = [];
  const snapshots: { event: string; approval: Run["autoApproval"] }[] = [];
  function record(event: string, snapshot: Run) {
    events.push(event);
    snapshots.push({ event, approval: structuredClone(snapshot.autoApproval) });
  }
  onTestFailed(() => {
    console.error("Approval checkpoint trace", JSON.stringify({ events, snapshots }));
  });
  const targetEntered = Promise.withResolvers<void>();
  const releaseTargetGate = Promise.withResolvers<void>();
  const siblingCheckpointEnqueued = Promise.withResolvers<void>();
  const siblingSaveEntered = Promise.withResolvers<void>();
  const siblingSaveCompleted = Promise.withResolvers<void>();
  const siblingBranchSaved = Promise.withResolvers<void>();
  const observer = new AbortController();
  const originalSave = WorkflowStore.prototype.save;
  const originalLoad = WorkflowStore.prototype.load;
  const originalCheckpoint = StructuredWorkflow.prototype.checkpoint;
  let targetHeld = false;
  let targetReleased = false;
  let targetLoadLogged = false;
  let siblingCheckpointSeen = false;
  let siblingSaveSeen = false;
  let siblingBranchSavedSeen = false;
  let siblingCheckpointPromise: Promise<void> | undefined;

  options.runner.observe(
    options.parentId,
    (snapshot) => {
      if (!snapshot || snapshot.id !== options.runId || !targetHeld) return;
      events.push(`publish:${snapshot.status}`);
    },
    observer.signal,
    options.runId,
  );

  const isSiblingSnapshot = (snapshot: Run) =>
    snapshot.id === options.runId &&
    (snapshot.members?.some((member) => member.agentId === options.siblingAgentId) ||
      snapshot.execution?.some(
        (entry) => entry.key === "sibling" && entry.agentId === options.siblingAgentId,
      ));

  const saveSpy = vi
    .spyOn(WorkflowStore.prototype, "save")
    .mockImplementation(async function (this: WorkflowStore, owner, snapshot, assertCurrent) {
      if (
        !targetHeld &&
        owner === options.parentId &&
        snapshot.id === options.runId &&
        options.matchTarget(snapshot)
      ) {
        targetHeld = true;
        events.push("target:save-enter");
        const savedWrite = await originalSave.call(this, owner, snapshot, assertCurrent);
        record("target:atomic-write", snapshot);
        targetEntered.resolve();
        await releaseTargetGate.promise;
        return savedWrite;
      }
      if (!siblingSaveSeen && owner === options.parentId && isSiblingSnapshot(snapshot)) {
        siblingSaveSeen = true;
        events.push("sibling:save-enter");
        siblingSaveEntered.resolve();
        const savedWrite = await originalSave.call(this, owner, snapshot, assertCurrent);
        record("sibling:atomic-write", snapshot);
        siblingSaveCompleted.resolve();
        if (
          !siblingBranchSavedSeen &&
          snapshot.execution?.some((entry) => entry.key === "sibling" && entry.status === "done")
        ) {
          siblingBranchSavedSeen = true;
          siblingBranchSaved.resolve();
        }
        return savedWrite;
      }
      const savedWrite = await originalSave.call(this, owner, snapshot, assertCurrent);
      if (
        !siblingBranchSavedSeen &&
        owner === options.parentId &&
        snapshot.id === options.runId &&
        snapshot.execution?.some((entry) => entry.key === "sibling" && entry.status === "done")
      ) {
        siblingBranchSavedSeen = true;
        siblingBranchSaved.resolve();
      }
      return savedWrite;
    });

  const loadSpy = vi
    .spyOn(WorkflowStore.prototype, "load")
    .mockImplementation(async function (this: WorkflowStore, runId) {
      const loaded = await originalLoad.call(this, runId);
      if (runId === options.runId && targetReleased && !targetLoadLogged && loaded) {
        targetLoadLogged = true;
        record("target:load", loaded.run);
      }
      return loaded;
    });

  const checkpointSpy = vi
    .spyOn(StructuredWorkflow.prototype, "checkpoint")
    .mockImplementation(function (this: StructuredWorkflow) {
      const pending = originalCheckpoint.call(this);
      const state = runStateFor(options.runner, options.runId);
      if (
        targetHeld &&
        !targetReleased &&
        !siblingCheckpointSeen &&
        state?.structured === this &&
        isSiblingSnapshot(state.run)
      ) {
        siblingCheckpointSeen = true;
        siblingCheckpointPromise = pending;
        events.push("sibling:checkpoint-enqueue");
        siblingCheckpointEnqueued.resolve();
      }
      return pending;
    });

  return {
    events,
    targetEntered: targetEntered.promise,
    siblingSaveEntered: siblingSaveEntered.promise,
    waitForSiblingCheckpoint: async () => {
      await boundedWait(siblingCheckpointEnqueued.promise, "sibling checkpoint enqueue", 5000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (siblingSaveSeen) {
        events.push("sibling:entered-before-release");
        await boundedWait(siblingSaveCompleted.promise, "sibling save completion", 5000);
        if (siblingCheckpointPromise)
          await boundedWait(siblingCheckpointPromise, "sibling checkpoint completion", 5000);
        return "entered" as const;
      }
      events.push("sibling:queued-behind-target");
      return "queued" as const;
    },
    releaseTarget: () => {
      if (!targetReleased) {
        targetReleased = true;
        events.push("target:release");
        releaseTargetGate.resolve();
      }
    },
    waitForSiblingBranch: () =>
      boundedWait(siblingBranchSaved.promise, "sibling branch save", 5000),
    restore: () => {
      observer.abort();
      saveSpy.mockRestore();
      loadSpy.mockRestore();
      checkpointSpy.mockRestore();
    },
  };
}

function raceItem() {
  return {
    id: "op-1",
    kind: "operation" as const,
    operation: "isolated-test",
    summary: "targeted test",
    count: 1,
  };
}

// eslint-disable-next-line complexity
test("R20.3 keeps revocation durable across a concurrent structured checkpoint", async () => {
  const fixture = await approvalCheckpointFixture({
    nodes: [
      {
        kind: "parallel",
        id: "group",
        label: "Group",
        branches: [
          [
            {
              kind: "approval",
              id: "answered",
              label: "Answered",
              question: "Answered?",
              output: "answered.json",
            },
          ],
          [
            {
              kind: "approval",
              id: "precharged",
              label: "Precharged",
              question: "Precharged?",
              output: "precharged.json",
              fields: [{ key: "note", label: "Note", type: "text" }],
            },
          ],
          [{ kind: "create-agent", id: "sibling", label: "Sibling", access: "read-only" }],
        ],
      },
    ],
    execution: [
      {
        key: "answered",
        nodeId: "answered",
        label: "Answered",
        kind: "approval",
        status: "done",
        question: "Answered?",
        answer: JSON.stringify({
          approved: true,
          values: {},
          comment: "模型自动审批：durable auto decision",
        }),
        decision: true,
      },
      {
        key: "precharged",
        nodeId: "precharged",
        label: "Precharged",
        kind: "approval",
        status: "waiting",
        question: "Precharged?",
      },
    ],
    args: () => ({
      autoApprovalRequest: {
        id: "configure-request",
        runId: "filled",
        node: "filled",
        nodeInstance: "filled",
        materialVersion: "filled",
        createdAt: 1,
        items: [raceItem()],
      },
    }),
    autoApproval: (materialVersion) => ({
      grant: {
        enabled: true,
        operations: ["isolated-test"],
        files: [],
        environments: ["isolated"],
        maxUses: 4,
        used: 2,
        version: 1,
        source: "user",
        updatedAt: 1,
      },
      decisions: [
        {
          id: "decision-answered",
          requestId: "request-answered",
          node: "answered",
          nodeInstance: "answered:",
          materialVersion,
          decidedAt: 1,
          source: "model",
          grantVersion: 1,
          model: "fake-judge",
          rationale: "durable auto decision",
          approvedItemIds: ["op-1"],
          manualItemIds: [],
          outcome: "auto-approved",
          receipt: {
            consumedAt: 2,
            grantVersion: 1,
            remainingUses: 0,
            itemIds: ["op-1"],
          },
        },
        {
          id: "decision-precharged",
          requestId: "configure-request",
          node: "precharged",
          nodeInstance: "precharged:",
          materialVersion,
          decidedAt: 1,
          source: "model",
          grantVersion: 1,
          model: "fake-judge",
          rationale: "precharged before configure",
          approvedItemIds: ["op-1"],
          manualItemIds: [],
          outcome: "auto-approved",
          receipt: {
            consumedAt: 2,
            grantVersion: 1,
            remainingUses: 0,
            itemIds: ["op-1"],
          },
        },
      ],
      pending: [],
    }),
  });
  const model = vi.fn(async () => {
    throw new Error("revocation must not evaluate the approval model");
  });
  const runner = new Orchestration(fixture.root, {
    now: () => 500,
    approvalModel: model as never,
  });
  const race = installApprovalCheckpointRace({
    runner,
    parentId: fixture.parent.id,
    runId: fixture.runId,
    siblingAgentId: fixture.workerId,
    matchTarget: (snapshot) =>
      snapshot.autoApproval?.grant?.enabled === false &&
      snapshot.autoApproval.grant.version === 2 &&
      Boolean(
        snapshot.autoApproval.revocations?.some(
          (entry) => entry.decision.id === "decision-precharged",
        ),
      ),
  });
  let revoking: Promise<{ run: Run }> | undefined;
  try {
    await runner.restore(fixture.paseo);
    await boundedWait(fixture.createStarted.promise, "sibling create start", 5000);
    const state = runStateFor(runner, fixture.runId);
    expect(state?.structured).toBeTruthy();
    await boundedWait(
      (state!.structured as unknown as { writes: Promise<void> }).writes,
      "prior structured writes",
      5000,
    );
    expect(
      runner
        .inspect(fixture.parent.id, fixture.runId)
        ?.execution?.find((entry) => entry.key === "precharged")?.status,
    ).toBe("waiting");
    revoking = runner.revokeAutoApproval(fixture.parent.id, fixture.runId);
    await boundedWait(race.targetEntered, "revocation save held", 5000);
    fixture.createGate.resolve(fixture.handle);
    const siblingMode = await race.waitForSiblingCheckpoint();
    expect(["entered", "queued"]).toContain(siblingMode);
    race.releaseTarget();
    const revoked = await boundedWait(revoking, "revocation completes", 5000);
    await race.waitForSiblingBranch();
    await vi.waitFor(
      () =>
        expect(
          runner
            .inspect(fixture.parent.id, fixture.runId)
            ?.execution?.find((entry) => entry.key === "sibling")?.status,
        ).toBe("done"),
      { timeout: 5000 },
    );
    const final = runner.inspect(fixture.parent.id, fixture.runId)!;
    const saved = (await fixture.store.load(fixture.runId))!.run;
    expect(model).not.toHaveBeenCalled();
    for (const snapshot of [final, saved]) {
      expect(snapshot.autoApproval?.grant).toMatchObject({
        enabled: false,
        used: 1,
        version: 2,
        revokedAt: 500,
      });
      expect(snapshot.autoApproval?.decisions).toHaveLength(1);
      expect(snapshot.autoApproval?.decisions?.[0]).toMatchObject({
        id: "decision-answered",
        requestId: "request-answered",
        source: "model",
        model: "fake-judge",
        rationale: "durable auto decision",
        grantVersion: 1,
        receipt: { consumedAt: 2, grantVersion: 1, itemIds: ["op-1"] },
      });
      expect(snapshot.autoApproval?.revocations).toHaveLength(1);
      expect(snapshot.autoApproval?.revocations?.[0]).toMatchObject({
        reason: "revoked-before-answer",
        refundedUses: 1,
        revokedAt: 500,
        decision: {
          id: "decision-precharged",
          requestId: "configure-request",
          rationale: "precharged before configure",
          grantVersion: 1,
          materialVersion: fixture.materialVersion,
          receipt: { consumedAt: 2, grantVersion: 1, itemIds: ["op-1"] },
        },
      });
      expect(snapshot.autoApproval?.pending).toEqual([]);
      expect(snapshot.execution?.find((entry) => entry.key === "sibling")).toMatchObject({
        status: "done",
        agentId: fixture.workerId,
      });
      expect(snapshot.members?.find((member) => member.agentId === fixture.workerId)).toMatchObject(
        {
          status: "waiting",
          directory: fixture.root,
        },
      );
    }
    expect(approvalFundsSnapshot(final)).toEqual(approvalFundsSnapshot(saved));
    expect(revoked.run.autoApproval?.grant).toMatchObject({
      enabled: false,
      used: 1,
      version: 2,
      revokedAt: 500,
    });
    expect(revoked.run.autoApproval?.revocations).toHaveLength(1);
    expect(revoked.run.autoApproval?.decisions).toHaveLength(1);
    const oldModel = vi.fn(async () => {
      throw new Error("the revoked grant must not execute");
    });
    const oldEvaluation = await evaluateAutoApproval({
      state: saved.autoApproval!,
      request: {
        id: "configure-request",
        runId: fixture.runId,
        node: "precharged",
        nodeInstance: "precharged:",
        materialVersion: fixture.materialVersion,
        createdAt: 1,
        items: [raceItem()],
      },
      model: oldModel,
      signal: new AbortController().signal,
      now: 501,
    });
    expect(oldModel).not.toHaveBeenCalled();
    expect(oldEvaluation.decision).toBeUndefined();
    const oldSubmission = submitAutoApproval(saved.autoApproval!, {
      requestId: "configure-request",
      nodeInstance: "precharged:",
      materialVersion: fixture.materialVersion,
      now: 501,
    });
    expect(oldSubmission.approved).toBe(false);
    expect(oldSubmission.state).toEqual(saved.autoApproval);
    for (const event of [
      "target:save-enter",
      "target:atomic-write",
      "target:load",
      "target:release",
      "sibling:checkpoint-enqueue",
      "sibling:save-enter",
      "sibling:atomic-write",
    ])
      expect(race.events).toContain(event);
    expect(race.events.some((event) => event.startsWith("publish:"))).toBe(true);
    await boundedWait(runner.dispose(), "revocation runner dispose", 5000);
    race.restore();
    const reopenModel = vi.fn(async () => {
      throw new Error("the revoked run must not evaluate after reopening");
    });
    const reopened = new Orchestration(fixture.root, {
      now: () => 502,
      approvalModel: reopenModel as never,
    });
    try {
      await reopened.restore(fixture.paseo);
      expect(reopenModel).not.toHaveBeenCalled();
      const memory = reopened.inspect(fixture.parent.id, fixture.runId)!;
      const disk = (await fixture.store.load(fixture.runId))!.run;
      expect(approvalFundsSnapshot(memory)).toEqual(approvalFundsSnapshot(disk));
      expect(memory.autoApproval?.grant).toMatchObject({
        enabled: false,
        used: 1,
        version: 2,
        revokedAt: 500,
      });
      expect(memory.autoApproval?.decisions).toHaveLength(1);
      expect(memory.autoApproval?.decisions?.[0]?.id).toBe("decision-answered");
      expect(memory.autoApproval?.revocations).toHaveLength(1);
      expect(memory.autoApproval?.revocations?.[0]?.decision.id).toBe("decision-precharged");
      expect(memory.execution?.find((entry) => entry.key === "sibling")).toMatchObject({
        status: "done",
        agentId: fixture.workerId,
      });
    } finally {
      await boundedWait(reopened.dispose(), "revocation reopen dispose", 5000);
    }
  } finally {
    race.releaseTarget();
    fixture.createGate.resolve(fixture.handle);
    race.restore();
    if (revoking) await revoking.catch(() => undefined);
    await boundedWait(
      runner.dispose().catch(() => undefined),
      "revocation dispose",
      5000,
    );
  }
});

// eslint-disable-next-line complexity
test("R20.3 preserves the approval decision across a concurrent structured checkpoint", async () => {
  const fixture = await approvalCheckpointFixture({
    nodes: [
      {
        kind: "parallel",
        id: "group",
        label: "Group",
        branches: [
          [
            {
              kind: "approval",
              id: "approve",
              label: "Approve",
              question: "Run?",
              output: "approval.json",
            },
          ],
          [{ kind: "create-agent", id: "sibling", label: "Sibling", access: "read-only" }],
        ],
      },
    ],
    args: () => ({
      autoApprovalRequest: {
        id: "synthetic-request",
        runId: "filled",
        node: "filled",
        nodeInstance: "filled",
        materialVersion: "filled",
        createdAt: 1,
        items: [raceItem()],
      },
    }),
    autoApproval: () => ({
      grant: {
        enabled: true,
        operations: ["isolated-test"],
        files: [],
        environments: ["isolated"],
        maxUses: 1,
        used: 0,
        version: 1,
        source: "user",
        updatedAt: 1,
      },
      decisions: [],
      pending: [],
    }),
  });
  const model = autoApprovalModel(["op-1"], "durable decision across checkpoint");
  const runner = new Orchestration(fixture.root, { now: () => 600, approvalModel: model });
  const race = installApprovalCheckpointRace({
    runner,
    parentId: fixture.parent.id,
    runId: fixture.runId,
    siblingAgentId: fixture.workerId,
    matchTarget: (snapshot) =>
      Boolean(
        snapshot.autoApproval?.decisions?.some(
          (decision) =>
            decision.requestId === "synthetic-request" &&
            decision.nodeInstance === "approve:" &&
            decision.outcome === "auto-approved" &&
            decision.receipt === undefined &&
            decision.rationale === "durable decision across checkpoint",
        ),
      ),
  });
  const settleObserver = new AbortController();
  const settled = Promise.withResolvers<void>();
  let released = false;
  runner.observe(
    fixture.parent.id,
    (snapshot) => {
      if (!snapshot || snapshot.id !== fixture.runId || !released) return;
      if (
        ["done", "failed", "canceled"].includes(snapshot.status) ||
        (snapshot.autoApproval?.decisions ?? []).length === 0
      )
        settled.resolve();
    },
    settleObserver.signal,
    fixture.runId,
  );
  let opening: Promise<void> | undefined;
  try {
    opening = runner.restore(fixture.paseo);
    await opening;
    await boundedWait(race.targetEntered, "decision save held", 5000);
    const durable = (await fixture.store.load(fixture.runId))!.run;
    const decided = durable.autoApproval?.decisions?.find(
      (decision) =>
        decision.requestId === "synthetic-request" && decision.nodeInstance === "approve:",
    );
    expect(decided).toMatchObject({
      id: expect.any(String),
      requestId: "synthetic-request",
      node: "approve",
      nodeInstance: "approve:",
      materialVersion: fixture.materialVersion,
      decidedAt: 600,
      source: "model",
      model: "fake-judge",
      rationale: "durable decision across checkpoint",
      approvedItemIds: ["op-1"],
      manualItemIds: [],
      outcome: "auto-approved",
      grantVersion: 1,
    });
    expect(decided?.receipt).toBeUndefined();
    const decisionId = decided!.id;
    expect(durable.autoApproval?.grant).toMatchObject({
      enabled: true,
      used: 0,
      version: 1,
    });
    expect(durable.autoApproval?.pending).toEqual([
      expect.objectContaining({
        id: "synthetic-request",
        node: "approve",
        nodeInstance: "approve:",
        materialVersion: fixture.materialVersion,
      }),
    ]);
    expect(model).toHaveBeenCalledTimes(1);
    fixture.createGate.resolve(fixture.handle);
    const siblingMode = await race.waitForSiblingCheckpoint();
    expect(["entered", "queued"]).toContain(siblingMode);
    released = true;
    race.releaseTarget();
    await boundedWait(settled.promise, "decision race settled", 5000);
    await race.waitForSiblingBranch();
    const final = runner.inspect(fixture.parent.id, fixture.runId)!;
    const saved = (await fixture.store.load(fixture.runId))!.run;
    expect(model).toHaveBeenCalledTimes(1);
    expect(final.status).toBe("done");
    expect(saved.status).toBe("done");
    expect(approvalFundsSnapshot(final)).toEqual(approvalFundsSnapshot(saved));
    for (const snapshot of [final, saved]) {
      expect(snapshot.autoApproval?.grant).toMatchObject({
        enabled: true,
        used: 1,
        version: 1,
      });
      expect(snapshot.autoApproval?.decisions).toHaveLength(1);
      expect(snapshot.autoApproval?.decisions?.[0]).toMatchObject({
        id: decisionId,
        requestId: "synthetic-request",
        node: "approve",
        nodeInstance: "approve:",
        materialVersion: fixture.materialVersion,
        decidedAt: 600,
        source: "model",
        model: "fake-judge",
        rationale: "durable decision across checkpoint",
        approvedItemIds: ["op-1"],
        manualItemIds: [],
        outcome: "auto-approved",
        grantVersion: 1,
        receipt: {
          consumedAt: 600,
          grantVersion: 1,
          remainingUses: 0,
          itemIds: ["op-1"],
        },
      });
      expect(snapshot.autoApproval?.pending).toEqual([]);
      expect(snapshot.execution?.find((entry) => entry.key === "approve")).toMatchObject({
        status: "done",
        decision: true,
      });
      expect(snapshot.execution?.find((entry) => entry.key === "approve")?.answer).toContain(
        "durable decision across checkpoint",
      );
      expect(snapshot.execution?.find((entry) => entry.key === "sibling")).toMatchObject({
        status: "done",
        agentId: fixture.workerId,
      });
      expect(snapshot.members?.find((member) => member.agentId === fixture.workerId)).toBeTruthy();
    }
    const answer = final.execution?.find((entry) => entry.key === "approve")?.answer ?? "";
    expect(answer).toMatch(/模型自动审批/);
    expect(await fixture.store.read(fixture.runId, "approval.json")).toBe(answer);
    for (const event of [
      "target:save-enter",
      "target:atomic-write",
      "target:load",
      "target:release",
      "sibling:checkpoint-enqueue",
      "sibling:save-enter",
      "sibling:atomic-write",
    ])
      expect(race.events).toContain(event);
    expect(race.events.some((event) => event.startsWith("publish:"))).toBe(true);
    await boundedWait(runner.dispose(), "decision runner dispose", 5000);
    race.restore();
    const reopenModel = vi.fn(async () => {
      throw new Error("the settled decision must not be evaluated again");
    });
    const reopened = new Orchestration(fixture.root, {
      now: () => 601,
      approvalModel: reopenModel as never,
    });
    try {
      await reopened.restore(fixture.paseo);
      expect(reopenModel).not.toHaveBeenCalled();
      const memory = reopened.inspect(fixture.parent.id, fixture.runId)!;
      const disk = (await fixture.store.load(fixture.runId))!.run;
      expect(memory.status).toBe("done");
      expect(approvalFundsSnapshot(memory)).toEqual(approvalFundsSnapshot(disk));
      expect(memory.autoApproval?.grant).toMatchObject({
        enabled: true,
        used: 1,
        version: 1,
      });
      expect(memory.autoApproval?.decisions).toHaveLength(1);
      expect(memory.autoApproval?.decisions?.[0]).toMatchObject({
        id: decisionId,
        rationale: "durable decision across checkpoint",
        receipt: {
          consumedAt: 600,
          grantVersion: 1,
          remainingUses: 0,
          itemIds: ["op-1"],
        },
      });
      expect(memory.autoApproval?.pending).toEqual([]);
      const reopenedAnswer =
        memory.execution?.find((entry) => entry.key === "approve")?.answer ?? "";
      expect(reopenedAnswer).toBe(answer);
      expect(await fixture.store.read(fixture.runId, "approval.json")).toBe(reopenedAnswer);
      expect(memory.execution?.find((entry) => entry.key === "sibling")).toMatchObject({
        status: "done",
        agentId: fixture.workerId,
      });
    } finally {
      await boundedWait(reopened.dispose(), "decision reopen dispose", 5000);
    }
  } finally {
    settleObserver.abort();
    race.releaseTarget();
    fixture.createGate.resolve(fixture.handle);
    race.restore();
    if (opening) await opening.catch(() => undefined);
    await boundedWait(
      runner.dispose().catch(() => undefined),
      "decision dispose",
      5000,
    );
  }
});

// eslint-disable-next-line complexity
test("R20.3 preserves the consumption receipt across a concurrent structured checkpoint", async () => {
  const fixture = await approvalCheckpointFixture({
    nodes: [
      {
        kind: "parallel",
        id: "group",
        label: "Group",
        branches: [
          [
            {
              kind: "approval",
              id: "approve",
              label: "Approve",
              question: "Run?",
              output: "approval.json",
            },
          ],
          [{ kind: "create-agent", id: "sibling", label: "Sibling", access: "read-only" }],
        ],
      },
    ],
    args: () => ({
      autoApprovalRequest: {
        id: "synthetic-request",
        runId: "filled",
        node: "filled",
        nodeInstance: "filled",
        materialVersion: "filled",
        createdAt: 1,
        items: [raceItem()],
      },
    }),
    autoApproval: (materialVersion) => ({
      grant: {
        enabled: true,
        operations: ["isolated-test"],
        files: [],
        environments: ["isolated"],
        maxUses: 1,
        used: 0,
        version: 1,
        source: "user",
        updatedAt: 1,
      },
      decisions: [
        {
          id: "decision-approve",
          requestId: "synthetic-request",
          node: "approve",
          nodeInstance: "approve:",
          materialVersion,
          decidedAt: 1,
          source: "model",
          grantVersion: 1,
          model: "fake-judge",
          rationale: "persisted decision before checkpoint",
          approvedItemIds: ["op-1"],
          manualItemIds: [],
          outcome: "auto-approved",
        },
      ],
      pending: [],
    }),
  });
  const model = vi.fn(async () => {
    throw new Error("the stored decision must not call the approval model");
  });
  const runner = new Orchestration(fixture.root, { now: () => 700, approvalModel: model as never });
  const race = installApprovalCheckpointRace({
    runner,
    parentId: fixture.parent.id,
    runId: fixture.runId,
    siblingAgentId: fixture.workerId,
    matchTarget: (snapshot) =>
      snapshot.autoApproval?.grant?.used === 1 &&
      Boolean(
        snapshot.autoApproval.decisions?.some(
          (decision) => decision.id === "decision-approve" && decision.receipt !== undefined,
        ),
      ),
  });
  const settleObserver = new AbortController();
  const settled = Promise.withResolvers<void>();
  let released = false;
  runner.observe(
    fixture.parent.id,
    (snapshot) => {
      if (!snapshot || snapshot.id !== fixture.runId || !released) return;
      if (
        ["done", "failed", "canceled"].includes(snapshot.status) ||
        snapshot.autoApproval?.grant?.used === 0 ||
        snapshot.autoApproval?.decisions?.find((decision) => decision.id === "decision-approve")
          ?.receipt === undefined
      )
        settled.resolve();
    },
    settleObserver.signal,
    fixture.runId,
  );
  let opening: Promise<void> | undefined;
  try {
    opening = runner.restore(fixture.paseo);
    await opening;
    await boundedWait(race.targetEntered, "consumption save held", 5000);
    const durable = (await fixture.store.load(fixture.runId))!.run;
    expect(durable.autoApproval?.grant).toMatchObject({
      enabled: true,
      used: 1,
      version: 1,
    });
    expect(durable.autoApproval?.decisions).toHaveLength(1);
    expect(durable.autoApproval?.decisions?.[0]).toMatchObject({
      id: "decision-approve",
      requestId: "synthetic-request",
      node: "approve",
      nodeInstance: "approve:",
      materialVersion: fixture.materialVersion,
      decidedAt: 1,
      source: "model",
      model: "fake-judge",
      rationale: "persisted decision before checkpoint",
      approvedItemIds: ["op-1"],
      manualItemIds: [],
      outcome: "auto-approved",
      grantVersion: 1,
      receipt: {
        consumedAt: 700,
        grantVersion: 1,
        remainingUses: 0,
        itemIds: ["op-1"],
      },
    });
    expect(durable.execution?.find((entry) => entry.key === "approve")).toMatchObject({
      status: "waiting",
    });
    expect(durable.execution?.find((entry) => entry.key === "approve")?.answer).toBeUndefined();
    await expect(fixture.store.read(fixture.runId, "approval.json")).rejects.toThrow();
    expect(model).not.toHaveBeenCalled();
    fixture.createGate.resolve(fixture.handle);
    const siblingMode = await race.waitForSiblingCheckpoint();
    expect(["entered", "queued"]).toContain(siblingMode);
    released = true;
    race.releaseTarget();
    await boundedWait(settled.promise, "consumption race settled", 5000);
    await race.waitForSiblingBranch();
    const final = runner.inspect(fixture.parent.id, fixture.runId)!;
    const saved = (await fixture.store.load(fixture.runId))!.run;
    expect(model).not.toHaveBeenCalled();
    expect(fixture.create).toHaveBeenCalledTimes(1);
    expect(final.status).toBe("done");
    expect(saved.status).toBe("done");
    expect(approvalFundsSnapshot(final)).toEqual(approvalFundsSnapshot(saved));
    for (const snapshot of [final, saved]) {
      expect(snapshot.autoApproval?.grant).toMatchObject({
        enabled: true,
        used: 1,
        version: 1,
      });
      expect(snapshot.autoApproval?.decisions).toHaveLength(1);
      expect(snapshot.autoApproval?.decisions?.[0]).toMatchObject({
        id: "decision-approve",
        requestId: "synthetic-request",
        node: "approve",
        nodeInstance: "approve:",
        materialVersion: fixture.materialVersion,
        decidedAt: 1,
        source: "model",
        grantVersion: 1,
        model: "fake-judge",
        rationale: "persisted decision before checkpoint",
        approvedItemIds: ["op-1"],
        manualItemIds: [],
        outcome: "auto-approved",
        receipt: {
          consumedAt: 700,
          grantVersion: 1,
          remainingUses: 0,
          itemIds: ["op-1"],
        },
      });
      expect(snapshot.autoApproval?.pending).toEqual([]);
      expect(snapshot.execution?.find((entry) => entry.key === "approve")).toMatchObject({
        status: "done",
        decision: true,
      });
      expect(snapshot.execution?.find((entry) => entry.key === "approve")?.answer).toContain(
        "persisted decision before checkpoint",
      );
      expect(snapshot.execution?.find((entry) => entry.key === "sibling")).toMatchObject({
        status: "done",
        agentId: fixture.workerId,
      });
      expect(snapshot.members?.find((member) => member.agentId === fixture.workerId)).toBeTruthy();
    }
    const answer = final.execution?.find((entry) => entry.key === "approve")?.answer ?? "";
    expect(answer).toMatch(/模型自动审批/);
    expect(await fixture.store.read(fixture.runId, "approval.json")).toBe(answer);
    for (const event of [
      "target:save-enter",
      "target:atomic-write",
      "target:load",
      "target:release",
      "sibling:checkpoint-enqueue",
      "sibling:save-enter",
      "sibling:atomic-write",
    ])
      expect(race.events).toContain(event);
    expect(race.events.some((event) => event.startsWith("publish:"))).toBe(true);
    await boundedWait(runner.dispose(), "consumption runner dispose", 5000);
    race.restore();
    const reopenModel = vi.fn(async () => {
      throw new Error("the consumed decision must not be re-evaluated");
    });
    const reopened = new Orchestration(fixture.root, {
      now: () => 701,
      approvalModel: reopenModel as never,
    });
    try {
      await reopened.restore(fixture.paseo);
      expect(reopenModel).not.toHaveBeenCalled();
      expect(fixture.create).toHaveBeenCalledTimes(1);
      const memory = reopened.inspect(fixture.parent.id, fixture.runId)!;
      const disk = (await fixture.store.load(fixture.runId))!.run;
      expect(memory.status).toBe("done");
      expect(approvalFundsSnapshot(memory)).toEqual(approvalFundsSnapshot(disk));
      expect(memory.autoApproval?.grant).toMatchObject({
        enabled: true,
        used: 1,
        version: 1,
      });
      expect(memory.autoApproval?.decisions).toHaveLength(1);
      expect(memory.autoApproval?.decisions?.[0]).toMatchObject({
        id: "decision-approve",
        rationale: "persisted decision before checkpoint",
        receipt: {
          consumedAt: 700,
          grantVersion: 1,
          remainingUses: 0,
          itemIds: ["op-1"],
        },
      });
      expect(memory.autoApproval?.pending).toEqual([]);
      const reopenedAnswer =
        memory.execution?.find((entry) => entry.key === "approve")?.answer ?? "";
      expect(reopenedAnswer).toBe(answer);
      expect(await fixture.store.read(fixture.runId, "approval.json")).toBe(reopenedAnswer);
      expect(memory.execution?.find((entry) => entry.key === "sibling")).toMatchObject({
        status: "done",
        agentId: fixture.workerId,
      });
      const replayed = submitAutoApproval(disk.autoApproval!, {
        requestId: "synthetic-request",
        nodeInstance: "approve:",
        materialVersion: fixture.materialVersion,
        now: 702,
      });
      expect(replayed.state.grant?.used).toBe(1);
      expect(replayed.state.decisions).toHaveLength(1);
      expect(replayed.state.decisions?.[0]?.receipt).toEqual({
        consumedAt: 700,
        grantVersion: 1,
        remainingUses: 0,
        itemIds: ["op-1"],
      });
      expect(replayed.state).toEqual(disk.autoApproval);
    } finally {
      await boundedWait(reopened.dispose(), "consumption reopen dispose", 5000);
    }
  } finally {
    settleObserver.abort();
    race.releaseTarget();
    fixture.createGate.resolve(fixture.handle);
    race.restore();
    if (opening) await opening.catch(() => undefined);
    await boundedWait(
      runner.dispose().catch(() => undefined),
      "consumption dispose",
      5000,
    );
  }
});

// eslint-disable-next-line complexity
function installFakeClockTimers(start = 1000) {
  const realSetTimeout = globalThis.setTimeout;
  const state = { now: start };
  let nextTimerId = 0;
  const timers = new Map<number, { due: number; callback: () => void; handle: object }>();
  const handlesToIds = new Map<object, number>();
  const dateNow = vi.spyOn(Date, "now").mockImplementation(() => state.now);
  const timeoutSpy = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((callback: TimerHandler, milliseconds?: number, ...args: unknown[]) => {
      const id = ++nextTimerId;
      const handle = {
        unref() {
          return this;
        },
        ref() {
          return this;
        },
      };
      timers.set(id, {
        due: state.now + Math.max(0, Number(milliseconds ?? 0)),
        callback: () => {
          if (typeof callback === "function") callback(...args);
        },
        handle,
      });
      handlesToIds.set(handle, id);
      return handle as unknown as ReturnType<typeof setTimeout>;
    });
  const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation((handle) => {
    if (typeof handle !== "object" || handle === null) return;
    const id = handlesToIds.get(handle);
    if (id === undefined) return;
    timers.delete(id);
    handlesToIds.delete(handle);
  });
  const advanceTo = (target: number) => {
    state.now = Math.max(state.now, target);
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.due <= state.now)
        .sort((left, right) => left[1].due - right[1].due)[0];
      if (!due) break;
      const [id, timer] = due;
      timers.delete(id);
      handlesToIds.delete(timer.handle);
      timer.callback();
    }
  };
  return {
    state,
    realSetTimeout,
    advanceTo,
    advance: (ms: number) => advanceTo(state.now + ms),
    restore: () => {
      timers.clear();
      handlesToIds.clear();
      clearTimeoutSpy.mockRestore();
      timeoutSpy.mockRestore();
      dateNow.mockRestore();
    },
  };
}

async function waitRealUntil(
  predicate: () => boolean | Promise<boolean>,
  realSetTimeout: typeof setTimeout,
  attempts = 200,
  interval = 10,
) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await predicate()) return true;
    await new Promise<void>((resolve) => realSetTimeout(resolve, interval));
  }
  return predicate();
}

interface CreationRecoveryOptions {
  includeGate?: boolean;
  parallelSibling?: boolean;
  accepted?: boolean;
  exposeWorker?: boolean;
  emitSnapshot?: "none" | "accepted" | "completed" | "failed";
  query?: (entry: AcpRecoveryEntry) => unknown;
  probeError?: string;
  probeReply?: string;
  firstError?: string;
  legacyHost?: boolean;
  probeShape?: "both" | "restricted" | "legacy" | "none";
}

// eslint-disable-next-line complexity
async function startCreationRecovery(options: CreationRecoveryOptions) {
  const clock = installFakeClockTimers(1000);
  try {
    let runner: Orchestration | undefined;
    const fixture = await retryFixture(undefined, async (root) => {
      runner = new Orchestration(root, { now: () => clock.state.now, random: () => 0 });
      return runner;
    });
    const activeRunner = fixture.runner;
    const root = fixture.root;
    const workers = new Map<string, PaseoAgentHandle>();
    const agentsList: Array<Record<string, unknown>> = [];
    const turns = new Map<string, { name: string; prompt: string }>();
    const siblingDone = Promise.withResolvers<void>();
    const creationSnapshots = new Map<string, Record<string, unknown>>();
    const logs = {
      observations: [] as Array<{ kind: string; idempotencyKey: string }>,
      observationsReleased: 0,
      createCalls: [] as Array<{
        idempotencyKey?: string;
        title?: string;
        config?: unknown;
        labels?: Record<string, string>;
        hasOnEvent: boolean;
      }>,
      acceptedWorkerCreates: 0,
      extraCreateKeys: [] as string[],
      starts: [] as Array<{ agent: string; prompt: string }>,
      probes: [] as Array<{
        prompt: string;
        tools: string;
        signalAborted: boolean;
        model?: string;
        thinking?: string;
      }>,
      modelSets: [] as string[],
      thinkingSets: [] as string[],
      queries: [] as Array<{ nodeKey?: string; sessionId?: string }>,
      listCalls: 0,
      firstBreak: "" as string,
    };
    let workerAgentId: string | undefined;
    let siblingHandle:
      | {
          id: string;
          refresh: () => Promise<{ agent: Record<string, unknown> }>;
        }
      | undefined;
    let workerHandle:
      | {
          id: string;
          refresh: () => Promise<{ agent: Record<string, unknown> }>;
        }
      | undefined;
    const makeAgent = (
      id: string,
      config: { provider?: string; thinkingOptionId?: string } | undefined,
    ) => {
      const providerModel = config?.provider ?? "codex";
      const slash = providerModel.indexOf("/");
      const provider = slash === -1 ? providerModel : providerModel.slice(0, slash);
      const fallback = providerModel === "codex" ? "test" : providerModel;
      const model = slash === -1 ? fallback : providerModel.slice(slash + 1);
      const thinking = config?.thinkingOptionId;
      return {
        id,
        cwd: root,
        provider,
        model,
        ...(thinking ? { thinkingOptionId: thinking } : {}),
        status: "idle",
        options: { sandbox_mode: "read-only", approval_policy: "never" },
        labels: {} as Record<string, string>,
        archivedAt: undefined as number | undefined,
      };
    };
    const makeHandle: (agent: Record<string, unknown>, name: string) => PaseoAgentHandle = (
      agent,
      name,
    ) => {
      const id = String(agent.id);
      const handle = {
        id,
        refresh: async () => ({ agent }),
        startTurn: vi.fn(async (prompt: string) => {
          logs.starts.push({ agent: name, prompt });
          const turnId = randomUUID();
          turns.set(turnId, { name, prompt });
          return turnId;
        }),
        waitForFinish: vi.fn(async (_timeout: number, turnId: string) => {
          const info = turns.get(turnId);
          if (!info) throw new Error("Unknown synthetic turn");
          if (info.name === "sibling") {
            await activeRunner.writeArtifact(id, "other.md", "sibling done", { turnId });
            return { status: "idle", lastMessage: "Other done" };
          }
          await activeRunner.writeArtifact(id, "result.md", "worked " + info.name, { turnId });
          return { status: "idle", lastMessage: "Work done" };
        }),
        timeline: { refetch: async () => ({ entries: [] }) },
        closeSession: vi.fn(async () => {}),
        workflowProbe: "no-tools-with-abort",
        queryWorkflowRound: vi.fn(async (entry: AcpRecoveryEntry) => {
          logs.queries.push({ nodeKey: entry.nodeKey, sessionId: entry.sessionId });
          return options.query
            ? options.query(entry)
            : {
                receipt: "missing",
                sameSession: true,
                hasResult: false,
                artifactVersionMatches: true,
              };
        }),
        setModel: vi.fn(async (model: string) => {
          logs.modelSets.push(model);
          agent.model = model;
        }),
        setOptions: vi.fn(async ({ thinkingOptionId }: { thinkingOptionId: string }) => {
          logs.thinkingSets.push(thinkingOptionId);
          agent.thinkingOptionId = thinkingOptionId;
        }),
        run: vi.fn(
          async (
            prompt: string,
            runOptions: { tools?: string; signal?: AbortSignal; timeoutMs?: number },
          ) => {
            logs.probes.push({
              prompt,
              tools: runOptions.tools ?? "",
              signalAborted: runOptions.signal?.aborted ?? false,
              model: typeof agent.model === "string" ? agent.model : undefined,
              thinking:
                typeof agent.thinkingOptionId === "string" ? agent.thinkingOptionId : undefined,
            });
            if (options.probeError) throw new Error(options.probeError);
            return {
              status: "idle",
              lastMessage: options.probeReply ?? "OK",
              model: agent.model,
              thinking: agent.thinkingOptionId,
              thinkingOptionId: agent.thinkingOptionId,
              turnUnavailable: false,
            } as never;
          },
        ),
        restrictedProbe: vi.fn(
          async (probeRequest: { prompt: string; timeoutMs?: number; signal?: AbortSignal }) => {
            probeRequest.signal?.throwIfAborted();
            logs.probes.push({
              prompt: probeRequest.prompt,
              tools: "disabled",
              signalAborted: probeRequest.signal?.aborted ?? false,
              model: typeof agent.model === "string" ? agent.model : undefined,
              thinking:
                typeof agent.thinkingOptionId === "string" ? agent.thinkingOptionId : undefined,
            });
            if (options.probeError) throw new Error(options.probeError);
            if (probeRequest.signal?.aborted) throw new Error("Probe canceled.");
            return {
              reply: options.probeReply ?? "OK",
              complete: true,
              provider: typeof agent.provider === "string" ? agent.provider : undefined,
              model: typeof agent.model === "string" ? agent.model : null,
              thinkingOptionId:
                typeof agent.thinkingOptionId === "string" ? agent.thinkingOptionId : null,
            };
          },
        ),
      };
      const probeShape = options.probeShape ?? "both";
      const mutable = handle as unknown as Record<string, unknown>;
      if (probeShape === "restricted" || probeShape === "none") {
        delete mutable.workflowProbe;
        delete mutable.queryWorkflowRound;
        delete mutable.run;
      }
      if (probeShape === "legacy" || probeShape === "none") {
        delete mutable.restrictedProbe;
      }
      return handle as unknown as PaseoAgentHandle;
    };
    let firstWorkerKey: string | undefined;
    function recordCreation(request: Record<string, unknown>) {
      const labels = (request.labels as Record<string, string> | undefined) ?? {};
      const member = labels["agent-orchestration/member"] ?? "";
      const key = typeof request.idempotencyKey === "string" ? request.idempotencyKey : "";
      const config = request.config as { provider?: string; thinkingOptionId?: string } | undefined;
      const onEvent =
        typeof request.onEvent === "function"
          ? (request.onEvent as (snapshot: unknown) => void)
          : undefined;
      logs.createCalls.push({
        ...(key ? { idempotencyKey: key } : {}),
        ...(typeof request.title === "string" ? { title: request.title } : {}),
        ...(config ? { config } : {}),
        labels,
        hasOnEvent: Boolean(onEvent),
      });
      return { labels, member, key, config, onEvent };
    }
    // eslint-disable-next-line complexity
    const create = vi.fn(async (request: Record<string, unknown>) => {
      const { labels, member, key, config, onEvent } = recordCreation(request);
      if (member === "sibling") {
        if (!siblingHandle) {
          const agent = makeAgent(
            typeof request.agentId === "string" ? request.agentId : randomUUID(),
            config,
          );
          agent.labels = { ...labels };
          agentsList.push(agent);
          siblingHandle = makeHandle(agent, "sibling") as unknown as typeof siblingHandle;
          workers.set(agent.id, siblingHandle as unknown as PaseoAgentHandle);
        }
        return siblingHandle as unknown as PaseoAgentHandle;
      }
      if (member === "worker") {
        if (!firstWorkerKey) {
          firstWorkerKey = key;
          if (options.accepted !== false) {
            const agent = makeAgent(
              typeof request.agentId === "string" ? request.agentId : randomUUID(),
              config,
            );
            agent.labels = { ...labels };
            agentsList.push(agent);
            workerAgentId = agent.id;
            workerHandle = makeHandle(agent, "worker") as unknown as typeof workerHandle;
            workers.set(agent.id, workerHandle as unknown as PaseoAgentHandle);
            logs.acceptedWorkerCreates += 1;
          }
          if (options.emitSnapshot && options.emitSnapshot !== "none") {
            const snapshot = {
              kind: "agent",
              idempotencyKey: key,
              revision: 1,
              phase: options.emitSnapshot,
              workspaceId: null,
              agentId: workerAgentId ?? null,
              error: null,
              outcomeUnknown: false,
            } as const;
            if (workerAgentId && workerHandle) {
              creationSnapshots.set(`agent:${key}`, snapshot);
            }
            onEvent?.(snapshot as never);
          }
          if (options.parallelSibling) await siblingDone.promise;
          logs.firstBreak = options.firstBreak ?? "create-agent-threw";
          throw new Error(options.firstError ?? "ACP session does not expose model configuration");
        }
        if (key === firstWorkerKey) {
          if (workerHandle) return workerHandle as unknown as PaseoAgentHandle;
          throw new Error(options.firstError ?? "ACP session does not expose model configuration");
        }
        logs.extraCreateKeys.push(key);
        const agent = makeAgent(
          typeof request.agentId === "string" ? request.agentId : randomUUID(),
          config,
        );
        agent.labels = { ...labels };
        agentsList.push(agent);
        const extra = makeHandle(agent, "extra");
        workers.set(agent.id, extra);
        return extra;
      }
      logs.extraCreateKeys.push(key);
      const agent = makeAgent(
        typeof request.agentId === "string" ? request.agentId : randomUUID(),
        config,
      );
      agent.labels = { ...labels };
      agentsList.push(agent);
      const extra = makeHandle(agent, "extra");
      workers.set(agent.id, extra);
      return extra;
    });
    const list = vi.fn(async () => {
      logs.listCalls += 1;
      return {
        entries: agentsList
          .filter(
            (agent) =>
              !(
                options.exposeWorker === false &&
                (agent.labels as Record<string, string>)["agent-orchestration/member"] === "worker"
              ),
          )
          .map((agent) => ({ agent, project: null })),
        pageInfo: { nextCursor: null },
      };
    });
    const observeCreation = vi.fn(
      (input: { kind?: "agent" | "workspace"; idempotencyKey: string; onEvent?: unknown }) => {
        const kind = input.kind ?? "agent";
        logs.observations.push({ kind, idempotencyKey: input.idempotencyKey });
        if (options.accepted === false && kind === "agent") {
          return {
            ready: Promise.resolve(null),
            snapshot: () => null,
            subscribe: () => () => {},
            release: async () => {
              logs.observationsReleased += 1;
            },
          };
        }
        const initial = creationSnapshots.get(`${kind}:${input.idempotencyKey}`) ?? null;
        const listeners = new Set<(snapshot: unknown) => void>();
        let latest = initial;
        return {
          ready: Promise.resolve(initial),
          snapshot: () => latest,
          subscribe(listener: (snapshot: unknown) => void) {
            listeners.add(listener);
            if (latest) listener(latest);
            return () => listeners.delete(listener);
          },
          release: async () => {
            logs.observationsReleased += 1;
            listeners.clear();
            latest = null;
          },
        };
      },
    );
    const originalRef = fixture.paseo.agents.ref;
    fixture.paseo.agents.create = create as never;
    fixture.paseo.agents.list = list as never;
    if (!options.legacyHost) fixture.paseo.agents.observeCreation = observeCreation as never;
    fixture.paseo.agents.ref = ((id: unknown) => {
      if (typeof id === "string" && workers.has(id)) return workers.get(id)!;
      return originalRef(id as never);
    }) as never;
    Object.assign(fixture.paseo.providers, {
      listModels: vi.fn(async () => ({
        models: [{ id: "test" }, { id: "gemini", thinkingOptions: [{ id: "high" }] }],
      })),
    });
    const workerNode = {
      kind: "create-agent" as const,
      id: "worker",
      label: "Worker",
      access: "read-only" as const,
      model: "gemini",
      thinking: "high",
    };
    const workNode = {
      kind: "agent-turn" as const,
      id: "work",
      label: "Work",
      agent: "worker",
      prompt: "Publish result",
      outputs: ["result.md"],
    };
    const nodes: WorkflowDefinition["nodes"] = [];
    if (options.includeGate) {
      nodes.push({
        kind: "approval",
        id: "gate",
        label: "Gate",
        question: "Proceed?",
        output: "approval.json",
      });
    }
    if (options.parallelSibling) {
      nodes.push(
        {
          kind: "create-agent",
          id: "sibling",
          label: "Sibling",
          access: "read-only",
        },
        {
          kind: "parallel",
          id: "branches",
          label: "Branches",
          branches: [
            [workerNode, workNode],
            [
              {
                kind: "agent-turn",
                id: "other",
                label: "Other",
                agent: "sibling",
                prompt: "Publish other",
                outputs: ["other.md"],
              },
            ],
          ],
        },
      );
    } else {
      nodes.push(workerNode, workNode);
    }
    fixture.nodes.splice(0, fixture.nodes.length, ...nodes);
    const script = workflowSource({ version: 1, nodes });
    await activeRunner.launch(
      fixture.parent.id,
      { mode: "workflow", request: "Creation recovery", script, forceReview: true },
      fixture.paseo,
    );
    const review = activeRunner.inspect(fixture.parent.id);
    if (!review) throw new Error("Workflow review was not created");
    const runId = review.id;
    const inspect = () => activeRunner.inspect(fixture.parent.id, runId)!;
    await activeRunner.approve(fixture.parent.id, runId, review.digest, {
      autoRetry: true,
      autoOptimize: false,
    });
    if (options.parallelSibling) {
      void (async () => {
        for (let attempt = 0; attempt < 400; attempt++) {
          const saved = await fixture.store.load(runId).catch(() => undefined);
          if (
            saved?.run.execution?.some((step) => step.key === "other" && step.status === "done")
          ) {
            siblingDone.resolve();
            return;
          }
          await new Promise<void>((resolve) => clock.realSetTimeout(resolve, 10));
        }
      })();
    }
    if (options.includeGate) {
      const waiting = await waitRealUntil(
        () => inspect()?.execution?.find((step) => step.key === "gate")?.status === "waiting",
        clock.realSetTimeout,
        200,
        10,
      );
      if (!waiting) throw new Error("Gate did not reach waiting state");
      await activeRunner.answer(
        fixture.parent.id,
        runId,
        "gate",
        JSON.stringify({ approved: true, values: {}, comment: "keep approval" }),
      );
    }
    const registered = await waitRealUntil(
      () => {
        const current = inspect();
        return (
          current?.status === "failed" &&
          (current.acpRecovery?.entries?.length ?? 0) > 0 &&
          (!options.parallelSibling ||
            current.execution?.find((step) => step.key === "other")?.status === "done")
        );
      },
      clock.realSetTimeout,
      400,
      10,
    );
    if (!registered) {
      throw new Error(
        "Creation failure did not register recovery: " +
          JSON.stringify({ status: inspect()?.status, logs: logs.firstBreak }),
      );
    }
    return {
      root,
      store: fixture.store,
      parent: fixture.parent,
      paseo: fixture.paseo,
      runner: activeRunner,
      runId,
      clock,
      logs,
      inspect,
      workerAgentId,
      dispose: async () => {
        try {
          await activeRunner.dispose();
        } finally {
          clock.restore();
        }
      },
    };
  } catch (error) {
    clock.restore();
    throw error;
  }
}

async function driveCreationRecovery(
  fixture: Awaited<ReturnType<typeof startCreationRecovery>>,
  predicate: () => boolean,
  maxTurns = 80,
) {
  for (let turn = 0; turn < maxTurns; turn++) {
    if (predicate()) return true;
    const run = fixture.inspect();
    const entries = run.acpRecovery?.entries ?? [];
    if (entries.some((entry) => entry.status === "probing")) {
      await new Promise<void>((resolve) => fixture.clock.realSetTimeout(resolve, 10));
      continue;
    }
    const due = entries
      .filter((entry) => entry.status === "waiting" && entry.nextRetryAt !== undefined)
      .map((entry) => entry.nextRetryAt!);
    if (due.length) {
      fixture.clock.advanceTo(Math.max(fixture.clock.state.now + 1, Math.min(...due)));
    } else {
      fixture.clock.advance(500);
    }
    await new Promise<void>((resolve) => fixture.clock.realSetTimeout(resolve, 10));
  }
  return predicate();
}

test("default ACP recovers a create-agent model configuration error without sessionId", async () => {
  const fixture = await startCreationRecovery({
    includeGate: true,
    accepted: true,
    exposeWorker: true,
    emitSnapshot: "accepted",
    firstError: "ACP session does not expose model configuration",
  });
  try {
    const failed = fixture.inspect();
    expect(failed.status).toBe("failed");
    expect(failed.acpRecovery?.entries).toHaveLength(1);
    const entry = failed.acpRecovery!.entries[0]!;
    expect(entry.nodeKey).toBe("worker");
    expect(entry.cause).toBe("model-configuration");
    expect(fixture.logs.acceptedWorkerCreates).toBe(1);
    const finished = await driveCreationRecovery(
      fixture,
      () => fixture.inspect().status === "done",
    );
    expect(finished).toBe(true);
    const final = fixture.inspect();
    expect(final.status).toBe("done");
    expect(final.acpRecovery?.entries).toHaveLength(1);
    expect(final.acpRecovery?.entries[0]?.nodeKey).toBe("worker");
    expect(fixture.logs.acceptedWorkerCreates).toBe(1);
    const workerCreateKeys = fixture.logs.createCalls
      .filter((call) => call.labels?.["agent-orchestration/member"] === "worker")
      .map((call) => call.idempotencyKey);
    expect(new Set(workerCreateKeys).size).toBe(1);
    expect(fixture.logs.extraCreateKeys).toEqual([]);
    expect(fixture.logs.modelSets.length).toBeGreaterThanOrEqual(1);
    expect(fixture.logs.modelSets.every((model) => model === "gemini")).toBe(true);
    expect(fixture.logs.thinkingSets.length).toBeGreaterThanOrEqual(1);
    expect(fixture.logs.thinkingSets.every((level) => level === "high")).toBe(true);
    expect(fixture.logs.probes.length).toBeGreaterThanOrEqual(1);
    expect(
      fixture.logs.probes.every(
        (probe) =>
          probe.prompt === ACP_PROBE_PROMPT &&
          probe.tools === "disabled" &&
          probe.model === "gemini" &&
          probe.thinking === "high" &&
          probe.signalAborted === false,
      ),
    ).toBe(true);
    const workStarts = fixture.logs.starts.filter((start) => start.agent === "worker");
    expect(workStarts).toHaveLength(1);
    expect(workStarts[0]?.prompt).toContain("Publish result");
    const saved = (await fixture.store.load(fixture.runId))!.run;
    expect(saved.status).toBe("done");
    expect(saved.sharedDirectory).toBeDefined();
    expect(await fixture.store.read(fixture.runId, "approval.json")).toContain("keep approval");
    expect(await fixture.store.read(fixture.runId, "result.md")).toContain("worked worker");
    const workerStep = saved.execution?.find((step) => step.key === "worker");
    expect(workerStep?.status).toBe("done");
    expect(workerStep?.agentId).toBe(fixture.workerAgentId);
    expect(saved.execution?.find((step) => step.key === "work")?.status).toBe("done");
  } finally {
    await fixture.dispose();
  }

  const legacy = await startCreationRecovery({
    accepted: true,
    exposeWorker: true,
    emitSnapshot: "accepted",
    firstError: "ACP session does not expose model configuration",
    legacyHost: true,
  });
  try {
    const unsupported = await driveCreationRecovery(
      legacy,
      () => legacy.inspect().acpRecovery?.entries[0]?.status === "manual",
    );
    expect(unsupported).toBe(true);
    const entry = legacy.inspect().acpRecovery?.entries[0];
    expect(entry?.status).toBe("manual");
    expect(entry?.lastError).toMatch(/unsupported|observation/i);
    expect(legacy.logs.probes).toHaveLength(0);
    expect(legacy.logs.starts.filter((start) => start.agent === "worker")).toHaveLength(0);
    expect(legacy.logs.acceptedWorkerCreates).toBe(1);
    expect(legacy.logs.extraCreateKeys).toEqual([]);
    expect(legacy.inspect().status).toBe("failed");
    await expect(legacy.store.read(legacy.runId, "result.md")).rejects.toThrow();
  } finally {
    await legacy.dispose();
  }
});

async function advanceUnknownCreation(fixture: Awaited<ReturnType<typeof startCreationRecovery>>) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const entries = fixture.inspect().acpRecovery?.entries ?? [];
    const nextRetry = entries
      .filter((entry) => entry.status === "waiting" && entry.nextRetryAt !== undefined)
      .map((entry) => entry.nextRetryAt!);
    if (nextRetry.length)
      fixture.clock.advanceTo(Math.max(fixture.clock.state.now + 1, Math.min(...nextRetry)));
    await new Promise<void>((resolve) => fixture.clock.realSetTimeout(resolve, 20));
  }
}
// eslint-disable-next-line complexity
test("unresolved or canceled ACP creation never dispatches twice", async () => {
  const scenarios = [
    {
      name: "unknown",
      options: {
        accepted: false,
        exposeWorker: false,
        emitSnapshot: "none" as const,
        query: () => ({
          receipt: "unknown",
          sameSession: true,
          hasResult: false,
          artifactVersionMatches: false,
        }),
      },
      expectation: "unknown",
    },
    {
      name: "received",
      options: {
        accepted: true,
        exposeWorker: true,
        emitSnapshot: "accepted" as const,
        query: () => ({
          receipt: "running",
          sameSession: true,
          hasResult: false,
          artifactVersionMatches: true,
        }),
      },
      expectation: "received",
    },
    {
      name: "completed-same-version",
      options: {
        accepted: true,
        exposeWorker: true,
        emitSnapshot: "completed" as const,
        query: () => ({
          receipt: "completed",
          sameSession: true,
          hasResult: true,
          artifactVersionMatches: true,
          result: "Already created child",
        }),
      },
      expectation: "reuse",
    },
    {
      name: "completed-different-version",
      options: {
        accepted: true,
        exposeWorker: true,
        emitSnapshot: "completed" as const,
        query: () => ({
          receipt: "completed",
          sameSession: true,
          hasResult: true,
          artifactVersionMatches: false,
        }),
      },
      expectation: "version",
    },
    {
      name: "permission-denied",
      options: {
        accepted: true,
        exposeWorker: true,
        emitSnapshot: "accepted" as const,
        query: () => ({
          receipt: "missing",
          sameSession: true,
          hasResult: false,
          artifactVersionMatches: true,
        }),
        probeError: "permission denied",
      },
      expectation: "manual",
    },
    {
      name: "cancel-during-backoff",
      options: {
        accepted: true,
        exposeWorker: true,
        emitSnapshot: "accepted" as const,
        query: () => ({
          receipt: "unknown",
          sameSession: true,
          hasResult: false,
          artifactVersionMatches: false,
        }),
      },
      expectation: "cancel",
    },
  ] as const;
  for (const scenario of scenarios) {
    const fixture = await startCreationRecovery({
      parallelSibling: true,
      ...scenario.options,
    });
    try {
      expect(fixture.inspect().status).toBe("failed");
      expect(fixture.logs.starts.filter((start) => start.agent === "sibling")).toHaveLength(1);
      expect(fixture.inspect().execution?.find((step) => step.key === "other")?.status).toBe(
        "done",
      );
      const persistedAtFailure = (await fixture.store.load(fixture.runId))!.run;
      expect(persistedAtFailure.execution?.find((step) => step.key === "other")).toMatchObject({
        status: "done",
      });
      expect(persistedAtFailure.execution?.find((step) => step.key === "worker")).toMatchObject({
        kind: "create-agent",
        status: "failed",
        error: "ACP session does not expose model configuration",
      });
      expect(persistedAtFailure.acpRecovery?.entries).toHaveLength(1);
      if (scenario.expectation === "unknown") {
        expect(fixture.logs.acceptedWorkerCreates).toBe(0);
        const beforeList = fixture.logs.listCalls;
        await advanceUnknownCreation(fixture);
        expect(fixture.logs.probes).toHaveLength(0);
        expect(fixture.logs.starts.filter((start) => start.agent === "worker")).toHaveLength(0);
        expect(fixture.logs.extraCreateKeys).toEqual([]);
        expect(fixture.logs.acceptedWorkerCreates).toBe(0);
        expect(fixture.logs.listCalls).toBeGreaterThanOrEqual(beforeList);
        expect(fixture.inspect().status).not.toBe("done");
      } else if (scenario.expectation === "received") {
        const queried = await driveCreationRecovery(
          fixture,
          () => fixture.logs.queries.length >= 1,
        );
        expect(queried).toBe(true);
        const entry = fixture.inspect().acpRecovery?.entries[0];
        expect(entry?.status).toBe("waiting");
        expect(entry?.lastError).toBe("still-running");
        await new Promise<void>((resolve) => fixture.clock.realSetTimeout(resolve, 40));
        expect(fixture.logs.probes).toHaveLength(0);
        expect(fixture.logs.starts.filter((start) => start.agent === "worker")).toHaveLength(0);
        expect(fixture.logs.acceptedWorkerCreates).toBe(1);
        expect(fixture.logs.extraCreateKeys).toEqual([]);
        expect(fixture.inspect().status).not.toBe("done");
      } else if (scenario.expectation === "reuse") {
        const finished = await driveCreationRecovery(
          fixture,
          () => fixture.inspect().status === "done",
        );
        expect(finished).toBe(true);
        expect(fixture.logs.probes).toHaveLength(0);
        expect(fixture.logs.acceptedWorkerCreates).toBe(1);
        expect(fixture.logs.extraCreateKeys).toEqual([]);
        expect(fixture.logs.starts.filter((start) => start.agent === "sibling")).toHaveLength(1);
        expect(fixture.logs.starts.filter((start) => start.agent === "worker")).toHaveLength(1);
        expect(await fixture.store.read(fixture.runId, "other.md")).toContain("sibling done");
        expect(await fixture.store.read(fixture.runId, "result.md")).toContain("worked worker");
      } else if (scenario.expectation === "version") {
        const queried = await driveCreationRecovery(
          fixture,
          () => fixture.logs.queries.length >= 1,
        );
        expect(queried).toBe(true);
        const entry = fixture.inspect().acpRecovery?.entries[0];
        expect(entry?.status).toBe("waiting");
        expect(entry?.lastError).toBe("completed-artifact-version-mismatch");
        await new Promise<void>((resolve) => fixture.clock.realSetTimeout(resolve, 40));
        expect(fixture.logs.probes).toHaveLength(0);
        expect(fixture.logs.starts.filter((start) => start.agent === "worker")).toHaveLength(0);
        expect(fixture.logs.acceptedWorkerCreates).toBe(1);
        expect(fixture.logs.extraCreateKeys).toEqual([]);
        expect(fixture.inspect().status).not.toBe("done");
      } else if (scenario.expectation === "manual") {
        const manual = await driveCreationRecovery(
          fixture,
          () => fixture.inspect().acpRecovery?.entries[0]?.status === "manual",
        );
        expect(manual).toBe(true);
        const entry = fixture.inspect().acpRecovery?.entries[0];
        expect(entry?.status).toBe("manual");
        expect(entry?.cause).toBe("permission");
        expect(entry?.lastError).toContain("permission denied");
        const probesAtManual = fixture.logs.probes.length;
        expect(probesAtManual).toBeGreaterThanOrEqual(1);
        fixture.clock.advance(120000);
        await new Promise<void>((resolve) => fixture.clock.realSetTimeout(resolve, 40));
        expect(fixture.logs.probes).toHaveLength(probesAtManual);
        expect(fixture.logs.starts.filter((start) => start.agent === "worker")).toHaveLength(0);
        expect(fixture.logs.acceptedWorkerCreates).toBe(1);
        expect(fixture.logs.extraCreateKeys).toEqual([]);
        expect(fixture.inspect().status).toBe("failed");
      } else {
        const queried = await driveCreationRecovery(
          fixture,
          () => fixture.logs.queries.length >= 1,
        );
        expect(queried).toBe(true);
        const queriesBeforeCancel = fixture.logs.queries.length;
        await fixture.runner.cancel(fixture.parent.id, fixture.runId);
        const canceled = await waitRealUntil(
          () => fixture.inspect().acpRecovery?.entries[0]?.status === "canceled",
          fixture.clock.realSetTimeout,
          100,
          10,
        );
        expect(canceled).toBe(true);
        expect(fixture.inspect().status).toBe("canceled");
        fixture.clock.advance(120000);
        await new Promise<void>((resolve) => fixture.clock.realSetTimeout(resolve, 50));
        expect(fixture.logs.queries).toHaveLength(queriesBeforeCancel);
        expect(fixture.logs.probes).toHaveLength(0);
        expect(fixture.logs.starts.filter((start) => start.agent === "worker")).toHaveLength(0);
        expect(fixture.logs.starts.filter((start) => start.agent === "sibling")).toHaveLength(1);
        expect(fixture.logs.acceptedWorkerCreates).toBe(1);
        expect(fixture.logs.extraCreateKeys).toEqual([]);
        expect(fixture.inspect().status).toBe("canceled");
      }
    } finally {
      await fixture.dispose();
    }
  }
});
