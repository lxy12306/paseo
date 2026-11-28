import type { PaseoAgent, PaseoAgentConfig, PaseoApi } from "@getpaseo/client";
import type { WorkerConfig } from "./execution.js";

export async function workerConfig(
  paseo: PaseoApi,
  parent: PaseoAgent,
  selection?: WorkerConfig,
): Promise<PaseoAgentConfig> {
  const { type: name = "self", model: requested } = selection ?? {};
  let provider = parent.provider;
  let model = parent.model;
  let modeId = parent.currentModeId;
  let thinkingOptionId = parent.thinkingOptionId;
  let options = { ...parent.options };
  let systemPrompt: string | undefined;
  if (name === "research") {
    systemPrompt =
      "Research the workspace in read-only mode. Return findings without editing files.";
    modeId =
      parent.availableModes.find((mode) => ["read-only", "plan"].includes(mode.id))?.id ?? modeId;
    if (provider === "codex") options.sandbox_mode = "read-only";
  } else if (name !== "self") {
    const profiles = (await paseo.config.get()).config.agentProfiles ?? [];
    const profile = profiles.find((p) => p.id === name || p.name === name);
    if (!profile) throw new Error("Unknown Paseo agent profile: " + name);
    provider = profile.provider;
    if (provider !== parent.provider) {
      model = null;
      modeId = null;
      thinkingOptionId = null;
      options = {};
    }
    model = profile.model ?? model;
    modeId = profile.modeId ?? modeId;
    thinkingOptionId = profile.thinkingOptionId ?? thinkingOptionId;
    options = { ...options, ...(profile.options ?? profile.featureValues) };
    systemPrompt = profile.systemPrompt;
  }
  if (requested && requested !== "inherit") model = requested;
  return {
    provider: model ? `${provider}/${model}` : provider,
    modeId: modeId ?? undefined,
    thinkingOptionId: thinkingOptionId ?? undefined,
    options,
    systemPrompt,
  };
}
