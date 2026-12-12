import { z } from "zod";

export const artifactPath = z
  .string()
  .max(240)
  .regex(/^(?:[\w.-]+\/)*[\w.-]+$/)
  .refine((value) => value.split("/").every((part) => part !== "." && part !== ".."));

const id = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[a-zA-Z0-9_-]+$/);
const fields = z.object({ id, label: z.string().trim().min(1).max(120) });
const condition = z.strictObject({
  file: artifactPath,
  key: z.string().optional(),
  equals: z.json(),
});
const action = z.discriminatedUnion("kind", [
  fields
    .extend({
      kind: z.literal("create-agent"),
      provider: z.string().trim().min(1).optional(),
      profile: z.string().trim().min(1).optional(),
      model: z.string().trim().min(1).optional(),
      thinking: z.string().trim().min(1).optional(),
      access: z.enum(["write", "read-only"]),
    })
    .strict(),
  fields
    .extend({
      kind: z.literal("agent-turn"),
      agent: id,
      prompt: z.string().trim().min(1).max(40_000),
      inputs: z.array(artifactPath).max(50).optional(),
      outputs: z.array(artifactPath).max(50).optional(),
    })
    .strict(),
  fields
    .extend({
      kind: z.literal("user-input"),
      question: z.string().trim().min(1).max(6000),
      output: artifactPath,
    })
    .strict(),
]);
type Action = z.infer<typeof action>;
type Condition = z.infer<typeof condition>;

export type WorkflowNode =
  | Action
  | { kind: "parallel"; id: string; label: string; branches: WorkflowNode[][] }
  | {
      kind: "condition";
      id: string;
      label: string;
      condition: Condition;
      whenTrue: WorkflowNode[];
      otherwise: WorkflowNode[];
    }
  | {
      kind: "loop";
      id: string;
      label: string;
      maxIterations: number;
      until: Condition;
      body: WorkflowNode[];
      onLimit: WorkflowNode[];
    };

const nodeSchema: z.ZodType<WorkflowNode> = z.lazy(() =>
  z.union([
    action,
    fields
      .extend({
        kind: z.literal("parallel"),
        branches: z.array(z.array(nodeSchema).min(1)).min(2).max(6),
      })
      .strict(),
    fields
      .extend({
        kind: z.literal("condition"),
        condition,
        whenTrue: z.array(nodeSchema),
        otherwise: z.array(nodeSchema),
      })
      .strict(),
    fields
      .extend({
        kind: z.literal("loop"),
        maxIterations: z.number().int().min(1).max(100),
        until: condition,
        body: z.array(nodeSchema).min(1),
        onLimit: z.array(nodeSchema),
      })
      .strict(),
  ]),
);

export function childLists(node: WorkflowNode): WorkflowNode[][] {
  switch (node.kind) {
    case "parallel":
      return node.branches;
    case "condition":
      return [node.whenTrue, node.otherwise];
    case "loop":
      return [node.body, node.onLimit];
    default:
      return [];
  }
}

export const workflowDefinition = z
  .strictObject({ version: z.literal(1), nodes: z.array(nodeSchema) })
  .superRefine(({ nodes }, context) => {
    const visited = new Set<string>(["shared-directory"]);
    const agents = new Set<string>();
    const calls: string[] = [];
    const pending = [...nodes];
    while (pending.length) {
      const node = pending.pop()!;
      if (visited.has(node.id)) {
        context.addIssue({ code: "custom", message: "Duplicate or reserved node ID: " + node.id });
      }
      visited.add(node.id);
      if (node.kind === "create-agent") {
        agents.add(node.id);
        if (node.provider && node.profile)
          context.addIssue({
            code: "custom",
            message: node.label + " must select a provider or a profile.",
          });
      }
      if (node.kind === "agent-turn") calls.push(node.agent);
      for (const list of childLists(node)) pending.push(...list);
    }
    for (const agentId of calls)
      if (!agents.has(agentId))
        context.addIssue({ code: "custom", message: "Unknown Agent node: " + agentId });
  });

export type WorkflowDefinition = z.infer<typeof workflowDefinition>;

const opening = 'await workflow(r"""';
const closing = '""")';

export function workflowSource(definition: WorkflowDefinition): string {
  const json = JSON.stringify(definition, null, 2).replaceAll('"""', "\\u0022\\u0022\\u0022");
  return `# Paseo workflow v1\n${opening}\n${json}\n${closing}\n`;
}

export function parseWorkflowSource(source: string): WorkflowDefinition | undefined {
  const code = source
    .trim()
    .replace(/^(?:#[^\n]*\n|\s*\n)*/, "")
    .trim();
  if (!code.startsWith(opening)) return undefined;
  if (!code.endsWith(closing)) throw new Error("Close the structured workflow with " + closing);
  return workflowDefinition.parse(JSON.parse(code.slice(opening.length, -closing.length)));
}

export const executionNode = z.object({
  key: z.string(),
  nodeId: z.string(),
  label: z.string(),
  kind: z.string(),
  status: z.enum(["waiting", "queued", "running", "done", "failed"]),
  attempt: z.number().int().optional(),
  messageId: z.string().optional(),
  turnId: z.string().optional(),
  agentId: z.string().optional(),
  question: z.string().optional(),
  answer: z.string().optional(),
  result: z.json().optional(),
  decision: z.boolean().optional(),
  iteration: z.number().int().optional(),
  error: z.string().optional(),
});
export type ExecutionNode = z.infer<typeof executionNode>;
