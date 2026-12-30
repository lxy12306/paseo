import { setTimeout as delay } from "node:timers/promises";
import type { PluginServerContext, PluginHookContext } from "@getpaseo/plugin/server";
import { enabledKey, managedAgent, retryDelays } from "./shared/settings.js";

const prefix = "agent-auto-retry:";
const instruction =
  "上轮因临时故障中断。请先核对已完成的步骤和外部操作的结果，再继续原任务。不要重复已完成的操作，不要绕过审批。如果无法确认操作结果，请先说明情况。";

// Only follow causes from this failed call. Do not scan diagnostics or timeline text.
function providerReason(error: unknown) {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current && !seen.has(current) && seen.size < 12) {
    if (typeof current === "string") {
      parts.push(current);
      break;
    }
    if (typeof current !== "object") break;
    seen.add(current);
    if ("code" in current && typeof current.code === "string") parts.push(current.code);
    if ("message" in current && typeof current.message === "string") parts.push(current.message);
    if ("name" in current && current.name === "AbortError") parts.push("aborted");
    current = "cause" in current ? current.cause : undefined;
  }
  return parts.join(" ");
}

const permanentFailure =
  /\b(?:cancel(?:l)?ed|aborted)\b|interrupt(?:ed)? by user|permission|unauthori[sz]ed|forbidden|authentication|invalid[ _-]?(?:api[ _-]?key|credentials|request)|bad request|quota|out of credits|usage[ _-]limit|billing|context[ _-](?:length|limit|window)|model[ _-]not[ _-]found|unsupported[ _-](?:model|region|country)|(?:location|country|region).*not supported|\b(?:401|402|403)\b|已取消|权限|额度|余额不足|认证失败/i;

function transportRule(reason: string) {
  const structured =
    /\bRetriableError:\s*\[(resource_exhausted|unavailable|deadline_exceeded)\]/i.exec(reason);
  if (structured) return "RetriableError:" + structured[1].toLowerCase();
  const connection =
    /\b(?:UND_ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE|ERR_HTTP2_GOAWAY_SESSION|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|EHOSTUNREACH|failed to fetch|other side closed|socket closed unexpectedly|temporary failure in name resolution|upstream connect error or disconnect\/reset before headers)\b/i.exec(
      reason,
    );
  if (connection) return connection[0].toLowerCase();
  if (/ECONNABORTED|unexpected EOF|error decoding response body/i.test(reason)) {
    if (
      /socket timed? ?out|truncated response stream|stream (?:disconnected|truncated)|ECONNRESET|ETIMEDOUT|socket hang up/i.test(
        reason,
      )
    )
      return "transport-interruption";
    return "unconfirmed";
  }
}

function classifyFailure(error: unknown) {
  const reason = providerReason(error);
  if (permanentFailure.test(reason)) return;
  const rule = transportRule(reason);
  if (rule === "unconfirmed") return;
  if (rule) return { kind: "network", rule };
  const httpFailure = /(?:^|\b(?:http|status(?: code)?|error)[: =]+)(?:408|429|500|502|503|504)\b/i;
  const connectionFailure =
    /stream disconnected|network[ _-]?(?:error|failure|unreachable)|fetch failed|connection (?:reset|closed|lost|refused)|socket hang up|transport error|network error|internet disconnected|network request failed|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED|ENETUNREACH|EHOSTUNREACH|EPIPE|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|timed?[ _-]?out|网络故障|连接中断|超时/i;
  const providerFailure =
    /rate[ _-]?limit|too many requests|temporarily unavailable|service[ _-]unavailable|overloaded|服务暂不可用/i;
  if (httpFailure.test(reason) || providerFailure.test(reason))
    return { kind: "provider", rule: "temporary-provider" };
  if (connectionFailure.test(reason)) return { kind: "network", rule: "network" };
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
      const classification = classifyFailure(outcome.error);
      if (!classification) return;
      const { kind, rule } = classification;
      const key = agent.id + ":" + turnId;
      if (pending.has(key)) return;

      const disabled = new AbortController();
      const stopped = AbortSignal.any([shutdown.signal, signal, disabled.signal]);
      const unsubscribe = paseo.agents.subscribe((update) => {
        if (
          update.kind === "remove"
            ? update.agentId === agent.id
            : update.agent.id === agent.id && update.agent.metadata?.[enabledKey] !== true
        )
          disabled.abort();
      });
      pending.add(key);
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
          "【" +
          rule +
          "】" +
          instruction;
        if (!(await canContinue(handle))) return;
        stopped.throwIfAborted();
        // Idle-only admission prevents a late retry from steering a newly started turn.
        await handle.startTurn(continuation, { messageId });
      } catch (error) {
        if (!stopped.aborted) throw error;
      } finally {
        unsubscribe();
        pending.delete(key);
      }
    },
  );
  return () => {
    shutdown.abort();
    remove();
  };
}
