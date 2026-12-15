import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { Text } from "react-native";
import type { Assignment, AssignmentResult } from "../shared/contracts.js";

export const taskStatus: Record<Assignment["status"], string> = {
  queued: "排队",
  running: "进行中",
  needs_summary: "待补总结",
  succeeded: "已完成",
  failed: "失败",
  canceled: "已取消",
};

export function ResultRow({ item, theme }: PluginTimelineItemProps<AssignmentResult>) {
  const style = useMemo(
    () => ({ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }),
    [theme],
  );
  const { title, status, summary, error } = item.data;
  const detail = summary ?? error;
  return (
    <Text selectable style={style}>
      Bunny · {title} · {taskStatus[status]}
      {detail ? `\n${detail}` : ""}
    </Text>
  );
}

export function SegmentRow({ item, theme }: PluginTimelineItemProps<{ note: string }>) {
  const style = useMemo(
    () => ({ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }),
    [theme],
  );
  return <Text style={style}>Bunny 片段 · {item.data.note}</Text>;
}
