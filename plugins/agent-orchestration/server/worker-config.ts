import type { PaseoAgent, PaseoAgentConfig, PaseoApi } from "@getpaseo/client";
import type { WorkerConfig } from "./execution.js";

export const workflowWorkerTools = {
  finish: "workflow_finish",
  read: "workflow_read_artifact",
  write: "workflow_write_artifact",
} as const;

export async function workerConfig(
  paseo: PaseoApi,
  parent: PaseoAgent,
  selection?: WorkerConfig,
  unattended = false,
): Promise<PaseoAgentConfig> {
  const {
    type = "self",
    provider: requestedProvider,
    model: requestedModel,
    thinking,
    readOnly,
    structured,
  } = selection ?? {};
  const { provider, model, ...settings } = await workerDefaults(
    paseo,
    parent,
    type,
    requestedProvider,
  );
  const selectedModel = requestedModel && requestedModel !== "inherit" ? requestedModel : model;
  const checkCatalog =
    structured || thinking || (requestedProvider !== undefined && provider !== parent.provider);
  const modelId =
    selectedModel && !checkCatalog
      ? selectedModel
      : await selectModel(paseo, provider, parent.cwd, selectedModel, thinking);
  const config: PaseoAgentConfig = {
    ...settings,
    provider: `${provider}/${modelId}`,
    ...(thinking ? { thinkingOptionId: thinking } : {}),
  };
  // Codex rejects unapproved MCP calls under "never", even for shared workflow metadata.
  if (unattended && provider === "codex") {
    config.toolPolicy = {
      preapproved: Object.values(workflowWorkerTools).map((tool) => ({
        kind: "mcp",
        server: "paseo",
        tool,
      })),
    };
  }
  if (readOnly && provider === "codex") {
    return {
      ...config,
      modeId: undefined,
      options: { ...config.options, sandbox_mode: "read-only", approval_policy: "never" },
    };
  }
  if (!unattended || readOnly || type === "research") return config;
  return unattendedConfig(paseo, provider, parent.cwd, config);
}

function isBypassMode(value: string) {
  return ["bypasspermissions", "yolo", "fullaccess", "allowall"].includes(
    value.toLowerCase().replace(/[^a-z0-9]/g, ""),
  );
}

async function unattendedConfig(
  paseo: PaseoApi,
  provider: string,
  cwd: string,
  config: PaseoAgentConfig,
): Promise<PaseoAgentConfig> {
  if (provider === "codex") {
    return {
      ...config,
      modeId: "full-access",
      options: { ...config.options, sandbox_mode: "danger-full-access", approval_policy: "never" },
    };
  }
  const { modes = [], error } = await paseo.providers.listModes(provider, { cwd });
  if (error) throw new Error(`Could not list modes for provider "${provider}": ${error}`);
  const mode = modes.find(
    ({ id, label, isUnattended }) => isUnattended ?? (isBypassMode(id) || isBypassMode(label)),
  );
  if (mode) return { ...config, modeId: mode.id };

  const { controls, error: controlsError } = await paseo.providers.listControls({
    provider: config.provider,
    cwd,
    modeId: config.modeId,
    providerOptions: config.options,
  });
  if (controlsError) {
    throw new Error(`Could not list controls for provider "${provider}": ${controlsError}`);
  }
  if (!controls?.some(({ type, key }) => type === "toggle" && key === "auto_accept")) return config;
  const build = provider === "opencode" ? modes.find(({ id }) => id === "build") : undefined;
  return {
    ...config,
    modeId: build?.id ?? config.modeId,
    options: { ...config.options, auto_accept: true },
  };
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

async function selectModel(
  paseo: PaseoApi,
  provider: string,
  cwd: string,
  model?: string,
  thinking?: string,
) {
  const catalog = await paseo.providers.listModels(provider, { cwd });
  if (catalog.error)
    throw new Error(`Could not list models for provider "${provider}": ${catalog.error}`);
  const selectable = (catalog.models ?? []).filter((candidate) => candidate.isSelectable !== false);
  if (!selectable.length) throw new Error(`Provider "${provider}" has no selectable models.`);
  const chosen = model
    ? selectable.find((candidate) => candidate.id === model || candidate.aliases?.includes(model))
    : (selectable.find((candidate) => candidate.isDefault) ?? selectable[0]);
  if (!chosen) throw new Error(`Provider "${provider}" does not offer model "${model}".`);
  if (thinking && !chosen.thinkingOptions?.some((option) => option.id === thinking))
    throw new Error(`Model "${chosen.id}" does not offer thinking level "${thinking}".`);
  return chosen.id;
}
