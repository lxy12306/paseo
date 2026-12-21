import { workflowMessages } from "./client/workflow-messages.js";
import { useCallback } from "react";
import type { PluginClientContext, PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { OrchestrationPanel, WorkflowLibraryPanel } from "./client/panel.js";
import { SwarmPolicyPanel } from "./client/policy-panel.js";
import { REVIEW_PANEL, reviewParams, WorkflowReview } from "./client/workflow-review.js";
import {
  WORKFLOW_ARTIFACT_PANEL,
  WorkflowArtifactPanel,
  artifactPanelParams,
} from "./client/shared-artifacts.js";
import { launch } from "./shared/contracts.js";

export default function contribute(client: PluginClientContext) {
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
  };
}
