/* eslint-disable react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-array-as-prop, react-perf/jsx-no-new-object-as-prop -- The canvas positions graph primitives from its current document and viewport. */
import { Icon } from "@getpaseo/plugin/client/ui";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
interface WirePoint extends Point {
  port: string;
}
type Card = Point & {
  kind: WorkflowNode["kind"] | "start";
  cleanup?: boolean;
  id: string;
  label: string;
  subtitle: string;
};
interface Branch {
  width: number;
  nodes: { node: WorkflowNode; branches: (Branch & { closed?: boolean })[]; width: number }[];
}

const cardWidth = 284;
const cardHeight = 74;
const gap = 44;
const column = cardWidth + 56;
const padding = 24;
const graphControl = '[id^="workflow-card:"], [id^="workflow-branch:"]';
const laneKey = (id: string, index: number) => `${id}:${index}`;

function measure(nodes: WorkflowNode[], expanded: Set<string>): Branch {
  const measured = nodes.map((node) => {
    const branches = expanded.has(node.id)
      ? childLists(node).map((list, index) =>
          expanded.has(laneKey(node.id, index))
            ? { width: column, nodes: [], closed: true }
            : measure(list, expanded),
        )
      : [];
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

function layoutWorkflow(nodes: WorkflowNode[], t: WorkflowTranslate, expanded: Set<string>) {
  const root = measure(nodes, expanded);
  const center = padding + root.width / 2;
  const cards: Card[] = [
    {
      id: "shared-directory",
      label: t("createDirectory"),
      subtitle: t("start"),
      kind: "start",
      x: center,
      y: padding,
    },
  ];
  const segments = new Map<string, { from: Point; to: Point; edges: string[] }>();
  const labels: (Point & { label: string; groupId: string; laneId: string; closed: boolean })[] =
    [];
  function segment(from: Point, to: Point, edge: string) {
    if (from.x === to.x && from.y === to.y) return;
    const key = `${from.x}:${from.y}:${to.x}:${to.y}`;
    const existing = segments.get(key);
    if (existing) {
      if (!existing.edges.includes(edge)) existing.edges.push(edge);
      return;
    }
    segments.set(key, { from, to, edges: [edge] });
  }
  function wire(from: WirePoint, to: WirePoint) {
    const edge = `${from.port}->${to.port}`;
    const mid = Math.min(from.y + 24, (from.y + to.y) / 2);
    segment(from, { x: from.x, y: mid }, edge);
    segment({ x: from.x, y: mid }, { x: to.x, y: mid }, edge);
    segment({ x: to.x, y: mid }, to, edge);
  }

  function place(lane: Branch, x: number, from: WirePoint, firstY: number): WirePoint {
    let previous = from;
    let y = firstY;
    for (const { node, branches, width } of lane.nodes) {
      cards.push({
        id: node.id,
        kind: node.kind,
        cleanup: node.kind === "end" && node.cleanupSharedDirectory,
        label: node.label || t(`node.${node.kind}`),
        subtitle: t(`node.${node.kind}`),
        x,
        y,
      });
      wire(previous, { x, y, port: `node:${node.id}:in` });
      previous = { x, y: y + cardHeight, port: `node:${node.id}:out` };
      if (branches.length) {
        let left = x - width / 2;
        const exits = branches.map((branch, index) => {
          const branchX = left + branch.width / 2;
          left += branch.width;
          labels.push({
            x: branchX,
            y: previous.y + 18,
            label: branchLabel(t, node, index),
            groupId: node.id,
            laneId: laneKey(node.id, index),
            closed: branch.closed ?? false,
          });
          const port: WirePoint = {
            x: branchX,
            y: previous.y + gap + 8,
            port: `branch:${node.id}:${index}:in`,
          };
          wire(previous, port);
          return place(
            branch,
            branchX,
            { ...port, port: `branch:${node.id}:${index}:out` },
            port.y + 14,
          );
        });
        const join: WirePoint = {
          x,
          y: Math.max(...exits.map((end) => end.y)) + 34,
          port: `merge:${node.id}:in`,
        };
        for (const end of exits) wire(end, join);
        previous = { x: join.x, y: join.y, port: `merge:${node.id}:out` };
      }
      y = previous.y + gap;
    }
    return previous;
  }
  const end = place(
    root,
    center,
    { x: center, y: padding + cardHeight, port: "node:shared-directory:out" },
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

export interface CanvasDocumentState {
  documentId?: string;
  expanded?: string[];
  selection?: string | null;
  viewport?: { zoom: number; pan: { x: number; y: number } };
}

export interface CanvasDocumentChange {
  documentId?: string;
  expanded?: string[];
  selection?: string | null;
  viewport?: { zoom: number; pan: { x: number; y: number } };
}

interface CanvasProps {
  nodes: WorkflowNode[];
  allowFreePan?: boolean;
  colors: Colors;
  selected?: string | null;
  select?(id: string): void;
  openReview?(step: ExecutionNode): void;
  execution?: ExecutionNode[];
  runStatus?: Run["status"];
  reorder?(source: string, destination: string, commit: boolean): "before" | "after" | undefined;
  documentId?: string;
  documentState?: CanvasDocumentState;
  onDocumentStateChange?(update: CanvasDocumentChange): void;
}

export const nodeIcons = {
  start: "FolderPlus",
  "create-agent": "Bot",
  "agent-turn": "Terminal",
  approval: "ShieldCheck",
  "user-input": "MessageSquare",
  end: "Flag",
  parallel: "Split",
  condition: "GitBranch",
  loop: "Repeat",
};

function nodeTint(kind: Card["kind"], colors: Colors) {
  if (kind === "approval" || kind === "user-input") return colors.statusWarning;
  if (kind === "start" || kind === "end") return colors.statusSuccess;
  if (kind === "create-agent" || kind === "agent-turn") return colors.foreground;
  return colors.accent;
}

function indexGraph(nodes: WorkflowNode[]) {
  const parents = new Map<string, { group: string; lane: string }[]>();
  const groups = new Map<string, number>();
  function visit(list: WorkflowNode[], ancestors: { group: string; lane: string }[]) {
    for (const node of list) {
      parents.set(node.id, ancestors);
      const children = childLists(node);
      if (!children.length) continue;
      const start = parents.size;
      for (const [index, branch] of children.entries())
        visit(branch, [...ancestors, { group: node.id, lane: laneKey(node.id, index) }]);
      groups.set(node.id, parents.size - start);
    }
  }
  visit(nodes, []);
  return { parents, groups };
}

function revealGraphPath(graph: ReturnType<typeof indexGraph>, expanded: Set<string>, id: string) {
  const next = new Set(expanded);
  for (const { group, lane } of graph.parents.get(id) ?? []) {
    next.add(group);
    next.delete(lane);
  }
  return next;
}

export function WorkflowCanvas(props: CanvasProps) {
  const { nodes, colors, execution, runStatus, documentState, onDocumentStateChange, documentId } =
    props;
  const { t } = useWorkflowTranslation();
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(new Set<string>(documentState?.expanded ?? []));
  const [focus, setFocus] = useState<{ id: string } | undefined>(() =>
    documentState?.selection && !documentState.viewport
      ? { id: documentState.selection }
      : undefined,
  );
  const appliedDocument = useRef<string | undefined>(documentId);
  useEffect(() => {
    if (!documentId || appliedDocument.current === documentId) return;
    appliedDocument.current = documentId;
    setExpanded(new Set(documentState?.expanded ?? []));
    setFocus(
      documentState?.selection && !documentState.viewport
        ? { id: documentState.selection }
        : undefined,
    );
  }, [documentId, documentState?.expanded, documentState?.selection, documentState?.viewport]);
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const graph = useMemo(() => indexGraph(nodes), [nodes]);
  const { steps } = graphActivity(execution, graph, expanded);
  const active = [...steps.values()].filter(
    (step) => graph.parents.has(step.nodeId) && !step.interrupted,
  );
  const current =
    active.findLast((step) => step.status === "failed") ??
    active.findLast((step) => step.status === "waiting") ??
    active.findLast((step) => step.status === "running");
  const currentActivity = cardActivity(t, current, runStatus);
  let activityIcon = "CirclePlay";
  if (current?.status === "failed") activityIcon = "CircleAlert";
  else if (currentActivity.waiting) activityIcon = "MessageSquare";
  const label = t(open ? "hideGraph" : "showGraph");
  const preview = nodes.length > 6 ? [...nodes.slice(0, 4), undefined, nodes.at(-1)] : nodes;
  return (
    <View style={styles.shell}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        aria-expanded={open}
        onPress={() => {
          setFocus(undefined);
          setOpen(!open);
        }}
        style={({ pressed }) => [styles.header, pressed && styles.pressed]}
      >
        <View style={styles.row}>
          <View style={styles.emblem}>
            <Icon name="Workflow" color={colors.accentForeground} size={19} />
          </View>
          <View style={styles.copy}>
            <Text style={styles.title}>{t("graphTitle")}</Text>
            <Text style={styles.caption}>
              {t("graphCount", { main: nodes.length, total: graph.parents.size })}
            </Text>
          </View>
          <Icon
            name={open ? "ChevronUp" : "ChevronDown"}
            color={colors.foregroundMuted}
            size={18}
          />
        </View>
        {!open && nodes.length > 0 && (
          <View style={styles.preview}>
            {preview.map((node, i) => (
              <Fragment key={node?.id ?? "..."}>
                {i > 0 && <View style={styles.link} />}
                {node ? (
                  <View style={styles.tile}>
                    <Icon
                      name={nodeIcons[node.kind]}
                      size={17}
                      color={
                        steps.get(node.id)?.status === "done"
                          ? colors.statusSuccess
                          : nodeTint(node.kind, colors)
                      }
                    />
                  </View>
                ) : (
                  <Text style={styles.caption}>+{nodes.length - 5}</Text>
                )}
              </Fragment>
            ))}
          </View>
        )}
      </Pressable>
      {current && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("locateGraphStep", { label: current.label })}
          onPress={() => {
            setExpanded(revealGraphPath(graph, expanded, current.nodeId));
            setFocus({ id: current.nodeId });
            setOpen(true);
          }}
          style={({ pressed }) => [styles.activity, pressed && styles.pressed]}
        >
          <Icon
            name={activityIcon}
            size={18}
            color={cardColor(colors, current.status, false, currentActivity.waiting)}
          />
          <View style={styles.copy}>
            <Text style={styles.caption}>{currentActivity.status}</Text>
            <Text numberOfLines={2} style={styles.title}>
              {current.label}
            </Text>
          </View>
          <Icon name="LocateFixed" size={17} color={colors.foregroundMuted} />
        </Pressable>
      )}
      {open && (
        <Graph
          {...props}
          graph={graph}
          expanded={expanded}
          setExpanded={(next) => {
            setExpanded(next);
            onDocumentStateChange?.({ documentId, expanded: [...next] });
          }}
          focus={focus}
          onViewportChange={(viewport) => onDocumentStateChange?.({ documentId, viewport })}
        />
      )}
    </View>
  );
}

function graphActivity(
  execution: ExecutionNode[] | undefined,
  graph: ReturnType<typeof indexGraph>,
  expanded: Set<string>,
) {
  const steps = new Map(execution?.map((step) => [step.nodeId, step]));
  const highlighted = new Map<string, ExecutionNode>();
  for (const step of steps.values()) {
    if (step.interrupted || step.status === "done" || step.status === "queued") continue;
    for (const { group, lane } of graph.parents.get(step.nodeId) ?? []) {
      if (expanded.has(group) && !expanded.has(lane)) continue;
      const previous = highlighted.get(group)?.status;
      if (previous === "failed" || (previous === "waiting" && step.status === "running")) continue;
      highlighted.set(group, step);
    }
  }
  return { steps, highlighted };
}

function CardContent({
  card,
  colors,
  styles,
  status,
  color,
  nested,
}: {
  card: Card;
  colors: Colors;
  styles: ReturnType<typeof makeStyles>;
  status?: string;
  color: string;
  nested?: number;
}) {
  const { t } = useWorkflowTranslation();
  return (
    <>
      <View style={styles.tile}>
        <Icon name={nodeIcons[card.kind]} size={19} color={nodeTint(card.kind, colors)} />
      </View>
      <View style={styles.copy}>
        <Text numberOfLines={2} style={styles.title}>
          {card.label}
        </Text>
        <View style={styles.metadata}>
          {status && <View style={[styles.dot, { backgroundColor: color }]} />}
          <Text numberOfLines={1} style={styles.caption}>
            {status ?? card.subtitle}
            {nested ? " · " + t("nestedCount", { count: nested }) : ""}
          </Text>
        </View>
      </View>
    </>
  );
}

function cardActivity(
  t: WorkflowTranslate,
  step: ExecutionNode | undefined,
  runStatus: Run["status"] | undefined,
  cleanup?: boolean,
) {
  const status =
    step && (step.interrupted ? t("interrupted") : stepStatus(t, step.status, runStatus, cleanup));
  const waiting =
    runStatus === "running" && step?.status === "waiting" && step.answer === undefined;
  return { status, waiting };
}

// eslint-disable-next-line complexity -- the graph binds viewport gestures, selection and reorder
function Graph({
  nodes,
  allowFreePan = false,
  colors,
  selected,
  select,
  openReview,
  execution,
  runStatus,
  reorder,
  graph,
  expanded,
  setExpanded,
  focus,
  documentId,
  documentState,
  onViewportChange,
}: CanvasProps & {
  graph: ReturnType<typeof indexGraph>;
  expanded: Set<string>;
  setExpanded(next: Set<string>): void;
  focus?: { id: string };
  onViewportChange?(viewport: { zoom: number; pan: Point }): void;
}) {
  const { t } = useWorkflowTranslation();
  const layout = useMemo(() => layoutWorkflow(nodes, t, expanded), [nodes, t, expanded]);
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
  const [zoom, setZoom] = useState(() => documentState?.viewport?.zoom ?? 1);
  const [pan, setPan] = useState<Point>(() => documentState?.viewport?.pan ?? { x: 0, y: 0 });
  const appliedViewportDocument = useRef(documentId);
  const syncingViewportDocument = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!documentId || appliedViewportDocument.current === documentId) return;
    appliedViewportDocument.current = documentId;
    syncingViewportDocument.current = documentId;
    setZoom(documentState?.viewport?.zoom ?? 1);
    setPan(documentState?.viewport?.pan ?? { x: 0, y: 0 });
  }, [documentId, documentState?.viewport]);
  const viewportCallback = useRef(onViewportChange);
  viewportCallback.current = onViewportChange;
  useEffect(() => {
    if (!documentId) return;
    if (appliedViewportDocument.current !== documentId) return;
    if (syncingViewportDocument.current === documentId) {
      syncingViewportDocument.current = undefined;
      return;
    }
    viewportCallback.current?.({ zoom, pan });
  }, [documentId, pan, zoom]);
  const drag = useRef(pan);
  const surface = useRef<View>(null);
  const renderedZoom = useRef({ zoom, x: 0, y: 0, scale: 1 });
  const baseScale = Math.min(1, Math.max(0.8, size.width / layout.width));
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
  const lastFocus = useRef<typeof focus>(undefined);
  useLayoutEffect(() => {
    if (!focus || focus === lastFocus.current || !hasLayout) return;
    const card = layout.cards.find(({ id }) => id === focus.id);
    if (!card) return;
    lastFocus.current = focus;
    setOverview(undefined);
    setZoom(1);
    setPan({
      x: (layout.width / 2 - card.x) * baseScale,
      y: size.height / 2 - (card.y + cardHeight / 2) * baseScale,
    });
  }, [baseScale, focus, hasLayout, layout, size.height]);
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
            event.target.closest(graphControl)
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
      if (touch || (event.target instanceof Element && !event.target.closest(graphControl))) {
        touch = measureTouches(event);
        moved = false;
      }
    };
    const onTouchMove = (event: TouchEvent) => {
      const next = measureTouches(event);
      if (!touch || !next) return;
      const shift = { x: next.x - touch.x, y: next.y - touch.y };
      // Separate touch targets can receive the same coordinates before React commits.
      // A second, unit-scale update would overwrite the pending pinch.
      if (!shift.x && !shift.y && next.span === touch.span) return;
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
    let movingCard: { element: HTMLElement; anchor: Point; offset: Point } | undefined;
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
      if (movingCard) {
        movingCard.element.style.removeProperty("translate");
        movingCard.element.style.removeProperty("pointer-events");
        movingCard.element.style.removeProperty("z-index");
        movingCard = undefined;
      }
      source = undefined;
      pointer = undefined;
      cardPointer.current = false;
      setGrabbed(undefined);
      setInsertion(undefined);
    };
    const track = () => {
      if (!pointer || !source || !movingCard) return;
      const cardBounds = movingCard.element.getBoundingClientRect();
      const { scale: cardScale } = renderedZoom.current;
      movingCard.offset.x += (pointer.clientX - movingCard.anchor.x - cardBounds.left) / cardScale;
      movingCard.offset.y += (pointer.clientY - movingCard.anchor.y - cardBounds.top) / cardScale;
      movingCard.element.style.translate = `${movingCard.offset.x}px ${movingCard.offset.y}px`;
      movingCard.element.style.pointerEvents = "none";
      movingCard.element.style.zIndex = "1";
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
          const card = source && cards.find(({ id }) => id === "workflow-card:" + source);
          if (card) {
            const { left, top } = card.getBoundingClientRect();
            movingCard = {
              element: card,
              anchor: { x: event.clientX - left, y: event.clientY - top },
              offset: { x: 0, y: 0 },
            };
          }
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
  }, [canReorder, layout, hasLayout]);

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
  const { steps, highlighted } = graphActivity(execution, graph, expanded);
  function setBranches(next: Set<string>, anchorId?: string) {
    const nextLayout = layoutWorkflow(nodes, t, next);
    const card = nextLayout.cards.find((item) => item.id === anchorId);
    const last = layout.cards.find((item) => item.id === anchorId);
    const nextBase = Math.min(1, Math.max(0.8, size.width / nextLayout.width));
    const nextScale = last && !overview ? scale : nextBase;
    setOverview(undefined);
    setZoom(nextScale / nextBase);
    setPan(
      card
        ? {
            x:
              (nextLayout.width / 2 - card.x) * nextScale +
              (last && !overview
                ? (last.x - layout.width / 2) * scale + bound(pan.x, horizontalLimit)
                : 0),
            y:
              (last && !overview
                ? last.y * scale + Math.max(-verticalLimit, Math.min(downwardLimit, pan.y))
                : size.height / 2 - (cardHeight * nextScale) / 2) -
              card.y * nextScale,
          }
        : { x: 0, y: 0 },
    );
    setExpanded(next);
  }
  const allExpanded =
    expanded.size === graph.groups.size && [...graph.groups.keys()].every((id) => expanded.has(id));
  const grid = Array.from(
    { length: Math.ceil(Math.max(size.width, size.height) / 24) },
    (_, i) => i * 24,
  );
  return (
    <View style={styles.group}>
      {graph.groups.size > 0 && (
        <View style={styles.toolbar}>
          <Pressable
            accessibilityRole="button"
            style={styles.button}
            onPress={() => setBranches(allExpanded ? new Set() : new Set(graph.groups.keys()))}
          >
            <Icon
              name={allExpanded ? "ChevronsDownUp" : "ChevronsUpDown"}
              size={16}
              color={colors.foregroundMuted}
            />
            <Text style={styles.caption}>{t(allExpanded ? "hideBranches" : "showBranches")}</Text>
          </Pressable>
        </View>
      )}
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
              {[...layout.segments].map(([key, segment]) => (
                <View
                  key={key}
                  nativeID={"workflow-wire:" + segment.edges.slice().sort().join("|") + "|" + key}
                  style={[
                    styles.wire,
                    {
                      left: Math.min(segment.from.x, segment.to.x),
                      top: Math.min(segment.from.y, segment.to.y),
                      width: Math.max(2, Math.abs(segment.from.x - segment.to.x) + 2),
                      height: Math.max(2, Math.abs(segment.from.y - segment.to.y) + 2),
                    },
                  ]}
                />
              ))}
            </View>
            {layout.labels.map((label) => (
              <Pressable
                key={label.laneId}
                nativeID={"workflow-branch:" + label.laneId}
                accessibilityRole="button"
                accessibilityLabel={t(label.closed ? "showBranch" : "hideBranch", {
                  label: label.label,
                })}
                aria-expanded={!label.closed}
                style={[styles.branch, { left: label.x - cardWidth / 2, top: label.y }]}
                onPress={() => {
                  const next = new Set(expanded);
                  if (label.closed) next.delete(label.laneId);
                  else next.add(label.laneId);
                  setBranches(next, label.groupId);
                }}
              >
                <Icon
                  name={label.closed ? "ChevronRight" : "ChevronDown"}
                  color={colors.foregroundMuted}
                  size={16}
                />
                <Text numberOfLines={1} style={styles.caption}>
                  {label.label}
                </Text>
              </Pressable>
            ))}
            {layout.cards.map((card) => {
              const child = highlighted.get(card.id);
              const step = child ?? steps.get(card.id);
              const nested = graph.groups.get(card.id);
              const opened = expanded.has(card.id);
              const { status, waiting } = cardActivity(t, step, runStatus, card.cleanup);
              const review = !child && step && openReview && canReview(step, waiting);
              const color = cardColor(colors, step?.status, card.id === selected, waiting);
              return (
                <Fragment key={card.id}>
                  <Pressable
                    nativeID={"workflow-card:" + card.id}
                    accessibilityRole={select || review ? "button" : undefined}
                    accessibilityLabel={[card.label, status].filter(Boolean).join(", ")}
                    accessibilityState={{ selected: card.id === selected }}
                    onPress={review ? () => openReview(step) : select && (() => select(card.id))}
                    style={[
                      styles.card,
                      { left: card.x - cardWidth / 2, top: card.y, borderColor: color },
                      nested !== undefined && styles.groupCard,
                      card.id === selected && styles.selectedCard,
                      canReorder && styles.draggable,
                      card.id === grabbed && styles.grabbed,
                    ]}
                  >
                    <View style={[styles.port, styles.inputPort, { backgroundColor: color }]} />
                    <CardContent
                      card={card}
                      colors={colors}
                      styles={styles}
                      status={status}
                      color={color}
                      nested={nested}
                    />
                    <View style={[styles.port, styles.outputPort, { backgroundColor: color }]} />
                  </Pressable>
                  {nested !== undefined && (
                    <Pressable
                      nativeID={"workflow-branch:" + card.id}
                      accessibilityRole="button"
                      accessibilityLabel={t(opened ? "hideBranch" : "showBranch", {
                        label: card.label,
                      })}
                      aria-expanded={opened}
                      style={[
                        styles.disclosure,
                        card.id === grabbed && styles.hiddenDisclosure,
                        { left: card.x + cardWidth / 2 - 46, top: card.y + (cardHeight - 40) / 2 },
                      ]}
                      onPress={() => {
                        const next = new Set(expanded);
                        if (opened) next.delete(card.id);
                        else next.add(card.id);
                        setBranches(next, card.id);
                      }}
                    >
                      <Icon
                        name={opened ? "ChevronUp" : "ChevronDown"}
                        size={18}
                        color={colors.foreground}
                      />
                    </Pressable>
                  )}
                </Fragment>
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
              if (!card) {
                setBranches(revealGraphPath(graph, expanded, selected), selected);
                return;
              }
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
    shell: {
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface0,
      overflow: "hidden",
    },
    header: { padding: 14, gap: 12 },
    pressed: { backgroundColor: colors.surface2 },
    activity: {
      marginHorizontal: 12,
      marginBottom: 10,
      borderRadius: 8,
      backgroundColor: colors.surface1,
      padding: 10,
      minHeight: 44,
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
    },
    row: { flexDirection: "row", alignItems: "center", gap: 10 },
    emblem: {
      backgroundColor: colors.accent,
      width: 34,
      height: 34,
      borderRadius: 10,
      alignItems: "center",
      justifyContent: "center",
    },
    preview: { flexDirection: "row", alignItems: "center", maxWidth: 480, gap: 4 },
    link: { flex: 1, height: 1, backgroundColor: colors.border },
    tile: {
      width: 32,
      height: 32,
      borderRadius: 9,
      backgroundColor: colors.surface2,
      alignItems: "center",
      justifyContent: "center",
    },
    copy: { flex: 1, minWidth: 0, gap: 3 },
    metadata: { flexDirection: "row", alignItems: "center", gap: 6 },
    dot: { width: 6, height: 6, borderRadius: 3 },
    disclosure: {
      position: "absolute",
      width: 40,
      height: 40,
      alignItems: "center",
      justifyContent: "center",
      borderRadius: 10,
      backgroundColor: colors.surface2,
    },
    hiddenDisclosure: { opacity: 0 },
    toolbar: { paddingHorizontal: 12, alignItems: "flex-start", marginBottom: 4 },
    group: { gap: 6 },
    viewport: {
      overflow: "hidden",
      backgroundColor: colors.surface0,
      borderColor: colors.border,
      borderTopWidth: 1,
      borderBottomWidth: 1,
    },
    draggable: Platform.OS === "web" ? webDragStyle : {},
    grabbed: { backgroundColor: colors.surface2, borderColor: colors.accent, borderWidth: 2 },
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
      opacity: 0.19,
    },
    gridVertical: {
      position: "absolute",
      top: 0,
      bottom: 0,
      width: 1,
      backgroundColor: colors.border,
      opacity: 0.19,
    },
    card: {
      position: "absolute",
      width: cardWidth,
      height: cardHeight,
      borderRadius: 12,
      borderWidth: 1,
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 12,
      backgroundColor: colors.surface1,
      gap: 10,
    },
    groupCard: { paddingRight: 52 },
    selectedCard: { borderWidth: 2 },
    wire: { position: "absolute", backgroundColor: colors.foregroundMuted, opacity: 0.45 },
    port: { position: "absolute", width: 8, height: 8, borderRadius: 4, left: cardWidth / 2 - 5 },
    inputPort: { top: -5 },
    outputPort: { bottom: -5 },
    title: { color: colors.foreground, fontWeight: "600", fontSize: 14, lineHeight: 18 },
    caption: { color: colors.foregroundMuted, fontSize: 12 },
    branch: {
      position: "absolute",
      width: cardWidth,
      height: 34,
      flexDirection: "row",
      justifyContent: "center",
      alignItems: "center",
      gap: 4,
      backgroundColor: colors.surface1,
      borderRadius: 6,
    },
    controls: {
      ...(Platform.OS === "web" && webPanStyle),
      padding: 10,
      flexWrap: "wrap",
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "flex-end",
      gap: 8,
    },
    button: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      minHeight: 34,
      paddingHorizontal: 12,
      paddingVertical: 6,
      backgroundColor: colors.surface2,
      borderRadius: 6,
    },
  });
}
