import { readFileSync } from "node:fs";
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
    const [review, decision] = cycle.body.slice(-2);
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
    expect(
      all.filter((n) => n.kind === "approval" || n.kind === "user-input").map((n) => n.id),
    ).toEqual(["request", "accept"]);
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
      expect(node.otherwise[0]).toMatchObject({ id: approval, kind: "agent-turn" });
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
