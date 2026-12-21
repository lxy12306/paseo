/* eslint-disable complexity, no-nested-ternary -- Swarm coordination keeps policy, budget, evidence and restore branches together. */
import { randomUUID } from "node:crypto";
import type { PaseoAgent, PaseoAgentHandle } from "@getpaseo/client";
import type {
  BoardPost,
  Member,
  NeedsMeItem,
  StoredSwarmPolicy,
  SwarmBudget,
  SwarmCapabilities,
  SwarmEvidence,
  SwarmMember,
  SwarmPolicyRole,
  SwarmRuntimeState,
  SwarmUsage,
  SwarmVerdict,
} from "../shared/contracts.js";
import { maxBoardText } from "../shared/contracts.js";
import { errorText, type Execution, type TurnUsage, type WorkerTargetInfo } from "./execution.js";
import { readJson } from "./planning.js";
import { swarmCollaborationTools } from "./worker-config.js";

interface Seat {
  member: Member;
  config: {
    brief: string;
    group?: string;
    provider?: string;
    profile?: string;
    model?: string;
    workspace?: SwarmMember["workspace"];
    readOnly?: boolean;
    permissionMode?: string;
    toolsAllow?: string[];
    toolsDeny?: string[];
    mcpServers?: SwarmMember["mcpServers"];
  };
  create(): Promise<PaseoAgentHandle>;
  handle?: Promise<PaseoAgentHandle>;
  inbox: string[];
  delivering?: string[];
  job?: Promise<void>;
  switching?: boolean;
  requested: number;
  approved: number;
  verdict?: boolean;
}

function mergeUsage(current: SwarmUsage | undefined, incoming: TurnUsage | undefined): SwarmUsage {
  const next: SwarmUsage = { ...current };
  next.turns = (current?.turns ?? 0) + 1;
  if (!incoming) return next;
  for (const key of ["inputTokens", "cachedInputTokens", "outputTokens", "totalCostUsd"] as const) {
    const value = incoming[key];
    if (value !== undefined) next[key] = (current?.[key] ?? 0) + value;
  }
  for (const key of ["contextWindowMaxTokens", "contextWindowUsedTokens"] as const) {
    const value = incoming[key];
    if (value !== undefined) next[key] = value;
  }
  return next;
}

function memberMessage(from: string, text: string, trust: string, taint: string) {
  return `<agent-message from="${from}" trust="${trust}" taint="${taint}">\n${text}\n</agent-message>`;
}

function boundBoardText(text: string) {
  return text.length <= maxBoardText ? text : text.slice(0, maxBoardText - 1) + "…";
}

function hasStructuredEvidence(verdict: SwarmVerdict) {
  const evidence = verdict.evidence;
  return Boolean(
    evidence &&
    ((evidence.checks?.length ?? 0) > 0 ||
      evidence.diffRef ||
      evidence.commitRef ||
      evidence.ciRef),
  );
}

export class LiveSwarm {
  private readonly seats = new Map<string, Seat>();
  private revision = 0;
  private notified = -1;
  private monitored = -1;
  private budgetPaused = false;
  private budgetWarning = false;
  private readonly policy?: StoredSwarmPolicy;
  private readonly writes = new Set<Promise<void>>();

  constructor(
    private readonly ctx: Execution,
    policy?: StoredSwarmPolicy,
    snapshot?: SwarmRuntimeState,
  ) {
    this.policy = policy ?? ctx.run.policy;
    if (this.policy?.budget) this.ctx.run.budget ??= this.policy.budget;
    if (snapshot) {
      this.restoreSnapshot(snapshot);
      if (!this.seats.has("monitor")) this.reserveMonitor();
    } else {
      this.reserveMonitor();
      this.applyPolicyMembers();
      this.ensureReviewers();
    }
    this.ctx.run.swarm = this.snapshot();
    if (!snapshot && this.allowZeroWorkers() && this.requireEvidence()) this.checkProgress();
  }

  private restoreSnapshot(snapshot: SwarmRuntimeState) {
    this.revision = snapshot.revision;
    this.notified = snapshot.notified ?? -1;
    this.monitored = snapshot.monitored ?? -1;
    this.budgetPaused = Boolean(snapshot.budgetPaused);
    this.budgetWarning = Boolean(snapshot.budgetWarning);
    for (const member of this.ctx.run.members) {
      const saved = snapshot.seats?.[member.id];
      const config = {
        brief: member.brief ?? "Continue the swarm assignment.",
        group: member.group,
        provider: member.provider,
        profile: saved?.profile ?? member.profile,
        model: member.model,
        workspace: member.capabilities?.workspace,
        readOnly: member.capabilities?.readOnly,
        permissionMode: member.capabilities?.permissionMode,
        toolsAllow: member.capabilities?.toolsAllow,
        toolsDeny: member.capabilities?.toolsDeny,
        mcpServers: member.capabilities?.mcpServers,
      };
      const seat: Seat = {
        member,
        config,
        inbox: [...(saved?.inbox ?? [])],
        requested: saved?.requested ?? -1,
        approved: saved?.approved ?? -1,
        verdict: saved?.verdict,
        create: () => this.createSeat(member.id, config),
      };
      if (member.agentId) seat.handle = Promise.resolve(this.ctx.ref(member.agentId));
      if (["running", "starting", "permission"].includes(member.status)) member.status = "waiting";
      this.seats.set(member.id, seat);
    }
  }

  snapshot(): SwarmRuntimeState {
    const seats: NonNullable<SwarmRuntimeState["seats"]> = {};
    for (const [name, seat] of this.seats) {
      seats[name] = {
        inbox: [...seat.inbox],
        requested: seat.requested,
        approved: seat.approved,
        verdict: seat.verdict,
        generation: seat.member.generation,
        profile: seat.config.profile,
      };
    }
    return {
      revision: this.revision,
      notified: this.notified,
      monitored: this.monitored,
      budgetPaused: this.budgetPaused,
      budgetWarning: this.budgetWarning,
      seats,
    };
  }

  private emit(type: string, payload?: unknown, idempotencyKey?: string) {
    this.ctx.run.swarm = this.snapshot();
    const pending = this.ctx.persistSwarm?.(type, payload, idempotencyKey);
    if (pending) {
      const write = Promise.resolve(pending).catch((error: unknown) => {
        console.warn("Swarm persistence failed; keeping state in memory:", errorText(error));
      });
      this.writes.add(write);
      void write.finally(() => this.writes.delete(write));
    }
  }

  async flush() {
    await Promise.allSettled(this.writes);
  }

  async detach(timeoutMs = 5000) {
    const jobs = [...this.seats.values()].flatMap((seat) => (seat.job ? [seat.job] : []));
    if (jobs.length) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finished = await Promise.race([
        Promise.allSettled(jobs).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!finished) {
        console.warn(
          `Swarm detach timed out after ${timeoutMs}ms; saving the current snapshot and requeueing in-flight messages.`,
        );
        for (const seat of this.seats.values()) {
          if (!seat.job || !seat.delivering?.length) continue;
          seat.inbox.unshift(...seat.delivering);
          const count = seat.delivering.length;
          seat.delivering = undefined;
          this.emit("member.inbox.requeued", { memberId: seat.member.id, count });
        }
      }
    }
    await this.flush();
  }

  private roleFor(input: { name?: string; kind?: Member["kind"] }): SwarmPolicyRole | undefined {
    const roles = this.policy?.members ?? [];
    return (
      roles.find((role) => role.name === input.name || role.id === input.name) ??
      roles.find((role) => (role.role ?? "worker") === (input.kind ?? "worker"))
    );
  }

  private monitorRole() {
    return (this.policy?.members ?? []).find((role) => role.role === "monitor");
  }

  private reserveMonitor() {
    const role = this.monitorRole();
    return this.reserve(
      {
        name: "monitor",
        kind: "monitor",
        brief:
          role?.brief ??
          role?.duties ??
          "When the entire team is idle before completion, identify the blocker and alert its owner on the board.",
        group: role?.group,
        provider: role?.provider,
        profile: role?.profile,
        model: role?.model,
        workspace: role?.workspace,
        readOnly: role?.readOnly ?? true,
        permissionMode: role?.permissionMode,
        toolsAllow: role?.toolsAllow,
        toolsDeny: role?.toolsDeny,
        mcpServers: role?.mcpServers,
        idempotencyKey: "monitor",
      },
      role,
    );
  }

  private applyPolicyMembers() {
    const roles = [...(this.policy?.members ?? [])].sort((a, b) => {
      const rank = (role?: SwarmPolicyRole) =>
        (role?.role ?? "worker") === "verifier" ? 0 : (role?.role ?? "worker") === "worker" ? 1 : 2;
      return rank(a) - rank(b);
    });
    for (const role of roles) {
      const kind = role.role ?? "worker";
      if (kind === "monitor") continue;
      const count = role.count ?? 1;
      const base =
        (role.name ?? role.id ?? kind)
          .toLowerCase()
          .replace(/[^a-z0-9-]/g, "-")
          .replace(/^-+/, "")
          .replace(/^([0-9])/, "m$1")
          .slice(0, 40) || kind;
      for (let index = 0; index < count; index++) {
        let name = count === 1 ? base : `${base}-${index + 1}`;
        if (this.seats.has(name) || ["all", "you", "coordinator"].includes(name))
          name = `${base}-${index + 1}-${this.seats.size + 1}`;
        this.add({
          name,
          brief: role.brief ?? role.duties ?? `Work as @${name} on the swarm task.`,
          kind,
          group: role.group,
          provider: role.provider,
          profile: role.profile,
          model: role.model,
          workspace: role.workspace,
          readOnly: role.readOnly,
          permissionMode: role.permissionMode,
          toolsAllow: role.toolsAllow,
          toolsDeny: role.toolsDeny,
          mcpServers: role.mcpServers,
        });
      }
    }
  }

  board(input?: { sinceSeq?: number; limit?: number }) {
    const all = this.ctx.run.posts;
    const limit = input?.limit ?? 100;
    if (input?.sinceSeq === undefined) {
      const posts = all.slice(-limit);
      const nextSeq = posts.at(-1)?.seq ?? posts.at(-1)?.id ?? 0;
      return {
        coordinator: "coordinator",
        members: this.ctx.run.members,
        posts,
        total: all.length,
        nextSeq,
        hasMore: all.length > posts.length,
      };
    }
    const since = input.sinceSeq;
    const filtered = all.filter((post) => (post.seq ?? post.id) > since);
    const posts = filtered.slice(0, limit);
    const nextSeq = posts.length ? (posts.at(-1)?.seq ?? posts.at(-1)?.id ?? since) : since;
    return {
      coordinator: "coordinator",
      members: this.ctx.run.members,
      posts,
      total: all.length,
      nextSeq,
      hasMore: filtered.length > posts.length,
    };
  }

  identity(agentId: string) {
    if (this.ctx.parent.id === agentId) return "coordinator";
    for (const [name, seat] of this.seats) {
      if (seat.member.agentId === agentId && seat.member.status !== "retired") return name;
    }
    return undefined;
  }

  private assertCapacity(kind: Member["kind"], memberCount = 1) {
    const team = this.policy?.team;
    if (!team) return;
    if (
      kind === "worker" &&
      team.maxWorkers !== undefined &&
      this.live("worker").length + 1 > team.maxWorkers
    )
      throw new Error(`Policy team.maxWorkers (${team.maxWorkers}) would be exceeded.`);
    if (team.maxMembers !== undefined && this.live().length + memberCount > team.maxMembers)
      throw new Error(
        `Policy team.maxMembers (${team.maxMembers}) would be exceeded (monitor and verifiers count as members).`,
      );
  }

  add(input: SwarmMember) {
    const idempotencyKey = input.idempotencyKey;
    if (idempotencyKey) {
      const existing = [...this.seats.values()].find(
        (seat) => seat.member.idempotencyKey === idempotencyKey,
      );
      if (existing) return this.board();
    }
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
    const kind = input.kind ?? "worker";
    const neededVerifiers =
      kind === "worker"
        ? Math.max(
            0,
            Math.ceil((this.live("worker").length + 1) / 4) - this.live("verifier").length,
          )
        : 0;
    this.assertCapacity(kind, 1 + neededVerifiers);
    const role = this.roleFor({ name: input.name, kind });
    const merged: SwarmMember = {
      ...input,
      kind,
      brief:
        input.brief ?? role?.brief ?? role?.duties ?? `Work as @${input.name} on the swarm task.`,
      group: input.group ?? role?.group,
      provider: input.provider ?? (input.profile ? undefined : role?.provider),
      profile: input.profile ?? (input.provider ? undefined : role?.profile),
      model: input.model ?? role?.model,
      workspace: input.workspace ?? role?.workspace,
      readOnly: input.readOnly ?? role?.readOnly,
      permissionMode: input.permissionMode ?? role?.permissionMode,
      toolsAllow: input.toolsAllow ?? role?.toolsAllow,
      toolsDeny: input.toolsDeny ?? role?.toolsDeny,
      mcpServers: input.mcpServers ?? role?.mcpServers,
      idempotencyKey: idempotencyKey ?? input.name,
    };
    if (merged.provider && merged.profile) throw new Error("Choose a provider or a profile.");
    const seat = this.reserve({ ...merged, kind }, role);
    this.revision++;
    this.emit("member.added", { memberId: input.name, kind }, `member:${merged.idempotencyKey}`);
    if (seat.member.kind === "worker") {
      this.ensureReviewers();
      this.checkBudget();
      this.wake(seat, merged.brief);
    } else this.checkProgress();
    return this.board();
  }

  private reserve(
    input: Omit<SwarmMember, "kind"> & { kind: NonNullable<Member["kind"]> },
    role?: SwarmPolicyRole,
  ) {
    const provider = input.provider ?? (input.profile ? undefined : this.ctx.parent.provider);
    const readOnly = input.readOnly ?? (input.kind === "verifier" || input.kind === "monitor");
    const capabilities = this.buildCapabilities(
      {
        readOnly,
        permissionMode: input.permissionMode,
        toolsAllow: input.toolsAllow,
        toolsDeny: input.toolsDeny,
        mcpServers: input.mcpServers,
        workspace: input.workspace,
      },
      provider,
    );
    const member: Member = {
      id: input.name,
      phase: 0,
      kind: input.kind,
      role: role?.role ?? input.kind,
      generation: 1,
      idempotencyKey: input.idempotencyKey,
      status: "waiting",
      group: input.group,
      provider,
      profile: input.profile,
      model:
        input.model ??
        (provider === this.ctx.parent.provider ? (this.ctx.parent.model ?? undefined) : undefined),
      brief: input.brief,
      capabilities,
      permissionSnapshotAt: Date.now(),
      ...(role?.budget ? { budget: role.budget } : {}),
    };
    const config = {
      brief: input.brief,
      group: input.group,
      provider: input.provider,
      profile: input.profile,
      model: input.model,
      workspace: input.workspace,
      readOnly,
      permissionMode: input.permissionMode,
      toolsAllow: input.toolsAllow,
      toolsDeny: input.toolsDeny,
      mcpServers: input.mcpServers,
    };
    const seat: Seat = {
      member,
      config,
      inbox: [],
      requested: -1,
      approved: -1,
      create: () => this.createSeat(input.name, config),
    };
    this.seats.set(input.name, seat);
    this.ctx.run.members.push(member);
    // Create a sleeping agent's conversation on its first mention.
    this.record("coordinator", input.name, input.brief, [input.name]);
    return seat;
  }

  private buildCapabilities(
    input: {
      readOnly?: boolean;
      permissionMode?: string;
      toolsAllow?: string[];
      toolsDeny?: string[];
      mcpServers?: SwarmMember["mcpServers"];
      workspace?: SwarmMember["workspace"];
    },
    provider: string | undefined,
  ): SwarmCapabilities {
    const readOnly = input.readOnly ?? false;
    const hasAllow = Boolean(input.toolsAllow?.length);
    const hasDeny = Boolean(input.toolsDeny?.length);
    const hasTools = hasAllow || hasDeny;
    const toolsEnforced = hasAllow
      ? ["codex", "claude", "opencode"].includes(provider ?? "")
      : hasTools
        ? false
        : undefined;
    const notes = [
      ...(readOnly && provider !== "codex"
        ? [`Read-only is recorded but not enforced by provider "${provider ?? "unknown"}".`]
        : []),
      ...(hasTools && !hasAllow
        ? ["Tools deny list is recorded; host toolPolicy cannot express individual denials."]
        : []),
      ...(hasAllow && !toolsEnforced
        ? [
            `Tools allow list recorded but may not be enforced by provider "${provider ?? "unknown"}".`,
          ]
        : []),
      ...(hasAllow && toolsEnforced
        ? [
            hasDeny
              ? "Tools allow list mapped to host toolPolicy; deny entries filter the allowed list."
              : "Tools allow list mapped to host toolPolicy.",
            "Swarm collaboration tools (mcp:paseo/*) are auto-approved; host must support toolPolicyEvaluation (Paseo 0.21.0+).",
          ]
        : []),
    ];
    return {
      readOnly,
      permissionMode: input.permissionMode,
      toolsAllow: input.toolsAllow,
      toolsDeny: input.toolsDeny,
      mcpServers: input.mcpServers,
      workspace: input.workspace,
      ...(readOnly ? { enforced: provider === "codex" } : {}),
      ...(toolsEnforced !== undefined ? { toolsEnforced } : {}),
      ...(notes.length ? { notes } : {}),
    };
  }

  private refreshCapabilities(seat: Seat, provider: string | undefined, target?: WorkerTargetInfo) {
    if (provider) seat.member.provider = provider;
    if (target?.profile) seat.member.profile = target.profile;
    if (target?.model) seat.member.model = target.model;
    seat.member.capabilities = this.buildCapabilities(
      {
        readOnly: seat.config.readOnly,
        permissionMode: seat.config.permissionMode,
        toolsAllow: seat.config.toolsAllow,
        toolsDeny: seat.config.toolsDeny,
        mcpServers: seat.config.mcpServers,
        workspace: seat.config.workspace,
      },
      seat.member.provider,
    );
    seat.member.permissionSnapshotAt = Date.now();
  }

  private async resolveTarget(name: string, config: Seat["config"]): Promise<WorkerTargetInfo> {
    if (this.ctx.resolveWorker)
      return this.ctx.resolveWorker({
        key: name,
        provider: config.provider,
        type: config.profile,
        model: config.model,
      });
    const provider = config.provider ?? this.ctx.parent.provider;
    return {
      provider,
      model:
        config.model ??
        (provider === this.ctx.parent.provider ? (this.ctx.parent.model ?? undefined) : undefined),
      profile: config.profile,
      supportsMcpServers:
        provider === this.ctx.parent.provider
          ? this.ctx.parent.capabilities?.supportsMcpServers
          : undefined,
      modes: provider === this.ctx.parent.provider ? this.ctx.parent.availableModes : undefined,
    };
  }

  private async createSeat(name: string, config: Seat["config"]) {
    const seat = this.seats.get(name);
    const target = await this.resolveTarget(name, config);
    if (seat) this.refreshCapabilities(seat, target.provider, target);
    this.validateCapabilities(name, config, target);
    this.validateCollaborationTools(name, seat?.member.kind, config);
    const handle = await this.ctx.create(name, {
      key: name,
      workspace: config.workspace,
      provider: config.provider,
      type: config.profile,
      model: config.model,
      readOnly: config.readOnly,
      permissionMode: config.permissionMode,
      toolsAllow: config.toolsAllow,
      toolsDeny: config.toolsDeny,
      mcpServers: config.mcpServers,
      swarmKind: seat?.member.kind,
      generation: seat?.member.generation ?? 1,
    });
    const agent = handle.current();
    if (
      seat &&
      agent &&
      config.mcpServers &&
      Object.keys(config.mcpServers).length &&
      agent.capabilities?.supportsMcpServers === false
    ) {
      await this.ctx.retire(handle).catch(() => {});
      throw new Error(`Provider "${agent.provider}" does not support MCP servers for @${name}.`);
    }
    if (seat && agent) {
      this.refreshCapabilities(seat, agent.provider, {
        provider: agent.provider,
        model: agent.model ?? undefined,
        profile: seat.member.profile,
        supportsMcpServers: agent.capabilities?.supportsMcpServers,
        modes: agent.availableModes,
      });
    }
    return handle;
  }

  private validateCollaborationTools(
    name: string,
    kind: Member["kind"] | undefined,
    config: Seat["config"],
  ) {
    if (!config.toolsAllow?.length) return;
    const denied = (config.toolsDeny ?? []).map((value) => value.trim());
    for (const tool of swarmCollaborationTools(kind)) {
      if (
        denied.some(
          (value) =>
            value === tool ||
            value === `paseo/${tool}` ||
            value === `mcp:paseo/${tool}` ||
            value === `mcp:paseo:${tool}`,
        )
      )
        throw new Error(
          `Swarm collaboration tool "${tool}" (mcp:paseo/${tool}) is denied by toolsDeny for @${name}.`,
        );
    }
  }

  private validateCapabilities(name: string, config: Seat["config"], target: WorkerTargetInfo) {
    const provider = target.provider;
    if (config.mcpServers && Object.keys(config.mcpServers).length) {
      if (target.supportsMcpServers === false)
        throw new Error(`Provider "${provider}" does not support MCP servers for @${name}.`);
      if (target.supportsMcpServers === undefined)
        throw new Error(
          `Cannot verify MCP server support for provider "${provider}" for @${name}.`,
        );
    }
    if (config.permissionMode) {
      const modes =
        target.modes ??
        (provider === this.ctx.parent.provider ? this.ctx.parent.availableModes : undefined);
      if (!modes?.length)
        throw new Error(
          `Cannot verify permission mode "${config.permissionMode}" for provider "${provider}" for @${name}.`,
        );
      if (!modes.some((mode) => mode.id === config.permissionMode))
        throw new Error(
          `Provider "${provider}" does not offer permission mode "${config.permissionMode}" for @${name}.`,
        );
    }
  }

  private verifierPolicy() {
    const role = (this.policy?.members ?? []).find((candidate) => candidate.role === "verifier");
    const acceptance = this.policy?.acceptance;
    return {
      provider: acceptance?.verifierProvider ?? role?.provider,
      profile: acceptance?.verifierProfile ?? role?.profile,
      model: acceptance?.verifierModel ?? role?.model,
      readOnly: role?.readOnly ?? true,
      permissionMode: role?.permissionMode,
      toolsAllow: role?.toolsAllow,
      toolsDeny: role?.toolsDeny,
      mcpServers: role?.mcpServers,
      workspace: role?.workspace,
      group: role?.group,
      budget: role?.budget,
      brief: role?.brief ?? role?.duties,
    };
  }

  private ensureReviewers() {
    const workers = this.live("worker").length;
    let count = this.live("verifier").length;
    const verifier = this.verifierPolicy();
    const needed = Math.max(
      Math.ceil(workers / 4),
      this.allowZeroWorkers() && this.requireEvidence() ? 1 : 0,
    );
    for (let serial = 1; count < needed; serial++) {
      const name = serial === 1 ? "verifier" : `verifier-${serial}`;
      if (this.seats.has(name)) continue;
      this.reserve(
        {
          name,
          kind: "verifier",
          brief:
            verifier.brief ??
            "Independently inspect the assigned changes and run the appropriate tests. Post concrete issues to their authors, then review their fixes. Report a verdict with swarm_review.",
          provider: verifier.provider,
          profile: verifier.profile,
          model: verifier.model,
          readOnly: verifier.readOnly,
          permissionMode: verifier.permissionMode,
          toolsAllow: verifier.toolsAllow,
          toolsDeny: verifier.toolsDeny,
          mcpServers: verifier.mcpServers,
          workspace: verifier.workspace,
          group: verifier.group,
          idempotencyKey: name,
        },
        {
          role: "verifier",
          budget: verifier.budget,
        },
      );
      count++;
    }
  }

  private live(kind?: Member["kind"]) {
    return [...this.seats.values()].filter(
      (s) => s.member.status !== "retired" && (!kind || s.member.kind === kind),
    );
  }

  private record(
    from: string,
    to: string | undefined,
    text: string,
    recipients: string[],
    extra: Partial<BoardPost> = {},
  ) {
    const posts = this.ctx.run.posts;
    if (extra.idempotencyKey) {
      const existing = posts.find((post) => post.idempotencyKey === extra.idempotencyKey);
      if (existing) return existing;
    }
    const last = posts.at(-1);
    const seq = (last?.seq ?? last?.id ?? 0) + 1;
    const trusted = from === "You" || from === "coordinator";
    const boundedText = boundBoardText(text);
    const message: BoardPost = {
      id: posts.length + 1,
      seq,
      at: Date.now(),
      from,
      to,
      recipients,
      ...extra,
      text: boundedText,
      source: from === "You" ? "user" : trusted ? "coordinator" : "agent",
      trust: trusted ? "trusted" : "untrusted",
      taint: trusted ? "clean" : "tainted",
      sizeBytes: Buffer.byteLength(boundedText, "utf8"),
    };
    posts.push(message);
    this.emit("post.created", {
      id: message.id,
      seq: message.seq,
      from,
      to,
      idempotencyKey: message.idempotencyKey,
    });
    this.ctx.publish();
    return message;
  }

  post(from: string, text: string, to?: string, extra: Partial<BoardPost> = {}) {
    if (
      extra.idempotencyKey &&
      this.ctx.run.posts.some((post) => post.idempotencyKey === extra.idempotencyKey)
    )
      return;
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
    const { source: _source, trust: _trust, taint: _taint, ...allowedExtra } = extra;
    const message = this.record(from, to, text, [...recipients], allowedExtra);
    const textWithBoundary = memberMessage(
      from,
      message.text,
      message.trust ?? "unknown",
      message.taint ?? "clean",
    );
    const outbound = `@${from}: ${textWithBoundary}`;
    for (const id of recipients) {
      if (id === "coordinator") this.notify(outbound, this.seats.get(from)?.member.agentId);
      else this.wake(this.seats.get(id)!, outbound);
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
    this.emit("member.retired", { memberId: name });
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
      seat.config.model = model;
      if (seat.member.status === "failed")
        seat.inbox.push("Resume the assignment after the model change.");
      this.record("coordinator", name, "Model changed to " + model, []);
      this.emit("member.status", { memberId: name, model });
    } finally {
      seat.switching = false;
      this.drain(seat);
    }
  }

  review(name: string, approved: boolean, details: string, evidence?: SwarmEvidence) {
    const seat = this.seats.get(name);
    if (!seat || seat.member.kind !== "verifier" || !seat.job)
      throw new Error("Only an active verifier can submit a review.");
    const unverified = [...(evidence?.unverified ?? [])];
    const normalized: SwarmEvidence = { ...evidence };
    if (
      !evidence ||
      ((evidence.checks?.length ?? 0) === 0 &&
        !evidence.diffRef &&
        !evidence.commitRef &&
        !evidence.ciRef)
    ) {
      if (!unverified.length) unverified.push("No structured evidence submitted.");
    }
    if (unverified.length) normalized.unverified = unverified;
    const verdict: SwarmVerdict = {
      approved,
      revision: this.revision,
      reviewer: name,
      at: Date.now(),
      details,
      evidence: normalized,
      source: "tool",
      provider: seat.member.provider,
      model: seat.member.model,
    };
    seat.verdict = approved;
    seat.member.verdict = verdict;
    this.ctx.run.verdicts ??= [];
    this.ctx.run.verdicts.push(verdict);
    this.collectEvidenceRefs(normalized);
    this.emit("review.submitted", { verdict }, `review:${name}:${this.revision}:${verdict.at}`);
    this.record(name, "coordinator", details, ["coordinator"], {
      evidenceRefs: evidenceRefs(normalized)
        .slice(0, 50)
        .map((ref) => (ref.length <= 500 ? ref : ref.slice(0, 499) + "…")),
    });
  }

  private collectEvidenceRefs(evidence: SwarmEvidence) {
    const refs = evidenceRefs(evidence);
    if (!refs.length) return;
    this.ctx.run.evidenceRefs = [...new Set([...(this.ctx.run.evidenceRefs ?? []), ...refs])];
  }

  private allowZeroWorkers() {
    return this.policy?.acceptance?.allowZeroWorkers === true;
  }

  private requireEvidence() {
    return this.policy?.acceptance?.requireEvidence === true;
  }

  finish(summary: string, success = true) {
    const workers = this.live("worker");
    const verifiers = this.live("verifier");
    if (success) {
      if (!workers.length && !this.allowZeroWorkers())
        throw new Error(
          "Add at least one worker and wait for independent verification before signing off.",
        );
      if (
        workers.length &&
        (workers.some((s) => s.job || s.member.status !== "waiting") ||
          verifiers.some((s) => s.job || s.approved !== this.revision))
      ) {
        throw new Error("Wait for the workers and independent verification before signing off.");
      }
      if (!workers.length && verifiers.some((s) => s.job))
        throw new Error("Wait for the verifier before signing off.");
      if (this.requireEvidence()) this.assertVerifiedEvidence(verifiers);
    }
    this.record("coordinator", undefined, summary, []);
    this.ctx.run.summary = summary;
    this.ctx.run.status = success ? "done" : "failed";
    if (!success) this.ctx.run.error = summary;
    this.resolveNeedsMe(() => true);
    this.emit("run.finished", { success, summary });
    this.ctx.publish();
  }

  private assertVerifiedEvidence(verifiers: Seat[]) {
    const verdicts = (this.ctx.run.verdicts ?? []).filter(
      (candidate) => candidate.revision === this.revision,
    );
    if (!verifiers.length) {
      const verdict = verdicts.at(-1);
      if (!verdict?.approved)
        throw new Error(
          "The policy requires an approving verifier verdict for the current revision.",
        );
      if (!hasStructuredEvidence(verdict) || (verdict.evidence?.unverified?.length ?? 0) > 0)
        throw new Error("The policy requires verified evidence without unverified items.");
      return;
    }
    for (const seat of verifiers) {
      const verdict = verdicts.findLast((candidate) => candidate.reviewer === seat.member.id);
      if (!verdict?.approved)
        throw new Error(
          `The policy requires an approving verifier verdict from @${seat.member.id} for the current revision.`,
        );
      if (!hasStructuredEvidence(verdict) || (verdict.evidence?.unverified?.length ?? 0) > 0)
        throw new Error(
          `The policy requires verified evidence without unverified items from @${seat.member.id}.`,
        );
    }
  }

  private wake(seat: Seat, message: string) {
    if (seat.member.status === "retired") return;
    seat.inbox.push(message);
    this.checkBudget();
    this.drain(seat);
  }

  private drain(seat: Seat) {
    if (
      seat.job ||
      seat.switching ||
      !seat.inbox.length ||
      !this.running() ||
      this.budgetPaused ||
      seat.member.status === "retired"
    )
      return;
    seat.member.status = "running";
    seat.verdict = undefined;
    this.emit("member.status", { memberId: seat.member.id, status: "running" });
    seat.job = Promise.resolve()
      .then(() => this.runMember(seat))
      .catch((error: unknown) => {
        if (!this.running() || this.retired(seat)) return;
        seat.member.status = "failed";
        if (!seat.member.agentId) seat.handle = undefined;
        seat.member.error = errorText(error);
        const kind =
          seat.member.kind === "verifier" && /timed out/i.test(seat.member.error)
            ? "verifier-timeout"
            : "failed";
        this.addNeedsMe(kind, `@${seat.member.id} failed: ${seat.member.error}`, seat.member.id);
        this.emit("member.status", {
          memberId: seat.member.id,
          status: "failed",
          error: seat.member.error,
        });
        this.record(seat.member.id, "coordinator", seat.member.error, ["coordinator"]);
        this.notify(seat.member.id + " failed: " + seat.member.error);
      })
      .finally(() => {
        seat.job = undefined;
        if (seat.member.status !== "failed") this.drain(seat);
        this.checkProgress();
      });
    this.ctx.publish();
  }

  private async ensureSeatHandle(seat: Seat) {
    if (seat.handle) {
      const existing = await seat.handle;
      let stale = false;
      if (typeof existing.refresh === "function") {
        try {
          const refreshed = await existing.refresh();
          if (!refreshed?.agent || refreshed.agent.archivedAt) stale = true;
        } catch {
          stale = false;
        }
      } else if (existing.current?.()?.archivedAt) stale = true;
      if (!stale) return existing;
      seat.handle = undefined;
      seat.member.agentId = undefined;
      seat.member.generation = (seat.member.generation ?? 1) + 1;
    }
    const handle = await seat.create();
    seat.handle = Promise.resolve(handle);
    return handle;
  }

  private async runMember(seat: Seat) {
    if (!this.running() || this.retired(seat)) return;
    // Consume this delivery before starting an agent. A failed launch waits for a new message.
    const messages = seat.inbox.splice(0);
    seat.delivering = messages;
    let delivered = false;
    try {
      const handle = await this.ensureSeatHandle(seat);
      if (!this.running() || this.retired(seat)) return;
      if (!seat.member.agentId) {
        const agent = handle.current();
        seat.member.provider = agent?.provider ?? seat.member.provider;
        seat.member.model = agent?.model ?? seat.member.model;
        seat.member.agentId = handle.id;
        seat.member.generation = seat.member.generation ?? 1;
        this.emit("member.spawned", {
          memberId: seat.member.id,
          agentId: seat.member.agentId,
        });
      }
      seat.member.directory = handle.cwd ?? undefined;
      seat.member.status = "running";
      this.ctx.publish();
      messages.push(...seat.inbox.splice(0));
      const rules = this.policy?.acceptance?.rules ?? [];
      const extra = [
        ...(seat.member.capabilities?.workspace === "branch"
          ? [
              "Your workspace is an isolated Git branch. Commit your changes and include the commit SHA as commitRef in your report or board post so the verifier can inspect them.",
            ]
          : []),
        ...(seat.member.kind === "verifier"
          ? [
              `Inspect the workers' changes and run tests. Your working directory is ${seat.member.directory ?? this.ctx.parent.cwd}. If you cannot see a worker's changes, mark the verdict unverified with swarm_review evidence.`,
              ...(this.requireEvidence()
                ? [
                    "This policy requires structured evidence in swarm_review; include checks/diffRef/commitRef.",
                  ]
                : []),
            ]
          : []),
        ...rules,
      ];
      const prompt = [
        "You are @" + seat.member.id + " in the swarm. " + seat.member.brief,
        "Use swarm_read_board for context and swarm_post for communication. Include a concise report at the end of the turn.",
        ...extra,
        ...messages,
      ].join("\n\n");
      const result = this.ctx.turnWithUsage
        ? await this.ctx.turnWithUsage(handle, prompt, seat.member)
        : { text: await this.ctx.turn(handle, prompt, seat.member) };
      const reply = result.text;
      if (!this.running() || this.retired(seat)) return;
      delivered = true;
      seat.delivering = undefined;
      this.resolveNeedsMe(
        (item) => item.kind === "continuation" && item.memberId === seat.member.id,
      );
      seat.member.result = { summary: reply };
      seat.member.status = "waiting";
      seat.member.error = undefined;
      this.recordUsage(seat, result.usage);
      if (seat.member.kind === "worker") this.revision++;
      if (seat.member.kind === "verifier") {
        if (seat.verdict === undefined) {
          try {
            const value = readJson(reply) as { approved?: unknown };
            seat.verdict = value?.approved === true;
          } catch {
            seat.verdict = false;
          }
          const verdict: SwarmVerdict = {
            approved: seat.verdict,
            revision: this.revision,
            reviewer: seat.member.id,
            at: Date.now(),
            details: reply,
            source: "json-fallback",
            evidence: { unverified: ["Approved from reply JSON without swarm_review evidence."] },
            provider: seat.member.provider,
            model: seat.member.model,
          };
          seat.member.verdict = verdict;
          this.ctx.run.verdicts ??= [];
          this.ctx.run.verdicts.push(verdict);
        }
        seat.approved = seat.verdict ? seat.requested : -1;
      }
      this.emit("member.status", { memberId: seat.member.id, status: "waiting" });
      this.record(seat.member.id, undefined, reply, []);
      this.checkBudget();
    } finally {
      if (!delivered && messages.length && !this.retired(seat) && seat.delivering === messages) {
        seat.delivering = undefined;
        seat.inbox.unshift(...messages);
        this.emit("member.inbox.requeued", {
          memberId: seat.member.id,
          count: messages.length,
        });
        if (this.running()) {
          this.addNeedsMe(
            "continuation",
            `@${seat.member.id} has ${messages.length} queued message(s) to continue.`,
            seat.member.id,
          );
        }
      }
    }
  }

  private recordUsage(seat: Seat, usage: TurnUsage | undefined) {
    seat.member.usage = mergeUsage(seat.member.usage, usage);
    this.ctx.run.usage = mergeUsage(this.ctx.run.usage, usage);
    this.emit("usage.updated", {
      memberId: seat.member.id,
      memberUsage: seat.member.usage,
      runUsage: this.ctx.run.usage,
    });
  }

  private budgetRatios(budget: SwarmBudget) {
    const usage = this.ctx.run.usage;
    const ratios: Array<{ label: string; ratio: number }> = [];
    if (budget.maxTokens !== undefined) {
      const hasTokens = usage?.inputTokens !== undefined || usage?.outputTokens !== undefined;
      if (hasTokens) {
        const tokens = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
        ratios.push({
          label: `tokens ${tokens}/${budget.maxTokens}`,
          ratio: tokens / budget.maxTokens,
        });
      }
    }
    if (budget.maxCostUsd !== undefined && usage?.totalCostUsd !== undefined)
      ratios.push({
        label: `cost $${usage.totalCostUsd.toFixed(4)}/$${budget.maxCostUsd}`,
        ratio: usage.totalCostUsd / budget.maxCostUsd,
      });
    if (budget.maxTurns !== undefined && usage?.turns !== undefined)
      ratios.push({
        label: `turns ${usage.turns}/${budget.maxTurns}`,
        ratio: usage.turns / budget.maxTurns,
      });
    if (budget.maxWallClockMs !== undefined && this.ctx.run.startedAt !== undefined) {
      const elapsed = Date.now() - this.ctx.run.startedAt;
      ratios.push({
        label: `time ${elapsed}ms/${budget.maxWallClockMs}ms`,
        ratio: elapsed / budget.maxWallClockMs,
      });
    }
    return ratios;
  }

  checkBudget() {
    const budget = this.ctx.run.budget;
    if (!budget) return false;
    const ratios = this.budgetRatios(budget);
    const worst = ratios.reduce<{ label: string; ratio: number } | undefined>(
      (current, entry) => (!current || entry.ratio > current.ratio ? entry : current),
      undefined,
    );
    if (!worst) return this.budgetPaused;
    if (worst.ratio >= 1) {
      if (!this.budgetPaused) {
        this.budgetPaused = true;
        this.addNeedsMe(
          "budget",
          `Swarm budget exceeded (${worst.label}). Increase the budget to continue.`,
        );
        this.emit("budget.exceeded", { label: worst.label, ratio: worst.ratio });
      }
      return true;
    }
    const soft = budget.softRatio ?? 0.8;
    if (worst.ratio >= soft && !this.budgetWarning) {
      this.budgetWarning = true;
      this.emit("budget.warning", { label: worst.label, ratio: worst.ratio });
      this.notify(`Swarm budget is nearing its limit (${worst.label}).`);
    }
    return false;
  }

  setBudget(budget: SwarmBudget) {
    this.ctx.run.budget = budget;
    this.budgetPaused = false;
    this.budgetWarning = false;
    this.resolveNeedsMe((item) => item.kind === "budget");
    this.emit("budget.updated", { budget });
    if (!this.checkBudget()) {
      for (const seat of this.seats.values()) if (seat.inbox.length) this.drain(seat);
      this.checkProgress();
    }
    this.ctx.publish();
  }

  addNeedsMe(kind: NeedsMeItem["kind"], summary: string, memberId?: string) {
    const items = (this.ctx.run.needsMe ??= []);
    const existing = items.find(
      (item) =>
        item.status === "open" &&
        item.kind === kind &&
        (memberId === undefined || item.memberId === memberId),
    );
    if (existing) return existing;
    const item: NeedsMeItem = {
      id: randomUUID(),
      kind,
      memberId,
      summary,
      status: "open",
      createdAt: Date.now(),
      revision: this.revision,
    };
    items.push(item);
    this.emit("needsme.updated", { item });
    this.ctx.publish();
    return item;
  }

  private resolveNeedsMe(match: (item: NeedsMeItem) => boolean) {
    let changed = false;
    for (const item of this.ctx.run.needsMe ?? []) {
      if (item.status !== "open" || !match(item)) continue;
      item.status = "resolved";
      item.resolvedAt = Date.now();
      changed = true;
    }
    if (changed) {
      this.emit("needsme.updated", { resolved: true });
      this.ctx.publish();
    }
  }

  notePermission(memberId: string, pending: boolean) {
    const seat = this.seats.get(memberId);
    if (!seat) return;
    if (pending) {
      seat.member.status = "permission";
      this.addNeedsMe("permission", `@${memberId} needs permission approval.`, memberId);
      this.emit("permission.requested", { memberId });
      this.ctx.publish();
    } else {
      this.resolveNeedsMe((item) => item.kind === "permission" && item.memberId === memberId);
    }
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
      this.budgetPaused ||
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
    if (!this.running() || this.budgetPaused) return;
    const workers = this.live("worker");
    if (!workers.length && !this.allowZeroWorkers()) return;
    if (this.live().some((s) => s.job || s.switching)) return;
    const reviewers = this.live("verifier");
    const revision = this.revision;
    for (const [i, seat] of reviewers.entries()) {
      const owners = workers
        .filter((_, index) => index % reviewers.length === i)
        .map((s) => s.member.id);
      const prompt = owners.length
        ? "Review the work of " +
          owners.join(", ") +
          ". Read the board, inspect and test their changes, and submit swarm_review. If an author must fix something, address a board post to them."
        : "Review the coordinator's work on the board, inspect and test it, and submit swarm_review with evidence.";
      const hasCurrentVerdict =
        seat.verdict !== undefined && seat.member.verdict?.revision === revision;
      const delivered =
        seat.approved === revision ||
        hasCurrentVerdict ||
        seat.inbox.length > 0 ||
        Boolean(seat.job) ||
        Boolean(seat.switching) ||
        ["running", "starting", "permission", "failed"].includes(seat.member.status);
      if (seat.requested === revision) {
        if (delivered) continue;
        // The request was persisted before its wake/drain was delivered. Resume it without
        // emitting a duplicate review.requested event.
        this.wake(seat, prompt);
        continue;
      }
      seat.verdict = undefined;
      seat.requested = revision;
      this.emit("review.requested", {
        verifier: seat.member.id,
        revision,
        owners,
      });
      this.wake(seat, prompt);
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
      if (ready) {
        this.addNeedsMe(
          "needs-signoff",
          "Independent checks passed; waiting for coordinator sign-off.",
        );
      } else if (this.monitored !== revision) {
        this.monitored = revision;
        this.wake(
          this.seats.get("monitor")!,
          "All members are idle before sign-off. Read the board and alert the appropriate member.",
        );
      }
    }
  }

  async reconcile() {
    let agents: PaseoAgent[] = [];
    try {
      agents = (await this.ctx.listAgents?.()) ?? [];
    } catch {
      agents = [];
    }
    for (const seat of this.seats.values()) {
      if (seat.member.status === "retired") continue;
      const member = seat.member;
      let chosen: PaseoAgent | undefined;
      if (member.agentId) {
        const refreshed = await this.ctx
          .ref(member.agentId)
          .refresh()
          .catch(() => null);
        if (refreshed?.agent && !refreshed.agent.archivedAt) chosen = refreshed.agent;
      }
      const candidates = agents.filter(
        (agent) =>
          agent.labels?.["agent-orchestration/run"] === this.ctx.run.id &&
          agent.labels?.["agent-orchestration/member"] === member.id &&
          !agent.archivedAt,
      );
      if (candidates.length > 1) {
        this.addNeedsMe(
          "duplicate",
          `Multiple agents found for @${member.id}: ${candidates.map((agent) => agent.id).join(", ")}.`,
          member.id,
        );
      }
      if (!chosen)
        chosen = candidates.find((agent) => agent.id === member.agentId) ?? candidates[0];
      if (chosen) {
        member.agentId = chosen.id;
        member.provider = chosen.provider ?? member.provider;
        member.model = chosen.model ?? member.model;
        member.directory = chosen.cwd ?? member.directory;
        seat.handle = Promise.resolve(this.ctx.ref(chosen.id));
        if (
          member.error === "Agent not found after restore. Re-add the member or resend its brief."
        ) {
          member.error = undefined;
          member.status = "waiting";
        }
      } else if (member.agentId) {
        member.status = "failed";
        member.error = "Agent not found after restore. Resend its brief to rebuild it.";
        member.agentId = undefined;
        member.generation = (member.generation ?? 1) + 1;
        seat.handle = undefined;
        this.addNeedsMe("failed", `@${member.id}: ${member.error}`, member.id);
      }
    }
    const pending = [...this.seats.values()].filter(
      (seat) => seat.inbox.length > 0 && !this.retired(seat),
    );
    for (const seat of pending) {
      const rebuild = seat.member.status === "failed" && !seat.member.agentId && !seat.handle;
      if (seat.member.status === "failed" && !rebuild) continue;
      if (seat.member.status !== "waiting") seat.member.status = "waiting";
      this.addNeedsMe(
        "continuation",
        `@${seat.member.id} has ${seat.inbox.length} queued message(s) to continue after restore.`,
        seat.member.id,
      );
    }
    this.emit("run.reconciled", {
      members: this.ctx.run.members.map((member) => ({
        id: member.id,
        agentId: member.agentId,
        status: member.status,
      })),
    });
    for (const seat of pending) {
      if (seat.member.status === "waiting") this.drain(seat);
    }
    if (this.running()) {
      this.ensureReviewers();
      const reviewers = this.live("verifier");
      const needsReview =
        (this.allowZeroWorkers() && this.requireEvidence()) ||
        (this.live("worker").length === 0 && reviewers.length > 0) ||
        reviewers.some(
          (seat) =>
            seat.member.status === "waiting" &&
            (seat.requested !== this.revision ||
              (seat.approved !== this.revision &&
                !(seat.verdict !== undefined && seat.member.verdict?.revision === this.revision) &&
                seat.inbox.length === 0)),
        );
      if (needsReview) this.checkProgress();
    }
    await this.flush();
  }
}

function evidenceRefs(evidence: SwarmEvidence) {
  const refs = [
    ...(evidence.checks ?? []).flatMap((check) => (check.outputRef ? [check.outputRef] : [])),
    ...(evidence.diffRef ? [evidence.diffRef] : []),
    ...(evidence.commitRef ? [evidence.commitRef] : []),
    ...(evidence.ciRef ? [evidence.ciRef] : []),
  ];
  return refs;
}
