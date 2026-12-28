import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { execCommand } from "@getpaseo/plugin/server";
import type { PaseoAgent, PaseoAgentHandle, PaseoAgentRunResult } from "@getpaseo/client";
import type { Member, Run } from "../shared/contracts.js";
import type { ExecutionNode } from "../shared/workflow-definition.js";

export type TurnUsage = NonNullable<NonNullable<PaseoAgentRunResult["final"]>["lastUsage"]>;
export interface TurnResult {
  text: string;
  usage?: TurnUsage;
}

// Only the member preview is bounded. Turn results and Python return values stay intact.
export function memberSummary(value: unknown) {
  const text = typeof value === "string" ? value.trim() : JSON.stringify(value);
  return (text || "Completed").slice(0, 6000).trimEnd();
}

export interface WorkerTargetInfo {
  provider: string;
  model?: string;
  profile?: string;
  supportsMcpServers?: boolean;
  modes?: Array<{ id: string; label?: string }>;
}

export interface WorkerConfig {
  provider?: string;
  model?: string;
  thinking?: string;
  readOnly?: boolean;
  permissionMode?: string;
  toolsAllow?: string[];
  toolsDeny?: string[];
  mcpServers?: Record<string, unknown>;
  toolPolicy?: import("@getpaseo/client").PaseoAgentConfig["toolPolicy"];
  structured?: boolean;
  workspace?: "inherit" | "branch" | "share";
  type?: string;
  swarmKind?: Member["kind"];
  generation?: number;
  key: string;
}

export interface OptimizationContextQuery {
  nodeId?: string;
  agentId?: string;
  role?: string;
}

export interface Execution {
  run: Run;
  parent: PaseoAgent;
  signal: AbortSignal;
  readonly optimizationDirectory?: string;
  optimizationContext?(query?: OptimizationContextQuery): string | undefined;
  verifyWorker?(worker: PaseoAgent): Promise<void>;
  preflight?(): Promise<NonNullable<Run["preflight"]>>;
  onNodeWaiting?(entry: ExecutionNode): void;
  publish(): void;
  ref(agentId: string): PaseoAgentHandle;
  create(title: string, config: WorkerConfig): Promise<PaseoAgentHandle>;
  resolveWorker?(config: WorkerConfig): Promise<WorkerTargetInfo>;
  retire(agent: PaseoAgentHandle): Promise<void>;
  turn(
    agent: PaseoAgentHandle,
    prompt: string | null,
    member: Member,
    hasSubmittedResult?: () => boolean,
    expectedTurnId?: string,
  ): Promise<string>;
  turnWithUsage?(
    agent: PaseoAgentHandle,
    prompt: string | null,
    member: Member,
    hasSubmittedResult?: () => boolean,
    expectedTurnId?: string,
  ): Promise<TurnResult>;
  persistSwarm?(type: string, payload?: unknown, idempotencyKey?: string): Promise<void> | void;
  listAgents?(): Promise<PaseoAgent[]>;
  notify(text: string, sender?: string): Promise<void>;
  history(): Promise<unknown[]>;
  runIsExecuting?(id: string): boolean;
}

type TimelineEntry = Awaited<
  ReturnType<PaseoAgentHandle["timeline"]["refetch"]>
>["entries"][number];
type AgentPromptItem = Extract<TimelineEntry["item"], { type: "user_message" }>;

export async function findAgentTurn(
  agent: PaseoAgentHandle,
  matches: (item: AgentPromptItem) => boolean,
) {
  let page = await agent.timeline.refetch({ direction: "tail", limit: 100, wholeTurns: true });
  for (;;) {
    const prompt = page.entries.findLast(
      ({ turnId, item }) => turnId && item.type === "user_message" && matches(item),
    );
    if (prompt) return prompt.turnId;
    if (!page.hasOlder || !page.startCursor) return undefined;
    page = await agent.timeline.refetch({
      direction: "before",
      cursor: page.startCursor,
      limit: 100,
      wholeTurns: true,
    });
  }
}

// A transport error or an unavailable turn is not evidence that the task failed.
export class AgentTurnFailure extends Error {}
export class TurnUnavailableError extends Error {}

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
