export const MAX_DECISION_EXPIRY_DELAY = 2_147_483_647;
export const MIN_DECISION_EXPIRY_BACKOFF = 1_000;
export const MAX_DECISION_EXPIRY_BACKOFF = 30_000;

export function decisionExpiryDelay(
  nextExpiry: number,
  now: number,
  attempt: number,
  failed = false,
) {
  const exponent = Math.min(Math.max(0, Math.floor(attempt)), 5);
  const backoff = Math.min(
    MAX_DECISION_EXPIRY_BACKOFF,
    MIN_DECISION_EXPIRY_BACKOFF * 2 ** exponent,
  );
  if (!Number.isFinite(nextExpiry) || nextExpiry <= now) return backoff;
  const remaining = Math.min(MAX_DECISION_EXPIRY_DELAY, Math.max(50, nextExpiry - now + 50));
  return failed ? Math.min(remaining, backoff) : remaining;
}

export function shouldScheduleDecisionExpiry(
  live: boolean,
  pendingCount: number,
  nextExpiry: number,
) {
  return live && pendingCount > 0 && Number.isFinite(nextExpiry);
}

export function visibleDecisionExpiryError(error: string, live: boolean, pendingCount: number) {
  return live && pendingCount > 0 ? error : "";
}

export function scheduleDecisionExpiry(options: {
  nextExpiry: number;
  refresh: () => Promise<void>;
  onError?: (reason: unknown) => void;
  onSuccess?: () => void;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let failed = false;
  const schedule = () => {
    if (stopped) return;
    const delay = decisionExpiryDelay(options.nextExpiry, now(), attempt, failed);
    timer = setTimeout(() => {
      void (async () => {
        if (stopped) return;
        let backoffNeeded = false;
        try {
          await options.refresh();
          if (stopped) return;
          failed = false;
          options.onSuccess?.();
          backoffNeeded = now() >= options.nextExpiry;
        } catch (reason) {
          if (stopped) return;
          failed = true;
          backoffNeeded = true;
          options.onError?.(reason);
        }
        if (stopped) return;
        if (!backoffNeeded) attempt = 0;
        schedule();
        if (backoffNeeded) attempt += 1;
      })();
    }, delay);
  };
  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
