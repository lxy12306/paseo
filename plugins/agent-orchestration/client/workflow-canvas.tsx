/* eslint-disable react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-array-as-prop, react-perf/jsx-no-new-object-as-prop -- The canvas positions graph primitives from its current document and viewport. */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import type { PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { attachPointerDrag } from "./web.js";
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
type Card = Point & {
  group?: boolean;
  cleanup?: boolean;
  id: string;
  label: string;
  subtitle: string;
};
interface Branch {
  width: number;
  nodes: { node: WorkflowNode; branches: Branch[]; width: number }[];
}

const cardWidth = 194;
const cardHeight = 62;
const gap = 68;
const column = cardWidth + 56;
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
      group: true,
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
        group: branches.length > 0,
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

function cardColor(
  colors: Colors,
  status: ExecutionNode["status"] | undefined,
  selected: boolean,
  waitingForReview: boolean,
) {
  if (status === "failed") return colors.statusDanger;
  if (waitingForReview) return colors.statusWarning;
  if (selected || status === "running") return colors.accent;
  if (status === "done") return colors.statusSuccess;
  return colors.border;
}

export function WorkflowCanvas({
  nodes,
  allowFreePan = false,
  colors,
  selected,
  select,
  openReview,
  execution,
  runStatus,
  reorder,
}: {
  nodes: WorkflowNode[];
  allowFreePan?: boolean;
  colors: Colors;
  selected?: string | null;
  select?(id: string): void;
  openReview?(step: ExecutionNode): void;
  execution?: ExecutionNode[];
  runStatus?: Run["status"];
  reorder?(source: string, destination: string, commit: boolean): "before" | "after" | undefined;
}) {
  const { t } = useWorkflowTranslation();
  const layout = useMemo(() => layoutWorkflow(nodes, t), [nodes, t]);
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const { height: windowHeight } = useWindowDimensions();
  const [overview, setOverview] = useState<{ zoom: number; pan: Point }>();
  const [grabbed, setGrabbed] = useState<string>();
  const [insertion, setInsertion] = useState<{ id: string; side: "before" | "after" }>();
  const cardPointer = useRef(false);
  const currentReorder = useRef(reorder);
  currentReorder.current = reorder;
  const canReorder = Boolean(reorder);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const hasLayout = size.width > 0;
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const drag = useRef(pan);
  const surface = useRef<View>(null);
  const renderedZoom = useRef({ zoom, x: 0, y: 0, scale: 1 });
  const baseScale = Math.min(1, Math.max(0.55, size.width / layout.width));
  const scale = baseScale * zoom;
  const freePan = allowFreePan && Platform.OS === "web";
  const originX = (size.width - layout.width * scale) / 2;
  const originY = Math.max(0, (size.height - layout.height * scale) / 2);
  const horizontalLimit = Math.max(freePan ? size.width / 2 : 0, -originX);
  const verticalLimit = Math.max(
    freePan ? size.height / 2 : 0,
    layout.height * scale - size.height,
  );
  const downwardLimit = freePan ? size.height / 2 : 0;
  const viewport = useRef({
    pan,
    maxX: horizontalLimit,
    maxY: verticalLimit,
    lowerEdge: downwardLimit,
  });
  useLayoutEffect(() => {
    viewport.current = {
      pan,
      maxX: horizontalLimit,
      maxY: verticalLimit,
      lowerEdge: downwardLimit,
    };
    renderedZoom.current = { zoom, x: originX, y: originY, scale };
  }, [pan, horizontalLimit, verticalLimit, downwardLimit, zoom, originX, originY, scale]);

  useLayoutEffect(() => {
    if (!freePan) return;
    let start: { x: number; pan: Point };
    return attachPointerDrag(
      surface.current,
      {
        start(event) {
          if (
            event.pointerType === "touch" ||
            !(event.target instanceof Element) ||
            event.target.closest('[id^="workflow-card:"]')
          )
            return false;
          start = { x: event.clientX, pan: viewport.current.pan };
          return true;
        },
        move(dy, event) {
          const { maxX, maxY, lowerEdge } = viewport.current;
          setPan({
            x: bound(bound(start.pan.x, maxX) + event.clientX - start.x, maxX),
            y: Math.max(-maxY, Math.min(lowerEdge, start.pan.y + dy)),
          });
        },
        release() {},
        cancel() {},
      },
      8,
    );
  }, [freePan]);

  useLayoutEffect(() => {
    if (Platform.OS !== "web" || typeof HTMLElement === "undefined") return;
    const element = surface.current;
    if (!(element instanceof HTMLElement)) return;
    const applyZoom = (factor: number, anchor: Point, shift: Point = { x: 0, y: 0 }) => {
      const { pan: current, maxX, maxY, lowerEdge } = viewport.current;
      const previous = renderedZoom.current;
      const nextZoom = Math.max(0.02, Math.min(4, previous.zoom * factor));
      const ratio = nextZoom / previous.zoom;
      const nextX = (size.width - layout.width * previous.scale * ratio) / 2;
      const nextY = Math.max(0, (size.height - layout.height * previous.scale * ratio) / 2);
      setZoom(nextZoom);
      setPan({
        x: anchor.x - (anchor.x - previous.x - bound(current.x, maxX)) * ratio - nextX + shift.x,
        y:
          anchor.y -
          (anchor.y - previous.y - Math.max(-maxY, Math.min(lowerEdge, current.y))) * ratio -
          nextY +
          shift.y,
      });
    };
    const onWheel = (event: WheelEvent) => {
      const { pan: current, maxX, maxY, lowerEdge } = viewport.current;
      const unit = [1, 16, element.clientHeight][event.deltaMode] ?? 1;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const bounds = element.getBoundingClientRect();
        applyZoom(Math.exp((-event.deltaY * unit) / 360), {
          x: event.clientX - bounds.left,
          y: event.clientY - bounds.top,
        });
        return;
      }
      if (!freePan) return;
      const x = bound(current.x, maxX);
      const y = Math.max(-maxY, Math.min(lowerEdge, current.y));
      const next = {
        x: bound(x - (event.shiftKey ? event.deltaY : event.deltaX) * unit, maxX),
        y: Math.max(-maxY, Math.min(lowerEdge, y - (event.shiftKey ? 0 : event.deltaY * unit))),
      };
      if (next.x === x && next.y === y) return;
      event.preventDefault();
      viewport.current.pan = next;
      setPan(next);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    if (!freePan) return () => element.removeEventListener("wheel", onWheel);

    const measureTouches = (event: TouchEvent) => {
      const [first, second] = Array.from(event.touches).filter(
        (touch) => touch.target instanceof Node && element.contains(touch.target),
      );
      if (!first) return;
      return second
        ? {
            x: (first.clientX + second.clientX) / 2,
            y: (first.clientY + second.clientY) / 2,
            span: Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY),
          }
        : { x: first.clientX, y: first.clientY, span: 0 };
    };
    let touch: ReturnType<typeof measureTouches>;
    let moved = false;
    const onTouchStart = (event: TouchEvent) => {
      if (
        touch ||
        (event.target instanceof Element && !event.target.closest('[id^="workflow-card:"]'))
      ) {
        touch = measureTouches(event);
        moved = false;
      }
    };
    const onTouchMove = (event: TouchEvent) => {
      const next = measureTouches(event);
      if (!touch || !next) return;
      const shift = { x: next.x - touch.x, y: next.y - touch.y };
      if (!moved && Math.hypot(shift.x, shift.y, next.span - touch.span) < 8) return;
      moved = true;
      event.preventDefault();
      if (touch.span && next.span) {
        const bounds = element.getBoundingClientRect();
        applyZoom(
          next.span / touch.span,
          { x: touch.x - bounds.left, y: touch.y - bounds.top },
          shift,
        );
      } else {
        const { pan: current, maxX, maxY, lowerEdge } = viewport.current;
        const offset = {
          x: bound(bound(current.x, maxX) + shift.x, maxX),
          y: Math.max(-maxY, Math.min(lowerEdge, current.y + shift.y)),
        };
        viewport.current.pan = offset;
        setPan(offset);
      }
      touch = next;
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (touch) touch = measureTouches(event);
    };
    const onTouchCancel = () => {
      touch = undefined;
    };
    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchmove", onTouchMove, { passive: false });
    element.addEventListener("touchend", onTouchEnd);
    element.addEventListener("touchcancel", onTouchCancel);
    return () => {
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("touchend", onTouchEnd);
      element.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [freePan, layout.width, layout.height, size.width, size.height]);
  useLayoutEffect(() => {
    const view: unknown = surface.current;
    if (!canReorder || Platform.OS !== "web" || !(view instanceof HTMLElement)) return;
    const element = view;
    const browser = element.ownerDocument.defaultView;
    if (!browser) return;
    const cards = [...element.querySelectorAll<HTMLElement>('[id^="workflow-card:"]')];
    for (const card of cards) card.style.cursor = "grab";
    let source: string | undefined;
    let pointer: PointerEvent | undefined;
    let frame = 0;
    const cardAt = (target: EventTarget | null) =>
      target instanceof Element
        ? target.closest<HTMLElement>('[id^="workflow-card:"]')?.id.slice("workflow-card:".length)
        : undefined;
    const destinationAt = (event: PointerEvent) =>
      cardAt(element.ownerDocument.elementFromPoint(event.clientX, event.clientY));
    const stop = () => {
      browser.cancelAnimationFrame(frame);
      frame = 0;
      source = undefined;
      pointer = undefined;
      cardPointer.current = false;
      setGrabbed(undefined);
      setInsertion(undefined);
    };
    const track = () => {
      if (!pointer || !source) return;
      const bounds = element.getBoundingClientRect();
      const edge = (value: number, min: number, max: number) =>
        value < min || value >= max
          ? 0
          : bound(Math.max(0, min + 32 - value) - Math.max(0, value - max + 32), 32) / 4;
      const dx = edge(pointer.clientX, bounds.left, bounds.right);
      const dy = edge(pointer.clientY, bounds.top, bounds.bottom);
      const { maxX, maxY, lowerEdge } = viewport.current;
      if (dx || dy) {
        setPan((offset) => ({
          x: bound(bound(offset.x, maxX) + dx, maxX),
          y: Math.max(
            -maxY,
            Math.min(lowerEdge, Math.max(-maxY, Math.min(lowerEdge, offset.y)) + dy),
          ),
        }));
      }
      const id = destinationAt(pointer);
      const side = id && currentReorder.current?.(source, id, false);
      setInsertion((previous) => {
        if (!side || !id) return undefined;
        if (previous?.id === id && previous.side === side) return previous;
        return { id, side };
      });
      frame = browser.requestAnimationFrame(track);
    };
    const detach = attachPointerDrag(
      element,
      {
        start(event) {
          source = cardAt(event.target);
          cardPointer.current = Boolean(source);
          return cardPointer.current;
        },
        move(_delta, event) {
          pointer = event;
          setGrabbed(source);
          if (!frame) track();
        },
        release(_delta, event) {
          const id = destinationAt(event);
          if (source && id) currentReorder.current?.(source, id, true);
          stop();
        },
        cancel: stop,
      },
      7,
    );
    return () => {
      detach?.();
      for (const card of cards) card.style.cursor = "";
    };
  }, [canReorder, nodes, hasLayout]);

  const responder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponderCapture: (_, { dx, dy }) => {
          const { maxX, maxY } = viewport.current;
          return (
            !cardPointer.current &&
            Math.max(Math.abs(dx), Math.abs(dy)) > 8 &&
            (maxX > 0 || maxY > 0)
          );
        },
        onPanResponderGrant: () => {
          const current = viewport.current;
          drag.current = {
            x: bound(current.pan.x, current.maxX),
            y: Math.max(-current.maxY, Math.min(0, current.pan.y)),
          };
        },
        onPanResponderMove: (_, { dx, dy }) => {
          const { maxX, maxY } = viewport.current;
          const x = bound(drag.current.x + dx, maxX);
          const y = Math.max(-maxY, Math.min(0, drag.current.y + dy));
          drag.current = { x: x - dx, y: y - dy };
          setPan({ x, y });
        },
      }),
    [],
  );
  const insertionCard = insertion && layout.cards.find((card) => card.id === insertion.id);
  const steps = new Map(execution?.map((step) => [step.nodeId, step]));
  const grid = Array.from(
    { length: Math.ceil(Math.max(size.width, size.height) / 24) },
    (_, i) => i * 24,
  );
  return (
    <View style={styles.group}>
      <View
        ref={surface}
        style={[
          styles.viewport,
          {
            ...(freePan && webPanStyle),
            height: Math.max(220, Math.min(windowHeight - 160, layout.height * baseScale + 2)),
          },
        ]}
        testID="workflow-canvas"
        onLayout={({
          nativeEvent: {
            layout: { width, height },
          },
        }) => setSize({ width, height })}
        {...(Platform.OS !== "web" && responder.panHandlers)}
      >
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          {grid.map((offset) => (
            <View key={offset} style={StyleSheet.absoluteFill}>
              <View style={[styles.gridVertical, { left: offset }]} />
              <View style={[styles.gridHorizontal, { top: offset }]} />
            </View>
          ))}
        </View>
        {hasLayout && (
          <View
            style={{
              position: "absolute",
              left: originX + bound(pan.x, horizontalLimit),
              top: originY + Math.max(-verticalLimit, Math.min(downwardLimit, pan.y)),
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
              const status =
                step &&
                (step.interrupted
                  ? t("interrupted")
                  : stepStatus(t, step.status, runStatus, card.cleanup));
              const waiting =
                runStatus === "running" && step?.status === "waiting" && step.answer === undefined;
              const review = step && openReview && canReview(step, waiting);
              const color = cardColor(
                colors,
                step?.status,
                card.id === selected,
                Boolean(review && waiting),
              );
              return (
                <Pressable
                  key={card.id}
                  nativeID={"workflow-card:" + card.id}
                  accessibilityRole={select || review ? "button" : undefined}
                  accessibilityLabel={[card.label, status].filter(Boolean).join(", ")}
                  accessibilityState={{ selected: card.id === selected }}
                  onPress={review ? () => openReview(step) : select && (() => select(card.id))}
                  style={[
                    styles.card,
                    { left: card.x - cardWidth / 2, top: card.y, borderColor: color },
                    card.group && styles.groupCard,
                    card.id === selected && styles.selectedCard,
                    canReorder && styles.draggable,
                    card.id === grabbed && styles.grabbed,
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
            {insertion && insertionCard && (
              <View
                pointerEvents="none"
                style={[
                  styles.insertion,
                  {
                    left: insertionCard.x - cardWidth / 2,
                    top: insertionCard.y + (insertion.side === "before" ? -8 : cardHeight + 5),
                  },
                ]}
              />
            )}
          </View>
        )}
      </View>
      <View style={styles.controls}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("zoomOut")}
          style={styles.button}
          onPress={() => setZoom((value) => Math.max(0.02, value / 1.25))}
        >
          <Text style={styles.title}>−</Text>
        </Pressable>
        <Text style={styles.caption}>
          {overview && t("overview") + " · "}
          {Math.round(scale * 100)}%
        </Text>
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
            if (!overview) setOverview({ zoom, pan });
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
        {overview && (
          <Pressable
            accessibilityRole="button"
            style={styles.button}
            onPress={() => {
              setZoom(overview.zoom);
              setPan(overview.pan);
              setOverview(undefined);
            }}
          >
            <Text style={styles.title}>{t("returnToReading")}</Text>
          </Pressable>
        )}
        {selected && (
          <Pressable
            accessibilityRole="button"
            style={styles.button}
            onPress={() => {
              const card = layout.cards.find((item) => item.id === selected);
              if (!card) return;
              const readingScale = Math.max(0.85, baseScale);
              setZoom(readingScale / baseScale);
              setPan({
                x: (layout.width / 2 - card.x) * readingScale,
                y: size.height / 2 - (card.y + cardHeight / 2) * readingScale,
              });
              setOverview(undefined);
            }}
          >
            <Text style={styles.title}>{t("locateSelection")}</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const webPanStyle = { touchAction: "none", userSelect: "none" } as const;
const webDragStyle = { cursor: "pointer", touchAction: "none", userSelect: "none" } as const;

function makeStyles(colors: Colors) {
  return StyleSheet.create({
    group: { gap: 6 },
    viewport: {
      overflow: "hidden",
      backgroundColor: colors.surface0,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 8,
    },
    draggable: Platform.OS === "web" ? webDragStyle : {},
    grabbed: { opacity: 0.55 },
    insertion: {
      position: "absolute",
      width: cardWidth,
      height: 3,
      backgroundColor: colors.accent,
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
    groupCard: { backgroundColor: colors.surface1 },
    selectedCard: { backgroundColor: colors.surface1, borderWidth: 3 },
    wire: { position: "absolute", backgroundColor: colors.foregroundMuted, opacity: 0.7 },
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
      fontWeight: "600",
    },
    controls: {
      flexWrap: "wrap",
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "flex-end",
      gap: 8,
    },
    button: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      backgroundColor: colors.surface2,
      borderRadius: 6,
    },
  });
}
