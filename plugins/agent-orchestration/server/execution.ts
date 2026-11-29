import type { PaseoAgent, PaseoAgentHandle } from "@getpaseo/client";
import type { Member, Run } from "../shared/contracts.js";

export interface WorkerConfig {
  provider?: string;
  model?: string;
  workspace?: "inherit" | "branch" | "share";
  type?: string;
  key: string;
}

export interface Execution {
  run: Run;
  parent: PaseoAgent;
  signal: AbortSignal;
  publish(): void;
  create(title: string, config: WorkerConfig): Promise<PaseoAgentHandle>;
  retire(agent: PaseoAgentHandle): Promise<void>;
  turn(
    agent: PaseoAgentHandle,
    prompt: string,
    member: Member,
    hasSubmittedResult?: () => boolean,
  ): Promise<string>;
  notify(text: string, sender?: string): Promise<void>;
  history(): Promise<unknown[]>;
}

export function errorText(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 3000);
}
