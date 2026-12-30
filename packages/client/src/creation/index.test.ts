import { expect, test } from "vitest";
import type {
  AgentSnapshotPayload,
  CreationSnapshot,
  WorkspaceDescriptorPayload,
} from "@getpaseo/protocol/messages";
import { CreationClient, type CreationResult } from "./index.js";

const workspace: WorkspaceDescriptorPayload = {
  id: "wks_0123456789abcdef",
  projectId: "project",
  projectDisplayName: "Project",
  projectRootPath: "/project",
  workspaceDirectory: "/project/worktree",
  projectKind: "git",
  workspaceKind: "worktree",
  name: "Worktree",
  status: "running",
  statusEnteredAt: null,
  activityAt: null,
  archivingAt: null,
  scripts: [],
};
const agent: AgentSnapshotPayload = {
  id: "00000000-0000-4000-8000-000000000001",
  workspaceId: workspace.id,
  provider: "codex",
  cwd: "/project/worktree",
  model: null,
  createdAt: "2026-09-11T00:00:00Z",
  updatedAt: "2026-09-11T00:00:00Z",
  lastUserMessageAt: null,
  status: "idle",
  capabilities: {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: false,
    supportsMcpServers: false,
    supportsReasoningStream: false,
    supportsToolInvocations: true,
    supportsRewindConversation: false,
    supportsRewindFiles: false,
    supportsRewindBoth: false,
  },
  currentModeId: null,
  availableModes: [],
  pendingPermissions: [],
  persistence: null,
  title: "Start once",
  labels: {},
};

function fixture(modern: boolean) {
  const requests: Array<{ kind: string; input: Record<string, unknown> }> = [];
  const legacy: Array<{ kind: string; input: unknown }> = [];
  const observations: Array<{
    kind: string;
    idempotencyKey: string;
    next: (snapshot: CreationSnapshot | null) => void;
    error: (error: unknown) => void;
  }> = [];
  let unsubscribed = 0;
  let resolve!: (result: CreationResult) => void;
  const result = new Promise<CreationResult>((done) => {
    resolve = done;
  });
  const client = new CreationClient({
    supports: (feature) => (feature === "creationLifecycle" ? modern : true),
    requestId: () => "generated-key",
    request: async (kind, input) => {
      requests.push({ kind, input });
      return result;
    },
    observe: (kind, idempotencyKey, next, error) => {
      observations.push({ kind, idempotencyKey, next, error });
      return () => {
        unsubscribed += 1;
      };
    },
    legacyWorkspace: async (input) => {
      legacy.push({ kind: "workspace", input });
      return { requestId: "legacy-workspace", workspace, error: null, setupTerminalId: null };
    },
    legacyAgent: async (input) => {
      legacy.push({ kind: "agent", input });
      return agent;
    },
  });
  const input = {
    idempotencyKey: "intent-one",
    source: { kind: "directory" as const, path: "/project" },
    agent: {
      config: { provider: "codex", cwd: "/project" },
      initialPrompt: "Start once",
      clientMessageId: "message-one",
    },
  };
  return {
    client,
    requests,
    legacy,
    observations,
    unsubscribed: () => unsubscribed,
    resolve,
    input,
  };
}

test("duplicate client submissions join one complete intent and cumulative updates never regress", async () => {
  const f = fixture(true);
  const phases: string[] = [];
  const first = f.client.createWorkspace({
    ...f.input,
    onEvent: (snapshot) => phases.push(snapshot.phase),
  });
  const duplicate = f.client.createWorkspace(f.input);
  expect(duplicate).toBe(first);
  expect(f.requests).toEqual([{ kind: "workspace", input: { ...f.input, subscribe: true } }]);
  await expect(
    f.client.createWorkspace({
      ...f.input,
      agent: { ...f.input.agent, initialPrompt: "Different intent" },
    }),
  ).rejects.toThrow("workspace_request_key_conflict");
  const snapshot: CreationSnapshot = {
    kind: "workspace",
    idempotencyKey: "intent-one",
    revision: 2,
    phase: "workspace_ready",
    workspaceId: workspace.id,
    agentId: agent.id,
    workspace,
    error: null,
  };
  f.client.receive(snapshot);
  f.client.receive({ ...snapshot, revision: 1, phase: "accepted" });
  expect(phases).toEqual(["workspace_ready"]);
  const late: string[] = [];
  f.client.createWorkspace({ ...f.input, onEvent: (update) => late.push(update.phase) });
  expect(late).toEqual(["workspace_ready"]);
  f.resolve({
    workspace,
    agent,
    error: null,
    setupSkippedReason: "Untrusted source",
    requestId: "response-one",
  });
  expect(await first).toMatchObject({
    workspace,
    agent,
    setupSkippedReason: "Untrusted source",
    requestId: "response-one",
  });
  expect(await duplicate).toEqual(await first);
  expect(f.legacy).toEqual([]);
  f.client.close();
});

test("legacy adaptation keeps workspace, agent and initial prompt sequencing inside the client", async () => {
  const f = fixture(false);
  const phases: string[] = [];
  const result = await f.client.createWorkspace({
    ...f.input,
    onEvent: (snapshot) => phases.push(snapshot.phase),
  });
  expect(result).toMatchObject({ workspace, agent, error: null });
  expect(phases).toEqual(["workspace_ready"]);
  expect(f.legacy).toEqual([
    { kind: "workspace", input: { idempotencyKey: "intent-one", source: f.input.source } },
    {
      kind: "agent",
      input: {
        config: { provider: "codex", cwd: workspace.workspaceDirectory },
        workspaceId: workspace.id,
        initialPrompt: "Start once",
        clientMessageId: "message-one",
      },
    },
  ]);
  expect(f.requests).toEqual([]);
  f.client.close();
});

test("legacy daemons cannot silently replace caller-selected IDs", async () => {
  const f = fixture(false);
  await expect(f.client.createWorkspace({ ...f.input, workspaceId: workspace.id })).rejects.toThrow(
    "caller-selected",
  );
  await expect(
    f.client.createAgent({ agentId: agent.id, config: f.input.agent.config }),
  ).rejects.toThrow("caller-selected");
  expect(f.legacy).toEqual([]);
  f.client.close();
});

test("keyed creation with an empty prompt works on legacy daemons without sending an empty message", async () => {
  const f = fixture(false);
  await f.client.createAgent({
    idempotencyKey: "empty-agent",
    config: f.input.agent.config,
    initialPrompt: "",
  });
  expect(f.legacy).toEqual([
    {
      kind: "agent",
      input: { idempotencyKey: "empty-agent", config: f.input.agent.config, initialPrompt: "" },
    },
  ]);
  f.client.close();
});

test.each([
  ["/repo/project", "/repo/project/../outside"],
  ["C:\\repo\\project", "C:\\repo\\project\\..\\outside"],
])("legacy creation rejects escaping %s before creating a workspace", async (source, cwd) => {
  const f = fixture(false);
  await expect(
    f.client.createWorkspace({
      ...f.input,
      source: { kind: "directory", path: source },
      agent: { ...f.input.agent, config: { provider: "codex", cwd } },
    }),
  ).rejects.toThrow("inside the workspace source");
  expect(f.legacy).toEqual([]);
  f.client.close();
});

test.each([
  { source: { kind: "directory" as const, path: "/project" }, cwd: "/project/src" },
  { source: { kind: "directory" as const, path: "C:\\project" }, cwd: "C:\\project\\src" },
  { source: { kind: "worktree" as const, projectId: "project" }, cwd: "/project/src" },
])("legacy creation preserves the agent subdirectory for $source", async ({ source, cwd }) => {
  const f = fixture(false);
  await f.client.createWorkspace({
    ...f.input,
    source,
    agent: { config: { provider: "codex", cwd } },
  });
  expect(f.legacy[1]).toMatchObject({
    kind: "agent",
    input: { workspaceId: workspace.id, config: { cwd: "/project/worktree/src" } },
  });
  f.client.close();
});

test("R21 observes original creation without submitting on unknown or legacy host", async () => {
  const legacyHost = fixture(false);
  expect(legacyHost.client.observe("agent", "orchestration:run:worker:worker")).toBeUndefined();
  expect(legacyHost.observations).toEqual([]);
  expect(legacyHost.requests).toEqual([]);
  expect(legacyHost.legacy).toEqual([]);
  legacyHost.client.close();

  const empty = fixture(true);
  const missing = empty.client.observe("agent", "orchestration:run:worker:worker:g2");
  expect(missing).toBeDefined();
  expect(empty.observations[0]).toMatchObject({
    kind: "agent",
    idempotencyKey: "orchestration:run:worker:worker:g2",
  });
  empty.observations[0]!.next(null);
  await expect(missing!.ready).resolves.toBeNull();
  expect(missing!.snapshot()).toBeNull();
  await missing!.release();
  expect(empty.unsubscribed()).toBe(1);
  expect(empty.requests).toEqual([]);
  expect(empty.legacy).toEqual([]);
  empty.client.close();

  const unknown = fixture(true);
  const outcomeUnknown = unknown.client.observe("agent", "orchestration:run:worker:worker");
  const unknownSnapshot: CreationSnapshot = {
    kind: "agent",
    idempotencyKey: "orchestration:run:worker:worker",
    revision: 1,
    phase: "failed",
    workspaceId: null,
    agentId: null,
    error: "agent_request_outcome_unknown",
    errorCode: "agent_request_outcome_unknown",
    failedStage: "agent",
    outcomeUnknown: true,
  };
  unknown.observations[0]!.next(unknownSnapshot);
  await expect(outcomeUnknown!.ready).resolves.toEqual(unknownSnapshot);
  await outcomeUnknown!.release();
  expect(unknown.requests).toEqual([]);
  expect(unknown.legacy).toEqual([]);
  unknown.client.close();

  const observation = fixture(true);
  const workspaceKey = "orchestration:run:worker:worker:workspace";
  const live = observation.client.observe("workspace", workspaceKey);
  expect(observation.observations[0]).toMatchObject({
    kind: "workspace",
    idempotencyKey: workspaceKey,
  });
  const seen: CreationSnapshot[] = [];
  const unsubscribe = live!.subscribe((snapshot) => {
    if (snapshot) seen.push(snapshot);
  });
  const accepted: CreationSnapshot = {
    kind: "workspace",
    idempotencyKey: workspaceKey,
    revision: 1,
    phase: "accepted",
    workspaceId: null,
    agentId: null,
    error: null,
  };
  const completed: CreationSnapshot = {
    ...accepted,
    revision: 3,
    phase: "completed",
    workspaceId: workspace.id,
    workspace,
  };
  observation.observations[0]!.next({ ...accepted, idempotencyKey: "another-key" });
  observation.observations[0]!.next(accepted);
  observation.observations[0]!.next(completed);
  observation.observations[0]!.next({ ...completed, revision: 2, phase: "accepted" });
  expect(seen.map((snapshot) => snapshot.revision)).toEqual([1, 3]);
  expect(live!.snapshot()).toEqual(completed);
  unsubscribe();
  await live!.release();
  await live!.release();
  expect(observation.unsubscribed()).toBe(1);
  observation.observations[0]!.next({ ...completed, revision: 4 });
  expect(live!.snapshot()).toEqual(completed);
  expect(observation.requests).toEqual([]);
  expect(observation.legacy).toEqual([]);
  observation.client.close();

  const canceled = fixture(true);
  const pending = canceled.client.observe("agent", "orchestration:run:worker:worker");
  const canceledSeen: CreationSnapshot[] = [];
  pending!.subscribe((snapshot) => {
    if (snapshot) canceledSeen.push(snapshot);
  });
  await pending!.release();
  canceled.observations[0]!.next({
    kind: "agent",
    idempotencyKey: "orchestration:run:worker:worker",
    revision: 1,
    phase: "accepted",
    workspaceId: null,
    agentId: agent.id,
    error: null,
  });
  expect(canceledSeen).toEqual([]);
  expect(canceled.unsubscribed()).toBe(1);
  await expect(pending!.ready).resolves.toBeNull();
  expect(canceled.requests).toEqual([]);
  expect(canceled.legacy).toEqual([]);
  canceled.client.close();
});
