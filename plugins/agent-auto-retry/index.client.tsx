import {
  defineTranslations,
  useAgent,
  usePaseo,
  useTranslation,
  type PluginClientContext,
  type PluginComposerPillItemProps,
} from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { useCallback } from "react";
import { enabledKey, managedAgent } from "./shared/settings.js";

const messages = defineTranslations({
  resources: {
    en: {
      title: "Auto-retry",
      off: "Auto-retry off",
      on: "Auto-retry on",
      enable:
        "Retry network failures until reconnected and temporary provider errors up to 5 times",
      disable: "Disable automatic retries in this conversation",
    },
    "zh-CN": {
      title: "自动重试",
      off: "自动重试 · 关",
      on: "自动重试 · 开",
      enable: "开启当前会话自动重试，网络故障不限次数，临时服务错误最多 5 次",
      disable: "关闭当前会话的自动重试",
    },
  },
});

function RetryPill({ agentId }: PluginComposerPillItemProps) {
  const { t } = useTranslation(messages);
  const paseo = usePaseo();
  const enabled = useAgent(agentId, (agent) =>
    agent.background || managedAgent(agent.labels) ? null : agent.metadata[enabledKey] === true,
  );
  const toggle = useCallback(async () => {
    if (enabled === null) return;
    await paseo.agents.ref(agentId).setMetadata({ [enabledKey]: enabled ? null : true });
  }, [agentId, enabled, paseo]);
  if (enabled === null) return null;
  return (
    <ComposerPill
      icon={enabled ? "Repeat1" : "RotateCcw"}
      label={t(enabled ? "on" : "off")}
      title={t(enabled ? "disable" : "enable")}
      onPress={toggle}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  return client.addComposerPillItem({
    id: "retry",
    title: messages.message("title"),
    Component: RetryPill,
  });
}
