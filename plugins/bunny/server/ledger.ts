import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  assignment,
  bunnyView,
  relativePath,
  space,
  type Assignment,
  isOpen,
  type BunnyView,
  type Deliverable,
  type Role,
  type Segment,
  type Space,
} from "../shared/contracts.js";

interface Bucket {
  segments: Segment[];
  spaces: Space[];
  assignments: Assignment[];
  deliverables: Deliverable[];
  spaceRequests?: Record<string, string>;
}

interface AssignmentSource {
  agentId?: string;
  attempt?: number;
}

interface Root {
  version: 1;
  workspaces: Record<string, Bucket>;
}

export class ContextConflictError extends Error {
  constructor(
    readonly revision: number,
    readonly context: string,
  ) {
    super(
      `SPACE_CONTEXT_CONFLICT revision=${revision}\n${
        context.length > 4000
          ? `${context.slice(0, 4000)}\n…[truncated, read the brief again]`
          : context
      }`,
    );
    this.name = "ContextConflictError";
  }
}

function emptyBucket(): Bucket {
  return { segments: [], spaces: [], assignments: [], deliverables: [] };
}

function matchesSource(current: Assignment, source?: AssignmentSource) {
  if (!source) return true;
  if (source.attempt !== undefined && (current.attempt ?? 0) !== source.attempt) return false;
  if (source.agentId && current.agentId && current.agentId !== source.agentId) return false;
  return true;
}

function changedSince(current: Assignment, expected: Assignment) {
  return (
    current.status !== expected.status ||
    current.turnId !== expected.turnId ||
    current.updatedAt !== expected.updatedAt ||
    current.agentId !== expected.agentId
  );
}

function now() {
  return new Date().toISOString();
}

function id(prefix: string) {
  return `${prefix}_${randomUUID()}`;
}

export class Ledger {
  private root: Root | null = null;
  private loading?: Promise<Root>;
  private chain: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(workspaceId: string) => void>();

  constructor(private readonly file: string) {}

  subscribeAll(listener: (workspaceId: string) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async workspaceIds() {
    const root = await this.load();
    return Object.keys(root.workspaces);
  }

  async locateSpace(spaceId: string) {
    const root = await this.load();
    for (const [workspaceId, bucket] of Object.entries(root.workspaces)) {
      const found = bucket.spaces.find((item) => item.id === spaceId);
      if (found) return { workspaceId, space: space.parse(found) };
    }
    return undefined;
  }

  async view(workspaceId: string): Promise<BunnyView> {
    const bucket = await this.readBucket(workspaceId);
    return bunnyView.parse({
      segment: bucket.segments.at(-1) ?? null,
      spaces: bucket.spaces,
      assignments: bucket.assignments,
      deliverables: bucket.deliverables,
    });
  }

  async createSpace(
    workspaceId: string,
    input: { name: string; goal: string; projects?: string[]; requestId?: string },
  ) {
    return this.mutate(workspaceId, (bucket) => {
      if (input.requestId) {
        const existingId = bucket.spaceRequests?.[input.requestId];
        const existing = existingId
          ? bucket.spaces.find((item) => item.id === existingId)
          : undefined;
        if (existing) return space.parse(existing);
      }
      const stamp = now();
      const created = space.parse({
        id: id("sp"),
        name: input.name,
        goal: input.goal,
        projects: input.projects ?? [],
        context: "",
        revision: 1,
        status: "active",
        workerProvider: null,
        workerModel: null,
        longTaskId: null,
        createdAt: stamp,
        updatedAt: stamp,
      });
      bucket.spaces.push(created);
      if (input.requestId) {
        bucket.spaceRequests = {
          ...bucket.spaceRequests,
          [input.requestId]: created.id,
        };
      }
      return created;
    });
  }

  async updateSpace(
    workspaceId: string,
    spaceId: string,
    patch: {
      name?: string;
      goal?: string;
      projects?: string[];
      status?: Space["status"];
    },
  ) {
    return this.mutate(workspaceId, (bucket) => {
      const current = requireSpace(bucket, spaceId);
      if (patch.name !== undefined) current.name = patch.name;
      if (patch.goal !== undefined) current.goal = patch.goal;
      if (patch.projects !== undefined) current.projects = [...patch.projects];
      if (patch.status !== undefined) current.status = patch.status;
      current.updatedAt = now();
      return space.parse(current);
    });
  }

  async setLongTask(workspaceId: string, spaceId: string, assignmentId: string | null) {
    return this.mutate(workspaceId, (bucket) => {
      const current = requireSpace(bucket, spaceId);
      if (assignmentId !== null) {
        const task = bucket.assignments.find(
          (item) => item.id === assignmentId && item.spaceId === spaceId,
        );
        if (!task) throw new Error("Unknown assignment in this space.");
      }
      current.longTaskId = assignmentId;
      current.updatedAt = now();
      return space.parse(current);
    });
  }

  async cleanup(workspaceId: string, input: { spaceId?: string; cutoff: string }) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId] ?? emptyBucket();
      if (input.spaceId) requireSpace(bucket, input.spaceId);
      const cutoff = Date.parse(input.cutoff);
      if (Number.isNaN(cutoff)) throw new Error("Invalid cleanup cutoff.");
      const longTasks = new Set(
        bucket.spaces
          .map((item) => item.longTaskId)
          .filter((item): item is string => typeof item === "string"),
      );
      const removed = bucket.assignments.filter(
        (item) =>
          (!input.spaceId || item.spaceId === input.spaceId) &&
          !isOpen(item) &&
          !longTasks.has(item.id) &&
          Date.parse(item.createdAt) < cutoff,
      );
      if (!removed.length)
        return { removedAssignmentIds: [], removedDeliverableIds: [], removedCount: 0 };
      const ids = new Set(removed.map((item) => item.id));
      const deliverables = bucket.deliverables.filter((item) => ids.has(item.assignmentId));
      const next = structuredClone(bucket);
      next.assignments = bucket.assignments.filter((item) => !ids.has(item.id));
      next.deliverables = bucket.deliverables.filter((item) => !ids.has(item.assignmentId));
      await this.commit(root, workspaceId, next);
      return {
        removedAssignmentIds: removed.map((item) => item.id),
        removedDeliverableIds: deliverables.map((item) => item.id),
        removedCount: removed.length,
      };
    });
  }

  async prepareRetry(workspaceId: string, assignmentId: string) {
    return this.mutate(workspaceId, (bucket) => {
      const current = bucket.assignments.find((item) => item.id === assignmentId);
      if (!current) throw new Error("Unknown assignment.");
      if (current.status !== "failed" && current.status !== "canceled")
        throw new Error("只有失败或已取消的任务可以重试。");
      current.status = "queued";
      current.agentId = null;
      current.turnId = null;
      current.summary = null;
      current.error = null;
      current.attempt = (current.attempt ?? 0) + 1;
      current.updatedAt = now();
      return assignment.parse(current);
    });
  }

  async writeContext(workspaceId: string, spaceId: string, revision: number, context: string) {
    return this.mutate(workspaceId, (bucket) => {
      const current = requireSpace(bucket, spaceId);
      if (current.revision !== revision)
        throw new ContextConflictError(current.revision, current.context);
      current.context = context;
      current.revision += 1;
      current.updatedAt = now();
      return space.parse(current);
    });
  }

  async setWorkerModel(
    workspaceId: string,
    spaceId: string,
    worker: { provider: string | null; model: string | null },
  ) {
    return this.mutate(workspaceId, (bucket) => {
      const current = requireSpace(bucket, spaceId);
      current.workerProvider = worker.provider;
      current.workerModel = worker.model;
      current.updatedAt = now();
      return space.parse(current);
    });
  }

  newSegment(workspaceId: string, note: string) {
    return this.addSegment(workspaceId, note, false);
  }

  ensureSegment(workspaceId: string, note: string) {
    return this.addSegment(workspaceId, note, true);
  }

  private addSegment(workspaceId: string, note: string, onlyIfEmpty: boolean) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId] ?? emptyBucket();
      const existing = bucket.segments.at(-1);
      if (onlyIfEmpty && existing) return { ...existing };
      const created: Segment = { id: id("seg"), note, startedAt: now() };
      await this.commit(root, workspaceId, { ...bucket, segments: [...bucket.segments, created] });
      return { ...created };
    });
  }

  async createAssignment(
    workspaceId: string,
    input: {
      spaceId: string;
      title: string;
      brief: string;
      role: Role;
      coordinatorAgentId: string;
    },
  ) {
    return this.mutate(workspaceId, (bucket) => {
      requireSpace(bucket, input.spaceId);
      const stamp = now();
      const created = assignment.parse({
        id: id("as"),
        spaceId: input.spaceId,
        title: input.title,
        brief: input.brief,
        role: input.role,
        status: "queued",
        agentId: null,
        coordinatorAgentId: input.coordinatorAgentId,
        provider: null,
        model: null,
        summary: null,
        error: null,
        attempt: 0,
        createdAt: stamp,
        updatedAt: stamp,
      });
      bucket.assignments.push(created);
      return created;
    });
  }

  async attachAgent(
    assignmentId: string,
    agent: { id: string; provider: string; model: string | null },
  ) {
    return this.mutateFound(assignmentId, (current) => {
      if (current.status !== "queued") throw new Error("This assignment is no longer queued.");
      current.agentId = agent.id;
      current.provider = agent.provider;
      current.model = agent.model;
      current.status = "running";
      current.error = null;
      current.updatedAt = now();
      return assignment.parse(current);
    });
  }

  async summarize(
    assignmentId: string,
    input: { summary: string; paths: string[]; callerId: string; success?: boolean },
  ) {
    return this.mutateFound(assignmentId, (current, bucket) => {
      if (input.callerId !== current.coordinatorAgentId && input.callerId !== current.agentId) {
        throw new Error("Only the chief or the assigned agent can close this task.");
      }
      const status = input.success === false ? "failed" : "succeeded";
      if (!isOpen(current) && (current.status !== status || current.summary !== input.summary)) {
        throw new Error("This assignment is already closed.");
      }
      current.summary = input.summary;
      current.status = status;
      current.error = null;
      current.updatedAt = now();
      for (const file of input.paths.map((item) => relativePath.parse(item))) {
        if (
          bucket.deliverables.some((item) => item.assignmentId === current.id && item.path === file)
        ) {
          continue;
        }
        bucket.deliverables.push({
          id: id("dl"),
          spaceId: current.spaceId,
          assignmentId: current.id,
          path: file,
          createdAt: now(),
        });
      }
      return assignment.parse(current);
    });
  }

  async resume(
    assignmentId: string,
    turnId?: string | null,
    expected?: Assignment,
    source?: AssignmentSource,
  ) {
    return this.mutateFound(
      assignmentId,
      (current) => {
        if (!matchesSource(current, source)) return;
        if (expected && changedSince(current, expected)) return;
        if (
          current.status !== "needs_summary" &&
          !(current.status === "running" && turnId && current.turnId !== turnId)
        )
          return;
        current.turnId = turnId ?? null;
        current.status = "running";
        current.updatedAt = now();
        return assignment.parse(current);
      },
      true,
    );
  }

  async finish(
    assignmentId: string,
    status: "failed" | "canceled" | "needs_summary",
    error: string | null,
    expected?: Assignment,
    turnId?: string | null,
    source?: AssignmentSource,
  ) {
    return this.mutateFound(
      assignmentId,
      (current) => {
        if (!isOpen(current)) return;
        if (!matchesSource(current, source)) return;
        // Recovery may discover a newer offline turn. Only adopt it if the
        // assignment has not changed since recovery read the original snapshot.
        if (expected && changedSince(current, expected)) return;
        if (!expected && turnId && current.turnId && turnId !== current.turnId) return;
        if (current.status === status && (!turnId || current.turnId === turnId)) return;
        if (turnId) current.turnId = turnId;
        current.status = status;
        current.error = error;
        current.updatedAt = now();
        return assignment.parse(current);
      },
      true,
    );
  }

  async openAssignments() {
    const root = await this.load();
    const open: Assignment[] = [];
    for (const bucket of Object.values(root.workspaces)) {
      for (const item of bucket.assignments) {
        if (isOpen(item)) open.push({ ...item });
      }
    }
    return open;
  }

  private async readBucket(workspaceId: string) {
    const root = await this.load();
    return root.workspaces[workspaceId] ?? emptyBucket();
  }

  private mutate<T>(workspaceId: string, change: (bucket: Bucket) => T) {
    return this.enqueue(async () => {
      const root = await this.load();
      const bucket = root.workspaces[workspaceId] ?? emptyBucket();
      const next = structuredClone(bucket);
      const result = change(next);
      await this.commit(root, workspaceId, next);
      return structuredClone(result);
    });
  }

  private mutateFound<T>(
    assignmentId: string,
    change: (assignment: Assignment, bucket: Bucket) => T,
    optional: true,
  ): Promise<T | undefined>;
  private mutateFound<T>(
    assignmentId: string,
    change: (assignment: Assignment, bucket: Bucket) => T,
  ): Promise<T>;
  private mutateFound<T>(
    assignmentId: string,
    change: (assignment: Assignment, bucket: Bucket) => T,
    optional = false,
  ) {
    return this.enqueue(async () => {
      const root = await this.load();
      for (const [workspaceId, bucket] of Object.entries(root.workspaces)) {
        const index = bucket.assignments.findIndex((item) => item.id === assignmentId);
        if (index < 0) continue;
        const next = structuredClone(bucket);
        const current = next.assignments[index];
        if (!current) throw new Error("Unknown assignment.");
        const result = change(current, next);
        if (result !== undefined) await this.commit(root, workspaceId, next);
        return result;
      }
      if (optional) return undefined;
      throw new Error("Unknown assignment.");
    });
  }

  private enqueue<T>(work: () => Promise<T>) {
    const run = this.chain.then(work, work);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private emit(workspaceId: string) {
    for (const listener of this.listeners) listener(workspaceId);
  }

  private async load() {
    if (this.root) return this.root;
    this.loading ??= this.readRoot().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private async readRoot(): Promise<Root> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as Root;
      if (parsed.version !== 1 || !parsed.workspaces)
        throw new Error("Bunny ledger is not version 1.");
      this.root = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.root = { version: 1, workspaces: {} };
    }
    return this.root;
  }

  private async commit(root: Root, workspaceId: string, bucket: Bucket) {
    // Readers must only see the last successful rename, even during a write.
    const next: Root = { ...root, workspaces: { ...root.workspaces, [workspaceId]: bucket } };
    await mkdir(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(next));
      await rename(temporary, this.file);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
    this.root = next;
    this.emit(workspaceId);
  }
}

function requireSpace(bucket: Bucket, spaceId: string) {
  const current = bucket.spaces.find((item) => item.id === spaceId);
  if (!current) throw new Error("Unknown space.");
  return current;
}
