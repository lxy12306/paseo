import type { AgentUsage } from "../agent-sdk-types.js";

/**
 * Cumulative session totals reported by Pi/OMP stats. A missing property means the provider did
 * not report that counter (for example the `get_state` fallback only reports context usage),
 * which is distinct from a reported zero.
 */
export interface CumulativeUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
}

export const EMPTY_CUMULATIVE_USAGE: CumulativeUsage = {};

export interface UsageStatsLike {
  tokens?: {
    input?: number;
    output?: number;
    cacheRead?: number;
  };
  cost?: number;
  contextUsage?: {
    tokens?: number | null;
    contextWindow?: number | null;
  };
}

export interface ResolvedTurnUsage {
  usage?: AgentUsage;
  cumulative: CumulativeUsage;
  reset: boolean;
}

function reportedNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

export function cumulativeUsageFromStats(stats: UsageStatsLike): CumulativeUsage {
  const inputTokens = reportedNumber(stats.tokens?.input);
  const cachedInputTokens = reportedNumber(stats.tokens?.cacheRead);
  const outputTokens = reportedNumber(stats.tokens?.output);
  const totalCostUsd = reportedNumber(stats.cost);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
  };
}

export function mergeCumulativeUsage(
  base: CumulativeUsage,
  update: CumulativeUsage,
): CumulativeUsage {
  const next: CumulativeUsage = { ...base };
  if (update.inputTokens !== undefined) next.inputTokens = update.inputTokens;
  if (update.cachedInputTokens !== undefined) next.cachedInputTokens = update.cachedInputTokens;
  if (update.outputTokens !== undefined) next.outputTokens = update.outputTokens;
  if (update.totalCostUsd !== undefined) next.totalCostUsd = update.totalCostUsd;
  return next;
}

function fieldsAtLeast(
  current: CumulativeUsage,
  baseline: CumulativeUsage,
  predicate: (current: number, baseline: number) => boolean,
): boolean {
  const pairs: Array<[number | undefined, number | undefined]> = [
    [current.inputTokens, baseline.inputTokens],
    [current.cachedInputTokens, baseline.cachedInputTokens],
    [current.outputTokens, baseline.outputTokens],
    [current.totalCostUsd, baseline.totalCostUsd],
  ];
  return pairs.every(
    ([value, base]) => value === undefined || base === undefined || predicate(value, base),
  );
}

export function isCumulativeUsageAtLeast(
  current: CumulativeUsage,
  baseline: CumulativeUsage,
): boolean {
  return fieldsAtLeast(current, baseline, (value, base) => value >= base);
}

function isCumulativeUsageReset(current: CumulativeUsage, baseline: CumulativeUsage): boolean {
  return !fieldsAtLeast(current, baseline, (value, base) => value >= base);
}

function deltaField(
  current: number | undefined,
  baseline: number | undefined,
  reset: boolean,
  precision?: number,
): number | undefined {
  if (current === undefined) return undefined;
  const effectiveBaseline = reset ? 0 : (baseline ?? 0);
  const delta = Math.max(0, current - effectiveBaseline);
  return precision === undefined ? delta : Math.round(delta * precision) / precision;
}

/**
 * Pi and OMP report cumulative session totals. Convert one snapshot into this turn's delta,
 * keeping the context window fields as a replacement snapshot. Only reported token/cost fields
 * are differenced or emitted; missing fields inherit the previous cumulative baseline.
 */
export function resolveTurnUsage(
  stats: UsageStatsLike,
  baseline: CumulativeUsage,
): ResolvedTurnUsage {
  const cumulative = cumulativeUsageFromStats(stats);
  const reset = isCumulativeUsageReset(cumulative, baseline);
  const inputTokens = deltaField(cumulative.inputTokens, baseline.inputTokens, reset);
  const cachedInputTokens = deltaField(
    cumulative.cachedInputTokens,
    baseline.cachedInputTokens,
    reset,
  );
  const outputTokens = deltaField(cumulative.outputTokens, baseline.outputTokens, reset);
  const totalCostUsd = deltaField(cumulative.totalCostUsd, baseline.totalCostUsd, reset, 1e12);
  const contextWindowMaxTokens =
    typeof stats.contextUsage?.contextWindow === "number"
      ? stats.contextUsage.contextWindow
      : undefined;
  const contextWindowUsedTokens =
    typeof stats.contextUsage?.tokens === "number" ? stats.contextUsage.tokens : undefined;
  const usage: AgentUsage = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
    ...(contextWindowMaxTokens !== undefined ? { contextWindowMaxTokens } : {}),
    ...(contextWindowUsedTokens !== undefined ? { contextWindowUsedTokens } : {}),
  };
  if (Object.keys(usage).length === 0) return { cumulative, reset };
  return { cumulative, reset, usage };
}
