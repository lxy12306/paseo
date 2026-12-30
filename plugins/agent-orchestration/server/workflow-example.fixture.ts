import { readFileSync } from "node:fs";
import path from "node:path";
import { workflowDefinition } from "../shared/workflow-definition.js";

export function workflowExample() {
  const source = readFileSync(
    path.resolve(import.meta.dirname, "../../../skills/paseo-workflow/SKILL.md"),
    "utf8",
  );
  const example = /```json\s*([\s\S]*?)```/.exec(source);
  if (!example) throw new Error("Missing workflow_propose example");
  const { task, definition } = JSON.parse(example[1]);
  return { task: String(task), definition: workflowDefinition.parse(definition) };
}
