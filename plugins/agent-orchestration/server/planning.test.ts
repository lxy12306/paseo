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
    "../../../paseo-workflows/paseo-code-change-gpt-v4/paseo-code-change-gpt.py",
    import.meta.url,
  );
  const template = parseWorkflowSource(readFileSync(entry, "utf8"))!.nodes;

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
        prompt: expect.stringContaining("check-browser-receipt.mjs"),
      });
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
      expect(step.prompt, id).toContain("含未修改文件");
      expect(step.prompt, id).toContain("不设累计补验上限");
      expect(step.prompt, id).toContain("无实质进展");
      expect(step.prompt, id).not.toMatch(
        /合计最多两次|第二次补验|次数用尽|额度用尽|未改文件中的必要测试如需用户特批/,
      );
    }
    const next = findWorkflowNode(template, "cycle_wait")!;
    const report = { passed: false, receiptAttempts: [{ case: "fitted panel", count: 3 }] };
    expect(
      await evaluate([next], "gate.json", [
        { ...report, done: false, reason: "collector fixed and verified" },
      ]),
    ).toEqual([true]);
    expect(
      await evaluate([next], "gate.json", [{ ...report, done: true, reason: "cleanup unknown" }]),
    ).toEqual([false]);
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
      expect(step.prompt, id).toContain("prepare-browser.mjs");
      expect(step.prompt, id).toContain("探针通过不代表验收通过");
      expect(step.prompt, id).toContain("禁止下载");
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
      expect(step.prompt, id).toContain("业务逻辑和持久化缺陷");
      expect(step.prompt, id).toContain("新增定向测试并隔离验证");
      expect(step.prompt, id).toContain("受保护文件");
      expect(step.prompt, id).not.toContain("新增用例与其必要夹具操作一并走 scope 审批");
      expect(step.prompt, id).toContain("仅补测");
      if (
        ["adjudicate", "triage", "coverage_repair", "device_repair", "scope_delta"].includes(id)
      ) {
        expect(step.prompt, id).toContain(
          "仅需自主修复时写 scopeRequested=false、done=false、passed=false",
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
      expect(step.prompt, id).toContain("每例每轮最多一次");
      expect(step.prompt, id).toContain("同版已通过不重跑");
      expect(step.prompt, id).toContain("结果不明先查回执");
      expect(step.prompt, id).toContain("同版不得逐轮重复补证");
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
