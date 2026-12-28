import path from "node:path";
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import { workflowPreflightCheck, type WorkflowPreflight } from "../shared/contracts.js";
import {
  childLists,
  type WorkflowDefinition,
  type WorkflowNode,
} from "../shared/workflow-definition.js";
import type { WorkerConfig } from "./execution.js";
import { checkWorkerTarget } from "./worker-config.js";

type Check = z.infer<typeof workflowPreflightCheck>;

export interface ActualVerificationEnvironment {
  host: string;
  cwd: string;
  toolchain: string;
  compileSource: string;
}

export function actualVerificationEnvironment(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): ActualVerificationEnvironment {
  return {
    host: env.PASEO_WORKFLOW_HOST?.trim() || "daemon",
    cwd,
    toolchain: env.PASEO_WORKFLOW_TOOLCHAIN?.trim() || process.execPath,
    compileSource: env.PASEO_WORKFLOW_COMPILE_SOURCE?.trim() || "workspace",
  };
}

function collectAgents(
  nodes: WorkflowNode[],
  output: Extract<WorkflowNode, { kind: "create-agent" }>[] = [],
) {
  for (const node of nodes) {
    if (node.kind === "create-agent") output.push(node);
    for (const children of childLists(node)) collectAgents(children, output);
  }
  return output;
}

function environmentChecks(
  definition: WorkflowDefinition,
  actual: ActualVerificationEnvironment,
): Check[] {
  const expected = definition.environment;
  if (!expected) return [];
  const checks: Check[] = [];
  if (expected.host) {
    const ok = expected.host === actual.host;
    checks.push({
      nodeId: "environment",
      label: "Verification environment",
      kind: "host",
      config: { expected: expected.host, actual: actual.host },
      status: ok ? "compatible" : "incompatible",
      message: ok
        ? `Verification host is ${actual.host}.`
        : `Verification host is ${actual.host}, but the workflow requires ${expected.host}. Refusing to run with a mismatched host or local build artifacts.`,
    });
  }
  if (expected.workdir) {
    const resolvedExpected = path.resolve(actual.cwd, expected.workdir);
    const ok = resolvedExpected === path.resolve(actual.cwd);
    checks.push({
      nodeId: "environment",
      label: "Verification environment",
      kind: "workdir",
      config: { expected: resolvedExpected, actual: actual.cwd },
      status: ok ? "compatible" : "incompatible",
      message: ok
        ? `Verification workdir is ${actual.cwd}.`
        : `Verification workdir ${actual.cwd} differs from the workflow requirement ${resolvedExpected}.`,
    });
  }
  if (expected.toolchain) {
    const expectedPath = path.resolve(actual.cwd, expected.toolchain);
    const actualPath = path.resolve(actual.toolchain);
    const ok =
      expected.toolchain === actual.toolchain ||
      expectedPath === actualPath ||
      actualPath.endsWith(path.sep + expected.toolchain) ||
      path.basename(actualPath) === expected.toolchain;
    checks.push({
      nodeId: "environment",
      label: "Verification environment",
      kind: "toolchain",
      config: { expected: expected.toolchain, actual: actual.toolchain },
      status: ok ? "compatible" : "incompatible",
      message: ok
        ? `Verification toolchain is ${actual.toolchain}.`
        : `Verification toolchain ${actual.toolchain} differs from the workflow requirement ${expected.toolchain}. Refusing to use the local toolchain.`,
    });
  }
  if (expected.compileSource) {
    const ok = expected.compileSource === actual.compileSource;
    checks.push({
      nodeId: "environment",
      label: "Verification environment",
      kind: "compileSource",
      config: { expected: expected.compileSource, actual: actual.compileSource },
      status: ok ? "compatible" : "incompatible",
      message: ok
        ? `Compiled artifact source is ${actual.compileSource}.`
        : `Compiled artifact source is ${actual.compileSource}, but the workflow requires ${expected.compileSource}. Refusing to verify with local build artifacts.`,
    });
  }
  return checks;
}

function workerSelection(
  node: Extract<WorkflowNode, { kind: "create-agent" }>,
  backup: boolean,
): WorkerConfig {
  const target = backup ? (node.backup ?? {}) : node;
  return {
    key: node.id + (backup ? ":backup" : ""),
    type: target.profile ?? "self",
    provider: target.provider,
    model: target.model,
    thinking: target.thinking,
    readOnly: node.access === "read-only",
    structured: true,
  };
}

export async function runWorkflowPreflight(input: {
  definition: WorkflowDefinition;
  parent: PaseoAgent;
  paseo: PaseoApi;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): Promise<WorkflowPreflight> {
  const { definition, parent, paseo, cwd } = input;
  const actual = actualVerificationEnvironment(cwd, input.env);
  const checks: Check[] = environmentChecks(definition, actual);
  const catalogAvailable = typeof paseo.providers?.listModels === "function";
  for (const node of collectAgents(definition.nodes)) {
    const targets: Array<["primary" | "backup", boolean]> = [["primary", false]];
    if (node.backup) targets.push(["backup", true]);
    for (const [role, isBackup] of targets) {
      if (!catalogAvailable) {
        const selection = workerSelection(node, isBackup);
        const explicit = Boolean(
          selection.provider ||
          (selection.type && selection.type !== "self") ||
          selection.model ||
          selection.thinking,
        );
        if (!explicit) continue;
      }
      const selection = workerSelection(node, isBackup);
      const result = await checkWorkerTarget(paseo, parent, selection);
      const config: Record<string, string> = {};
      if (result.provider) config.provider = result.provider;
      if (result.profile) config.profile = result.profile;
      if (result.model) config.model = result.model;
      if (result.thinking) config.thinking = result.thinking;
      for (const check of result.checks)
        checks.push({
          nodeId: node.id,
          label: node.label,
          target: role,
          kind: check.kind,
          config,
          status: check.status,
          message: check.message,
        });
    }
  }
  let status: WorkflowPreflight["status"] = "passed";
  if (checks.some((check) => check.status === "incompatible")) status = "failed";
  else if (checks.some((check) => check.status === "unknown")) status = "unknown";
  return { status, checkedAt: Date.now(), checks };
}

export function preflightFailureMessage(preflight: WorkflowPreflight) {
  const problems = preflight.checks.filter((check) => check.status !== "compatible");
  const details = problems.map((check) => {
    const role = check.target ? ` (${check.target})` : "";
    const config = check.config ? ` [${JSON.stringify(check.config)}]` : "";
    const label = check.status === "unknown" ? "unknown" : "incompatible";
    return `${check.label}${role} ${check.kind} ${label}${config}: ${check.message}`;
  });
  return (
    "Workflow preflight failed before dispatching any business Agent:\n" +
    details.slice(0, 20).join("\n")
  );
}
