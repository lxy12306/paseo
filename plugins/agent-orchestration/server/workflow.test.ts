import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PaseoAgent } from "@getpaseo/client";
import { afterEach, expect, test } from "vitest";
import type { Run } from "../shared/contracts.js";
import {
  parseWorkflowSource,
  workflowSource,
  type WorkflowDefinition,
} from "../shared/workflow-definition.js";
import type { Execution } from "./execution.js";
import { StructuredWorkflow } from "./structured-workflow.js";
import { WorkflowStore } from "./workflow-store.js";

const roots: string[] = [];

async function directory() {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-structured-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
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
  expect(await readFile(outside, "utf8")).toBe("preserved");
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
