import { setImmediate as waitForImmediate } from "node:timers/promises";
import { describe, expect, test } from "vitest";

import type { AgentUsage } from "../../agent-sdk-types.js";
import type { OmpSessionStats } from "./rpc-types.js";
import { OmpUsagePoller, type OmpUsagePollScheduler } from "./usage-poller.js";

class ManualPollScheduler implements OmpUsagePollScheduler {
  private readonly polls: Array<{ active: boolean; callback: () => void }> = [];

  schedulePoll(callback: () => void): () => void {
    const poll = { active: true, callback };
    this.polls.push(poll);
    return () => {
      poll.active = false;
    };
  }

  poll(): void {
    const poll = this.polls.shift();
    if (!poll) throw new Error("No context usage poll is scheduled");
    if (poll.active) poll.callback();
  }

  activePollCount(): number {
    return this.polls.filter((poll) => poll.active).length;
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("OMP usage poller", () => {
  test("refresh publishes usage without ending an active turn's polling", async () => {
    const scheduler = new ManualPollScheduler();
    const used: Array<number | undefined> = [];
    let stats: OmpSessionStats = { contextUsage: { contextWindow: 200_000, tokens: 9_000 } };
    const poller = new OmpUsagePoller({
      scheduler,
      readStats: async () => stats,
      onUsage: (update) => used.push(update.contextWindowUsedTokens),
      onPollError: (error) => {
        throw error;
      },
    });

    poller.startTurn();
    stats = { contextUsage: { contextWindow: 200_000, tokens: 2_000 } };
    await poller.refresh();

    expect(used).toEqual([2_000]);
    expect(scheduler.activePollCount()).toBe(1);
  });

  test("emits only changed usage while active", async () => {
    const scheduler = new ManualPollScheduler();
    const updates: AgentUsage[] = [];
    let stats: OmpSessionStats = {
      tokens: { input: 100, cacheRead: 10, output: 20 },
      cost: 0.01,
      contextUsage: { contextWindow: 200_000, tokens: 130 },
    };
    const poller = new OmpUsagePoller({
      scheduler,
      readStats: async () => stats,
      onUsage: (update) => updates.push(update),
      onPollError: (error) => {
        throw error;
      },
    });

    poller.startTurn();
    scheduler.poll();
    await waitForImmediate();
    scheduler.poll();
    await waitForImmediate();
    stats = { ...stats, contextUsage: { contextWindow: 200_000, tokens: 150 } };
    scheduler.poll();
    await waitForImmediate();

    expect(updates).toEqual([
      {
        inputTokens: 100,
        cachedInputTokens: 10,
        outputTokens: 20,
        totalCostUsd: 0.01,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 130,
      },
      {
        inputTokens: 100,
        cachedInputTokens: 10,
        outputTokens: 20,
        totalCostUsd: 0.01,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 150,
      },
    ]);
    expect(scheduler.activePollCount()).toBe(1);
    poller.stopTurn();
    expect(scheduler.activePollCount()).toBe(0);
  });

  test("drops an in-flight poll without hiding the final refresh", async () => {
    const scheduler = new ManualPollScheduler();
    const inFlightStats = deferred<OmpSessionStats>();
    const finalStats = { contextUsage: { contextWindow: 200_000, tokens: 150 } };
    const finalUsage = {
      contextWindowMaxTokens: 200_000,
      contextWindowUsedTokens: 150,
    };
    const updates: Array<{ usage: AgentUsage; turnId?: string }> = [];
    let readCount = 0;
    const poller = new OmpUsagePoller({
      scheduler,
      readStats: async () => {
        readCount += 1;
        return readCount === 1 ? inFlightStats.promise : finalStats;
      },
      onUsage: (usage, turnId) => updates.push({ usage, turnId }),
      onPollError: (error) => {
        throw error;
      },
    });

    poller.startTurn();
    scheduler.poll();
    await expect(poller.completeTurn("turn-1")).resolves.toEqual(finalUsage);
    inFlightStats.resolve({
      contextUsage: { contextWindow: 200_000, tokens: 130 },
    });
    await waitForImmediate();

    expect(updates).toEqual([{ usage: finalUsage, turnId: "turn-1" }]);
    await expect(poller.completeTurn()).resolves.toEqual(finalUsage);
    expect(updates).toEqual([{ usage: finalUsage, turnId: "turn-1" }]);
  });

  test("keeps the older turn's final usage when a newer turn starts", async () => {
    const scheduler = new ManualPollScheduler();
    const finalStats = deferred<OmpSessionStats>();
    const updates: AgentUsage[] = [];
    const poller = new OmpUsagePoller({
      scheduler,
      readStats: () => finalStats.promise,
      onUsage: (usage) => updates.push(usage),
      onPollError: (error) => {
        throw error;
      },
    });

    poller.startTurn("turn-1");
    const completion = poller.completeTurn("turn-1");
    poller.startTurn("turn-2");
    finalStats.resolve({ contextUsage: { contextWindow: 200_000, tokens: 150 } });

    await expect(completion).resolves.toEqual({
      contextWindowMaxTokens: 200_000,
      contextWindowUsedTokens: 150,
    });
    expect(poller.latestUsage("turn-1")).toEqual({
      contextWindowMaxTokens: 200_000,
      contextWindowUsedTokens: 150,
    });
    expect(updates).toEqual([
      {
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 150,
      },
    ]);
    expect(scheduler.activePollCount()).toBe(1);
    poller.stopTurn();
  });

  test("converts cumulative session stats into per-turn deltas across turns", async () => {
    const scheduler = new ManualPollScheduler();
    let stats: OmpSessionStats = {
      tokens: { input: 10, cacheRead: 2, output: 4 },
      cost: 0.25,
      contextUsage: { contextWindow: 1000, tokens: 20 },
    };
    const poller = new OmpUsagePoller({
      scheduler,
      readStats: async () => stats,
      onUsage: () => {},
      onPollError: (error) => {
        throw error;
      },
    });

    poller.startTurn("turn-1");
    await expect(poller.completeTurn("turn-1")).resolves.toEqual({
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 4,
      totalCostUsd: 0.25,
      contextWindowMaxTokens: 1000,
      contextWindowUsedTokens: 20,
    });

    stats = {
      tokens: { input: 20, cacheRead: 4, output: 8 },
      cost: 0.5,
      contextUsage: { contextWindow: 1000, tokens: 40 },
    };
    poller.startTurn("turn-2");
    await expect(poller.completeTurn("turn-2")).resolves.toEqual({
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 4,
      totalCostUsd: 0.25,
      contextWindowMaxTokens: 1000,
      contextWindowUsedTokens: 40,
    });
  });

  test("resets the cumulative baseline when the provider session resets", async () => {
    const scheduler = new ManualPollScheduler();
    let stats: OmpSessionStats = {
      tokens: { input: 10, cacheRead: 2, output: 4 },
      cost: 0.25,
    };
    const poller = new OmpUsagePoller({
      scheduler,
      readStats: async () => stats,
      onUsage: () => {},
      onPollError: (error) => {
        throw error;
      },
    });

    poller.startTurn("turn-1");
    await expect(poller.completeTurn("turn-1")).resolves.toMatchObject({
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 4,
      totalCostUsd: 0.25,
    });

    stats = { tokens: { input: 5, cacheRead: 1, output: 2 }, cost: 0.1 };
    poller.startTurn("turn-2");
    await expect(poller.completeTurn("turn-2")).resolves.toMatchObject({
      inputTokens: 5,
      cachedInputTokens: 1,
      outputTokens: 2,
      totalCostUsd: 0.1,
    });

    stats = { tokens: { input: 7, cacheRead: 1, output: 3 }, cost: 0.15 };
    poller.startTurn("turn-3");
    await expect(poller.completeTurn("turn-3")).resolves.toMatchObject({
      inputTokens: 2,
      cachedInputTokens: 0,
      outputTokens: 1,
      totalCostUsd: 0.05,
    });
  });

  test("keeps the known per-turn delta when the final stats read fails", async () => {
    const scheduler = new ManualPollScheduler();
    let fail = false;
    let stats: OmpSessionStats = {
      tokens: { input: 10, cacheRead: 2, output: 4 },
      cost: 0.25,
      contextUsage: { contextWindow: 1000, tokens: 20 },
    };
    const poller = new OmpUsagePoller({
      scheduler,
      readStats: async () => {
        if (fail) throw new Error("stats unavailable");
        return stats;
      },
      onUsage: () => {},
      onPollError: (error) => {
        throw error;
      },
    });

    poller.startTurn("turn-1");
    scheduler.poll();
    await waitForImmediate();
    fail = true;
    await expect(poller.completeTurn("turn-1")).resolves.toEqual({
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 4,
      totalCostUsd: 0.25,
      contextWindowMaxTokens: 1000,
      contextWindowUsedTokens: 20,
    });

    fail = false;
    stats = {
      tokens: { input: 20, cacheRead: 4, output: 8 },
      cost: 0.5,
      contextUsage: { contextWindow: 1000, tokens: 40 },
    };
    poller.startTurn("turn-2");
    await expect(poller.completeTurn("turn-2")).resolves.toEqual({
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 4,
      totalCostUsd: 0.25,
      contextWindowMaxTokens: 1000,
      contextWindowUsedTokens: 40,
    });
  });

  test("emits intermediate poll deltas that are replaced by the final per-turn delta", async () => {
    const scheduler = new ManualPollScheduler();
    const updates: AgentUsage[] = [];
    let stats: OmpSessionStats = {
      tokens: { input: 5, cacheRead: 1, output: 2 },
      cost: 0.1,
      contextUsage: { contextWindow: 1000, tokens: 10 },
    };
    const poller = new OmpUsagePoller({
      scheduler,
      readStats: async () => stats,
      onUsage: (usage) => updates.push(usage),
      onPollError: (error) => {
        throw error;
      },
    });

    poller.startTurn("turn-1");
    scheduler.poll();
    await waitForImmediate();
    stats = {
      tokens: { input: 10, cacheRead: 2, output: 4 },
      cost: 0.25,
      contextUsage: { contextWindow: 1000, tokens: 20 },
    };
    scheduler.poll();
    await waitForImmediate();
    await expect(poller.completeTurn("turn-1")).resolves.toEqual({
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 4,
      totalCostUsd: 0.25,
      contextWindowMaxTokens: 1000,
      contextWindowUsedTokens: 20,
    });
    expect(updates).toEqual([
      {
        inputTokens: 5,
        cachedInputTokens: 1,
        outputTokens: 2,
        totalCostUsd: 0.1,
        contextWindowMaxTokens: 1000,
        contextWindowUsedTokens: 10,
      },
      {
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 4,
        totalCostUsd: 0.25,
        contextWindowMaxTokens: 1000,
        contextWindowUsedTokens: 20,
      },
    ]);
  });

  test("keeps the cumulative baseline across a context-only middle turn", async () => {
    const scheduler = new ManualPollScheduler();
    const updates: AgentUsage[] = [];
    let stats: OmpSessionStats = {
      tokens: { input: 10, cacheRead: 2, output: 4 },
      cost: 0.25,
      contextUsage: { contextWindow: 1000, tokens: 20 },
    };
    const poller = new OmpUsagePoller({
      scheduler,
      readStats: async () => stats,
      onUsage: (usage) => updates.push(usage),
      onPollError: (error) => {
        throw error;
      },
    });

    poller.startTurn("turn-1");
    await expect(poller.completeTurn("turn-1")).resolves.toEqual({
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 4,
      totalCostUsd: 0.25,
      contextWindowMaxTokens: 1000,
      contextWindowUsedTokens: 20,
    });

    stats = { contextUsage: { contextWindow: 1000, tokens: 40 } };
    poller.startTurn("turn-2");
    scheduler.poll();
    await waitForImmediate();
    const contextOnly = await poller.completeTurn("turn-2");
    expect(contextOnly).toEqual({
      contextWindowMaxTokens: 1000,
      contextWindowUsedTokens: 40,
    });
    expect(contextOnly).not.toHaveProperty("inputTokens");
    expect(contextOnly).not.toHaveProperty("cachedInputTokens");
    expect(contextOnly).not.toHaveProperty("outputTokens");
    expect(contextOnly).not.toHaveProperty("totalCostUsd");

    stats = {
      tokens: { input: 20, cacheRead: 4, output: 8 },
      cost: 0.5,
      contextUsage: { contextWindow: 1000, tokens: 60 },
    };
    poller.startTurn("turn-3");
    await expect(poller.completeTurn("turn-3")).resolves.toEqual({
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 4,
      totalCostUsd: 0.25,
      contextWindowMaxTokens: 1000,
      contextWindowUsedTokens: 60,
    });
    expect(updates).toContainEqual({
      contextWindowMaxTokens: 1000,
      contextWindowUsedTokens: 40,
    });
  });

  test("treats reported zero counters as real values and keeps a missing cost baseline", async () => {
    const scheduler = new ManualPollScheduler();
    let stats: OmpSessionStats = {
      tokens: { input: 10, cacheRead: 2, output: 4 },
      cost: 0.25,
    };
    const poller = new OmpUsagePoller({
      scheduler,
      readStats: async () => stats,
      onUsage: () => {},
      onPollError: (error) => {
        throw error;
      },
    });

    poller.startTurn("turn-1");
    await poller.completeTurn("turn-1");

    stats = { tokens: { input: 20, cacheRead: 4, output: 8 } };
    poller.startTurn("turn-2");
    const missingCost = await poller.completeTurn("turn-2");
    expect(missingCost).toEqual({
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 4,
    });
    expect(missingCost).not.toHaveProperty("totalCostUsd");

    stats = { tokens: { input: 30, cacheRead: 6, output: 12 }, cost: 0.75 };
    poller.startTurn("turn-3");
    await expect(poller.completeTurn("turn-3")).resolves.toEqual({
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 4,
      totalCostUsd: 0.5,
    });

    stats = { tokens: { input: 0, cacheRead: 0, output: 0 }, cost: 0 };
    poller.startTurn("turn-4");
    await expect(poller.completeTurn("turn-4")).resolves.toEqual({
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalCostUsd: 0,
    });

    stats = { tokens: { input: 5, cacheRead: 0, output: 2 }, cost: 0.1 };
    poller.startTurn("turn-5");
    await expect(poller.completeTurn("turn-5")).resolves.toEqual({
      inputTokens: 5,
      cachedInputTokens: 0,
      outputTokens: 2,
      totalCostUsd: 0.1,
    });
  });

  test("bounds remembered turn baselines while still completing a recent delayed turn", async () => {
    const scheduler = new ManualPollScheduler();
    let stats: OmpSessionStats = {
      tokens: { input: 10, cacheRead: 2, output: 4 },
      cost: 0.25,
    };
    let readStats = async (): Promise<OmpSessionStats> => stats;
    const poller = new OmpUsagePoller({
      scheduler,
      readStats: () => readStats(),
      onUsage: () => {},
      onPollError: (error) => {
        throw error;
      },
    });

    for (let index = 1; index <= 55; index += 1) {
      poller.startTurn(`turn-${index}`);
      await poller.completeTurn(`turn-${index}`);
    }
    const baselines = (poller as unknown as { turnBaselines: Map<string, unknown> }).turnBaselines;
    expect(baselines.size).toBeLessThanOrEqual(50);

    const delayedStats = deferred<OmpSessionStats>();
    readStats = () => delayedStats.promise;
    poller.startTurn("turn-56");
    const completion = poller.completeTurn("turn-56");
    poller.startTurn("turn-57");
    delayedStats.resolve({
      tokens: { input: 20, cacheRead: 4, output: 8 },
      cost: 0.5,
    });
    await expect(completion).resolves.toEqual({
      inputTokens: 10,
      cachedInputTokens: 2,
      outputTokens: 4,
      totalCostUsd: 0.25,
    });
    expect(baselines.size).toBeLessThanOrEqual(50);
    poller.close();
    expect(baselines.size).toBe(0);
  });

  test("close permanently suppresses pending usage", async () => {
    const scheduler = new ManualPollScheduler();
    const finalStats = deferred<OmpSessionStats>();
    const updates: AgentUsage[] = [];
    const poller = new OmpUsagePoller({
      scheduler,
      readStats: () => finalStats.promise,
      onUsage: (usage) => updates.push(usage),
      onPollError: (error) => {
        throw error;
      },
    });

    poller.startTurn();
    const completion = poller.completeTurn();
    poller.close();
    poller.startTurn();
    finalStats.resolve({ contextUsage: { contextWindow: 200_000, tokens: 150 } });

    await expect(completion).resolves.toBeUndefined();
    expect(updates).toEqual([]);
    expect(scheduler.activePollCount()).toBe(0);
  });
});
