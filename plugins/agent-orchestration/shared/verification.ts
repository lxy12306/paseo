import { z } from "zod";

export const verificationEnvironmentSchema = z.object({
  host: z.string().min(1),
  cwd: z.string().min(1),
  toolchain: z.string().min(1),
  compileSource: z.string().min(1),
});
export type VerificationEnvironment = z.infer<typeof verificationEnvironmentSchema>;

export const verificationReportSchema = z.object({
  executionId: z.string().min(1).optional(),
  path: z.string().min(1),
  digest: z.string().optional(),
  summary: z.string().optional(),
  status: z.enum(["passed", "failed"]).optional(),
});
export type VerificationReport = z.infer<typeof verificationReportSchema>;

export const cleanupReceiptSchema = z.object({
  receiptId: z.string().min(1).optional(),
  executionId: z.string().min(1),
  directory: z.string().min(1),
  directoryIdentity: z.string().min(1).optional(),
  status: z.enum(["removed", "failed"]),
  at: z.number(),
});
export const verificationDirectoryIdentitySchema = z.object({
  path: z.string().min(1),
  canonical: z.string().min(1),
  identity: z.string().min(1),
});
export type VerificationDirectoryIdentity = z.infer<typeof verificationDirectoryIdentitySchema>;
export type CleanupReceipt = z.infer<typeof cleanupReceiptSchema>;

export const verificationExecutionSchema = z.object({
  executionId: z.string().min(1),
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  nodeKey: z.string().optional(),
  round: z.number().int().positive(),
  sourceVersion: z.string().min(1),
  environment: verificationEnvironmentSchema,
  temporaryDirectories: z.array(z.string().min(1)).optional(),
  temporaryDirectoryIdentities: z.array(verificationDirectoryIdentitySchema).optional(),
  status: z.enum(["running", "passed", "failed", "unknown"]),
  startedAt: z.number(),
  finishedAt: z.number().optional(),
  report: verificationReportSchema.optional(),
  cleanups: z.array(cleanupReceiptSchema).optional(),
});
export type VerificationExecution = z.infer<typeof verificationExecutionSchema>;

export const verificationContextSchema = z.object({
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  nodeKey: z.string().min(1).optional(),
  round: z.number().int().positive(),
  sourceVersion: z.string().min(1),
  environment: verificationEnvironmentSchema,
});
export type VerificationContext = z.infer<typeof verificationContextSchema>;

export type VerificationClassification =
  | "actual-run"
  | "same-version-reference"
  | "history"
  | "missing"
  | "mismatch";

export interface VerificationEvidenceAssessment {
  executionId: string;
  classification: VerificationClassification;
  original: {
    runId: string;
    nodeId: string;
    nodeKey?: string;
    round: number;
    sourceVersion: string;
    environment: VerificationEnvironment;
  };
  reasons: string[];
}

function environmentDiff(left: VerificationEnvironment, right: VerificationEnvironment) {
  const differences: string[] = [];
  if (left.host !== right.host) differences.push(`host ${left.host} != ${right.host}`);
  if (left.cwd !== right.cwd) differences.push(`cwd ${left.cwd} != ${right.cwd}`);
  if (left.toolchain !== right.toolchain)
    differences.push(`toolchain ${left.toolchain} != ${right.toolchain}`);
  if (left.compileSource !== right.compileSource)
    differences.push(`compileSource ${left.compileSource} != ${right.compileSource}`);
  return differences;
}

// eslint-disable-next-line complexity
export function classifyVerificationEvidence(
  executions: readonly VerificationExecution[],
  current: VerificationContext,
): VerificationEvidenceAssessment[] {
  // eslint-disable-next-line complexity
  return executions.map((execution) => {
    const reasons: string[] = [];
    const original = {
      runId: execution.runId,
      nodeId: execution.nodeId,
      nodeKey: execution.nodeKey,
      round: execution.round,
      sourceVersion: execution.sourceVersion,
      environment: execution.environment,
    };
    const mismatchedCleanups = (execution.cleanups ?? []).filter(
      (receipt) => receipt.executionId !== execution.executionId,
    );
    if (mismatchedCleanups.length)
      reasons.push(
        "Cleanup receipt belongs to another execution: " +
          mismatchedCleanups.map((receipt) => receipt.executionId).join(", "),
      );
    if (!execution.report) reasons.push("Missing test report.");
    else if (execution.report.executionId && execution.report.executionId !== execution.executionId)
      reasons.push(
        `Report execution ID ${execution.report.executionId} differs from ${execution.executionId}.`,
      );

    if (
      mismatchedCleanups.length ||
      (execution.report?.executionId && execution.report.executionId !== execution.executionId)
    ) {
      return { executionId: execution.executionId, classification: "mismatch", original, reasons };
    }
    if (!execution.report) {
      return { executionId: execution.executionId, classification: "missing", original, reasons };
    }

    const envDiff = environmentDiff(execution.environment, current.environment);
    if (envDiff.length) {
      return {
        executionId: execution.executionId,
        classification: "mismatch",
        original,
        reasons: [...reasons, "Environment mismatch: " + envDiff.join(", ")],
      };
    }
    if (
      execution.runId === current.runId &&
      execution.nodeId === current.nodeId &&
      execution.round === current.round &&
      execution.sourceVersion === current.sourceVersion
    ) {
      if (!execution.nodeKey || !current.nodeKey)
        return {
          executionId: execution.executionId,
          classification: "mismatch",
          original,
          reasons: [...reasons, "Missing execution instance key."],
        };
      if (execution.nodeKey !== current.nodeKey)
        return {
          executionId: execution.executionId,
          classification: "mismatch",
          original,
          reasons: [
            ...reasons,
            `Execution key ${execution.nodeKey} differs from current ${current.nodeKey}.`,
          ],
        };
      return {
        executionId: execution.executionId,
        classification: "actual-run",
        original,
        reasons,
      };
    }
    if (execution.round > current.round) {
      return {
        executionId: execution.executionId,
        classification: "mismatch",
        original,
        reasons: [
          ...reasons,
          `Future round ${execution.round} cannot satisfy current round ${current.round}.`,
        ],
      };
    }
    if (execution.sourceVersion === current.sourceVersion) {
      const ownership = [
        execution.runId !== current.runId ? `run ${execution.runId}` : "",
        execution.nodeId !== current.nodeId ? `node ${execution.nodeId}` : "",
        execution.round !== current.round ? `round ${execution.round}` : "",
      ].filter(Boolean);
      const prefix =
        execution.round < current.round
          ? `Earlier round ${execution.round} (current round ${current.round}) `
          : "";
      return {
        executionId: execution.executionId,
        classification: "same-version-reference",
        original,
        reasons: [...reasons, prefix + "Same source version evidence from " + ownership.join(", ")],
      };
    }
    if (execution.round < current.round) {
      return {
        executionId: execution.executionId,
        classification: "history",
        original,
        reasons: [...reasons, `Earlier round ${execution.round} (current round ${current.round}).`],
      };
    }
    return {
      executionId: execution.executionId,
      classification: "mismatch",
      original,
      reasons: [
        ...reasons,
        `Source version ${execution.sourceVersion} does not match ${current.sourceVersion}.`,
      ],
    };
  });
}

export function verificationSummary(assessments: readonly VerificationEvidenceAssessment[]) {
  if (!assessments.length) return "Verification: no executions recorded.";
  return assessments
    .map(
      (item) =>
        `Verification ${item.executionId}: ${item.classification}` +
        (item.reasons.length ? ` (${item.reasons.join(" ")})` : ""),
    )
    .join("\n");
}
