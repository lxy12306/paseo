import { afterEach, expect, it, vi } from "vitest";
import {
  MAX_DECISION_EXPIRY_DELAY,
  decisionExpiryDelay,
  scheduleDecisionExpiry,
  shouldScheduleDecisionExpiry,
  visibleDecisionExpiryError,
} from "./decision-expiry.js";

afterEach(() => {
  vi.useRealTimers();
});

it("backs off when the client clock is ahead of the snapshot", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  const refresh = vi.fn(async () => {});
  const stop = scheduleDecisionExpiry({
    nextExpiry: Date.now() - 5_000,
    refresh,
  });
  await vi.advanceTimersByTimeAsync(999);
  expect(refresh).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(999);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1_999);
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(3);
  stop();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(refresh).toHaveBeenCalledTimes(3);
});

it("handles refresh failures and keeps retrying until a later refresh succeeds", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  const error = new Error("offline");
  const refresh = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(error)
    .mockResolvedValue(undefined);
  const onError = vi.fn();
  const onSuccess = vi.fn();
  const stop = scheduleDecisionExpiry({
    nextExpiry: Date.now() + 1_000,
    refresh,
    onError,
    onSuccess,
  });
  await vi.advanceTimersByTimeAsync(1_050);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledWith(error);
  expect(onSuccess).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(onSuccess).toHaveBeenCalledTimes(1);
  stop();
});

it("does not spin at 50ms when the snapshot stays stale after expiry", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  const refresh = vi.fn(async () => {});
  const stop = scheduleDecisionExpiry({
    nextExpiry: Date.now() + 1_000,
    refresh,
  });
  await vi.advanceTimersByTimeAsync(1_050);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(refresh).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(refresh).toHaveBeenCalledTimes(4);
  expect(decisionExpiryDelay(Date.now() - 1, Date.now(), 5)).toBe(30_000);
  stop();
});

it("caps long expiry timers and still refreshes at the real deadline", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
  const refresh = vi.fn(async () => {});
  const stop = scheduleDecisionExpiry({ nextExpiry: expiresAt, refresh });
  expect(decisionExpiryDelay(expiresAt, Date.now(), 0)).toBe(MAX_DECISION_EXPIRY_DELAY);
  await vi.advanceTimersByTimeAsync(MAX_DECISION_EXPIRY_DELAY - 1);
  expect(refresh).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(1);
  const remaining = decisionExpiryDelay(expiresAt, Date.now(), 0);
  expect(remaining).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(remaining - 1);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(2);
  stop();
});

it("hides and clears expiry errors when offline or no pending decisions remain", () => {
  const future = Date.now() + 1_000;
  expect(shouldScheduleDecisionExpiry(false, 1, future)).toBe(false);
  expect(shouldScheduleDecisionExpiry(true, 0, future)).toBe(false);
  expect(shouldScheduleDecisionExpiry(true, 1, Infinity)).toBe(false);
  expect(shouldScheduleDecisionExpiry(true, 1, future)).toBe(true);
  expect(visibleDecisionExpiryError("offline", true, 0)).toBe("");
  expect(visibleDecisionExpiryError("offline", false, 1)).toBe("");
  expect(visibleDecisionExpiryError("offline", true, 1)).toBe("offline");
});
