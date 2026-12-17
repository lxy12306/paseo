import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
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
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import { afterEach, expect, test, vi } from "vitest";
import { observeRun, result, type Run } from "../shared/contracts.js";
import { approvalNumber, legacyDecision, convertInput, parseDecision } from "../shared/approval.js";
import {
  parseWorkflowSource,
  workflowDefinition,
  workflowSource,
  type ApprovalField,
  type ExecutionNode,
  type WorkflowDefinition,
} from "../shared/workflow-definition.js";
import type { Execution } from "./execution.js";
import { Orchestration } from "./runner.js";
import { StructuredWorkflow } from "./structured-workflow.js";
import { WorkflowStore } from "./workflow-store.js";
import { scriptDigest } from "./workflow.js";
import { workerConfig } from "./worker-config.js";

vi.mock("node:fs/promises", { spy: true });
vi.mock("node:fs", { spy: true });

const roots: string[] = [];

async function directory() {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-structured-"));
  roots.push(root);
  return root;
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
  await store.save(parent.id, run);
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
  await store.save(parent.id, run);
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

test.each([false, true])(
  "receipt-only recovery never deletes a replacement after retry=%s",
  async (retry) => {
    const { root, store, parent, paseo, run, id, shared, checkIsolation } = await pendingCleanup();
    await store.save(parent.id, run);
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
    await store.save(parent.id, run);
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
  await store.save(parent.id, run);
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
  await store.save(parent.id, run);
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
  await store.save(parent.id, run);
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
    const writing = runner.writeArtifact(parent.id, "inflight", "saved", id);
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
    run.execution!.at(-1)!.result = value;
    run.script = workflowSource(run.definition!);
    await store.write(run.id, "answer.json", approved);
    await store.save(parent.id, run);
    const paseo = {
      agents: {
        ref: (id: string) => ({
          id,
          refresh: async () => ({ agent: id === worker.id ? worker : parent }),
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

test.each(["absent", "empty", "mismatch"])(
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
    if (kind !== "absent")
      await writeFile(
        journal,
        JSON.stringify({
          runId: id,
          targets:
            kind === "empty"
              ? []
              : [{ key: "shared", phase: "staged", identity: stat.dev + "." + stat.ino + ".0" }],
        }),
      );
    const runner = new Orchestration(root);
    try {
      for (let i = 0; i < 2; i++) {
        await expect(runner.deleteSharedDirectory(parent.id, id)).rejects.toThrow(
          /staged|changed/i,
        );
        expect(await runner.artifacts(parent.id, id)).toMatchObject({
          directoryDeletionPending: true,
        });
        expect((await runner.workflowHistory(parent.id))[0].sharedDirectory).toBe(shared);
        expect(await readFile(path.join(moved, "notes"), "utf8")).toBe("edited");
        if (kind === "absent")
          await expect(lstat(journal)).rejects.toMatchObject({ code: "ENOENT" });
        else
          expect(JSON.parse(await readFile(journal, "utf8")).targets).toHaveLength(
            kind === "empty" ? 0 : 1,
          );
      }
      await checkIsolation();
    } finally {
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
    await store.save(parent.id, run);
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
  await store.save(parent.id, run);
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
  await store.save(parent.id, run);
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
    await expect(runner.writeArtifact(parent.id, "notes", "overwritten", id)).rejects.toThrow(
      /cleanup/,
    );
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
        await runner.approve(parent.id, draft.id, draft.digest);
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
      await runner.approve(parent.id, draft.id, draft.digest!);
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
    await store.save(parent.id, run);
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
    await store.save(parent.id, run);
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
    await store.save(parent.id, run);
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
  await store.save(parent.id, run);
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
  await store.save(parent.id, run);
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
  await store.save(parent.id, old);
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
  const approval = orchestration.approve(parent.id, old.id, old.digest, "conversation");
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
  await store.save(parent.id, run);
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
  await store.save(parent.id, run);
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
  await store.save(parent.id, run);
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
    expect(handle.waitForFinish).toHaveBeenCalledWith(expect.any(Number), "workflow-turn");
    expect(handle.closeSession).not.toHaveBeenCalled();
  } finally {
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
  await store.save(parent.id, old);
  expect(await store.acquire(root, oldOwner)).toBe(true);

  const writer = {
    id: randomUUID(),
    cwd: root,
    provider: "pi",
    status: "idle",
    labels: {},
  } as PaseoAgent;
  const run = agentRun(writer.id, "write");
  await store.save(parent.id, run);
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
    await store.save(parent.id, run);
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
  await store.save(parent.id, run);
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
    await store.save(parent.id, run);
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
  await store.save(parent.id, run);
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
