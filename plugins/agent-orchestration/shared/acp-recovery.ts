import { z } from "zod";

export const acpProbeResultSchema = z.object({
  ok: z.boolean(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  reply: z.string().optional(),
  at: z.number(),
  error: z.string().optional(),
});
export type AcpProbeResult = z.infer<typeof acpProbeResultSchema>;

export const acpRecoveryStatus = z.enum([
  "waiting",
  "probing",
  "recovered",
  "manual",
  "canceled",
  "done",
]);
export type AcpRecoveryStatus = z.infer<typeof acpRecoveryStatus>;

export const acpRecoveryEntrySchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  nodeKey: z.string().min(1),
  branch: z.string().min(1),
  round: z.number().int().nonnegative(),
  attempt: z.number().int().nonnegative(),
  provider: z.string().optional(),
  sessionId: z.string().optional(),
  creationKey: z.string().min(1).max(512).optional(),
  workspaceKey: z.string().min(1).max(512).optional(),
  model: z.string().min(1),
  thinking: z.string().optional(),
  status: acpRecoveryStatus,
  failures: z.number().int().nonnegative(),
  cause: z.string(),
  lastError: z.string().optional(),
  nextRetryAt: z.number().optional(),
  probe: acpProbeResultSchema.optional(),
  previousSessionId: z.string().optional(),
  rebuiltSessionId: z.string().optional(),
  reusedResult: z.boolean().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type AcpRecoveryEntry = z.infer<typeof acpRecoveryEntrySchema>;

export const acpRecoveryStateSchema = z.object({
  entries: z.array(acpRecoveryEntrySchema).max(200).default([]),
});
export type AcpRecoveryState = z.infer<typeof acpRecoveryStateSchema>;
