import { useCallback, useMemo, useState } from "react";
import { Text, View, type LayoutChangeEvent, type TextStyle, type ViewStyle } from "react-native";
import type { BoardPost } from "../shared/contracts.js";

interface GraphProps {
  posts: BoardPost[];
  color: string;
  accent: string;
  background: string;
}

function layout({ posts, color, accent, background }: GraphProps, width: number) {
  const names = new Set(["coordinator"]);
  const mentions = new Map<string, { from: string; to: string; count: number }>();
  for (const post of posts) {
    names.add(post.from);
    for (const to of post.recipients ?? []) {
      names.add(to);
      const key = post.from + ":" + to;
      const edge = mentions.get(key) ?? { from: post.from, to, count: 0 };
      edge.count++;
      mentions.set(key, edge);
    }
  }
  const height = Math.max(180, names.size * 26);
  const nodes = new Map(
    [...names].map((name, i) => {
      const angle = (2 * Math.PI * i) / names.size - Math.PI / 2;
      const x = width / 2 + Math.max(0, width / 2 - 50) * Math.cos(angle);
      const y = height / 2 + (height / 2 - 20) * Math.sin(angle);
      const style: TextStyle = {
        position: "absolute",
        left: x - 47,
        top: y - 10,
        width: 94,
        textAlign: "center",
        backgroundColor: background,
        color,
      };
      return [name, { name, x, y, style }];
    }),
  );
  const edges = [...mentions.entries()].map(([key, { from, to, count }]) => {
    const a = nodes.get(from)!;
    const b = nodes.get(to)!;
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    const rotate = Math.atan2(b.y - a.y, b.x - a.x) + "rad";
    const line: ViewStyle = {
      position: "absolute",
      left: (a.x + b.x - length) / 2,
      top: (a.y + b.y) / 2,
      width: length,
      height: Math.min(5, 1 + Math.log2(count)),
      backgroundColor: accent,
      transform: [{ rotate }],
    };
    const arrow: TextStyle = { position: "absolute", color: accent, right: length * 0.22, top: -9 };
    return { key, label: `${from} to ${to}, ${count} posts`, line, arrow };
  });
  return { frame: { height }, nodes: [...nodes.values()], edges };
}

export function BoardGraph({ posts, color, accent, background }: GraphProps) {
  const [width, setWidth] = useState(280);
  const graph = useMemo(
    () => layout({ posts, color, accent, background }, width),
    [posts, color, accent, background, width],
  );
  const resize = useCallback((e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width), []);
  return (
    <View accessibilityLabel="Swarm mentions" onLayout={resize} style={graph.frame}>
      {graph.edges.map((e) => (
        <View key={e.key} accessible accessibilityLabel={e.label} style={e.line}>
          <Text style={e.arrow}>▸</Text>
        </View>
      ))}
      {graph.nodes.map((n) => (
        <Text key={n.name} numberOfLines={1} style={n.style}>
          @{n.name}
        </Text>
      ))}
    </View>
  );
}
