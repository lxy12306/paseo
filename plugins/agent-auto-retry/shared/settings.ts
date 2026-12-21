export const enabledKey = "agent-auto-retry.enabled";

export function managedAgent(labels: Readonly<Record<string, string>>) {
  return Boolean(labels["agent-orchestration/run"]);
}

export const retryDelays = [3000, 6000, 10000, 15000, 20000] as const;
