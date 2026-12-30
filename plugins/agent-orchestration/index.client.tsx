import { workflowMessages } from "./client/workflow-messages.js";
import { useCallback, useEffect, useSyncExternalStore, useState } from "react";
import type {
  PluginClientContext,
  PluginAgentPanelProps,
  PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { OrchestrationPanel, WorkflowLibraryPanel } from "./client/panel.js";
import { SwarmPolicyPanel } from "./client/policy-panel.js";
import { REVIEW_PANEL, reviewParams, WorkflowReview } from "./client/workflow-review.js";
import {
  WORKFLOW_ARTIFACT_PANEL,
  WorkflowArtifactPanel,
  artifactPanelParams,
} from "./client/shared-artifacts.js";
import {
  inspect,
  launch,
  listRuns,
  observeRun,
  observeWorkspaceWorkflows,
  type Run,
  type WorkflowIndicator,
} from "./shared/contracts.js";
import { pendingRequestStore } from "./client/pending-requests.js";
import { PendingRequestCard } from "./client/pending-request-card.js";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import type { PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { useWorkflowTranslation } from "./client/workflow-messages.js";

const emptyFooterRuns: Run[] = [];

function staleFooterRun(previous: Run, next: Run) {
  if (previous.status === "running" || next.status !== "running") return false;
  if ((next.startedAt ?? 0) > (previous.startedAt ?? 0)) return false;
  // A failed branch may be retried in the same run. Only a new attempt
  // or a newly reached node can supersede a confirmed terminal snapshot.
  return !next.execution?.some((step) => {
    const prior = previous.execution?.find((item) => item.key === step.key);
    return !prior || (step.attempt ?? 0) > (prior.attempt ?? 0);
  });
}

function WorkflowPendingFooter({ agentId, theme, layout }: PluginChatFooterItemProps) {
  const [snapshot, setSnapshot] = useState<{ agentId: string; runs: Run[] }>();
  const runs = snapshot?.agentId === agentId ? snapshot.runs : emptyFooterRuns;
  const [revision, setRevision] = useState(0);
  const list = useRpc(listRuns);
  const read = useRpc(inspect);
  useEffect(() => {
    let cancelled = false;
    async function reconcile() {
      const listed = await list({ agentId });
      if (cancelled) return;
      // A remote answer can finish a run between notifications. Include only
      // terminal runs whose questions this agent has already displayed.
      const ids = new Set(pendingRequestStore.active(agentId).map((item) => item.runId));
      for (const entry of listed.runs) if (entry.status === "running") ids.add(entry.runId);
      const loaded = await Promise.all(
        [...ids].map(async (runId) => {
          const { run } = await read({ agentId, runId });
          return run?.id === runId ? run : null;
        }),
      );
      if (cancelled) return;
      setSnapshot((previous) => {
        const known = new Map(
          (previous?.agentId === agentId ? previous.runs : []).map((run) => [run.id, run]),
        );
        for (const run of loaded) {
          if (!run) continue;
          const prior = known.get(run.id);
          if (prior && staleFooterRun(prior, run)) continue;
          if (
            run.status === "running" ||
            pendingRequestStore.active(agentId, run.id).length ||
            prior
          )
            known.set(run.id, run);
        }
        return { agentId, runs: [...known.values()] };
      });
    }
    // An unavailable host cannot confirm that a pending question disappeared.
    void reconcile().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [agentId, list, read, revision]);
  useSubscription(observeRun, { agentId, allRuns: true }, () => {
    setRevision((value) => value + 1);
  });
  useEffect(() => {
    // A dropped subscription stays closed; reconcile pending receipts after reconnect.
    const timer = setInterval(() => setRevision((value) => value + 1), 1_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <PendingRequestCard
      agentId={agentId}
      run={runs[0] ?? null}
      runs={runs}
      colors={theme.colors}
      compact={layout.compact}
      initialCollapsed
      testID="workflow-chat-footer"
    />
  );
}

export default function contribute(client: PluginClientContext) {
  let indicators: Record<string, WorkflowIndicator> = {};
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const updateIndicators = (next: Record<string, WorkflowIndicator>) => {
    indicators = next;
    for (const listener of listeners) listener();
  };
  function WorkflowBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const { t } = useWorkflowTranslation();
    const read = () =>
      Object.hasOwn(indicators, workspaceId) ? indicators[workspaceId] : undefined;
    const status = useSyncExternalStore(subscribe, read, read);
    if (!status) return null;
    if (status === "approval" || status === "input") {
      return (
        <WorkspaceRowBadge
          icon={status === "approval" ? "ShieldAlert" : "MessageCircle"}
          label={t(status === "approval" ? "workflowApprovalIndicator" : "workflowInputIndicator")}
          tone="warning"
        />
      );
    }
    return (
      <WorkspaceRowBadge
        icon={status === "failed" ? "CircleAlert" : "CirclePlay"}
        label={t(status === "failed" ? "workflowFailedIndicator" : "workflowRunningIndicator")}
        tone={status === "failed" ? "danger" : "info"}
      />
    );
  }
  const removeBadge = client.addWorkspaceRowBadgeItem?.({
    id: "workflow-status",
    title: workflowMessages.message("workflow"),
    icon: "Workflow",
    Component: WorkflowBadge,
  });
  const stopIndicators =
    typeof client.addWorkspaceRowBadgeItem === "function"
      ? client.subscribe(
          observeWorkspaceWorkflows,
          {},
          ({ workspaces, waiting }) => updateIndicators({ ...workspaces, ...waiting }),
          {
            onClosed: () => updateIndicators({}),
          },
        )
      : undefined;
  void stopIndicators?.ready.catch(() => updateIndicators({}));
  const removeFooter = client.addChatFooterItem
    ? client.addChatFooterItem({
        id: "workflow-pending",
        Component: WorkflowPendingFooter,
      })
    : undefined;
  const panel = "orchestration";
  const removePanel = client.addAgentPanel({
    id: panel,
    title: workflowMessages.message("orchestration"),
    icon: "Network",
    Component: OrchestrationPanel,
  });
  const removeReview = client.addWorkspacePanel({
    id: REVIEW_PANEL,
    title: workflowMessages.message("reviewTitle"),
    icon: "FileText",
    params: reviewParams,
    identity: ({ agentId, runId, node }) => JSON.stringify([agentId, runId, node]),
    Component: WorkflowReview,
  });
  const removeArtifactPanel = client.addWorkspacePanel({
    id: WORKFLOW_ARTIFACT_PANEL,
    title: workflowMessages.message("artifactTitle"),
    icon: "FileText",
    params: artifactPanelParams,
    identity: ({ agentId, runId, path }) => JSON.stringify([agentId, runId, path ?? null]),
    Component: WorkflowArtifactPanel,
  });
  const removeCenter = client.addCommandCenterItem({
    id: "open-orchestration",
    title: workflowMessages.message("openOrchestration"),
    icon: "Network",
    context: "agent",
    onSelect: ({ openPanel }) => openPanel(panel),
  });
  function OpenWorkflowPanel(props: PluginAgentPanelProps) {
    const openRun = useCallback(
      (workspaceId: string, agentId: string) => client.openPanel(panel, { workspaceId, agentId }),
      [],
    );

    return <WorkflowLibraryPanel key={props.params.agentId} {...props} openRun={openRun} />;
  }
  const library = "workflow-library";
  const removeLibrary = client.addAgentPanel({
    id: library,
    title: workflowMessages.message("library"),
    icon: "FolderOpen",
    Component: OpenWorkflowPanel,
  });
  const removeOpenWorkflow = client.addCommandCenterItem({
    id: "open-workflow",
    title: workflowMessages.message("openWorkflow"),
    icon: "FolderOpen",
    keywords: ["recent", "python"],
    context: "agent",
    onSelect: ({ openPanel }) => openPanel(library),
  });
  const removeOpenCommand = client.addSlashCommand({
    name: "open-workflow",
    argumentHint: "",
    description: workflowMessages.message("browseHint"),
    context: "agent",
    onSubmit: ({ openPanel }) => openPanel(library),
  });
  const policyPanel = "swarm-policy";
  const removePolicyPanel = client.addAgentPanel({
    id: policyPanel,
    title: "主从策略",
    icon: "Users",
    Component: SwarmPolicyPanel,
  });
  const removeOpenPolicy = client.addCommandCenterItem({
    id: "open-swarm-policy",
    title: "打开主从策略",
    icon: "Users",
    keywords: ["swarm", "policy", "master", "worker", "主从", "策略"],
    context: "agent",
    onSelect: ({ openPanel }) => openPanel(policyPanel),
  });
  const removePolicyCommand = client.addSlashCommand({
    name: "swarm-policy",
    argumentHint: "",
    description: "打开主从策略页面",
    context: "agent",
    onSubmit: ({ openPanel }) => openPanel(policyPanel),
  });
  const removeCommands = (["swarm", "run-workflow", "paseo-swarm", "paseo-workflow"] as const).map(
    (name) =>
      client.addSlashCommand({
        name,
        description: name.endsWith("swarm")
          ? "Coordinate a live team of agents"
          : workflowMessages.message("draftHint"),
        argumentHint: name.endsWith("swarm") ? "<task>" : workflowMessages.message("task"),
        context: "agent",
        async onSubmit({ agent, args, openPanel, rpc }) {
          const mode = name.endsWith("swarm") ? "swarm" : "workflow";
          if (args.trim() && !(mode === "swarm" && args.trim() === "board")) {
            await rpc(launch, { agentId: agent.id, mode, request: args });
          }
          openPanel(panel);
        },
      }),
  );
  return () => {
    stopIndicators?.();
    removeBadge?.();
    removePolicyCommand();
    removeOpenPolicy();
    removePolicyPanel();
    for (const remove of removeCommands) remove();
    removeOpenCommand();
    removeOpenWorkflow();
    removeLibrary();
    removeCenter();
    removeReview();
    removeArtifactPanel();
    removePanel();
    removeFooter?.();
  };
}
