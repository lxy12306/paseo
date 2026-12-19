import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextConflictError, Ledger } from "./ledger.js";

const directories: string[] = [];

async function createLedger() {
  const directory = await mkdtemp(path.join(tmpdir(), "bunny-"));
  directories.push(directory);
  return new Ledger(path.join(directory, "ledger.json"));
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("Bunny ledger", () => {
  it("waits for a real report, allows a follow-up, and ignores events after success", async () => {
    const ledger = await createLedger();
    const space = await ledger.createSpace("ws", { name: "Docs", goal: "Publish" });
    const task = await ledger.createAssignment("ws", {
      spaceId: space.id,
      title: "Edit",
      brief: "Update",
      role: "worker",
      coordinatorAgentId: "chief",
    });
    await ledger.attachAgent(task.id, { id: "child", provider: "codex", model: "sample" });
    const events: string[] = [];
    ledger.subscribeAll((workspace) => events.push(workspace));
    await ledger.finish(task.id, "needs_summary", null);
    expect((await ledger.view("ws")).assignments[0]).toMatchObject({
      status: "needs_summary",
      summary: null,
    });
    await ledger.resume(task.id);
    expect((await ledger.view("ws")).assignments[0].status).toBe("running");
    await ledger.finish(task.id, "needs_summary", null);
    await ledger.summarize(task.id, { callerId: "chief", summary: "Checked", paths: [] });
    await ledger.finish(task.id, "needs_summary", null);
    await ledger.finish(task.id, "canceled", "late");
    await ledger.resume(task.id);
    expect((await ledger.view("ws")).assignments[0]).toMatchObject({
      status: "succeeded",
      summary: "Checked",
    });
    expect(events).toEqual(["ws", "ws", "ws", "ws"]);
  });

  it("does not expose or later commit a failed write to either kind of record", async () => {
    const ledger = await createLedger();
    const file = path.join(directories[0]!, "ledger.json");
    const space = await ledger.createSpace("ws", { name: "Docs", goal: "Publish" });
    const task = await ledger.createAssignment("ws", {
      spaceId: space.id,
      title: "Edit",
      brief: "Update",
      role: "worker",
      coordinatorAgentId: "chief",
    });
    let changes = 0;
    ledger.subscribeAll(() => changes++);
    const temporary = `${file}.${process.pid}.tmp`;
    await mkdir(temporary);
    await expect(ledger.writeContext("ws", space.id, 1, "lost")).rejects.toMatchObject({
      code: "EISDIR",
    });
    await expect(ledger.finish(task.id, "failed", "lost")).rejects.toMatchObject({
      code: "EISDIR",
    });
    expect(changes).toBe(0);
    expect(await ledger.view("ws")).toEqual(await new Ledger(file).view("ws"));
    await rm(temporary, { recursive: true });
    await ledger.newSegment("ws", "Later");
    const persisted = await new Ledger(file).view("ws");
    expect(persisted.spaces).toEqual([space]);
    expect(persisted.assignments).toEqual([task]);
    expect(changes).toBe(1);
  });

  it("keeps a space brief behind a revision and records deliverables once", async () => {
    const ledger = await createLedger();
    const created = await ledger.createSpace("ws", { name: "Billing", goal: "Ship invoices" });
    expect(created.revision).toBe(1);

    const saved = await ledger.writeContext("ws", created.id, 1, "Use the existing tax table.");
    expect(saved.revision).toBe(2);

    await expect(ledger.writeContext("ws", created.id, 1, "stale")).rejects.toBeInstanceOf(
      ContextConflictError,
    );
    const current = await ledger.view("ws");
    expect(current.spaces[0]?.context).toBe("Use the existing tax table.");

    const task = await ledger.createAssignment("ws", {
      spaceId: created.id,
      title: "Add the column",
      brief: "Add tax_region.",
      role: "worker",
      coordinatorAgentId: "chief",
    });
    await ledger.attachAgent(task.id, { id: "agent-1", provider: "codex", model: "gpt" });
    await ledger.summarize(task.id, {
      callerId: "agent-1",
      summary: "Added the column.",
      paths: ["src/tax.ts", "src/tax.ts"],
    });
    const done = await ledger.view("ws");
    expect(done.assignments[0]?.status).toBe("succeeded");
    expect(done.deliverables.map((item) => item.path)).toEqual(["src/tax.ts"]);
  });

  it("refuses a deliverable path that leaves the workspace", async () => {
    const ledger = await createLedger();
    const created = await ledger.createSpace("ws", { name: "Billing", goal: "Ship invoices" });
    const task = await ledger.createAssignment("ws", {
      spaceId: created.id,
      title: "Read",
      brief: "Look around.",
      role: "explore",
      coordinatorAgentId: "chief",
    });
    await expect(
      ledger.summarize(task.id, { callerId: "chief", summary: "Done", paths: ["../secrets"] }),
    ).rejects.toThrow(/workspace/);
  });

  it("does not let a later cancel erase a finished assignment", async () => {
    const ledger = await createLedger();
    const created = await ledger.createSpace("ws", { name: "Billing", goal: "Ship invoices" });
    const task = await ledger.createAssignment("ws", {
      spaceId: created.id,
      title: "Add the column",
      brief: "Add tax_region.",
      role: "worker",
      coordinatorAgentId: "chief",
    });
    await ledger.summarize(task.id, { callerId: "chief", summary: "Done", paths: [] });
    await ledger.finish(task.id, "canceled", "archived");
    expect((await ledger.view("ws")).assignments[0].status).toBe("succeeded");
  });

  it("keeps spaces in separate workspace buckets and finds a space by id", async () => {
    const ledger = await createLedger();
    const billing = await ledger.createSpace("ws-billing", {
      name: "Billing",
      goal: "Ship invoices",
    });
    const docs = await ledger.createSpace("ws-docs", { name: "Docs", goal: "Write the guide" });

    expect((await ledger.view("ws-billing")).spaces.map((item) => item.id)).toEqual([billing.id]);
    expect((await ledger.view("ws-docs")).spaces.map((item) => item.id)).toEqual([docs.id]);
    expect(await ledger.workspaceIds()).toEqual(["ws-billing", "ws-docs"]);

    const found = await ledger.locateSpace(docs.id);
    expect(found?.workspaceId).toBe("ws-docs");
    expect(found?.space.name).toBe("Docs");

    let updates = 0;
    const stop = ledger.subscribeAll(() => {
      updates += 1;
    });
    await ledger.writeContext("ws-billing", billing.id, billing.revision, "Tax table stays.");
    stop();
    expect(updates).toBe(1);
    expect((await ledger.view("ws-docs")).spaces[0]?.context).toBe("");
  });

  it("creates exactly one initial planning segment when panels open together", async () => {
    const ledger = await createLedger();
    const events: string[] = [];
    ledger.subscribeAll((workspace) => events.push(workspace));
    const segments = await Promise.all(
      Array.from({ length: 5 }, () => ledger.ensureSegment("ws", "Start")),
    );
    expect(new Set(segments.map((s) => s.id)).size).toBe(1);
    expect(events).toEqual(["ws"]);
    const next = await ledger.newSegment("ws", "Changed plan");
    expect(await ledger.ensureSegment("ws", "Start")).toEqual(next);
    expect(events).toEqual(["ws", "ws"]);
  });

  it("keeps returned snapshots independent of committed records", async () => {
    const ledger = await createLedger();
    const space = await ledger.createSpace("ws", { name: "Original", goal: "Review" });
    const task = await ledger.createAssignment("ws", {
      spaceId: space.id,
      title: "Read",
      brief: "Read",
      coordinatorAgentId: "chief",
      role: "explore",
    });
    const segment = await ledger.newSegment("ws", "Start");
    space.name = "Mutated";
    task.title = "Mutated";
    segment.note = "Mutated";
    (await ledger.openAssignments())[0]!.status = "succeeded";
    await ledger.newSegment("other", "Flush");
    expect(await ledger.view("ws")).toMatchObject({
      spaces: [{ name: "Original" }],
      assignments: [{ title: "Read", status: "queued" }],
      segment: { note: "Start" },
    });
  });

  it("reads old version 1 records without the new optional fields and persists new ones", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "bunny-old-"));
    directories.push(directory);
    const file = path.join(directory, "ledger.json");
    const stamp = "2026-01-01T00:00:00.000Z";
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        workspaces: {
          ws: {
            segments: [],
            spaces: [
              {
                id: "sp_old",
                name: "Old",
                goal: "Stay readable",
                projects: [],
                context: "",
                revision: 1,
                status: "active",
                workerProvider: null,
                workerModel: null,
                createdAt: stamp,
                updatedAt: stamp,
              },
            ],
            assignments: [
              {
                id: "as_old",
                spaceId: "sp_old",
                title: "Old task",
                brief: "Read me",
                role: "worker",
                status: "failed",
                agentId: null,
                coordinatorAgentId: "chief",
                provider: null,
                model: null,
                summary: null,
                error: "old failure",
                createdAt: stamp,
                updatedAt: stamp,
              },
            ],
            deliverables: [],
          },
        },
      }),
    );
    const ledger = new Ledger(file);
    const view = await ledger.view("ws");
    expect(view.spaces[0]).toMatchObject({ longTaskId: null });
    expect(view.assignments[0]).toMatchObject({ attempt: 0 });
    await ledger.setLongTask("ws", "sp_old", "as_old");
    const retried = await ledger.prepareRetry("ws", "as_old");
    expect(retried).toMatchObject({ status: "queued", attempt: 1 });
    const reloaded = await new Ledger(file).view("ws");
    expect(reloaded.spaces[0]?.longTaskId).toBe("as_old");
    expect(reloaded.assignments[0]?.attempt).toBe(1);
  });

  it("cleans only closed old non-long tasks and their deliverables", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const ledger = await createLedger();
      const space = await ledger.createSpace("ws", { name: "Main", goal: "Clean up" });
      const otherSpace = await ledger.createSpace("ws", { name: "Other", goal: "Keep" });
      const otherWorkspace = await ledger.createSpace("other", { name: "Far", goal: "Keep" });
      const make = (title: string, spaceId = space.id, workspaceId = "ws") =>
        ledger.createAssignment(workspaceId, {
          spaceId,
          title,
          brief: "Do it",
          role: "worker",
          coordinatorAgentId: "chief",
        });
      const oldSucceeded = await make("old succeeded");
      await ledger.summarize(oldSucceeded.id, {
        callerId: "chief",
        summary: "done",
        paths: ["done.md"],
      });
      const oldFailed = await make("old failed");
      await ledger.attachAgent(oldFailed.id, { id: "c1", provider: "codex", model: "m" });
      await ledger.summarize(oldFailed.id, {
        callerId: "chief",
        summary: "bad",
        success: false,
        paths: ["bad.md"],
      });
      const oldCanceled = await make("old canceled");
      await ledger.attachAgent(oldCanceled.id, { id: "c2", provider: "codex", model: "m" });
      await ledger.finish(oldCanceled.id, "canceled", "stopped");
      const oldRunning = await make("old running");
      await ledger.attachAgent(oldRunning.id, { id: "c3", provider: "codex", model: "m" });
      const oldQueued = await make("old queued");
      const oldNeedsSummary = await make("old needs summary");
      await ledger.attachAgent(oldNeedsSummary.id, {
        id: "c4",
        provider: "codex",
        model: "m",
      });
      await ledger.finish(oldNeedsSummary.id, "needs_summary", null);
      const oldLong = await make("old long");
      await ledger.summarize(oldLong.id, {
        callerId: "chief",
        summary: "long",
        paths: ["long.md"],
      });
      await ledger.setLongTask("ws", space.id, oldLong.id);
      const oldOtherSpace = await make("old other space", otherSpace.id);
      await ledger.summarize(oldOtherSpace.id, {
        callerId: "chief",
        summary: "other",
        paths: ["other.md"],
      });
      const oldOtherWorkspace = await make("old other workspace", otherWorkspace.id, "other");
      await ledger.summarize(oldOtherWorkspace.id, {
        callerId: "chief",
        summary: "far",
        paths: ["far.md"],
      });

      vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
      const recent = await make("recent succeeded");
      await ledger.summarize(recent.id, {
        callerId: "chief",
        summary: "recent",
        paths: ["recent.md"],
      });

      vi.setSystemTime(new Date("2026-01-02T01:00:00Z"));
      const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const removed = await ledger.cleanup("ws", { spaceId: space.id, cutoff });
      expect(new Set(removed.removedAssignmentIds)).toEqual(
        new Set([oldSucceeded.id, oldFailed.id, oldCanceled.id]),
      );
      expect(removed.removedCount).toBe(3);
      expect(removed.removedDeliverableIds).toHaveLength(2);
      const after = await ledger.view("ws");
      expect(after.assignments.map((item) => item.id)).toEqual([
        oldRunning.id,
        oldQueued.id,
        oldNeedsSummary.id,
        oldLong.id,
        oldOtherSpace.id,
        recent.id,
      ]);
      expect(after.deliverables.map((item) => item.path).sort()).toEqual([
        "long.md",
        "other.md",
        "recent.md",
      ]);
      expect(after.spaces.find((item) => item.id === space.id)?.longTaskId).toBe(oldLong.id);
      expect((await ledger.cleanup("ws", { spaceId: space.id, cutoff })).removedCount).toBe(0);

      const workspaceWide = await ledger.cleanup("ws", { cutoff });
      expect(workspaceWide.removedAssignmentIds).toEqual([oldOtherSpace.id]);
      expect((await ledger.view("other")).assignments.map((item) => item.id)).toEqual([
        oldOtherWorkspace.id,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps one long task line per space and validates ownership", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "bunny-long-"));
    directories.push(directory);
    const file = path.join(directory, "ledger.json");
    const ledger = new Ledger(file);
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Track" });
    const other = await ledger.createSpace("ws", { name: "Other", goal: "Track" });
    const make = (spaceId: string, title: string) =>
      ledger.createAssignment("ws", {
        spaceId,
        title,
        brief: "Do it",
        role: "worker",
        coordinatorAgentId: "chief",
      });
    const first = await make(space.id, "First");
    const second = await make(space.id, "Second");
    const foreign = await make(other.id, "Foreign");
    expect((await ledger.setLongTask("ws", space.id, first.id)).longTaskId).toBe(first.id);
    expect((await ledger.setLongTask("ws", space.id, second.id)).longTaskId).toBe(second.id);
    expect((await ledger.view("ws")).spaces.find((item) => item.id === space.id)?.longTaskId).toBe(
      second.id,
    );
    await expect(ledger.setLongTask("ws", space.id, foreign.id)).rejects.toThrow(
      /Unknown assignment/,
    );
    expect(
      (await new Ledger(file).view("ws")).spaces.find((item) => item.id === space.id),
    ).toMatchObject({ longTaskId: second.id });
    expect((await ledger.setLongTask("ws", space.id, null)).longTaskId).toBeNull();
  });

  it("retries only failed or canceled tasks once and preserves deliverables", async () => {
    const ledger = await createLedger();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Retry" });
    const make = (title: string) =>
      ledger.createAssignment("ws", {
        spaceId: space.id,
        title,
        brief: "Do it",
        role: "worker",
        coordinatorAgentId: "chief",
      });
    const succeeded = await make("Succeeded");
    await ledger.summarize(succeeded.id, { callerId: "chief", summary: "done", paths: [] });
    await expect(ledger.prepareRetry("ws", succeeded.id)).rejects.toThrow(/失败或已取消/);

    const failed = await make("Failed");
    await ledger.attachAgent(failed.id, { id: "child-1", provider: "codex", model: "m" });
    await ledger.summarize(failed.id, {
      callerId: "chief",
      summary: "bad",
      success: false,
      paths: ["out.md"],
    });
    const retried = await ledger.prepareRetry("ws", failed.id);
    expect(retried).toMatchObject({
      status: "queued",
      agentId: null,
      turnId: null,
      summary: null,
      error: null,
      attempt: 1,
    });
    expect((await ledger.view("ws")).deliverables.map((item) => item.path)).toEqual(["out.md"]);
    await expect(ledger.prepareRetry("ws", failed.id)).rejects.toThrow(/失败或已取消/);

    const canceled = await make("Canceled");
    await ledger.attachAgent(canceled.id, { id: "child-2", provider: "codex", model: "m" });
    await ledger.finish(canceled.id, "canceled", "stopped");
    expect((await ledger.prepareRetry("ws", canceled.id)).attempt).toBe(1);
    await ledger.attachAgent(canceled.id, { id: "child-3", provider: "codex", model: "m" });
    await ledger.finish(canceled.id, "failed", "again");
    expect((await ledger.prepareRetry("ws", canceled.id)).attempt).toBe(2);

    const racing = await make("Racing");
    await ledger.attachAgent(racing.id, { id: "child-4", provider: "codex", model: "m" });
    await ledger.finish(racing.id, "failed", "boom");
    const results = await Promise.allSettled([
      ledger.prepareRetry("ws", racing.id),
      ledger.prepareRetry("ws", racing.id),
    ]);
    expect(results.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((item) => item.status === "rejected")).toHaveLength(1);
    expect(
      (await ledger.view("ws")).assignments.find((item) => item.id === racing.id)?.attempt,
    ).toBe(1);
  });

  it("creates a space idempotently per requestId and allows a new intent after success", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "bunny-space-key-"));
    directories.push(directory);
    const file = path.join(directory, "ledger.json");
    const ledger = new Ledger(file);
    const first = await ledger.createSpace("ws", {
      name: "Notes",
      goal: "Review",
      requestId: "space-1",
    });
    const retry = await ledger.createSpace("ws", {
      name: "Notes",
      goal: "Review",
      requestId: "space-1",
    });
    expect(retry.id).toBe(first.id);
    expect((await ledger.view("ws")).spaces).toHaveLength(1);
    const next = await ledger.createSpace("ws", {
      name: "Notes",
      goal: "Review",
      requestId: "space-2",
    });
    expect(next.id).not.toBe(first.id);
    expect((await new Ledger(file).view("ws")).spaces.map((item) => item.id)).toEqual([
      first.id,
      next.id,
    ]);
  });

  it("ignores events from an older attempt and tolerates removed assignments", async () => {
    const ledger = await createLedger();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Retry" });
    const make = (title: string) =>
      ledger.createAssignment("ws", {
        spaceId: space.id,
        title,
        brief: "Do it",
        role: "worker",
        coordinatorAgentId: "chief",
      });
    const task = await make("Task");
    await ledger.attachAgent(task.id, { id: "old-child", provider: "codex", model: "m" });
    await ledger.finish(task.id, "failed", "boom");
    await ledger.prepareRetry("ws", task.id);
    await ledger.attachAgent(task.id, { id: "new-child", provider: "codex", model: "m" });
    const oldSource = { agentId: "old-child", attempt: 0 };
    expect(await ledger.resume(task.id, "old-turn", undefined, oldSource)).toBeUndefined();
    expect(
      await ledger.finish(task.id, "canceled", "old archive", undefined, undefined, oldSource),
    ).toBeUndefined();
    expect((await ledger.view("ws")).assignments.find((item) => item.id === task.id)).toMatchObject(
      { status: "running", agentId: "new-child", attempt: 1 },
    );
    expect(
      (await ledger.view("ws")).assignments.find((item) => item.id === task.id)?.turnId ?? null,
    ).toBeNull();
    const finished = await ledger.finish(task.id, "canceled", "new archive", undefined, undefined, {
      agentId: "new-child",
      attempt: 1,
    });
    expect(finished?.status).toBe("canceled");

    const removed = await make("Removed");
    await ledger.summarize(removed.id, {
      callerId: "chief",
      summary: "done",
      paths: ["removed.md"],
    });
    const cleanup = await ledger.cleanup("ws", {
      cutoff: new Date(Date.now() + 1000).toISOString(),
    });
    expect(cleanup.removedAssignmentIds).toContain(removed.id);
    await expect(
      ledger.resume(removed.id, "late-turn", undefined, { agentId: "old-child", attempt: 0 }),
    ).resolves.toBeUndefined();
    await expect(
      ledger.finish(removed.id, "canceled", "archived", undefined, undefined, {
        agentId: "old-child",
        attempt: 0,
      }),
    ).resolves.toBeUndefined();
  });
});
