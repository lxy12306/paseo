import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  childLists,
  findWorkflowNode,
  parseWorkflowSource,
  type WorkflowNode,
} from "../shared/workflow-definition.js";
import type { Execution } from "./execution.js";
import { StructuredWorkflow } from "./structured-workflow.js";
import type { WorkflowStore } from "./workflow-store.js";
import { expandAssignments, readPlan, readResult, readWorkflowSource } from "./planning.js";

describe("orchestration plans", () => {
  const source = { name: "Discover", tasks: [{ id: "discover", prompt: "List files" }] };
  const fanOut = { name: "Review", each: { from: "discover", prompt: "Review this file" } };

  it("extracts the final Python proposal when the model repeats a truncated draft", () => {
    const script = 'result = await agent("Multiply 7 by 11", {"type": "integer"})\r\nlog(result)';
    const reply = [
      "Draft",
      "```python",
      'result = await agent("Multi',
      "Please approve this version.",
      "```py",
      script,
      "```",
      "End",
    ].join("\r\n");
    expect(readWorkflowSource(reply)).toBe(script);
  });

  it("keeps an unfinished final proposal out of the approval panel", () => {
    const reply = ["```py", 'log("superseded")', "```", "Correction", "```python", "log("].join(
      "\n",
    );
    expect(readWorkflowSource(reply)).toBeUndefined();
  });

  it("expands a workflow phase using the earlier task's actual results", () => {
    const plan = readPlan(JSON.stringify({ phases: [source, fanOut] }), "workflow");
    const result = readResult('{"summary":"Two files","items":["a.ts","b.ts"]}');
    expect(expandAssignments(plan.phases[1], new Map([["discover", result]]))).toEqual([
      { id: "discover[1]", prompt: "Review this file", item: "a.ts" },
      { id: "discover[2]", prompt: "Review this file", item: "b.ts" },
    ]);
  });

  it("rejects forward references, cyclic dependencies and swarm fan-out", () => {
    expect(() => readPlan(JSON.stringify({ phases: [fanOut, source] }), "workflow")).toThrow(
      "earlier phase",
    );
    expect(() => readPlan(JSON.stringify({ phases: [source, fanOut] }), "swarm")).toThrow(
      "earlier phase",
    );
  });

  it("fails a fan-out whose source returned prose and accepts a valid empty collection", () => {
    expect(() => expandAssignments(fanOut, new Map([["discover", readResult("Files")]]))).toThrow(
      "items array",
    );
    const empty = readResult('{"summary":"No changed files","items":[]}');
    expect(expandAssignments(fanOut, new Map([["discover", empty]]))).toEqual([]);
  });
});

describe("GPT workflow scope approvals", () => {
  const entry = new URL(
    "../../../paseo-workflows/paseo-code-change-gpt-v5/paseo-code-change-gpt.py",
    import.meta.url,
  );
  const template = parseWorkflowSource(readFileSync(entry, "utf8"))!.nodes;
  function instructions(id: string) {
    const step = findWorkflowNode(template, id);
    if (step?.kind !== "agent-turn") throw new Error("Missing " + id);
    if (id !== "verify") return step.prompt;
    const contract = readFileSync(new URL("scripts/verification.md", entry), "utf8");
    expect(step.prompt).toContain(createHash("sha256").update(contract).digest("hex"));
    return step.prompt + "\n" + contract;
  }

  it("loads the published V5 template with the checked helper versions and live node IDs", async () => {
    const { readWorkflowVersion } = await import("./workflow-version.js");
    const { workflowSourceLimit } = await import("./workflow-source-limit.js");
    const source = readFileSync(entry, "utf8");
    expect(Buffer.byteLength(source)).toBeLessThanOrEqual(workflowSourceLimit);
    const version = await readWorkflowVersion(fileURLToPath(entry), source);
    if (!version) throw new Error("Stale V5 manifest");
    for (const asset of [...version.manifest.scripts, ...version.manifest.lessons]) {
      for (const id of asset.nodes ?? []) expect(findWorkflowNode(template, id), id).toBeDefined();
    }
  });

  it("requires a fresh action and an Astra ruling after two failures, including across runs", () => {
    const script = fileURLToPath(new URL("scripts/task-evidence.mjs", entry));
    const decision = {
      category: "test",
      cause: "wrong fixture",
      evidence: "trace",
      steps: "fix fixture",
    };
    const task = {
      caseId: "a",
      kind: "repair",
      file: "a.ts",
      testName: "example",
      grant: "scope",
      assertion: "keep target",
      fixture: "clock",
      evidence: "trace",
      match: { authorized: true, safe: true, untried: true },
    };
    const failed = { runId: "old", round: 1, caseId: "a", outcome: "failed", steps: "old fix" };
    const history = [failed, { ...failed, runId: "current", steps: "other fix" }];
    const run = (patch: object, extra: object = {}) => {
      const result = spawnSync(process.execPath, [script], {
        input: JSON.stringify({
          mode: "select",
          report: true,
          history,
          tasks: [
            { ...task, ...patch },
            { ...task, caseId: "free" },
          ],
          ...extra,
        }),
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    for (const [patch, reason] of [
      [{}, "decision"],
      [{ decision: { ...decision, evidence: " " } }, "decision"],
      [{ decision: { ...decision, category: "requirement" } }, "blocked"],
      [{ decision: { ...decision, steps: " old   fix " } }, "unchanged"],
      [{ decision: { ...decision, steps: "other fix" } }, "unchanged"],
    ] as const) {
      const result = run(patch);
      expect(result.deferred).toEqual([{ caseId: "a", reason }]);
      expect(result.nextBatch.tasks).toMatchObject([{ caseId: "free" }]);
    }
    expect(run({ decision }).nextBatch.tasks[0]).toMatchObject({ caseId: "a", route: "replan" });
    expect(run({ steps: "old fix" }, { history: [failed] }).deferred[0].reason).toBe("unchanged");
    const order = {
      caseId: "a",
      file: "a.ts",
      action: "execute",
      finding: "fixture",
      steps: "fix fixture",
      evidence: "trace",
      grant: "scope",
      verification: "check",
    };
    const split = { mode: "split", head: "base", round: 2, orders: [order] };
    expect(run({ decision }, split)).toMatchObject({ orders: [], astra: ["a", "free"] });
    expect(run({ decision }, { ...split, orders: [{ ...order, steps: "old fix" }] })).toMatchObject(
      { deferred: [{ caseId: "a", reason: "unchanged" }], astra: ["free"] },
    );
    expect(
      run(
        { decision },
        {
          mode: "split",
          head: "base",
          round: 2,
          orders: [],
          history: [...history, { ...failed, round: 2, steps: decision.steps }],
        },
      ).astra,
    ).toEqual(["free"]);
  });

  it("keeps repairs and rechecks in one verifier and only acts on confirmed failures", () => {
    expect(findWorkflowNode(template, "validation")).toBeFalsy();
    expect(findWorkflowNode(template, "verify")).toMatchObject({
      kind: "agent-turn",
      agent: "tester",
      outputs: expect.arrayContaining(["repair.json", "checks.json", "changes.json", "changes.md"]),
    });
    const task = {
      caseId: "a",
      kind: "repair",
      file: "a.ts",
      testName: "lint",
      grant: "scope",
      assertion: "complexity",
      fixture: "workspace",
      evidence: "receipt",
      match: { authorized: true, safe: true, untried: true },
      decision: {
        category: "test",
        cause: "complexity",
        evidence: "lint-1",
        steps: "extract helper",
      },
    };
    const failed = {
      caseId: "a",
      outcome: "failed",
      runId: "r",
      round: 1,
      pass: 1,
      closed: true,
      steps: "rename",
    };
    const local = (patch: object = {}, extra: object = {}) => {
      const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL("scripts/task-evidence.mjs", entry))],
        {
          input: JSON.stringify({
            mode: "repair",
            tasks: [{ ...task, ...patch }],
            history: [failed],
            runId: "r",
            round: 1,
            pass: 1,
            ...extra,
          }),
          encoding: "utf8",
        },
      );
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const second = { ...failed, pass: 2, steps: "move callback" };
    expect(local({}, { history: [failed, second], pass: 2 }).ready).toBe(true);
    expect(
      local({}, { history: [failed, { ...second, steps: "extract helper" }], pass: 2 }).ready,
    ).toBe(false);
    const good = local();
    expect(good).toMatchObject({ ready: true, tasks: [{ caseId: "a" }] });
    for (const [report, expected] of [
      [good, true],
      [local({ match: { ...task.match, safe: false } }), false],
      [local({}, { history: [{ ...failed, closed: false }] }), false],
      [local({}, { pass: 2 }), false],
      [local({}, { runId: "other" }), false],
      [local({}, { history: [{ ...failed, steps: task.decision.steps }] }), false],
      [local({}, { pass: 4, history: [{ ...failed, pass: 4 }] }), true],
      [local({ dependsOn: ["unresolved"] }), false],
    ] as const)
      expect(report).toMatchObject({ ready: expected, tasks: expected ? [{ caseId: "a" }] : [] });
  });

  it("plans incremental verification by dependency and holds unknown or repeated executions", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "v5-impact-"));
    const run = (input: object) => {
      const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL("scripts/task-evidence.mjs", entry))],
        { cwd: root, input: JSON.stringify(input), encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    try {
      await writeFile(path.join(root, "suite.txt"), "fixture");
      for (const file of ["a", "b"]) await writeFile(path.join(root, file), "v1");
      const tasks = ["a", "b"].map((caseId) => ({
        caseId,
        file: "suite.txt",
        testName: caseId,
        dependencies: [caseId],
        environment: "node",
      }));
      const receipts = tasks.map((task) => ({
        ...run({ mode: "snapshot", task }),
        caseId: task.caseId,
        executionId: task.caseId + "-1",
        matched: true,
        exitCode: 0,
        complete: true,
        isolation: true,
        passed: true,
        closed: true,
      }));
      await writeFile(path.join(root, "a"), "v2");
      const plan = (history: object[]) => run({ mode: "impact", tasks, history });
      expect(plan(receipts)).toMatchObject([
        { caseId: "a", action: "verify" },
        { caseId: "b", action: "reuse", reuseExecutionId: "b-1" },
      ]);
      expect(
        plan([...receipts, { ...receipts[1], passed: false, exitCode: 1, executionId: "b-2" }])[1]
          .action,
      ).toBe("hold");
      expect(plan([{ ...receipts[0], closed: false }])[0].action).toBe("hold");
      expect(plan([{ ...receipts[1], matched: false }])[1].action).toBe("hold");
      expect(plan([{ ...receipts[1], exitCode: null }])[1].action).toBe("hold");
      expect(plan([{ ...receipts[1], isolation: false }])[1].action).toBe("hold");
      expect(plan([{ ...receipts[1], complete: false }])[1].action).toBe("hold");
      await rm(path.join(root, "a"));
      expect(plan(receipts).map((item: { action: string }) => item.action)).toEqual([
        "hold",
        "reuse",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resumes from the remaining plan in both the handoff and the dispatch gate", () => {
    expect(findWorkflowNode(template, "record_recovery")).toMatchObject({
      inputs: expect.arrayContaining(["gate.json", "audit-history.json", "plan.md", "checks.json"]),
      outputs: expect.arrayContaining(["gate.json", "next.md", "scope.md"]),
    });
  });

  it("keeps targeted evidence repair in scope through review and recovery", () => {
    expect(findWorkflowNode(template, "request")).toMatchObject({
      question: expect.stringContaining("含未修改文件"),
    });
    for (const id of ["record_recovery", "record_regression_scope"]) {
      const step = findWorkflowNode(template, id);
      expect(step).toMatchObject({
        inputs: expect.arrayContaining([
          "request.json",
          "scope.md",
          expect.stringMatching(/-recovery\.txt$/),
        ]),
        outputs: expect.arrayContaining(["scope.md"]),
        prompt: expect.stringContaining("可核验的来源标识"),
      });
    }
    for (const id of [
      "implement",
      "verify",
      "final_regression",
      "regression_repair",
      "verify_repair",
    ]) {
      expect(findWorkflowNode(template, id)).toMatchObject({
        inputs: expect.arrayContaining(["scope.md"]),
      });
      expect(instructions(id)).toContain("check-browser-receipt.mjs");
    }
    expect(findWorkflowNode(template, "review_evidence")).toMatchObject({
      inputs: expect.arrayContaining(["scope.md"]),
      prompt: expect.stringContaining("不得用不同命中目标替代失败断言"),
    });
  });

  it("uses evidence of progress instead of a lifetime retry allowance", async () => {
    for (const id of [
      "plan",
      "implement",
      "verify",
      "resolve_blocker",
      "review_evidence",
      "adjudicate",
      "triage",
      "coverage_repair",
      "device_repair",
      "scope_delta",
      "record_scope",
      "record_operation",
      "final_regression",
      "record_regression_scope",
      "regression_repair",
      "verify_repair",
    ]) {
      const step = findWorkflowNode(template, id);
      if (step?.kind !== "agent-turn") throw new Error("Missing step " + id);
      expect(instructions(id), id).toMatch(/含未修改文件|相关未修改文件/);
      expect(instructions(id), id).toContain("不设累计补验上限");
      expect(instructions(id), id).toContain("无实质进展");
      expect(instructions(id), id).not.toMatch(
        /合计最多两次|第二次补验|次数用尽|额度用尽|未改文件中的必要测试如需用户特批/,
      );
    }
    const next = findWorkflowNode(template, "cycle_wait")!;
    const report = { passed: false, receiptAttempts: [{ case: "fitted panel", count: 3 }] };
    expect(
      await evaluate([next], "gate.json", [
        {
          ...report,
          done: false,
          batch: {
            tasks: [
              {
                caseId: "a",
                file: "a.ts",
                fixture: "panel",
                grant: "A",
                testName: "test",
                assertion: "visible",
              },
            ],
          },
          reason: "collector fixed and verified",
        },
      ]),
    ).toEqual([true]);
    expect(
      await evaluate([next], "gate.json", [{ ...report, done: true, reason: "cleanup unknown" }]),
    ).toEqual([false]);
  });

  it("batches compatible changes without letting new tests starve known repairs", async () => {
    expect(findWorkflowNode(template, "request")).toMatchObject({
      question: expect.stringContaining("跨模块不限项数"),
    });
    const blocked = findWorkflowNode(template, "implementation_blocked");
    if (blocked?.kind !== "condition") throw new Error("Missing implementation decision");
    expect(blocked.whenTrue.map((node) => node.id)).toEqual(["resolve_blocker"]);
    const [route] = blocked.otherwise;
    if (route?.kind !== "condition") throw new Error("Missing dispatch decision");
    expect(route.id).toBe("batch_ready");
    const prepared = route.whenTrue[0];
    if (prepared.kind !== "condition") throw new Error("Missing prepared batch");
    expect(prepared.id).toBe("prepared_batch");
    expect(prepared.otherwise).toMatchObject([
      {
        id: "assign_batch",
        agent: "lead",
        inputs: expect.arrayContaining(["checks.json", "scope.md", "gate.json"]),
        outputs: ["next.md", "gate.json"],
      },
    ]);
    const [clear] = route.otherwise;
    if (clear?.kind !== "condition") throw new Error("Missing backlog decision");
    expect(clear.whenTrue.map((node) => node.id)).toEqual(["device_review"]);
    expect(clear.otherwise).toMatchObject([{ id: "resolve_deferred", agent: "scout" }]);
    const empty = { nextBatch: null, deferred: [] };
    for (const dispatch of [
      undefined,
      {},
      { nextBatch: null },
      { ...empty, deferred: [{ caseId: "A", reason: "safe" }] },
      { ...empty, nextBatch: {} },
      empty,
    ]) {
      expect(await evaluate([clear], "checks.json", [{ passed: true, dispatch }])).toEqual([
        dispatch === empty,
      ]);
    }
    const match = { authorized: true, safe: true, untried: true };
    const test = {
      kind: "test",
      caseId: "new",
      file: "a.test.ts",
      testName: "example",
      fixture: "fake clock",
      assertion: "no duplicate",
      grant: "scope S",
      match,
      dependencies: ["a.ts"],
      environment: "node",
    };
    const repair = {
      ...test,
      caseId: "fixed",
      file: "a.ts",
      kind: "repair",
      evidence: "report #1",
      decision: {
        category: "product",
        cause: "event lost",
        evidence: "report #1",
        steps: "keep event",
      },
    };
    const script = fileURLToPath(new URL("scripts/task-evidence.mjs", entry));
    const run = (tasks: object[], history: object[] = []) =>
      spawnSync(process.execPath, [script], {
        input: JSON.stringify({ mode: "select", tasks, history }),
        encoding: "utf8",
      });
    const history = [1, 2, 3].map((round) => ({
      round,
      caseId: "fixed",
      runId: "r",
      outcome: "failed",
    }));
    const result = run(
      [
        test,
        repair,
        { ...repair, caseId: "other", file: "b.ts" },
        { ...test, caseId: "unsafe", match: { ...match, safe: false } },
        { ...test, caseId: "unknown", match: { ...match, authorized: "true" } },
        { ...test, caseId: "repeated", match: { ...match, untried: false } },
      ],
      history,
    );
    expect(result.status, result.stderr).toBe(0);
    const batch = JSON.parse(result.stdout);
    expect(batch.tasks.map((item: typeof test) => item.caseId)).toEqual(["fixed", "other", "new"]);
    expect(batch).toMatchObject({ takeover: true, hasTests: true, match });
    expect(run([test, test]).status).toBe(1);
    expect(run([{ ...repair, evidence: " " }]).status).toBe(1);
    expect(JSON.parse(run([repair], [...history, { ...history[0], round: 4 }]).stdout)).toBeNull();
    expect(JSON.parse(run([repair]).stdout)).toMatchObject({ hasTests: false, takeover: false });
    const ordered = run([
      { ...repair, dependsOn: ["shared"] },
      { ...test, caseId: "shared", kind: "implement" },
      { ...test, caseId: "pending", match: { ...match, safe: false } },
      { ...test, caseId: "blocked", dependsOn: ["pending"] },
      { ...test, caseId: "downstream", dependsOn: ["blocked"] },
      { ...test, caseId: "loop", dependsOn: ["loop"] },
      test,
    ]);
    expect(ordered.status, ordered.stderr).toBe(0);
    expect(JSON.parse(ordered.stdout).tasks.map((item: typeof test) => item.caseId)).toEqual([
      "shared",
      "fixed",
      "new",
    ]);
    expect(JSON.parse(ordered.stdout).deferred).toEqual([
      { caseId: "pending", reason: "safe" },
      { caseId: "blocked", reason: "prerequisite" },
      { caseId: "downstream", reason: "prerequisite" },
      { caseId: "loop", reason: "prerequisite" },
    ]);
    const many = Array.from({ length: 24 }, (_, i) => ({ ...test, caseId: "item-" + i }));
    const mixed = JSON.parse(
      run([repair, ...many], [...history, { ...history[0], round: 4 }]).stdout,
    );
    expect(mixed.tasks.map((item: typeof test) => item.caseId)).toEqual(
      many.map((item) => item.caseId),
    );
    expect(mixed.deferred).toEqual([{ caseId: "fixed", reason: "defer" }]);
    const index = { match, caseIds: ["fixed"], digest: "verified" };
    for (const [nextBatch, expected] of [
      [index, true],
      [{ ...index, caseIds: [] }, false],
      [{ ...index, digest: " " }, false],
      ...["authorized", "safe", "untried"].map((key) => [
        { ...index, match: { ...match, [key]: false } },
        false,
      ]),
    ] as const)
      expect(
        await evaluate([route], "checks.json", [{ dispatch: { nextBatch, deferred: [] } }]),
      ).toEqual([expected]);
    for (const [nextBatch, expected] of [
      [batch, true],
      [null, false],
      [{ ...batch, tasks: [] }, false],
      ...["file", "fixture", "assertion", "grant", "caseId", "testName"].map((key) => [
        { ...batch, tasks: [{ ...test, [key]: " " }] },
        false,
      ]),
    ] as const) {
      expect(
        await evaluate([prepared], "gate.json", [{ prepared: true, batch: nextBatch }]),
      ).toEqual([expected]);
    }
  });

  it("keeps valid work moving and refuses to reactivate a stalled case twice on one receipt", () => {
    const script = fileURLToPath(new URL("scripts/task-evidence.mjs", entry));
    const repair = {
      caseId: "R26",
      kind: "repair",
      file: "retry.ts",
      testName: "retry",
      fixture: "clock",
      assertion: "one retry",
      grant: "R26",
      evidence: "log",
      match: { authorized: true, safe: true, untried: true },
    };
    const history = Array.from({ length: 4 }, (_, i) => ({
      runId: "first",
      round: i + 1,
      caseId: "R26",
      outcome: "failed",
    }));
    const select = (tasks: object[], extra: object[] = []) => {
      const result = spawnSync(process.execPath, [script], {
        input: JSON.stringify({
          mode: "select",
          report: true,
          tasks,
          history: [...history, ...extra],
        }),
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const resumed = {
      ...repair,
      newEvidence: "receipt-5",
      decision: { category: "product", cause: "race", evidence: "log", steps: "serialize" },
    };
    const attempt = { ...history[0], runId: "next", newEvidence: "receipt-5" };
    expect(select([resumed], [{ ...attempt, outcome: "audit" }]).nextBatch.tasks).toMatchObject([
      { caseId: "R26", route: "takeover" },
    ]);
    expect(select([resumed], [attempt])).toEqual({
      nextBatch: null,
      deferred: [{ caseId: "R26", reason: "defer" }],
    });
    const report = select(
      [
        { ...resumed, newEvidence: "receipt-6" },
        { ...repair, caseId: "missing", evidence: " " },
        { ...repair, caseId: "bad-link", dependsOn: [" "] },
        { ...repair, caseId: "child", dependsOn: ["missing"] },
        { ...repair, caseId: "other" },
      ],
      [attempt],
    );
    expect(report.nextBatch.tasks.map((task: typeof repair) => task.caseId)).toEqual([
      "R26",
      "other",
    ]);
    expect(report.deferred).toEqual([
      { caseId: "missing", reason: "incomplete", fields: ["evidence"] },
      { caseId: "bad-link", reason: "incomplete", fields: ["dependsOn"] },
      { caseId: "child", reason: "prerequisite" },
    ]);
  });

  it("excludes bookkeeping from stalls without allowing another identical assignment", () => {
    for (const id of [
      "implement",
      "verify",
      "assign_batch",
      "coverage_repair",
      "device_repair",
      "triage",
      "adjudicate",
      "final_regression",
      "regression_repair",
      "verify_repair",
    ]) {
      const step = findWorkflowNode(template, id);
      if (step?.kind !== "agent-turn") throw new Error("Missing step " + id);
      expect(instructions(id), id).toContain("纯核对轮不计入也不清零");
      expect(instructions(id), id).toContain("不得原样重派");
      expect(instructions(id), id).not.toContain("连续两轮同一缺口无实质进展");
    }
    expect(findWorkflowNode(template, "implement")).toMatchObject({
      inputs: ["request.json", "baseline.json", "scope.md", "execution.json"],
      prompt: expect.stringContaining("不得仅核对材料后以 unchanged 结束"),
    });
    expect(findWorkflowNode(template, "verify")).toMatchObject({
      inputs: expect.arrayContaining(["next.md"]),
    });
    expect(instructions("verify")).toContain("checks.json.dispatch");
  });

  it("partitions mixed orders by prerequisites and keeps takeover and verification with Astra", () => {
    const script = fileURLToPath(new URL("scripts/task-evidence.mjs", entry));
    const task = (caseId: string, patch: object = {}) => ({
      caseId,
      file: caseId + ".ts",
      kind: "implement",
      route: "normal",
      dependsOn: [],
      dependencies: ["shared.ts"],
      grant: "scope",
      assertion: "required",
      testName: "specific",
      fixture: "synthetic",
      match: { authorized: true, safe: true, untried: true },
      ...patch,
    });
    const tasks = [
      task("BASE", { kind: "verify", file: "request.json" }),
      task("child", { dependsOn: ["ready"] }),
      task("ready", { dependsOn: ["BASE"] }),
      task("unknown"),
      task("after", { dependsOn: ["unknown"] }),
      task("retry", { route: "takeover" }),
      task("check", { kind: "verify" }),
      task("conflict", { dependencies: ["ready.ts"] }),
      task("blocked", { match: { authorized: true, safe: false, untried: true } }),
      task("missing"),
      task("cycle", { dependsOn: ["cycle"] }),
    ];
    const orders = tasks.map((t) => ({
      caseId: t.caseId,
      file: t.file,
      readFiles: [t.file],
      action: "execute",
      steps: "apply approved change",
      finding: "confirmed",
      evidence: "receipt",
      verification: "check output",
      grant: t.grant,
    }));
    orders[0].action = "preflight";
    orders[3].action = "investigate";
    orders[7].action = "investigate";
    orders[9].steps = " ";
    const run = (patch: object = {}) =>
      spawnSync(process.execPath, [script], {
        input: JSON.stringify({ mode: "split", round: 1, head: "base", tasks, orders, ...patch }),
        encoding: "utf8",
      });
    const split = (patch: object = {}) => {
      const result = run(patch);
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const mixed = split();
    expect(mixed.orders.map((o: (typeof orders)[number]) => o.caseId)).toEqual(["ready", "child"]);
    expect(mixed).toMatchObject({
      ready: true,
      merge: true,
      parallel: true,
      research: ["unknown"],
      preflight: [{ caseId: "BASE" }],
    });
    expect(mixed.astra).toEqual(["unknown", "after", "retry", "conflict", "missing"]);
    expect(mixed.deferred).toEqual([
      { caseId: "blocked", reason: "safe" },
      { caseId: "cycle", reason: "prerequisite" },
    ]);
    const verifyOnly = {
      caseId: "check",
      file: "check.ts",
      grant: "scope",
      action: "verify",
      verification: "run test",
    };
    expect(
      split({ tasks: [tasks[6], tasks[0], tasks[2]], orders: [verifyOnly, orders[0], orders[2]] }),
    ).toMatchObject({
      ready: true,
      merge: false,
      verify: ["check"],
    });
    expect(mixed.verify).toEqual(["check"]);
    const scoped = {
      tasks: [
        tasks[0],
        { ...tasks[6], dependsOn: ["BASE"] },
        { ...tasks[2], dependsOn: ["check"] },
      ],
      orders: [orders[0], { ...orders[6], action: "verified" }, orders[2]],
    };
    expect(split(scoped).orders).toMatchObject([{ caseId: "ready" }]);
    expect(split({ ...scoped, orders: [orders[0], orders[6], orders[2]] }).orders).toEqual([]);
    expect(
      split({
        ...scoped,
        orders: [orders[0], { ...orders[6], action: "verified", evidence: " " }, orders[2]],
      }).orders,
    ).toEqual([]);
    expect(
      split({ orders: orders.map((o) => ({ ...o, readFiles: [o.file, "./ready.ts"] })) }).parallel,
    ).toBe(false);
    expect(run({ orders: [...orders, orders[2]] }).status).toBe(1);
    expect(split({ blocked: true })).toMatchObject({ ready: false, parallel: false, orders: [] });
    expect(split({ orders: orders.slice(1) }).orders).toEqual([]);
    expect(split({ orders: orders.map((o) => ({ ...o, file: "wrong.ts" })) }).orders).toEqual([]);
    expect(
      split({ tasks: [tasks[0], tasks[2], tasks[6]], orders: [orders[0], orders[2], orders[6]] }),
    ).toMatchObject({ ready: true, merge: false, parallel: false });
    expect(split({ tasks: [tasks[6]], orders: [orders[6]] })).toMatchObject({
      ready: false,
      merge: false,
      parallel: false,
    });
  });

  it("requires an actionable Astra diagnosis before dispatching to DeepSeek", async () => {
    const cycle = findWorkflowNode(template, "cycle");
    if (cycle?.kind !== "loop") throw new Error("Missing cycle");
    const direct = findWorkflowNode(template, "direct_verification");
    if (direct?.kind !== "condition") throw new Error("Missing verification route");
    const [selection, investigate, ready] = direct.otherwise;
    if (selection.kind !== "condition") throw new Error("Missing investigation choice");
    expect(selection.otherwise).toEqual([]);
    const [parallel] = selection.whenTrue;
    if (parallel.kind !== "parallel") throw new Error("Missing parallel investigation");
    expect(parallel.branches).toMatchObject([
      [{ agent: "scout", outputs: ["investigation-a.json"] }],
      [{ agent: "lead", outputs: ["investigation-b.json"] }],
    ]);
    expect(investigate).toMatchObject({
      agent: "scout",
      inputs: expect.arrayContaining(["investigation-a.json", "investigation-b.json"]),
      outputs: ["diagnosis.json", "execution.json", "research.json", "repair.json"],
    });
    expect(
      await evaluate([selection], "gate.json", [
        {
          batch: {
            parallel: { independent: true, unresolved: true },
            groups: { a: { question: "first", ids: ["a"] }, b: { question: "second", ids: ["b"] } },
            tasks: [{ caseId: "a" }, { caseId: "b" }],
          },
        },
      ]),
    ).toEqual([true]);
    expect(
      await evaluate([selection], "gate.json", [
        { batch: { parallel: true, tasks: [{ caseId: "a" }] } },
      ]),
    ).toEqual([false]);
    expect(investigate).toMatchObject({
      id: "investigate",
      agent: "scout",
      inputs: expect.arrayContaining(["gate.json", "next.md", "scope.md", "audit-history.json"]),
      outputs: ["diagnosis.json", "execution.json", "research.json", "repair.json"],
    });
    const astra = { provider: "codex", model: "gpt-6.3-astra", thinking: "high" };
    expect(findWorkflowNode(template, "scout")).toMatchObject({ ...astra, access: "read-only" });
    expect(findWorkflowNode(template, "tester")).toMatchObject(astra);
    expect(findWorkflowNode(template, "engineer")).toMatchObject({
      provider: "pi",
      model: "kuafu/deepseek-v4.1-flash-1214",
    });
    if (ready.kind !== "condition") throw new Error("Missing execution decision");
    expect(ready.id).toBe("execution_ready");
    const [mixed] = ready.whenTrue;
    if (mixed.kind !== "parallel") throw new Error("Missing mixed dispatch");
    const [[writer], [side]] = mixed.branches;
    expect(writer).toMatchObject({
      id: "implement",
      agent: "engineer",
      outputs: ["changes.json", "changes.md"],
    });
    if (side.kind !== "condition") throw new Error("Missing read-only selection");
    expect(side.whenTrue).toMatchObject([{ agent: "scout", outputs: ["research.json"] }]);
    expect(side.otherwise).toEqual([]);
    expect(ready.otherwise).toMatchObject([{ id: "investigate_more", agent: "tester" }]);
    for (const enabled of [true, false]) {
      expect(
        await evaluate([side], "execution.json", [{ parallel: enabled, research: ["unrelated"] }]),
      ).toEqual([enabled]);
    }
    expect(await evaluate([side], "execution.json", [{ parallel: true, research: [] }])).toEqual([
      false,
    ]);
    for (const id of ["takeover", "verify"])
      expect(findWorkflowNode(template, id)).toMatchObject({
        inputs: expect.arrayContaining(["changes.json", "diagnosis.json", "execution.json"]),
      });
    const order = {
      action: "execute",
      caseId: "R24.5",
      file: "panel.tsx",
      evidence: "trace #1",
      finding: "wheel event default not handled",
      steps: "handle the modifier on the material pane",
      grant: "scope W",
      verification: "check the scroll offset",
    };
    for (const orders of [[], ...Object.keys(order).map((key) => [{ ...order, [key]: " " }])]) {
      expect(
        await evaluate([ready], "execution.json", [{ ready: true, head: "abc", orders }]),
      ).toEqual([false]);
    }
    for (const enabled of [true, false, "true", null]) {
      expect(
        await evaluate([ready], "execution.json", [
          { head: "abc", orders: [order], ready: enabled },
        ]),
      ).toEqual([enabled === true]);
    }
  });

  it("recovers omitted code and tests in the same round and preserves global blocks", async () => {
    const cycle = findWorkflowNode(template, "cycle");
    if (cycle?.kind !== "loop") throw new Error("Missing cycle");
    const handoff = cycle.body[0];
    if (handoff.kind !== "condition") throw new Error("Missing handoff");
    const [direct] = handoff.otherwise;
    const [, verify, afterVerify] = cycle.body;
    if (direct.kind !== "condition") throw new Error("Missing direct path");
    expect([...direct.otherwise, verify, afterVerify].map((step) => step.id)).toEqual([
      "parallel_investigation",
      "investigate",
      "execution_ready",
      "work_blocked",
      "verify",
      "implementation_blocked",
    ]);
    const conditions = ["takeover_required", "test_assigned", "work_blocked", "work_delivered"].map(
      (id) => {
        const node = findWorkflowNode(template, id);
        if (node?.kind !== "condition") throw new Error("Missing condition " + id);
        return node;
      },
    );
    const [takeover, assigned, blocked, delivered] = conditions;
    expect(takeover.whenTrue).toMatchObject([{ agent: "tester" }]);
    expect(takeover.otherwise).toEqual([assigned]);
    expect(blocked.whenTrue).toEqual([]);
    expect(blocked.otherwise).toEqual([takeover]);
    expect(assigned.whenTrue).toEqual([delivered]);
    const [code] = assigned.otherwise;
    if (code?.kind !== "condition") throw new Error("Missing code-only recovery");
    expect(code.otherwise).toMatchObject([{ id: "complete_changes", agent: "tester" }]);
    expect(code.whenTrue).toEqual([]);
    const ready = { proofsComplete: true, staticClear: true };
    for (const readiness of [
      undefined,
      { ...ready, proofsComplete: false },
      { ...ready, staticClear: false },
      ready,
    ]) {
      expect(await evaluate([code], "changes.json", [{ readiness }])).toEqual([
        readiness === ready,
      ]);
    }
    expect(delivered.otherwise).toMatchObject([{ id: "complete_assignment", agent: "tester" }]);
    expect(findWorkflowNode(template, "verify")).toMatchObject({ agent: "tester" });
    for (const merge of [true, false]) {
      expect(await evaluate([takeover], "execution.json", [{ merge }])).toEqual([merge]);
      expect(await evaluate([assigned], "gate.json", [{ batch: { hasTests: merge } }])).toEqual([
        merge,
      ]);
    }
    expect(await evaluate([blocked], "changes.json", [{ status: "blocked" }])).toEqual([true]);
    const proof = {
      caseId: "A",
      file: "a.ts",
      testName: "wide",
      snippet: "expect(scroll).toBe(42)",
      before: "old",
      after: "new",
    };
    for (const [report, expected] of [
      [{ status: "unchanged", proofs: [proof] }, false],
      [{ status: "implemented", proofs: [proof] }, false],
      [{ status: "implemented", readiness: ready, proofs: [{ ...proof, snippet: " " }] }, false],
      [
        { status: "implemented", readiness: { ...ready, staticClear: false }, proofs: [proof] },
        false,
      ],
      [{ status: "implemented", readiness: ready, proofs: [proof] }, true],
    ] as const)
      expect(await evaluate([delivered], "changes.json", [report])).toEqual([expected]);
  });

  it("checks the assigned test on disk and reuses only unaffected evidence", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "workflow-evidence-"));
    const script = fileURLToPath(new URL("scripts/task-evidence.mjs", entry));
    const run = (input: object) =>
      spawnSync(process.execPath, [script], {
        cwd: root,
        input: JSON.stringify(input),
        encoding: "utf8",
      });
    const check = (input: object) => {
      const result = run(input);
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const task = {
      caseId: "R24.5",
      file: "input.spec.ts",
      testName: "wide",
      environment: "chromium-dark",
      dependencies: ["panel.ts"],
      independent: true,
    };
    const snapshot = (patch = {}, previous?: object) =>
      check({ mode: "snapshot", task: { ...task, ...patch }, previous });
    const source = (value: number, sibling: number) =>
      `const shared = 1;\ntest("wide", () => { expect(scroll).toBe(${value}); });\ntest("narrow", () => { expect(scroll).toBe(${sibling}); });`;
    const file = path.join(root, task.file);
    const dependency = path.join(root, "panel.ts");
    try {
      await writeFile(dependency, "v1");
      await writeFile(file, source(1, 2));
      const before = snapshot();
      const receipt = {
        fingerprint: before.fingerprint,
        executionId: "wide-1",
        closed: true,
        exitCode: 0,
        passed: true,
        complete: true,
        isolation: true,
      };
      await writeFile(file, source(1, 3));
      const sibling = snapshot({}, receipt);
      expect(sibling.fingerprint).toEqual(before.fingerprint);
      expect(sibling.fileHash).not.toEqual(before.fileHash);
      expect(sibling.reuseExecutionId).toBe("wide-1");
      for (const patch of [
        { passed: false },
        { complete: false },
        { isolation: false },
        { executionId: " " },
        { closed: false },
        { exitCode: 1 },
      ]) {
        expect(snapshot({}, { ...receipt, ...patch }).reuseExecutionId).toBeNull();
      }
      const proof = {
        ...task,
        before: before.caseHash,
        after: sibling.caseHash,
        snippet: "expect(scroll).toBe(3)",
      };
      expect(run({ mode: "check", task, proof }).status).toBe(1);
      await writeFile(file, source(4, 3));
      const current = snapshot({}, receipt);
      expect(current.fingerprint).not.toEqual(before.fingerprint);
      expect(current.reuseExecutionId).toBeNull();
      const valid = { ...proof, after: current.caseHash, snippet: "expect(scroll).toBe(4)" };
      expect(check({ mode: "check", task, proof: valid }).verified).toBe(true);
      const repair = { caseId: "R26", kind: "repair", file: "panel.ts" };
      const tasks = [{ ...task, kind: "test" }, repair];
      const repaired = {
        caseId: "R26",
        file: "panel.ts",
        before: "a".repeat(64),
        after: createHash("sha256").update("v1").digest("hex"),
      };
      const batch = { mode: "checkBatch", tasks, proofs: [repaired, valid] };
      expect(check(batch)).toMatchObject({
        verified: true,
        caseIds: [task.caseId, "R26"],
        readiness: { proofsComplete: true, staticClear: false },
      });
      const clean = { typecheck: 0, lint: 0, diff: 0 };
      for (const exitCodes of [
        clean,
        { ...clean, lint: 1 },
        { ...clean, typecheck: null },
        { ...clean, diff: "0" },
      ]) {
        expect(check({ ...batch, exitCodes }).readiness).toEqual({
          proofsComplete: true,
          staticClear: exitCodes === clean,
        });
      }
      expect(
        check({ mode: "checkBatch", tasks: [{ kind: "verify", caseId: "review" }], proofs: [] })
          .readiness,
      ).toEqual({
        proofsComplete: true,
        staticClear: true,
      });
      const partial = run({
        ...batch,
        tasks: [
          ...tasks,
          { ...repair, caseId: "unwritten" },
          { kind: "verify", caseId: "inspect" },
        ],
        proofs: [{ ...valid, after: before.caseHash }, repaired],
      });
      expect(partial.status).toBe(1);
      expect(JSON.parse(partial.stdout)).toMatchObject({
        verified: false,
        provenCaseIds: ["R26"],
        issues: [{ caseId: task.caseId }, { caseId: "unwritten" }],
      });
      const duplicate = run({ ...batch, proofs: [valid, repaired, valid] });
      expect(duplicate.status).toBe(1);
      expect(JSON.parse(duplicate.stdout)).toMatchObject({
        verified: false,
        provenCaseIds: ["R26"],
        issues: [{ caseId: task.caseId, reason: "Duplicate proof" }],
      });
      for (const proofs of [
        [valid],
        [repaired],
        [valid, valid],
        [valid, { ...repaired, file: "other.ts" }],
        [valid, { ...repaired, before: repaired.after }],
        [repaired, { ...valid, after: before.caseHash }],
      ]) {
        expect(run({ ...batch, proofs }).status).toBe(1);
      }
      for (const patch of [
        { caseId: "other" },
        { after: before.caseHash },
        { snippet: proof.snippet },
        { before: current.caseHash },
      ]) {
        expect(run({ mode: "check", task, proof: { ...valid, ...patch } }).status).toBe(1);
      }
      expect(snapshot({ environment: "other" }).fingerprint).not.toEqual(current.fingerprint);
      await writeFile(dependency, "v2");
      expect(snapshot().fingerprint).not.toEqual(current.fingerprint);
      await writeFile(dependency, "v1");
      await writeFile(file, source(4, 3).replace("shared = 1", "shared = 2"));
      expect(snapshot().fingerprint).not.toEqual(current.fingerprint);
      for (const invalid of [
        source(4, 3).replace(valid.snippet, "/* " + valid.snippet + " */"),
        source(4, 3).replace('test("wide"', '// test("wide"'),
        source(4, 3).replace(valid.snippet, JSON.stringify(valid.snippet)),
      ]) {
        await writeFile(file, invalid);
        const stale = { ...valid, after: snapshot().caseHash };
        expect(run({ mode: "check", task, proof: stale }).status).toBe(1);
      }
      expect(run({ mode: "snapshot", task: { ...task, file: "../outside" } }).status).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps work with missing or inconsistent proof out of the three reviews", async () => {
    const verified = findWorkflowNode(template, "verified");
    if (verified?.kind !== "condition") throw new Error("Missing verification gate");
    const [gate] = verified.whenTrue;
    if (gate.kind !== "condition") throw new Error("Missing task evidence gate");
    expect(gate.whenTrue.map((node) => node.id)).toEqual(["reviews", "adjudicate"]);
    expect(gate.otherwise.map((node) => node.id)).toEqual(["return_assignment"]);
    for (const [assignmentVerified, assignmentEvidence, allowed] of [
      [undefined, "old", false],
      [false, "wrong task", false],
      ["true", "old", false],
      [true, " ", false],
      [true, "current task verified", true],
    ] as const) {
      expect(
        await evaluate([gate], "checks.json", [
          { passed: true, assignmentVerified, assignmentEvidence },
        ]),
      ).toEqual([allowed]);
    }
  });

  it("routes a corrected batch to all reviews in one cycle without reopening finished work", async () => {
    const cycle = findWorkflowNode(template, "cycle");
    if (cycle?.kind !== "loop") throw new Error("Missing cycle");
    const verify = findWorkflowNode(template, "verify");
    if (verify?.kind !== "agent-turn") throw new Error("Missing verifier");
    expect(verify.prompt).not.toContain("无安全操作写 null");
    const script = fileURLToPath(new URL("scripts/task-evidence.mjs", entry));
    const empty = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ mode: "select", report: true, tasks: [], history: [] }),
      encoding: "utf8",
    });
    expect(empty.status, empty.stderr).toBe(0);
    const coverage = { cases: true, gestures: true, baseline: true, isolation: true };
    const reports: Record<string, unknown> = {
      "gate.json": { batch: { hasTests: true } },
      "execution.json": { merge: false },
      "repair.json": { ready: false, tasks: [] },
      "changes.json": {
        status: "implemented",
        readiness: { proofsComplete: true, staticClear: false },
      },
      "checks.json": {
        dispatch: JSON.parse(empty.stdout),
        passed: true,
        assignmentVerified: true,
        assignmentEvidence: "all original cases",
        sweep: { proof: "all cases" },
        coverage,
        coverageEvidence: {
          cases: "receipt",
          gestures: "not applicable",
          baseline: "clean",
          isolation: "clean",
        },
      },
      "device-acceptance.json": { passed: true },
    };
    const turns: string[] = [];
    // Evaluate the actual branches, with synthetic handoffs instead of live Agent calls.
    async function visit(steps: WorkflowNode[]) {
      for (const step of steps) {
        if (step.kind === "condition") {
          const { file } = step.condition;
          const [yes] = await evaluate([step], file, [reports[file]]);
          await visit(yes ? step.whenTrue : step.otherwise);
        } else if (step.kind === "loop") {
          await visit(step.body);
        } else if (step.kind === "parallel") {
          for (const branch of step.branches) await visit(branch);
        } else {
          turns.push(step.id);
          if (step.id === "complete_assignment")
            reports["changes.json"] = {
              status: "implemented",
              readiness: { proofsComplete: true, staticClear: true },
            };
          if (step.id === "adjudicate")
            reports["gate.json"] = { passed: true, done: true, scopeRequested: false };
        }
      }
    }
    const handoff = cycle.body[0];
    if (handoff.kind !== "condition") throw new Error("Missing handoff");
    await visit([
      findWorkflowNode(template, "work_blocked")!,

      ...cycle.body.slice(1),
    ]);
    expect(turns).toEqual([
      "complete_assignment",
      "verify",
      "logic",
      "review_logic",
      "compat",
      "review_compat",
      "review_evidence",
      "adjudicate",
    ]);
    expect(reports["gate.json"]).toMatchObject({ passed: true });
    turns.length = 0;
    reports["gate.json"] = {
      reviewHandoff: {
        requested: true,
        inventory: "coverage.json",
        digest: "a".repeat(64),
        head: "base",
      },
    };
    await visit(cycle.body);
    expect(turns).toEqual([
      "verify",
      "logic",
      "review_logic",
      "compat",
      "review_compat",
      "review_evidence",
      "adjudicate",
    ]);
    expect(reports["gate.json"]).toMatchObject({ passed: true });
  });

  it("escalates actual failures per assertion without counting duplicate or unrelated reports", () => {
    const script = fileURLToPath(new URL("scripts/task-evidence.mjs", entry));
    const failure = { caseId: "R24.5-wide", runId: "run", round: 1, outcome: "failed" };
    const history = [
      failure,
      failure,
      { ...failure, caseId: "narrow" },
      { ...failure, round: 2, outcome: "audit" },
    ];
    for (const expected of ["repair", "replan", "takeover", "defer", "normal"]) {
      const result = spawnSync(process.execPath, [script], {
        input: JSON.stringify({ mode: "route", caseId: failure.caseId, history }),
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).route).toBe(expected);
      history.push({
        ...failure,
        round: history.length,
        outcome: expected === "defer" ? "passed" : "failed",
      });
    }
  });

  it("routes missing browser capabilities to isolated preparation before waiting", () => {
    for (const id of [
      "plan",
      "implement",
      "verify",
      "resolve_blocker",
      "device_repair",
      "final_regression",
      "regression_repair",
      "verify_repair",
    ]) {
      const step = findWorkflowNode(template, id);
      if (step?.kind !== "agent-turn") throw new Error("Missing step " + id);
      expect(instructions(id), id).toContain("prepare-browser.mjs");
      expect(instructions(id), id).toContain("探针通过不代表验收通过");
      expect(instructions(id), id).toContain("禁止下载");
    }
    const script = fileURLToPath(new URL("scripts/prepare-browser.mjs", entry));
    const result = spawnSync(process.execPath, [script, "--install"], {
      env: { ...process.env, PASEO_WORKFLOW_EXECUTION_ID: "" },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("PASEO_WORKFLOW_EXECUTION_ID");
  });

  it("requires an exit and a complete context lifecycle for the same browser execution", () => {
    const script = fileURLToPath(new URL("scripts/check-browser-receipt.mjs", entry));
    const registration = {
      runId: "run",
      node: "cycle:3/verify",
      executionId: "case-1",
      version: "build-a",
      root: "/tmp/test",
      testName: "zoom",
      contextCount: 1,
    };
    const exit = { ...registration, startedAt: 10, endedAt: 20, exitCode: 0, signal: null };
    const created = {
      executionId: "case-1",
      title: "zoom",
      contextId: "ctx",
      testId: "test",
      worker: 0,
      retry: 0,
      at: 11,
      event: "created",
    };
    const closed = { ...created, event: "closed", at: 19 };
    const events = [created, closed];
    const check = (patch: Record<string, unknown>) =>
      spawnSync(process.execPath, [script], {
        input: JSON.stringify({ registration, exit, events, ...patch }),
        encoding: "utf8",
      });
    const result = check({});
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      executionId: "case-1",
      version: "build-a",
      contextIds: ["ctx"],
    });
    for (const invalid of [
      { exit: { ...exit, exitCode: null } },
      { exit: { ...exit, version: "build-b" } },
      { registration: { ...registration, contextCount: 2 } },
      { events: [created] },
      { events: [created, { ...closed, event: "closing" }] },
      { events: [created, { ...closed, executionId: "other" }] },
      { events: [created, { ...closed, contextId: "other" }] },
      { events: [created, { ...closed, at: 21 }] },
      { events: [created, closed, closed] },
    ])
      expect(check(invalid).status).toBe(1);
  });

  // Replay successive reports through the real conditions without launching a model or accepting a prompt.
  async function evaluate(nodes: WorkflowNode[], file: string, reports: unknown[]) {
    const decisions = nodes.map((node) => {
      if (node.kind !== "condition") throw new Error("Expected a decision");
      return { ...node, whenTrue: [], otherwise: [] };
    });
    const context = {
      parent: { cwd: process.cwd() },
      run: {
        status: "running",
        members: [],
        execution: [],
        definition: { version: 1, nodes: decisions },
      },
      signal: new AbortController().signal,
      publish() {},
    } as unknown as Execution;
    const store = {
      createSharedDirectory: async () => process.cwd(),
      save: async () => {},
      read: async (_run: string, path: string) => {
        expect(path).toBe(file);
        return JSON.stringify(reports.shift());
      },
    } as unknown as WorkflowStore;
    await new StructuredWorkflow(context, store).execute();
    return decisions.map(
      (node) => context.run.execution?.find((step) => step.nodeId === node.id)?.decision,
    );
  }

  it("reconciles a proposed expansion against existing grants before asking", async () => {
    const cycle = findWorkflowNode(template, "cycle");
    if (cycle?.kind !== "loop") throw new Error("Missing review cycle");
    const [review, decision, passed] = cycle.body.slice(-3);
    expect(passed).toMatchObject({ id: "cycle_passed", otherwise: [{ id: "cycle_wait" }] });
    expect(review).toMatchObject({
      kind: "condition",
      condition: { file: "gate.json", key: "scopeRequested", equals: true },
      whenTrue: [
        {
          id: "scope_delta",
          agent: "lead",
          inputs: expect.arrayContaining(["request.json", "scope.md", "changes.json", "next.md"]),
          outputs: ["next.md", "gate.json"],
        },
      ],
      otherwise: [],
    });
    expect(decision).toMatchObject({
      id: "scope_check",
      condition: { file: "gate.json", key: "scopeRequested", equals: true },
    });
    if (decision.kind !== "condition") throw new Error("Missing scope decision");
    const [record] = decision.whenTrue;
    expect(record).toMatchObject({
      id: "record_scope",
      inputs: expect.arrayContaining(["request.json", "scope.md"]),
      outputs: expect.arrayContaining(["scope.md"]),
    });
    const expansion = { scopeRequested: true, passed: false };
    const covered = { scopeRequested: false, passed: false };
    expect(await evaluate([review, decision], "gate.json", [expansion, expansion])).toEqual([
      true,
      true,
    ]);
    expect(await evaluate([review, decision], "gate.json", [expansion, covered])).toEqual([
      true,
      false,
    ]);
    expect(await evaluate([review, decision], "gate.json", [covered, covered])).toEqual([
      false,
      false,
    ]);
    expect(decision.whenTrue).toHaveLength(1);
  });

  it("requests confirmation only on the remote path after the evidence gates", async () => {
    function flatten(nodes: WorkflowNode[]): WorkflowNode[] {
      return nodes.flatMap((node) => [node, ...childLists(node).flatMap(flatten)]);
    }
    const all = flatten(template);
    expect(all.filter((n) => n.kind === "approval").map((n) => n.id)).toEqual([
      "request",
      "accept",
    ]);
    expect(all.filter((n) => n.kind === "user-input").map((n) => n.id)).toEqual([
      "wait_preflight",
      "wait_decision",
      "wait_cycle",
      "wait_regression",
      "wait_delivery",
    ]);
    const publish = findWorkflowNode(template, "publish_choice");
    const commit = findWorkflowNode(template, "commit_choice");
    if (publish?.kind !== "condition" || commit?.kind !== "condition")
      throw new Error("Missing routes");
    expect(publish.whenTrue.map((n) => n.id)).toEqual(["accept", "publisher", "push_fork"]);
    expect(publish.whenTrue[0]).toMatchObject({
      kind: "approval",
      onReject: "stop",
      inputs: expect.arrayContaining([
        "checks.json",
        "regression.json",
        "gate.json",
        "changes.json",
        "summary.md",
      ]),
    });
    expect(commit.otherwise.map((n) => n.id)).toEqual(["local"]);
    for (const [delivery, expected] of [
      [undefined, [false, false]],
      ["仅保留本地修改", [false, false]],
      ["提交到本地分支", [false, true]],
      ["提交并推送到 fork/main", [true, false]],
    ] as const) {
      const input = { approved: true, values: { delivery } };
      expect(await evaluate([publish, commit], "request.json", [input, input])).toEqual(expected);
    }
    const coverage = findWorkflowNode(template, "coverage_before_delivery");
    if (coverage?.kind !== "condition") throw new Error("Missing coverage");
    expect(coverage.whenTrue[0]).toBe(publish);
    expect(
      await evaluate([coverage], "checks.json", [{ coverage: coverage.condition.equals }]),
    ).toEqual([false]);
  });

  it("keeps business, persistence and test repairs in scope from planning through regression", () => {
    for (const id of [
      "plan",
      "implement",
      "verify",
      "adjudicate",
      "triage",
      "coverage_repair",
      "device_repair",
      "resolve_blocker",
      "scope_delta",
      "final_regression",
      "regression_repair",
      "verify_repair",
    ]) {
      const step = findWorkflowNode(template, id);
      if (step?.kind !== "agent-turn") throw new Error("Missing step " + id);
      expect(instructions(id), id).toContain("业务逻辑和持久化缺陷");
      expect(instructions(id), id).toContain("新增定向测试并隔离验证");
      expect(instructions(id), id).toContain("受保护文件");
      expect(instructions(id), id).not.toContain("新增用例与其必要夹具操作一并走 scope 审批");
      expect(instructions(id), id).toContain("仅补测");
      if (
        ["adjudicate", "triage", "coverage_repair", "device_repair", "scope_delta"].includes(id)
      ) {
        expect(instructions(id), id).toMatch(
          /(?:授权内补测|全部已覆盖时写).*?scopeRequested=false、done=false/,
        );
      }
    }
  });

  it("keeps failed cases eligible across rounds without granting new operations", async () => {
    for (const id of [
      "plan",
      "implement",
      "verify",
      "scope_delta",
      "record_scope",
      "record_operation",
      "final_regression",
      "record_regression_scope",
      "regression_repair",
      "verify_repair",
    ]) {
      const step = findWorkflowNode(template, id);
      if (step?.kind !== "agent-turn") throw new Error("Missing step " + id);
      expect(instructions(id), id).toMatch(
        /每例每轮(?:按依赖指纹至多|最多)一次|每例每个 regression_cycle 最多一次/,
      );
      expect(instructions(id), id).toContain("同版证据完整已通过不重跑");
      expect(instructions(id), id).toContain("结果不明先查回执");
      expect(instructions(id), id).toContain("同一输入的缺证补采至多一次");
    }
    const review = findWorkflowNode(template, "scope_review")!;
    const decision = findWorkflowNode(template, "scope_check")!;
    const request = { scopeRequested: true, passed: false };
    const retry = { scopeRequested: false, passed: false, done: false };
    expect(await evaluate([review, decision], "gate.json", [request, retry])).toEqual([
      true,
      false,
    ]);
    expect(await evaluate([review, decision], "gate.json", [request, request])).toEqual([
      true,
      true,
    ]);
  });

  it.each([
    ["reuse_operations", "record_operation", "gate.json"],
    ["reuse_regression_scope", "record_regression_scope", "regression.json"],
  ])(
    "only %s with complete coverage and no new actions skips the scope record",
    async (id, approval, file) => {
      const node = findWorkflowNode(template, id);
      if (node?.kind !== "condition") throw new Error("Missing reuse condition");
      expect(node.whenTrue).toEqual([]);
      expect(node.otherwise.at(-1)).toMatchObject({ id: approval, kind: "agent-turn" });
      expect(node.otherwise.map((step) => step.id)).toEqual(
        file === "regression.json" ? ["wait_regression", approval] : [approval],
      );
      const match = { covered: true, hasDelta: false, externalBlock: false };
      const proof = {
        match,
        source: "cycle:1/scope_approval",
        items: "temporary host, remove test plugin",
      };
      for (const [scopeReuse, allowed] of [
        [proof, true],
        [undefined, false],
        [{ ...proof, source: " " }, false],
        [{ ...proof, items: "" }, false],
        [{ ...proof, match: { ...match, hasDelta: true } }, false],
        [{ ...proof, match: { ...match, externalBlock: true } }, false],
        [{ ...proof, match: { ...match, covered: "true" } }, false],
      ] as const) {
        const [reuse] = await evaluate([node], file, [{ scopeReuse }]);
        expect(reuse).toBe(allowed);
      }
    },
  );
});

import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseAutoApprovalGrant } from "../shared/auto-approval.js";
import {
  classifyAutoApproval,
  consumeAutoApproval,
  validateAutoApprovalModelOutput,
} from "../shared/auto-approval.js";
import { evaluateAutoApproval, submitAutoApproval } from "./model-approval.js";
import {
  AcpRecoveryController,
  acpBackoffDelay,
  isAcpModelConfigFailure,
  reconcileAcpRound,
  validateAcpProbeResponse,
} from "./acp-recovery.js";
import { buildRunList, resolveLegacyRun, runAwaitingUser, sharesWriteTarget } from "./multi-run.js";
import {
  DraftSnapshotConflictError,
  DraftSnapshotJournalStore,
  DraftSnapshotPathError,
  saveApprovedDraftSnapshot,
  publishApprovedSnapshot,
  draftSnapshotRetryMessage,
} from "./draft-snapshot.js";
import {
  PendingRequestStore,
  approvalPresentation,
  openPendingFromRun,
} from "../client/pending-requests.js";
import {
  preferredIndicator,
  runIndicator,
  runListEntrySchema,
  type Run,
} from "../shared/contracts.js";

function mixedRequest() {
  return {
    id: "req-bunny",
    runId: "run-1",
    node: "approve",
    nodeInstance: "approve:1",
    materialVersion: "mat-v1",
    createdAt: 1,
    items: [
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `browser-${i + 1}`,
        kind: "operation" as const,
        operation: "browser-test",
        summary: `浏览器用例 ${i + 1}`,
        count: 1,
      })),
      ...Array.from({ length: 17 }, (_, i) => ({
        id: `targeted-${i + 1}`,
        kind: "operation" as const,
        operation: "isolated-test",
        summary: `定向测试 ${i + 1}`,
        count: 1,
      })),
      {
        id: "rerun-example-4",
        kind: "operation" as const,
        operation: "retry-missing-receipt",
        summary: "例 4 缺退出回执补验",
        count: 1,
      },
      {
        id: "push",
        kind: "operation" as const,
        operation: "git-push",
        summary: "提交并推送",
        count: 1,
      },
    ],
  };
}

function baseGrant(now = 1000) {
  return parseAutoApprovalGrant(
    {
      enabled: true,
      operations: ["browser-test", "isolated-test"],
      files: ["reports/"],
      environments: ["isolated"],
      maxUses: 1,
    },
    undefined,
    now,
  );
}

describe("R20 model auto-approval", () => {
  it("defaults off, classifies mixed applications and splits only safe items", () => {
    const request = mixedRequest();
    expect(classifyAutoApproval(undefined, request).splittable).toBe(false);
    const grant = baseGrant();
    const split = classifyAutoApproval(grant, request);
    expect(split.authorized.map((item) => item.id)).toEqual([
      ...Array.from({ length: 4 }, (_, i) => `browser-${i + 1}`),
      ...Array.from({ length: 17 }, (_, i) => `targeted-${i + 1}`),
    ]);
    expect(split.manual.map((item) => item.id)).toEqual(["rerun-example-4", "push"]);
    expect(split.splittable).toBe(true);
  });

  it("never auto-approves production, real data, arbitrary commands or role changes", () => {
    const grant = parseAutoApprovalGrant(
      {
        enabled: true,
        operations: ["deploy", "rm"],
        files: ["../secrets", "real-data/output.json"],
        environments: ["production"],
        maxUses: 5,
      },
      undefined,
      10,
    );
    const request = {
      ...mixedRequest(),
      items: [
        {
          id: "prod",
          kind: "operation" as const,
          operation: "deploy",
          summary: "deploy production",
          count: 1,
        },
        { id: "cmd", kind: "command" as const, command: "rm -rf /", summary: "shell", count: 1 },
        { id: "file", kind: "file" as const, file: "../secrets", summary: "outside", count: 1 },
        {
          id: "env",
          kind: "environment" as const,
          environment: "production",
          summary: "prod",
          count: 1,
        },
        { id: "choice", kind: "choice" as const, summary: "业务选择", count: 1 },
      ],
    };
    const result = classifyAutoApproval(grant, request);
    expect(result.authorized).toEqual([]);
    expect(result.manual).toHaveLength(5);
    expect(result.splittable).toBe(false);
  });

  it("rejects forged decisions, changed materials, out-of-grant items and duplicate consumption", () => {
    const grant = baseGrant();
    const request = mixedRequest();
    const forged = validateAutoApprovalModelOutput({
      grant,
      request,
      output: {
        requestId: request.id,
        materialVersion: request.materialVersion,
        decision: "approve",
        itemIds: ["browser-1", "push"],
        rationale: "model grants push",
        model: "judge",
      },
      decidedAt: 50,
      existingDecisions: [],
    });
    expect(forged.kind).toBe("invalid");
    const stale = validateAutoApprovalModelOutput({
      grant,
      request,
      output: {
        requestId: request.id,
        materialVersion: "old-material",
        decision: "approve",
        itemIds: ["browser-1"],
        rationale: "old",
        model: "judge",
      },
      decidedAt: 50,
      existingDecisions: [],
    });
    expect(stale.kind).toBe("invalid");
    const partial = validateAutoApprovalModelOutput({
      grant,
      request,
      output: {
        requestId: request.id,
        materialVersion: request.materialVersion,
        decision: "approve",
        itemIds: [
          "browser-1",
          "browser-2",
          "browser-3",
          "browser-4",
          ...Array.from({ length: 17 }, (_, i) => `targeted-${i + 1}`),
        ],
        rationale: "routine",
        model: "judge",
      },
      decidedAt: 50,
      existingDecisions: [],
    });
    expect(partial.kind).toBe("approved");
    if (partial.kind !== "approved") throw new Error("expected approval");
    const first = submitAutoApproval(
      { grant, decisions: [partial.decision], pending: [request] },
      {
        requestId: request.id,
        nodeInstance: request.nodeInstance,
        materialVersion: request.materialVersion,
        now: 60,
      },
    );
    expect(first.approved).toBe(true);
    expect(first.state.grant?.used).toBe(1);
    const second = submitAutoApproval(first.state, {
      requestId: request.id,
      nodeInstance: request.nodeInstance,
      materialVersion: request.materialVersion,
      now: 61,
    });
    expect(second.approved).toBe(true);
    expect(second.state.grant?.used).toBe(1);
    const overwritten = consumeAutoApproval({
      state: first.state,
      requestId: request.id,
      nodeInstance: request.nodeInstance,
      materialVersion: "mat-v2",
      now: 62,
    });
    expect(overwritten.approved).toBe(false);
  });

  it("revoked grants and unavailable or uncertain models keep the request pending", async () => {
    const request = mixedRequest();
    const grant = baseGrant();
    const revoked = { ...grant, enabled: false, revokedAt: 20, version: 2 };
    const state = await evaluateAutoApproval({
      state: { grant: revoked, decisions: [], pending: [] },
      request,
      model: async () => {
        throw new Error("must not be called");
      },
      signal: new AbortController().signal,
      now: 30,
    });
    expect(state.decision).toBeUndefined();
    expect(state.state.pending).toHaveLength(1);
    const unavailable = await evaluateAutoApproval({
      state: { grant, decisions: [], pending: [] },
      request,
      model: async () => undefined,
      signal: new AbortController().signal,
      now: 31,
    });
    expect(unavailable.decision?.outcome).toBe("unavailable");
    expect(unavailable.state.pending).toHaveLength(1);
    const uncertain = await evaluateAutoApproval({
      state: { grant, decisions: [], pending: [] },
      request,
      model: async () => ({
        requestId: request.id,
        materialVersion: request.materialVersion,
        decision: "manual",
        itemIds: [],
        rationale: "not sure",
        model: "judge",
      }),
      signal: new AbortController().signal,
      now: 32,
    });
    expect(uncertain.decision?.outcome).toBe("manual");
    expect(uncertain.state.pending).toHaveLength(1);
  });
});

const zeroRandom = () => 0;
const oneRandom = () => 1;

describe("R21 ACP model configuration recovery", () => {
  const exact =
    "Could not verify admission. Check the original Agent before retrying. ACP session does not expose model configuration";

  it("recognizes the exact failure and parent-forwarded failures", () => {
    expect(isAcpModelConfigFailure(new Error(exact))).toBe(true);
    expect(
      isAcpModelConfigFailure("Parallel branch failed: " + exact + "\nCould not verify admission"),
    ).toBe(true);
    expect(isAcpModelConfigFailure(new Error("ordinary timeout"))).toBe(false);
  });

  it("reconciles rounds without reusing old or unknown results", () => {
    expect(
      reconcileAcpRound({
        artifactVersionMatches: true,
        receipt: "completed",
        sameSession: true,
        hasResult: true,
      }).action,
    ).toBe("reuse");
    expect(
      reconcileAcpRound({
        artifactVersionMatches: false,
        receipt: "completed",
        sameSession: true,
        hasResult: true,
      }).action,
    ).toBe("query");
    expect(
      reconcileAcpRound({
        artifactVersionMatches: true,
        receipt: "running",
        sameSession: true,
        hasResult: false,
      }).action,
    ).toBe("track");
    expect(
      reconcileAcpRound({
        artifactVersionMatches: true,
        receipt: "unknown",
        sameSession: true,
        hasResult: false,
      }).action,
    ).toBe("query");
    expect(
      reconcileAcpRound({
        artifactVersionMatches: true,
        receipt: "missing",
        sameSession: true,
        hasResult: false,
      }).action,
    ).toBe("dispatch");
  });

  it("backs off with bounded jitter and registers each branch, round and attempt once", () => {
    const delays: number[] = [];
    for (const attempt of [1, 2, 3, 8, 30]) delays.push(acpBackoffDelay(attempt, zeroRandom));
    for (let index = 1; index < delays.length; index++)
      expect(delays[index]).toBeGreaterThanOrEqual(delays[index - 1]!);
    expect(acpBackoffDelay(100, oneRandom)).toBe(60_000);
    expect(acpBackoffDelay(100, zeroRandom)).toBe(30_000);
    let now = 0;
    const controller = new AcpRecoveryController({
      now: () => now,
      random: () => 0,
      adapter: async () => undefined,
    });
    const first = controller.register({
      runId: "r",
      nodeKey: "review-a",
      round: 10,
      attempt: 1,
      model: "gemini",
      cause: "model-configuration",
    });
    expect(first.created).toBe(true);
    expect(
      controller.register({
        runId: "r",
        nodeKey: "review-a",
        round: 10,
        attempt: 1,
        model: "gemini",
        cause: "model-configuration",
      }).created,
    ).toBe(false);
    // Another child branch is not skipped because the first branch used recovery.
    expect(
      controller.register({
        runId: "r",
        nodeKey: "review-b",
        round: 10,
        attempt: 1,
        model: "gemini",
        cause: "model-configuration",
      }).created,
    ).toBe(true);
    controller.cancel();
    expect(controller.snapshot().entries.every((entry) => entry.status === "canceled")).toBe(true);
    now = 1000;
  });

  it("requires reading and setting the original config plus a complete tool-free reply", async () => {
    const calls: string[] = [];
    let now = 0;
    let failProbes = 2;
    const controller = new AcpRecoveryController({
      now: () => now,
      random: () => 0,
      adapter: async () => ({
        readConfig: async () => {
          calls.push("read");
          return { alive: true, config: { model: "gemini", thinking: "high" } };
        },
        setConfig: async (config) => {
          calls.push(`set:${config.model}:${config.thinking}`);
        },
        shortPrompt: async (request) => {
          calls.push(`prompt:${request.tools}:${request.prompt}`);
          if (failProbes-- > 0) return { complete: true, reply: "models: [gemini]" };
          return { complete: true, reply: "OK", model: "gemini", thinking: "high" };
        },
      }),
    });
    const registered = controller.register({
      runId: "run",
      nodeKey: "review",
      round: 10,
      attempt: 2,
      model: "gemini",
      thinking: "high",
      cause: "model-configuration",
    });
    expect(registered.entry.nextRetryAt).toBe(acpBackoffDelay(1, () => 0));
    controller.start();
    expect(controller.snapshot().entries[0]!.status).toBe("waiting");
    now = registered.entry.nextRetryAt!;
    controller.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(controller.snapshot().entries[0]!.failures).toBe(1);
    now = controller.snapshot().entries[0]!.nextRetryAt!;
    controller.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(controller.snapshot().entries[0]!.failures).toBe(2);
    now = controller.snapshot().entries[0]!.nextRetryAt!;
    controller.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const done = controller.snapshot().entries[0]!;
    expect(done.status).toBe("done");
    expect(done.probe?.ok).toBe(true);
    expect(calls.some((call) => call.startsWith("read"))).toBe(true);
    expect(calls).toContain("set:gemini:high");
    expect(calls.some((call) => call.startsWith("prompt:disabled:"))).toBe(true);
    expect(
      validateAcpProbeResponse({ complete: true, reply: "models: [gemini]" }, { model: "gemini" })
        .ok,
    ).toBe(false);
    controller.cancel();
  });

  it("stops probing immediately on cancel and routes permission errors to manual", async () => {
    let release: (() => void) | undefined;
    const adapter = {
      readConfig: async () => ({ alive: true }),
      setConfig: async () => undefined,
      shortPrompt: async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { complete: true, reply: "OK" };
      },
    };
    let now = 1000;
    const controller = new AcpRecoveryController({ now: () => now, adapter: async () => adapter });
    const registered = controller.register({
      runId: "r",
      nodeKey: "n",
      round: 1,
      attempt: 1,
      model: "m",
      cause: "model-configuration",
    });
    now = registered.entry.nextRetryAt!;
    controller.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.cancel();
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(controller.snapshot().entries[0]!.status).toBe("canceled");
    expect(controller.canceledState()).toBe(true);
    let deniedNow = 0;
    const denied = new AcpRecoveryController({
      now: () => deniedNow,
      adapter: async () => {
        throw new Error("Permission denied by ACP provider");
      },
    });
    const deniedEntry = denied.register({
      runId: "r",
      nodeKey: "n2",
      round: 1,
      attempt: 1,
      model: "m",
      cause: "model-configuration",
    });
    deniedNow = deniedEntry.entry.nextRetryAt!;
    denied.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(denied.snapshot().entries[0]!.status).toBe("manual");
    denied.cancel();
  });
});

describe("R22 multiple runs in one session", () => {
  const run = (overrides: Partial<Run>): Run => ({
    id: "run-a",
    request: "First workflow",
    mode: "workflow",
    status: "running",
    members: [],
    posts: [],
    startedAt: 1,
    ...overrides,
  });
  it("R27 prioritizes unresolved approvals across branches and workspaces without pausing execution", () => {
    const ask = {
      key: "ask",
      nodeId: "ask",
      label: "Question",
      kind: "user-input",
      status: "waiting",
    } as const;
    const sign = { ...ask, key: "loop:2/sign", nodeId: "sign", kind: "approval" } as const;
    const both = run({ execution: [ask, sign] });
    expect(runIndicator(both)).toBe("approval");
    expect(runListEntrySchema.parse(buildRunList([both])[0])).toMatchObject({
      status: "running",
      waitingStatus: "approval",
      pendingCount: 2,
    });
    expect(runIndicator(run({ execution: [{ ...sign, answer: "yes" }, ask] }))).toBe("input");
    expect(runIndicator(run({ execution: [{ ...sign, status: "done" }] }))).toBe("running");
    expect(runIndicator(run({ status: "approval" }))).toBe("approval");
    expect(runIndicator(run({ execution: [{ ...sign, decision: false }] }))).toBe("running");
    expect(
      runIndicator(
        run({
          delivery: {
            route: "push",
            status: "pending-push-confirmation",
            approval: { status: "pending", nodeKey: "accept", output: "acceptance.json" },
          },
        }),
      ),
    ).toBe("running");
    expect(
      runIndicator(
        run({ status: "done", delivery: { route: "push", status: "pending-push-confirmation" } }),
      ),
    ).toBe("approval");
    for (const status of ["canceled", "done", "failed"] as const) {
      const ended = { ...both, status };
      expect(runIndicator(ended)).toBe(status === "failed" ? "failed" : undefined);
      expect(buildRunList([ended])[0]).toMatchObject({ pendingCount: 0, waitingStatus: undefined });
    }
    for (const other of ["input", "failed", "running"] as const) {
      expect(preferredIndicator(other, "approval")).toBe("approval");
      expect(preferredIndicator("approval", other)).toBe("approval");
    }
  });

  it("detects waiting input, approval and delivery confirmation", () => {
    expect(runAwaitingUser(run({ status: "approval" }))).toBe(true);
    expect(
      runAwaitingUser(
        run({
          execution: [
            {
              key: "ask",
              nodeId: "ask",
              label: "Ask",
              kind: "user-input",
              status: "waiting",
            },
          ],
        }),
      ),
    ).toBe(true);
    expect(
      runAwaitingUser(
        run({
          status: "done",
          delivery: { route: "push", status: "pending-push-confirmation" },
        }),
      ),
    ).toBe(true);
    expect(runAwaitingUser(run({ status: "running" }))).toBe(false);
  });

  it("lists name, status, run id and pending count while flagging shared worktree conflicts", () => {
    const first = run({
      id: "run-a",
      request: "First",
      status: "approval",
      startedAt: 10,
      target: {
        directory: "/repo",
        workspaceId: "wks",
        identity: "1.2",
        branch: "main",
        revision: null,
      },
    });
    const second = run({
      id: "run-b",
      request: "Second",
      status: "running",
      startedAt: 20,
      target: {
        directory: "/repo",
        workspaceId: "wks",
        identity: "1.2",
        branch: "main",
        revision: null,
      },
    });
    expect(sharesWriteTarget(first, second)).toBe(true);
    const list = buildRunList([first, second]);
    expect(list[0]).toMatchObject({
      runId: "run-b",
      workflowName: "Second",
      status: "running",
      writeConflict: true,
    });
    expect(list[1]!.writeConflict).toBe(true);
    const waiting = run({ id: "run-c", startedAt: 30, status: "approval" });
    const finished = run({ id: "run-finished", startedAt: 5, status: "done" });
    expect(resolveLegacyRun([finished, waiting]).id).toBe("run-c");
    expect(() =>
      resolveLegacyRun([run({ id: "run-d", request: "D" }), run({ id: "run-e", request: "E" })]),
    ).toThrow("Multiple workflow runs are pending");
    expect(resolveLegacyRun([first, second], "run-a").id).toBe("run-a");
  });
});

describe("R23 approved draft snapshot publication", () => {
  it("saves the approved Python snapshot once without overwriting later drafts", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-r23-"));
    const workspace = path.join(root, "work");
    await mkdir(workspace);
    const approved = 'print("approved")\n';
    const editedDraft = 'print("edited later")\n';
    const first = await saveApprovedDraftSnapshot({
      workspace,
      runId: "run-1",
      approvedSource: approved,
      approvedDigest: undefined,
    });
    expect(await readFile(first.path, "utf8")).toBe(approved);
    const resolvedWorkspace = await realpath(workspace);
    expect(first.path.startsWith(resolvedWorkspace)).toBe(true);
    expect(path.relative(resolvedWorkspace, first.path)).toContain("paseo-workflows");
    const reused = await saveApprovedDraftSnapshot({
      workspace,
      runId: "run-1",
      approvedSource: approved,
    });
    expect(reused.reused).toBe(true);
    expect(await readFile(reused.path, "utf8")).toBe(approved);
    expect(await readFile(reused.path, "utf8")).not.toBe(editedDraft);
    await expect(
      saveApprovedDraftSnapshot({ workspace, runId: "run-1", approvedSource: editedDraft }),
    ).rejects.toBeInstanceOf(DraftSnapshotConflictError);
    await expect(
      saveApprovedDraftSnapshot({
        workspace,
        runId: "run-1",
        approvedSource: approved,
        filename: "../escape.py",
      }),
    ).rejects.toBeInstanceOf(DraftSnapshotPathError);
    // Existing original files are preserved.
    const existing = path.join(workspace, "existing.py");
    await writeFile(existing, "original");
    await saveApprovedDraftSnapshot({ workspace, runId: "run-2", approvedSource: approved });
    expect(await readFile(existing, "utf8")).toBe("original");
  });

  it("interrupts transient publication, keeps the review result and retries only missing work", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-r23b-"));
    const workspace = path.join(root, "work");
    await mkdir(workspace);
    const journal = new DraftSnapshotJournalStore(path.join(root, "data"));
    let publishes = 0;
    let fail = true;
    const runOnce = () =>
      publishApprovedSnapshot({
        journal,
        workspace,
        runId: "run-9",
        approvedSource: 'print("approved")\n',
        now: 100,
        backoff: () => 10,
        publishVersion: async () => {
          publishes += 1;
          if (fail) throw new Error("disk temporarily busy");
          return { version: 1, directory: path.join(workspace, "paseo-workflows", "v1") };
        },
      });
    const failed = await runOnce();
    expect(failed.status).toBe("retry");
    expect(failed.message).toContain("保存并重试");
    expect(publishes).toBe(1);
    const journalAfterFailure = await journal.load("run-9");
    expect(journalAfterFailure?.snapshotSavedAt).toBe(100);
    // Backoff: another call before nextRetryAt does not publish or rewrite.
    const early = await runOnce();
    expect(early.status).toBe("retry");
    expect(publishes).toBe(1);
    fail = false;
    const resumed = await publishApprovedSnapshot({
      journal,
      workspace,
      runId: "run-9",
      approvedSource: 'print("approved")\n',
      now: 120,
      publishVersion: async () => {
        publishes += 1;
        return { version: 1, directory: path.join(workspace, "paseo-workflows", "v1") };
      },
    });
    expect(resumed.status).toBe("done");
    expect(publishes).toBe(2);
    const done = await publishApprovedSnapshot({
      journal,
      workspace,
      runId: "run-9",
      approvedSource: 'print("approved")\n',
      now: 130,
      publishVersion: async () => {
        publishes += 1;
        return { version: 2, directory: "duplicate" };
      },
    });
    expect(done.status).toBe("done");
    expect(done.version?.version).toBe(1);
    expect(publishes).toBe(2);
    const files = await readdir(path.join(workspace, "paseo-workflows", "run-9"));
    expect(files).toEqual(["workflow.py"]);
    expect(draftSnapshotRetryMessage(new Error("boom"))).toContain("「保存并重试」");
    // Restart recovery reads the persisted journal.
    const reloaded = new DraftSnapshotJournalStore(path.join(root, "data"));
    expect((await reloaded.load("run-9"))?.status).toBe("done");
  });
});

describe("R24 in-place pending requests", () => {
  function pendingRun(id = "run-1"): Run {
    return {
      id,
      request: "Run",
      mode: "workflow",
      status: "running",
      digest: "d1",
      members: [],
      posts: [],
      execution: [
        {
          key: "ask",
          nodeId: "ask",
          label: "Ask",
          kind: "user-input",
          status: "waiting",
          question: "继续？",
        },
        {
          key: "approve",
          nodeId: "approve",
          label: "Approve",
          kind: "approval",
          status: "waiting",
          question: "执行操作？",
        },
      ],
      definition: {
        version: 1,
        nodes: [
          {
            kind: "user-input",
            id: "ask",
            label: "Ask",
            question: "继续？",
            output: "ask.txt",
          },
          {
            kind: "approval",
            id: "approve",
            label: "Approve",
            question: "执行操作？",
            output: "approve.json",
            fields: [{ key: "note", label: "备注", type: "text" }],
          },
        ],
      },
    };
  }

  it("shares drafts and submit state across footer and panel, preserving parallel requests", () => {
    const store = new PendingRequestStore();
    store.syncRun("agent", pendingRun("run-1"), 10);
    store.syncRun("agent", pendingRun("run-2"), 10);
    const active = store.active("agent");
    expect(active).toHaveLength(4);
    const ask1 = active.find((item) => item.runId === "run-1" && item.kind === "user-input")!;
    const ask2 = active.find((item) => item.runId === "run-2" && item.kind === "user-input")!;
    store.setDraft(ask1.key, { answer: "first answer" });
    store.setDraft(ask2.key, { answer: "second answer" });
    expect(store.get(ask1.key)?.draft.answer).toBe("first answer");
    expect(store.get(ask2.key)?.draft.answer).toBe("second answer");
    expect(store.beginSubmit(ask1.key)).toBe(true);
    expect(store.beginSubmit(ask1.key)).toBe(false);
    store.markFailed(ask1.key, "network");
    expect(store.get(ask1.key)?.draft.answer).toBe("first answer");
    expect(store.get(ask1.key)?.submitting).toBe(false);
    expect(store.beginSubmit(ask1.key)).toBe(true);
    store.markSubmitted(ask1.key, { answer: "first answer", source: "user", at: 20 });
    expect(store.get(ask1.key)?.receipt?.source).toBe("user");
    expect(store.get(ask2.key)?.draft.answer).toBe("second answer");
  });

  it("requires reconfirmation on material change, syncs other-device receipts and keeps unsent drafts", () => {
    const store = new PendingRequestStore();
    const run = pendingRun();
    store.syncRun("agent", run, 10);
    const ask = store.active("agent").find((item) => item.kind === "user-input")!;
    store.setDraft(ask.key, { answer: "local draft" });
    store.syncRun("agent", { ...run, digest: "d2" }, 11);
    const changed = store.get(ask.key)!;
    expect(changed.materialChangedFrom).toBeDefined();
    expect(store.beginSubmit(ask.key)).toBe(false);
    expect(changed.draft.answer).toBe("local draft");
    store.confirmMaterial(ask.key);
    expect(store.beginSubmit(ask.key)).toBe(true);
    store.markFailed(ask.key, "failed");
    store.markExternalReceipt(ask.key, { answer: "other device", source: "user", at: 30 });
    const handled = store.get(ask.key)!;
    expect(handled.receipt?.answer).toBe("other device");
    expect(handled.preservedDraft?.answer).toBe("local draft");
  });

  it("later only collapses and approval labels state scope and rejection consequence", () => {
    const store = new PendingRequestStore();
    const run = pendingRun();
    store.syncRun("agent", run, 10);
    const approval = store.active("agent").find((item) => item.kind === "approval")!;
    const presentation = approvalPresentation(run.definition!.nodes[1] as never);
    expect(presentation.approveLabel).toContain("批准");
    expect(presentation.rejectConsequence).toContain("停止");
    store.setCollapsed(approval.key, false);
    store.setCollapsed(approval.key, true);
    expect(store.get(approval.key)?.active).toBe(true);
    expect(store.get(approval.key)?.receipt).toBeUndefined();
    expect(
      openPendingFromRun("agent", run, 10)
        .map((item) => item.kind)
        .sort(),
    ).toEqual(["approval", "user-input"]);
  });
});
