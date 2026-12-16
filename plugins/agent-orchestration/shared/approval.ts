import { z } from "zod";
import { childLists, type ApprovalField, type WorkflowNode } from "./workflow-definition.js";

export type ApprovalNode = Extract<WorkflowNode, { kind: "approval" }>;
export type InputNode = Extract<WorkflowNode, { kind: "approval" | "user-input" }>;
const decision = z.strictObject({
  approved: z.boolean(),
  values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  comment: z.string().trim().max(6000).optional(),
});
export type ApprovalDecision = z.infer<typeof decision>;

export const answerLimit = 100_000;
type LegacyInput = Extract<InputNode, { kind: "user-input" }>;
type Gate = Extract<WorkflowNode, { kind: "condition" | "loop" }>;

function* walk(
  nodes: WorkflowNode[],
  enclosing?: Gate,
): Generator<{ node: WorkflowNode; next?: WorkflowNode }> {
  for (const [index, node] of nodes.entries()) {
    yield { node, next: nodes[index + 1] ?? enclosing };
    for (const list of childLists(node))
      yield* walk(list, node.kind === "loop" && list === node.body ? node : undefined);
  }
}

function references(node: WorkflowNode, output: string) {
  const matches = (path: string) => path.toLowerCase() === output.toLowerCase();
  if ("inputs" in node && node.inputs?.some(matches)) return true;
  if ("output" in node && matches(node.output)) return true;
  if (node.kind === "agent-turn") return node.outputs?.some(matches);
  if (node.kind === "condition") return matches(node.condition.file);
  if (node.kind === "loop") return matches(node.until.file);
  return false;
}

// Only infer a format from a unique, immediate condition or the until test of
// the enclosing loop. A filename alone cannot identify the producer or reader.
function legacyRoute(nodes: WorkflowNode[], input: LegacyInput) {
  const entries = [...walk(nodes)];
  const location = entries.find(({ node }) => node.id === input.id && node.kind === "user-input");
  if (!location) return "unsafe";
  const consumers = entries.filter(
    ({ node }) => node.id !== input.id && references(node, input.output),
  );
  if (!consumers.length) return "free";
  const gate = location.next;
  if (
    consumers.length !== 1 ||
    consumers[0].node !== gate ||
    (gate.kind !== "condition" && gate.kind !== "loop")
  )
    return "unsafe";
  const test = gate.kind === "loop" ? gate.until : gate.condition;
  if (test.file !== input.output) return "unsafe";
  const route = { id: gate.id, equals: test.equals === true || test.equals === "yes" };
  if (test.key === "approved" && typeof test.equals === "boolean")
    return { ...route, confirm: '{"approved":true}', reject: '{"approved":false}' };
  if (test.key !== undefined) return "unsafe";
  if (typeof test.equals === "boolean") return { ...route, confirm: "true", reject: "false" };
  if (test.equals === "yes" || test.equals === "no")
    return { ...route, confirm: "yes", reject: "no" };
  return "unsafe";
}

export function legacyDecision(nodes: WorkflowNode[], input: LegacyInput) {
  const route = legacyRoute(nodes, input);
  if (typeof route !== "string") return { confirm: route.confirm, reject: route.reject };
}

export function convertInput(nodes: WorkflowNode[], input: LegacyInput) {
  const route = legacyRoute(nodes, input);
  if (route === "unsafe") return;
  const condition =
    route === "free" ? undefined : { file: input.output, key: "approved", equals: route.equals };
  function convert(node: WorkflowNode): WorkflowNode {
    if (node.id === input.id)
      return { ...input, kind: "approval", onReject: condition ? "continue" : "stop" };
    const update = typeof route === "object" && node.id === route.id ? condition : undefined;
    switch (node.kind) {
      case "parallel":
        return { ...node, branches: node.branches.map((branch) => branch.map(convert)) };
      case "condition":
        return {
          ...node,
          condition: update ?? node.condition,
          whenTrue: node.whenTrue.map(convert),
          otherwise: node.otherwise.map(convert),
        };
      case "loop":
        return {
          ...node,
          until: update ?? node.until,
          body: node.body.map(convert),
          onLimit: node.onLimit.map(convert),
        };
      default:
        return node;
    }
  }
  return nodes.map(convert);
}

// Compare decimal digits and scale so ordinary decimals such as 0.1 are
// accepted, but a value that would silently round or underflow is rejected.
function decimal(value: string) {
  const match = /^([+-]?)(\d*\.?\d*)(?:e([+-]?\d+))?$/i.exec(value);
  if (!match || !/\d/.test(match[2])) return;
  const [whole, fraction = ""] = match[2].split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  const significant = digits.replace(/0+$/, "");
  const scale = Number(match[3] ?? 0) - fraction.length + digits.length - significant.length;
  return (match[1] === "-" ? "-" : "") + significant + "e" + scale;
}

export function approvalNumber(raw: string) {
  const value = Number(raw);
  const original = decimal(raw.trim());
  return original && original === decimal(String(value)) ? value : NaN;
}

export function fieldValid(field: ApprovalField, value: unknown) {
  if (value === undefined) return field.required === false;
  switch (field.type) {
    case "text":
      return typeof value === "string" && Boolean(value.trim()) && value.length <= 20_000;
    case "number":
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        (!Number.isInteger(value) || Number.isSafeInteger(value))
      );
    case "choice":
      return typeof value === "string" && field.options?.includes(value);
    case "boolean":
      return typeof value === "boolean";
  }
}

export function parseDecision(node: ApprovalNode, answer: string): ApprovalDecision {
  if (answer.length > answerLimit) throw new Error("Approval response is too long.");
  const result = decision.parse(JSON.parse(answer));
  const fields = node.fields ?? [];
  if (
    Object.keys(result.values).some((key) => !result.approved || !fields.some((f) => f.key === key))
  )
    throw new Error("Unexpected approval field.");
  if (result.approved) {
    for (const field of fields) {
      const value = Object.hasOwn(result.values, field.key) ? result.values[field.key] : undefined;
      if (!fieldValid(field, value)) throw new Error("Check the field: " + field.label);
    }
  }
  return result;
}
