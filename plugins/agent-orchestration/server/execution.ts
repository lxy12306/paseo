import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { execCommand } from "@getpaseo/plugin/server";
import type { PaseoAgent, PaseoAgentHandle } from "@getpaseo/client";
import type { Member, Run } from "../shared/contracts.js";

export interface WorkerConfig {
  provider?: string;
  model?: string;
  thinking?: string;
  readOnly?: boolean;
  structured?: boolean;
  workspace?: "inherit" | "branch" | "share";
  type?: string;
  key: string;
}

export interface Execution {
  run: Run;
  parent: PaseoAgent;
  signal: AbortSignal;
  publish(): void;
  ref(agentId: string): PaseoAgentHandle;
  create(title: string, config: WorkerConfig): Promise<PaseoAgentHandle>;
  retire(agent: PaseoAgentHandle): Promise<void>;
  turn(
    agent: PaseoAgentHandle,
    prompt: string | null,
    member: Member,
    hasSubmittedResult?: () => boolean,
  ): Promise<string>;
  notify(text: string, sender?: string): Promise<void>;
  history(): Promise<unknown[]>;
}

export function errorText(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 3000);
}

export function untilAbort<T>(pending: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void pending.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        return resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        return reject(error);
      },
    );
  });
}

export async function canonicalWorkspace(cwd: string) {
  const directory = await realpath(cwd);
  const root = await execCommand("git", ["rev-parse", "--show-toplevel"], { cwd: directory }).then(
    ({ stdout }) => stdout.trim(),
    () => "",
  );
  return root ? realpath(root) : directory;
}

export const piWorkspaceSandbox =
  process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
