import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  childLists,
  findWorkflowNode,
  parseWorkflowSource,
  type WorkflowNode,
} from "../../plugins/agent-orchestration/shared/workflow-definition.js";
import { readWorkflowSourceFile } from "../../plugins/agent-orchestration/server/workflow.js";
import { readWorkflowVersion } from "../../plugins/agent-orchestration/server/workflow-version.js";
import { StructuredWorkflow } from "../../plugins/agent-orchestration/server/structured-workflow.js";
import { WorkflowStore } from "../../plugins/agent-orchestration/server/workflow-store.js";
import type { Execution } from "../../plugins/agent-orchestration/server/execution.js";
import { workflowSourceLimit } from "../../plugins/agent-orchestration/server/workflow-source-limit.js";

const directory = import.meta.dirname;
const root = path.resolve(directory, "../..");
const entry = path.join(directory, "paseo-code-change-gpt.py");
const source = readFileSync(entry, "utf8");
const template = parseWorkflowSource(source)!.nodes;
const step = (id: string) => findWorkflowNode(template, id);
const file = "packages/app/src/panels/panel-manifest.ts";
const evidence = {
  file,
  sha256: createHash("sha256")
    .update(readFileSync(path.join(root, file)))
    .digest("hex"),
  excerpt: 'publicId: "paseo/agent"',
};
const task = {
  caseId: "back",
  kind: "repair",
  file: "panel.tsx",
  fixture: "compact",
  assertion: "original draft",
  testName: "return",
  grant: "R24",
  evidence: "u013",
  match: { authorized: true, safe: true, untried: false },
  decision: { category: "unknown" },
};
const finding = {
  caseId: "back",
  category: "product",
  method: "contract",
  cause: "missing control",
  steps: "focus the original agent tab",
  sources: [evidence],
};
const history = [1, 2].map((round) => ({
  caseId: "back",
  round,
  runId: "old",
  outcome: "failed",
  closed: true,
  steps: "open menu",
}));
function run(input: object, expectedStatus = 0) {
  const result = spawnSync(process.execPath, [path.join(directory, "scripts/task-evidence.mjs")], {
    cwd: root,
    input: JSON.stringify(input),
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(expectedStatus);
  return JSON.parse(result.stdout);
}
const recover = (extra: object = {}) =>
  run({ mode: "recover", tasks: [task], history, findings: [finding], attempts: [], ...extra });

// Replay the template's conditions via the plugin. No workers or user requests run.
async function replay(report: object, artifact = "gate.json") {
  const guards: Record<string, string[]> = {
    "checks.json": ["coverage_check", "batch_ready"],
    "changes.json": ["work_delivered", "code_delivered"],
    "regression.json": ["regression_passed", "regression_before_accept"],
    "gate.json": [
      "review_handoff",
      "parallel_investigation",
      "direct_verification",
      "prepared_batch",
      "cycle_wait",
      "investigation_finished",
      "resumed",
      "decision_needed",
    ],
  };
  const ids = guards[artifact];
  const nodes = ids.map((id) => {
    const node = step(id);
    if (node?.kind !== "condition") throw new Error(id);
    return {
      id,
      kind: node.kind,
      label: node.label,
      condition: node.condition,
      whenTrue: [],
      otherwise: [],
    };
  });
  const context = {
    parent: { cwd: root },
    run: { status: "running", members: [], execution: [], definition: { version: 1, nodes } },
    signal: new AbortController().signal,
    publish() {},
  } as unknown as Execution;
  const store = {
    createSharedDirectory: async () => root,
    save: async () => {},
    read: async (_id: string, name: string) => {
      expect(name).toBe(artifact);
      return JSON.stringify(report);
    },
  } as unknown as WorkflowStore;
  await new StructuredWorkflow(context, store).execute();
  return Object.fromEntries(context.run.execution!.map((e) => [e.nodeId, e.decision]));
}

describe("V5 compact handoff", () => {
  it("gives scope consumers the same fixture terms as the launch form and access to its answer", () => {
    const request = step("request");
    if (request?.kind !== "approval") throw new Error("request");
    const output = request.output;
    const terms = request.question.split("\n").find((line) => line.startsWith("隔离夹具："));
    expect(terms).toBeTruthy();
    expect(request.onReject).toBe("stop");
    function check(node: WorkflowNode) {
      if (
        node.kind === "agent-turn" &&
        !["report", "local", "commit_local", "push_fork"].includes(node.id)
      ) {
        expect(node.inputs, node.id).toContain(output);
        expect(node.prompt.split("\n"), node.id).toContain(terms);
      }
      for (const children of childLists(node)) children.forEach(check);
    }
    template.forEach(check);
  });

  it.each([
    { change: "工作流管理", limits: "不修改已安装插件" },
    { change: "工作流管理", fixture: "使用独占临时环境和合成数据" },
    { change: "工作流管理", fixture: "即使临时宿主也禁止安装插件" },
  ])(
    "preserves the approved inputs when scope.md misstates fixture restrictions: %j",
    async (values) => {
      const request = step("request");
      if (request?.kind !== "approval") throw new Error("request");
      const dir = mkdtempSync(path.join(tmpdir(), "v5-request-"));
      try {
        const id = randomUUID();
        const store = new WorkflowStore(dir);
        const sharedDirectory = await store.createSharedDirectory(id);
        const context = {
          parent: { id: randomUUID(), cwd: dir },
          run: {
            id,
            sharedDirectory,
            mode: "workflow",
            request: "fixture",
            status: "running",
            members: [],
            posts: [],
            definition: { version: 1, nodes: [request] },
            execution: [
              {
                key: request.id,
                nodeId: request.id,
                label: request.label,
                kind: request.kind,
                status: "waiting",
              },
            ],
          },
          signal: new AbortController().signal,
          publish() {},
        } as unknown as Execution;
        const answer = { approved: true, values, comment: "不允许热重载" };
        await new StructuredWorkflow(context, store).answer(request.id, JSON.stringify(answer), {});
        await store.write(id, "scope.md", "未逐项批准插件开关，需再次确认");
        const reopened = new WorkflowStore(dir);
        expect(JSON.parse(await reopened.read(id, request.output))).toEqual(answer);
        expect((await reopened.load(id))?.run.execution?.[0]).toMatchObject({
          status: "done",
          decision: true,
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("uses fresh ACP sessions for both reviewers when a second review follows a repair", async () => {
    const cycle = step("cycle");
    const reviews = step("reviews");
    if (cycle?.kind !== "loop" || reviews?.kind !== "parallel") throw new Error("reviews");
    const nodes = [
      ...template.filter(
        (node) => node.kind === "create-agent" && ["logic", "compat", "evidence"].includes(node.id),
      ),
      { ...cycle, maxIterations: 2, body: [reviews], onLimit: [] },
    ];
    const calls: string[] = [];
    const context = {
      parent: { cwd: root },
      run: {
        id: "review-test",
        status: "running",
        members: [],
        execution: [],
        definition: { version: 1, nodes },
      },
      signal: new AbortController().signal,
      publish() {},
      create: async (
        _label: string,
        config: { key: string; provider: string; model: string; readOnly: boolean },
      ) => {
        const { key, provider } = config;
        expect(config.readOnly).toBe(true);
        const agent = {
          id: key,
          provider,
          cwd: root,
          status: "idle",
          labels: {},
          options: { sandbox_mode: "read-only", approval_policy: "never" },
        };
        return {
          id: key,
          refresh: async () => ({ agent }),
          timeline: { refetch: async () => ({ entries: [], hasOlder: false }) },
          closeSession: async () => {
            agent.status = "closed";
          },
          startTurn: async (prompt: string) => {
            if (agent.status === "closed")
              throw new Error("ACP session does not expose model configuration");
            const header = prompt.split("\n")[0];
            calls.push(key + " " + header);
            return header;
          },
        };
      },
      turn: async () => "reviewed",
    } as unknown as Execution;
    const store = {
      createSharedDirectory: async () => root,
      save: async () => {},
      read: async () => JSON.stringify({ passed: false }),
      acquire: async () => true,
      release: async () => {},
      agentProcessAlive: async () => false,
      outputVersion: async () => undefined,
      hasNewOutput: async () => true,
    } as unknown as WorkflowStore;
    await new StructuredWorkflow(context, store).execute();
    expect(calls).toHaveLength(6);
    for (const role of ["compat", "logic"]) {
      expect(step(role)).toMatchObject({
        provider: "antigravity",
        model: "gemini-4-neon",
        thinking: "medium",
      });
      for (const round of [1, 2]) {
        expect(calls).toContain(
          `cycle:${round}/${role} Workflow run review-test, node cycle:${round}/review_${role}.`,
        );
      }
    }
    expect(calls.filter((line) => line.startsWith("evidence "))).toHaveLength(2);
  });
  const runId = "workflow-A";
  const seed = { runId, initial: true, archive: null };
  const receipt = (i: number) => ({
    caseId: "c" + i,
    executionId: "exec" + i,
    runId,
    round: 1,
    closed: true,
    passed: true,
    complete: true,
    isolation: true,
    fingerprint: "0".repeat(64),
  });
  interface ArchiveResult {
    path?: string;
    sha256?: string;
    tasks: { dependencyRef?: { directory: string; sha256: string } }[];
    archive: { directory: string; sha256: string };
    counts: { receipts: number; investigations: number };
    attempts: number | object[];
    ready: boolean;
    unresolved: string[];
    pending?: object;
    plan?: { pendingSource: { count: number; sha256: string } };
  }
  interface Invoke {
    (payload: object): ArchiveResult;
    (payload: object, status: 1): void;
  }
  function invokeArchive(dir: string, payload: object, status = 0) {
    const r = spawnSync(process.execPath, [path.join(directory, "scripts/task-evidence.mjs")], {
      cwd: root,
      env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir },
      input: JSON.stringify({ runId, ...payload }),
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(status);
    if (status !== 0) {
      expect(r.stdout).toBe("");
      return;
    }
    return JSON.parse(r.stdout);
  }
  function archiveTest(check: (invoke: Invoke) => void) {
    const dir = mkdtempSync(path.join(tmpdir(), "v5-handoff-test-"));
    try {
      check((payload: object, status?: 1) => invokeArchive(dir, payload, status));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  it("keeps the detailed ledger out of routine handoffs and checks the archive before replacement", () => {
    for (const id of [
      "implement",
      "investigate_more",
      "takeover",
      "complete_assignment",
      "complete_changes",
      "review_logic",
      "review_compat",
      "assign_batch",
      "local",
    ]) {
      const n = step(id);
      if (n?.kind !== "agent-turn") throw new Error(id);
      expect(n.inputs).not.toContain("audit-history.json");
    }
    for (const id of ["verify", "verify_repair", "final_regression"]) {
      const n = step(id);
      if (n?.kind !== "agent-turn") throw new Error(id);
      expect(n.inputs).toContain("audit-history.json");
      expect(n.outputs).toContain("audit-history.json");
      expect(n.prompt).toContain("compact");
    }
    expect(step("investigate")).toMatchObject({
      prompt: expect.stringContaining("orders,runId,handoff"),
    });
    expect(source).not.toContain("receiptAttempts");
  });
  it("builds a read-only resume index from a verified chain before planning", () =>
    archiveTest(checkResume));
  function checkResume(invoke: Invoke) {
    const init = { mode: "initialize", runId: "next" };
    expect(invoke({ ...init, previous: null })).toEqual({ ...seed, runId: "next" });
    invoke(init, 1);
    const first = invoke({
      mode: "compact",
      handoff: seed,
      delta: {
        taskHistory: history,
        receipts: [receipt(1)],
        entries: [{ caseId: "c1", details: "large data".repeat(500) }],
      },
    });
    const prior = invoke({
      mode: "compact",
      handoff: first,
      delta: {
        receipts: [{ ...receipt(2), closed: false }],
        investigations: [{ caseId: "back", finding: "reviewed" }],
      },
    });
    const previous = { runId, sha256: prior.archive.sha256, handoff: prior };
    const files = readdirSync(prior.archive.directory);
    const handoff = invoke({ ...init, previous });
    expect(JSON.stringify(handoff)).not.toContain("large data");
    expect(handoff).toMatchObject({ runId: "next", initial: true, archive: null });
    expect(invoke({ mode: "route", runId: "next", handoff, caseId: "back" })).toMatchObject({
      failures: 2,
    });
    const verify = (caseId: string) => ({
      ...task,
      caseId,
      kind: "verify",
      route: "normal",
      decision: undefined,
      match: { ...task.match, untried: true },
    });
    const tasks = ["free", "c2"].map(verify);
    const split = {
      mode: "split",
      runId: "next",
      round: 1,
      head: "base",
      tasks,
      orders: tasks.map((t) => ({
        caseId: t.caseId,
        file: t.file,
        grant: t.grant,
        action: "verify",
        verification: "run test",
      })),
    };
    expect(invoke({ ...split, handoff })).toMatchObject({
      verify: ["free"],
      deferred: [{ caseId: "c2", reason: "safe" }],
    });
    const copied = invoke({ mode: "compact", runId: "next", handoff });
    expect(copied.archive.directory).not.toEqual(prior.archive.directory);
    expect(copied.counts).toEqual(prior.counts);
    expect(copied.unresolved).toEqual(["c2"]);
    expect(
      invoke({
        mode: "lookup",
        runId: "next",
        handoff: copied,
        caseId: "c1",
        executionId: "exec1",
      }),
    ).toMatchObject({ runId, executionId: "exec1" });
    expect(invoke({ mode: "compact", runId: "next", handoff: copied })).toEqual(copied);
    expect(readdirSync(prior.archive.directory)).toEqual(files);
    for (const invalid of [
      { ...previous, runId: "wrong" },
      { ...previous, sha256: "0".repeat(64) },
      { ...previous, handoff: { ...prior, unresolved: [] } },
      { ...previous, handoff: { ...prior, counts: { ...prior.counts, receipts: 0 } } },
      { ...previous, handoff: { ...prior, carryForward: {} } },
      { ...previous, handoff: seed },
      { ...previous, handoff: { ...prior, pending: { entries: [{ caseId: "pending" }] } } },
    ])
      invoke({ ...init, previous: invalid }, 1);
    invoke({ ...init, runId, previous }, 1);
    invoke({ ...init, previous: null, handoff: { ...seed, carryForward: {} } }, 1);
    invoke({ ...split, handoff: { ...handoff, carryForward: {} } }, 1);
    writeFileSync(path.join(first.archive.directory, first.archive.sha256 + ".json"), "{}");
    invoke({ ...init, previous }, 1);
    invoke({ ...split, handoff }, 1);
    expect(invoke({ ...split, handoff: copied })).toMatchObject({ verify: ["free"] });
  }
  it("reconstructs a legacy summary only against a separately verified archive and keeps its holds", () =>
    archiveTest((invoke) => {
      const handoff = invoke({ mode: "compact", handoff: seed, delta: { receipts: [receipt(1)] } });
      const previous = { runId, sha256: handoff.archive.sha256, handoff };
      const carryForward = {
        chain: previous.sha256,
        receipts: 1,
        entries: 0,
        taskHistory: 0,
        binding: { runId: "next", root: realpathSync(root) },
        unresolved: ["check"],
        neverResend: ["hold"],
        source: "not a path to execute",
      };
      const legacy = { runId: "next", initial: true, archive: null, pending: {}, carryForward };
      const input = { mode: "initialize", runId: "next", previous, legacy };
      const initial = invoke(input);
      expect(initial).not.toHaveProperty("carryForward");
      const copied = invoke({ mode: "compact", runId: "next", handoff: initial });
      expect(copied.counts.receipts).toBe(1);
      expect(copied.unresolved).toEqual(["check", "hold"]);
      expect(
        invoke({ mode: "lookup", runId: "next", handoff: copied, caseId: "c1" }).attempts,
      ).toBe(1);
      invoke({ ...input, previous: null }, 1);
      invoke({ ...input, legacy: { ...legacy, pending: { entries: [{ caseId: "unknown" }] } } }, 1);
      for (const patch of [
        { chain: "b".repeat(64) },
        { binding: { ...carryForward.binding, old: "/runs/another/shared" } },
        { receipts: 0 },
        { binding: { runId: "other", root } },
        { neverResend: null },
        { unresolved: "broken" },
        { unknown: true },
      ]) {
        invoke({ ...input, legacy: { ...legacy, carryForward: { ...carryForward, ...patch } } }, 1);
      }
    }));
  it("makes read-only preflight the sole producer of the initial audit cursor", async () => {
    const version = await readWorkflowVersion(entry, source);
    const script = version!.manifest.scripts.find((item) => item.id === "task-evidence")!;
    expect(script.nodes).toContain("baseline");
    const baseline = step("baseline"),
      plan = step("plan");
    if (baseline?.kind !== "agent-turn" || plan?.kind !== "agent-turn")
      throw new Error("Missing preflight or plan");
    expect(baseline.outputs).toContain("audit-history.json");
    expect(baseline.prompt).toContain('mode:"initialize"');
    expect(baseline.prompt).toContain(script.sha256);
    expect(plan.outputs).not.toContain("audit-history.json");
    expect(plan.inputs).toContain("audit-history.json");
    expect(step("investigate")).toMatchObject({
      inputs: expect.arrayContaining(["audit-history.json"]),
    });
  });
  it("moves prior details out of the handoff and keeps the original counts and unresolved IDs", () =>
    archiveTest((invoke) => {
      const receipts = [];
      for (let i = 0; i < 603; i++) receipts.push(receipt(i));
      receipts[5].closed = false;
      const delta = {
        receipts,
        taskHistory: history,
        entries: [{ caseId: "c1", details: "long old entry ".repeat(1500) }],
      };
      const handoff = invoke({ mode: "compact", handoff: seed, delta });
      expect(handoff.counts).toMatchObject({ receipts: 603, taskHistory: 2, entries: 1 });
      expect(handoff.unresolved).toEqual(["c5"]);
      expect(JSON.stringify(handoff)).not.toContain("long old entry");
      expect(JSON.stringify(handoff).length).toBeLessThan(1024);
      expect(invoke({ mode: "compact", handoff, delta })).toEqual(handoff);
      expect(invoke({ mode: "route", caseId: "back", handoff })).toMatchObject({
        failures: 2,
        route: "replan",
      });
      const detail = invoke({ mode: "lookup", caseId: "c5", handoff });
      expect(detail).toMatchObject({ caseId: "c5", attempts: 1, unresolved: ["exec5"] });
      expect(JSON.stringify(detail)).not.toContain("exec50");
      const next = invoke({ mode: "compact", handoff, delta: { receipts: [receipt(603)] } });
      expect(next.counts.receipts).toBe(604);
      expect(next.unresolved).toEqual(["c5"]);
      expect(invoke({ mode: "lookup", caseId: "c603", handoff }).attempts).toBe(0);
    }));
  it("keeps archived failures and receipts effective in routing, recovery and repeat prevention", () =>
    archiveTest((invoke) => {
      const held = { ...receipt(1), closed: false };
      const handoff = invoke({
        mode: "compact",
        handoff: seed,
        delta: { receipts: [held], taskHistory: history },
      });
      const verify = {
        ...task,
        kind: "verify",
        caseId: "c1",
        file: "package.json",
        environment: "e",
        dependencies: ["plugins/package.json"],
        match: { ...task.match, untried: true },
      };
      expect(invoke({ mode: "queue", tasks: [verify], round: 3, handoff })).toMatchObject({
        execute: [],
        held: [{ caseId: "c1", reason: "unresolved" }],
      });
      const recovery = invoke({ mode: "recover", tasks: [task], findings: [finding], handoff });
      expect(recovery.ready).toBe(true);
      const pending = { ...handoff, pending: { investigations: recovery.attempts } };
      const second = invoke({
        mode: "recover",
        tasks: [task],
        findings: [finding],
        handoff: pending,
      });
      expect(second).toMatchObject({ ready: false, attempts: [] });
      const merged = invoke({ mode: "compact", handoff: pending });
      expect(merged.counts.investigations).toBe(1);
      expect(merged.pending).toBeUndefined();
      invoke({ mode: "compact", handoff, delta: { receipts: [{ ...held, closed: true }] } }, 1);
      invoke({ mode: "route", caseId: "back", handoff, history: [] }, 1);
    }));
  it("rejects an altered count, unresolved list or undeclared historical fields", () =>
    archiveTest((invoke) => {
      const handoff = invoke({
        mode: "compact",
        handoff: seed,
        delta: { receipts: [{ ...receipt(2), closed: false }] },
      });
      invoke(
        { mode: "compact", handoff: { ...handoff, counts: { ...handoff.counts, receipts: 0 } } },
        1,
      );
      invoke({ mode: "compact", handoff: { ...handoff, unresolved: [] } }, 1);
      invoke({ mode: "compact", handoff: { ...handoff, entries: [{ caseId: "lost" }] } }, 1);
      invoke({ mode: "lookup", caseId: "c2", executionId: "exec1", handoff }, 1);
      expect(invoke({ mode: "lookup", caseId: "c2", executionId: "exec2", handoff })).toMatchObject(
        { executionId: "exec2", closed: false },
      );
      expect(
        invoke({
          mode: "recover",
          tasks: [{ ...task, caseId: "c2" }],
          findings: [{ ...finding, caseId: "c2" }],
          handoff,
        }),
      ).toMatchObject({ state: "external", ready: false });
    }));
  it("keeps an unresolved historical entry out of new plans even without an execution ID", () =>
    archiveTest((invoke) => {
      const handoff = invoke({
        mode: "compact",
        handoff: seed,
        delta: { entries: [{ caseId: "back", status: "unresolved" }] },
      });
      const candidate = { ...task, match: { ...task.match, untried: true }, decision: undefined };
      expect(
        invoke({ mode: "planBatch", tasks: [candidate], round: 5, pass: 1, handoff }),
      ).toMatchObject({ prepared: false, batch: null });
    }));
  it("keeps unresolved blockers local across a compact handoff and never schedules their repair", () =>
    archiveTest((invoke) => {
      const handoff = invoke({
        mode: "compact",
        handoff: seed,
        delta: { entries: [{ caseId: "back", status: "unresolved" }] },
      });
      const candidate = { ...task, match: { ...task.match, untried: true }, decision: undefined };
      const verify = {
        ...candidate,
        kind: "verify",
        file: "package.json",
        dependencies: ["plugins/package.json"],
        environment: "isolated",
      };
      const request = { mode: "sweep", round: 2, pass: 1, handoff, pending: [candidate] };
      expect(
        invoke({
          ...request,
          required: ["back", "next"],
          tasks: [verify, { ...verify, caseId: "next" }],
        }),
      ).toMatchObject({
        execute: [{ caseId: "next" }],
        held: [{ caseId: "back", reason: "safe" }],
      });
      expect(invoke({ ...request, required: ["back"], tasks: [verify] })).toMatchObject({
        confirmed: 0,
        plan: {
          batch: null,
          prepared: false,
          repair: { ready: false },
          dispatch: { deferred: [{ caseId: "back", reason: "safe" }] },
        },
      });
      invoke({ ...request, required: [], tasks: [] }, 1);
      invoke({ ...request, required: ["back", "back"], tasks: [verify] }, 1);
      invoke({ ...request, required: ["other"], tasks: [verify] }, 1);
    }));
  it("stores shared transitive dependencies once and checks the full list on every read", () =>
    archiveTest(checkReferences));
  function checkReferences(invoke: Invoke) {
    const handoff = invoke({ mode: "compact", handoff: seed });
    const dependencies = Array.from(
      { length: 418 },
      (_, i) => "packages/server/src/dependency-" + i + ".ts",
    );
    const tasks = ["first", "second"].map((caseId) =>
      Object.assign({}, task, { caseId, dependencies }),
    );
    const packed = invoke({ mode: "pack", handoff, tasks });
    expect(packed.tasks[0].dependencyRef).toEqual(packed.tasks[1].dependencyRef);
    expect(JSON.stringify(packed).length).toBeLessThan(JSON.stringify(tasks).length / 10);
    const pending = {
      ...tasks[0],
      kind: "implement",
      decision: undefined,
      match: { authorized: true, safe: true, untried: true },
    };
    const sweep = invoke({
      mode: "sweep",
      runId,
      handoff,
      round: 1,
      pass: 1,
      required: [],
      tasks: [],
      notApplicable: "no prior cases",
      pending: [pending],
    });
    expect(sweep).toMatchObject({
      plan: {
        batch: { tasks: [{ caseId: "first", dependencyRef: packed.tasks[0].dependencyRef }] },
      },
    });
    const split = invoke({
      mode: "split",
      head: "base",
      round: 2,
      handoff,
      tasks: [
        {
          ...pending,
          dependencies: undefined,
          dependencyRef: packed.tasks[0].dependencyRef,
          route: "normal",
        },
      ],
      orders: [
        {
          caseId: "first",
          file: pending.file,
          grant: pending.grant,
          action: "execute",
          finding: "gap",
          evidence: "record",
          steps: "apply",
          verification: "test",
        },
      ],
    });
    expect(split).toMatchObject({
      ready: true,
      orders: [{ task: { dependencyRef: packed.tasks[0].dependencyRef } }],
    });
    expect(JSON.stringify(split)).not.toContain(dependencies[0]);
    const expand = { mode: "expand", tasks: packed.tasks };
    expect(invoke(expand)).toEqual({ tasks });
    invoke({ ...expand, runId: "other" }, 1);
    invoke({ ...expand, tasks: [{ ...packed.tasks[0], dependencies }] }, 1);
    const ref = packed.tasks[0].dependencyRef!;
    writeFileSync(path.join(ref.directory, ref.sha256 + ".json"), "{}");
    invoke(expand, 1);
  }
  function checkDelegation(invoke: Invoke) {
    const handoff = invoke({
      mode: "compact",
      handoff: seed,
      delta: { entries: [{ caseId: "open", status: "unresolved" }] },
    });
    const required = [...Array.from({ length: 200 }, (_, i) => "id-" + i), "open"];
    const tasks = required.map((caseId) => ({
      ...task,
      caseId,
      kind: "verify",
      file: "package.json",
      dependencies: ["plugins/package.json"],
      environment: "isolated",
      match: { ...task.match, untried: true },
      decision: undefined,
    }));
    const request = {
      mode: "delegate",
      runId,
      round: 3,
      pass: 1,
      version: "a".repeat(64),
      node: "cycle:3/verify",
      required,
      tasks,
      handoff,
      authorized: true,
      available: true,
    };
    expect(invoke({ ...request, available: false })).toEqual({ action: "local" });
    expect(invoke({ ...request, authorized: false })).toEqual({ action: "local" });
    expect(invoke({ ...request, blocked: true })).toEqual({ action: "blocked" });
    invoke({ ...request, node: "cycle:3/repair_current" }, 1);
    invoke({ ...request, node: "cycle:2/verify" }, 1);
    invoke({ ...request, tasks: tasks.slice(0, 4) }, 1);
    const assigned = invoke(request);
    expect(assigned).toMatchObject({
      action: "delegate",
      preferredModel: "gpt-6.2-sol",
      reasoningEffort: "medium",
      total: 201,
      execute: 200,
      review: 0,
    });
    const packet = JSON.parse(readFileSync(assigned.path!, "utf8"));
    expect(packet.required).toEqual(required);
    expect(packet.execute.map((row: { caseId: string }) => row.caseId)).toEqual(
      required.slice(0, -1),
    );
    expect(packet.held).toEqual([{ caseId: "open", reason: "safe" }]);
    expect(packet).not.toHaveProperty("handoff");
    expect(packet.cases).toHaveLength(200);
    expect(packet.dependencySets).toEqual([["plugins/package.json"]]);
    expect(packet.cases[0].dependencySet).toBe(0);
    expect(packet.cases[0]).not.toHaveProperty("dependencies");
    expect(createHash("sha256").update(readFileSync(assigned.path!)).digest("hex")).toBe(
      assigned.sha256,
    );
    expect(invoke(request)).toMatchObject({ action: "reconcile", path: assigned.path });
    expect(invoke({ ...request, available: false })).toMatchObject({ action: "reconcile" });
    expect(invoke({ ...request, version: "b".repeat(64) })).toMatchObject({
      action: "reconcile",
    });
  }
  it("retains only the outstanding packet across cancellation and keeps unrelated cases eligible", () =>
    archiveTest(checkInterrupted));
  function checkInterrupted(invoke: Invoke) {
    const handoff = invoke({ mode: "compact", handoff: seed });
    const item = {
      ...task,
      caseId: "open",
      kind: "verify",
      file: "package.json",
      dependencies: ["plugins/package.json"],
      match: { ...task.match, untried: true },
      decision: undefined,
      environment: "isolated",
    };
    const input = {
      runId,
      node: "cycle:1/verify",
      round: 1,
      pass: 1,
      version: "b".repeat(64),
      handoff,
      tasks: [item],
      required: ["open"],
      localBatch: true,
    };
    invoke({ ...input, mode: "delegate" });
    const next = invoke({
      mode: "initialize",
      runId: "resume",
      previous: { runId, sha256: handoff.archive.sha256, handoff },
    });
    const ready = invoke({
      ...input,
      mode: "preflight",
      handoff: next,
      runId: "resume",
      tasks: [item, { ...item, caseId: "independent" }],
      required: ["open", "independent"],
    });
    expect(ready).toMatchObject({
      execute: ["independent"],
      held: [{ caseId: "open", reason: "safe" }],
    });
  }
  it("reserves a single local execution when native delegation is unavailable", () =>
    archiveTest(checkLocalBatch));
  function checkLocalBatch(invoke: Invoke) {
    const handoff = invoke({ mode: "compact", handoff: seed });
    const tasks = Array.from({ length: 200 }, (_, i) => ({
      ...task,
      caseId: String(i),
      kind: "verify",
      file: "package.json",
      dependencies: ["plugins/package.json"],
      environment: "isolated",
      match: { ...task.match, untried: true },
      decision: undefined,
    }));
    const request = {
      mode: "delegate",
      runId,
      round: 1,
      node: "cycle:1/verify",
      pass: 1,
      version: "a".repeat(64),
      handoff,
      required: tasks.map((t) => t.caseId),
      tasks,
      localBatch: true,
    };
    expect(invoke(request)).toMatchObject({
      action: "local-batch",
      workerId: "local",
      execute: 200,
    });
    expect(invoke({ ...request, pass: 2, authorized: true, available: true })).toMatchObject({
      action: "reconcile",
    });
  }
  it("keeps independent tests running when an isolated collector cannot parse one exit", () =>
    archiveTest(checkCollector));
  function checkCollector(invoke: Invoke) {
    const handoff = invoke({ mode: "compact", handoff: seed });
    const required = ["bad-parser", "next"];
    const tasks = required.map((caseId) => ({
      ...task,
      kind: "verify",
      file: "package.json",
      caseId,
      decision: undefined,
      environment: "synthetic",
      dependencies: ["plugins/package.json"],
      match: { authorized: true, safe: true, untried: true },
    }));
    const q = {
      runId,
      handoff,
      required,
      tasks,
      round: 1,
      pass: 1,
      localBatch: true,
      version: "c".repeat(64),
      node: "cycle:1/verify",
    };
    const packet = invoke({ ...q, mode: "delegate" });
    const ctl = {
      runId,
      node: q.node,
      version: q.version,
      path: packet.path,
      sha256: packet.sha256,
      workerId: "local",
    };
    const exercise = `
        import {runBatch} from "./paseo-workflows/paseo-code-change-gpt-v5/scripts/run-batch.mjs";
        import {readFileSync} from "node:fs";
        const ctl=JSON.parse(readFileSync(0,"utf8"));
        await runBatch({...ctl,mode:"bind"});
        const result=await runBatch({...ctl,mode:"run"},({task})=>({
          args:["-e","process.exit(0)"],
          collect() {
            if (task.caseId==="bad-parser") throw Error("missing report");
            return {matched:true,passed:true,clean:true,report:{path:process.cwd()+"/package.json",sha256:"${createHash(
              "sha256",
            )
              .update(readFileSync(path.join(root, "package.json")))
              .digest("hex")}"}};
          }
        }));
        console.log(JSON.stringify(result));`;
    const temp = path.dirname(handoff.archive.directory);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", exercise], {
      cwd: root,
      input: JSON.stringify(ctl),
      encoding: "utf8",
      env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
    });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toMatchObject({
      action: "reconcile",
      remaining: 0,
      counts: { unresolved: 1, passed: 1 },
    });
  }

  it("runs one serial batch through a failed case and resumes the same owner for the delta", () => {
    const temp = mkdtempSync(path.join(tmpdir(), "v5-batch-test-"));
    const workspace = mkdtempSync(path.join(temp, "repo-"));
    const invoke = (script: string, data: object, code = 0) => {
      const child = spawnSync(
        process.execPath,
        [path.join(directory, "scripts", script + ".mjs")],
        {
          cwd: workspace,
          input: JSON.stringify(data),
          encoding: "utf8",
          env: { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp },
        },
      );
      expect(child.status, child.stderr).toBe(code);
      return code === 0 ? JSON.parse(child.stdout) : undefined;
    };
    try {
      symlinkSync(
        path.join(root, "node_modules"),
        path.join(workspace, "node_modules"),
        "junction",
      );
      writeFileSync(path.join(workspace, "package.json"), '{"type":"module"}');
      const fixture = "exact.test.mjs";
      writeFileSync(
        path.join(workspace, fixture),
        [
          'import {test,expect} from "vitest";',
          'test("red (1)",async()=>expect((await import("./dep.json")).default.value).toBe(2));',
          'test("green + 2",()=>expect(process.env.PASEO_HOME).toContain("daemon"));',
          'test("other",()=>expect.fail("not requested"));',
        ].join("\n"),
      );
      const dep = path.join(workspace, "dep.json");
      writeFileSync(dep, '{"value":1}');
      const digest = () => createHash("sha256").update(readFileSync(dep)).digest("hex");
      const before = digest();
      const handoff = invoke("task-evidence", { mode: "compact", runId, handoff: seed });
      const required = ["red (1)", "green + 2", "blocked"];
      const tasks = required.map((caseId) =>
        Object.assign({}, task, {
          kind: "verify",
          caseId,
          testName: caseId,
          file: fixture,
          dependencies: [caseId === "red (1)" ? "dep.json" : "package.json"],
          environment: "synthetic",
          match: { authorized: true, safe: caseId !== "blocked", untried: true },
          decision: undefined,
        }),
      );
      const request = {
        mode: "delegate",
        runId,
        round: 1,
        pass: 1,
        node: "cycle:1/verify",
        version: "a".repeat(64),
        handoff,
        required,
        tasks,
        authorized: true,
        available: true,
        request: { approved: true, values: { change: "repair fixture" } },
      };
      const preview = invoke("task-evidence", { ...request, mode: "preflight" });
      expect(preview.execute).toEqual(required.slice(0, 2));
      expect(
        invoke("task-evidence", {
          ...request,
          preflightDigest: preview.digest,
          tasks: tasks.slice(1),
          required: required.slice(1),
        }).action,
      ).toBe("preflight");
      const packet = invoke("task-evidence", { ...request, preflightDigest: preview.digest });
      expect(packet).toMatchObject({ action: "delegate", execute: 2, review: 0 });
      const ctl = {
        runId,
        node: request.node,
        version: request.version,
        workerId: "sol-a",
        path: packet.path,
        sha256: packet.sha256,
      };
      const next = { ...request, pass: 2, version: "b".repeat(64) };
      expect(invoke("task-evidence", next)).toMatchObject({ action: "reconcile" });
      invoke("run-batch", { ...ctl, mode: "bind", sha256: "0".repeat(64) }, 1);
      invoke("run-batch", { ...ctl, mode: "bind" });
      invoke("run-batch", { ...ctl, mode: "run", workerId: "sol-b" }, 1);
      const result = invoke("run-batch", { ...ctl, mode: "run" });
      expect(result).toMatchObject({
        action: "complete",
        counts: { passed: 1, failed: 1 },
        workerId: "sol-a",
      });
      const rows = JSON.parse(readFileSync(result.coverage, "utf8")).cases;
      expect(rows.map((row: { caseId: string }) => row.caseId)).toEqual(required.slice(0, 2));
      expect(rows[0]).toMatchObject({ closed: true, matched: true, exitCode: 1, passed: false });
      expect(rows[1]).toMatchObject({ closed: true, matched: true, exitCode: 0, passed: true });
      expect(rows[0].endedAt).toBeLessThanOrEqual(rows[1].startedAt);
      expect(invoke("run-batch", { ...ctl, mode: "run" })).toEqual(result);
      expect(invoke("task-evidence", next).action).toBe("reconcile");
      expect(
        invoke("task-evidence", {
          ...next,
          delta: { receipts: [{ ...rows[0], pass: 2 }, rows[1]] },
        }).action,
      ).toBe("reconcile");
      writeFileSync(dep, '{"value":2}');
      const rechecks = [
        {
          caseId: rows[0].caseId,
          executionId: rows[0].executionId,
          assertionsReviewed: true,
          limitsSatisfied: true,
          changes: [{ file: "dep.json", before, after: digest() }],
        },
      ];
      const followInput = {
        ...next,
        delta: { receipts: rows },
        rechecks,
        confirmedReuse: [rows[1]],
      };
      const resumed = invoke("task-evidence", {
        ...followInput,
        preflightDigest: invoke("task-evidence", { ...followInput, mode: "preflight" }).digest,
      });
      expect(resumed).toMatchObject({
        action: "resume",
        workerId: "sol-a",
        execute: 1,
        node: request.node,
      });
      const follow = {
        ...ctl,
        path: resumed.path,
        sha256: resumed.sha256,
        node: next.node,
        version: next.version,
      };
      writeFileSync(dep, '{"drift":true}');
      invoke("run-batch", { ...follow, mode: "run" }, 1);
      expect(invoke("task-evidence", { ...next, pass: 3 }).action).toBe("reconcile");
      writeFileSync(dep, '{"value":2}');
      const fixed = invoke("run-batch", { ...follow, mode: "run" });
      expect(fixed).toMatchObject({
        action: "complete",
        counts: { passed: 1, failed: 0, unresolved: 0 },
      });
      expect(JSON.parse(readFileSync(fixed.coverage, "utf8")).cases).toMatchObject([
        { caseId: "red (1)", node: request.node, pass: 2, priorAttempts: 1 },
      ]);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 20000);

  it("only delegates outstanding verification after repair and leaves approved reuse with the parent", () =>
    archiveTest((invoke) => {
      const old = {
        ...task,
        kind: "verify",
        file: "package.json",
        dependencies: ["plugins/package.json"],
        environment: "isolated",
        match: { ...task.match, untried: true },
        decision: undefined,
      };
      const checked = {
        ...receipt(1),
        caseId: old.caseId,
        fingerprint: run({ mode: "snapshot", task: old }).fingerprint,
      };
      const handoff = invoke({ mode: "compact", handoff: seed, delta: { receipts: [checked] } });
      const request = {
        mode: "delegate",
        node: "cycle:4/verify",
        round: 4,
        pass: 2,
        version: "f".repeat(64),
        required: ["back"],
        tasks: [old],
        confirmedReuse: [checked],
        handoff,
        authorized: true,
        available: true,
      };
      expect(invoke(request)).toEqual({ action: "local" });
      invoke({ ...request, pass: 0 }, 1);
      const result = invoke({
        ...request,
        required: ["back", "next"],
        tasks: [old, { ...old, caseId: "next" }],
      });
      expect(result).toMatchObject({ action: "delegate", total: 2, execute: 1, review: 0 });
      expect(JSON.parse(readFileSync(result.path!, "utf8")).cases).toMatchObject([
        { caseId: "next" },
      ]);
    }));
  it("gives one native child the complete sweep and reconciles interrupted dispatch before fallback", () =>
    archiveTest(checkDelegation));
  it("restricts native delegation to the single tester node", () => {
    for (const id of ["verify"]) {
      const node = step(id);
      if (node?.kind !== "agent-turn") throw new Error(id);
      expect(node.prompt).toContain('mode:"delegate"');
      expect(node.prompt).not.toContain("不派生");
    }
    expect(source.match(/mode:\\"delegate\\"/g)).toHaveLength(1);
    expect(step("request")).toMatchObject({
      question: expect.stringContaining("一个原生子 Agent"),
    });
  });
  it("rebuilds stale eligibility from verified scope without changing live holds or old receipts", () =>
    archiveTest(checkResume));
  function checkResume(invoke: Invoke) {
    const required = ["c1", "c2", "c3", "c4", "c5"];
    const receipts = required.map((_, i) => ({ ...receipt(i + 1), exitCode: 0, matched: true }));
    const previous = invoke({
      mode: "compact",
      handoff: seed,
      delta: { receipts, entries: [{ caseId: "c2", status: "unresolved" }] },
    });
    const nextId = "next-run";
    const handoff = invoke({
      mode: "initialize",
      runId: nextId,
      previous: { runId, sha256: previous.archive.sha256, handoff: previous },
    });
    const tasks = required.map((caseId) => ({
      ...task,
      caseId,
      decision: undefined,
      kind: "verify",
      file: "package.json",
      dependencies: ["plugins/package.json"],
      environment: "isolated",
      match: { authorized: caseId !== "c3", safe: caseId !== "c4", untried: true },
    }));
    const prior = {
      runId,
      required,
      tasks: tasks.map((t) => ({ ...t, match: { authorized: true, safe: false, untried: false } })),
      cases: receipts.map((r) => ({
        caseId: r.caseId,
        state: "legacy",
        sourceFingerprint: r.fingerprint,
        executionId: r.caseId === "c5" ? "wrong" : r.executionId,
      })),
    };
    const input = {
      mode: "resume",
      runId: nextId,
      handoff,
      tasks,
      required,
      prior,
      request: { approved: true, values: { change: "verify" } },
    };
    const rebuilt = invoke(input);
    expect(rebuilt).toMatchObject({ restored: ["c1", "c2", "c5"] });
    const extra = { ...tasks[0], caseId: "new" };
    const expanded = {
      ...input,
      required: [...required, "new"],
      planRequired: ["new", ...required],
      tasks: [...tasks, extra],
      added: ["new"],
    };
    const merged = invoke(expanded);
    expect(merged.required).toEqual(expanded.planRequired);
    expect(merged.tasks[0]).toEqual(JSON.parse(JSON.stringify(extra)));
    expect(merged.restored).toEqual(rebuilt.restored);
    invoke({ ...expanded, added: [] }, 1);
    invoke({ ...expanded, added: ["new", "c1"] }, 1);
    invoke({ ...expanded, added: ["new", "new"] }, 1);
    invoke({ ...expanded, tasks: [extra, ...tasks.slice(1)] }, 1);
    expect(
      invoke({ ...input, tasks: rebuilt.tasks, mode: "preflight", round: 1, pass: 1 }),
    ).toMatchObject({ execute: ["c1", "c2", "c5"] });
    invoke({ ...input, request: { approved: false } }, 1);
    invoke({ ...input, prior: { ...prior, runId: "other" } }, 1);
    invoke({ ...input, prior: { ...prior, tasks: prior.tasks.slice(1) } }, 1);
    invoke(
      {
        ...input,
        prior: {
          ...prior,
          tasks: [{ ...prior.tasks[0], testName: "changed" }, ...prior.tasks.slice(1)],
        },
      },
      1,
    );
  }

  it("lets the current isolated verification supersede old holds without replaying live work", () =>
    archiveTest(checkIndependentVerification));
  function checkIndependentVerification(invoke: Invoke) {
    const previous = invoke({
      mode: "compact",
      handoff: seed,
      delta: {
        entries: [
          { caseId: "c1", neverResend: true },
          { caseId: "c3", status: "unresolved" },
        ],
        receipts: [{ ...receipt(2), closed: false }],
        taskHistory: [1, 2, 3, 4].map((round) => ({
          caseId: "c3",
          runId,
          round,
          outcome: "failed",
          closed: true,
        })),
      },
    });
    const currentRun = "new-isolated";
    const initial = invoke({
      mode: "initialize",
      runId: currentRun,
      previous: { runId, sha256: previous.archive.sha256, handoff: previous },
    });
    const required = ["c1", "c2", "c3", "live", "unsafe", "denied"];
    const tasks = required.map((caseId) => ({
      ...task,
      caseId,
      kind: "verify",
      file: "package.json",
      dependencies: ["plugins/package.json"],
      environment: "isolated",
      decision: undefined,
      match: { authorized: caseId !== "denied", safe: caseId !== "unsafe", untried: true },
    }));
    const request = { approved: true, values: { change: "verify in a new synthetic fixture" } };
    const prior = {
      runId,
      required,
      tasks: tasks.map((t) =>
        Object.assign({}, t, { match: { authorized: true, safe: false, untried: false } }),
      ),
      cases: required.map((caseId) => ({ caseId, status: "inflight" })),
    };
    const resumed = invoke({
      mode: "resume",
      runId: currentRun,
      request,
      required,
      tasks,
      prior,
      handoff: initial,
    });
    const handoff = invoke({
      mode: "compact",
      runId: currentRun,
      handoff: initial,
      delta: { entries: [{ runId: currentRun, caseId: "live", status: "unresolved" }] },
    });
    const q = {
      runId: currentRun,
      round: 1,
      pass: 1,
      version: "a".repeat(64),
      node: "cycle:1/verify",
      handoff,
      required,
      request,
      tasks: resumed.tasks,
      adapterCases: required,
      localBatch: true,
    };
    const preview = invoke({ ...q, mode: "preflight" });
    expect(preview).toMatchObject({ execute: required.slice(0, 3), confirmed: 0 });
    const split = {
      ...q,
      mode: "split",
      head: "base",
      tasks: tasks.map((t) => ({
        ...t,
        decision:
          t.caseId === "c3"
            ? {
                category: "unknown",
                cause: "missing frame",
                evidence: "old receipt",
                steps: "capture frame",
              }
            : undefined,
      })),
      orders: tasks.map(({ caseId, file: target, grant }) => ({
        caseId,
        file: target,
        grant,
        action: "verify",
        verification: "check original assertion",
      })),
    };
    expect(invoke(split)).toMatchObject({ verify: required.slice(0, 3), ready: false, orders: [] });
    expect(invoke({ ...split, request: undefined })).toMatchObject({ verify: [] });
    expect(invoke({ ...split, request: { approved: false } })).toMatchObject({ verify: [] });
    const conflict = split.tasks.map((t) =>
      t.decision ? { ...t, decision: { ...t.decision, category: "requirement" } } : t,
    );
    expect(invoke({ ...split, tasks: conflict })).toMatchObject({ verify: ["c1", "c2"] });
    expect(invoke({ ...q, mode: "reconcile" })).toMatchObject({ execute: required.slice(0, 3) });
    expect(
      invoke({ ...q, mode: "regression", accepted: required, regressionCycle: 1 }),
    ).toMatchObject({
      execute: required.slice(0, 3).map((caseId) => ({ caseId })),
    });
    expect(
      invoke({
        ...q,
        mode: "preflight",
        request: { approved: true, values: { change: "禁止重跑" } },
      }),
    ).toMatchObject({ execute: [] });
    expect(invoke({ ...q, mode: "preflight", request: { approved: false } })).toMatchObject({
      execute: [],
    });
    const packet = invoke({ ...q, mode: "delegate", preflightDigest: preview.digest });
    const rows = JSON.parse(readFileSync(packet.path!, "utf8")).execute;
    expect(rows).toMatchObject([
      { caseId: "c1" },
      { caseId: "c2", priorAttempts: 1 },
      { caseId: "c3" },
    ]);
    expect(invoke({ ...q, mode: "delegate", preflightDigest: preview.digest })).toMatchObject({
      action: "reconcile",
    });
    const receipts = rows.map((r: { caseId: string; fingerprint: string }, i: number) =>
      Object.assign({}, receipt(i + 1), {
        runId: currentRun,
        caseId: r.caseId,
        executionId: "new-" + i,
        fingerprint: r.fingerprint,
        matched: true,
        exitCode: 0,
      }),
    );
    const done = invoke({ mode: "compact", runId: currentRun, handoff, delta: { receipts } });
    expect(done.counts.receipts).toBe(4);
    expect(invoke({ ...q, mode: "sweep", handoff: done, confirmedReuse: receipts })).toMatchObject({
      confirmed: 3,
      execute: [],
    });
    const results = path.join(done.archive.directory, "results-" + packet.sha256);
    mkdirSync(results);
    const owner = { workerId: "local", packet: packet.sha256 };
    const save = (name: string, data: object) => {
      const body = JSON.stringify(data);
      const filename = path.join(results, name + ".json");
      writeFileSync(filename, body);
      return { path: filename, sha256: createHash("sha256").update(body).digest("hex") };
    };
    save("../batch-owner", { workerId: "local", runId: currentRun, root: realpathSync(root) });
    const original = save("coverage", { ...owner, cases: [{ ...receipts[0], closed: false }] });
    save("summary", { ...owner, action: "reconcile", sha256: original.sha256 });
    const coverage = save("continuation-coverage", { ...owner, cases: receipts });
    save("continuation-summary", { ...owner, coverage, remaining: 0, counts: { unresolved: 0 } });
    const later = invoke({
      mode: "initialize",
      runId: "later",
      previous: { runId: currentRun, sha256: done.archive.sha256, handoff: done },
    });
    expect(
      invoke({
        ...q,
        mode: "preflight",
        runId: "later",
        handoff: later,
        confirmedReuse: receipts,
      }),
    ).toMatchObject({ confirmed: 3 });
    save("continuation-coverage", { ...owner, cases: [] });
    invoke(
      {
        mode: "initialize",
        runId: "later",
        previous: { runId: currentRun, sha256: done.archive.sha256, handoff: done },
      },
      1,
    );
  }

  it("archives oversized pending handoffs and verifies their owner and digest before expansion", () =>
    archiveTest(checkPending));
  function checkPending(invoke: Invoke) {
    const handoff = invoke({ mode: "compact", handoff: seed });
    const tasks = Array.from({ length: 193 }, (_, i) => ({
      ...task,
      caseId: "hold-" + i,
      kind: "verify",
      match: { ...task.match, safe: false },
      fixture: "示例".repeat(200),
    }));
    const result = invoke({
      mode: "sweep",
      handoff,
      tasks,
      required: tasks.map((t) => t.caseId),
      pending: tasks,
      round: 1,
      pass: 1,
    });
    expect(result).toMatchObject({ next: "blocked", plan: { pendingSource: { count: 193 } } });
    const { pendingSource } = result.plan!;
    expect(invoke({ mode: "expand", handoff, pendingSource }).tasks).toEqual(tasks);
    invoke({ mode: "expand", handoff, pendingSource: { ...pendingSource, count: 192 } }, 1);
    invoke(
      { mode: "expand", handoff, pendingSource: { ...pendingSource, sha256: "f".repeat(64) } },
      1,
    );
    invoke({ mode: "expand", handoff, pendingSource, tasks: [] }, 1);
  }

  it("fails closed for missing, corrupted or cross-run archives without deleting shared data", () =>
    archiveTest((invoke) => {
      const handoff = invoke({ mode: "compact", handoff: seed, delta: { taskHistory: history } });
      invoke({ mode: "compact", handoff, runId: "other" }, 1);
      invoke({ mode: "compact", handoff: { ...handoff, archive: null } }, 1);
      invoke(
        {
          mode: "compact",
          handoff: { ...handoff, archive: { ...handoff.archive, directory: root } },
        },
        1,
      );
      const segment = path.join(handoff.archive.directory, handoff.archive.sha256 + ".json");
      writeFileSync(segment, "{}");
      invoke({ mode: "compact", handoff, delta: { taskHistory: [] } }, 1);
      expect(readFileSync(segment, "utf8")).toBe("{}");
      rmSync(segment);
      invoke({ mode: "lookup", caseId: "back", handoff }, 1);
    }));
});

describe("V5 incremental verification", () => {
  const target = (caseId: string) => ({
    ...task,
    caseId,
    kind: "verify",
    file: "package.json",
    dependencies: ["plugins/package.json"],
    environment: "isolated",
    decision: undefined,
    match: { authorized: true, safe: true, untried: true },
  });
  const options = { runId: "active", round: 5, pass: 1, history: [], receipts: [] };
  const plan = (tasks: object[], extra: object = {}) =>
    run({ ...options, mode: "planBatch", tasks, ...extra });
  const receipt = (caseId: string) => ({
    caseId,
    executionId: "id-" + caseId,
    runId: "older",
    round: 3,
    fingerprint: run({ mode: "snapshot", task: target(caseId) }).fingerprint,
    closed: true,
    complete: true,
    passed: true,
    isolation: true,
  });

  it("separates stale passes from execution limits without unblocking unsafe work", () => {
    const current = target("changed");
    const prior = { ...receipt("changed"), fingerprint: "a".repeat(64) };
    const args = { ...options, mode: "reconcile", tasks: [current], receipts: [prior] };
    expect(run(args)).toMatchObject({ changed: ["changed"], held: [], execute: ["changed"] });
    const denied = { ...current, match: { ...current.match, safe: false, untried: false } };
    expect(run({ ...args, tasks: [denied] })).toMatchObject({
      changed: ["changed"],
      execute: [],
      held: [{ caseId: "changed", reason: "safe" }],
    });
    expect(
      run({ ...args, receipts: [{ ...prior, runId: options.runId, round: options.round }] }),
    ).toMatchObject({ execute: [], held: [{ reason: "already-attempted" }] });
    expect(run({ ...args, receipts: [{ ...prior, closed: false }] })).toMatchObject({
      changed: [],
      execute: [],
      held: [{ reason: "unresolved" }],
    });
    expect(run({ ...args, receipts: [receipt("changed")] })).toMatchObject({
      changed: [],
      execute: [],
      exact: ["changed"],
    });
  });

  it("unlocks dependents consistently after checking the exact prerequisite receipt", () => {
    const a = receipt("a");
    const tasks = [target("a"), { ...target("b"), dependsOn: ["a"] }];
    const opts = { ...options, tasks, receipts: [a], confirmedReuse: [a] };
    expect(run({ ...opts, mode: "reconcile" }).execute).toEqual(["b"]);
    expect(run({ ...opts, mode: "planBatch" }).batch.tasks).toMatchObject([
      { caseId: "b", dependsOn: [] },
    ]);
    for (const confirmedReuse of [[], [a, a], [{ ...a, executionId: "other" }]]) {
      expect(run({ ...opts, confirmedReuse, mode: "reconcile" }).execute).toEqual([]);
      expect(run({ ...opts, confirmedReuse, mode: "planBatch" }).batch).toBeNull();
    }
    const chain = [{ ...tasks[0], dependsOn: ["missing"] }, tasks[1]];
    expect(run({ ...opts, tasks: chain, mode: "reconcile" }).execute).toEqual([]);
    expect(run({ ...opts, tasks: chain, mode: "planBatch" }).batch).toBeNull();
  });

  it("parks missing drivers without suppressing other ready cases or claiming completion", () => {
    const tasks = [
      { ...target("unit"), file: "plugins/agent-orchestration/server/planning.test.ts" },
      target("browser"),
    ];
    const input = {
      ...options,
      mode: "preflight",
      tasks,
      required: ["unit", "browser"],
      adapterCases: [],
    };
    const result = run(input);
    expect(result).toMatchObject({
      execute: ["unit"],
      held: [{ caseId: "browser", reason: "adapter" }],
      needsAdapter: ["browser"],
    });
    const ready = run({ ...input, adapterCases: ["browser"] });
    expect(ready.execute).toEqual(["unit", "browser"]);
    expect(ready.digest).not.toBe(result.digest);
    expect(run({ ...input, mode: "sweep" }).proof).toBeUndefined();
  });

  it("previews every fresh input even without a legacy profile, keeping genuine holds separate", () => {
    const tasks = Array.from({ length: 235 }, (_, i) => target("case-" + i));
    const receipts = tasks.map(({ caseId }, i) => ({
      caseId,
      runId: "prior",
      round: 1,
      executionId: "old-" + caseId,
      closed: i < 199,
      isolation: true,
      complete: true,
      passed: true,
      exitCode: 0,
      fingerprint: "a".repeat(64),
    }));
    const input = {
      ...options,
      mode: "preflight",
      tasks,
      receipts,
      required: tasks.map((t) => t.caseId),
    };
    const preview = run(input);
    expect(preview.execute).toEqual(input.required.slice(0, 199));
    expect(preview.held).toHaveLength(36);
    expect(preview.reviewHolds).toEqual([]);
    const narrowed = run({
      ...input,
      tasks: tasks.map((t, i) =>
        i < 157 ? { ...t, match: { ...t.match, safe: false, untried: false } } : t,
      ),
    });
    expect(narrowed.reviewHolds).toEqual(input.required.slice(0, 157));
    expect(narrowed.execute).toHaveLength(42);
    expect(narrowed.digest).not.toBe(preview.digest);
    expect(run({ ...input, tasks: tasks.slice(1) }).missing).toEqual(["case-0"]);
  });

  it("allows one evidenced replacement of a closed pass without retrying failures or ambiguous exits", () => {
    const prior = { ...receipt("legacy"), matched: true, exitCode: 0, complete: false };
    const t = {
      ...target("legacy"),
      evidenceGap: {
        executionId: prior.executionId,
        reason: "missing report",
        limitsSatisfied: true,
      },
    };
    const args = {
      ...options,
      request: { approved: true, values: { change: "verify missing evidence" } },
      mode: "preflight",
      tasks: [t],
      required: [t.caseId],
      receipts: [prior],
    };
    expect(run(args).execute).toEqual(["legacy"]);
    const intact = { ...prior, complete: true };
    expect(run({ ...args, receipts: [intact], confirmedReuse: [intact] })).toMatchObject({
      confirmed: 1,
      execute: [],
    });
    expect(
      run({ ...args, request: { approved: true, values: { change: "同一实际输入指纹最多一次" } } })
        .execute,
    ).toEqual([]);
    expect(
      run({
        ...args,
        mode: "regression",
        accepted: [],
        version: "b".repeat(64),
        regressionCycle: 1,
      }).execute,
    ).toHaveLength(1);
    for (const bad of [
      { closed: false },
      { isolation: false },
      { passed: false },
      { matched: false },
      { exitCode: 1 },
      { executionId: "other" },
      { runId: options.runId },
      { evidenceFor: "previous" },
    ])
      expect(run({ ...args, receipts: [{ ...prior, ...bad }] }).execute).toEqual([]);
    expect(
      run({ ...args, request: { approved: true, values: { change: "禁止重跑" } } }).execute,
    ).toEqual([]);
    expect(run({ ...args, tasks: [target("legacy")] }).execute).toEqual([]);
    expect(
      run({ ...args, receipts: [prior, { ...prior, executionId: "another" }] }).execute,
    ).toEqual([]);
  });

  it("sends all 216 changed passes to one fresh verification batch and keeps strict holds", () => {
    const prior = Array.from({ length: 216 }, (_, i) => target("prior-" + i));
    const receipts = prior.map((t) => ({
      caseId: t.caseId,
      executionId: "done-" + t.caseId,
      runId: "old",
      round: 1,
      closed: true,
      isolation: true,
      complete: true,
      passed: true,
      exitCode: 0,
      fingerprint: "f".repeat(64),
    }));
    const blocked = {
      ...target("touch"),
      match: { authorized: true, safe: false, untried: false },
    };
    const tasks = [...prior, blocked];
    const next = plan(tasks, { receipts });
    expect(next.batch.direct).toEqual({ verificationOnly: true, independent: true });
    expect(next.batch.tasks.map((t: { caseId: string }) => t.caseId)).toEqual(
      prior.map((t) => t.caseId),
    );
    expect(next.dispatch.deferred).toEqual([{ caseId: "touch", reason: "safe" }]);
    const result = run({
      ...options,
      mode: "sweep",
      required: tasks.map((t) => t.caseId),
      tasks,
      receipts,
    });
    expect(result.execute).toHaveLength(216);
    expect(result.held).toEqual(next.dispatch.deferred);
    expect(result.proof).toBeUndefined();
  });

  it("requires a bound review before reusing a pass across an unrelated helper change", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "paseo-v5-graph-"));
    const invoke = (payload: object) => {
      const r = spawnSync(process.execPath, [path.join(directory, "scripts/task-evidence.mjs")], {
        cwd: dir,
        input: JSON.stringify(payload),
        encoding: "utf8",
      });
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(r.stdout);
    };
    try {
      const t = {
        ...target("graph"),
        file: "case.test.ts",
        testName: "live",
        dependencies: ["shared.ts", "config.json"],
        analysis: "isolated-js",
      };
      const fixture = path.join(dir, t.file);
      const helper = path.join(dir, "shared.ts");
      const code =
        'import { read } from "./shared";\nfunction work(){return read()}\nfunction sibling(){return 1}\ndescribe("batch",()=>{it("live",()=>expect(work()).toBe(1));it("other",()=>expect(sibling()).toBe(1))})';
      writeFileSync(fixture, code);
      writeFileSync(
        helper,
        "function unused(){return 2}\nfunction inner(){return 1}\nexport function read(){return inner()}",
      );
      writeFileSync(path.join(dir, "config.json"), "{}");
      // Older runners recorded full dependency digests but no static profile.
      const doc = path.join(dir, "notes.md");
      const sha = (body: string) => createHash("sha256").update(body).digest("hex");
      writeFileSync(doc, "v1");
      const legacy = { ...t, analysis: undefined, dependencies: [...t.dependencies, "notes.md"] };
      const original = invoke({ mode: "snapshot", task: legacy });
      const prior = {
        ...receipt("graph"),
        basis: original.basis,
        fingerprint: original.fingerprint,
        matched: true,
        exitCode: 0,
      };
      writeFileSync(doc, "v2");
      const change = { file: "notes.md", before: sha("v1"), after: sha("v2") };
      const impactReview = {
        evidence: "Only the help text changed. The target reads shared.ts.",
        changes: [change],
      };
      const reviewInput = {
        ...options,
        mode: "sweep",
        tasks: [{ ...legacy, impactReview }],
        required: ["graph"],
        receipts: [prior],
      };
      const candidate = invoke(reviewInput);
      expect(candidate.review).toHaveLength(1);
      expect(candidate.proof).toBeUndefined();
      const confirmed = [{ ...candidate.review[0], equivalenceReviewed: true }];
      expect(invoke({ ...reviewInput, confirmedReuse: confirmed }).proof).toBeTruthy();
      for (const extra of [
        { impactReview: undefined },
        { requireExecution: true },
        { assertion: "changed" },
        { impactReview: { ...impactReview, evidence: "" } },
        { impactReview: { ...impactReview, changes: [{ ...change, before: sha("wrong") }] } },
      ]) {
        expect(
          invoke({
            ...reviewInput,
            tasks: [{ ...legacy, impactReview, ...extra }],
            confirmedReuse: confirmed,
          }).execute,
        ).toHaveLength(1);
      }
      writeFileSync(doc, "v3");
      expect(invoke({ ...reviewInput, confirmedReuse: confirmed }).execute).toHaveLength(1);
      const before = invoke({ mode: "snapshot", task: t });
      const planned = invoke({ ...options, mode: "sweep", tasks: [t], required: ["graph"] });
      expect(planned.execute[0].profile).toEqual(before.profile);
      expect(before.profile.digest).toMatch(/^[a-f0-9]{64}$/);
      const old = {
        ...receipt("graph"),
        fingerprint: before.fingerprint,
        profile: before.profile,
        matched: true,
        exitCode: 0,
      };
      const args = { ...options, mode: "sweep", tasks: [t], required: ["graph"], receipts: [old] };
      writeFileSync(fixture, code.replace("sibling(){return 1", "sibling(){return 3"));
      writeFileSync(
        helper,
        "function unused(){return 3}\nfunction inner(){return 1}\nexport function read(){return inner()}",
      );
      const proposed = invoke(args);
      expect(proposed.execute).toEqual([]);
      expect(proposed.proof).toBeUndefined();
      const [review] = proposed.review;
      expect(review.sourceFingerprint).toBe(old.fingerprint);
      expect(review.fingerprint).not.toBe(old.fingerprint);
      const confirmedReuse = [{ ...review, equivalenceReviewed: true }];
      expect(invoke({ ...args, confirmedReuse: [review] }).proof).toBeUndefined();
      expect(invoke({ ...args, confirmedReuse }).confirmed).toBe(1);
      expect(
        invoke({
          ...args,
          confirmedReuse,
          mode: "regression",
          accepted: ["graph"],
          regressionCycle: 1,
          version: "a".repeat(64),
        }).proof,
      ).toBeTruthy();
      for (const extra of [
        { tasks: [{ ...t, requireExecution: true }] },
        { receipts: [{ ...old, profile: undefined }] },
        { receipts: [{ ...old, passed: false }] },
        { receipts: [{ ...old, profile: { ...old.profile, fingerprint: "0".repeat(64) } }] },
        { tasks: [{ ...t, environment: "new" }] },
        { tasks: [{ ...t, assertion: "new" }] },
        { tasks: [{ ...t, fixture: "new" }] },
      ])
        expect(invoke({ ...args, ...extra, confirmedReuse }).execute).toHaveLength(1);
      writeFileSync(
        helper,
        "function unused(){return 3}\nfunction inner(){return 4}\nexport function read(){return inner()}",
      );
      expect(invoke({ ...args, confirmedReuse }).execute).toHaveLength(1);
      writeFileSync(fixture, code.replace("work(){return read()", "work(){return sibling()"));
      expect(invoke({ ...args, confirmedReuse }).execute).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reconciles a conditional test with its actual assertion without waiving required edits", () => {
    const assigned = {
      ...target("covered"),
      file: path.relative(root, import.meta.filename),
      testName: "opens the exact V5 entry with the plugin file loader",
      assertion: "expect(loaded.path).toBe(name)",
      route: "normal",
      kind: "test",
      intent: "coverage",
    };
    const existing = {
      sha256: createHash("sha256")
        .update(readFileSync(import.meta.filename))
        .digest("hex"),
      snippet: assigned.assertion,
    };
    const order = {
      ...assigned,
      action: "verify",
      verification: "execute the exact case",
      existing,
    };
    const input = { ...options, tasks: [assigned], orders: [order], head: "abc" };
    expect(run({ ...input, mode: "split" })).toMatchObject({
      verify: ["covered"],
      astra: [],
      orders: [],
    });
    expect(run({ ...input, mode: "checkBatch", proofs: [] })).toMatchObject({
      verified: true,
      provenCaseIds: [],
    });
    expect(
      run({ ...input, mode: "delivery", changes: { proofs: [] } }).readiness.proofsComplete,
    ).toBe(true);
    const fake = "expect(loaded.path).toBe(other)";
    for (const extra of [
      { orders: [] },
      { orders: [order, order] },
      { orders: [{ ...order, grant: "other" }] },
      { tasks: [{ ...assigned, intent: undefined }] },
      { tasks: [{ ...assigned, kind: "repair" }] },
      { orders: [{ ...order, existing: { ...existing, sha256: "0".repeat(64) } }] },
      {
        tasks: [{ ...assigned, assertion: fake }],
        orders: [{ ...order, assertion: fake, existing: { ...existing, snippet: fake } }],
      },
    ])
      expect(run({ ...input, ...extra, mode: "checkBatch", proofs: [] }, 1).issues).toMatchObject([
        { caseId: "covered" },
      ]);
  });

  it("closes a fixture repair and its unaffected sibling in one cycle using distinct receipts", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "v5-fixture-"));
    const fixtureFile = "example.test.ts";
    const testCode =
      'import {it,expect} from "vitest";\nit("draft",()=>{open(1);expect(read()).toBe(1)})\nit("panel",()=>expect(panel()).toBe(2))';
    const request = { approved: true, values: { change: "fix panel" } };
    const tasks = ["draft", "panel"].map((testName) =>
      Object.assign(target(testName), {
        testName,
        file: fixtureFile,
        independent: true,
        dependencies: [fixtureFile, "dep.json"],
      }),
    );
    const input = { ...options, tasks, request, mode: "sweep", required: ["draft", "panel"] };
    const invoke = (data: object) => {
      const result = spawnSync(
        process.execPath,
        [path.join(directory, "scripts/task-evidence.mjs")],
        {
          cwd: dir,
          input: JSON.stringify(data),
          encoding: "utf8",
        },
      );
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const write = (value: string) => {
      writeFileSync(path.join(dir, fixtureFile), value);
      return createHash("sha256").update(value).digest("hex");
    };
    try {
      writeFileSync(path.join(dir, "dep.json"), "{}");
      const before = write(testCode);
      const [red, green] = invoke(input).execute;
      expect(red.basis).toBeDefined();
      expect(green.profile).toBeDefined();
      const result = (row: object, pass: number, passed: boolean, executionId: string) => ({
        ...row,
        executionId,
        runId: options.runId,
        round: options.round,
        pass,
        matched: true,
        closed: true,
        complete: true,
        isolation: true,
        passed,
        exitCode: passed ? 0 : 1,
      });
      const receipts = [result(red, 1, false, "first"), result(green, 1, true, "sibling")];
      const after = write(testCode.replace("open(1)", "open(2)"));
      const fix = {
        caseId: "draft",
        executionId: "first",
        limitsSatisfied: true,
        assertionsReviewed: true,
        changes: [{ file: fixtureFile, before, after }],
      };
      const next = { ...input, pass: 2, receipts, rechecks: [fix] };
      const sweep = invoke(next);
      expect(sweep.execute.map((r: { caseId: string }) => r.caseId)).toEqual(["draft"]);
      expect(sweep.review).toMatchObject([{ caseId: "panel", executionId: "sibling" }]);
      expect(sweep.proof).toBeUndefined();
      expect(invoke({ ...next, pass: 5 }).execute).toEqual(sweep.execute);
      const [second] = sweep.execute;
      const reviewed = { ...sweep.review[0], equivalenceReviewed: true };
      expect(
        invoke({
          ...next,
          receipts: [...receipts, result(second, 2, true, "second")],
          confirmedReuse: [reviewed, { ...second, executionId: "second" }],
        }),
      ).toMatchObject({
        confirmed: 2,
        proof: expect.any(String),
        execute: [],
        held: [],
      });
      for (const extra of [
        { pass: 1 },
        { request: { approved: true, values: { change: "禁止重跑" } } },
        { request: undefined },
        { request: { approved: false, values: request.values } },
        { request: { approved: true, values: { ...request.values, recheck: "每例每轮一次" } } },
        { request: { approved: true, values: { ...request.values, fixture: "每例每轮最多一次" } } },
        { receipts: [{ ...receipts[0], closed: false }, receipts[1]] },
        { receipts: [{ ...receipts[0], exitCode: null }, receipts[1]] },
        { receipts: [{ ...receipts[0], basis: undefined }, receipts[1]] },
        { rechecks: [{ ...fix, assertionsReviewed: false }] },
        { rechecks: [{ ...fix, executionId: "sibling" }] },
        { tasks: [{ ...tasks[0], assertion: "weaker" }, tasks[1]] },
        { tasks: [{ ...tasks[0], fixture: "unrelated" }, tasks[1]] },
      ])
        expect(invoke({ ...next, ...extra }).execute).toEqual([]);
      // A second fix changes the loaded module. Both cases must see the new version.
      const initial = createHash("sha256").update("{}").digest("hex");
      const changed = createHash("sha256").update('{"v":2}').digest("hex");
      writeFileSync(path.join(dir, "dep.json"), '{"v":2}');
      const dependency = { file: "dep.json", before: initial, after: changed };
      const third = {
        ...next,
        pass: 3,
        receipts: [...receipts, result(second, 2, false, "again")],
        request: { approved: true, values: { change: "fix panel", recheck: "按修复版本定向复验" } },
        rechecks: [
          { ...fix, executionId: "again", changes: [dependency] },
          {
            ...fix,
            caseId: "panel",
            executionId: "sibling",
            changes: [...fix.changes, dependency],
          },
        ],
      };
      expect(invoke(third).execute.map((x: { caseId: string }) => x.caseId)).toEqual([
        "draft",
        "panel",
      ]);
      expect(
        invoke({ ...third, pass: 2 }).execute.map((x: { caseId: string }) => x.caseId),
      ).toEqual(["panel"]);
      expect(invoke({ ...third, rechecks: [fix] }).execute).toEqual([]);
      writeFileSync(path.join(dir, "dep.json"), "{}");
      const weakened = write(testCode.replace("toBe(1)", "toBe(0)"));
      expect(
        invoke({
          ...next,
          rechecks: [{ ...fix, changes: [{ file: fixtureFile, before, after: weakened }] }],
        }).execute,
      ).toEqual([]);
      // Nested cases have a whole-file fingerprint but no per-case assertion digest.
      const nested =
        'describe("editor", () => { it("draft", () => { open(1); expect(read()).toBe(1) }) })';
      const original = write(nested);
      const single = { ...input, required: ["draft"], tasks: [tasks[0]] };
      const [registered] = invoke(single).execute;
      expect(registered.basis.assertions).toBeUndefined();
      const edited = write(nested.replace("open(1)", "open(2)"));
      const review = {
        ...fix,
        changes: [{ file: fixtureFile, before: original, after: edited }],
      };
      for (const passed of [true, false]) {
        const retry = {
          ...single,
          pass: 2,
          receipts: [result(registered, 1, passed, "first")],
          rechecks: [review],
        };
        expect(invoke(retry)).toMatchObject({ execute: [{ caseId: "draft" }], confirmed: 0 });
        expect(invoke({ ...retry, mode: "preflight" })).toMatchObject({ execute: ["draft"] });
        expect(invoke({ ...retry, mode: "reconcile" })).toMatchObject({ execute: ["draft"] });
        expect(
          invoke({ ...retry, rechecks: [{ ...review, assertionsReviewed: false }] }).execute,
        ).toEqual([]);
        expect(invoke({ ...retry, rechecks: [fix] }).execute).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("only allows one approved recheck of a closed reproduction after a proven dependency fix", () => {
    const t = target("red");
    const dependency = t.dependencies[0];
    const before = "1".repeat(64);
    const after = createHash("sha256")
      .update(readFileSync(path.join(root, dependency)))
      .digest("hex");
    const fileHash = run({ mode: "snapshot", task: t }).fileHash;
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          t.caseId,
          t.file,
          t.testName,
          t.environment,
          [[dependency, before]],
          false,
          fileHash,
        ]),
      )
      .digest("hex");
    const prior = {
      ...receipt("red"),
      runId: options.runId,
      round: options.round,
      phase: "reproduction",
      matched: true,
      passed: false,
      exitCode: 1,
      fingerprint,
    };
    const fix = {
      caseId: "red",
      executionId: prior.executionId,
      limitsSatisfied: true,
      changes: [{ file: dependency, before, after }],
    };
    const request = { approved: true, values: { recheck: "修复后允许一次定向复验" } };
    const input = {
      ...options,
      mode: "sweep",
      required: ["red"],
      tasks: [t],
      request,
      receipts: [prior],
      rechecks: [fix],
    };
    expect(run(input).execute).toMatchObject([{ caseId: "red" }]);
    for (const extra of [
      { request: { ...request, values: { ...request.values, limits: "每例每轮一次" } } },
      { request: undefined },
      { request: { ...request, approved: false } },
      { rechecks: [{ ...fix, limitsSatisfied: false }] },
      { rechecks: [{ ...fix, changes: [{ file: dependency, before: "2".repeat(64), after }] }] },
      { tasks: [{ ...t, environment: "different compiler" }] },
      { receipts: [{ ...prior, closed: false }] },
      { receipts: [{ ...prior, matched: false }] },
      { receipts: [prior, { ...prior, executionId: "again" }] },
      { history: [{ caseId: "red", round: options.round, runId: options.runId, closed: false }] },
    ])
      expect(run({ ...input, ...extra }).execute).toEqual([]);
  });

  it("routes a requested, bound acceptance handoff through evidence gates without implementation", async () => {
    const handoff = {
      requested: true,
      inventory: "coverage.json",
      digest: "a".repeat(64),
      head: "target",
    };
    for (const key of Object.keys(handoff))
      expect(
        (await replay({ reviewHandoff: { ...handoff, [key]: undefined } })).review_handoff,
      ).toBe(false);
    expect((await replay({ reviewHandoff: handoff })).review_handoff).toBe(true);
    expect(step("review_handoff")).toMatchObject({
      whenTrue: [],
      otherwise: [{ id: "direct_verification" }],
    });
    expect(step("verify")).toMatchObject({
      inputs: expect.arrayContaining(["request.json", "baseline.json", "scope.md", "brief.md"]),
      prompt: expect.stringContaining("禁止改项目、运行测试、派工"),
      outputs: expect.arrayContaining(["checks.json", "round.json", "device-acceptance.json"]),
    });
    expect(step("cycle")).toMatchObject({
      body: [
        { id: "review_handoff" },
        { id: "verify" },
        { id: "implementation_blocked" },
        { id: "scope_review" },
        { id: "scope_check" },
        { id: "cycle_passed" },
      ],
    });
    expect(step("assignment_confirmed")).toMatchObject({
      whenTrue: [{ id: "reviews" }, { id: "adjudicate" }],
    });
  });

  it("keeps routine batches with one investigator and requires distinct questions for parallel work", async () => {
    const tasks = [target("a"), target("b")];
    const parallel = { independent: true, unresolved: true };
    const groups = {
      a: { ids: ["a"], question: "which caller writes?" },
      b: { ids: ["b"], question: "which event closes?" },
    };
    for (const batch of [
      { tasks },
      { tasks, parallel: true },
      { tasks, parallel },
      { tasks, parallel, groups: { a: groups.a } },
    ])
      expect((await replay({ batch })).parallel_investigation).toBe(false);
    expect((await replay({ batch: { tasks, parallel, groups } })).parallel_investigation).toBe(
      true,
    );
  });

  it("compares reviewed deltas once and keeps affected callers and open cases in scope", () => {
    const tasks = [
      target("a"),
      { ...target("b"), file: "other", dependencies: ["lib.ts"] },
      { ...target("c"), file: "third" },
    ];
    const files = { "package.json": "1".repeat(64), "lib.ts": "deleted" };
    const focus = (previous?: object) =>
      run({ mode: "focus", files, tasks, previous, open: ["missing"] });
    expect(focus()).toMatchObject({
      paths: ["lib.ts", "package.json"],
      cases: ["a", "b", "missing"],
    });
    const previous = {
      "package.json": files["package.json"],
      "lib.ts": "2".repeat(64),
      "reverted.ts": "3".repeat(64),
    };
    expect(focus(previous)).toMatchObject({
      paths: ["lib.ts", "reverted.ts"],
      cases: ["b", "missing"],
    });
    expect(focus(files)).toMatchObject({ paths: [], cases: ["missing"] });
  });

  it("aligns both sweep inputs to plan order without charging another execution", () => {
    const required = ["child", "base", "other"];
    const tasks = required.map(target);
    const receipts = required.map(receipt);
    const input = {
      ...options,
      mode: "sweep",
      required,
      tasks,
      receipts,
      confirmedReuse: receipts,
    };
    const canonical = run(input);
    expect(canonical.proof).toMatch(/^[a-f0-9]{64}$/);
    const reversed = {
      ...input,
      planRequired: required,
      required: required.toReversed(),
      tasks: [tasks[2], tasks[0], tasks[1]],
    };
    expect(run(reversed)).toEqual(canonical);
    expect(run({ ...reversed, mode: "preflight" }).digest).toBe(
      run({ ...input, mode: "preflight" }).digest,
    );
    expect(run({ ...reversed, tasks: tasks.slice(1) }).held).toEqual([
      { caseId: "child", reason: "missing-target" },
    ]);
    for (const planRequired of [
      ["child", "base"],
      ["child", "base", "unknown"],
      ["child", "base", "base"],
    ]) {
      expect(() => run({ ...reversed, planRequired })).toThrow(/inventory/i);
    }
  });

  it("includes new and adjacent regression obligations once and preserves their sources", () => {
    const input = {
      ...options,
      mode: "regression",
      accepted: ["a"],
      required: ["a", "b"],
      added: ["b", "c"],
      adjacent: ["c", "d"],
      regressionCycle: 1,
      version: "e".repeat(64),
      tasks: ["c", "a", "b"].map(target),
    };
    const first = run(input);
    expect(first).toMatchObject({ total: 4, held: [{ caseId: "d", reason: "missing-target" }] });
    expect(first.proof).toBeUndefined();
    expect(first.sources).toEqual({
      a: ["accepted", "required"],
      b: ["required", "added"],
      c: ["added", "adjacent"],
      d: ["adjacent"],
    });
    const ids = ["a", "b", "c", "d"];
    const receipts = ids.map(receipt);
    const all = run({
      ...input,
      tasks: ids.map(target).toReversed(),
      receipts,
      confirmedReuse: receipts,
    });
    expect(all.confirmed).toBe(4);
    expect(
      run({
        ...input,
        planRequired: ["a"],
        tasks: ids.map(target),
        receipts,
        confirmedReuse: receipts,
      }).proof,
    ).toBe(all.proof);
    expect(all.proof).toBe(
      run({
        ...input,
        required: ids,
        added: [],
        adjacent: [],
        tasks: ids.map(target),
        receipts,
        confirmedReuse: receipts,
      }).proof,
    );
    expect(() => run({ ...input, tasks: [...input.tasks, target("c")] })).toThrow(
      /Duplicate verification target/,
    );
  });

  it("checks adapter work roots before registration and keeps probes out of results", () => {
    const exercise = `
      import { createCaseEnvironment, checkCaseEnvironment } from "./paseo-workflows/paseo-code-change-gpt-v5/scripts/run-batch.mjs";
      import {mkdtempSync,mkdirSync,realpathSync,rmSync,symlinkSync,writeFileSync,readdirSync} from "node:fs";
      import {tmpdir} from "node:os";
      import assert from "node:assert/strict";
      const root=mkdtempSync(realpathSync(tmpdir())+"/fixture-");
      try {
        const record=root+"/record";
        mkdirSync(record,{mode:0o700});
        const {home,env}=createCaseEnvironment(record,"synthetic");
        assert.equal(checkCaseEnvironment(record,env),home);
        assert.throws(()=>checkCaseEnvironment(root,env));
        assert.throws(()=>checkCaseEnvironment(record,{...env,HOME:env.TMPDIR}));
        symlinkSync(env.HOME,home+"/alias");
        assert.throws(()=>checkCaseEnvironment(record,{...env,HOME:home+"/alias"}));
        writeFileSync(env.HOME+"/data","occupied");
        assert.throws(()=>checkCaseEnvironment(record,env));
        assert.throws(()=>createCaseEnvironment(record,"repeat"));
        assert.deepEqual(readdirSync(record),[home.split("/").at(-1)]);
      } finally { rmSync(root,{recursive:true}); }
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", exercise], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it("reuses checked acceptance in regression without hiding new, omitted or pending cases", async () => {
    const a = receipt("a"),
      b = receipt("b");
    const tasks = [target("a"), target("b")];
    const request = {
      ...options,
      mode: "regression",
      accepted: ["a", "b"],
      required: ["a", "b"],
      version: "a".repeat(64),
      regressionCycle: 1,
      tasks,
      confirmedReuse: [a, b],
      receipts: [a, b],
    };
    const verified = run(request);
    expect(verified).toMatchObject({ confirmed: 2, execute: [], review: [], held: [] });
    expect(verified.proof).toMatch(/^[a-f0-9]{64}$/);
    const changed = run({
      ...request,
      tasks: [tasks[0], { ...tasks[1], environment: "new compiler" }],
    });
    expect(changed.execute).toMatchObject([{ caseId: "b" }]);
    expect(changed.proof).toBeUndefined();
    const partial = run({ ...request, required: ["a"], tasks: [tasks[0]] });
    expect(partial.held).toEqual([{ caseId: "b", reason: "missing-target" }]);
    expect(partial.proof).toBeUndefined();
    expect(run({ ...request, receipts: [a, { ...b, exitCode: 1 }] }).proof).toBeUndefined();
    const pending = run({ ...request, receipts: [a, { ...b, closed: false }] });
    expect(pending.execute).toEqual([]);
    expect(pending.proof).toBeUndefined();
    const verdict = { passed: true, complete: true, sameVersion: true, isolation: true };
    expect((await replay({ verdict }, "regression.json")).regression_passed).toBe(false);
    expect(
      (await replay({ verdict, inventory: verified }, "regression.json")).regression_before_accept,
    ).toBe(true);
  });

  it("keeps the regression attempt budget across round changes and resumes on a new cycle", () => {
    const old = { ...receipt("a"), runId: options.runId, round: 4, regressionCycle: 1 };
    const request = {
      ...options,
      mode: "regression",
      accepted: ["a"],
      required: [],
      tasks: [{ ...target("a"), environment: "corrected fixture" }],
      version: "b".repeat(64),
      regressionCycle: 1,
      receipts: [old],
    };
    expect(run(request)).toMatchObject({
      execute: [],
      held: [{ caseId: "a", reason: "already-attempted" }],
    });
    expect(run({ ...request, regressionCycle: 2 }).execute).toMatchObject([{ caseId: "a" }]);
  });

  it("keeps a single full work order and leaves only unresolved details in the handoff", async () => {
    const passed = receipt("done");
    const followup = { ...target("change"), kind: "implement" };
    const parked = { ...target("hold"), match: { ...followup.match, safe: false } };
    const { plan: next } = run({
      ...options,
      mode: "sweep",
      required: ["done"],
      tasks: [target("done")],
      receipts: [passed],
      confirmedReuse: [passed],
      pending: [followup, parked],
    });
    expect(next.batch.tasks).toMatchObject([{ caseId: "change", assertion: followup.assertion }]);
    expect(next.dispatch.nextBatch.caseIds).toEqual(["change"]);
    expect(next.dispatch.nextBatch).not.toHaveProperty("tasks");
    expect(next.pending).toEqual([parked]);
    expect((await replay({ dispatch: next.dispatch }, "checks.json")).batch_ready).toBe(true);
    expect(
      (await replay({ dispatch: { nextBatch: { match: followup.match } } }, "checks.json"))
        .batch_ready,
    ).toBe(false);
  });

  it("does not schedule another cycle for failed or already attempted verification", () => {
    const t = target("held");
    const failed = {
      ...receipt("held"),
      runId: options.runId,
      round: options.round,
      passed: false,
      closed: true,
    };
    for (const kind of ["verify", "repair"]) {
      const report = run({
        ...options,
        mode: "sweep",
        required: ["held"],
        tasks: [t],
        receipts: [failed],
        pending: [{ ...t, kind, decision: undefined }],
      });
      expect(report).toMatchObject({
        next: "blocked",
        plan: {
          prepared: false,
          batch: null,
          dispatch: { nextBatch: null },
          pending: [{ caseId: "held" }],
        },
      });
      expect(report.proof).toBeUndefined();
    }
  });
  it("finishes the full inventory in one tester context before grouping any repairs", () => {
    const tasks = Array.from({ length: 200 }, (_, i) => target("id-" + i));
    const required = tasks.map((t) => t.caseId);
    const failed = ["id-0", "id-1", "id-2"];
    const pending = failed.map((caseId) => ({
      ...target(caseId),
      kind: "repair",
      decision: {
        category: "product",
        cause: caseId === "id-2" ? "focus" : "draft loss",
        steps: "fix state",
        evidence: "report-" + caseId,
      },
    }));
    const attempts = failed.map((caseId) => ({
      caseId,
      runId: "active",
      round: 5,
      pass: 1,
      outcome: "failed",
      closed: true,
      steps: "initial",
    }));
    const sweep = (items: object[], extra: object = {}) =>
      run({
        ...options,
        mode: "sweep",
        required,
        tasks: items,
        history: attempts,
        pending,
        ...extra,
      });
    const first = sweep(tasks);
    expect(first.execute.map((r: { caseId: string }) => r.caseId)).toEqual(required.slice(3));
    expect(first.next).toBe("execute");
    expect(first.plan).toBeUndefined();
    const receipts = first.execute.map(
      ({ caseId, fingerprint }: { caseId: string; fingerprint: string }) => ({
        closed: true,
        complete: true,
        passed: true,
        isolation: true,
        runId: "prior",
        round: 1,
        caseId,
        executionId: "exec-" + caseId,
        fingerprint,
      }),
    );
    const partial = sweep(tasks.slice(0, 4), { receipts, confirmedReuse: receipts });
    expect(
      partial.held.filter((h: { reason: string }) => h.reason === "missing-target"),
    ).toHaveLength(196);
    expect(partial.proof).toBeUndefined();
    expect(partial.plan).toBeUndefined();
    expect(sweep(tasks, { receipts }).plan).toBeUndefined();
    const finished = sweep(tasks, { receipts, confirmedReuse: receipts });
    expect(finished.next).toBe("repair");
    expect(finished.confirmed).toBe(197);
    expect(finished.proof).toBeUndefined();
    expect(finished.plan.repair).toMatchObject({
      ready: true,
      sweepDigest: finished.digest,
      groups: [{ caseIds: ["id-0", "id-1"] }, { caseIds: ["id-2"] }],
    });
    expect(finished.plan.repair.tasks).toHaveLength(3);
  });

  it("resumes from confirmed receipts and holds only their unverified dependents", () => {
    const a = receipt("a");
    const b = receipt("b");
    const tasks = [target("a"), { ...target("b"), dependsOn: ["a"] }];
    const sweep = (extra: object = {}) =>
      run({
        ...options,
        mode: "sweep",
        required: ["a", "b"],
        tasks,
        receipts: [a],
        pending: [],
        ...extra,
      });
    expect(sweep()).toMatchObject({
      confirmed: 0,
      review: [{ caseId: "a" }],
      execute: [],
      held: [{ caseId: "b", reason: "prerequisite" }],
    });
    expect(sweep({ confirmedReuse: [a] }).execute).toEqual([
      { caseId: "b", fingerprint: b.fingerprint },
    ]);
    const result = sweep({ confirmedReuse: [a, b], receipts: [a, b] });
    expect(result).toMatchObject({
      total: 2,
      confirmed: 2,
      execute: [],
      review: [],
      held: [],
      plan: { prepared: false, repair: { ready: false } },
    });
    expect(result.next).toBe("complete");
    expect(result.proof).toMatch(/^[a-f0-9]{64}$/);
    for (const extra of [
      { blocked: true },
      { receipts: [a, { ...b, closed: false }] },
      { confirmedReuse: [a, a, b] },
      { receipts: [a, { ...b, complete: false }] },
    ]) {
      expect(sweep({ confirmedReuse: [a, b], receipts: [a, b], ...extra }).proof).toBeUndefined();
    }
  });

  it("requires a complete case list before repair and reviewed proof before three reviews", async () => {
    expect(step("verify")).toMatchObject({ agent: "tester" });
    const report = {
      coverage: { cases: true, gestures: true, baseline: true, isolation: true },
      coverageEvidence: { cases: "c", gestures: "g", baseline: "b", isolation: "i" },
      assignmentEvidence: "a",
    };
    expect((await replay(report, "checks.json")).coverage_check).toBe(false);
    expect(
      (await replay({ ...report, sweep: { proof: "current" } }, "checks.json")).coverage_check,
    ).toBe(true);
    for (const id of ["needs_repair", "validation", "repair_ready", "repair_current", "reverify"])
      expect(step(id)).toBeFalsy();
  });

  it("sends every eligible independent case directly to the tester and keeps blockers local", async () => {
    const tasks = Array.from({ length: 175 }, (_, i) => target("example-" + i));
    const batch = plan([
      ...tasks,
      { ...target("blocked"), match: { ...tasks[0].match, safe: false } },
      { ...target("child"), dependsOn: ["blocked"] },
    ]);
    expect(batch.batch.tasks.map((t: { caseId: string }) => t.caseId)).toEqual(
      tasks.map((t) => t.caseId),
    );
    expect(batch.dispatch.deferred.map((t: { caseId: string }) => t.caseId)).toEqual([
      "blocked",
      "child",
    ]);
    expect((await replay(batch)).direct_verification).toBe(true);
    expect(step("direct_verification")).toMatchObject({
      whenTrue: [],
      otherwise: [
        { id: "parallel_investigation" },
        { id: "investigate" },
        { id: "execution_ready" },
        { id: "work_blocked" },
      ],
    });
    const cycle = step("cycle");
    if (cycle?.kind !== "loop") throw new Error("missing cycle");
    const first = cycle.body[0];
    if (first.kind !== "condition") throw new Error("Expected handoff choice");
    expect([...first.otherwise, ...cycle.body.slice(1, 3)].map((n) => n.id)).toEqual([
      "direct_verification",
      "verify",
      "implementation_blocked",
    ]);
    expect(cycle.body.filter((n) => n.kind === "agent-turn" && n.agent === "tester")).toHaveLength(
      1,
    );
    expect(step("verify")).toMatchObject({
      agent: "tester",
      outputs: expect.arrayContaining(["repair.json", "checks.json", "changes.json", "changes.md"]),
    });
  });

  it("keeps mixed, incomplete, blocked and unprepared work off the direct path", async () => {
    const one = target("one");
    for (const state of [
      plan([one, { ...target("write"), kind: "implement" }]),
      plan([{ ...one, dependencies: [] }]),
      plan([{ ...one, grant: "" }]),
      plan([one], { blocked: true }),
      plan([one], { receipts: undefined }),
      { batch: { tasks: [one] } },
      plan([{ ...one, caseId: "BASE" }]),
    ])
      expect((await replay(state)).direct_verification).toBe(false);
  });

  it("partitions live fingerprints and only removes independently confirmed reuse from pending", () => {
    const old = receipt("unchanged");
    const tasks = [
      target("unchanged"),
      target("changed"),
      target("open"),
      target("failed"),
      target("new"),
    ];
    const receipts = [
      old,
      { ...receipt("changed"), fingerprint: "0".repeat(64) },
      { ...receipt("open"), closed: false },
      { ...receipt("failed"), passed: false },
    ];
    const queue = run({ ...options, mode: "queue", tasks, receipts });
    expect(queue.execute.map((t: { caseId: string }) => t.caseId)).toEqual(["changed", "new"]);
    expect(queue.reuse).toEqual([
      { caseId: "unchanged", executionId: old.executionId, fingerprint: old.fingerprint },
    ]);
    expect(queue.held.map((t: { caseId: string }) => t.caseId)).toEqual(["open", "failed"]);
    expect(plan([tasks[0]], { receipts }).dispatch.deferred).toEqual([
      { caseId: "unchanged", reason: "review-reuse" },
    ]);
    expect(plan([tasks[0]], { receipts, confirmedReuse: queue.reuse }).dispatch).toEqual({
      nextBatch: null,
      deferred: [],
    });
    expect(
      plan([tasks[0]], { receipts, confirmedReuse: [{ ...queue.reuse[0], executionId: "wrong" }] })
        .dispatch.deferred,
    ).toHaveLength(1);
  });

  it("binds reusable receipts to their original execution and keeps other cases available", () => {
    const A = receipt("A");
    const registered = { ...A, outcome: "passed" };
    expect(
      run({ ...options, mode: "queue", tasks: [target("A")], history: [registered] }).held,
    ).toEqual([{ caseId: "A", reason: "missing-binding" }]);
    const tasks = [target("A"), target("B")];
    for (const receipts of [[A, A], [{ ...A, runId: undefined }], [{ ...A, round: null }]]) {
      const result = run({ ...options, mode: "queue", tasks, receipts });
      expect(result.reuse).toEqual([]);
      expect(result.execute.map((row: { caseId: string }) => row.caseId)).toEqual(["B"]);
      expect(result.held).toEqual([{ caseId: "A", reason: "missing-binding" }]);
    }
    expect(run({ ...options, mode: "queue", tasks, blocked: true })).toMatchObject({
      execute: [],
      reuse: [],
    });
    expect(
      run({ mode: "snapshot", task: target("A"), previous: { ...A, closed: false } })
        .reuseExecutionId,
    ).toBeNull();
  });

  it("keeps per-case fingerprints identical for shared sources across batch and individual checks", () => {
    const sourceFile = path.relative(root, import.meta.filename);
    const tasks = [
      "opens the exact V5 entry with the plugin file loader",
      "validates the portable version, guarded transitions and separate wait reasons",
    ].map((testName, index) =>
      Object.assign(target(String(index)), {
        testName,
        file: sourceFile,
        independent: true,
      }),
    );
    const result = run({ mode: "impact", tasks, history: [] });
    expect(result.map((r: { fingerprint: string }) => r.fingerprint)).toEqual(
      tasks.map((t) => run({ mode: "snapshot", task: t }).fingerprint),
    );
    expect(result[0].fingerprint).not.toBe(result[1].fingerprint);
  });

  it("binds the single verifier to its versioned runner without a workflow pass cap", async () => {
    const v = await readWorkflowVersion(entry, source);
    for (const filename of ["verification.md", "run-batch.mjs", "task-evidence.mjs"]) {
      const contract = v!.manifest.scripts.find((h) => h.filename === filename)!;
      expect(contract.nodes).toContain("verify");
      expect(step("verify")).toMatchObject({ prompt: expect.stringContaining(contract.sha256) });
    }
    const candidate = {
      ...target("bug"),
      kind: "repair",
      evidence: "case-4",
      decision: {
        category: "product",
        cause: "state",
        evidence: "case-4",
        steps: "preserve draft",
      },
    };
    for (const pass of [1, 2, 3, 4, 5]) {
      const failed = {
        caseId: "bug",
        runId: "active",
        round: 5,
        pass,
        outcome: "failed",
        closed: true,
        steps: "old",
      };
      expect(plan([candidate], { pass, history: [failed] }).repair.ready).toBe(true);
    }
  });

  it("rechecks the batch before execution and refuses drift, repeated attempts and unclosed work", () => {
    const scheduled = plan([target("A"), target("B")]).batch.tasks;
    const verify = (extra: object) =>
      run({ ...options, mode: "queue", tasks: scheduled, ...extra });
    expect(verify({}).execute).toHaveLength(2);
    expect(verify({ tasks: [{ ...scheduled[0], environment: "different" }] }).held[0].reason).toBe(
      "drift",
    );
    const previous = { ...receipt("A"), runId: "active", round: 5, fingerprint: "0".repeat(64) };
    expect(verify({ receipts: [previous] }).held[0].reason).toBe("already-attempted");
    expect(verify({ receipts: [{ ...previous, closed: false }] }).held[0].reason).toBe(
      "unresolved",
    );
    expect(
      verify({
        history: [{ caseId: "A", runId: "active", round: 5, outcome: "failed", closed: true }],
      }).execute,
    ).toHaveLength(1);
  });
});

describe("V5 delivery", () => {
  const exitCodes = { typecheck: 0, lint: 0, diff: 0 };
  const edit = { caseId: "button", kind: "repair", file };
  const proof = { caseId: edit.caseId, file, before: "0".repeat(64), after: evidence.sha256 };
  const ready = { proofsComplete: true, staticClear: true };

  it("rebuilds nested readiness from actual proofs and keeps the first test visible", async () => {
    const test = {
      kind: "test",
      caseId: "close-frame",
      file: path.relative(root, import.meta.filename),
      testName: "opens the exact V5 entry with the plugin file loader",
      environment: "unit",
      dependencies: ["package.json"],
    };
    const testProof = {
      caseId: test.caseId,
      file: test.file,
      testName: test.testName,
      snippet: "expect(loaded.path).toBe(name)",
      before: "missing",
      after: run({ mode: "snapshot", task: test }).caseHash,
    };
    const tasks = [edit, test];
    const proofs = [proof, testProof];
    const report = run({ mode: "checkBatch", tasks, proofs, exitCodes });
    const changes = {
      round: 4,
      proofs,
      exitCodes,
      readiness: report,
      repairProofs: [{ caseId: "other" }],
    };
    expect((await replay(changes, "changes.json")).work_delivered).toBe(false);
    const result = run({ mode: "delivery", tasks, changes });
    expect(result).toEqual({ ...changes, proofs: [testProof, proof], readiness: ready });
    expect(await replay(result, "changes.json")).toEqual({
      work_delivered: true,
      code_delivered: true,
    });
    expect(run({ mode: "delivery", tasks, changes: result })).toEqual(result);
  });

  it("rejects missing, stale or duplicate proofs and unknown or failing command results", async () => {
    const deliver = (patch: object) =>
      run(
        {
          mode: "delivery",
          tasks: [edit],
          changes: { proofs: [proof], exitCodes, readiness: ready, ...patch },
        },
        1,
      );
    for (const proofs of [[], [proof, proof], [{ ...proof, after: "1".repeat(64) }]]) {
      const report = deliver({ proofs });
      expect(report.readiness).toEqual({ proofsComplete: false, staticClear: true });
      expect((await replay(report, "changes.json")).code_delivered).toBe(false);
    }
    for (const codes of [
      undefined,
      { ...exitCodes, typecheck: null },
      { ...exitCodes, lint: 1 },
      { ...exitCodes, diff: "0" },
    ]) {
      const report = deliver({ exitCodes: codes });
      expect(report.readiness).toEqual({ proofsComplete: true, staticClear: false });
      expect((await replay(report, "changes.json")).code_delivered).toBe(false);
    }
  });

  it("routes pure verification without requiring a write or skipping the test proof gate", async () => {
    const result = run({
      mode: "delivery",
      tasks: [{ caseId: "verify", kind: "verify" }],
      changes: { proofs: [] },
    });
    expect(await replay(result, "changes.json")).toEqual({
      code_delivered: true,
      work_delivered: false,
    });
  });

  it("publishes complete changes from every writer and independently checks the batch", () => {
    for (const id of [
      "implement",
      "investigate_more",
      "takeover",
      "complete_assignment",
      "complete_changes",
      "verify",
    ]) {
      expect(step(id), id).toMatchObject({ prompt: expect.stringContaining('mode:"delivery"') });
    }
    expect(step("verify")).toMatchObject({ prompt: expect.stringContaining('mode:"checkBatch"') });
  });
});

describe("V5 workflow recovery", () => {
  it("batches remaining decisions only after independent work is exhausted", () => {
    const needsChoice = { ...task, caseId: "choice", match: { ...task.match, authorized: false } };
    const conflict = { ...task, caseId: "conflict" };
    const choices = [needsChoice, conflict];
    const decision = { ...finding, caseId: "conflict", category: "requirement" };
    expect(recover({ tasks: [...choices, task], findings: [decision, finding] })).toMatchObject({
      ready: true,
      decisions: [],
    });
    expect(recover({ tasks: choices, findings: [decision] })).toMatchObject({
      ready: false,
      state: "decision",
      decisions: ["choice", "conflict"],
    });
  });
  it("resumes an evidenced technical ruling without dropping other blockers", () => {
    const result = recover({
      tasks: [
        task,
        { ...task, caseId: "unsafe", match: { ...task.match, safe: false } },
        { ...task, caseId: "child", dependsOn: ["unsafe"] },
      ],
    });
    expect(result).toMatchObject({
      ready: true,
      passed: false,
      done: false,
      state: "repair",
      batch: {
        tasks: [
          {
            caseId: "back",
            grant: "R24",
            assertion: "original draft",
            decision: { category: "product" },
          },
        ],
      },
    });
    expect(result.deferred.map((x: { caseId: string }) => x.caseId)).toEqual(["unsafe", "child"]);
    expect(recover({ attempts: result.attempts })).toMatchObject({ ready: false, batch: null });
  });
  it("allows a new source-backed strategy after four failures without repeating a stale plan", () => {
    const stalled = [1, 2, 3, 4].map((round) =>
      Object.assign({}, history[0], { round, steps: "old method" }),
    );
    expect(recover({ history: stalled })).toMatchObject({ ready: true });
    expect(
      recover({ history: stalled, findings: [{ ...finding, steps: "old method" }] }),
    ).toMatchObject({ ready: false });
  });
  it("keeps decisions, external dependencies and unresolved effects out of automatic writes", () => {
    for (const [patch, state] of [
      [{ tasks: [{ ...task, match: { ...task.match, authorized: false } }] }, "decision"],
      [{ findings: [{ ...finding, category: "requirement" }] }, "decision"],
      [{ findings: [{ ...finding, category: "external" }] }, "external"],
      [{ history: [...history, { ...history[0], round: 3, closed: false }] }, "external"],
      [{ blocked: true }, "external"],
    ] as const)
      expect(recover(patch)).toMatchObject({
        state,
        ready: false,
        done: true,
        stop: true,
        batch: null,
        passed: false,
      });
  });
  it("requires a different investigation and refuses stale or invented sources", () => {
    const unresolved = { ...finding, category: "unknown" };
    const one = recover({ findings: [unresolved] });
    expect(one).toMatchObject({ ready: false, stop: false, state: "investigate" });
    expect(recover({ attempts: one.attempts })).toMatchObject({ ready: false });
    expect(
      recover({ attempts: one.attempts, findings: [{ ...finding, method: "callers" }] }),
    ).toMatchObject({ ready: true });
    const two = recover({
      attempts: one.attempts,
      findings: [{ ...unresolved, method: "callers" }],
    });
    expect(two).toMatchObject({ ready: false, stop: true, state: "evidence" });
    for (const patch of [
      { sha256: "0".repeat(64) },
      { file: "../outside" },
      { excerpt: "not in file" },
    ])
      expect(
        recover({ findings: [{ ...finding, sources: [{ ...evidence, ...patch }] }] }).ready,
      ).toBe(false);
    expect(recover({ findings: [{ ...finding, steps: " open   menu " }] }).ready).toBe(false);
  });
  it("separates old unresolved executions only after independent current proof and risk review", () => {
    const target = {
      caseId: "draft",
      file: "package.json",
      dependencies: ["plugins/package.json"],
      testName: "draft",
      environment: "fixture",
    };
    const fingerprint = run({ mode: "snapshot", task: target }).fingerprint;
    const old = { caseId: "draft", executionId: "old", closed: false, fingerprint: "old" };
    const latest = {
      ...old,
      executionId: "new",
      closed: true,
      complete: true,
      isolation: true,
      passed: true,
      fingerprint,
    };
    const retired = {
      caseId: "draft",
      executionId: "old",
      replacementId: "new",
      riskCleared: true,
      limitsSatisfied: true,
      evidence: "cleanup audit #1",
    };
    const check = (patch = {}, receipt = {}, active = latest) =>
      run({
        mode: "impact",
        tasks: [target],
        history: [{ ...old, ...receipt }, active],
        retired: [{ ...retired, ...patch }],
      })[0];
    expect(check()).toMatchObject({ action: "reuse", reuseExecutionId: "new", auditOnly: ["old"] });
    for (const patch of [
      { riskCleared: false },
      { limitsSatisfied: false },
      { replacementId: "old" },
      { evidence: " " },
    ])
      expect(check(patch).action).toBe("hold");
    expect(check({}, {}, { ...latest, passed: false }).action).toBe("hold");
    expect(check({}, {}, { ...latest, fingerprint: "changed" }).action).toBe("hold");
    expect(check({}, { executionId: "new" }).action).toBe("hold");
    const duplicate = run({
      mode: "impact",
      tasks: [target],
      history: [old, { ...latest, passed: false }, latest],
      retired: [retired],
    });
    expect(duplicate[0].action).toBe("hold");
  });
  it("prioritizes a current repair, then prepares only an authorized next batch", async () => {
    const candidate = recover().batch.tasks[0];
    const plan = (patch = {}) =>
      run({
        mode: "planBatch",
        tasks: [candidate],
        history,
        runId: "current",
        round: 1,
        pass: 1,
        ...patch,
      });
    const prepared = plan();
    expect(prepared).toMatchObject({
      prepared: true,
      repair: { ready: false },
      batch: { tasks: [{ caseId: "back" }] },
    });
    expect(await replay({ ...prepared, done: false })).toMatchObject({
      prepared_batch: true,
      cycle_wait: true,
    });
    const recent = [{ ...history[0], runId: "current", pass: 1 }];
    expect(plan({ history: recent })).toMatchObject({
      prepared: false,
      batch: null,
      repair: { ready: true, tasks: [{ caseId: "back" }] },
    });
    expect(plan({ history: [{ ...recent[0], pass: 4 }], pass: 4 })).toMatchObject({
      prepared: false,
      repair: { ready: true },
    });
    for (const patch of [
      { blocked: true },
      { tasks: [] },
      { tasks: [{ ...candidate, match: { ...candidate.match, authorized: false } }] },
      { tasks: [{ ...candidate, sources: [{ ...evidence, sha256: "0".repeat(64) }] }] },
      { history: [{ ...recent[0], closed: false }] },
    ])
      expect(plan(patch)).toMatchObject({ prepared: false, batch: null, repair: { ready: false } });
  });
  it("keeps incomplete responses parked and separates external waits from real choices", async () => {
    const technical = recover();
    expect(await replay({ ...technical, recovery: technical })).toMatchObject({
      cycle_wait: true,
      resumed: true,
    });
    const incomplete = { tasks: [{ ...technical.batch.tasks[0], grant: "  " }] };
    expect(
      await replay({ done: false, prepared: true, recovery: technical, batch: incomplete }),
    ).toMatchObject({ prepared_batch: false, cycle_wait: false, resumed: false });
    for (const category of ["requirement", "external", "unknown"]) {
      const recovery = recover({ findings: [{ ...finding, category }] });
      expect(await replay({ recovery, done: true, batch: null })).toMatchObject({
        cycle_wait: false,
        investigation_finished: category !== "unknown",
        resumed: false,
        decision_needed: category === "requirement",
      });
    }
  });
  it("does not burn the investigation of a child parked behind a prerequisite", () => {
    const child = { ...task, caseId: "child", dependsOn: ["back"] };
    const findings = [finding, { ...finding, caseId: "child" }];
    const parked = recover({
      tasks: [{ ...task, match: { ...task.match, safe: false } }, child],
      findings,
    });
    expect(parked).toMatchObject({ ready: false, attempts: [] });
    const released = recover({ tasks: [task, child], findings, attempts: parked.attempts });
    expect(released.batch.tasks.map((t: { caseId: string }) => t.caseId)).toEqual([
      "back",
      "child",
    ]);
  });
  it("opens the exact V5 entry with the plugin file loader", async () => {
    const name = path.relative(root, entry);
    const loaded = await readWorkflowSourceFile(root, name);
    expect(loaded.path).toBe(name);
    expect(loaded.script === source).toBe(true);
  });
  it("passes the approved request alongside history in every dispatch example", () => {
    for (const [id, mode] of [
      ["investigate", "split"],
      ["resolve_deferred", "recover"],
      ["second_opinion", "recover"],
      ["final_regression", "regression"],
    ]) {
      const node = step(id);
      if (!node || !("prompt" in node)) throw new Error(id);
      const example = String(node.prompt).split(`{mode:"${mode}",`)[1]?.split("}")[0]?.split(",");
      expect(example, id).toEqual(expect.arrayContaining(["request", "runId", "handoff"]));
    }
  });
  it("validates the portable version, guarded transitions and separate wait reasons", async () => {
    const version = await readWorkflowVersion(entry, source);
    expect(version?.manifest.version).toBe(5);
    expect(Buffer.byteLength(source)).toBeLessThanOrEqual(workflowSourceLimit);
    for (const script of version!.manifest.scripts)
      for (const id of script.nodes ?? []) expect(step(id), id).toBeDefined();
    expect(step("resolve_deferred")).toMatchObject({
      agent: "scout",
      inputs: expect.arrayContaining(["baseline.json"]),
      prompt: expect.stringContaining('mode:"recover"'),
    });
    expect(step("second_opinion")).toMatchObject({ agent: "lead" });
    expect(step("cycle_wait")).toMatchObject({
      otherwise: [{ id: "investigation_finished" }, { id: "resumed" }],
    });
    expect(step("resumed")).toMatchObject({
      condition: {
        key: "recovery.ready",
        equals: true,
        requiredText: expect.arrayContaining(["batch.tasks.0.grant"]),
      },
      whenTrue: [],
      otherwise: [{ id: "await_recovery" }],
    });
    expect(step("await_recovery")).toMatchObject({
      kind: "loop",
      until: {
        key: "recovery.ready",
        equals: true,
        requiredText: expect.arrayContaining(["batch.tasks.0.grant"]),
      },
      body: [{ id: "decision_needed" }, { id: "record_recovery" }],
    });
    expect(step("decision_needed")).toMatchObject({
      whenTrue: [{ id: "wait_decision" }],
      otherwise: [{ id: "wait_cycle" }],
    });
    expect(step("accept")).toMatchObject({ kind: "approval" });
    expect(step("publish_choice")).toMatchObject({
      whenTrue: [{ id: "accept" }, { id: "publisher" }, { id: "push_fork" }],
    });
  });
});
