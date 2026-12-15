import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
});
