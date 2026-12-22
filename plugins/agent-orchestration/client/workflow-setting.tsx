import { useCallback, useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";

type Colors = PluginAgentPanelProps["theme"]["colors"];

export function WorkflowSetting({
  colors,
  icon,
  label,
  hint,
  checked,
  disabled,
  onPress,
}: {
  colors: Colors;
  icon: string;
  label: string;
  hint?: string;
  checked: boolean;
  disabled: boolean;
  onPress(): void;
}) {
  const styles = useMemo(() => settingStyles(colors), [colors]);
  const rowStyle = useCallback(
    ({ pressed }: { pressed: boolean }) => [
      styles.row,
      disabled && styles.disabled,
      pressed && styles.pressed,
    ],
    [disabled, styles],
  );
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      aria-checked={checked}
      disabled={disabled}
      onPress={onPress}
      style={rowStyle}
    >
      <View style={styles.emblem}>
        <Icon name={icon} size={18} color={checked ? colors.accent : colors.foregroundMuted} />
      </View>
      <View style={styles.copy}>
        <Text style={styles.label}>{label}</Text>
        {hint && <Text style={styles.hint}>{hint}</Text>}
      </View>
      <View style={checked ? styles.on : styles.off}>
        <View style={styles.knob} />
      </View>
    </Pressable>
  );
}

function settingStyles(colors: Colors) {
  const row = {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 12,
    minHeight: 44,
    backgroundColor: colors.surface1,
    borderRadius: 10,
  } as const;
  const track = { width: 34, height: 20, padding: 3, borderRadius: 10 };
  return StyleSheet.create({
    row,
    pressed: { backgroundColor: colors.surface2 },
    disabled: { opacity: 0.55 },
    emblem: {
      width: 30,
      height: 30,
      borderRadius: 8,
      backgroundColor: colors.surface2,
      alignItems: "center",
      justifyContent: "center",
    },
    copy: { flex: 1, minWidth: 0, gap: 3 },
    label: { color: colors.foreground, fontWeight: "600", fontSize: 14 },
    hint: { color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 },
    on: { ...track, backgroundColor: colors.accent, alignItems: "flex-end" },
    off: { ...track, backgroundColor: colors.foregroundMuted, alignItems: "flex-start" },
    knob: { width: 14, height: 14, borderRadius: 7, backgroundColor: colors.accentForeground },
  });
}
