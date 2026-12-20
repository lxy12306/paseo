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
const approvalField = z
  .strictObject({
    key: id.refine((key) => !["__proto__", "constructor", "prototype"].includes(key)),
    label: fields.shape.label,
    type: z.enum(["text", "number", "choice", "boolean"]),
    required: z.boolean().optional(),
    options: z.array(z.string().trim().min(1).max(240)).min(2).max(50).optional(),
  })
  .refine(
    (field) =>
      field.type === "choice"
        ? field.options && new Set(field.options).size === field.options.length
        : !field.options,
    "Only choice fields take options. Provide at least two distinct choices.",
  );
export type ApprovalField = z.infer<typeof approvalField>;
const question = z.string().trim().min(1).max(6000);
const reviewFiles = z
  .array(
    artifactPath.refine(
      (name) => name !== "__proto__",
      "Rename the review file __proto__ before using it.",
    ),
  )
  .max(20)
  .optional();
const condition = z.strictObject({
  file: artifactPath,
  key: z.string().optional(),
  equals: z.json(),
});
const action = z.discriminatedUnion("kind", [
  fields
    .extend({ kind: z.literal("end"), cleanupSharedDirectory: z.boolean().optional() })
    .strict(),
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
      question,
      inputs: reviewFiles,
      output: artifactPath,
    })
    .strict(),
  fields
    .extend({
      kind: z.literal("approval"),
      question,
      inputs: reviewFiles,
      fields: z.array(approvalField).max(30).optional(),
      onReject: z.enum(["stop", "continue"]).optional(),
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

export function findWorkflowNode(nodes: WorkflowNode[], nodeId: string): WorkflowNode | undefined {
  for (const node of nodes) {
    if (node.id === nodeId) return node;
    for (const children of childLists(node)) {
      const found = findWorkflowNode(children, nodeId);
      if (found) return found;
    }
  }
}

export function overlaps(left: string, right: string) {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

interface BranchFile {
  path: string;
  review: boolean;
  writes: boolean;
}

function branchFiles(nodes: WorkflowNode[]): BranchFile[] {
  return nodes.flatMap((node): BranchFile[] => {
    if (node.kind === "approval" || node.kind === "user-input")
      return [
        {
          path: node.output,
          review: node.kind === "approval" || Boolean(node.inputs?.length),
          writes: true,
        },
        ...(node.inputs ?? []).map((path) => ({ path, review: true, writes: false })),
      ];
    if (node.kind === "agent-turn")
      return (node.outputs ?? []).map((path) => ({ path, review: false, writes: true }));
    return childLists(node).flatMap(branchFiles);
  });
}

export function checkParallelWrite(siblings: WorkflowNode[], path: string, extraOutputs: string[]) {
  if (
    extraOutputs.some((name) => overlaps(name, path)) ||
    branchFiles(siblings).some((file) => overlaps(file.path, path))
  )
    throw new Error("Cannot overwrite a parallel branch's workflow artifact: " + path);
}

function parallelConflict(branches: WorkflowNode[][], includeOutputs = false) {
  const previous: BranchFile[] = [];
  for (const branch of branches) {
    const files = branchFiles(branch);
    for (const file of files) {
      if (
        previous.some(
          (other) =>
            (file.review || other.review || includeOutputs) &&
            (file.writes || other.writes) &&
            overlaps(file.path, other.path),
        )
      )
        return file.path;
    }
    previous.push(...files);
  }
}

// Keep older definitions readable, but check ownership before any branch can write.
export function checkParallelOutputs(nodes: WorkflowNode[]) {
  for (const node of nodes) {
    if (node.kind === "parallel") {
      const path = parallelConflict(node.branches, true);
      if (path) throw new Error(node.label + " has conflicting parallel outputs: " + path);
    }
    for (const children of childLists(node)) checkParallelOutputs(children);
  }
}

function reviewConflict(node: WorkflowNode) {
  if (node.kind === "parallel") {
    const path = parallelConflict(node.branches);
    if (path) return node.label + " has conflicting parallel review paths: " + path;
  }
  if (node.kind !== "approval" && node.kind !== "user-input") return;
  if (node.inputs?.some((input) => overlaps(input, node.output)))
    return node.label + " would overwrite a review file.";
  if (node.kind === "approval") {
    const keys = (node.fields ?? []).map((field) => field.key);
    if (new Set(keys).size !== keys.length) return node.label + " has duplicate field keys.";
  }
}

export const workflowDefinition = z
  .strictObject({
    version: z.literal(1),
    nodes: z.array(nodeSchema),
    autoOptimize: z.boolean().optional(),
  })
  .superRefine(({ nodes }, context) => {
    const visited = new Set<string>(["shared-directory"]);
    const agents = new Set<string>();
    const calls: string[] = [];
    const pending = [...nodes];
    while (pending.length) {
      const node = pending.pop()!;
      if (node.kind === "end" && node !== nodes.at(-1)) {
        context.addIssue({
          code: "custom",
          params: { rule: "endPlacement" },
          message: "End must be the last top-level node.",
        });
      }
      if (visited.has(node.id)) {
        context.addIssue({ code: "custom", message: "Duplicate or reserved node ID: " + node.id });
      }
      visited.add(node.id);
      const conflict = reviewConflict(node);
      if (conflict) context.addIssue({ code: "custom", message: conflict });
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
  outputBaseline: z.record(artifactPath, z.string()).optional(),
  extraOutputs: z.array(artifactPath).optional(),
  messageId: z.string().optional(),
  turnId: z.string().optional(),
  stoppedTurnId: z.string().optional(),
  agentId: z.string().optional(),
  question: z.string().optional(),
  answer: z.string().optional(),
  result: z.json().optional(),
  decision: z.boolean().optional(),
  iteration: z.number().int().optional(),
  error: z.string().optional(),
  failedAt: z.number().optional(),
});
export type ExecutionNode = z.infer<typeof executionNode>;
