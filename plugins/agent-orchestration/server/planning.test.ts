import { describe, expect, it } from "vitest";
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
