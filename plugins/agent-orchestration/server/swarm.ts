import type { PaseoAgentHandle } from "@getpaseo/client";
import type { BoardPost, Member, SwarmMember } from "../shared/contracts.js";
import { errorText, type Execution } from "./execution.js";
import { readJson } from "./planning.js";

interface Seat {
  member: Member;
  create(): Promise<PaseoAgentHandle>;
  handle?: Promise<PaseoAgentHandle>;
  inbox: string[];
  job?: Promise<void>;
  switching?: boolean;
  requested: number;
  approved: number;
  verdict?: boolean;
}

export class LiveSwarm {
  private readonly seats = new Map<string, Seat>();
  private revision = 0;
  private notified = -1;
  private monitored = -1;

  constructor(private readonly ctx: Execution) {
    this.reserve({
      name: "monitor",
      kind: "monitor",
      brief:
        "When the entire team is idle before completion, identify the blocker and alert its owner on the board.",
    });
  }

  board() {
    return { coordinator: "coordinator", members: this.ctx.run.members, posts: this.ctx.run.posts };
  }

  identity(agentId: string) {
    if (this.ctx.parent.id === agentId) return "coordinator";
    for (const [name, seat] of this.seats) {
      if (seat.member.agentId === agentId && seat.member.status !== "retired") return name;
    }
    return undefined;
  }

  add(input: SwarmMember) {
    if (
      ["monitor", "coordinator", "all", "you"].includes(input.name) ||
      this.seats.has(input.name) ||
      [...this.seats.values()].some((s) => s.member.group === input.name)
    )
      throw new Error("Choose an unused member name.");
    if (
      input.group &&
      (input.group === input.name ||
        this.seats.has(input.group) ||
        ["all", "coordinator", "you"].includes(input.group))
    )
      throw new Error("Choose a group distinct from member names.");
    const seat = this.reserve({ ...input, kind: input.kind ?? "worker" });
    this.revision++;
    if (seat.member.kind === "worker") {
      this.ensureReviewers();
      this.wake(seat, input.brief);
    } else this.checkProgress();
    return this.board();
  }

  private reserve(input: Omit<SwarmMember, "kind"> & { kind: NonNullable<Member["kind"]> }) {
    const provider = input.provider ?? (input.profile ? undefined : this.ctx.parent.provider);
    const member: Member = {
      id: input.name,
      phase: 0,
      kind: input.kind,
      status: "waiting",
      group: input.group,
      provider,
      model:
        input.model ??
        (provider === this.ctx.parent.provider ? (this.ctx.parent.model ?? undefined) : undefined),
      brief: input.brief,
    };
    const seat: Seat = {
      member,
      inbox: [],
      requested: -1,
      approved: -1,
      create: () =>
        this.ctx.create(input.name, {
          key: input.name,
          workspace: input.workspace,
          provider: input.provider,
          type: input.profile,
          model: member.model,
        }),
    };
    this.seats.set(input.name, seat);
    this.ctx.run.members.push(member);
    // Create a sleeping agent's conversation on its first mention.
    this.record("coordinator", input.name, input.brief, [input.name]);
    return seat;
  }

  private ensureReviewers() {
    const workers = this.live("worker").length;
    let count = this.live("verifier").length;
    for (let serial = 1; count < Math.ceil(workers / 4); serial++) {
      const name = serial === 1 ? "verifier" : `verifier-${serial}`;
      if (this.seats.has(name)) continue;
      this.reserve({
        name,
        kind: "verifier",
        brief:
          "Independently inspect the assigned changes and run the appropriate tests. Post concrete issues to their authors, then review their fixes. Report a verdict with swarm_review.",
      });
      count++;
    }
  }

  private live(kind?: Member["kind"]) {
    return [...this.seats.values()].filter(
      (s) => s.member.status !== "retired" && (!kind || s.member.kind === kind),
    );
  }

  private record(from: string, to: string | undefined, text: string, recipients: string[]) {
    const posts = this.ctx.run.posts;
    const message: BoardPost = { id: posts.length + 1, at: Date.now(), from, to, text, recipients };
    posts.push(message);
    this.ctx.publish();
    return message;
  }

  post(from: string, text: string, to?: string) {
    const mentions = to
      ? to.split(/[\s,]+/).map((word) => word.replace(/^@/, ""))
      : [...text.matchAll(/(?:^|\s)@([a-z][a-z0-9-]*)\b/gi)].map((match) => match[1].toLowerCase());
    const recipients = new Set<string>();
    for (const name of mentions) {
      if (name === "all" || name === "coordinator") recipients.add("coordinator");
      const matches = this.live().filter(
        ({ member }) =>
          name === "all" ||
          member.id === name ||
          member.group === name ||
          (!member.group && member.id.replace(/-\d+$/, "") === name),
      );
      if (to && !matches.length && name !== "coordinator" && name !== "all")
        throw new Error("Unknown member or group: " + name);
      matches.forEach(({ member }) => recipients.add(member.id));
    }
    recipients.delete(from);
    this.record(from, to, text, [...recipients]);
    const message = `@${from}: ${text}`;
    for (const id of recipients) {
      if (id === "coordinator") this.notify(message, this.seats.get(from)?.member.agentId);
      else this.wake(this.seats.get(id)!, message);
    }
  }

  async remove(name: string) {
    const seat = this.seats.get(name);
    if (!seat || name === "monitor") throw new Error("Choose a removable swarm member.");
    if (seat.member.status === "retired") return;
    const handle = await seat.handle;
    if (handle) await this.ctx.retire(handle);
    seat.member.status = "retired";
    seat.inbox = [];
    this.revision++;
    this.record("coordinator", name, "Removed from the swarm.", []);
    this.ensureReviewers();
    this.checkProgress();
  }

  async setModel(name: string, model: string) {
    const seat = this.seats.get(name);
    if (!seat || seat.job || seat.switching || !["waiting", "failed"].includes(seat.member.status))
      throw new Error("Choose a waiting member.");
    seat.switching = true;
    try {
      const handle = await seat.handle;
      if (handle) {
        if (!handle.setModel) throw new Error("This Paseo host needs the SDK model-switch update.");
        await handle.setModel(model);
      }
      seat.member.model = model;
      if (seat.member.status === "failed")
        seat.inbox.push("Resume the assignment after the model change.");
      this.record("coordinator", name, "Model changed to " + model, []);
    } finally {
      seat.switching = false;
      this.drain(seat);
    }
  }

  review(name: string, approved: boolean, details: string) {
    const seat = this.seats.get(name);
    if (!seat || seat.member.kind !== "verifier" || !seat.job)
      throw new Error("Only an active verifier can submit a review.");
    seat.verdict = approved;
    this.record(name, "coordinator", details, ["coordinator"]);
  }

  finish(summary: string, success = true) {
    const workers = this.live("worker");
    if (
      success &&
      (!workers.length ||
        workers.some((s) => s.job || s.member.status !== "waiting") ||
        this.live("verifier").some((s) => s.job || s.approved !== this.revision))
    ) {
      throw new Error("Wait for the workers and independent verification before signing off.");
    }
    this.record("coordinator", undefined, summary, []);
    this.ctx.run.summary = summary;
    this.ctx.run.status = success ? "done" : "failed";
    if (!success) this.ctx.run.error = summary;
    this.ctx.publish();
  }

  private wake(seat: Seat, message: string) {
    if (seat.member.status === "retired") return;
    seat.inbox.push(message);
    this.drain(seat);
  }

  private drain(seat: Seat) {
    if (
      seat.job ||
      seat.switching ||
      !seat.inbox.length ||
      !this.running() ||
      seat.member.status === "retired"
    )
      return;
    seat.member.status = "running";
    seat.job = Promise.resolve()
      .then(() => this.runMember(seat))
      .catch((error: unknown) => {
        if (!this.running() || this.retired(seat)) return;
        seat.member.status = "failed";
        if (!seat.member.agentId) seat.handle = undefined;
        seat.member.error = errorText(error);
        this.record(seat.member.id, "coordinator", seat.member.error, ["coordinator"]);
        this.notify(seat.member.id + " failed: " + seat.member.error);
      })
      .finally(() => {
        seat.job = undefined;
        this.drain(seat);
        this.checkProgress();
      });
    this.ctx.publish();
  }

  private async runMember(seat: Seat) {
    if (!this.running() || this.retired(seat)) return;
    // Consume this delivery before starting an agent. A failed launch waits for a new message.
    const messages = seat.inbox.splice(0);
    const handle = await (seat.handle ??= seat.create());
    if (!this.running() || this.retired(seat)) return;
    if (!seat.member.agentId) {
      const agent = handle.current();
      seat.member.provider = agent?.provider ?? seat.member.provider;
      seat.member.model = agent?.model ?? seat.member.model;
    }
    seat.member.agentId = handle.id;
    seat.member.directory = handle.cwd ?? undefined;
    this.ctx.publish();
    messages.push(...seat.inbox.splice(0));
    seat.verdict = undefined;
    const prompt = [
      "You are @" + seat.member.id + " in the swarm. " + seat.member.brief,
      "Use swarm_read_board for context and swarm_post for communication. Include a concise report at the end of the turn.",
      ...messages,
    ].join("\n\n");
    const reply = await this.ctx.turn(handle, prompt, seat.member);
    if (!this.running() || this.retired(seat)) return;
    seat.member.result = { summary: reply };
    seat.member.status = "waiting";
    seat.member.error = undefined;
    if (seat.member.kind === "worker") this.revision++;
    if (seat.member.kind === "verifier") {
      if (seat.verdict === undefined) {
        try {
          const value = readJson(reply) as { approved?: unknown };
          seat.verdict = value?.approved === true;
        } catch {
          seat.verdict = false;
        }
      }
      seat.approved = seat.verdict ? seat.requested : -1;
    }
    this.record(seat.member.id, undefined, reply, []);
  }

  private retired(seat: Seat) {
    return seat.member.status === "retired";
  }
  private running() {
    return !this.ctx.signal.aborted && this.ctx.run.status === "running";
  }
  coordinatorIdle() {
    if (
      !this.running() ||
      this.notified !== this.revision ||
      this.monitored === this.revision ||
      this.live().some((s) => s.job)
    )
      return;
    this.monitored = this.revision;
    this.wake(
      this.seats.get("monitor")!,
      "The coordinator and all workers are idle before sign-off. Read the board and call on the appropriate member.",
    );
  }
  private notify(message: string, sender?: string) {
    void this.ctx.notify(message, sender).catch((error: unknown) => {
      if (this.running()) {
        this.ctx.run.error = errorText(error);
        this.ctx.publish();
      }
    });
  }

  private checkProgress() {
    if (!this.running()) return;
    const workers = this.live("worker");
    if (!workers.length || this.live().some((s) => s.job || s.switching)) return;
    const reviewers = this.live("verifier");
    const revision = this.revision;
    for (const [i, seat] of reviewers.entries()) {
      if (seat.requested === revision) continue;
      seat.requested = revision;
      const owners = workers
        .filter((_, index) => index % reviewers.length === i)
        .map((s) => s.member.id);
      this.wake(
        seat,
        "Review the work of " +
          owners.join(", ") +
          ". Read the board, inspect and test their changes, and submit swarm_review. If an author must fix something, address a board post to them.",
      );
    }
    if (reviewers.some((s) => s.job)) return;
    if (this.notified !== revision) {
      this.notified = revision;
      const ready =
        workers.every((s) => s.member.status === "waiting") &&
        reviewers.every((s) => s.approved === revision);
      this.notify(
        ready
          ? "The swarm's independent checks passed. Read the board, call swarm_finish, and summarize the result."
          : "The swarm is idle with unresolved work. Read the board and direct the team.",
      );
      if (!ready && this.monitored !== revision) {
        this.monitored = revision;
        this.wake(
          this.seats.get("monitor")!,
          "All members are idle before sign-off. Read the board and alert the appropriate member.",
        );
      }
    }
  }
}
