import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextConflictError, Ledger } from "./ledger.js";

const directories: string[] = [];

async function createLedger() {
  return (await createLedgerWithFile()).ledger;
}

async function createLedgerWithFile() {
  const directory = await mkdtemp(path.join(tmpdir(), "bunny-"));
  directories.push(directory);
  const file = path.join(directory, "ledger.json");
  return { ledger: new Ledger(file), file };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("Bunny ledger", () => {
  it("deletes only the target ledger records and keeps them deleted after reload", async () => {
    const { ledger, file } = await createLedgerWithFile();
    const space = await ledger.createSpace("ws", { name: "Docs", goal: "Publish" });
    const create = (title: string) =>
      ledger.createAssignment("ws", {
        spaceId: space.id,
        title,
        brief: "Update",
        role: "worker",
        coordinatorAgentId: "chief",
      });
    const task = await create("Remove");
    const other = await create("Keep");
    await ledger.attachAgent(task.id, { id: "child", provider: "codex", model: null });
    await expect(ledger.deleteAssignment("ws", task.id)).rejects.toThrow("仍在运行");
    await ledger.setLongTask("ws", space.id, task.id);
    await ledger.summarize(task.id, { callerId: "chief", summary: "Published", paths: ["doc.md"] });
    const decision = await ledger.createDecision("ws", {
      spaceId: space.id,
      assignmentId: task.id,
      kind: "confirmation",
      title: "Review",
      subject: "Review",
    });
    await expect(ledger.deleteAssignment("ws", task.id)).rejects.toThrow("待决策");
    await ledger.closeDecision("ws", decision.id, "cancelled", { actor: "chief" });
    const physicalFile = path.join(path.dirname(file), "doc.md");
    await writeFile(physicalFile, "keep the original");
    expect(await ledger.deleteAssignment("other", task.id)).toEqual({ removed: false });
    const temporary = `${file}.${process.pid}.tmp`;
    await mkdir(temporary);
    await expect(ledger.deleteAssignment("ws", task.id)).rejects.toMatchObject({ code: "EISDIR" });
    expect((await ledger.readView("ws")).assignments.map(({ id }) => id)).toEqual([
      task.id,
      other.id,
    ]);
    await rm(temporary, { recursive: true });
    expect(await ledger.deleteAssignment("ws", task.id)).toEqual({ removed: true });
    const reloaded = new Ledger(file);
    await reloaded.finish(task.id, "canceled", "late");
    await reloaded.resume(task.id);
    expect(await reloaded.deleteAssignment("ws", task.id)).toEqual({ removed: false });
    const view = await reloaded.readView("ws");
    expect(view.assignments).toEqual([other]);
    expect(view.deliverables).toEqual([]);
    expect(view.spaces[0]?.longTaskId).toBeNull();
    expect(view.decisions.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: decision.id, status: "cancelled" },
    ]);
    expect(await readFile(physicalFile, "utf8")).toBe("keep the original");
  });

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
    expect(view.decisions).toEqual([]);
    expect(view.attention).toEqual([]);
    expect(view.audit).toEqual([]);
    expect(view.reviewBatches).toEqual([]);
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

  it("keeps old assignments with unknown timestamps readable across failed cleanup and retry", async () => {
    const { ledger, file } = await createLedgerWithFile();
    const space = await ledger.createSpace("ws", { name: "History", goal: "Keep old tasks" });
    const task = await ledger.createAssignment("ws", {
      spaceId: space.id,
      title: "Historical task",
      brief: "Read the old ledger",
      role: "worker",
      coordinatorAgentId: "chief",
    });
    const stored = JSON.parse(await readFile(file, "utf8"));
    await ledger.createSpace("other", { name: "Other", goal: "Keep its records" });
    const other = JSON.parse(await readFile(file, "utf8")).workspaces.other;
    stored.workspaces.other = other;
    const invalidIsoOffsets: [string, string][] = [];
    for (const [label, separator] of [
      ["space", " "],
      ["t", "T"],
    ]) {
      for (const [index, offset] of [
        "+0060",
        "-0060",
        "+00:60",
        "-00:60",
        "+2400",
        "-24:00",
      ].entries()) {
        invalidIsoOffsets.push([
          `invalid-iso-offset-${label}-${index}`,
          `2025-01-01${separator}00:00:00${offset}`,
        ]);
      }
    }
    const validIsoOffsets = [
      ["iso-compact-positive", "2026-01-01 00:00:00+2359", true],
      ["iso-colon-positive", "2026-01-01T00:00:00+23:59", true],
      ["iso-compact-negative", "2025-12-31T23:59:59-2359", false],
      ["iso-colon-negative", "2025-12-31 23:59:59-23:59", false],
    ] as const;
    const assignments = [
      ["zero-number", 0],
      ["zero-string", "0"],
      ["epoch", "1970-01-01T00:00:00.000Z"],
      ["epoch-offset", "1970-01-01T01:00:00+01:00"],
      ["missing", undefined],
      ["invalid", "bad date"],
      ["invalid-calendar", "2025-02-30T00:00:00Z"],
      ["invalid-slash", "02/30/2025"],
      ["invalid-rfc", "Sun, 30 Feb 2025 00:00:00 GMT"],
      ["invalid-rfc-hour", "Sat, 01 Mar 2025 24:00:00 GMT"],
      ["invalid-rfc-offset", "Thu, 01 Jan 2026 00:00:00 +0060"],
      ["invalid-rfc-weekday", "Fri, 01 Jan 2026 00:00:00 GMT"],
      ["invalid-rfc-minute", "Thu, 01 Jan 2026 00:60:00 GMT"],
      ["invalid-rfc-second", "Thu, 01 Jan 2026 00:00:60 GMT"],
      ["invalid-rfc-offset-hour", "Thu, 01 Jan 2026 00:00:00 +2400"],
      ["invalid-rfc-year-zero", "01 Jan 0000 00:00:00 GMT"],
      ["invalid-rfc-year-1899", "31 Dec 1899 23:59:59 GMT"],
      ["unrecognized-legacy", "March 1, 2025"],
      ["legacy-recent", "Sat, 03 Jan 2026 00:00:00 GMT"],
      ["legacy-expired", "Wed, 31 Dec 2025 00:00:00 GMT"],
      ["offset-expired", "Thu, 01 Jan 2026 00:00:00 +2359"],
      ["offset-recent", "Wed, 31 Dec 2025 23:59:59 -2359"],
      ["rfc-year-1900", "Mon, 01 Jan 1900 00:00:00 GMT"],
      ["iso-year-zero", "0000-01-01T00:00:00Z"],
      ["ambiguous-slash-49", "01/01/0049"],
      ["ambiguous-slash-50", "01/01/0050"],
      ["slash-expired", "02/29/2024"],
      ["slash-recent", "01/02/2026"],
      ["recent", "2026-01-01T00:00:00.000Z"],
      ["expired", "2025-12-31T00:00:00.000Z"],
      ["long", "2025-12-31T00:00:00.000Z"],
      ...invalidIsoOffsets,
      ...validIsoOffsets,
    ] as const;
    stored.workspaces.ws.assignments = assignments.map(([id, stamp]) => ({
      ...task,
      id,
      status: "succeeded",
      createdAt: stamp,
      updatedAt: stamp,
    }));
    stored.workspaces.ws.spaces[0].longTaskId = "long";
    const retainedDeliverables = [
      "invalid-slash",
      "invalid-rfc",
      "invalid-rfc-hour",
      "invalid-rfc-offset",
      "invalid-rfc-weekday",
      "invalid-iso-offset-space-0",
      "invalid-rfc-year-zero",
      "ambiguous-slash-49",
      "ambiguous-slash-50",
    ];
    stored.workspaces.ws.deliverables = [...retainedDeliverables, "expired"].map((id) => ({
      id: `file-${id}`,
      spaceId: space.id,
      assignmentId: id,
      path: `${id}.md`,
      createdAt: "2026-01-01T00:00:00.000Z",
    }));
    other.assignments = stored.workspaces.ws.assignments.map((item: Record<string, unknown>) => ({
      ...item,
      spaceId: other.spaces[0].id,
    }));
    const original = JSON.stringify(stored);
    const originalWorkspaces = JSON.parse(original).workspaces;
    await writeFile(file, original);

    const history = new Ledger(file);
    const readIds = async (source: Ledger) =>
      (await source.readView("ws")).assignments.map((item) => item.id);
    const ids = assignments.map(([id]) => id);
    await history.newSegment("ws", "Ordinary save");
    const afterSave = await readFile(file, "utf8");
    expect(JSON.parse(afterSave).workspaces.ws.assignments).toStrictEqual(
      originalWorkspaces.ws.assignments,
    );
    expect(JSON.parse(afterSave).workspaces.other).toStrictEqual(originalWorkspaces.other);
    expect(JSON.parse(afterSave).workspaces.ws.deliverables).toStrictEqual(
      originalWorkspaces.ws.deliverables,
    );
    expect(await readIds(history)).toEqual(ids);
    expect(await history.locateAssignment("legacy-recent")).toMatchObject({
      assignment: { createdAt: "Sat, 03 Jan 2026 00:00:00 GMT" },
    });
    expect(await history.locateAssignment("missing")).toMatchObject({
      assignment: { id: "missing", createdAt: "", updatedAt: "" },
    });
    expect(await history.locateAssignment("absent")).toBeUndefined();

    for (const [id, date] of [
      ["zero-number", "1970-01-01T00:00:00.000Z"],
      ["epoch", "1970-01-01T00:00:00.000Z"],
      ["epoch-offset", "1970-01-01T01:00:00+01:00"],
      ["zero-string", ""],
    ] as const) {
      expect(await history.locateAssignment(id)).toMatchObject({
        assignment: { createdAt: date, updatedAt: date },
      });
    }

    const cutoff = "2026-01-01T00:00:00.000Z";
    const temporary = `${file}.${process.pid}.tmp`;
    await mkdir(temporary);
    await expect(history.cleanup("ws", { cutoff })).rejects.toMatchObject({ code: "EISDIR" });
    expect(await readFile(file, "utf8")).toBe(afterSave);
    expect(await readIds(history)).toEqual(ids);
    await rm(temporary, { recursive: true });

    const removedIds = [
      "zero-number",
      "epoch",
      "epoch-offset",
      "legacy-expired",
      "offset-expired",
      "rfc-year-1900",
      "iso-year-zero",
      "slash-expired",
      "expired",
      ...validIsoOffsets.filter(([, , expired]) => expired).map(([id]) => id),
    ];
    expect(await history.cleanup("ws", { cutoff })).toEqual({
      removedAssignmentIds: removedIds,
      removedDeliverableIds: ["file-expired"],
      removedCount: removedIds.length,
    });
    const kept = (id: string) => !removedIds.includes(id);
    const afterCleanup = JSON.parse(await readFile(file, "utf8")).workspaces;
    expect(afterCleanup.ws.assignments).toStrictEqual(
      originalWorkspaces.ws.assignments.filter((item: { id: string }) => kept(item.id)),
    );
    expect(afterCleanup.other).toStrictEqual(originalWorkspaces.other);
    expect(afterCleanup.ws.deliverables).toStrictEqual(
      originalWorkspaces.ws.deliverables.slice(0, retainedDeliverables.length),
    );
    const reloaded = new Ledger(file);
    expect(await readIds(reloaded)).toEqual(ids.filter(kept));
    expect((await reloaded.readView("ws")).deliverables).toStrictEqual(
      afterCleanup.ws.deliverables,
    );
    expect(await reloaded.locateAssignment("unrecognized-legacy")).toMatchObject({
      assignment: { createdAt: "March 1, 2025" },
    });
    expect(await reloaded.locateAssignment("offset-recent")).toMatchObject({
      assignment: { createdAt: "Wed, 31 Dec 2025 23:59:59 -2359" },
    });
    expect(await reloaded.locateAssignment("slash-recent")).toMatchObject({
      assignment: { createdAt: new Date("2026-01-02T00:00:00").toISOString() },
    });
    for (const id of retainedDeliverables) {
      expect(await reloaded.locateAssignment(id)).toMatchObject({
        assignment: { createdAt: "", updatedAt: "" },
      });
    }
    expect((await reloaded.readView("other")).assignments.map((item) => item.id)).toEqual(ids);
    expect((await history.cleanup("ws", { cutoff })).removedCount).toBe(0);
  });

  it("projects local timestamps as the same instant used for cleanup", async () => {
    vi.stubEnv("TZ", "Asia/Shanghai");
    try {
      const { ledger, file } = await createLedgerWithFile();
      const space = await ledger.createSpace("ws", { name: "Dates", goal: "Keep history" });
      const task = await ledger.createAssignment("ws", {
        spaceId: space.id,
        title: "Task",
        brief: "Review",
        role: "worker",
        coordinatorAgentId: "chief",
      });
      const dates = [
        ["local-t", "2026-01-02T00:00:00", "2026-01-01T16:00:00.000Z"],
        ["local-space", "2026-01-02 03:59:59", "2026-01-01T19:59:59.000Z"],
        ["equal", "2026-01-02T04:00:00", "2026-01-01T20:00:00.000Z"],
        ["later", "2026-01-02 04:00:01", "2026-01-01T20:00:01.000Z"],
        ["offset", "2026-01-02T00:00:00+08:00", "2026-01-02T00:00:00+08:00"],
        ["pure", "2026-01-02", "2026-01-02"],
        ["unknown", "invalid", ""],
        ["long", "2026-01-02T00:00:00", "2026-01-01T16:00:00.000Z"],
      ] as const;
      const stored = JSON.parse(await readFile(file, "utf8"));
      const bucket = stored.workspaces.ws;
      bucket.spaces[0].longTaskId = "long";
      bucket.assignments = dates.map(([id, date]) => ({
        ...task,
        id,
        status: "succeeded",
        createdAt: date,
        updatedAt: date,
      }));
      bucket.deliverables = dates.map(([id]) => ({
        id: `file-${id}`,
        spaceId: space.id,
        assignmentId: id,
        path: `${id}.md`,
        createdAt: "2026-01-01T16:00:00.000Z",
      }));
      await writeFile(file, JSON.stringify(stored));

      const history = new Ledger(file);
      await history.newSegment("ws", "Ordinary save");
      const afterSave = await readFile(file, "utf8");
      expect(JSON.parse(afterSave).workspaces.ws).toMatchObject({
        assignments: bucket.assignments,
        deliverables: bucket.deliverables,
      });
      const cutoff = "2026-01-01T20:00:00Z";
      const before = await history.readView("ws");
      const temporary = `${file}.${process.pid}.tmp`;
      await mkdir(temporary);
      await expect(history.cleanup("ws", { cutoff })).rejects.toMatchObject({ code: "EISDIR" });
      expect(await readFile(file, "utf8")).toBe(afterSave);
      expect(await history.readView("ws")).toStrictEqual(before);
      await rm(temporary, { recursive: true });

      const removed = await history.cleanup("ws", { cutoff });
      expect(removed).toEqual({
        removedAssignmentIds: ["local-t", "local-space", "offset"],
        removedDeliverableIds: ["file-local-t", "file-local-space", "file-offset"],
        removedCount: 3,
      });
      const kept = (item: { id: string }) => !removed.removedAssignmentIds.includes(item.id);
      const afterCleanup = JSON.parse(await readFile(file, "utf8")).workspaces.ws;
      expect(afterCleanup.assignments).toStrictEqual(bucket.assignments.filter(kept));
      const retained = bucket.deliverables.filter(keptFile);
      function keptFile(item: { assignmentId: string }) {
        return !removed.removedAssignmentIds.includes(item.assignmentId);
      }
      expect(afterCleanup.deliverables).toStrictEqual(retained);
      expect((await new Ledger(file).readView("ws")).deliverables).toStrictEqual(retained);
      expect(
        before.assignments.map(({ id, createdAt, updatedAt }) => [id, createdAt, updatedAt]),
      ).toEqual(dates.map(([id, , projected]) => [id, projected, projected]));
    } finally {
      vi.unstubAllEnvs();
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

  it("persists decisions, attention and audit across reloads and create retries", async () => {
    const { ledger, file } = await createLedgerWithFile();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
    const input = {
      spaceId: space.id,
      kind: "permission" as const,
      title: "Run cleanup",
      summary: "Delete temporary files",
      subject: "shell",
      args: { command: "rm -rf tmp", paths: ["tmp"] },
      risk: { level: "high" as const, reasons: ["destructive"], source: "rule" },
      options: [
        { id: "yes", kind: "approve", label: "Run", scopePreview: "rm -rf tmp" },
        { id: "no", kind: "reject", label: "Skip", scopePreview: "" },
      ],
      createdBy: "chief",
      source: "test",
      idempotencyKey: "create-1",
    };
    const created = await ledger.createDecision("ws", input);
    expect(created).toMatchObject({
      workspaceId: "ws",
      spaceId: space.id,
      status: "pending",
      provider: "bunny",
      parseStatus: "ok",
      version: 1,
      risk: { level: "high" },
      decision: null,
    });
    expect(created.actionHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await ledger.createDecision("ws", input)).id).toBe(created.id);
    const view = await ledger.view("ws");
    expect(view.decisions).toHaveLength(1);
    expect(view.attention).toHaveLength(1);
    expect(view.attention[0]).toMatchObject({
      decisionId: created.id,
      state: "needs-you",
      priority: "high",
      dedupeKey: `decision:${created.id}`,
    });
    expect(view.audit).toMatchObject([
      {
        action: "decision.create",
        decisionId: created.id,
        actionHash: created.actionHash,
        providerRequestId: created.providerRequestId,
        result: "pending",
      },
    ]);
    const reloaded = await new Ledger(file).view("ws");
    expect(reloaded.decisions).toEqual(view.decisions);
    expect(reloaded.attention).toEqual(view.attention);
    expect(reloaded.audit).toEqual(view.audit);
  });

  it("commits only the first decision response and replays idempotency keys", async () => {
    const { ledger, file } = await createLedgerWithFile();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
    const task = await ledger.createAssignment("ws", {
      spaceId: space.id,
      title: "Deploy",
      brief: "Deploy it",
      role: "worker",
      coordinatorAgentId: "chief",
    });
    await ledger.attachAgent(task.id, { id: "child", provider: "codex", model: "m" });
    const created = await ledger.createDecision("ws", {
      spaceId: space.id,
      assignmentId: task.id,
      agentId: "child",
      kind: "permission",
      title: "Deploy",
      subject: "shell",
      args: { command: "deploy" },
      risk: { level: "medium" },
      options: [
        { id: "approve", kind: "approve", label: "Approve", scopePreview: "deploy" },
        { id: "reject", kind: "reject", label: "Reject", scopePreview: "" },
      ],
      createdBy: "child",
      source: "child",
    });
    expect((await ledger.view("ws")).attention.map((item) => item.state).sort()).toEqual([
      "needs-you",
      "waiting",
    ]);
    const first = await ledger.respondDecision("ws", created.id, {
      optionId: "approve",
      note: "ship it",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "key-1",
    });
    expect(first).toMatchObject({
      outcome: "decided",
      applied: true,
      decision: {
        status: "approved",
        version: 2,
        decision: {
          optionId: "approve",
          note: "ship it",
          decidedBy: "user",
          source: "panel",
          idempotencyKey: "key-1",
        },
      },
    });
    const replay = await ledger.respondDecision("ws", created.id, {
      optionId: "approve",
      note: "ship it",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "key-1",
    });
    expect(replay).toMatchObject({
      outcome: "replayed",
      applied: false,
      decision: { status: "approved" },
    });
    const other = await ledger.respondDecision("ws", created.id, {
      optionId: "reject",
      decidedBy: "other",
      source: "panel",
      idempotencyKey: "key-2",
    });
    expect(other).toMatchObject({
      outcome: "already_decided",
      applied: false,
      decision: { status: "approved", decision: { optionId: "approve" } },
    });
    const cancel = await ledger.cancelDecision("ws", created.id, {
      actor: "user",
      source: "panel",
      reason: "late",
    });
    expect(cancel).toMatchObject({
      outcome: "already_decided",
      applied: false,
      decision: { status: "approved" },
    });
    const view = await new Ledger(file).view("ws");
    expect(view.attention.every((item) => item.state === "done")).toBe(true);
    expect(view.audit.map((item) => item.action)).toEqual(["decision.create", "decision.respond"]);
  });

  it("accepts one concurrent response and returns already_decided to the other", async () => {
    const ledger = await createLedger();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
    const created = await ledger.createDecision("ws", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Proceed",
      subject: "task",
      createdBy: "chief",
    });
    const results = await Promise.all([
      ledger.respondDecision("ws", created.id, {
        optionId: "approve",
        decidedBy: "client-a",
        source: "panel",
        idempotencyKey: "a",
      }),
      ledger.respondDecision("ws", created.id, {
        optionId: "reject",
        decidedBy: "client-b",
        source: "panel",
        idempotencyKey: "b",
      }),
    ]);
    expect(results.filter((item) => item.applied)).toHaveLength(1);
    expect(
      results.filter((item) => !item.applied && item.outcome === "already_decided"),
    ).toHaveLength(1);
    const view = await ledger.view("ws");
    expect(view.decisions[0]?.status).toMatch(/approved|rejected/);
    expect(view.audit.filter((item) => item.action === "decision.respond")).toHaveLength(1);
  });

  it("keeps cancelled, expired and superseded decisions terminal and ignores late responses", async () => {
    const { ledger, file } = await createLedgerWithFile();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
    const make = (title: string, expiresAt?: string) =>
      ledger.createDecision("ws", {
        spaceId: space.id,
        kind: "confirmation",
        title,
        subject: title,
        expiresAt,
        createdBy: "chief",
      });
    const cancelled = await make("Cancel me");
    expect(
      await ledger.cancelDecision("ws", cancelled.id, {
        actor: "user",
        source: "panel",
        reason: "changed",
      }),
    ).toMatchObject({ outcome: "closed", applied: true, decision: { status: "cancelled" } });
    expect(
      await ledger.cancelDecision("ws", cancelled.id, { actor: "user", source: "panel" }),
    ).toMatchObject({ outcome: "already_closed", applied: false });
    expect(
      await ledger.respondDecision("ws", cancelled.id, {
        optionId: "approve",
        decidedBy: "user",
        source: "panel",
        idempotencyKey: "late",
      }),
    ).toMatchObject({
      outcome: "not_pending",
      applied: false,
      decision: { status: "cancelled", decision: null },
    });
    const expired = await make("Expire me", new Date(Date.now() - 1000).toISOString());
    expect(
      await ledger.respondDecision("ws", expired.id, {
        optionId: "approve",
        decidedBy: "user",
        source: "panel",
      }),
    ).toMatchObject({ outcome: "not_pending", applied: false, decision: { status: "expired" } });
    const superseded = await make("Supersede me");
    expect(
      await ledger.supersedeDecision("ws", superseded.id, {
        actor: "chief",
        source: "agent",
        reason: "newer",
      }),
    ).toMatchObject({ outcome: "closed", applied: true, decision: { status: "superseded" } });
    const view = await new Ledger(file).view("ws");
    expect(view.attention.find((item) => item.decisionId === cancelled.id)).toMatchObject({
      state: "cancelled",
    });
    expect(view.attention.find((item) => item.decisionId === expired.id)).toMatchObject({
      state: "expired",
    });
    expect(
      view.audit.filter((item) => item.decisionId === cancelled.id).map((item) => item.action),
    ).toEqual(["decision.create", "decision.cancel"]);
    expect(
      view.audit.filter((item) => item.decisionId === expired.id).map((item) => item.action),
    ).toEqual(["decision.create", "decision.expire"]);
  });

  it("persists attention ack and notification state without duplicate acks", async () => {
    const { ledger, file } = await createLedgerWithFile();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
    await ledger.createDecision("ws", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Check",
      subject: "check",
      createdBy: "chief",
    });
    const [attention] = (await ledger.view("ws")).attention;
    expect(attention).toBeDefined();
    const ack = await ledger.ackAttention("ws", attention!.id, {
      ackedBy: "user-a",
      source: "panel",
    });
    expect(ack).toMatchObject({
      applied: true,
      attention: { ackedBy: "user-a", ackedAt: expect.any(String) },
    });
    const second = await ledger.ackAttention("ws", attention!.id, {
      ackedBy: "user-b",
      source: "panel",
    });
    expect(second).toMatchObject({ applied: false, attention: { ackedBy: "user-a" } });
    const notified = await ledger.markNotified("ws", attention!.id, "2026-01-01T00:00:00.000Z");
    expect(notified).toMatchObject({
      applied: true,
      attention: { lastNotifiedAt: "2026-01-01T00:00:00.000Z" },
    });
    expect(
      (await ledger.markNotified("ws", attention!.id, "2025-01-01T00:00:00.000Z")).applied,
    ).toBe(false);
    const reloaded = await new Ledger(file).view("ws");
    expect(reloaded.attention[0]).toMatchObject({
      ackedBy: "user-a",
      lastNotifiedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(reloaded.audit.filter((item) => item.action === "attention.ack")).toHaveLength(1);
  });

  it("applies review batches per item and records partial results with one batch id", async () => {
    const { ledger, file } = await createLedgerWithFile();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
    const make = (title: string, level: "low" | "high" = "low") =>
      ledger.createDecision("ws", {
        spaceId: space.id,
        kind: "confirmation",
        title,
        subject: title,
        risk: { level },
        createdBy: "chief",
      });
    const first = await make("First", "high");
    const second = await make("Second");
    const decided = await make("Already");
    await ledger.respondDecision("ws", decided.id, {
      optionId: "approve",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "early",
    });
    const input = {
      decisionIds: [first.id, second.id, decided.id, "missing"],
      action: "approve" as const,
      note: "batch ok",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "batch-1",
    };
    const batch = await ledger.reviewBatch("ws", input);
    expect(batch.batch).toMatchObject({
      status: "partial",
      action: "approve",
      note: "batch ok",
      idempotencyKey: "batch-1",
      summary: "2 of 4 approved",
      risk: { level: "high" },
    });
    expect(batch.batch.results).toEqual([
      expect.objectContaining({
        decisionId: first.id,
        outcome: "decided",
        applied: true,
        decisionStatus: "approved",
      }),
      expect.objectContaining({
        decisionId: second.id,
        outcome: "decided",
        applied: true,
        decisionStatus: "approved",
      }),
      expect.objectContaining({
        decisionId: decided.id,
        outcome: "already_decided",
        applied: false,
        decisionStatus: "approved",
      }),
      expect.objectContaining({
        decisionId: "missing",
        outcome: "not_found",
        applied: false,
        decisionStatus: null,
      }),
    ]);
    const retry = await ledger.reviewBatch("ws", input);
    expect(retry.batch.id).toBe(batch.batch.id);
    const rejected = await ledger.reviewBatch("ws", {
      decisionIds: [second.id],
      action: "reject",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "batch-2",
    });
    expect(rejected.batch.status).toBe("noop");
    expect(rejected.batch.results[0]).toMatchObject({
      decisionId: second.id,
      outcome: "already_decided",
      applied: false,
      decisionStatus: "approved",
    });
    const rejectable = await make("Rejectable");
    const rejectedPending = await ledger.reviewBatch("ws", {
      decisionIds: [rejectable.id],
      action: "reject",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "batch-3",
    });
    expect(rejectedPending.batch.status).toBe("completed");
    expect(rejectedPending.batch.results[0]).toMatchObject({
      decisionId: rejectable.id,
      outcome: "decided",
      applied: true,
      decisionStatus: "rejected",
      optionId: "reject",
    });
    expect(rejectedPending.decisions[0]?.status).toBe("rejected");
    const view = await new Ledger(file).view("ws");
    expect(view.reviewBatches).toHaveLength(3);
    const respondAudits = view.audit.filter((item) => item.action === "decision.respond");
    expect(respondAudits).toHaveLength(4);
    expect(respondAudits.filter((item) => item.batchId === batch.batch.id)).toHaveLength(2);
    expect(view.audit.filter((item) => item.action === "review.batch")).toHaveLength(3);
    expect(
      view.audit.find((item) => item.action === "review.batch" && item.batchId === batch.batch.id)
        ?.result,
    ).toBe("partial");
  });

  it("matches batch options by kind side and reports invalid options explicitly", async () => {
    const ledger = await createLedger();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
    const make = (title: string, options: { id: string; kind: string; label: string }[]) =>
      ledger.createDecision("ws", {
        spaceId: space.id,
        kind: "confirmation",
        title,
        subject: title,
        options: options.map((item) => ({ ...item, scopePreview: "" })),
        createdBy: "chief",
      });
    const reversed = await make("Reversed", [
      { id: "no", kind: "deny", label: "No" },
      { id: "yes", kind: "allow", label: "Yes" },
    ]);
    const onlyReject = await make("Only reject", [{ id: "no", kind: "reject", label: "No" }]);
    const custom = await make("Custom", [
      { id: "confirm", kind: "confirm", label: "Confirm" },
      { id: "no", kind: "reject", label: "No" },
    ]);
    const customAllow = await make("Custom allow", [
      { id: "always", kind: "always-allow", label: "Always" },
      { id: "deny", kind: "deny", label: "Deny" },
    ]);
    const batch = await ledger.reviewBatch("ws", {
      decisionIds: [reversed.id, onlyReject.id, custom.id, customAllow.id],
      action: "approve",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "batch-options",
    });
    expect(batch.batch.results).toEqual([
      expect.objectContaining({
        decisionId: reversed.id,
        outcome: "decided",
        applied: true,
        decisionStatus: "approved",
        optionId: "yes",
      }),
      expect.objectContaining({
        decisionId: onlyReject.id,
        outcome: "invalid_option",
        applied: false,
        decisionStatus: "pending",
        optionId: null,
      }),
      expect.objectContaining({
        decisionId: custom.id,
        outcome: "decided",
        applied: true,
        decisionStatus: "approved",
        optionId: "confirm",
      }),
      expect.objectContaining({
        decisionId: customAllow.id,
        outcome: "decided",
        applied: true,
        decisionStatus: "approved",
        optionId: "always",
      }),
    ]);
    expect(batch.batch.status).toBe("partial");
    expect(batch.batch.summary).toBe("3 of 4 approved, 1 invalid_option");
    expect(batch.decisions.find((item) => item.id === onlyReject.id)?.status).toBe("pending");
    const onlyApprove = await make("Only approve", [{ id: "yes", kind: "approve", label: "Yes" }]);
    const rejected = await ledger.reviewBatch("ws", {
      decisionIds: [onlyApprove.id],
      action: "reject",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "batch-options-reject",
    });
    expect(rejected.batch.results[0]).toMatchObject({
      decisionId: onlyApprove.id,
      outcome: "invalid_option",
      applied: false,
      decisionStatus: "pending",
      optionId: null,
    });
    expect(rejected.batch.summary).toBe("0 of 1 rejected, 1 invalid_option");
  });

  it("tracks the last published decision status and defaults it for legacy snapshots", async () => {
    const { ledger, file } = await createLedgerWithFile();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
    const created = await ledger.createDecision("ws", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Publish status",
      subject: "publish status",
      createdBy: "chief",
    });
    expect(created.lastPublishedStatus).toBeNull();
    await ledger.markDecisionPublished("ws", created.id, "pending");
    expect(
      (await new Ledger(file).view("ws")).decisions.find((item) => item.id === created.id)
        ?.lastPublishedStatus,
    ).toBe("pending");
    const raw = JSON.parse(await readFile(file, "utf8")) as {
      workspaces: { ws: { decisions: Record<string, unknown>[] } };
    };
    delete raw.workspaces.ws.decisions[0]!.lastPublishedStatus;
    await writeFile(file, JSON.stringify(raw));
    expect(
      (await new Ledger(file).view("ws")).decisions.find((item) => item.id === created.id)
        ?.lastPublishedStatus,
    ).toBeNull();
  });

  it("records custom option selections as resolved and keeps legacy statuses readable", async () => {
    const { ledger, file } = await createLedgerWithFile();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
    const make = (title: string, kind: "choice" | "edit" | "retry" | "approve" | "reject") =>
      ledger.createDecision("ws", {
        spaceId: space.id,
        kind: "question",
        title,
        subject: title,
        options: [{ id: kind, kind, label: kind, scopePreview: "" }],
        createdBy: "chief",
      });
    const custom = await make("Custom", "edit");
    const batch = await ledger.reviewBatch("ws", {
      decisionIds: [custom.id],
      action: "approve",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "custom-batch",
    });
    expect(batch.batch).toMatchObject({
      status: "noop",
      summary: "0 of 1 approved, 1 invalid_option",
    });
    expect(batch.batch.results[0]).toMatchObject({
      outcome: "invalid_option",
      applied: false,
      decisionStatus: "pending",
      optionId: null,
    });
    const responded = await ledger.respondDecision("ws", custom.id, {
      optionId: "edit",
      note: "custom choice",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "custom-1",
    });
    expect(responded).toMatchObject({
      outcome: "decided",
      applied: true,
      decision: { status: "resolved", decision: { optionId: "edit" } },
    });
    expect(
      await ledger.respondDecision("ws", custom.id, {
        optionId: "edit",
        decidedBy: "user",
        source: "panel",
        idempotencyKey: "custom-1",
      }),
    ).toMatchObject({
      outcome: "replayed",
      applied: false,
      decision: { status: "resolved" },
    });
    expect(
      await ledger.respondDecision("ws", custom.id, {
        optionId: "retry",
        decidedBy: "other",
        source: "panel",
        idempotencyKey: "custom-2",
      }),
    ).toMatchObject({
      outcome: "already_decided",
      applied: false,
      decision: { status: "resolved" },
    });
    expect(
      await ledger.cancelDecision("ws", custom.id, { actor: "user", source: "panel" }),
    ).toMatchObject({
      outcome: "already_decided",
      applied: false,
      decision: { status: "resolved" },
    });

    const approved = await make("Approved", "approve");
    const rejected = await make("Rejected", "reject");
    await ledger.respondDecision("ws", approved.id, {
      optionId: "approve",
      decidedBy: "user",
      source: "panel",
    });
    await ledger.respondDecision("ws", rejected.id, {
      optionId: "reject",
      decidedBy: "user",
      source: "panel",
    });
    const view = await new Ledger(file).view("ws");
    expect(view.decisions.find((item) => item.id === custom.id)?.status).toBe("resolved");
    expect(
      view.audit.find(
        (item) => item.decisionId === custom.id && item.action === "decision.respond",
      ),
    ).toMatchObject({ result: "resolved", optionId: "edit" });
    expect(
      view.attention
        .filter((item) => item.decisionId === custom.id)
        .every((item) => item.state === "done"),
    ).toBe(true);
    expect(view.decisions.find((item) => item.id === approved.id)?.status).toBe("approved");
    expect(view.decisions.find((item) => item.id === rejected.id)?.status).toBe("rejected");
  });

  it("expires due decisions on view and keeps close idempotency keys", async () => {
    const { ledger, file } = await createLedgerWithFile();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
    const make = (title: string, expiresAt?: string) =>
      ledger.createDecision("ws", {
        spaceId: space.id,
        kind: "confirmation",
        title,
        subject: title,
        expiresAt,
        createdBy: "chief",
      });
    await expect(make("Bad date", "in 1 hour")).rejects.toThrow(/expiresAt/);
    const future = await make("Future", new Date(Date.now() + 60_000).toISOString());
    const past = await make("Past", new Date(Date.now() - 1000).toISOString());
    const view = await ledger.view("ws");
    expect(view.decisions.find((item) => item.id === past.id)).toMatchObject({ status: "expired" });
    expect(view.decisions.find((item) => item.id === future.id)).toMatchObject({
      status: "pending",
    });
    expect(
      view.attention.filter((item) => item.decisionId === past.id).map((item) => item.state),
    ).toEqual(["expired"]);
    expect(
      view.audit.filter((item) => item.decisionId === past.id).map((item) => item.action),
    ).toEqual(["decision.create", "decision.expire"]);

    const pastCancel = await make("Cancel after expiry", new Date(Date.now() - 1000).toISOString());
    const closed = await ledger.cancelDecision("ws", pastCancel.id, {
      actor: "user",
      source: "panel",
      idempotencyKey: "close-1",
    });
    expect(closed).toMatchObject({
      outcome: "closed",
      applied: true,
      decision: { status: "expired", closeIdempotencyKey: "close-1" },
    });
    expect(
      await ledger.cancelDecision("ws", pastCancel.id, {
        actor: "user",
        source: "panel",
        idempotencyKey: "close-1",
      }),
    ).toMatchObject({ outcome: "closed", applied: false, decision: { status: "expired" } });
    expect(
      await ledger.cancelDecision("ws", pastCancel.id, {
        actor: "user",
        source: "panel",
        idempotencyKey: "close-2",
      }),
    ).toMatchObject({ outcome: "already_closed", applied: false, decision: { status: "expired" } });

    const pastViewed = await make("Expired by view", new Date(Date.now() - 1000).toISOString());
    await ledger.view("ws");
    expect(
      await ledger.cancelDecision("ws", pastViewed.id, { actor: "user", source: "panel" }),
    ).toMatchObject({ outcome: "already_closed", applied: false, decision: { status: "expired" } });
    expect(
      await ledger.expireDecision("ws", pastViewed.id, { actor: "user", source: "panel" }),
    ).toMatchObject({ outcome: "already_closed", applied: false, decision: { status: "expired" } });

    const pending = await make("Cancel pending");
    expect(
      await ledger.cancelDecision("ws", pending.id, {
        actor: "user",
        source: "panel",
        idempotencyKey: "cancel-key",
      }),
    ).toMatchObject({ outcome: "closed", applied: true, decision: { status: "cancelled" } });
    expect(
      await ledger.cancelDecision("ws", pending.id, {
        actor: "user",
        source: "panel",
        idempotencyKey: "cancel-key",
      }),
    ).toMatchObject({ outcome: "closed", applied: false, decision: { status: "cancelled" } });
    expect(
      await ledger.cancelDecision("ws", pending.id, {
        actor: "user",
        source: "panel",
        idempotencyKey: "cancel-other",
      }),
    ).toMatchObject({ outcome: "already_closed", applied: false });
    expect(
      (await new Ledger(file).view("ws")).decisions.find((item) => item.id === pending.id)?.status,
    ).toBe("cancelled");
  });

  it("scopes decision create idempotency keys by space assignment and agent binding", async () => {
    const ledger = await createLedger();
    const firstSpace = await ledger.createSpace("ws", { name: "First", goal: "One" });
    const secondSpace = await ledger.createSpace("ws", { name: "Second", goal: "Two" });
    const makeTask = (spaceId: string, title: string) =>
      ledger.createAssignment("ws", {
        spaceId,
        title,
        brief: title,
        role: "worker",
        coordinatorAgentId: "chief",
      });
    const firstTask = await makeTask(firstSpace.id, "First task");
    const secondTask = await makeTask(firstSpace.id, "Second task");
    const base = {
      kind: "confirmation" as const,
      title: "Ask",
      subject: "ask",
      createdBy: "chief",
      idempotencyKey: "same-key",
    };
    const first = await ledger.createDecision("ws", {
      ...base,
      spaceId: firstSpace.id,
      assignmentId: firstTask.id,
      agentId: "child-1",
    });
    const retry = await ledger.createDecision("ws", {
      ...base,
      spaceId: firstSpace.id,
      assignmentId: firstTask.id,
      agentId: "child-1",
    });
    expect(retry.id).toBe(first.id);
    const otherSpace = await ledger.createDecision("ws", { ...base, spaceId: secondSpace.id });
    expect(otherSpace.id).not.toBe(first.id);
    expect(otherSpace).toMatchObject({ spaceId: secondSpace.id, assignmentId: null });
    const otherAssignment = await ledger.createDecision("ws", {
      ...base,
      spaceId: firstSpace.id,
      assignmentId: secondTask.id,
      agentId: "child-1",
    });
    expect(otherAssignment.id).not.toBe(first.id);
    expect(otherAssignment.assignmentId).toBe(secondTask.id);
    const otherAgent = await ledger.createDecision("ws", {
      ...base,
      spaceId: firstSpace.id,
      assignmentId: firstTask.id,
      agentId: "child-2",
    });
    expect(otherAgent.id).not.toBe(first.id);
    expect(otherAgent.agentId).toBe("child-2");
    expect((await ledger.view("ws")).decisions).toHaveLength(4);
  });

  it("rejects batch on an unknown workspace without creating a bucket", async () => {
    const { ledger, file } = await createLedgerWithFile();
    await expect(
      ledger.reviewBatch("missing", {
        decisionIds: ["missing-decision"],
        action: "approve",
        decidedBy: "user",
        source: "panel",
      }),
    ).rejects.toThrow("Unknown workspace.");
    expect(await ledger.workspaceIds()).toEqual([]);
    expect(await new Ledger(file).workspaceIds()).toEqual([]);
  });

  it("expires before batch option matching and supports expire idempotency keys", async () => {
    const ledger = await createLedger();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
    const expired = await ledger.createDecision("ws", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Expired no match",
      subject: "expired",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      options: [{ id: "no", kind: "reject", label: "No", scopePreview: "" }],
      createdBy: "chief",
    });
    const batch = await ledger.reviewBatch("ws", {
      decisionIds: [expired.id],
      action: "approve",
      decidedBy: "user",
      source: "panel",
      idempotencyKey: "expired-batch",
    });
    expect(batch.batch.results[0]).toMatchObject({
      decisionId: expired.id,
      outcome: "not_pending",
      applied: false,
      decisionStatus: "expired",
      optionId: null,
    });
    expect(batch.decisions[0]?.status).toBe("expired");
    const view = await ledger.view("ws");
    expect(
      view.audit.filter((item) => item.decisionId === expired.id).map((item) => item.action),
    ).toEqual(["decision.create", "decision.expire"]);

    const pending = await ledger.createDecision("ws", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Expire key",
      subject: "expire key",
      createdBy: "chief",
    });
    expect(
      await ledger.expireDecision("ws", pending.id, {
        actor: "user",
        source: "panel",
        idempotencyKey: "expire-key",
      }),
    ).toMatchObject({
      outcome: "closed",
      applied: true,
      decision: { status: "expired", closeIdempotencyKey: "expire-key" },
    });
    expect(
      await ledger.expireDecision("ws", pending.id, {
        actor: "user",
        source: "panel",
        idempotencyKey: "expire-key",
      }),
    ).toMatchObject({ outcome: "closed", applied: false, decision: { status: "expired" } });
    expect(
      await ledger.expireDecision("ws", pending.id, {
        actor: "user",
        source: "panel",
        idempotencyKey: "expire-other",
      }),
    ).toMatchObject({ outcome: "already_closed", applied: false, decision: { status: "expired" } });
  });

  it("does not clone or emit when no decisions are due", async () => {
    const ledger = await createLedger();
    const space = await ledger.createSpace("ws", { name: "Main", goal: "Decide" });
    const future = await ledger.createDecision("ws", {
      spaceId: space.id,
      kind: "confirmation",
      title: "Future",
      subject: "future",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdBy: "chief",
    });
    await ledger.createDecision("ws", {
      spaceId: space.id,
      kind: "confirmation",
      title: "No expiry",
      subject: "no expiry",
      createdBy: "chief",
    });
    let events = 0;
    ledger.subscribeAll(() => events++);
    expect(await ledger.expireDueDecisions("ws")).toEqual([]);
    const view = await ledger.view("ws");
    expect(events).toBe(0);
    expect(view.decisions.find((item) => item.id === future.id)?.status).toBe("pending");
    expect(view.decisions).toHaveLength(2);
  });
});
