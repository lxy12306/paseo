/* eslint-disable react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-array-as-prop, react-perf/jsx-no-new-object-as-prop -- The canvas positions graph primitives from its current document and viewport. */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { PanResponder, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginAgentPanelProps } from "@getpaseo/plugin/client";
import type { Run } from "../shared/contracts.js";
import {
  childLists,
  type ExecutionNode,
  type WorkflowNode,
} from "../shared/workflow-definition.js";

import { useWorkflowTranslation, type WorkflowTranslate } from "./workflow-messages.js";

export function branchLabel(t: WorkflowTranslate, node: WorkflowNode, index: number) {
  if (node.kind === "condition") return t(index === 0 ? "ifTrue" : "otherwise");
  if (node.kind === "loop") return t(index === 0 ? "repeat" : "limit");
  return t("branch", { number: index + 1 });
}

export function stepStatus(
  t: WorkflowTranslate,
  status: ExecutionNode["status"],
  runStatus?: Run["status"],
  cleanup = false,
) {
  if (cleanup && runStatus === "done") {
    if (status === "failed") return t("cleanupFailed");
    return t(status === "done" ? "cleaned" : "cleaning");
  }
  const stopped = runStatus === "failed" || runStatus === "canceled";
  return stopped && status !== "done" && status !== "failed"
    ? t("interrupted")
    : t(`step.${status}`);
}

type Colors = PluginAgentPanelProps["theme"]["colors"];
interface Point {
  x: number;
  y: number;
}
type Card = Point & { cleanup?: boolean; id: string; label: string; subtitle: string };
interface Branch {
  width: number;
  nodes: { node: WorkflowNode; branches: Branch[]; width: number }[];
}

const cardWidth = 194;
const cardHeight = 62;
const gap = 66;
const column = cardWidth + 42;
const padding = 24;

function measure(nodes: WorkflowNode[]): Branch {
  const measured = nodes.map((node) => {
    const branches = childLists(node).map(measure);
    return {
      node,
      branches,
      width: Math.max(
        column,
        branches.reduce((sum, b) => sum + b.width, 0),
      ),
    };
  });
  return { width: Math.max(column, ...measured.map(({ width }) => width)), nodes: measured };
}

function layoutWorkflow(nodes: WorkflowNode[], t: WorkflowTranslate) {
  const root = measure(nodes);
  const center = padding + root.width / 2;
  const cards: Card[] = [
    {
      id: "shared-directory",
      label: t("createDirectory"),
      subtitle: t("start"),
      x: center,
      y: padding,
    },
  ];
  const segments = new Map<string, [Point, Point]>();
  const labels: (Point & { label: string })[] = [];
  function segment(from: Point, to: Point) {
    if (from.x === to.x && from.y === to.y) return;
    segments.set(`${from.x}:${from.y}:${to.x}:${to.y}`, [from, to]);
  }
  function wire(from: Point, to: Point) {
    const mid = Math.min(from.y + 24, (from.y + to.y) / 2);
    segment(from, { x: from.x, y: mid });
    segment({ x: from.x, y: mid }, { x: to.x, y: mid });
    segment({ x: to.x, y: mid }, to);
  }

  function place(lane: Branch, x: number, from: Point, firstY: number): Point {
    let previous = from;
    let y = firstY;
    for (const { node, branches, width } of lane.nodes) {
      cards.push({
        id: node.id,
        cleanup: node.kind === "end" && node.cleanupSharedDirectory,
        label: node.label || t(`node.${node.kind}`),
        subtitle: t(`node.${node.kind}`),
        x,
        y,
      });
      wire(previous, { x, y });
      previous = { x, y: y + cardHeight };
      if (branches.length) {
        let left = x - width / 2;
        const exits = branches.map((branch, index) => {
          const branchX = left + branch.width / 2;
          left += branch.width;
          labels.push({ x: branchX, y: previous.y + 32, label: branchLabel(t, node, index) });
          const port = { x: branchX, y: previous.y + gap };
          wire(previous, port);
          return place(branch, branchX, port, port.y + 14);
        });
        const join = { x, y: Math.max(...exits.map((end) => end.y)) + 34 };
        for (const end of exits) wire(end, join);
        previous = join;
      }
      y = previous.y + gap;
    }
    return previous;
  }
  const end = place(
    root,
    center,
    { x: center, y: padding + cardHeight },
    padding + cardHeight + gap,
  );
  return { cards, segments, labels, width: root.width + padding * 2, height: end.y + padding };
}

function bound(offset: number, limit: number) {
  return Math.max(-limit, Math.min(limit, offset));
}

function canReview(step: ExecutionNode, waiting: boolean) {
  return (
    (step.kind === "approval" || step.kind === "user-input") &&
    (waiting || (step.status === "done" && step.answer !== undefined))
  );
}

export function WorkflowCanvas({
  nodes,
  colors,
  selected,
  select,
  openReview,
  execution,
  runStatus,
}: {
  nodes: WorkflowNode[];
  colors: Colors;
  selected?: string | null;
  select?(id: string): void;
  openReview?(step: ExecutionNode): void;
  execution?: ExecutionNode[];
  runStatus?: Run["status"];
}) {
  const { t } = useWorkflowTranslation();
  const layout = useMemo(() => layoutWorkflow(nodes, t), [nodes, t]);
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const drag = useRef(pan);
  const baseScale = Math.min(1, Math.max(0.55, size.width / layout.width));
  const scale = baseScale * zoom;
  const x = (size.width - layout.width * scale) / 2;
  const y = Math.max(0, (size.height - layout.height * scale) / 2);
  const maxX = Math.max(0, -x);
  const maxY = Math.max(0, layout.height * scale - size.height);
  const viewport = useRef({ pan, maxX, maxY });
  useLayoutEffect(() => {
    viewport.current = { pan, maxX, maxY };
  }, [pan, maxX, maxY]);
  const responder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponderCapture: (_, { dx, dy }) => {
          const current = viewport.current;
          if (Math.max(Math.abs(dx), Math.abs(dy)) <= 8) return false;
          if (Math.abs(dx) > Math.abs(dy)) {
            const offset = bound(current.pan.x, current.maxX);
            return bound(offset + dx, current.maxX) !== offset;
          }
          const offset = Math.max(-current.maxY, Math.min(0, current.pan.y));
          return Math.max(-current.maxY, Math.min(0, offset + dy)) !== offset;
        },
        onPanResponderGrant: () => {
          const current = viewport.current;
          drag.current = {
            x: bound(current.pan.x, current.maxX),
            y: Math.max(-current.maxY, Math.min(0, current.pan.y)),
          };
        },
        onPanResponderMove: (_, { dx, dy }) => {
          setPan({
            x: bound(drag.current.x + dx, viewport.current.maxX),
            y: Math.max(-viewport.current.maxY, Math.min(0, drag.current.y + dy)),
          });
        },
      }),
    [],
  );
  const steps = new Map(execution?.map((step) => [step.nodeId, step]));
  const grid = Array.from(
    { length: Math.ceil(Math.max(size.width, size.height) / 24) },
    (_, i) => i * 24,
  );
  return (
    <View style={styles.group}>
      <View
        style={styles.viewport}
        testID="workflow-canvas"
        onLayout={({
          nativeEvent: {
            layout: { width, height },
          },
        }) => setSize({ width, height })}
        {...responder.panHandlers}
      >
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          {grid.map((offset) => (
            <View key={offset} style={StyleSheet.absoluteFill}>
              <View style={[styles.gridVertical, { left: offset }]} />
              <View style={[styles.gridHorizontal, { top: offset }]} />
            </View>
          ))}
        </View>
        {size.width > 0 && (
          <View
            style={{
              position: "absolute",
              left: x + bound(pan.x, maxX),
              top: y + Math.max(-maxY, Math.min(0, pan.y)),
              width: layout.width,
              height: layout.height,
              transformOrigin: "top left",
              transform: [{ scale }],
            }}
          >
            <View pointerEvents="none" style={StyleSheet.absoluteFill}>
              {[...layout.segments].map(([key, [from, to]]) => (
                <View
                  key={key}
                  style={[
                    styles.wire,
                    {
                      left: Math.min(from.x, to.x),
                      top: Math.min(from.y, to.y),
                      width: Math.max(2, Math.abs(from.x - to.x) + 2),
                      height: Math.max(2, Math.abs(from.y - to.y) + 2),
                    },
                  ]}
                />
              ))}
              {layout.labels.map((label) => (
                <Text
                  key={label.x + ":" + label.y}
                  style={[styles.branch, { left: label.x - cardWidth / 2, top: label.y }]}
                >
                  {label.label}
                </Text>
              ))}
            </View>
            {layout.cards.map((card) => {
              const step = steps.get(card.id);
              const status = step && stepStatus(t, step.status, runStatus, card.cleanup);
              const waiting =
                runStatus === "running" && step?.status === "waiting" && step.answer === undefined;
              const review = openReview && step && canReview(step, waiting);
              let color = colors.border;
              if (step?.status === "failed") color = colors.statusDanger;
              else if (review && waiting) color = colors.statusWarning;
              else if (step?.status === "running" || card.id === selected) color = colors.accent;
              return (
                <Pressable
                  key={card.id}
                  accessibilityRole={select || review ? "button" : undefined}
                  accessibilityLabel={[card.label, status].filter(Boolean).join(", ")}
                  accessibilityState={{ selected: card.id === selected }}
                  onPress={review ? () => openReview(step) : select && (() => select(card.id))}
                  style={[
                    styles.card,
                    { left: card.x - cardWidth / 2, top: card.y, borderColor: color },
                  ]}
                >
                  <View style={[styles.port, styles.inputPort, { backgroundColor: color }]} />
                  <Text numberOfLines={2} style={styles.title}>
                    {card.label}
                  </Text>
                  <Text numberOfLines={1} style={styles.caption}>
                    {status ?? card.subtitle}
                  </Text>
                  <View style={[styles.port, styles.outputPort, { backgroundColor: color }]} />
                </Pressable>
              );
            })}
          </View>
        )}
      </View>
      <View style={styles.controls}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("zoomOut")}
          style={styles.button}
          onPress={() => setZoom((value) => Math.max(0.1, value / 1.25))}
        >
          <Text style={styles.title}>−</Text>
        </Pressable>
        <Text style={styles.caption}>{Math.round(scale * 100)}%</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("zoomIn")}
          style={styles.button}
          onPress={() => setZoom((value) => Math.min(4, value * 1.25))}
        >
          <Text style={styles.title}>+</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          style={styles.button}
          onPress={() => {
            setZoom(
              Math.min(
                1,
                size.width / layout.width / baseScale,
                size.height / layout.height / baseScale,
              ),
            );
            setPan({ x: 0, y: 0 });
          }}
        >
          <Text style={styles.title}>{t("fit")}</Text>
        </Pressable>
      </View>
    </View>
  );
}

function makeStyles(colors: Colors) {
  return StyleSheet.create({
    group: { gap: 6 },
    viewport: {
      height: 350,
      overflow: "hidden",
      backgroundColor: colors.surface0,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 8,
    },
    gridHorizontal: {
      position: "absolute",
      left: 0,
      right: 0,
      height: 1,
      backgroundColor: colors.border,
      opacity: 0.36,
    },
    gridVertical: {
      position: "absolute",
      top: 0,
      bottom: 0,
      width: 1,
      backgroundColor: colors.border,
      opacity: 0.36,
    },
    card: {
      position: "absolute",
      width: cardWidth,
      height: cardHeight,
      borderRadius: 6,
      borderWidth: 2,
      justifyContent: "center",
      paddingHorizontal: 10,
      backgroundColor: colors.surface2,
      gap: 3,
    },
    wire: { position: "absolute", backgroundColor: colors.foregroundMuted },
    port: { position: "absolute", width: 8, height: 8, borderRadius: 4, left: cardWidth / 2 - 6 },
    inputPort: { top: -5 },
    outputPort: { bottom: -5 },
    title: { color: colors.foreground, fontWeight: "600" },
    caption: { color: colors.foregroundMuted, fontSize: 12 },
    branch: {
      position: "absolute",
      width: cardWidth,
      textAlign: "center",
      color: colors.foreground,
      backgroundColor: colors.surface0,
      fontSize: 12,
    },
    controls: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 8 },
    button: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      backgroundColor: colors.surface2,
      borderRadius: 6,
    },
  });
}
