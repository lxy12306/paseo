/* eslint-disable react-perf/jsx-no-new-object-as-prop -- Orbit geometry scales with the available panel width and task counts. */
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";

export type OrbitIconName = "layers" | "tasks" | "file" | "decision";

const iconNames: Record<OrbitIconName, string> = {
  layers: "Layers",
  tasks: "LayoutGrid",
  file: "Box",
  decision: "Inbox",
};

export function OrbitIcon({
  name,
  color,
  size = 20,
}: {
  name: OrbitIconName;
  color: string;
  size?: number;
}) {
  return <Icon name={iconNames[name]} color={color} size={size} />;
}

export function OrbitEmblem({ name, color }: { name: OrbitIconName; color: string }) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ width: 42, height: 46, alignItems: "center", justifyContent: "center" }}
    >
      <View style={{ position: "absolute", opacity: 0.7 }}>
        <Icon name="Hexagon" color={color} size={42} />
      </View>
      <OrbitIcon name={name} color={color} />
    </View>
  );
}

const tracks = [66, 73, 87, 101, 121];
const planes = [
  { y: 147, shine: "#9885ff", shadow: "#34368f" },
  { y: 130, shine: "#3a9fff", shadow: "#124292" },
  { y: 113, shine: "#5cfcf5", shadow: "#076589" },
];
const orbit = {
  svg: `<svg viewBox="0 0 256 256" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="halo">
        <stop stop-color="#13c5f4" stop-opacity=".46"/>
        <stop offset="1" stop-color="#116cd2" stop-opacity="0"/>
      </radialGradient>
      <linearGradient id="cube" x2="1" y2="1">
        <stop stop-color="#38faff"/><stop offset="1" stop-color="#006abe"/>
      </linearGradient>
    </defs>
    <circle cx="128" cy="128" r="128" fill="url(#halo)"/>
    <g fill="none" stroke="#6cdcf8" stroke-opacity=".36">
      ${tracks.map((r) => `<circle cx="128" cy="125" r="${r}"/>`).join("")}
      <circle cx="128" cy="125" r="91" stroke-dasharray="1 5" stroke-width="4"/>
      <path d="M0 68h48l21 20h20M0 186h55l24-20h13M161 64h26l21-24h48
        M180 150h28l20 24h28M187 108h35l10-14h24M0 133h28l24-25h35"/>
    </g>
    <ellipse cx="128" cy="128" rx="108" ry="32" transform="rotate(-22 128 128)"
      fill="none" stroke="#8edfff" stroke-opacity=".82"/>
    ${planes
      .map(
        ({
          y,
          shine,
          shadow,
        }) => `<g transform="translate(128 ${y})" stroke="${shine}" stroke-linejoin="round">
      <path d="M-57 0 0 27 57 0v8L0 35-57 8Z" fill="${shadow}"/>
      <path d="M-57 0 0-27 57 0 0 27Z" fill="${shadow}"/>
      <path d="M-46 0 0-22 46 0 0 22Z" fill="none" opacity=".6"/>
      <path d="M-57 0 0 27 57 0M0 27v8" fill="none" stroke-width="1.5"/>
    </g>`,
      )
      .join("")}
    <g stroke="#afffff" stroke-linejoin="round">
      <path d="M128 65l21 11-21 11-21-11Z" fill="#bafffa"/>
      <path d="M107 76l21 11v25l-21-12Z" fill="url(#cube)"/>
      <path d="M128 87l21-11v24l-21 12Z" fill="#047cba"/>
    </g>
    <g fill="#c0ffff" stroke="#318bbb" stroke-width="1.5">
      <circle cx="32" cy="169" r="3.4"/><circle cx="204" cy="82" r="3.4"/>
      <circle cx="225" cy="116" r="3.4"/><circle cx="71" cy="173" r="3.4"/>
    </g>
  </svg>`,
};

function OrbitArt({ compact }: { compact: boolean }) {
  const size = compact ? 167 : 238;
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ position: "absolute", right: compact ? -13 : 22, top: "50%", marginTop: -size / 2 }}
    >
      <Icon icon={orbit} size={size} />
    </View>
  );
}

export function OrbitBanner({
  title,
  done,
  total,
  compact,
}: {
  title?: string;
  done: number;
  total: number;
  compact: boolean;
}) {
  return (
    <View
      style={{
        position: "relative",
        overflow: "hidden",
        minHeight: compact ? 128 : 178,
        justifyContent: "center",
        padding: compact ? 14 : 22,
        marginBottom: 14,
        borderRadius: 12,
        backgroundColor: "#0c203a",
        borderWidth: 1,
        borderColor: "#214664",
      }}
    >
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          justifyContent: "space-evenly",
        }}
      >
        {Array.from({ length: 8 }, (_, index) => (
          <View
            key={index}
            style={{ height: 1, backgroundColor: "#1a3651", marginLeft: index * 12 }}
          />
        ))}
      </View>
      <OrbitArt compact={compact} />
      <View style={{ alignItems: "flex-start", maxWidth: compact ? "63%" : "65%", gap: 8 }}>
        <Text style={{ color: "#80ebff", fontSize: 12, fontWeight: "600" }}>
          {title ? "当前事项" : "事项"}
        </Text>
        <Text
          accessibilityRole="header"
          style={{
            color: "#f4fbff",
            fontWeight: "700",
            fontSize: compact ? 18 : 25,
          }}
        >
          {title ?? "事项概览"}
        </Text>
        {total > 0 ? (
          <View
            accessibilityRole="progressbar"
            accessibilityLabel="已完成任务"
            aria-valuemin={0}
            aria-valuenow={done}
            aria-valuemax={total}
            style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}
          >
            <View style={{ flexDirection: "row", gap: 2 }}>
              {Array.from({ length: 12 }, (_, index) => (
                <View
                  key={index}
                  style={{
                    width: compact ? 4 : 7,
                    height: 6,
                    transform: [{ skewX: "-20deg" }],
                    backgroundColor:
                      index < Math.round((done / total) * 12) ? "#51e5ff" : "#365571",
                  }}
                />
              ))}
            </View>
            <Text style={{ color: "#acf8ff", fontVariant: ["tabular-nums"] }}>
              {done} / {total}
            </Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}
