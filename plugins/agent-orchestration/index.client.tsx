import type { PluginClientContext } from "@getpaseo/plugin/client";
import { OrchestrationPanel } from "./client/panel.js";
import { launch } from "./shared/contracts.js";

export default function contribute(client: PluginClientContext) {
  const panel = "orchestration";
  const removePanel = client.addAgentPanel({
    id: panel,
    title: "Orchestration",
    icon: "Network",
    Component: OrchestrationPanel,
  });
  const removeCenter = client.addCommandCenterItem({
    id: "open-orchestration",
    title: "Open orchestration",
    icon: "Network",
    context: "agent",
    onSelect: ({ openPanel }) => openPanel(panel),
  });
  const removeCommands = (["swarm", "run-workflow", "paseo-swarm", "paseo-workflow"] as const).map(
    (name) =>
      client.addSlashCommand({
        name,
        description: name.endsWith("swarm")
          ? "Coordinate a live team of agents"
          : "Draft an editable workflow or load a Python file",
        argumentHint: "<task>",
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
    for (const remove of removeCommands) remove();
    removeCenter();
    removePanel();
  };
}
