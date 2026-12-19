import {
  decisionOptionSide,
  type DecisionKind,
  type DecisionOption,
  type DecisionParseStatus,
  type DecisionRisk,
} from "../shared/contracts.js";

export type AdapterMode = "native" | "queue" | "read-only";
export type CapabilityName =
  | "permissions"
  | "elicitation"
  | "planApproval"
  | "liveSteer"
  | "cancel"
  | "lateResponse"
  | "idempotency";

export interface DecisionAdapterCapabilities {
  permissions: "structured" | "hook" | "none";
  elicitation: "form" | "url" | "none";
  planApproval: boolean;
  liveSteer: "native" | "delivery-only" | "none";
  cancel: "idempotent" | "best-effort" | "none";
  lateResponse: "defined" | "unknown";
  idempotency: "supported" | "caller-managed" | "none";
  version: string;
}

export interface CapabilityDegradation {
  capability: CapabilityName | "version";
  mode: Exclude<AdapterMode, "native">;
  reason: string;
}

export interface AdapterDecisionInput {
  workspaceId?: string;
  spaceId?: string;
  assignmentId?: string;
  agentId?: string;
  idempotencyKey: string;
  provider: string;
  providerRequestId: string;
  kind: DecisionKind;
  title: string;
  summary: string;
  subject: string;
  args: Record<string, unknown>;
  risk: DecisionRisk;
  options: DecisionOption[];
  parseStatus: DecisionParseStatus;
  expiresAt?: string;
}

export interface ProviderDecisionEvent {
  workspaceId?: string;
  spaceId?: string;
  assignmentId?: string;
  agentId?: string;
  idempotencyKey?: string;
  providerRequestId: string;
  kind: "command" | "file-change" | "mcp-tool" | "plan" | "question" | "permission";
  title?: string;
  summary?: string;
  subject?: string;
  args?: Record<string, unknown>;
  command?: string | string[];
  paths?: string[];
  toolName?: string;
  mcpServer?: string;
  reason?: string;
  risk?: Partial<DecisionRisk>;
  options?: DecisionOption[];
  rawInput?: string;
  expiresAt?: string;
}

export interface DecisionAdapter {
  provider: string;
  version: string;
  selectionReason: string;
  capabilities: DecisionAdapterCapabilities;
  toDecisionInput(event: ProviderDecisionEvent): AdapterDecisionInput;
  checkVersion(version: string): {
    compatible: boolean;
    expected: string;
    actual: string;
    degradation: CapabilityDegradation | null;
  };
  degrade(
    capability: CapabilityName,
    overrides?: Partial<DecisionAdapterCapabilities>,
  ): CapabilityDegradation | null;
  capabilityPlan(overrides?: Partial<DecisionAdapterCapabilities>): {
    capabilities: DecisionAdapterCapabilities;
    degradations: CapabilityDegradation[];
  };
}

const codexCapabilities: DecisionAdapterCapabilities = {
  permissions: "structured",
  elicitation: "form",
  planApproval: true,
  liveSteer: "delivery-only",
  cancel: "idempotent",
  lateResponse: "defined",
  idempotency: "caller-managed",
  version: "codex-app-server/1",
};

function isCompoundCommand(command: string) {
  return /(?:&&|\|\||[;|\n]|\$\()/.test(command);
}

function scopePreview(args: Record<string, unknown>) {
  if (typeof args.command === "string") return args.command;
  if (Array.isArray(args.command)) return args.command.join(" ");
  if (Array.isArray(args.paths)) return args.paths.join(", ");
  if (typeof args.paths === "string") return args.paths;
  if (typeof args.url === "string") return args.url;
  if (typeof args.toolName === "string") return args.toolName;
  return JSON.stringify(args);
}

function defaultOptions(args: Record<string, unknown>): DecisionOption[] {
  const preview = scopePreview(args).slice(0, 1000);
  return [
    { id: "approve", kind: "approve", label: "Approve", scopePreview: preview },
    { id: "reject", kind: "reject", label: "Reject", scopePreview: "" },
  ];
}

function mergeMissingArgs(target: Record<string, unknown>, source: Record<string, unknown>) {
  for (const [key, value] of Object.entries(source)) {
    if (target[key] === undefined) target[key] = value;
  }
}

function parseArgs(event: ProviderDecisionEvent): {
  args: Record<string, unknown>;
  parseStatus: DecisionParseStatus;
} {
  const args: Record<string, unknown> = { ...event.args };
  if (event.command !== undefined) args.command = event.command;
  if (event.paths !== undefined) args.paths = event.paths;
  if (event.toolName !== undefined) args.toolName = event.toolName;
  if (event.mcpServer !== undefined) args.mcpServer = event.mcpServer;
  let parseStatus: DecisionParseStatus = Object.keys(args).length ? "ok" : "missing";
  if (event.rawInput === undefined) return { args, parseStatus };
  try {
    const parsed: unknown = JSON.parse(event.rawInput);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      mergeMissingArgs(args, parsed as Record<string, unknown>);
      return { args, parseStatus: "ok" };
    }
  } catch {
    // Keep the raw input visible and flag the parse failure below.
  }
  args.rawInput = event.rawInput;
  parseStatus = "failed";
  return { args, parseStatus };
}

function canonicalKind(kind: ProviderDecisionEvent["kind"]): DecisionKind {
  if (kind === "plan") return "plan";
  if (kind === "question") return "question";
  return "permission";
}

function commandTextFrom(args: Record<string, unknown>) {
  if (typeof args.command === "string") return args.command;
  if (Array.isArray(args.command)) return args.command.join(" ");
  return undefined;
}

function compoundReason(args: Record<string, unknown>) {
  const command = commandTextFrom(args);
  return command && isCompoundCommand(command) ? "compound command" : null;
}

function mcpReason(event: ProviderDecisionEvent) {
  if (event.kind !== "mcp-tool" && !event.toolName) return null;
  const server = event.mcpServer ? `${event.mcpServer}/` : "";
  return `MCP tool ${server}${event.toolName ?? "approval"}`;
}

function inferRisk(
  event: ProviderDecisionEvent,
  args: Record<string, unknown>,
  kind: DecisionKind,
): DecisionRisk {
  const reasons = [...(event.risk?.reasons ?? [])];
  let level: DecisionRisk["level"] = event.risk?.level ?? "low";
  const commandReason = compoundReason(args);
  if (commandReason) reasons.push(commandReason);
  const toolReason = mcpReason(event);
  if (toolReason) reasons.push(toolReason);
  if (event.kind === "file-change") reasons.push("file change");
  if (event.reason) reasons.push(event.reason);
  if (kind === "plan") reasons.push("plan approval");
  if (reasons.length && level === "low") level = "medium";
  return {
    level,
    reasons: [...new Set(reasons)],
    source: event.risk?.source ?? "codex-app-server",
  };
}

function eventTitle(event: ProviderDecisionEvent, commandText: string | undefined) {
  if (event.title) return event.title;
  if (commandText) return `Run ${commandText.slice(0, 80)}`;
  if (event.toolName)
    return `Approve ${event.mcpServer ? `${event.mcpServer}/` : ""}${event.toolName}`;
  if (event.kind === "plan") return "Approve plan";
  if (event.kind === "question") return "Answer question";
  return "Review request";
}

function eventSummary(event: ProviderDecisionEvent, commandText: string | undefined) {
  if (event.summary) return event.summary;
  if (commandText) return `Command: ${commandText}`;
  if (event.toolName) return `Tool: ${event.toolName}`;
  if (event.reason) return event.reason;
  return `${event.kind} request`;
}

function eventSubject(event: ProviderDecisionEvent, commandText: string | undefined) {
  if (event.subject) return event.subject;
  if (commandText) return "shell";
  if (event.toolName) return "mcp";
  return event.kind;
}

export function createCodexDecisionAdapter(
  config: {
    version?: string;
    capabilities?: Partial<DecisionAdapterCapabilities>;
  } = {},
): DecisionAdapter {
  const version = config.version ?? codexCapabilities.version;
  const capabilities: DecisionAdapterCapabilities = {
    ...codexCapabilities,
    ...config.capabilities,
    version,
  };
  const adapter: DecisionAdapter = {
    provider: "codex",
    version,
    selectionReason:
      "Codex app-server exposes structured command/file/MCP approval requests, turn cancellation and persistent threads, and Bunny already selects Codex for read-only review; it is the most stable programmatic surface for the first adapter. In-turn steering is delivery-only in Bunny P0.",
    capabilities,
    toDecisionInput(event) {
      const { args, parseStatus } = parseArgs(event);
      const kind = canonicalKind(event.kind);
      const commandText = commandTextFrom(args);
      const preview = scopePreview(args);
      const optionInput = event.options?.length ? event.options : defaultOptions(args);
      const mappedOptions = optionInput.map((item) => ({
        id: item.id,
        kind: item.kind,
        label: item.label,
        scopePreview: item.scopePreview || preview,
      }));
      const result: AdapterDecisionInput = {
        idempotencyKey: event.idempotencyKey ?? `${adapter.provider}:${event.providerRequestId}`,
        provider: adapter.provider,
        providerRequestId: event.providerRequestId,
        kind,
        title: eventTitle(event, commandText),
        summary: eventSummary(event, commandText),
        subject: eventSubject(event, commandText),
        args,
        risk: inferRisk(event, args, kind),
        options: mappedOptions,
        parseStatus,
      };
      if (event.workspaceId) result.workspaceId = event.workspaceId;
      if (event.spaceId) result.spaceId = event.spaceId;
      if (event.assignmentId) result.assignmentId = event.assignmentId;
      if (event.agentId) result.agentId = event.agentId;
      if (event.expiresAt) result.expiresAt = event.expiresAt;
      return result;
    },
    checkVersion(actual) {
      const compatible = actual === version || actual.startsWith(`${version}.`);
      return {
        compatible,
        expected: version,
        actual,
        degradation: compatible
          ? null
          : {
              capability: "version",
              mode: "queue",
              reason: `Unknown Codex app-server contract version ${actual}; expected ${version}. Queue decisions until the adapter is updated.`,
            },
      };
    },
    degrade(capability, overrides = {}) {
      const caps = { ...capabilities, ...overrides };
      const queue = (reason: string): CapabilityDegradation => ({
        capability,
        mode: "queue",
        reason,
      });
      const readOnly = (reason: string): CapabilityDegradation => ({
        capability,
        mode: "read-only",
        reason,
      });
      if (capability === "permissions") {
        if (caps.permissions === "structured") return null;
        if (caps.permissions === "hook")
          return queue("Only hook-level permission hooks are available; queue for human review.");
        return readOnly("No permission surface; decisions stay read-only.");
      }
      if (capability === "elicitation") {
        if (caps.elicitation === "form") return null;
        if (caps.elicitation === "url")
          return queue("URL elicitation is queued as a link-based decision.");
        return queue("No elicitation surface; queue raw input for human review.");
      }
      if (capability === "planApproval")
        return caps.planApproval ? null : queue("Plan approval is unsupported; queue plan review.");
      if (capability === "liveSteer") {
        if (caps.liveSteer === "native") return null;
        if (caps.liveSteer === "delivery-only")
          return queue("Steering is delivered at the next decision point, not in-stack.");
        return readOnly("No live steering surface; decisions stay read-only.");
      }
      if (capability === "cancel") {
        if (caps.cancel === "idempotent") return null;
        if (caps.cancel === "best-effort")
          return queue("Cancel is best-effort; late responses are queued and reconciled.");
        return readOnly("Cancel is unsupported; decisions stay read-only.");
      }
      if (capability === "lateResponse")
        return caps.lateResponse === "defined"
          ? null
          : queue("Late response behavior is unknown; queue until reconciled.");
      if (capability === "idempotency")
        return caps.idempotency === "none"
          ? readOnly("No idempotency support; decisions stay read-only.")
          : null;
      return null;
    },
    capabilityPlan(overrides = {}) {
      const merged = { ...capabilities, ...overrides };
      const degradations = (
        [
          "permissions",
          "elicitation",
          "planApproval",
          "liveSteer",
          "cancel",
          "lateResponse",
          "idempotency",
        ] as CapabilityName[]
      )
        .map((capability) => adapter.degrade(capability, merged))
        .filter((item): item is CapabilityDegradation => Boolean(item));
      return { capabilities: merged, degradations };
    },
  };
  return adapter;
}

export const codexDecisionAdapter = createCodexDecisionAdapter();

export function decisionOptionsMatchAction(
  options: DecisionOption[],
  action: "approve" | "reject",
) {
  return options.some((option) => decisionOptionSide(option.kind) === action);
}
