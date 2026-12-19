import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { decisionOptionSide } from "../shared/contracts.js";
import { codexDecisionAdapter, type ProviderDecisionEvent } from "./decision-adapter.js";
import { Ledger } from "./ledger.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function createLedger() {
  const directory = await mkdtemp(path.join(tmpdir(), "bunny-adapter-"));
  directories.push(directory);
  const file = path.join(directory, "ledger.json");
  return { ledger: new Ledger(file), file };
}

function createFakeCodexProvider(events: ProviderDecisionEvent[]) {
  const queue = [...events];
  const requested: string[] = [];
  return {
    provider: "codex",
    requested,
    async request(event?: ProviderDecisionEvent) {
      const next = event ?? queue.shift();
      if (!next) throw new Error("No fake provider event queued.");
      requested.push(next.providerRequestId);
      return codexDecisionAdapter.toDecisionInput(next);
    },
  };
}

it("declares Codex capabilities, version guard and explicit queue/read-only degradations", () => {
  expect(codexDecisionAdapter.provider).toBe("codex");
  expect(codexDecisionAdapter.selectionReason).toContain("Codex app-server");
  expect(codexDecisionAdapter.capabilities).toMatchObject({
    permissions: "structured",
    elicitation: "form",
    planApproval: true,
    liveSteer: "delivery-only",
    cancel: "idempotent",
    lateResponse: "defined",
    idempotency: "caller-managed",
    version: "codex-app-server/1",
  });
  expect(codexDecisionAdapter.checkVersion("codex-app-server/1")).toMatchObject({
    compatible: true,
    degradation: null,
  });
  expect(codexDecisionAdapter.checkVersion("codex-app-server/2")).toMatchObject({
    compatible: false,
    degradation: { capability: "version", mode: "queue" },
  });
  const degraded = codexDecisionAdapter.capabilityPlan({
    permissions: "none",
    elicitation: "none",
    planApproval: false,
    liveSteer: "none",
    cancel: "none",
    lateResponse: "unknown",
    idempotency: "none",
  });
  expect(degraded.degradations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ capability: "permissions", mode: "read-only" }),
      expect.objectContaining({ capability: "elicitation", mode: "queue" }),
      expect.objectContaining({ capability: "planApproval", mode: "queue" }),
      expect.objectContaining({ capability: "liveSteer", mode: "read-only" }),
      expect.objectContaining({ capability: "cancel", mode: "read-only" }),
      expect.objectContaining({ capability: "lateResponse", mode: "queue" }),
      expect.objectContaining({ capability: "idempotency", mode: "read-only" }),
    ]),
  );
  expect(codexDecisionAdapter.capabilityPlan().degradations).toEqual([
    expect.objectContaining({ capability: "liveSteer", mode: "queue" }),
  ]);
});

it("maps fake provider compound commands and MCP approvals with explicit parse status", async () => {
  const provider = createFakeCodexProvider([
    {
      providerRequestId: "req-command",
      kind: "command",
      command: "npm test && npm run build",
      paths: ["src/app.ts"],
      rawInput: JSON.stringify({ cwd: "/repo", network: ["registry.npmjs.org"] }),
    },
    {
      providerRequestId: "req-mcp",
      kind: "mcp-tool",
      mcpServer: "github",
      toolName: "create_issue",
      rawInput: "{not json",
      reason: "writes issue",
    },
    {
      providerRequestId: "req-plan",
      kind: "plan",
      rawInput: JSON.stringify({ plan: ["edit", "test"] }),
    },
  ]);
  const command = await provider.request();
  expect(command).toMatchObject({
    provider: "codex",
    providerRequestId: "req-command",
    kind: "permission",
    subject: "shell",
    parseStatus: "ok",
    args: {
      command: "npm test && npm run build",
      paths: ["src/app.ts"],
      cwd: "/repo",
      network: ["registry.npmjs.org"],
    },
    risk: {
      level: "medium",
      reasons: expect.arrayContaining(["compound command"]),
      source: "codex-app-server",
    },
  });
  expect(command.options[0]?.scopePreview).toContain("npm test && npm run build");
  const mcp = await provider.request();
  expect(mcp).toMatchObject({
    providerRequestId: "req-mcp",
    kind: "permission",
    subject: "mcp",
    parseStatus: "failed",
    args: {
      mcpServer: "github",
      toolName: "create_issue",
      rawInput: "{not json",
    },
    risk: {
      level: "medium",
      reasons: expect.arrayContaining(["MCP tool github/create_issue", "writes issue"]),
    },
  });
  expect(mcp.options[0]?.scopePreview).toContain("create_issue");
  const plan = await provider.request();
  expect(plan).toMatchObject({
    providerRequestId: "req-plan",
    kind: "plan",
    parseStatus: "ok",
    risk: { level: "medium" },
  });
  expect(provider.requested).toEqual(["req-command", "req-mcp", "req-plan"]);
  const missing = codexDecisionAdapter.toDecisionInput({
    providerRequestId: "req-missing",
    kind: "permission",
  });
  expect(missing.parseStatus).toBe("missing");
});

it("handles concurrent multi-client responses through the real adapter mapping", async () => {
  const { ledger } = await createLedger();
  const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
  const provider = createFakeCodexProvider([
    {
      providerRequestId: "req-concurrent",
      kind: "command",
      command: "deploy --prod",
    },
  ]);
  const mapped = await provider.request();
  const created = await ledger.createDecision("ws", {
    ...mapped,
    spaceId: space.id,
    createdBy: "chief",
    idempotencyKey: "provider-concurrent",
  });
  const results = await Promise.all([
    ledger.respondDecision("ws", created.id, {
      optionId: "approve",
      decidedBy: "client-a",
      source: "panel",
      idempotencyKey: "client-a",
    }),
    ledger.respondDecision("ws", created.id, {
      optionId: "reject",
      decidedBy: "client-b",
      source: "panel",
      idempotencyKey: "client-b",
    }),
  ]);
  expect(results.filter((item) => item.applied)).toHaveLength(1);
  expect(
    results.filter((item) => !item.applied && item.outcome === "already_decided"),
  ).toHaveLength(1);
  const view = await ledger.view("ws");
  expect(view.audit.filter((item) => item.action === "decision.respond")).toHaveLength(1);
});

it("recovers pending decisions after an offline restart and replays idempotency keys", async () => {
  const { ledger, file } = await createLedger();
  const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
  const provider = createFakeCodexProvider([
    {
      providerRequestId: "req-offline",
      kind: "mcp-tool",
      mcpServer: "fs",
      toolName: "write_file",
      args: { path: "notes.md" },
    },
  ]);
  const mapped = await provider.request();
  const input = {
    ...mapped,
    spaceId: space.id,
    createdBy: "chief",
    idempotencyKey: "provider-offline",
  };
  const created = await ledger.createDecision("ws", input);
  expect((await ledger.createDecision("ws", input)).id).toBe(created.id);
  const reloaded = new Ledger(file);
  const offlineView = await reloaded.view("ws");
  expect(offlineView.decisions[0]).toMatchObject({ id: created.id, status: "pending" });
  expect(offlineView.attention[0]).toMatchObject({ state: "needs-you" });
  const decided = await reloaded.respondDecision("ws", created.id, {
    optionId: "approve",
    decidedBy: "user",
    source: "panel",
    idempotencyKey: "offline-response",
  });
  expect(decided).toMatchObject({ outcome: "decided", applied: true });
  expect(
    await reloaded.respondDecision("ws", created.id, {
      optionId: "approve",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "offline-response",
    }),
  ).toMatchObject({ outcome: "replayed", applied: false });
  expect(
    await reloaded.respondDecision("ws", created.id, {
      optionId: "reject",
      decidedBy: "other",
      source: "panel",
      idempotencyKey: "other-response",
    }),
  ).toMatchObject({ outcome: "already_decided", applied: false });
});

it("keeps cancel races and late responses terminal", async () => {
  const { ledger } = await createLedger();
  const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
  const provider = createFakeCodexProvider([
    {
      providerRequestId: "req-cancel",
      kind: "command",
      command: "rm -rf build",
    },
  ]);
  const mapped = await provider.request();
  const created = await ledger.createDecision("ws", {
    ...mapped,
    spaceId: space.id,
    createdBy: "chief",
  });
  expect(
    await ledger.cancelDecision("ws", created.id, {
      actor: "user",
      source: "panel",
      idempotencyKey: "cancel-race",
    }),
  ).toMatchObject({ outcome: "closed", applied: true, decision: { status: "cancelled" } });
  expect(
    await ledger.respondDecision("ws", created.id, {
      optionId: "approve",
      decidedBy: "late-client",
      source: "panel",
      idempotencyKey: "late-response",
    }),
  ).toMatchObject({
    outcome: "not_pending",
    applied: false,
    decision: { status: "cancelled", decision: null },
  });
  expect(
    await ledger.cancelDecision("ws", created.id, {
      actor: "user",
      source: "panel",
      idempotencyKey: "cancel-race",
    }),
  ).toMatchObject({ outcome: "closed", applied: false, decision: { status: "cancelled" } });
});

it("classifies option kinds by exact tokens instead of substrings", () => {
  expect(decisionOptionSide("disallow")).toBe("reject");
  expect(decisionOptionSide("notify")).toBe("other");
  expect(decisionOptionSide("unknown")).toBe("other");
  expect(decisionOptionSide("none")).toBe("other");
  expect(decisionOptionSide("yesterday")).toBe("other");
  expect(decisionOptionSide("always-allow")).toBe("approve");
  expect(decisionOptionSide("confirm")).toBe("approve");
  expect(decisionOptionSide("deny")).toBe("reject");
  expect(decisionOptionSide("approve")).toBe("approve");
  expect(decisionOptionSide("reject")).toBe("reject");
  expect(decisionOptionSide("not-allowed")).toBe("reject");
  expect(decisionOptionSide("not-approved")).toBe("reject");
  expect(decisionOptionSide("never-allow")).toBe("reject");
  expect(decisionOptionSide("non-approved")).toBe("reject");
  const mapped = codexDecisionAdapter.toDecisionInput({
    workspaceId: "ws",
    spaceId: "sp",
    assignmentId: "as",
    agentId: "ag",
    providerRequestId: "req-bind",
    kind: "command",
    command: "echo ok",
  });
  expect(mapped).toMatchObject({
    workspaceId: "ws",
    spaceId: "sp",
    assignmentId: "as",
    agentId: "ag",
    idempotencyKey: "codex:req-bind",
  });
  expect(
    codexDecisionAdapter.toDecisionInput({
      providerRequestId: "req-explicit",
      idempotencyKey: "explicit-key",
      kind: "permission",
    }).idempotencyKey,
  ).toBe("explicit-key");
});
