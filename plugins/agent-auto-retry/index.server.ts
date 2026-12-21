import { setTimeout as delay } from "node:timers/promises";
import type { PluginServerContext, PluginHookContext } from "@getpaseo/plugin/server";
import { enabledKey, managedAgent, retryDelays } from "./shared/settings.js";

const prefix = "agent-auto-retry:";
const instruction =
  "上轮因临时故障中断。请先核对已完成的步骤和外部操作的结果，再继续原任务。不要重复已完成的操作，不要绕过审批。如果无法确认操作结果，请先说明情况。";

function classifyFailure(error: { message: string; code?: string }) {
  const reason = [error.code, error.message].join(" ").trim();
  if (
    /cancel(?:l)?ed|aborted|interrupt(?:ed)? by user|permission|unauthori[sz]ed|forbidden|authentication|invalid[ _-]api[ _-]key|quota|out of credits|usage[ _-]limit|billing|context[ _-]length|\b(?:401|403)\b|已取消|权限|额度|余额不足/i.test(
      reason,
    )
  )
    return;
  const httpFailure = /(?:^|\b(?:http|status(?: code)?|error)[: =]+)(?:408|429|500|502|503|504)\b/i;
  const connectionFailure =
    /stream disconnected|network[ _-]?(?:error|failure|unreachable)|fetch failed|connection (?:reset|closed|lost|refused)|socket hang up|transport error|network error|internet disconnected|network request failed|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED|ENETUNREACH|EHOSTUNREACH|EPIPE|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|timed?[ _-]?out|网络故障|连接中断|超时/i;
  const providerFailure =
    /rate[ _-]?limit|too many requests|temporarily unavailable|service[ _-]unavailable|overloaded|服务暂不可用/i;
  if (httpFailure.test(reason) || providerFailure.test(reason)) return "provider";
  if (connectionFailure.test(reason)) return "network";
}

type Handle = ReturnType<PluginHookContext["paseo"]["agents"]["ref"]>;

// Keep the attempt on the visible turn so a reload cannot reset the budget.
async function previousAttempts(handle: Handle, turnId: string) {
  const { entries } = await handle.timeline.refetch({
    direction: "tail",
    limit: 1,
    wholeTurns: true,
  });
  let count: number | undefined;
  for (const { turnId: id, item } of entries) {
    if (id !== turnId || item.type !== "user_message") continue;
    const tag = [item.clientMessageId, item.messageId].find((value) => value?.startsWith(prefix));
    const encoded = tag?.match(/^agent-auto-retry:v2:(\d+):/);
    const visible = item.text.match(/^【自动重试 (\d+)\/(?:\d+|∞)】/);
    const legacy = tag || item.text === "【自动重试】" + instruction;
    const attempt = Number(encoded?.[1] ?? visible?.[1] ?? (legacy ? 1 : 0));
    count = Math.max(count ?? 0, attempt);
  }
  return count;
}

async function canContinue(handle: Handle) {
  const queue = await handle.queue.list();
  if (queue.held || queue.items.length) return false;
  const current = (await handle.refresh())?.agent;
  return !(
    !current ||
    current.archivedAt ||
    current.background ||
    current.providerUnavailable ||
    current.metadata?.[enabledKey] !== true ||
    managedAgent(current.labels) ||
    current.activeTurn ||
    current.nextTurnPending ||
    current.pendingPermissions.length ||
    !["error", "idle"].includes(current.status)
  );
}

export default function contribute(server: PluginServerContext) {
  const shutdown = new AbortController();
  const pending = new Set<string>();
  const remove = server.addHook(
    "agent.turn.after",
    async ({ agent, turnId, outcome }, { paseo, signal }) => {
      if (
        !turnId ||
        agent.background ||
        agent.metadata[enabledKey] !== true ||
        outcome.kind !== "failed"
      )
        return;
      const kind = classifyFailure(outcome.error);
      if (!kind) return;
      const key = agent.id + ":" + turnId;
      if (pending.has(key)) return;
      pending.add(key);
      const stopped = AbortSignal.any([shutdown.signal, signal]);
      try {
        const options = { signal: stopped };
        await delay(retryDelays[0], undefined, options);
        stopped.throwIfAborted();
        const handle = paseo.agents.ref(agent.id);
        const previous = await previousAttempts(handle, turnId);
        if (previous === undefined || (kind === "provider" && previous >= retryDelays.length))
          return;
        if (previous > 0) {
          await delay(
            retryDelays[Math.min(previous, retryDelays.length - 1)] - retryDelays[0],
            undefined,
            options,
          );
          stopped.throwIfAborted();
          if ((await previousAttempts(handle, turnId)) !== previous) return;
        }
        const attempt = previous + 1;
        const messageId = prefix + "v2:" + attempt + ":" + key;
        const continuation =
          "【自动重试 " +
          attempt +
          "/" +
          (kind === "network" ? "∞" : retryDelays.length) +
          "】" +
          instruction;
        if (!(await canContinue(handle))) return;
        stopped.throwIfAborted();
        // Idle-only admission prevents a late retry from steering a newly started turn.
        await handle.startTurn(continuation, { messageId });
      } catch (error) {
        if (!stopped.aborted) throw error;
      } finally {
        pending.delete(key);
      }
    },
  );
  return () => {
    shutdown.abort();
    remove();
  };
}
