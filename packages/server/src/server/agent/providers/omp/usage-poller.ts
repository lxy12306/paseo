import type { AgentUsage } from "../../agent-sdk-types.js";
import {
  EMPTY_CUMULATIVE_USAGE,
  isCumulativeUsageAtLeast,
  mergeCumulativeUsage,
  resolveTurnUsage,
  type CumulativeUsage,
  type ResolvedTurnUsage,
} from "../usage-delta.js";
import type { OmpSessionStats } from "./rpc-types.js";

const MAX_REMEMBERED_TURNS = 50;

export interface OmpUsagePollScheduler {
  schedulePoll(callback: () => void): () => void;
}

interface OmpUsagePollerOptions {
  readStats(): Promise<OmpSessionStats>;
  /** Called when usage changes, with the stats it was read from. */
  onUsage(usage: AgentUsage, turnId: string | undefined, stats: OmpSessionStats): void;
  onPollError(error: unknown): void;
  scheduler?: OmpUsagePollScheduler;
}

function createScheduler(): OmpUsagePollScheduler {
  return {
    schedulePoll: (callback) => {
      const timer = setTimeout(callback, 3_000);
      return () => clearTimeout(timer);
    },
  };
}

function isSameUsage(left: AgentUsage, right: AgentUsage): boolean {
  return (
    left.inputTokens === right.inputTokens &&
    left.cachedInputTokens === right.cachedInputTokens &&
    left.outputTokens === right.outputTokens &&
    left.totalCostUsd === right.totalCostUsd &&
    left.contextWindowMaxTokens === right.contextWindowMaxTokens &&
    left.contextWindowUsedTokens === right.contextWindowUsedTokens
  );
}

export class OmpUsagePoller {
  private readonly scheduler: OmpUsagePollScheduler;
  private active = false;
  private closed = false;
  private generation = 0;
  private cancelScheduledPoll: (() => void) | null = null;
  private lastUsage: AgentUsage | null = null;
  private lastCumulative: CumulativeUsage = { ...EMPTY_CUMULATIVE_USAGE };
  private readonly turnBaselines = new Map<string, CumulativeUsage>();
  private activeTurnUsage: AgentUsage | null = null;
  private lastCompletedUsage: AgentUsage | null = null;
  private lastCompletedTurnId: string | undefined;
  private activeTurnId: string | undefined;
  private activeTurnKey: string | undefined;
  private nextTurnKey = 0;
  private readonly turnUsages = new Map<string, AgentUsage>();

  constructor(private readonly options: OmpUsagePollerOptions) {
    this.scheduler = options.scheduler ?? createScheduler();
  }

  startTurn(turnId?: string): void {
    if (this.closed || this.active) {
      return;
    }
    this.active = true;
    this.activeTurnId = turnId;
    this.activeTurnKey = turnId ?? `turn-${++this.nextTurnKey}`;
    this.rememberTurnBaseline(this.activeTurnKey, this.lastCumulative);
    this.lastUsage = null;
    this.activeTurnUsage = null;
    this.generation += 1;
    this.schedule(this.generation);
  }

  stopTurn(): void {
    this.active = false;
    this.invalidatePendingWork();
  }

  async completeTurn(turnId?: string): Promise<AgentUsage | undefined> {
    if (this.closed) {
      return undefined;
    }
    this.active = false;
    const completionGeneration = this.invalidatePendingWork();
    const turnKey = turnId ?? this.activeTurnId ?? this.activeTurnKey;
    const collected = turnKey
      ? (this.turnUsages.get(turnKey) ?? this.activeTurnUsage)
      : this.activeTurnUsage;
    if (turnKey && collected) this.rememberTurnUsage(turnKey, collected);
    let stats: OmpSessionStats;
    try {
      stats = await this.options.readStats();
    } catch {
      return collected ?? this.latestUsage(turnId);
    }
    if (this.closed) {
      return undefined;
    }
    const resolved = this.applyResolvedUsage(stats, turnKey, turnId, completionGeneration);
    const finalUsage = turnKey ? this.turnUsages.get(turnKey) : resolved.usage;
    const result = finalUsage ?? collected ?? resolved.usage;
    if (result) {
      this.lastCompletedUsage = result;
      this.lastCompletedTurnId = turnKey;
    }
    return result;
  }

  latestUsage(turnId?: string): AgentUsage | undefined {
    if (turnId) {
      const turnUsage = this.turnUsages.get(turnId);
      if (turnUsage) return turnUsage;
      if (this.activeTurnId === turnId) return this.activeTurnUsage ?? undefined;
      if (this.lastCompletedTurnId === turnId) return this.lastCompletedUsage ?? undefined;
      return undefined;
    }
    return this.activeTurnUsage ?? this.lastCompletedUsage ?? undefined;
  }

  async refresh(): Promise<void> {
    let stats: OmpSessionStats;
    try {
      stats = await this.options.readStats();
    } catch (error) {
      if (!this.closed) this.options.onPollError(error);
      return;
    }
    if (!this.closed) this.publishUsage(stats);
  }

  close(): void {
    this.closed = true;
    this.active = false;
    this.invalidatePendingWork();
    this.turnBaselines.clear();
    this.turnUsages.clear();
    this.lastCumulative = { ...EMPTY_CUMULATIVE_USAGE };
  }

  private invalidatePendingWork(): number {
    this.generation += 1;
    this.cancelScheduledPoll?.();
    this.cancelScheduledPoll = null;
    return this.generation;
  }

  private schedule(generation: number): void {
    this.cancelScheduledPoll = this.scheduler.schedulePoll(() => {
      this.cancelScheduledPoll = null;
      void this.poll(generation);
    });
  }

  private async poll(generation: number): Promise<void> {
    let stats: OmpSessionStats;
    try {
      stats = await this.options.readStats();
    } catch (error) {
      try {
        if (this.active && !this.closed && this.generation === generation) {
          this.options.onPollError(error);
        }
      } finally {
        if (this.active && !this.closed && this.generation === generation) {
          this.schedule(generation);
        }
      }
      return;
    }
    try {
      if (this.active && !this.closed && this.generation === generation) {
        this.publishUsage(stats);
      }
    } finally {
      if (this.active && !this.closed && this.generation === generation) {
        this.schedule(generation);
      }
    }
  }

  private takeChangedUsage(usage: AgentUsage | undefined): AgentUsage | undefined {
    if (!usage || (this.lastUsage && isSameUsage(this.lastUsage, usage))) {
      return undefined;
    }
    this.lastUsage = usage;
    return usage;
  }

  private rememberTurnUsage(turnKey: string, usage: AgentUsage): void {
    this.turnUsages.set(turnKey, usage);
    this.pruneTurnMap(this.turnUsages);
  }

  private rememberTurnBaseline(turnKey: string, baseline: CumulativeUsage): void {
    this.turnBaselines.set(turnKey, { ...baseline });
    this.pruneTurnMap(this.turnBaselines);
  }

  private pruneTurnMap<T>(map: Map<string, T>): void {
    if (map.size <= MAX_REMEMBERED_TURNS) return;
    for (const key of map.keys()) {
      if (map.size <= MAX_REMEMBERED_TURNS) break;
      if (key === this.activeTurnKey) continue;
      map.delete(key);
    }
  }

  private applyResolvedUsage(
    stats: OmpSessionStats,
    turnKey: string | undefined,
    turnId: string | undefined,
    completionGeneration: number,
  ): ResolvedTurnUsage {
    const resolved = resolveTurnUsage(stats, this.turnBaseline(turnKey));
    if (resolved.reset && turnKey) this.rememberTurnBaseline(turnKey, EMPTY_CUMULATIVE_USAGE);
    if (resolved.usage && turnKey) this.rememberTurnUsage(turnKey, resolved.usage);
    this.rememberCumulative(resolved.cumulative, resolved.reset, turnKey);
    if (this.generation === completionGeneration) {
      if (resolved.usage) this.publishUsage(stats, turnId);
    } else if (resolved.usage) {
      this.options.onUsage(resolved.usage, turnId, stats);
    }
    return resolved;
  }

  private turnBaseline(turnKey: string | undefined): CumulativeUsage {
    if (turnKey) {
      const baseline = this.turnBaselines.get(turnKey);
      if (baseline) return baseline;
    }
    return this.lastCumulative;
  }

  private rememberCumulative(cumulative: CumulativeUsage, reset: boolean, turnKey?: string): void {
    this.lastCumulative = reset
      ? { ...cumulative }
      : mergeCumulativeUsage(this.lastCumulative, cumulative);
    if (
      turnKey &&
      this.activeTurnKey &&
      this.activeTurnKey !== turnKey &&
      !this.turnUsages.has(this.activeTurnKey)
    ) {
      const activeBaseline = this.turnBaselines.get(this.activeTurnKey);
      if (reset) {
        this.rememberTurnBaseline(this.activeTurnKey, cumulative);
      } else if (!activeBaseline) {
        this.rememberTurnBaseline(this.activeTurnKey, cumulative);
      } else if (isCumulativeUsageAtLeast(cumulative, activeBaseline)) {
        this.rememberTurnBaseline(
          this.activeTurnKey,
          mergeCumulativeUsage(activeBaseline, cumulative),
        );
      }
    }
  }

  private publishUsage(stats: OmpSessionStats, turnId?: string): void {
    const turnKey = turnId ?? this.activeTurnId ?? this.activeTurnKey;
    const resolved = resolveTurnUsage(stats, this.turnBaseline(turnKey));
    if (resolved.reset && turnKey) this.rememberTurnBaseline(turnKey, EMPTY_CUMULATIVE_USAGE);
    this.rememberCumulative(resolved.cumulative, resolved.reset, turnKey);
    const usage = resolved.usage;
    if (!usage) return;
    this.activeTurnUsage = usage;
    if (turnKey) this.rememberTurnUsage(turnKey, usage);
    const changedUsage = this.takeChangedUsage(usage);
    if (changedUsage) {
      this.options.onUsage(changedUsage, turnId, stats);
    }
  }
}
