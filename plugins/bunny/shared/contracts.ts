import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const role = z.enum(["worker", "explore", "verifier"]);
export const assignmentStatus = z.enum([
  "queued",
  "running",
  "needs_summary",
  "succeeded",
  "failed",
  "canceled",
]);
export const spaceStatus = z.enum(["active", "done"]);
export const relativePath = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(
    (value) => !value.startsWith("/") && !value.split(/[\\/]/).includes(".."),
    "Path must stay inside the workspace",
  );

export const segment = z.object({
  id: z.string(),
  note: z.string(),
  startedAt: z.string(),
});
export const space = z.object({
  id: z.string(),
  name: z.string(),
  goal: z.string(),
  projects: z.array(z.string()),
  context: z.string(),
  revision: z.number().int(),
  status: spaceStatus,
  workerProvider: z.string().nullable(),
  workerModel: z.string().nullable(),
  longTaskId: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const assignment = z.object({
  id: z.string(),
  spaceId: z.string(),
  title: z.string(),
  brief: z.string(),
  role,
  status: assignmentStatus,
  agentId: z.string().nullable(),
  turnId: z.string().nullable().optional(),
  coordinatorAgentId: z.string(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  attempt: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const deliverable = z.object({
  id: z.string(),
  spaceId: z.string(),
  assignmentId: z.string(),
  path: relativePath,
  createdAt: z.string(),
});
export const bunnyView = z.object({
  segment: segment.nullable(),
  spaces: z.array(space),
  assignments: z.array(assignment),
  deliverables: z.array(deliverable),
});
export const fleetWorkspace = bunnyView.extend({
  id: z.string(),
  name: z.string(),
  directory: z.string().nullable(),
});
export const fleetView = z.object({
  workspaces: z.array(fleetWorkspace),
});

export type Role = z.infer<typeof role>;
export type AssignmentStatus = z.infer<typeof assignmentStatus>;
export const assignmentResult = assignment.pick({
  title: true,
  status: true,
  summary: true,
  error: true,
});
export type AssignmentResult = z.infer<typeof assignmentResult>;
export function isBunnyChild(agent: {
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
}) {
  return Boolean(agent.metadata?.["bunny.assignment"] || agent.labels?.["bunny/role"]);
}
export function isOpen(task: Assignment) {
  return task.status === "queued" || task.status === "running" || task.status === "needs_summary";
}
export type Space = z.infer<typeof space>;
export type Assignment = z.infer<typeof assignment>;
export type Deliverable = z.infer<typeof deliverable>;
export type BunnyView = z.infer<typeof bunnyView>;
export type FleetView = z.infer<typeof fleetView>;
export type FleetWorkspace = z.infer<typeof fleetWorkspace>;
export type Segment = z.infer<typeof segment>;

const workspaceId = z.string().min(1);
const spaceId = z.string().min(1);
const name = z.string().trim().min(1).max(80);
const goal = z.string().trim().min(1).max(2000);
const projects = z.array(z.string().trim().min(1).max(200)).max(20);
const context = z.string().max(100_000);

const bunnyEvent = z.discriminatedUnion("type", [
  fleetView.extend({ type: z.literal("snapshot") }),
  z.object({ type: z.literal("workspace"), workspace: fleetWorkspace }),
  z.object({ type: z.literal("remove"), id: workspaceId }),
]);
export type BunnyEvent = z.infer<typeof bunnyEvent>;

export function applyBunnyEvent(previous: FleetView | null, event: BunnyEvent): FleetView {
  if (event.type === "snapshot") return { workspaces: event.workspaces };
  const workspaces = previous?.workspaces.slice() ?? [];
  if (event.type === "remove")
    return { workspaces: workspaces.filter((item) => item.id !== event.id) };
  const index = workspaces.findIndex((item) => item.id === event.workspace.id);
  if (index >= 0) workspaces[index] = event.workspace;
  else workspaces.push(event.workspace);
  if (index < 0 || previous?.workspaces[index].name !== event.workspace.name)
    workspaces.sort((a, b) => a.name.localeCompare(b.name));
  return { workspaces };
}

export const watchBunny = defineSubscription({
  name: "bunny.watch",
  input: z.object({ attempt: z.number().int().nonnegative().optional() }),
  event: bunnyEvent,
});
export const enableBunny = defineRpc({
  name: "bunny.enable",
  input: z.object({ agentId: z.string().min(1), enabled: z.boolean() }),
  output: z.object({
    enabled: z.boolean(),
    reloaded: z.boolean(),
    needsReopen: z.boolean().optional(),
  }),
});
const workspaceWorktree = z.strictObject({
  workspaceId: z.string().min(1),
  action: z.enum(["branch-off", "checkout"]).optional(),
  refName: z.string().trim().min(1).max(255).optional(),
  branchName: z.string().trim().min(1).max(255).optional(),
  worktreeSlug: z.string().trim().min(1).max(255).optional(),
});
const workspaceOptions = z.strictObject({
  title: z.string().trim().min(1).max(120),
  directory: z.string().trim().min(1).max(4096).optional(),
  worktree: workspaceWorktree.optional(),
});
export const workspaceRequest = workspaceOptions.extend({
  requestId: z.string().trim().min(1).max(128),
});
const createdWorkspace = z.object({
  workspaceId,
  name: z.string(),
  directory: z.string().nullable(),
});
export type CreatedWorkspace = z.infer<typeof createdWorkspace>;
export type WorkspaceOptions = z.infer<typeof workspaceOptions>;
export type WorkspaceWorktreeOptions = z.infer<typeof workspaceWorktree>;
export const createWorkspace = defineRpc({
  name: "bunny.workspace.create",
  input: workspaceRequest.extend({
    agentId: z.string().min(1),
  }),
  output: createdWorkspace,
});
export const createSpace = defineRpc({
  name: "bunny.space.create",
  input: z.object({
    workspaceId,
    name,
    goal,
    projects: projects.optional(),
    requestId: z.string().trim().min(1).max(128).optional(),
  }),
  output: space,
});
export const updateSpace = defineRpc({
  name: "bunny.space.update",
  input: z.object({
    workspaceId,
    spaceId,
    name: name.optional(),
    goal: goal.optional(),
    projects: projects.optional(),
    status: spaceStatus.optional(),
  }),
  output: space,
});
export const writeContext = defineRpc({
  name: "bunny.space.context",
  input: z.object({
    workspaceId,
    spaceId,
    revision: z.number().int(),
    context,
  }),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("saved"), revision: z.number().int() }),
    z.object({ status: z.literal("conflict"), revision: z.number().int(), context: z.string() }),
  ]),
});
export const createAssignment = defineRpc({
  name: "bunny.assignment.create",
  input: z.object({
    workspaceId,
    agentId: z.string().min(1),
    spaceId,
    title: z.string().trim().min(1).max(120),
    brief: z.string().trim().min(1).max(8000),
    role: role.optional(),
  }),
  output: assignment,
});
export const setLongTask = defineRpc({
  name: "bunny.space.long_task",
  input: z.object({
    workspaceId,
    spaceId,
    assignmentId: z.string().min(1).nullable(),
  }),
  output: space,
});
export const cleanupAssignments = defineRpc({
  name: "bunny.assignment.cleanup",
  input: z.object({
    workspaceId,
    spaceId: spaceId.optional(),
    agentId: z.string().min(1),
  }),
  output: z.object({
    removedAssignmentIds: z.array(z.string()),
    removedDeliverableIds: z.array(z.string()),
    removedCount: z.number().int().nonnegative(),
  }),
});
export const retryAssignment = defineRpc({
  name: "bunny.assignment.retry",
  input: z.object({
    workspaceId,
    agentId: z.string().min(1),
    assignmentId: z.string().min(1),
  }),
  output: assignment,
});
export const newSegment = defineRpc({
  name: "bunny.segment",
  input: z.object({
    workspaceId,
    agentId: z.string().min(1),
    note: z.string().trim().max(500).optional(),
  }),
  output: segment,
});
