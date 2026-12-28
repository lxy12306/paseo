import type { PaseoAgent, PaseoAgentConfig, PaseoApi } from "@getpaseo/client";
import type { WorkerConfig, WorkerTargetInfo } from "./execution.js";

export const workflowWorkerTools = {
  finish: "workflow_finish",
  read: "workflow_read_artifact",
  write: "workflow_write_artifact",
} as const;

// eslint-disable-next-line complexity
export async function workerConfig(
  paseo: PaseoApi,
  parent: PaseoAgent,
  selection?: WorkerConfig,
  unattended: boolean | "optimizer" = false,
): Promise<PaseoAgentConfig> {
  const {
    type = "self",
    provider: requestedProvider,
    model: requestedModel,
    thinking,
    readOnly,
    permissionMode,
    mcpServers,
    toolPolicy,
    toolsAllow,
    toolsDeny,
    structured,
    swarmKind,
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
  const configuredPolicy = configuredToolPolicy(toolPolicy, toolsAllow, toolsDeny, swarmKind);
  const config: PaseoAgentConfig = {
    ...settings,
    provider: `${provider}/${modelId}`,
    ...(thinking ? { thinkingOptionId: thinking } : {}),
    ...(permissionMode ? { modeId: permissionMode } : {}),
    ...(mcpServers ? { mcpServers: mcpServers as PaseoAgentConfig["mcpServers"] } : {}),
    ...(configuredPolicy ? { toolPolicy: configuredPolicy } : {}),
  };
  // Codex rejects unapproved MCP calls under "never", even for shared workflow metadata.
  if (unattended && provider === "codex") {
    const workflowTools = Object.values(workflowWorkerTools).map((tool) => ({
      kind: "mcp" as const,
      server: "paseo",
      tool,
    }));
    config.toolPolicy = {
      ...config.toolPolicy,
      preapproved: dedupeToolRefs([...(config.toolPolicy?.preapproved ?? []), ...workflowTools]),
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
  // Optimizers can prepare drafts, but never need the implementation worker's full access.
  if (unattended === "optimizer") {
    if (provider !== "codex") return { ...config, modeId: undefined };
    return {
      ...config,
      modeId: "auto",
      options: {
        ...config.options,
        plan_mode: false,
        sandbox_mode: "workspace-write",
        sandbox_workspace_write: { writable_roots: [] },
        approval_policy: "never",
      },
    };
  }
  return unattendedConfig(paseo, provider, parent.cwd, config);
}

function parseToolRef(value: string) {
  const trimmed = value.trim();
  if (trimmed.startsWith("mcp:")) {
    const rest = trimmed.slice("mcp:".length).trim();
    let separator: string | undefined;
    if (rest.includes("/")) separator = "/";
    else if (rest.includes(":")) separator = ":";
    if (separator) {
      const [server, ...tool] = rest.split(separator);
      if (server?.trim() && tool.join(separator).trim())
        return { kind: "mcp" as const, server: server.trim(), tool: tool.join(separator).trim() };
    }
  }
  if (trimmed.includes("/")) {
    const [server, ...tool] = trimmed.split("/");
    if (server?.trim() && tool.join("/").trim())
      return { kind: "mcp" as const, server: server.trim(), tool: tool.join("/").trim() };
  }
  return { kind: "tool" as const, name: trimmed };
}

function dedupeToolRefs<T extends { kind: string }>(refs: T[]) {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const ref of refs) {
    const key = JSON.stringify(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(ref);
  }
  return unique;
}

export function swarmCollaborationTools(kind: WorkerConfig["swarmKind"]) {
  if (!kind) return [];
  return kind === "verifier"
    ? ["swarm_read_board", "swarm_post", "swarm_review"]
    : ["swarm_read_board", "swarm_post"];
}

function toolRefKey(ref: { kind: string; server?: string; tool?: string; name?: string }) {
  return ref.kind === "mcp" ? `mcp:${ref.server}/${ref.tool}` : `tool:${ref.name}`;
}

function configuredToolPolicy(
  existing: PaseoAgentConfig["toolPolicy"],
  toolsAllow: string[] | undefined,
  toolsDeny: string[] | undefined,
  swarmKind?: WorkerConfig["swarmKind"],
) {
  if (!toolsAllow?.length) return existing;
  const deniedRefs = (toolsDeny ?? []).map(parseToolRef);
  const denied = new Set(deniedRefs.map(toolRefKey));
  const required = swarmCollaborationTools(swarmKind).map((tool) => ({
    kind: "mcp" as const,
    server: "paseo",
    tool,
  }));
  for (const ref of required) {
    const conflict = deniedRefs.find(
      (deniedRef) =>
        toolRefKey(deniedRef) === toolRefKey(ref) ||
        (deniedRef.kind === "tool" && deniedRef.name === ref.tool),
    );
    if (conflict)
      throw new Error(
        `Swarm collaboration tool "${ref.tool}" (mcp:paseo/${ref.tool}) is denied by toolsDeny.`,
      );
  }
  const allowed = [...toolsAllow.map(parseToolRef), ...required].filter(
    (ref) => !denied.has(toolRefKey(ref)),
  );
  const preapproved = dedupeToolRefs([...(existing?.preapproved ?? []), ...allowed]);
  return {
    ...existing,
    preapproved,
    // Host toolPolicy has no individual deny list: the allow list becomes the
    // preapproved boundary, and deny entries remove matching allow entries.
    unmatched: existing?.unmatched ?? ("deny" as const),
    ...(toolsDeny?.length
      ? {
          denyMessage:
            existing?.denyMessage ?? "Tool denied by swarm policy: " + toolsDeny.join(", "),
        }
      : {}),
  };
}

export async function resolveWorkerTarget(
  paseo: PaseoApi,
  parent: PaseoAgent,
  selection?: WorkerConfig,
): Promise<WorkerTargetInfo> {
  const { type = "self", provider: requestedProvider, model: requestedModel } = selection ?? {};
  const defaults = await workerDefaults(paseo, parent, type, requestedProvider);
  const provider = defaults.provider;
  const model = requestedModel && requestedModel !== "inherit" ? requestedModel : defaults.model;
  let modes: Array<{ id: string; label?: string }> | undefined;
  try {
    const result = await paseo.providers.listModes(provider, { cwd: parent.cwd });
    if (!result.error) modes = result.modes;
  } catch {
    modes = undefined;
  }
  if (!modes) {
    try {
      const snapshot = await paseo.providers.snapshot({ cwd: parent.cwd });
      modes = snapshot.entries.find((entry) => entry.provider === provider)?.modes;
    } catch {
      modes = undefined;
    }
  }
  if (!modes && provider === parent.provider) modes = parent.availableModes;
  let supportsMcpServers =
    provider === parent.provider ? parent.capabilities?.supportsMcpServers : undefined;
  if (supportsMcpServers === undefined) {
    try {
      const listed = await paseo.agents.list({});
      const match = listed.entries
        .map((entry) => entry.agent)
        .find(
          (agent) =>
            agent.provider === provider && agent.capabilities?.supportsMcpServers !== undefined,
        );
      supportsMcpServers = match?.capabilities?.supportsMcpServers;
    } catch {
      supportsMcpServers = undefined;
    }
  }
  return {
    provider,
    model,
    profile: type !== "self" && type !== "research" ? type : undefined,
    supportsMcpServers,
    modes,
  };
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

export interface WorkerTargetCheck {
  kind: "model" | "thinking" | "profile";
  status: "compatible" | "incompatible" | "unknown";
  message: string;
}

export interface WorkerTargetPreflight {
  provider?: string;
  profile?: string;
  model?: string;
  thinking?: string;
  status: "compatible" | "incompatible" | "unknown";
  checks: WorkerTargetCheck[];
}

function combinedStatus(checks: WorkerTargetCheck[]) {
  if (checks.some((check) => check.status === "incompatible")) return "incompatible" as const;
  if (checks.some((check) => check.status === "unknown")) return "unknown" as const;
  return "compatible" as const;
}

// eslint-disable-next-line complexity
export async function checkWorkerTarget(
  paseo: PaseoApi,
  parent: PaseoAgent,
  selection?: WorkerConfig,
): Promise<WorkerTargetPreflight> {
  const {
    type = "self",
    provider: requestedProvider,
    model: requestedModel,
    thinking: requestedThinking,
  } = selection ?? {};
  let defaults: Awaited<ReturnType<typeof workerDefaults>>;
  try {
    defaults = await workerDefaults(paseo, parent, type, requestedProvider);
  } catch (error) {
    return {
      provider: requestedProvider ?? parent.provider,
      profile: type !== "self" && type !== "research" ? type : undefined,
      model: requestedModel,
      thinking: requestedThinking,
      status: "incompatible",
      checks: [{ kind: "profile", status: "incompatible", message: errorTextForPreflight(error) }],
    };
  }
  const provider = defaults.provider;
  const inheritedModel = defaults.model;
  const selectedModel =
    requestedModel && requestedModel !== "inherit" ? requestedModel : inheritedModel;
  const thinking = requestedThinking ?? defaults.thinkingOptionId;
  const profile = type !== "self" && type !== "research" ? type : undefined;
  const config = {
    provider,
    ...(profile ? { profile } : {}),
    ...(selectedModel ? { model: selectedModel } : {}),
    ...(thinking ? { thinking } : {}),
  };
  if (typeof paseo.providers?.listModels !== "function") {
    return {
      ...config,
      status: "unknown",
      checks: [
        {
          kind: "model",
          status: "unknown",
          message: "The host cannot list provider models to verify this Agent configuration.",
        },
      ],
    };
  }
  let catalog: Awaited<ReturnType<PaseoApi["providers"]["listModels"]>>;
  try {
    catalog = await paseo.providers.listModels(provider, { cwd: parent.cwd });
  } catch (error) {
    return {
      ...config,
      status: "unknown",
      checks: [
        {
          kind: "model",
          status: "unknown",
          message: `Could not verify models for provider "${provider}": ${errorTextForPreflight(error)}`,
        },
      ],
    };
  }
  if (catalog.error) {
    return {
      ...config,
      status: "unknown",
      checks: [
        {
          kind: "model",
          status: "unknown",
          message: `Could not verify models for provider "${provider}": ${catalog.error}`,
        },
      ],
    };
  }
  const selectable = (catalog.models ?? []).filter((model) => model.isSelectable !== false);
  const checks: WorkerTargetCheck[] = [];
  if (!selectable.length) {
    checks.push({
      kind: "model",
      status: "incompatible",
      message: `Provider "${provider}" has no selectable models.`,
    });
    return { ...config, status: combinedStatus(checks), checks };
  }
  const chosen = selectedModel
    ? selectable.find(
        (model) => model.id === selectedModel || model.aliases?.includes(selectedModel),
      )
    : (selectable.find((model) => model.isDefault) ?? selectable[0]);
  if (!chosen) {
    checks.push({
      kind: "model",
      status: "incompatible",
      message: `Provider "${provider}" does not offer model "${selectedModel}".`,
    });
    return { ...config, status: combinedStatus(checks), checks };
  }
  checks.push({
    kind: "model",
    status: "compatible",
    message: `Model ${provider}/${chosen.id} is available.`,
  });
  if (thinking) {
    if (!chosen.thinkingOptions)
      checks.push({
        kind: "thinking",
        status: "unknown",
        message: `Provider "${provider}" did not report thinking options for model "${chosen.id}".`,
      });
    else if (!chosen.thinkingOptions.some((option) => option.id === thinking))
      checks.push({
        kind: "thinking",
        status: "incompatible",
        message: `Model "${chosen.id}" does not support thinking level "${thinking}".`,
      });
    else
      checks.push({
        kind: "thinking",
        status: "compatible",
        message: `Thinking level "${thinking}" is supported by model "${chosen.id}".`,
      });
  }
  return {
    ...config,
    provider,
    model: chosen.id,
    ...(thinking ? { thinking } : {}),
    status: combinedStatus(checks),
    checks,
  };
}

function errorTextForPreflight(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1200);
}
