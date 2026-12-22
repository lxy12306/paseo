import { z } from "zod";
import type { PluginAgentCommandContext, PluginClientContext } from "@getpaseo/plugin/client";
import { BunnyPanel } from "./client/panel.js";
import { ResultRow, SegmentRow } from "./client/segment.js";
import { assignmentResult, enableBunny, newSegment } from "./shared/contracts.js";

const panel = "bunny";
const panelParams = z.object({
  view: z.enum(["spaces", "tasks", "library", "decisions"]).optional(),
  notice: z.literal("reopen").optional(),
});
const segmentSchema = z.object({ note: z.string() });

function openBunny(
  context: PluginAgentCommandContext,
  view?: "spaces" | "tasks" | "library" | "decisions",
  needsReopen = false,
) {
  context.workspaceLayout.open({
    panelId: panel,
    params: {
      agentId: context.agent.id,
      ...(view ? { view } : {}),
      ...(needsReopen ? { notice: "reopen" } : {}),
    },
  });
}

export default function contribute(client: PluginClientContext) {
  const removePanel = client.addAgentPanel({
    id: panel,
    title: "Bunny",
    icon: "Layers",
    params: panelParams,
    Component: BunnyPanel,
  });
  const removeSegment = client.addTimelineRenderer({
    kind: "bunny-segment",
    version: 1,
    schema: segmentSchema,
    Component: SegmentRow,
  });
  const removeResult = client.addTimelineRenderer({
    kind: "bunny-result",
    version: 1,
    schema: assignmentResult,
    Component: ResultRow,
  });
  const removeCenter = client.addCommandCenterItem({
    id: "open-bunny",
    title: "Open Bunny",
    icon: "Layers",
    context: "agent",
    onSelect: (context) => openBunny(context),
  });
  const removeBunny = client.addSlashCommand({
    name: "bunny",
    description: "把这段对话设为 Bunny 主管并打开事项面板",
    argumentHint: "",
    context: "agent",
    async onSubmit(context) {
      const result = await context.rpc(enableBunny, { agentId: context.agent.id, enabled: true });
      openBunny(context, "spaces", result.needsReopen);
    },
  });
  const removeSpace = client.addSlashCommand({
    name: "space",
    description: "打开 Bunny 事项",
    argumentHint: "",
    context: "agent",
    onSubmit: (context) => openBunny(context, "spaces"),
  });
  const removeLibrary = client.addSlashCommand({
    name: "library",
    description: "打开 Bunny 交付物",
    argumentHint: "",
    context: "agent",
    onSubmit: (context) => openBunny(context, "library"),
  });
  const removeSegmentCommand = client.addSlashCommand({
    name: "new-bunny",
    description: "保留账本，开始一个新的 Bunny 规划片段",
    argumentHint: "[说明]",
    context: "agent",
    async onSubmit(context) {
      await context.rpc(newSegment, {
        workspaceId: context.workspace.id,
        agentId: context.agent.id,
        note: context.args.trim() || undefined,
      });
      openBunny(context, "spaces");
    },
  });
  return () => {
    removeSegmentCommand();
    removeLibrary();
    removeSpace();
    removeBunny();
    removeCenter();
    removeResult();
    removeSegment();
    removePanel();
  };
}
