import type { PaseoAgent, PaseoAgentConfig, PaseoApi } from "@getpaseo/client";
import type { WorkerConfig } from "./execution.js";

export async function workerConfig(
  paseo: PaseoApi,
  parent: PaseoAgent,
  selection?: WorkerConfig,
): Promise<PaseoAgentConfig> {
  const { type = "self", provider: requestedProvider, model: requestedModel } = selection ?? {};
  const { provider, model, ...settings } = await workerDefaults(
    paseo,
    parent,
    type,
    requestedProvider,
  );
  const selectedModel = requestedModel && requestedModel !== "inherit" ? requestedModel : model;
  const checkCatalog = requestedProvider !== undefined && provider !== parent.provider;
  const modelId =
    selectedModel && !checkCatalog
      ? selectedModel
      : await selectModel(paseo, provider, parent.cwd, selectedModel);
  return { ...settings, provider: `${provider}/${modelId}` };
}

function inheritedSettings(parent: PaseoAgent, provider: string) {
  if (provider !== parent.provider) return { options: {} };
  return {
    model: parent.model ?? undefined,
    modeId: parent.currentModeId ?? undefined,
    thinkingOptionId: parent.thinkingOptionId ?? undefined,
    options: { ...parent.options },
  };
}

async function workerDefaults(
  paseo: PaseoApi,
  parent: PaseoAgent,
  type: string,
  requestedProvider = parent.provider,
) {
  if (type === "self") {
    return { provider: requestedProvider, ...inheritedSettings(parent, requestedProvider) };
  }
  if (type === "research") {
    const defaults = inheritedSettings(parent, parent.provider);
    const mode = parent.availableModes.find((candidate) =>
      ["read-only", "plan"].includes(candidate.id),
    );
    return {
      ...defaults,
      provider: parent.provider,
      modeId: mode?.id ?? defaults.modeId,
      options: {
        ...defaults.options,
        ...(parent.provider === "codex" ? { sandbox_mode: "read-only" } : {}),
      },
      systemPrompt:
        "Research the workspace in read-only mode. Return findings without editing files.",
    };
  }
  const profiles = (await paseo.config.get()).config.agentProfiles ?? [];
  const profile = profiles.find((candidate) => candidate.id === type || candidate.name === type);
  if (!profile) throw new Error("Unknown Paseo agent profile: " + type);
  const defaults = inheritedSettings(parent, profile.provider);
  return {
    provider: profile.provider,
    model: profile.model ?? defaults.model,
    modeId: profile.modeId ?? defaults.modeId,
    thinkingOptionId: profile.thinkingOptionId ?? defaults.thinkingOptionId,
    options: { ...defaults.options, ...(profile.options ?? profile.featureValues) },
    systemPrompt: profile.systemPrompt,
  };
}

async function selectModel(paseo: PaseoApi, provider: string, cwd: string, model?: string) {
  const catalog = await paseo.providers.listModels(provider, { cwd });
  if (catalog.error)
    throw new Error(`Could not list models for provider "${provider}": ${catalog.error}`);
  const selectable = (catalog.models ?? []).filter((candidate) => candidate.isSelectable !== false);
  if (!selectable.length) throw new Error(`Provider "${provider}" has no selectable models.`);
  const chosen = model
    ? selectable.find((candidate) => candidate.id === model || candidate.aliases?.includes(model))
    : (selectable.find((candidate) => candidate.isDefault) ?? selectable[0]);
  if (!chosen) throw new Error(`Provider "${provider}" does not offer model "${model}".`);
  return chosen.id;
}
