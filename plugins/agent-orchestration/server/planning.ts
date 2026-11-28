import {
  maxParallel,
  maxTasks,
  plan,
  result,
  type Mode,
  type Result,
  type Task,
} from "../shared/contracts.js";

export function planningPrompt(mode: Mode, request: string) {
  const common = [
    "Plan the user's task for Paseo. Read the project for context if needed. Do not modify files or execute the task.",
    "Reply only with JSON using this shape:",
    '{"phases":[{"name":"Implement","tasks":[{"id":"parser","prompt":"Instructions for the parser agent"}]}]}',
    "Use 1 to 4 ordered phases, up to 6 tasks per phase and up to 18 in total. Each ID must be unique, lowercase, and at most 24 characters, using letters, digits and hyphens.",
    "Tasks in one phase run concurrently in the same checkout. Assign nonoverlapping edit scopes and use a later phase for any dependent work.",
  ];
  const instructions =
    mode === "swarm"
      ? "Each phase must have a tasks list. Assign distinct worker roles. Workers can talk on a shared board. If there are changes to verify, add a later phase with an independent verifier."
      : [
          'For runtime fan-out, a later phase may use {"name":"Review","each":{"from":"discover","prompt":"Review the supplied item"}} instead of tasks.',
          'The "from" ID must belong to a regular task in an earlier phase. In that source task’s prompt, require it to produce an items array with up to 6 individual entries. The runner supplies each item to its worker separately.',
        ].join(" ");
  return [...common, instructions, "<user-task>", request, "</user-task>"].join("\n");
}

export function readJson(text: string): unknown {
  const fenced = /^\s*```(?:json)?\s*([\s\S]+?)\s*```\s*$/i.exec(text);
  return JSON.parse(fenced?.[1] ?? text);
}

export function readWorkflowSource(text: string) {
  const opening = [...text.matchAll(/^ {0,3}(`{3,})(?:python|py)[ \t]*\r?\n/gim)].at(-1);
  if (!opening) return undefined;
  const body = text.slice(opening.index + opening[0].length);
  const closing = new RegExp(
    "\\r?\\n {0,3}`{" + opening[1].length + ",}[ \\t]*(?=\\r?$)",
    "m",
  ).exec(body);
  return closing ? body.slice(0, closing.index) : undefined;
}

export function readPlan(text: string, mode: Mode) {
  let parsed: unknown;
  try {
    parsed = readJson(text);
  } catch {
    throw new Error("The planner did not return JSON. Open its conversation to see the reply.");
  }
  const validated = plan.safeParse(parsed);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    throw new Error(`Invalid plan at ${issue.path.join(".") || "root"}: ${issue.message}`);
  }
  const seen = new Set<string>();
  const phaseNames = new Set<string>();
  let total = 0;
  for (const phase of validated.data.phases) {
    if (phaseNames.has(phase.name)) throw new Error(`Duplicate phase name: ${phase.name}.`);
    phaseNames.add(phase.name);
    if (Boolean(phase.tasks) === Boolean(phase.each)) {
      throw new Error(`Phase “${phase.name}” must use either tasks or fan-out.`);
    }
    if (phase.each) {
      if (mode !== "workflow" || !seen.has(phase.each.from)) {
        throw new Error(
          `Phase “${phase.name}” must fan out from a workflow task in an earlier phase.`,
        );
      }
      total += maxParallel;
    }
    for (const { id } of phase.tasks ?? []) {
      if (seen.has(id)) throw new Error(`Duplicate task ID: ${id}.`);
      seen.add(id);
      total++;
    }
  }
  if (total > maxTasks) throw new Error(`A plan can launch at most ${maxTasks} workers.`);
  return validated.data;
}

export function readResult(text: string): Result {
  try {
    return result.parse(readJson(text));
  } catch {
    return { summary: text.trim().slice(0, 6000) };
  }
}

export interface Assignment {
  id: string;
  prompt: string;
  item?: string;
}

export function expandAssignments(
  phase: { tasks?: Task[]; each?: { from: string; prompt: string } },
  previous: ReadonlyMap<string, Result>,
): Assignment[] {
  if (phase.tasks) return phase.tasks;
  if (!phase.each) throw new Error("This phase has no tasks.");
  const { from, prompt } = phase.each;
  const items = previous.get(from)?.items;
  if (!items) throw new Error(`Task “${from}” did not return a valid items array.`);
  return items.map((item, index) => ({ id: `${from}[${index + 1}]`, prompt, item }));
}
