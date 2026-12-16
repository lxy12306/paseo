import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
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
import type { Run } from "../shared/contracts.js";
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
