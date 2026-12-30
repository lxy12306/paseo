export const ACP_MODEL_CONFIG_ERROR =
  "Could not verify admission. Check the original Agent before retrying. ACP session does not expose model configuration";

const normalized = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * R21: the same failure can arrive from a failed child or be forwarded by a
 * parallel parent. Creation can fail before the admission wrapper is added.
 */
export function isAcpModelConfigFailure(error: unknown): boolean {
  const text = normalized(error instanceof Error ? error.message : String(error));
  return /(?:^|[\s:])ACP session does not expose model configuration\b/.test(text);
}

export function acpRecoveryCause(error: unknown): string {
  const text = normalized(error instanceof Error ? error.message : String(error));
  if (/permission|denied|not allowed|unauthorized|forbidden|权限/i.test(text)) return "permission";
  if (
    /incompatible|unsupported|does not support|configuration mismatch|not available|配置不兼容|不支持/i.test(
      text,
    )
  )
    return "incompatible";
  if (isAcpModelConfigFailure(error)) return "model-configuration";
  return "transient";
}

export function isPermanentAcpFailure(error: unknown): boolean {
  const cause = acpRecoveryCause(error);
  return cause === "permission" || cause === "incompatible";
}

export {
  acpProbeResultSchema,
  type AcpProbeResult,
  acpRecoveryStatus,
  type AcpRecoveryStatus,
  acpRecoveryEntrySchema,
  type AcpRecoveryEntry,
  acpRecoveryStateSchema,
  type AcpRecoveryState,
} from "../shared/acp-recovery.js";
import {
  acpProbeResultSchema,
  acpRecoveryEntrySchema,
  acpRecoveryStateSchema,
  type AcpProbeResult,
  type AcpRecoveryEntry,
  type AcpRecoveryState,
} from "../shared/acp-recovery.js";
export function recoveryKey(input: {
  runId: string;
  nodeKey: string;
  branch?: string;
  round: number;
  attempt: number;
}) {
  return [
    input.runId,
    input.nodeKey,
    input.branch ?? input.nodeKey,
    input.round,
    input.attempt,
  ].join("|");
}

export type AcpRoundReceipt = "completed" | "running" | "unknown" | "missing";

export interface AcpRoundReconcileInput {
  artifactVersionMatches: boolean;
  receipt: AcpRoundReceipt;
  sameSession: boolean;
  hasResult: boolean;
  /** The adapter confirmed the original session no longer exists. */
  sessionInvalid?: boolean;
  /** Result payload for a completed same-round/same-version child. */
  result?: string;
}

export interface AcpRoundReconcile {
  action: "reuse" | "track" | "query" | "dispatch" | "stale";
  reason: string;
}

/**
 * R17/R21 reconciliation: unknown receipt state is query-only, completed work
 * is reused only when it belongs to the same round and version, and an old
 * round's report is never borrowed.
 */
export function reconcileAcpRound(input: AcpRoundReconcileInput): AcpRoundReconcile {
  if (input.receipt === "completed") {
    if (input.hasResult && input.artifactVersionMatches)
      return { action: "reuse", reason: "completed-same-round-version" };
    if (!input.artifactVersionMatches)
      return { action: "query", reason: "completed-artifact-version-mismatch" };
    return { action: "query", reason: "completed-without-result" };
  }
  if (input.receipt === "running") return { action: "track", reason: "still-running" };
  if (input.receipt === "unknown") return { action: "query", reason: "unknown-receipt-query-only" };
  if (!input.sameSession) return { action: "query", reason: "missing-receipt-session-unknown" };
  return { action: "dispatch", reason: "confirmed-not-received" };
}

export interface AcpConfig {
  model: string;
  thinking?: string;
}

export interface AcpProbeRequest {
  model: string;
  thinking?: string;
  prompt: string;
  tools: "disabled";
  signal: AbortSignal;
}

export interface AcpProbeResponse {
  reply?: string;
  complete: boolean;
  model?: string;
  thinking?: string;
}

export interface AcpSessionAdapter {
  /** Resolve the original turn/round state before any probe or redispatch. */
  reconcileRound?(
    entry: AcpRecoveryEntry,
  ): Promise<AcpRoundReconcileInput | undefined> | AcpRoundReconcileInput | undefined;
  readConfig(): Promise<{ sessionId?: string; alive: boolean; config?: AcpConfig }>;
  setConfig(config: AcpConfig): Promise<void>;
  shortPrompt(request: AcpProbeRequest): Promise<AcpProbeResponse>;
}

export const ACP_PROBE_PROMPT =
  "Reply with OK and nothing else. Do not use tools, files, or project data.";

/** A model list is not a completed short prompt. */
export function validateAcpProbeResponse(
  response: AcpProbeResponse,
  expected: AcpConfig,
): { ok: boolean; error?: string } {
  if (!response.complete) return { ok: false, error: "The probe reply was incomplete." };
  const reply = (response.reply ?? "").trim();
  if (!reply) return { ok: false, error: "The probe returned no reply." };
  if (/^models?\s*[:=[]/i.test(reply))
    return { ok: false, error: "Listing models does not prove a completed reply." };
  if (response.model !== undefined && response.model !== expected.model)
    return { ok: false, error: "The probe answered with another model." };
  if (expected.thinking !== undefined && response.thinking !== expected.thinking)
    return { ok: false, error: "The probe answered with another thinking level." };
  return { ok: true };
}

export function acpBackoffDelay(failures: number, random = Math.random) {
  const base = Math.min(60_000, 500 * 2 ** Math.min(7, Math.max(0, failures - 1)));
  const jitter = 0.5 + random() * 0.5;
  return Math.min(60_000, Math.max(1, Math.round(base * jitter)));
}

export interface AcpRecoveryRegisterInput {
  runId: string;
  nodeKey: string;
  branch?: string;
  round: number;
  attempt: number;
  provider?: string;
  sessionId?: string;
  creationKey?: string;
  workspaceKey?: string;
  model: string;
  thinking?: string;
  cause: string;
  error?: string;
}

export interface AcpRecoveryControllerOptions {
  state?: AcpRecoveryState;
  now?: () => number;
  random?: () => number;
  onChange?: (state: AcpRecoveryState) => void;
  /** Resolves the original ACP session adapter for an entry. */
  adapter: (entry: AcpRecoveryEntry) => Promise<AcpSessionAdapter | undefined>;
  /** Called after a successful probe and duplicate-risk check. */
  recoverOriginal?: (entry: AcpRecoveryEntry) => Promise<"original" | "rebuild" | "done">;
  /** Optional extra check before claiming the original session is gone. */
  originalSessionAlive?: (entry: AcpRecoveryEntry) => Promise<boolean>;
  /** Adopt one valid completed result and continue the original workflow. */
  reusedResult?: (entry: AcpRecoveryEntry, result?: string) => Promise<void>;
  /** Create a replacement session with the same configuration. */
  rebuildSession?: (
    entry: AcpRecoveryEntry,
  ) => Promise<{ sessionId: string; model?: string; thinking?: string } | undefined>;
}

export class AcpRecoveryController {
  private state: AcpRecoveryState;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly controllers = new Map<string, AbortController>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private active = false;
  private canceled = false;

  constructor(private readonly options: AcpRecoveryControllerOptions) {
    this.state = { entries: options.state?.entries.map((entry) => ({ ...entry })) ?? [] };
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  snapshot(): AcpRecoveryState {
    return {
      entries: this.state.entries.map((entry) => ({
        ...entry,
        probe: entry.probe && { ...entry.probe },
      })),
    };
  }

  private update(entry: AcpRecoveryEntry) {
    const index = this.state.entries.findIndex((item) => item.id === entry.id);
    if (index === -1) this.state.entries.push({ ...entry });
    else this.state.entries[index] = { ...entry };
    this.options.onChange?.(this.snapshot());
  }

  /** Register once per failed child branch, round and attempt. */
  register(input: AcpRecoveryRegisterInput): { entry: AcpRecoveryEntry; created: boolean } {
    const id = recoveryKey(input);
    const existing = this.state.entries.find((entry) => entry.id === id);
    if (existing) return { entry: existing, created: false };
    const createdAt = this.now();
    const entry: AcpRecoveryEntry = {
      id,
      runId: input.runId,
      nodeKey: input.nodeKey,
      branch: input.branch ?? input.nodeKey,
      round: input.round,
      attempt: input.attempt,
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.creationKey ? { creationKey: input.creationKey } : {}),
      ...(input.workspaceKey ? { workspaceKey: input.workspaceKey } : {}),
      model: input.model,
      ...(input.thinking ? { thinking: input.thinking } : {}),
      status: "waiting",
      failures: 0,
      cause: input.cause,
      ...(input.error ? { lastError: input.error.slice(0, 2000) } : {}),
      nextRetryAt: createdAt + acpBackoffDelay(1, this.random),
      createdAt,
      updatedAt: createdAt,
    };
    this.state.entries.push(entry);
    this.options.onChange?.(this.snapshot());
    this.scheduleRetry(entry);
    return { entry, created: true };
  }

  private scheduleRetry(entry: AcpRecoveryEntry) {
    if (this.canceled || entry.nextRetryAt === undefined) return;
    const existing = this.timers.get(entry.id);
    if (existing) clearTimeout(existing);
    const wait = Math.max(1, entry.nextRetryAt - this.now());
    const timer = setTimeout(() => {
      this.timers.delete(entry.id);
      if (!this.canceled) this.start();
    }, wait);
    timer.unref?.();
    this.timers.set(entry.id, timer);
  }

  cancel() {
    this.canceled = true;
    this.active = false;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
    for (const entry of this.state.entries) {
      if (
        entry.status === "waiting" ||
        entry.status === "probing" ||
        entry.status === "recovered"
      ) {
        entry.status = "canceled";
        entry.nextRetryAt = undefined;
        entry.updatedAt = this.now();
      }
    }
    this.options.onChange?.(this.snapshot());
  }

  canceledState() {
    return this.canceled;
  }

  entriesFor(runId: string) {
    return this.state.entries.filter((entry) => entry.runId === runId);
  }

  private nextDue() {
    return this.state.entries
      .filter(
        (entry) =>
          entry.status === "waiting" &&
          (entry.nextRetryAt === undefined || entry.nextRetryAt <= this.now()),
      )
      .sort((a, b) => (a.nextRetryAt ?? 0) - (b.nextRetryAt ?? 0))[0];
  }

  private schedule() {
    if (this.canceled || this.active) return;
    const entry = this.nextDue();
    if (!entry) return;
    this.active = true;
    void this.probeEntry(entry).finally(() => {
      this.active = false;
      if (!this.canceled) this.schedule();
    });
  }

  /** Start processing due probes. Safe to call after each register/tick. */
  start() {
    if (this.canceled) return;
    this.schedule();
  }

  private async handleInvalidSession(entry: AcpRecoveryEntry) {
    const alive = await this.options.originalSessionAlive?.(entry);
    if (this.canceled) return;
    const rebuilt = alive === false ? await this.options.rebuildSession?.(entry) : undefined;
    if (this.canceled) return;
    if (!rebuilt) {
      entry.status = "waiting";
      entry.lastError = alive === false ? "rebuild-unavailable" : "original-session-still-valid";
      entry.nextRetryAt = this.now() + acpBackoffDelay(1, this.random);
      entry.updatedAt = this.now();
      this.update(entry);
      this.scheduleRetry(entry);
      return;
    }
    entry.previousSessionId = entry.sessionId;
    entry.rebuiltSessionId = rebuilt.sessionId;
    entry.sessionId = rebuilt.sessionId;
    entry.model = rebuilt.model ?? entry.model;
    entry.thinking = rebuilt.thinking ?? entry.thinking;
    entry.probe = {
      ok: true,
      model: entry.model,
      thinking: entry.thinking,
      reply: "rebuilt",
      at: this.now(),
    };
    entry.status = "recovered";
    entry.lastError = undefined;
    entry.nextRetryAt = undefined;
    entry.updatedAt = this.now();
    this.update(entry);
    if (this.canceled) return;
    if (this.options.recoverOriginal) await this.options.recoverOriginal(entry);
    if (this.canceled) return;
    if (!this.options.recoverOriginal) {
      entry.status = "done";
      entry.updatedAt = this.now();
      this.update(entry);
    }
  }

  // eslint-disable-next-line complexity
  private async probeEntry(target: AcpRecoveryEntry) {
    const entry = { ...target };
    if (this.canceled || entry.status !== "waiting") return;
    const controller = new AbortController();
    this.controllers.set(entry.id, controller);
    entry.status = "probing";
    entry.nextRetryAt = undefined;
    entry.updatedAt = this.now();
    this.update(entry);
    const expected: AcpConfig = {
      model: entry.model,
      ...(entry.thinking ? { thinking: entry.thinking } : {}),
    };
    try {
      const adapter = await this.options.adapter(entry);
      if (!adapter) throw new Error("The original ACP session is unavailable.");
      if (this.canceled || controller.signal.aborted) return;
      const roundInput = await adapter.reconcileRound?.(entry);
      if (this.canceled || controller.signal.aborted) return;
      if (roundInput) {
        const round = reconcileAcpRound(roundInput);
        if (
          round.action === "dispatch" &&
          roundInput.sessionInvalid &&
          roundInput.receipt === "missing" &&
          !roundInput.hasResult
        ) {
          await this.handleInvalidSession(entry);
          return;
        }
        if (round.action === "reuse") {
          entry.status = "done";
          entry.reusedResult = true;
          entry.lastError = undefined;
          entry.nextRetryAt = undefined;
          entry.updatedAt = this.now();
          this.update(entry);
          if (this.canceled) return;
          await this.options.reusedResult?.(entry, roundInput.result);
          return;
        }
        if (round.action !== "dispatch") {
          entry.status = "waiting";
          entry.lastError = round.reason;
          entry.nextRetryAt = this.now() + acpBackoffDelay(1, this.random);
          entry.updatedAt = this.now();
          this.update(entry);
          this.scheduleRetry(entry);
          return;
        }
      }
      const session = await adapter.readConfig();
      if (this.canceled || controller.signal.aborted) return;
      if (!session.alive) throw new Error("The original ACP session is not alive.");
      // Always read and set the original configuration; listing models is not enough.
      await adapter.setConfig(expected);
      if (this.canceled || controller.signal.aborted) return;
      const response = await adapter.shortPrompt({
        ...expected,
        prompt: ACP_PROBE_PROMPT,
        tools: "disabled",
        signal: controller.signal,
      });
      if (this.canceled || controller.signal.aborted) return;
      const valid = validateAcpProbeResponse(response, expected);
      if (!valid.ok) throw new Error(valid.error ?? "The probe failed.");
      entry.probe = {
        ok: true,
        model: response.model ?? expected.model,
        thinking: response.thinking ?? expected.thinking,
        reply: response.reply?.slice(0, 500),
        at: this.now(),
      };
      entry.status = "recovered";
      entry.updatedAt = this.now();
      this.update(entry);
      if (this.canceled) return;
      let outcome: "original" | "rebuild" | "done" = "original";
      if (this.options.recoverOriginal) {
        outcome = await this.options.recoverOriginal(entry);
      }
      if (this.canceled) return;
      if (outcome === "rebuild") {
        const alive = await this.options.originalSessionAlive?.(entry);
        if (this.canceled) return;
        if (alive !== false) {
          entry.status = "waiting";
          entry.lastError = "original-session-still-valid";
          entry.nextRetryAt = this.now() + acpBackoffDelay(1, this.random);
          entry.updatedAt = this.now();
          this.update(entry);
          this.scheduleRetry(entry);
          return;
        }
        const rebuilt = await this.options.rebuildSession?.(entry);
        if (!rebuilt) {
          entry.status = "waiting";
          entry.lastError = "rebuild-unavailable";
          entry.nextRetryAt = this.now() + acpBackoffDelay(1, this.random);
          entry.updatedAt = this.now();
          this.update(entry);
          this.scheduleRetry(entry);
          return;
        }
        entry.previousSessionId = entry.sessionId;
        entry.rebuiltSessionId = rebuilt.sessionId;
        entry.sessionId = rebuilt.sessionId;
        entry.model = rebuilt.model ?? entry.model;
        entry.thinking = rebuilt.thinking ?? entry.thinking;
      }
      if (outcome !== "original" || !this.options.recoverOriginal) {
        entry.status = "done";
        entry.updatedAt = this.now();
        this.update(entry);
      }
    } catch (error) {
      if (this.canceled || controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      if (isPermanentAcpFailure(error)) {
        entry.status = "manual";
        entry.cause = acpRecoveryCause(error);
        entry.lastError = message.slice(0, 2000);
        entry.probe = { ok: false, at: this.now(), error: message.slice(0, 500) };
        entry.nextRetryAt = undefined;
        entry.updatedAt = this.now();
        this.update(entry);
        return;
      }
      entry.failures += 1;
      entry.lastError = message.slice(0, 2000);
      entry.probe = { ok: false, at: this.now(), error: message.slice(0, 500) };
      entry.nextRetryAt = this.now() + acpBackoffDelay(entry.failures, this.random);
      entry.status = "waiting";
      entry.updatedAt = this.now();
      this.update(entry);
      this.scheduleRetry(entry);
    } finally {
      this.controllers.delete(entry.id);
    }
  }
}

export function acpRecoverySummary(entry: AcpRecoveryEntry) {
  return {
    branch: entry.branch,
    node: entry.nodeKey,
    round: entry.round,
    attempt: entry.attempt,
    status: entry.status,
    cause: entry.cause,
    failures: entry.failures,
    lastError: entry.lastError,
    probe: entry.probe,
    nextRetryAt: entry.nextRetryAt,
    sessionId: entry.sessionId,
    creationKey: entry.creationKey,
    workspaceKey: entry.workspaceKey,
    previousSessionId: entry.previousSessionId,
    rebuiltSessionId: entry.rebuiltSessionId,
  };
}
