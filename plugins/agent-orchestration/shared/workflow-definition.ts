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
  requiredText: z.array(z.string().trim().min(1).max(240)).min(1).max(20).optional(),
});
const agentTargetFields = {
  provider: z.string().trim().min(1).optional(),
  profile: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  thinking: z.string().trim().min(1).optional(),
};
const agentTarget = z
  .strictObject(agentTargetFields)
  .refine((target) => !(target.provider && target.profile), {
    message: "Select a provider or a profile.",
  });
export type AgentTarget = z.infer<typeof agentTarget>;
// Runtime snapshots may record both the selected profile and its resolved
// provider. Keep the input choice mutually exclusive without rejecting stored
// execution records when a profile resolves to a provider.
const runtimeAgentTarget = z.strictObject(agentTargetFields);

const verificationEnvironment = z
  .strictObject({
    host: z.enum(["daemon", "isolated"]).optional(),
    workdir: z.string().trim().min(1).optional(),
    toolchain: z.string().trim().min(1).optional(),
    compileSource: z.enum(["workspace", "host", "local"]).optional(),
  })
  .optional();
export type VerificationEnvironment = z.infer<typeof verificationEnvironment>;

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
      backup: agentTarget.optional(),
      access: z.enum(["write", "read-only"]),
    })
    .strict(),
  fields
    .extend({
      kind: z.literal("agent-turn"),
      outcome: z.literal("blocked").optional(),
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
      maxIterations: number | "unlimited";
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
        maxIterations: z.union([z.number().int().min(1).max(100), z.literal("unlimited")]),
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
      return node.maxIterations === "unlimited" ? [node.body] : [node.body, node.onLimit];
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

// Only the final action of a selected branch may decide the delivery outcome.
// Parallel branches and loop iterations can still be followed by other work.
function terminalTurns(nodes: WorkflowNode[]): WorkflowNode[] {
  const last = nodes.at(-1);
  if (!last) return [];
  if (last.kind === "end") return terminalTurns(nodes.slice(0, -1));
  if (last.kind === "condition")
    return [...terminalTurns(last.whenTrue), ...terminalTurns(last.otherwise)];
  return [last];
}

export const workflowDefinition = z
  .strictObject({
    version: z.literal(1),
    nodes: z.array(nodeSchema),
    autoOptimize: z.boolean().optional(),
    environment: verificationEnvironment,
  })
  .superRefine(({ nodes }, context) => {
    const terminals = new Set(terminalTurns(nodes));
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
      if (node.kind === "loop" && node.maxIterations === "unlimited") {
        if (
          node.onLimit.length ||
          !node.body.some(
            (step) =>
              step.kind === "approval" ||
              step.kind === "user-input" ||
              step.kind === "agent-turn" ||
              (step.kind === "loop" && step.maxIterations === "unlimited"),
          )
        )
          context.addIssue({
            code: "custom",
            message:
              "An unlimited loop needs an unconditional Agent turn, input or unlimited loop and an empty limit branch.",
          });
      }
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
      if (node.kind === "agent-turn") {
        if (node.outcome && !terminals.has(node)) {
          context.addIssue({
            code: "custom",
            message: "A blocked outcome must be the last action in a terminal branch.",
          });
        }
        calls.push(node.agent);
      }
      for (const list of childLists(node)) pending.push(...list);
    }
    for (const agentId of calls)
      if (!agents.has(agentId))
        context.addIssue({ code: "custom", message: "Unknown Agent node: " + agentId });
  });

export type WorkflowDefinition = z.infer<typeof workflowDefinition>;

const sourceHeader = "# Paseo workflow v1\n";
const opening = 'await workflow(r"""';
const closing = '""")';

export function workflowSource(definition: WorkflowDefinition): string {
  const json = JSON.stringify(definition, null, 2).replaceAll('"""', "\\u0022\\u0022\\u0022");
  return `${sourceHeader}${opening}\n${json}\n${closing}\n`;
}

function parseStructuredSource(source: string) {
  const trimmed = source.trim();
  const code = trimmed.replace(/^(?:#[^\n]*\n|\s*\n)*/, "").trimStart();
  if (!code.startsWith(opening)) return undefined;
  if (!code.endsWith(closing)) throw new Error("Close the structured workflow with " + closing);
  const start =
    source.length - source.trimStart().length + trimmed.length - code.length + opening.length;
  const body = code.slice(opening.length, -closing.length);
  return { start, body, definition: workflowDefinition.parse(JSON.parse(body)) };
}

export function parseWorkflowSource(source: string): WorkflowDefinition | undefined {
  return parseStructuredSource(source)?.definition;
}

// The body is already valid JSON. Locate the source token without reserializing
// user fields, comments, or their original escape sequences.
function formatVersionToken(tokens: RegExpMatchArray[], version: number) {
  let depth = 0;
  let previous = "";
  let value: RegExpMatchArray | undefined;
  for (const [index, entry] of tokens.entries()) {
    const [token] = entry;
    if (
      depth === 1 &&
      (previous === "{" || previous === ",") &&
      token.startsWith('"') &&
      JSON.parse(token) === "version"
    ) {
      const candidate = tokens[index + 2];
      if (value || tokens[index + 1]?.[0] !== ":" || Number(candidate?.[0]) !== version)
        return undefined;
      value = candidate;
    }
    if (token === "{" || token === "[") depth++;
    if (token === "}" || token === "]") depth--;
    previous = token;
  }
  return value;
}

export function normalizeWorkflowPublicationText(text: string) {
  return text.normalize("NFC").replace(/\r\n/g, "\n");
}

export function workflowSourceForPublicationScan(source: string) {
  const parsed = parseStructuredSource(source);
  if (!parsed)
    return {
      text: normalizeWorkflowPublicationText(source),
      definition: undefined,
      strings: [],
      numberTokens: [],
      literalRanges: [],
    };
  const body = parsed.body;
  const tokens = [...body.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}[\]:,]|[^\s{}[\]:,"]+/g)];
  // Inspect every authored string token, including values discarded when parsing the object.
  const strings = tokens.flatMap(([token]) =>
    token.startsWith('"') ? [JSON.parse(token) as string] : [],
  );
  const formatToken = formatVersionToken(tokens, parsed.definition.version);
  const numbers = tokens.filter(([token]) => /^-?\d/.test(token));
  const numberTokens = numbers.filter((entry) => entry !== formatToken).map(([value]) => value);
  if (!formatToken)
    return {
      text: normalizeWorkflowPublicationText(source),
      definition: parsed.definition,
      strings,
      numberTokens,
      literalRanges: [],
    };

  // Keep complete input text searchable, exempting only containment inside a
  // confirmed literal. Normalize the intervening text while recording offsets.
  const ranges = [];
  for (const header of source
    .slice(0, parsed.start)
    .matchAll(/^[ \t]*# Paseo workflow v1(?=\r?$)/gm))
    ranges.push({ start: header.index + header[0].length - 1, length: 1 });
  for (const entry of numbers) {
    if (entry.index === undefined)
      return {
        text: normalizeWorkflowPublicationText(source),
        definition: parsed.definition,
        strings,
        numberTokens,
        literalRanges: [],
      };
    ranges.push({ start: parsed.start + entry.index, length: entry[0].length });
  }
  let text = "";
  let offset = 0;
  const literalRanges: { start: number; end: number }[] = [];
  for (const { start, length } of ranges) {
    text += normalizeWorkflowPublicationText(source.slice(offset, start));
    const normalizedStart = text.length;
    offset = start + length;
    text += source.slice(start, offset);
    literalRanges.push({ start: normalizedStart, end: text.length });
  }
  text += normalizeWorkflowPublicationText(source.slice(offset));
  return { text, definition: parsed.definition, strings, numberTokens, literalRanges };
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
  interrupted: z.literal(true).optional(),
  backupAgentId: z.string().optional(),
  activeTarget: z.enum(["primary", "backup"]).optional(),
  activeConfig: runtimeAgentTarget.optional(),
  creationAttempt: z
    .object({
      idempotencyKey: z.string().min(1).max(512),
      workspaceKey: z.string().min(1).max(512).optional(),
      role: z.string().min(1).optional(),
      memberKey: z.string().min(1).optional(),
      generation: z.number().int().positive().optional(),
      provider: z.string().min(1).optional(),
      model: z.string().min(1).optional(),
      thinking: z.string().min(1).optional(),
      readOnly: z.boolean().optional(),
    })
    .optional(),
  switchReason: z.string().optional(),
  switches: z
    .array(
      z.object({
        at: z.number(),
        reason: z.string().min(1),
        role: z.enum(["primary", "backup"]),
        agentId: z.string().optional(),
        provider: z.string().optional(),
        profile: z.string().optional(),
        model: z.string().optional(),
        thinking: z.string().optional(),
      }),
    )
    .optional(),
  reconcile: z
    .object({
      kind: z.enum(["turn", "approval", "commit", "push"]),
      status: z.enum(["checking", "resolved", "unknown"]),
      message: z.string().min(1),
      at: z.number(),
    })
    .optional(),
  close: z
    .object({
      status: z.enum(["closed", "failed", "unknown"]),
      message: z.string().min(1).optional(),
      at: z.number(),
    })
    .optional(),
});
export type ExecutionNode = z.infer<typeof executionNode>;
