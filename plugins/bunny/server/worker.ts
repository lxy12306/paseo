import type { PaseoAgent, PaseoAgentConfig, PaseoApi } from "@getpaseo/client";
import type { Role } from "../shared/contracts.js";

type WorkerParent = Pick<
  PaseoAgent,
  "provider" | "model" | "cwd" | "currentModeId" | "availableModes" | "options" | "thinkingOptionId"
>;

export interface WorkerChoice {
  role: Role;
  provider?: string;
  model?: string;
  profile?: string;
  spaceProvider: string | null;
  spaceModel: string | null;
  cwd?: string;
}

export async function workerConfig(
  paseo: PaseoApi,
  parent: WorkerParent,
  choice: WorkerChoice,
): Promise<{ config: PaseoAgentConfig; provider: string; model: string }> {
  const profile = await findProfile(paseo, choice);
  const provider = profile?.provider ?? choice.provider ?? choice.spaceProvider ?? parent.provider;
  const defaults = provider === parent.provider ? parent : undefined;
  const model = await chooseModel(paseo, parent, choice, provider, profile?.model);
  // A worker profile may opt in to unattended writes. Never pass those options to a reviewer.
  const reviewOptions =
    provider === "codex" ? { sandbox_mode: "read-only", approval_policy: "never" } : {};
  const options =
    choice.role === "worker"
      ? { ...defaults?.options, ...(profile?.options ?? profile?.featureValues) }
      : reviewOptions;
  return {
    provider,
    model,
    config: {
      provider: `${provider}/${model}`,
      modeId: workerMode(parent, choice.role, provider, profile?.modeId),
      thinkingOptionId: profile?.thinkingOptionId ?? defaults?.thinkingOptionId ?? undefined,
      options,
      systemPrompt: profile?.systemPrompt,
    },
  };
}

function workerMode(
  parent: WorkerParent,
  role: Role,
  provider: string,
  profileMode?: string | null,
) {
  const inherited = provider === parent.provider;
  const current = inherited ? (parent.currentModeId ?? undefined) : undefined;
  if (role === "worker") return profileMode ?? current;
  if (provider === "codex") return undefined;
  if (provider === "copilot") return "https://agentclientprotocol.com/protocol/session-modes#plan";
  const modes = inherited ? parent.availableModes : [];
  return (
    modes.find((mode) => mode.id === "read-only")?.id ??
    modes.find((mode) => mode.id === "plan" || mode.id.endsWith("#plan"))?.id
  );
}

async function chooseModel(
  paseo: PaseoApi,
  parent: WorkerParent,
  choice: WorkerChoice,
  provider: string,
  profileModel?: string | null,
) {
  const spaceModel =
    provider === (choice.spaceProvider ?? parent.provider) ? choice.spaceModel : null;
  const requested =
    choice.model && choice.model !== "inherit" ? choice.model : (profileModel ?? spaceModel);
  const inherited = provider === parent.provider ? parent.model : null;
  if (inherited && (!requested || requested === inherited)) return inherited;
  return selectModel(paseo, provider, choice.cwd ?? parent.cwd, requested ?? inherited);
}

async function findProfile(paseo: PaseoApi, choice: WorkerChoice) {
  const name = choice.profile;
  if (!name) return undefined;
  if (choice.provider) throw new Error("Choose a provider or a profile.");
  const profiles = (await paseo.config.get()).config.agentProfiles ?? [];
  const profile = profiles.find((item) => item.id === name || item.name === name);
  if (!profile) throw new Error(`Unknown Paseo agent profile: ${name}`);
  return profile;
}

async function selectModel(paseo: PaseoApi, provider: string, cwd: string, model: string | null) {
  const catalog = await paseo.providers.listModels(provider, { cwd });
  if (catalog.error)
    throw new Error(`Could not list models for provider "${provider}": ${catalog.error}`);
  const selectable = (catalog.models ?? []).filter((item) => item.isSelectable !== false);
  if (!selectable.length) throw new Error(`Provider "${provider}" has no selectable models.`);
  const chosen = model
    ? selectable.find((item) => item.id === model || item.aliases?.includes(model))
    : (selectable.find((item) => item.isDefault) ?? selectable[0]);
  if (!chosen) throw new Error(`Provider "${provider}" does not offer model "${model}".`);
  return chosen.id;
}

export async function listModels(paseo: PaseoApi, provider: string, cwd: string) {
  const catalog = await paseo.providers.listModels(provider, { cwd });
  if (catalog.error)
    throw new Error(`Could not list models for provider "${provider}": ${catalog.error}`);
  return (catalog.models ?? [])
    .filter((item) => item.isSelectable !== false)
    .map((item) => ({ id: item.id, default: item.isDefault === true }));
}
