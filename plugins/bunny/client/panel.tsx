import { useMutation } from "@tanstack/react-query";
import {
  useAgent,
  useRpc,
  useSubscription,
  useWorkspaceLayout,
  type PluginAgentPanelProps,
} from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { OrbitBanner, OrbitEmblem, OrbitIcon, type OrbitIconName } from "./orbit.js";
import { useFormDraft } from "./form-drafts.js";
import { useBriefDrafts } from "./brief-drafts.js";
import {
  scheduleDecisionExpiry,
  shouldScheduleDecisionExpiry,
  visibleDecisionExpiryError,
} from "./decision-expiry.js";
import { taskStatus } from "./segment.js";
import {
  ackAttention,
  bindWorkflow,
  applyBunnyEvent,
  cancelDecision,
  isBunnyChild,
  listDecisions,
  cleanupAssignments,
  deleteAssignment,
  createAssignment,
  createSpace,
  createWorkspace,
  decisionOptionSide,
  enableBunny,
  newSegment,
  respondDecision,
  retryAssignment,
  retryBriefRefresh,
  reviewBatchRpc,
  setLongTask,
  updateSpace,
  watchBunny,
  type AttentionItem,
  type Decision,
  type FleetWorkspace,
  type CreatedWorkspace,
  type Assignment,
  type Deliverable,
  type FleetView,
  type ReviewBatchItemResult,
  type Role,
  type Space,
} from "../shared/contracts.js";

interface BunnyParams {
  view?: "spaces" | "tasks" | "library" | "decisions";
  notice?: "reopen";
}
type ViewName = NonNullable<BunnyParams["view"]>;
type OnWorkspaceCreated = (workspace: CreatedWorkspace, focus: boolean) => void;
type Colors = PluginAgentPanelProps["theme"]["colors"];
type Placed<T> = T & { workspaceId: string; workspaceName: string };
const blankSpace = { name: "", goal: "" };
const blankWorkspace = { title: "", directory: "" };
type SpaceTargetMode = "existing" | "directory" | "worktree";
type WorktreeAction = "branch-off" | "checkout";
interface NewSpaceValues {
  workspaceTitle: string;
  directory: string;
  action: WorktreeAction;
  refName: string;
  branchName: string;
  worktreeSlug: string;
  name: string;
  goal: string;
}
const blankNewSpace: NewSpaceValues = {
  workspaceTitle: "",
  directory: "",
  action: "branch-off",
  refName: "",
  branchName: "",
  worktreeSlug: "",
  name: "",
  goal: "",
};
const DAY_MS = 24 * 60 * 60 * 1000;
type TaskMode = "agent" | "workflow";
const blankTask: { title: string; brief: string; role: Role; mode: TaskMode } = {
  title: "",
  brief: "",
  role: "worker",
  mode: "agent",
};
const emptyAttention: AttentionItem[] = [];

const views: { id: ViewName; label: string; icon: OrbitIconName }[] = [
  { id: "spaces", label: "事项", icon: "layers" },
  { id: "tasks", label: "任务", icon: "tasks" },
  { id: "library", label: "交付物", icon: "file" },
  { id: "decisions", label: "决策", icon: "decision" },
];
const roles: { id: Role; label: string }[] = [
  { id: "worker", label: "实现" },
  { id: "explore", label: "探查" },
  { id: "verifier", label: "核验" },
];
const targetModes: { id: SpaceTargetMode; label: string }[] = [
  { id: "existing", label: "现有工作区" },
  { id: "directory", label: "按目录新建工作区" },
  { id: "worktree", label: "新建 worktree" },
];
const worktreeActions: { id: WorktreeAction; label: string }[] = [
  { id: "branch-off", label: "新分支" },
  { id: "checkout", label: "检出分支" },
];

function problem(error: unknown) {
  return error instanceof Error ? error.message : "请求失败";
}

function newRequestId() {
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
}

function useBunnyFleet() {
  const [snapshot, setSnapshot] = useState<FleetView | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [syncedAttempt, setSyncedAttempt] = useState(-1);
  const [created, setCreated] = useState<CreatedWorkspace | null>(null);
  const subscription = useSubscription(watchBunny, { attempt }, (event) => {
    setSnapshot((previous) => applyBunnyEvent(previous, event));
    if (event.type === "snapshot") setSyncedAttempt(attempt);
  });
  const stopped = subscription.status === "closed" || subscription.status === "error";
  const live = subscription.status === "live" && syncedAttempt === attempt;
  const reconnect = useCallback(() => setAttempt((current) => current + 1), []);
  // A successful RPC and a live connection don't guarantee that the new
  // workspace has reached this panel. Keep its receipt until the list agrees.
  useEffect(() => {
    if (created && snapshot?.workspaces.some((item) => item.id === created.workspaceId))
      setCreated(null);
  }, [created, snapshot]);
  const notice = stopped && created ? `工作区「${created.name}」已创建，重新连接后即可查看。` : "";
  const failure = subscription.status === "error" ? problem(subscription.error) : "";
  return { snapshot, stopped, live, reconnect, setCreated, notice, failure };
}

function withMapValue<T>(previous: Map<string, T>, id: string, value: T | null) {
  const next = new Map(previous);
  if (value === null) next.delete(id);
  else next.set(id, value);
  return next;
}

function withSetValue(previous: Set<string>, id: string, selected: boolean) {
  const next = new Set(previous);
  if (selected) next.add(id);
  else next.delete(id);
  return next;
}

function useDecisionQueue() {
  const respond = useRpc(respondDecision);
  const cancel = useRpc(cancelDecision);
  const batch = useRpc(reviewBatchRpc);
  const ack = useRpc(ackAttention);
  const [notes, setNotes] = useState<Map<string, string>>(() => new Map());
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [pending, setPending] = useState<Set<string>>(() => new Set());
  const [outcomes, setOutcomes] = useState<Map<string, string>>(() => new Map());
  const [errors, setErrors] = useState<Map<string, string>>(() => new Map());
  const [batchNote, setBatchNote] = useState("");
  const [batchPending, setBatchPending] = useState(false);
  const [batchResults, setBatchResults] = useState<ReviewBatchItemResult[]>([]);
  const [batchError, setBatchError] = useState("");
  const batchKeys = useRef(new Map<string, string>());
  const setNote = (id: string, value: string) =>
    setNotes((previous) => withMapValue(previous, id, value));
  const toggleSelected = (id: string) =>
    setSelected((previous) => withSetValue(previous, id, !previous.has(id)));
  const clearSelection = () => setSelected(new Set());
  const selectAll = (ids: string[]) => setSelected(new Set(ids));
  const setPendingFor = (id: string, value: boolean) =>
    setPending((previous) => withSetValue(previous, id, value));
  const setOutcomeFor = (id: string, value: string | null) =>
    setOutcomes((previous) => withMapValue(previous, id, value));
  const setErrorFor = (id: string, value: string | null) =>
    setErrors((previous) => withMapValue(previous, id, value));
  async function runRespond(decision: Decision, optionId: string) {
    const id = decision.id;
    setPendingFor(id, true);
    setErrorFor(id, null);
    try {
      const result = await respond({
        workspaceId: decision.workspaceId,
        decisionId: id,
        optionId,
        note: notes.get(id) ?? "",
        decidedBy: "user",
        source: "panel",
        idempotencyKey: newRequestId(),
      });
      setOutcomeFor(id, `${result.outcome} · ${result.decision.status}`);
      if (result.applied) setNotes((previous) => withMapValue(previous, id, null));
    } catch (reason) {
      setErrorFor(id, problem(reason));
    } finally {
      setPendingFor(id, false);
    }
  }
  async function runCancel(decision: Decision) {
    const id = decision.id;
    setPendingFor(id, true);
    setErrorFor(id, null);
    try {
      const result = await cancel({
        workspaceId: decision.workspaceId,
        decisionId: id,
        actor: "user",
        source: "panel",
        reason: notes.get(id) || "面板取消",
        idempotencyKey: newRequestId(),
      });
      setOutcomeFor(id, `${result.outcome} · ${result.decision.status}`);
      if (result.applied) setNotes((previous) => withMapValue(previous, id, null));
    } catch (reason) {
      setErrorFor(id, problem(reason));
    } finally {
      setPendingFor(id, false);
    }
  }
  async function runAck(attention: AttentionItem) {
    const id = attention.id;
    setPendingFor(id, true);
    setErrorFor(id, null);
    try {
      const result = await ack({
        workspaceId: attention.workspaceId,
        attentionId: id,
        ackedBy: "user",
        source: "panel",
      });
      setOutcomeFor(id, result.applied ? "已确认" : "已确认（重复）");
    } catch (reason) {
      setErrorFor(id, problem(reason));
    } finally {
      setPendingFor(id, false);
    }
  }
  async function runBatch(items: Decision[], action: "approve" | "reject") {
    if (!items.length) return;
    setBatchPending(true);
    setBatchError("");
    const signature = `${action}|${batchNote}|${items
      .map((item) => item.id)
      .sort()
      .join(",")}`;
    let baseKey = batchKeys.current.get(signature);
    if (!baseKey) {
      baseKey = newRequestId();
      batchKeys.current.set(signature, baseKey);
    }
    const groups = new Map<string, Decision[]>();
    for (const item of items) {
      const group = groups.get(item.workspaceId) ?? [];
      group.push(item);
      groups.set(item.workspaceId, group);
    }
    const collected: ReviewBatchItemResult[] = [];
    try {
      for (const [workspaceId, group] of groups) {
        const result = await batch({
          workspaceId,
          decisionIds: group.map((item) => item.id),
          action,
          note: batchNote,
          decidedBy: "user",
          source: "panel",
          idempotencyKey: `${baseKey}:${workspaceId}`,
        });
        collected.push(...result.batch.results);
        setBatchResults([...collected]);
        setOutcomes((previous) => {
          const next = new Map(previous);
          for (const item of result.batch.results)
            next.set(item.decisionId, `${item.outcome} · ${item.decisionStatus ?? "not_found"}`);
          return next;
        });
      }
      batchKeys.current.delete(signature);
      setSelected(new Set());
      setBatchNote("");
    } catch (reason) {
      setBatchError(problem(reason));
    } finally {
      setBatchPending(false);
    }
  }
  return {
    notes,
    selected,
    pending,
    outcomes,
    errors,
    batchNote,
    batchPending,
    batchResults,
    batchError,
    setBatchNote,
    setNote,
    toggleSelected,
    clearSelection,
    selectAll,
    runRespond,
    runCancel,
    runAck,
    runBatch,
    modified:
      Array.from(notes.values()).some((value) => value.trim().length > 0) ||
      batchNote.trim().length > 0,
  };
}

type DecisionWithContext = Decision & {
  workspaceName: string;
  spaceName: string;
  taskTitle: string | null;
};

function riskValue(level: Decision["risk"]["level"]) {
  switch (level) {
    case "critical":
      return 3;
    case "high":
      return 2;
    case "medium":
      return 1;
    default:
      return 0;
  }
}

function decisionStatusLabel(status: Decision["status"]) {
  switch (status) {
    case "pending":
      return "待决策";
    case "approved":
      return "已批准";
    case "rejected":
      return "已拒绝";
    case "resolved":
      return "已回应";
    case "expired":
      return "已过期";
    case "cancelled":
      return "已取消";
    default:
      return "已替代";
  }
}

function waitLabel(ms: number) {
  if (ms < 60_000) return `${Math.max(0, Math.floor(ms / 1000))} 秒`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} 分钟`;
  if (ms < DAY_MS) return `${Math.floor(ms / 3_600_000)} 小时`;
  return `${Math.floor(ms / DAY_MS)} 天`;
}

function materialLines(decision: Decision) {
  const lines: string[] = [];
  const args = decision.args;
  if (typeof args.command === "string") lines.push(`命令：${args.command}`);
  else if (Array.isArray(args.command)) lines.push(`命令：${args.command.join(" ")}`);
  if (args.paths !== undefined)
    lines.push(`路径：${Array.isArray(args.paths) ? args.paths.join(", ") : String(args.paths)}`);
  const network = args.network ?? args.url ?? args.host ?? args.hosts;
  if (network !== undefined)
    lines.push(`网络：${Array.isArray(network) ? network.join(", ") : String(network)}`);
  const scope = args.model ?? args.provider ?? args.scope ?? args.target ?? args.toolName;
  if (scope !== undefined) lines.push(`范围：${String(scope)}`);
  if (!lines.length && Object.keys(args).length)
    lines.push(`参数：${JSON.stringify(args).slice(0, 500)}`);
  lines.push(`动作：${decision.subject} · hash ${decision.actionHash.slice(0, 12)}`);
  return lines;
}

function buildDecisionGroups(entries: DecisionWithContext[], sortMode: "risk" | "waiting") {
  const groups = new Map<
    string,
    {
      key: string;
      workspaceName: string;
      spaceName: string;
      taskTitle: string | null;
      items: DecisionWithContext[];
    }
  >();
  for (const item of entries) {
    const key = `${item.workspaceId}|${item.spaceId}|${item.assignmentId ?? ""}`;
    const existing = groups.get(key) ?? {
      key,
      workspaceName: item.workspaceName,
      spaceName: item.spaceName,
      taskTitle: item.taskTitle,
      items: [],
    };
    existing.items.push(item);
    groups.set(key, existing);
  }
  const compare = (a: DecisionWithContext, b: DecisionWithContext) => {
    const pendingA = a.status === "pending" ? 0 : 1;
    const pendingB = b.status === "pending" ? 0 : 1;
    if (pendingA !== pendingB) return pendingA - pendingB;
    if (sortMode === "risk") {
      const risk = riskValue(b.risk.level) - riskValue(a.risk.level);
      if (risk) return risk;
    }
    return Date.parse(a.createdAt) - Date.parse(b.createdAt);
  };
  const result = [...groups.values()];
  for (const group of result) group.items.sort(compare);
  result.sort((a, b) => compare(a.items[0]!, b.items[0]!));
  return result;
}

function buildDecisionEntries(
  visible: FleetWorkspace[],
  selected: Placed<Space> | null,
): DecisionWithContext[] {
  const entries: DecisionWithContext[] = [];
  for (const workspace of visible) {
    for (const item of workspace.decisions) {
      if (selected && item.spaceId !== selected.id) continue;
      entries.push({
        ...item,
        workspaceName: workspace.name,
        spaceName:
          workspace.spaces.find((space) => space.id === item.spaceId)?.name ?? item.spaceId,
        taskTitle: item.assignmentId
          ? (workspace.assignments.find((task) => task.id === item.assignmentId)?.title ?? null)
          : null,
      });
    }
  }
  return entries;
}

function visibleDecisionAttention(
  visible: FleetWorkspace[],
  entries: DecisionWithContext[],
  selected: Placed<Space> | null,
) {
  const entryIds = new Set(entries.map((item) => item.id));
  return visible
    .flatMap((workspace) => workspace.attention)
    .filter(
      (item) =>
        (item.decisionId && entryIds.has(item.decisionId)) ||
        !selected ||
        item.spaceId === selected.id,
    );
}

function pendingSummary(pending: Decision[]) {
  const oldest = pending.reduce(
    (value, item) => Math.min(value, Date.parse(item.createdAt)),
    Date.now(),
  );
  const highRisk = pending.filter(
    (item) => item.risk.level === "high" || item.risk.level === "critical",
  ).length;
  return { oldest, highRisk };
}

function AttentionRow({
  styles,
  item,
  queue,
  live,
}: {
  styles: Styles;
  item: AttentionItem;
  queue: ReturnType<typeof useDecisionQueue>;
  live: boolean;
}) {
  const onAck = useCallback(() => queue.runAck(item), [queue, item]);
  return (
    <View>
      <Text style={styles.meta}>
        注意力：{item.state} · {item.priority} · {item.reason}
        {item.ackedBy ? ` · 已确认 ${item.ackedBy} ${stamp(item.ackedAt!)}` : ""}
        {item.lastNotifiedAt ? ` · 已通知 ${stamp(item.lastNotifiedAt)}` : ""}
      </Text>
      {!item.ackedAt ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`确认注意力 ${item.reason}`}
          disabled={!live || queue.pending.has(item.id)}
          onPress={onAck}
          style={styles.secondary}
        >
          <Text style={styles.secondaryText}>确认收到</Text>
        </Pressable>
      ) : null}
      {queue.outcomes.get(item.id) ? (
        <Text style={styles.meta}>{queue.outcomes.get(item.id)}</Text>
      ) : null}
      {queue.errors.get(item.id) ? (
        <Text style={styles.error}>{queue.errors.get(item.id)}</Text>
      ) : null}
    </View>
  );
}

function Decisions({
  styles,
  workspaces,
  filter,
  selected,
  live,
  queue,
}: {
  styles: Styles;
  workspaces: FleetWorkspace[];
  filter: string;
  selected: Placed<Space> | null;
  live: boolean;
  queue: ReturnType<typeof useDecisionQueue>;
}) {
  const [sortMode, setSortMode] = useState<"risk" | "waiting">("risk");
  const visible = filter === "all" ? workspaces : workspaces.filter((item) => item.id === filter);
  const entries = buildDecisionEntries(visible, selected);
  const entryIds = new Set(entries.map((item) => item.id));
  const attention = visibleDecisionAttention(visible, entries, selected);
  const attentionByDecision = useMemo(() => {
    const map = new Map<string, AttentionItem[]>();
    for (const item of attention) {
      if (!item.decisionId) continue;
      const list = map.get(item.decisionId) ?? [];
      list.push(item);
      map.set(item.decisionId, list);
    }
    return map;
  }, [attention]);
  const pending = entries.filter((item) => item.status === "pending");
  const selectedItems = pending.filter((item) => queue.selected.has(item.id));
  const { oldest, highRisk } = pendingSummary(pending);
  const groups = buildDecisionGroups(entries, sortMode);
  const orphanAttention = attention.filter(
    (item) => !item.decisionId || !entryIds.has(item.decisionId),
  );
  const selectAllPending = useCallback(
    () => queue.selectAll(pending.map((item) => item.id)),
    [queue, pending],
  );
  const batchApprove = useCallback(
    () => queue.runBatch(selectedItems, "approve"),
    [queue, selectedItems],
  );
  const batchReject = useCallback(
    () => queue.runBatch(selectedItems, "reject"),
    [queue, selectedItems],
  );
  const refreshDecisions = useRpc(listDecisions);
  const [expiryError, setExpiryError] = useState("");
  const nextExpiry = pending.reduce((value, item) => {
    if (!item.expiresAt) return value;
    const at = Date.parse(item.expiresAt);
    return Number.isNaN(at) ? value : Math.min(value, at);
  }, Infinity);
  const workspaceKey = visible.map((item) => item.id).join("|");
  const expiryScheduled = shouldScheduleDecisionExpiry(live, pending.length, nextExpiry);
  const shownExpiryError = visibleDecisionExpiryError(expiryError, live, pending.length);
  useEffect(() => {
    if (!expiryScheduled) {
      setExpiryError("");
      return;
    }
    const ids = workspaceKey.split("|").filter(Boolean);
    if (!ids.length) return;
    setExpiryError("");
    return scheduleDecisionExpiry({
      nextExpiry,
      refresh: async () => {
        await Promise.all(ids.map((id) => refreshDecisions({ workspaceId: id })));
      },
      onSuccess: () => setExpiryError(""),
      onError: (reason) => setExpiryError(problem(reason)),
    });
  }, [expiryScheduled, live, nextExpiry, workspaceKey, refreshDecisions, pending.length]);
  return (
    <View>
      <View style={styles.card}>
        <Text style={styles.title}>决策队列</Text>
        <Text style={styles.meta}>
          待决策 {pending.length} · 高风险 {highRisk} · 最长等待{" "}
          {pending.length ? waitLabel(Date.now() - oldest) : "—"}
          {live ? "" : " · 离线快照，重新连接后可操作"}
        </Text>
        {shownExpiryError ? (
          <Text style={styles.error}>到期刷新失败：{shownExpiryError}</Text>
        ) : null}
        <View style={styles.createActions}>
          <Choice
            styles={styles}
            value="risk"
            current={sortMode}
            label="风险优先"
            onSelect={setSortMode}
          />
          <Choice
            styles={styles}
            value="waiting"
            current={sortMode}
            label="等待最久"
            onSelect={setSortMode}
          />
        </View>
      </View>
      <View style={styles.card}>
        <Text style={styles.title}>批量评审</Text>
        <Text style={styles.meta}>
          已选择 {selectedItems.length} / {pending.length} 项。批量仅匹配 approve/reject
          侧选项；其他选项请逐项选择。
        </Text>
        <View style={styles.createActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="全选待决策"
            disabled={!live || !pending.length}
            onPress={selectAllPending}
            style={styles.secondary}
          >
            <Text style={styles.secondaryText}>全选待决策</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="清除选择"
            disabled={!queue.selected.size}
            onPress={queue.clearSelection}
            style={styles.secondary}
          >
            <Text style={styles.secondaryText}>清除选择</Text>
          </Pressable>
        </View>
        <TextInput
          accessibilityLabel="批量备注"
          value={queue.batchNote}
          editable={!queue.batchPending}
          onChangeText={queue.setBatchNote}
          placeholder="批量批准/拒绝备注"
          placeholderTextColor={styles.placeholder.color}
          style={styles.input}
        />
        <View style={styles.createActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`批量批准 ${selectedItems.length} 项`}
            disabled={!live || queue.batchPending || !selectedItems.length}
            onPress={batchApprove}
            style={styles.primary}
          >
            <Text style={styles.primaryText}>
              {queue.batchPending ? "批量处理中…" : `批量批准 (${selectedItems.length})`}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`批量拒绝 ${selectedItems.length} 项`}
            disabled={!live || queue.batchPending || !selectedItems.length}
            onPress={batchReject}
            style={styles.secondary}
          >
            <Text style={styles.secondaryText}>批量拒绝 ({selectedItems.length})</Text>
          </Pressable>
        </View>
        {queue.batchError ? <Text style={styles.error}>{queue.batchError}</Text> : null}
        {queue.batchResults.length ? (
          <View>
            <Text style={styles.meta}>批量结果</Text>
            {queue.batchResults.map((result) => {
              const item = entries.find((entry) => entry.id === result.decisionId);
              return (
                <Text key={result.decisionId} style={styles.body}>
                  {item?.title ?? result.decisionId}：{result.outcome} ·{" "}
                  {result.decisionStatus ? decisionStatusLabel(result.decisionStatus) : "未找到"}
                </Text>
              );
            })}
          </View>
        ) : null}
      </View>
      {orphanAttention.map((item) => (
        <View key={item.id} style={styles.card}>
          <Text style={styles.title}>注意力 · {item.state}</Text>
          <AttentionRow styles={styles} item={item} queue={queue} live={live} />
        </View>
      ))}
      {entries.length === 0 ? <Text style={styles.meta}>还没有决策。</Text> : null}
      {groups.map((group) => (
        <View key={group.key}>
          <Text style={styles.title}>
            {group.workspaceName} · {group.spaceName} · {group.taskTitle ?? "未关联任务"}
          </Text>
          <Text style={styles.meta}>
            {group.items.filter((item) => item.status === "pending").length} 待处理 /{" "}
            {group.items.length} 项
          </Text>
          {group.items.map((item) => (
            <DecisionCard
              key={item.id}
              styles={styles}
              item={item}
              attention={attentionByDecision.get(item.id) ?? emptyAttention}
              queue={queue}
              live={live}
              now={Date.now()}
            />
          ))}
        </View>
      ))}
    </View>
  );
}

function DecisionOptionButton({
  styles,
  item,
  option,
  approveOptionId,
  rejectOptionId,
  queue,
  live,
  busy,
}: {
  styles: Styles;
  item: DecisionWithContext;
  option: DecisionWithContext["options"][number];
  approveOptionId: string | undefined;
  rejectOptionId: string | undefined;
  queue: ReturnType<typeof useDecisionQueue>;
  live: boolean;
  busy: boolean;
}) {
  const onPress = useCallback(() => queue.runRespond(item, option.id), [queue, item, option.id]);
  let label = option.label;
  let accessibilityLabel = `选项 ${option.label} ${item.title}`;
  let primary = false;
  if (option.id === approveOptionId) {
    label = "批准";
    accessibilityLabel = `批准 ${item.title}`;
    primary = true;
  } else if (option.id === rejectOptionId) {
    label = "拒绝";
    accessibilityLabel = `拒绝 ${item.title}`;
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      disabled={!live || busy}
      onPress={onPress}
      style={primary ? styles.primary : styles.secondary}
    >
      <Text style={primary ? styles.primaryText : styles.secondaryText}>
        {busy ? "提交中…" : label}
      </Text>
    </Pressable>
  );
}

function DecisionCard({
  styles,
  item,
  attention,
  queue,
  live,
  now,
}: {
  styles: Styles;
  item: DecisionWithContext;
  attention: AttentionItem[];
  queue: ReturnType<typeof useDecisionQueue>;
  live: boolean;
  now: number;
}) {
  const pending = item.status === "pending";
  const busy = queue.pending.has(item.id);
  const selected = queue.selected.has(item.id);
  const approveOption = item.options.find(
    (option) => decisionOptionSide(option.kind) === "approve",
  );
  const rejectOption = item.options.find((option) => decisionOptionSide(option.kind) === "reject");
  const materials = materialLines(item);
  const selectionState = useMemo(() => ({ selected }), [selected]);
  const onCancel = useCallback(() => queue.runCancel(item), [queue, item]);
  const onToggle = useCallback(() => queue.toggleSelected(item.id), [queue, item.id]);
  return (
    <View style={selected ? styles.cardSelected : styles.card}>
      <View style={styles.cardHeading}>
        <OrbitEmblem name="decision" color={styles.activeNavText.color} />
        <Text style={styles.cardTitle}>{item.title}</Text>
      </View>
      <Text style={styles.meta}>
        {item.workspaceName} · {item.spaceName} · {item.taskTitle ?? "未关联任务"} ·{" "}
        {decisionStatusLabel(item.status)} · 风险 {item.risk.level} · {item.kind}
        {pending ? ` · 已等待 ${waitLabel(Math.max(0, now - Date.parse(item.createdAt)))}` : ""}
      </Text>
      {item.summary ? <Text style={styles.body}>{item.summary}</Text> : null}
      {item.parseStatus !== "ok" ? (
        <Text style={styles.error}>解析状态：{item.parseStatus}</Text>
      ) : null}
      {materials.map((line) => (
        <Text key={line} selectable style={styles.body}>
          {line}
        </Text>
      ))}
      {item.risk.reasons.length ? (
        <Text style={styles.meta}>
          风险原因：{item.risk.reasons.join("；")} · 来源 {item.risk.source}
        </Text>
      ) : null}
      {item.options.map((option) => (
        <Text key={option.id} style={styles.meta}>
          选项 {option.id}（{option.kind}）：{option.label}
          {option.scopePreview ? ` · 范围：${option.scopePreview}` : ""}
        </Text>
      ))}
      {item.decision ? (
        <Text style={styles.body}>
          结果：{item.decision.optionId} · {item.decision.note || "无备注"} · 来源{" "}
          {item.decision.source} · {item.decision.decidedBy} · {stamp(item.decision.decidedAt)}
        </Text>
      ) : null}
      {attention.map((entry) => (
        <AttentionRow key={entry.id} styles={styles} item={entry} queue={queue} live={live} />
      ))}
      <DecisionNote styles={styles} item={item} queue={queue} pending={pending} busy={busy} />
      {pending ? (
        <View>
          <View style={styles.createActions}>
            {item.options.map((option) => (
              <DecisionOptionButton
                key={option.id}
                styles={styles}
                item={item}
                option={option}
                approveOptionId={approveOption?.id}
                rejectOptionId={rejectOption?.id}
                queue={queue}
                live={live}
                busy={busy}
              />
            ))}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`取消决策 ${item.title}`}
              disabled={!live || busy}
              onPress={onCancel}
              style={styles.secondary}
            >
              <Text style={styles.secondaryText}>取消</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`选择决策 ${item.title}`}
              accessibilityState={selectionState}
              disabled={!live}
              onPress={onToggle}
              style={styles.secondary}
            >
              <Text style={styles.secondaryText}>{selected ? "已选择" : "选择"}</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
      {queue.outcomes.get(item.id) ? (
        <Text style={styles.meta}>{queue.outcomes.get(item.id)}</Text>
      ) : null}
      {queue.errors.get(item.id) ? (
        <Text style={styles.error}>{queue.errors.get(item.id)}</Text>
      ) : null}
    </View>
  );
}

function DecisionNote({
  styles,
  item,
  queue,
  pending,
  busy,
}: {
  styles: Styles;
  item: Decision;
  queue: ReturnType<typeof useDecisionQueue>;
  pending: boolean;
  busy: boolean;
}) {
  const note = queue.notes.get(item.id) ?? "";
  const onChangeNote = useCallback(
    (value: string) => queue.setNote(item.id, value),
    [queue, item.id],
  );
  const onDiscardNote = useCallback(() => queue.setNote(item.id, ""), [queue, item.id]);
  return (
    <>
      {pending || note ? (
        <TextInput
          accessibilityLabel={`备注 ${item.title}`}
          value={note}
          editable={pending && !busy}
          onChangeText={onChangeNote}
          placeholder="批准/拒绝备注"
          placeholderTextColor={styles.placeholder.color}
          style={styles.input}
        />
      ) : null}
      {!pending && note && !busy ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`丢弃备注 ${item.title}`}
          onPress={onDiscardNote}
          style={styles.secondary}
        >
          <Text style={styles.secondaryText}>丢弃备注</Text>
        </Pressable>
      ) : null}
    </>
  );
}

interface BunnyWheelEvent {
  deltaX?: number;
  deltaY?: number;
  deltaMode?: number;
  nativeEvent?: { deltaX?: number; deltaY?: number; deltaMode?: number };
  preventDefault?: () => void;
}

function bunnyScrollGuardEvents(onWheel: (event: BunnyWheelEvent) => void) {
  return Platform.OS === "web" ? { onWheel } : {};
}

function scrollWheelAfterGuard(node: HTMLElement, event: BunnyWheelEvent, baseY: number) {
  const source = event.nativeEvent ?? event;
  const deltaX = source.deltaX ?? 0;
  const deltaY = source.deltaY ?? 0;
  const mode = source.deltaMode ?? 0;
  let scale = 1;
  if (mode === 1) scale = 16;
  else if (mode === 2) scale = node.clientHeight;
  const maxY = Math.max(0, node.scrollHeight - node.clientHeight);
  const maxX = Math.max(0, node.scrollWidth - node.clientWidth);
  node.scrollTop = Math.max(0, Math.min(maxY, baseY + deltaY * scale));
  node.scrollLeft = Math.max(0, Math.min(maxX, node.scrollLeft + deltaX * scale));
}

interface WebScrollGuard {
  node: HTMLElement | null;
  overflow: string;
  locked: boolean;
  timers: ReturnType<typeof setTimeout>[];
}

function clearWebScrollGuard(guard: WebScrollGuard) {
  for (const timer of guard.timers) clearTimeout(timer);
  guard.timers = [];
  if (guard.node) {
    guard.node.style.overflowY = guard.overflow;
    guard.node = null;
  }
  guard.locked = false;
}

function startWebScrollGuard(
  guard: WebScrollGuard,
  node: HTMLElement | null,
  y: number,
  applied: (y: number) => void,
) {
  if (!node) return;
  for (const timer of guard.timers) clearTimeout(timer);
  guard.timers = [];
  if (!guard.node) {
    guard.node = node;
    guard.overflow = node.style.overflowY;
    guard.node.style.overflowY = "hidden";
  }
  guard.locked = true;
  const setTarget = () => {
    const max = Math.max(0, node.scrollHeight - node.clientHeight);
    const target = Math.max(0, Math.min(y, max));
    node.scrollTop = target;
    node.scrollLeft = 0;
    applied(target);
  };
  guard.timers.push(
    setTimeout(() => {
      setTarget();
      guard.timers.push(
        setTimeout(() => {
          setTarget();
          clearWebScrollGuard(guard);
        }, 100),
      );
    }, 20),
  );
}

export function BunnyPanel({
  theme,
  layout,
  workspaceId,
  params,
  revision,
  navigation,
  tab,
}: PluginAgentPanelProps<BunnyParams>) {
  const enabled = useAgent(params.agentId, (agent) => agent.metadata?.["bunny.enabled"] === true);
  const child = useAgent(params.agentId, isBunnyChild);
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const [view, setView] = useState<ViewName>(params.view ?? "spaces");
  const [dispatchFirst, setDispatchFirst] = useState(false);
  const contentScroll = useRef<ScrollView>(null);
  const scrollPositions = useRef<Record<string, number>>({});
  const pendingScroll = useRef<{ view: ViewName; y: number } | null>(null);
  const scrollGuard = useRef<{ view: ViewName; y: number } | null>(null);
  const scrollGuardTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const webScrollGuard = useRef<WebScrollGuard>({
    node: null,
    overflow: "",
    locked: false,
    timers: [],
  });
  const currentScrollY = useRef(0);
  const currentScrollOwner = useRef<ViewName | null>(null);
  const lastScrollAt = useRef(0);
  const [contentHeight, setContentHeight] = useState(0);
  const clearScrollGuard = useCallback(() => {
    if (scrollGuardTimer.current != null) clearTimeout(scrollGuardTimer.current);
    scrollGuardTimer.current = null;
    scrollGuard.current = null;
    pendingScroll.current = null;
    clearWebScrollGuard(webScrollGuard.current);
  }, []);
  const lockWebScroll = useCallback((target: ViewName, y: number) => {
    if (Platform.OS !== "web") return;
    const ref = contentScroll.current as unknown as {
      getScrollableNode?: () => HTMLElement | null;
    } | null;
    const node = ref?.getScrollableNode?.() ?? null;
    startWebScrollGuard(webScrollGuard.current, node, y, (actual) => {
      currentScrollY.current = actual;
      currentScrollOwner.current = target;
      if (target === "spaces" || target === "tasks") scrollPositions.current[target] = actual;
    });
  }, []);
  const handleScrollWheel = useCallback(
    (event: BunnyWheelEvent) => {
      const guard = webScrollGuard.current;
      const pending = pendingScroll.current;
      const pendingY = pending && pending.view === view ? pending.y : null;
      const node =
        guard.node ??
        (
          contentScroll.current as unknown as {
            getScrollableNode?: () => HTMLElement | null;
          } | null
        )?.getScrollableNode?.() ??
        null;
      const manual = guard.locked || pendingY != null;
      if (!manual || !node) {
        clearScrollGuard();
        return;
      }
      const baseY = pendingY ?? node.scrollTop;
      event.preventDefault?.();
      clearScrollGuard();
      scrollWheelAfterGuard(node, event, baseY);
    },
    [clearScrollGuard, view],
  );
  const armScrollGuard = useCallback((target: ViewName, y: number) => {
    if (scrollGuardTimer.current != null) clearTimeout(scrollGuardTimer.current);
    scrollGuard.current = { view: target, y };
    scrollGuardTimer.current = setTimeout(() => {
      scrollGuardTimer.current = null;
      scrollGuard.current = null;
    }, 120);
  }, []);
  useEffect(() => clearScrollGuard, [clearScrollGuard]);
  const applyPendingScroll = useCallback(
    (target: ViewName) => {
      const pending = pendingScroll.current;
      if (!pending || pending.view !== target) return;
      pendingScroll.current = null;
      contentScroll.current?.scrollTo({ y: pending.y, animated: false });
      armScrollGuard(target, pending.y);
    },
    [armScrollGuard],
  );
  const onContentLayout = useCallback(
    (event: LayoutChangeEvent) => {
      setContentHeight(event.nativeEvent.layout.height);
      applyPendingScroll(view);
    },
    [applyPendingScroll, view],
  );
  useLayoutEffect(() => {
    if (!pendingScroll.current || pendingScroll.current.view !== view) return;
    const frame = requestAnimationFrame(() => applyPendingScroll(view));
    return () => cancelAnimationFrame(frame);
  }, [applyPendingScroll, contentHeight, view]);
  const onContentScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const y = event.nativeEvent.contentOffset.y;
      const guard = scrollGuard.current;
      if (guard && view === guard.view) {
        if (webScrollGuard.current.locked) return;
        const maxY = Math.max(
          0,
          event.nativeEvent.contentSize.height - event.nativeEvent.layoutMeasurement.height,
        );
        const targetY = Math.min(guard.y, maxY);
        if (Math.abs(y - targetY) > 0.5) {
          contentScroll.current?.scrollTo({ y: targetY, animated: false });
        } else {
          currentScrollY.current = y;
          currentScrollOwner.current = view;
          if (view === "spaces" || view === "tasks") scrollPositions.current[view] = y;
        }
        armScrollGuard(view, targetY);
        return;
      }
      if (Math.abs(y - currentScrollY.current) > 0.5) lastScrollAt.current = Date.now();
      if (pendingScroll.current) return;
      currentScrollY.current = y;
      currentScrollOwner.current = view;
      if (view === "spaces" || view === "tasks") scrollPositions.current[view] = y;
    },
    [armScrollGuard, view],
  );
  const changeView = useCallback(
    (target: ViewName) => {
      if (target === view) return;
      const currentRemembers = view === "spaces" || view === "tasks";
      const currentPending = pendingScroll.current;
      if (
        currentRemembers &&
        currentScrollOwner.current === view &&
        (!currentPending || currentPending.view !== view)
      ) {
        scrollPositions.current[view] = currentScrollY.current;
      }
      const targetRemembers = target === "spaces" || target === "tasks";
      if (currentRemembers && targetRemembers) {
        const y = scrollPositions.current[target] ?? 0;
        pendingScroll.current = { view: target, y };
        armScrollGuard(target, y);
        if (Date.now() - lastScrollAt.current < 180) lockWebScroll(target, y);
        else clearWebScrollGuard(webScrollGuard.current);
      } else {
        pendingScroll.current = null;
        clearScrollGuard();
      }
      setView(target);
    },
    [armScrollGuard, clearScrollGuard, lockWebScroll, view],
  );
  const selectView = useCallback(
    (target: ViewName) => {
      setDispatchFirst(false);
      changeView(target);
    },
    [changeView],
  );
  const openDispatch = useCallback(() => {
    setDispatchFirst(true);
    const currentPending = pendingScroll.current;
    if (
      (view === "spaces" || view === "tasks") &&
      currentScrollOwner.current === view &&
      (!currentPending || currentPending.view !== view)
    ) {
      scrollPositions.current[view] = currentScrollY.current;
    }
    scrollPositions.current.tasks = 0;
    if (view === "tasks") {
      pendingScroll.current = null;
      clearScrollGuard();
    } else {
      pendingScroll.current = { view: "tasks", y: 0 };
      armScrollGuard("tasks", 0);
      if (Date.now() - lastScrollAt.current < 180) lockWebScroll("tasks", 0);
    }
    setView("tasks");
    contentScroll.current?.scrollTo({ y: 0, animated: false });
  }, [armScrollGuard, clearScrollGuard, lockWebScroll, view]);
  const [filter, setFilter] = useState("all");
  const [needsReopen, setNeedsReopen] = useState(params.notice === "reopen");
  const { snapshot, stopped, live, reconnect, setCreated, notice, failure } = useBunnyFleet();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const enable = useRpc(enableBunny);
  const startSegment = useRpc(newSegment);
  const [panelWidth, setPanelWidth] = useState(0);
  const compact = panelWidth ? panelWidth < 580 : layout.compact;
  const styles = useMemo(() => createStyles(theme.colors, compact), [theme, compact]);
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => setPanelWidth(event.nativeEvent.layout.width),
    [],
  );

  const changeViewRef = useRef(changeView);
  changeViewRef.current = changeView;
  useEffect(() => {
    if (params.view) changeViewRef.current(params.view);
    setNeedsReopen(params.notice === "reopen");
  }, [params.view, params.notice, revision]);
  useEffect(() => {
    scrollPositions.current = {};
    pendingScroll.current = null;
    currentScrollY.current = 0;
    currentScrollOwner.current = null;
    clearScrollGuard();
  }, [clearScrollGuard, workspaceId]);
  const workspaces = useMemo(() => snapshot?.workspaces ?? [], [snapshot]);
  const selection = useSelection(workspaces, workspaceId, filter, selectedId);
  const { selected, targetId, canCreate, targetLabel } = selection;
  const filterWorkspace = useCallback(
    (id: string) => {
      setFilter(id);
      if (id === "all" || id !== selected?.workspaceId) setSelectedId(null);
    },
    [selected],
  );
  const onWorkspaceCreated = useCallback<OnWorkspaceCreated>(
    (workspace, focus) => {
      setCreated(workspace);
      if (focus) filterWorkspace(workspace.workspaceId);
    },
    [filterWorkspace, setCreated],
  );
  const fail = useCallback((reason: unknown) => setError(problem(reason)), []);
  const { mutate: enableChief, isPending: enabling } = useMutation({
    mutationFn: (value: boolean) => enable({ agentId: params.agentId, enabled: value }),
    onSuccess: (result) => {
      setNeedsReopen(!!result.needsReopen);
      setError("");
    },
    onError: fail,
  });
  const { mutate: recordSegment, isPending: recording } = useMutation({
    mutationFn: (destination: string) =>
      startSegment({ workspaceId: destination, agentId: params.agentId }),
    onSuccess: () => setError(""),
    onError: fail,
  });
  const openAgent = useCallback(
    (agentId: string) => {
      if (navigation?.openAgent) {
        navigation.openAgent({ agentId });
        return;
      }
      workspaceLayout.open({ panelId: "paseo/agent", params: { agentId } });
    },
    [navigation, workspaceLayout],
  );
  const openFile = useCallback(
    (file: Placed<Deliverable>) => {
      if (file.workspaceId === workspaceId) {
        workspaceLayout.open({ panelId: "paseo/file", params: { path: file.path } });
        return;
      }
      navigation?.openWorkspace({ workspaceId: file.workspaceId });
    },
    [navigation, workspaceId, workspaceLayout],
  );

  const setChief = useCallback(() => enableChief(true), [enableChief]);
  const beginSegment = useCallback(() => recordSegment(targetId), [recordSegment, targetId]);
  const guardEvents = bunnyScrollGuardEvents(handleScrollWheel);

  return (
    <View style={styles.screen} onLayout={onLayout}>
      <PanelHeader
        styles={styles}
        compact={compact}
        view={view}
        targetLabel={targetLabel}
        onSelect={selectView}
        onDispatch={openDispatch}
        canDispatch={Boolean(live && selection.writable && !child)}
      />
      <WorkspacePicker
        styles={styles}
        workspaces={workspaces}
        workspaceId={workspaceId}
        current={filter}
        onSelect={filterWorkspace}
      />
      {enabled === false && !child ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="把这段对话设为 Bunny 主管"
          disabled={enabling}
          onPress={setChief}
          style={styles.banner}
        >
          <Text style={styles.bannerText}>把这段对话设为 Bunny 主管。当前任务会继续运行。</Text>
        </Pressable>
      ) : null}
      {needsReopen ? (
        <Text style={styles.meta}>
          已设为主管。请等当前任务结束后重新加载会话，以启用事项工具。
        </Text>
      ) : null}
      {stopped ? (
        <View style={styles.card}>
          <Text style={styles.error}>工作区列表已停止同步。{failure}</Text>
          {notice ? <Text style={styles.meta}>{notice}</Text> : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重新连接"
            onPress={reconnect}
            style={styles.secondary}
          >
            <Text style={styles.secondaryText}>重新连接</Text>
          </Pressable>
        </View>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <ScrollView
        ref={contentScroll}
        onLayout={onContentLayout}
        onScroll={onContentScroll}
        onTouchStart={clearScrollGuard}
        onScrollBeginDrag={clearScrollGuard}
        {...guardEvents}
        scrollEventThrottle={16}
        contentContainerStyle={styles.content}
      >
        {!live && !stopped ? <Text style={styles.meta}>正在读取账本…</Text> : null}
        {snapshot ? (
          <PanelContent
            agentId={params.agentId}
            setModified={tab.setModified}
            child={child === true}
            live={live}
            workspaceId={workspaceId}
            workspaces={workspaces}
            styles={styles}
            compact={compact}
            dispatchFirst={dispatchFirst}
            contentHeight={contentHeight}
            view={view}
            filter={filter}
            selection={selection}
            onWorkspaceCreated={onWorkspaceCreated}
            setSelectedId={setSelectedId}
            openAgent={openAgent}
            openWorkspace={navigation?.openWorkspace}
            openFile={openFile}
            canOpenElsewhere={Boolean(navigation?.openWorkspace)}
          />
        ) : null}
        {live && enabled && !child && canCreate ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`开始新的规划片段 ${targetLabel}`}
            disabled={recording}
            onPress={beginSegment}
            style={styles.secondary}
          >
            <Text style={styles.secondaryText}>新片段 · {targetLabel}</Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </View>
  );
}

function PanelHeader({
  styles,
  compact,
  view,
  targetLabel,
  onSelect,
  onDispatch,
  canDispatch,
}: {
  styles: Styles;
  compact: boolean;
  view: ViewName;
  targetLabel: string;
  onSelect: (view: ViewName) => void;
  onDispatch: () => void;
  canDispatch: boolean;
}) {
  return (
    <>
      <View style={styles.header}>
        <View style={styles.logo}>
          <OrbitIcon name="layers" color="#6ff4ff" size={24} />
        </View>
        <Text accessibilityRole="header" style={styles.brand}>
          Bunny
        </Text>
        {!compact ? (
          <Text numberOfLines={1} style={styles.headerContext}>
            {targetLabel}
          </Text>
        ) : null}
        {canDispatch ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开派发表单"
            onPress={onDispatch}
            style={styles.dispatch}
          >
            <Text style={styles.primaryText}>＋ 派发任务</Text>
          </Pressable>
        ) : null}
      </View>
      <View style={styles.navigation}>
        {views.map(({ id, label, icon }) => {
          const selected = id === view;
          const text = selected ? styles.activeNavText : styles.navText;
          return (
            <ActionFor
              key={id}
              value={id}
              onSelect={onSelect}
              selected={selected}
              accessibilityLabel={label}
              style={selected ? styles.navSelected : styles.navItem}
            >
              <OrbitIcon name={icon} color={text.color} size={16} />
              <Text style={text}>{label}</Text>
            </ActionFor>
          );
        })}
      </View>
    </>
  );
}

function ContextBanner({
  view,
  compact,
  selected,
  tasks,
}: {
  view: ViewName;
  compact: boolean;
  selected: Placed<Space> | null;
  tasks: Placed<Assignment>[];
}) {
  if (view !== "spaces" && (view !== "tasks" || !selected)) return null;
  return (
    <OrbitBanner
      title={selected?.name}
      done={tasks.filter((item) => item.status === "succeeded").length}
      total={tasks.length}
      compact={compact}
    />
  );
}

function useAssignmentDraft(selected: Placed<Space> | null, agentId: string) {
  const addAssignment = useRpc(createAssignment);
  const workflowRequests = useRef(new Map<string, string>());
  return useFormDraft(selected?.id ?? "", blankTask, (values) => {
    if (!selected) throw new Error("先选择一个事项。");
    const path = values.mode === "workflow" ? selected.workflow?.path : undefined;
    if (values.mode === "workflow" && !path) throw new Error("请先绑定事项工作流。");
    const signature = JSON.stringify([
      selected.workspaceId,
      selected.id,
      values.title,
      values.brief,
      path,
    ]);
    let requestId = path ? workflowRequests.current.get(signature) : undefined;
    if (path && !requestId) {
      requestId = newRequestId();
      workflowRequests.current.set(signature, requestId);
    }
    return addAssignment({
      workspaceId: selected.workspaceId,
      spaceId: selected.id,
      agentId,
      ...values,
      requestId,
      expectedWorkflowPath: path,
    }).then((result) => {
      if (requestId) workflowRequests.current.delete(signature);
      return result;
    });
  });
}

function PanelContent({
  agentId,
  setModified,
  child,
  live,
  workspaceId,
  workspaces,
  styles,
  compact,
  dispatchFirst,
  contentHeight,
  view,
  filter,
  selection,
  onWorkspaceCreated,
  setSelectedId,
  openAgent,
  openWorkspace,
  openFile,
  canOpenElsewhere,
}: {
  agentId: string;
  setModified: (modified: boolean) => void;
  child: boolean;
  live: boolean;
  workspaceId: string;
  workspaces: FleetWorkspace[];
  styles: Styles;
  compact: boolean;
  dispatchFirst: boolean;
  contentHeight: number;
  view: ViewName;
  filter: string;
  selection: ReturnType<typeof useSelection>;
  onWorkspaceCreated: OnWorkspaceCreated;
  setSelectedId: React.Dispatch<React.SetStateAction<string | null>>;
  openAgent: (agentId: string) => void;
  openWorkspace?: (input: { workspaceId: string }) => void;
  openFile: (file: Placed<Deliverable>) => void;
  canOpenElsewhere: boolean;
}) {
  const { spaces, selected, tasks, files, targetLabel, targetId, writable, canCreate } = selection;
  const selectedId = selected?.id ?? null;
  const drafts = useBriefDrafts(selected);
  const [creating, setCreating] = useState<"workspace" | "space" | null>(null);
  const creatingSpace = creating === "space";
  const [spaceMode, setSpaceMode] = useState<SpaceTargetMode>("existing");
  const [worktreeSourceId, setWorktreeSourceId] = useState("");
  const [error, setError] = useState("");
  const addSpace = useRpc(createSpace);
  const decisionQueue = useDecisionQueue();
  const clearSelection = useCallback(() => setSelectedId(null), [setSelectedId]);
  const chooseSpace = useCallback(
    (id: string) => setSelectedId((current) => (current === id ? null : id)),
    [setSelectedId],
  );
  useEffect(() => setError(""), [view, filter, selectedId, creating, spaceMode]);
  const spaceRequests = useRef(new Map<string, string>());
  const newSpace = useFormDraft(targetId, blankSpace, (values) => {
    const name = values.name.trim();
    const goal = values.goal.trim();
    const signature = JSON.stringify([targetId, name, goal]);
    let requestId = spaceRequests.current.get(signature);
    if (!requestId) {
      requestId = newRequestId();
      spaceRequests.current.set(signature, requestId);
    }
    return addSpace({ workspaceId: targetId, name, goal, requestId }).then((created) => {
      if (spaceRequests.current.get(signature) === requestId)
        spaceRequests.current.delete(signature);
      return created;
    });
  });
  const workspace = useWorkspaceDraft(agentId, onWorkspaceCreated, setCreating, live);
  const worktreeSources = useMemo(
    () => workspaces.filter((item) => Boolean(item.directory)),
    [workspaces],
  );
  useEffect(() => {
    if (spaceMode !== "worktree" || worktreeSourceId) return;
    const fallback = worktreeSources.find((item) => item.id === targetId) ?? worktreeSources[0];
    if (fallback) setWorktreeSourceId(fallback.id);
  }, [spaceMode, worktreeSourceId, worktreeSources, targetId]);
  const worktreeSourceAvailable = worktreeSources.some((item) => item.id === worktreeSourceId);
  const newTarget = useNewSpaceDraft({
    agentId,
    mode: spaceMode === "worktree" ? "worktree" : "directory",
    sourceWorkspaceId: worktreeSourceId,
    live,
    onWorkspaceCreated,
  });
  const task = useAssignmentDraft(selected, agentId);
  const modified =
    [drafts, newSpace, workspace, task, newTarget].some((draft) => draft.modified) ||
    decisionQueue.modified;
  useEffect(() => setModified(modified), [modified, setModified]);
  const selectCreated = useRef(false);
  useEffect(() => {
    selectCreated.current = false;
  }, [view, filter, selectedId, creatingSpace, newSpace.values]);
  const spaceCreateActive = useRef(false);
  useEffect(() => {
    spaceCreateActive.current = false;
  }, [view, filter, selectedId, creating, spaceMode, worktreeSourceId, newTarget.values]);
  const { focusAfterCreation } = workspace;
  useEffect(() => {
    focusAfterCreation.current = false;
  }, [focusAfterCreation, view, filter, selectedId, creating]);
  const submitSpace = useCallback(() => {
    if (!newSpace.values.name.trim() || !newSpace.values.goal.trim())
      return setError("事项需要名称和目标。");
    setError("");
    selectCreated.current = true;
    newSpace.submit((created) => {
      if (!selectCreated.current) return;
      setCreating(null);
      setSelectedId(created.id);
    });
  }, [newSpace, setSelectedId]);
  const submitNewTarget = useCallback(() => {
    const values = newTarget.values;
    if (!values.workspaceTitle.trim()) return setError("工作区需要名称。");
    if (spaceMode === "directory" && !values.directory.trim())
      return setError("请填写主机上已有目录的绝对路径。");
    if (spaceMode === "worktree" && !worktreeSourceId) return setError("请选择来源工作区。");
    if (spaceMode === "worktree" && !worktreeSourceAvailable)
      return setError("所选来源工作区尚未同步或已移除。");
    if (!values.name.trim() || !values.goal.trim()) return setError("事项需要名称和目标。");
    setError("");
    spaceCreateActive.current = true;
    newTarget.submit((result) => {
      if (!spaceCreateActive.current) return;
      setCreating(null);
      setSpaceMode("existing");
      onWorkspaceCreated(result.workspace, true);
      setSelectedId(result.space.id);
    });
  }, [
    newTarget,
    spaceMode,
    worktreeSourceId,
    worktreeSourceAvailable,
    onWorkspaceCreated,
    setSelectedId,
  ]);
  const cleanupTarget = useMemo(() => {
    if (child) return null;
    if (selected) {
      const target = workspaces.find((item) => item.id === selected.workspaceId);
      return target?.directory ? { workspaceId: selected.workspaceId, spaceId: selected.id } : null;
    }
    if (filter === "all") return null;
    const target = workspaces.find((item) => item.id === filter);
    return target?.directory ? { workspaceId: target.id } : null;
  }, [child, selected, filter, workspaces]);
  const longTaskIds = useMemo(
    () =>
      spaces
        .map((item) => item.longTaskId)
        .filter((item): item is string => typeof item === "string"),
    [spaces],
  );
  const submitAssignment = useCallback(() => {
    if (!task.values.title.trim() || !task.values.brief.trim())
      return setError("任务需要标题和说明。");
    setError("");
    task.submit();
  }, [task]);
  const toggleCreate = useCallback(
    () => setCreating((mode) => (mode === "space" ? null : "space")),
    [],
  );
  const setName = useCallback((name: string) => newSpace.edit({ name }), [newSpace]);
  const setGoal = useCallback((goal: string) => newSpace.edit({ goal }), [newSpace]);
  const setTitle = useCallback((title: string) => task.edit({ title }), [task]);
  const setBrief = useCallback((brief: string) => task.edit({ brief }), [task]);
  const setMode = useCallback((mode: TaskMode) => task.edit({ mode }), [task]);
  const setRole = useCallback((role: Role) => task.edit({ role }), [task]);
  return (
    <>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <ContextBanner view={view} compact={compact} selected={selected} tasks={tasks} />
      <SelectionInfo
        styles={styles}
        view={view}
        live={live}
        selection={selection}
        clearSelection={clearSelection}
      />
      {view === "tasks" && task.error ? <Text style={styles.error}>{task.error}</Text> : null}
      {view === "spaces" ? (
        <Spaces
          styles={styles}
          spaces={spaces}
          selectedId={selectedId}
          creating={creatingSpace}
          workspace={child ? undefined : workspace}
          creatingWorkspace={creating === "workspace"}
          canCreate={live && canCreate}
          name={newSpace.values.name}
          goal={newSpace.values.goal}
          error={newSpace.error}
          pending={newSpace.pending}
          targetLabel={targetLabel}
          targetDirectory={selection.targetDirectory}
          showWorkspace={filter === "all"}
          spaceMode={spaceMode}
          onSpaceMode={setSpaceMode}
          newTarget={newTarget}
          live={live}
          worktreeSourceId={worktreeSourceId}
          worktreeSources={worktreeSources}
          worktreeSourceAvailable={worktreeSourceAvailable}
          onWorktreeSourceId={setWorktreeSourceId}
          onCreateNewTarget={submitNewTarget}
          onSelect={chooseSpace}
          onToggleCreate={toggleCreate}
          onName={setName}
          onGoal={setGoal}
          onCreate={submitSpace}
        />
      ) : null}
      {view === "tasks" ? (
        <Tasks
          styles={styles}
          compact={compact}
          dispatchFirst={dispatchFirst}
          contentHeight={contentHeight}
          tasks={tasks}
          workspaceFilter={filter}
          selected={selected}
          showWorkspace={filter === "all"}
          writable={writable && !child}
          child={child}
          agentId={agentId}
          cleanupTarget={cleanupTarget}
          longTaskIds={longTaskIds}
          title={task.values.title}
          brief={task.values.brief}
          role={task.values.role}
          mode={task.values.mode}
          onMode={setMode}
          pending={task.pending}
          onTitle={setTitle}
          onBrief={setBrief}
          onRole={setRole}
          onCreate={submitAssignment}
          onOpen={openAgent}
          openWorkspace={openWorkspace}
        />
      ) : null}
      {view === "library" ? (
        <Library
          styles={styles}
          files={files}
          here={workspaceId}
          canOpenElsewhere={canOpenElsewhere}
          onOpen={openFile}
          onAgent={openAgent}
          assignments={tasks}
        />
      ) : null}
      {view === "decisions" ? (
        <Decisions
          styles={styles}
          workspaces={workspaces}
          filter={filter}
          selected={selected}
          live={live}
          queue={decisionQueue}
        />
      ) : null}
      {selected && view === "spaces" ? (
        <>
          {writable ? <SpaceStatus key={selected.id} space={selected} styles={styles} /> : null}
          <WorkflowBinding
            key={selected.id}
            styles={styles}
            space={selected}
            agentId={agentId}
            writable={writable && live && !child}
          />
          <Brief styles={styles} space={selected} writable={writable} {...drafts} />
        </>
      ) : null}
    </>
  );
}

function SelectionInfo({
  styles,
  view,
  live,
  selection,
  clearSelection,
}: {
  styles: Styles;
  view: ViewName;
  live: boolean;
  selection: ReturnType<typeof useSelection>;
  clearSelection: () => void;
}) {
  const { selected, focused, canCreate, writable } = selection;
  return (
    <>
      {focused?.segment ? (
        <Text style={styles.meta}>
          当前片段 · {focused.name} · {stamp(focused.segment.startedAt)} · {focused.segment.note}
        </Text>
      ) : null}
      {selected && view !== "spaces" ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="全部事项"
          onPress={clearSelection}
          style={styles.secondary}
        >
          <Text style={styles.secondaryText}>{selected.name} · 显示全部事项</Text>
        </Pressable>
      ) : null}
      {live && (!canCreate || (selected && !writable)) ? (
        <Text style={styles.meta}>
          {focused === undefined
            ? "所选工作区尚未同步或已移除。请稍候，或选择其他工作区。"
            : "工作区不可用或已归档，历史记录仅供查看。"}
        </Text>
      ) : null}
    </>
  );
}

function SpaceStatus({ styles, space }: { styles: Styles; space: Placed<Space> }) {
  const changeSpace = useRpc(updateSpace);
  const done = space.status === "done";
  const { mutate, isPending, error } = useMutation({
    mutationFn: () =>
      changeSpace({
        workspaceId: space.workspaceId,
        spaceId: space.id,
        status: done ? "active" : "done",
      }),
  });
  const change = useCallback(() => mutate(), [mutate]);
  const label = done ? "重新打开事项" : "标记事项完成";
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        disabled={isPending}
        onPress={change}
        style={styles.secondary}
      >
        <Text style={styles.secondaryText}>{isPending ? "更新中…" : label}</Text>
      </Pressable>
      {error ? <Text style={styles.error}>{problem(error)}</Text> : null}
    </>
  );
}

function useSelection(
  workspaces: FleetWorkspace[],
  workspaceId: string,
  filter: string,
  selectedId: string | null,
) {
  return useMemo(() => {
    const visible = filter === "all" ? workspaces : workspaces.filter((item) => item.id === filter);
    // Only an explicit choice may change the destination. A reconnect snapshot
    // can omit the target, and a late create response can follow its removal.
    const targetId = filter === "all" ? workspaceId : filter;
    const target = workspaces.find((item) => item.id === targetId);
    const spaces = visible.flatMap((ws) => ws.spaces.map((item) => placed(item, ws)));
    const selected = spaces.find((item) => item.id === selectedId) ?? null;
    const matches = (item: Assignment | Deliverable) => !selected || item.spaceId === selected.id;
    const tasks = visible.flatMap((ws) =>
      ws.assignments.filter(matches).map((item) => placed(item, ws)),
    );
    const files = visible.flatMap((ws) =>
      ws.deliverables.filter(matches).map((item) => placed(item, ws)),
    );
    return {
      targetId,
      canCreate: Boolean(target?.directory),
      writable: Boolean(selected && visible.find((w) => w.id === selected.workspaceId)?.directory),
      targetLabel: target?.name ?? "当前工作区",
      targetDirectory: target?.directory,
      focused: filter === "all" ? null : target,
      spaces,
      selected,
      tasks,
      files,
    };
  }, [workspaces, workspaceId, filter, selectedId]);
}

function placed<T>(item: T, workspace: FleetWorkspace): Placed<T> {
  return { ...item, workspaceId: workspace.id, workspaceName: workspace.name };
}

function ActionFor<T>({
  value,
  onSelect,
  selected,
  children,
  accessibilityLabel,
  accessibilityHint,
  style,
}: {
  value: T;
  onSelect: (value: T) => void;
  selected?: boolean;
  children: ReactNode;
  accessibilityLabel: string;
  accessibilityHint?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const press = useCallback(() => onSelect(value), [onSelect, value]);
  const state = useMemo(() => (selected === undefined ? undefined : { selected }), [selected]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={state}
      onPress={press}
      style={style}
    >
      {children}
    </Pressable>
  );
}

function Choice<T extends string>({
  styles,
  value,
  current,
  label,
  accessibilityLabel,
  accessibilityHint,
  onSelect,
}: {
  styles: Styles;
  value: T;
  current: T;
  label: string;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  onSelect: (value: T) => void;
}) {
  const selected = value === current;
  const textStyle = selected ? styles.tabSelectedText : styles.tabText;
  const tabStyle = selected ? styles.tabSelected : styles.tab;
  const limitedTabStyle = useMemo(() => [tabStyle, styles.workspaceChoice], [tabStyle, styles]);
  const limitedTextStyle = useMemo(
    () => [textStyle, styles.workspaceChoiceName],
    [textStyle, styles],
  );
  return (
    <ActionFor
      value={value}
      selected={selected}
      onSelect={onSelect}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityHint={accessibilityHint}
      style={accessibilityHint ? limitedTabStyle : tabStyle}
    >
      {accessibilityHint ? (
        <View style={styles.workspaceChoiceLabel}>
          <Text numberOfLines={1} style={limitedTextStyle}>
            {label}
          </Text>
          <Text style={textStyle}>{` · ${accessibilityHint}`}</Text>
        </View>
      ) : (
        <Text style={textStyle}>{label}</Text>
      )}
    </ActionFor>
  );
}

function workspaceActivityTime(workspace: FleetWorkspace) {
  const time = Date.parse(workspace.activityAt ?? "");
  return Number.isFinite(time) ? time : -Infinity;
}

function WorkspacePicker({
  styles,
  workspaces,
  workspaceId,
  current,
  onSelect,
}: {
  styles: Styles;
  workspaces: FleetWorkspace[];
  workspaceId: string;
  current: string;
  onSelect: (id: string) => void;
}) {
  const [source, setSource] = useState<"all" | "bunny" | "other">("all");
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase();
  const visible = workspaces
    .map((item) => ({
      ...item,
      creationSource: item.creationSource ?? "unknown",
    }))
    .filter((item) => source === "all" || item.creationSource === source)
    .filter((item) =>
      [item.name, item.directory].some((value) => value?.toLowerCase().includes(search)),
    )
    .sort((a, b) => {
      const right = workspaceActivityTime(b);
      const left = workspaceActivityTime(a);
      return right === left
        ? a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
        : right - left;
    });
  return (
    <View style={styles.workspaceBar}>
      <View style={styles.tabs}>
        <Choice
          styles={styles}
          value="all"
          current={source}
          label="全部来源"
          onSelect={setSource}
        />
        <Choice
          styles={styles}
          value="bunny"
          current={source}
          label="Bunny 创建"
          onSelect={setSource}
        />
        <Choice
          styles={styles}
          value="other"
          current={source}
          label="非 Bunny 创建"
          onSelect={setSource}
        />
        <TextInput
          accessibilityLabel="搜索工作区"
          placeholder="搜索工作区"
          placeholderTextColor={styles.meta.color}
          value={query}
          onChangeText={setQuery}
          style={styles.workspaceSearch}
        />
      </View>
      <ScrollView
        nestedScrollEnabled
        style={styles.workspaceList}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.tabs}>
          <Choice
            styles={styles}
            value="all"
            label="全部工作区"
            current={current}
            onSelect={onSelect}
          />
          {visible.map((item) => {
            const name = item.id === workspaceId ? `${item.name} · 当前` : item.name;
            const hint = item.creationSource === "unknown" ? "来源未确认" : undefined;
            return (
              <Choice
                key={item.id}
                styles={styles}
                value={item.id}
                label={name}
                accessibilityLabel={item.name}
                accessibilityHint={hint}
                current={current}
                onSelect={onSelect}
              />
            );
          })}
        </View>
        {visible.length === 0 ? <Text style={styles.meta}>没有匹配的工作区。</Text> : null}
      </ScrollView>
    </View>
  );
}

function DateGroups<T extends { id: string; createdAt: string }>({
  styles,
  items,
  render,
  expand,
}: {
  styles: Styles;
  items: T[];
  render: (item: T) => ReactNode;
  expand?: (item: T) => boolean;
}) {
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const groups = new Map<string, T[]>();
  const entries = items.map((item) => ({ item, time: Date.parse(item.createdAt) }));
  entries.sort(
    (a, b) =>
      (Number.isNaN(b.time) ? -Infinity : b.time) - (Number.isNaN(a.time) ? -Infinity : a.time),
  );
  for (const { item, time } of entries) {
    const date = new Date(time);
    const key = Number.isNaN(time)
      ? "日期未知"
      : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const toggle = useCallback((date: string, expanded: boolean) => {
    setOverrides((prior) => ({ ...prior, [date]: !expanded }));
  }, []);
  return Array.from(groups, ([date, group]) => (
    <DateGroup
      key={date}
      styles={styles}
      date={date}
      count={group.length}
      expanded={overrides[date] ?? (!expand || group.some(expand))}
      onToggle={toggle}
    >
      {group.map(render)}
    </DateGroup>
  ));
}

function DateGroup({
  styles,
  date,
  count,
  expanded,
  onToggle,
  children,
}: {
  styles: Styles;
  date: string;
  count: number;
  expanded: boolean;
  onToggle: (date: string, expanded: boolean) => void;
  children: ReactNode;
}) {
  const state = useMemo(() => ({ expanded }), [expanded]);
  const toggle = useCallback(() => onToggle(date, expanded), [onToggle, date, expanded]);
  return (
    <View style={styles.taskGroup}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={state}
        onPress={toggle}
        style={styles.secondary}
      >
        <Text style={styles.secondaryText}>
          {expanded ? "▾" : "▸"} {date} · {count}
        </Text>
      </Pressable>
      {expanded ? <View style={styles.grid}>{children}</View> : null}
    </View>
  );
}

interface NewSpaceResult {
  workspaceId: string;
  workspace: CreatedWorkspace;
  space: Space;
  workspaceTitle: string;
}

function useNewSpaceDraft({
  agentId,
  mode,
  sourceWorkspaceId,
  live,
  onWorkspaceCreated,
}: {
  agentId: string;
  mode: "directory" | "worktree";
  sourceWorkspaceId: string;
  live: boolean;
  onWorkspaceCreated: OnWorkspaceCreated;
}) {
  const createWorkspaceRpc = useRpc(createWorkspace);
  const createSpaceRpc = useRpc(createSpace);
  const requests = useRef(new Map<string, { id: string; workspace?: CreatedWorkspace }>());
  const spaceRequests = useRef(new Map<string, string>());
  const draftKey =
    mode === "worktree" ? `worktree:${agentId}:${sourceWorkspaceId}` : `directory:${agentId}`;
  const draft = useFormDraft<NewSpaceValues, NewSpaceResult>(
    draftKey,
    blankNewSpace,
    async (values) => {
      const title = values.workspaceTitle.trim();
      const directory = mode === "directory" ? values.directory.trim() || undefined : undefined;
      const worktree =
        mode === "worktree"
          ? {
              workspaceId: sourceWorkspaceId,
              action: values.action,
              ...(values.refName.trim() ? { refName: values.refName.trim() } : {}),
              ...(values.branchName.trim() ? { branchName: values.branchName.trim() } : {}),
              ...(values.worktreeSlug.trim() ? { worktreeSlug: values.worktreeSlug.trim() } : {}),
            }
          : undefined;
      const signature = JSON.stringify([agentId, mode, title, directory ?? null, worktree ?? null]);
      let attempt = requests.current.get(signature);
      if (!attempt) {
        attempt = { id: newRequestId() };
        requests.current.set(signature, attempt);
      }
      if (!attempt.workspace) {
        const workspace = await createWorkspaceRpc({
          agentId,
          requestId: attempt.id,
          title,
          ...(directory ? { directory } : {}),
          ...(worktree ? { worktree } : {}),
        });
        attempt.workspace = workspace;
        onWorkspaceCreated(workspace, false);
      }
      const name = values.name.trim();
      const goal = values.goal.trim();
      const spaceSignature = JSON.stringify([agentId, attempt.workspace.workspaceId, name, goal]);
      let spaceRequestId = spaceRequests.current.get(spaceSignature);
      if (!spaceRequestId) {
        spaceRequestId = newRequestId();
        spaceRequests.current.set(spaceSignature, spaceRequestId);
      }
      const space = await createSpaceRpc({
        workspaceId: attempt.workspace.workspaceId,
        name,
        goal,
        requestId: spaceRequestId,
      });
      if (spaceRequests.current.get(spaceSignature) === spaceRequestId)
        spaceRequests.current.delete(spaceSignature);
      const result: NewSpaceResult = {
        workspaceId: attempt.workspace.workspaceId,
        workspace: attempt.workspace,
        space,
        workspaceTitle: title,
      };
      if (requests.current.get(signature) === attempt) requests.current.delete(signature);
      return result;
    },
  );
  return {
    ...draft,
    live,
    submit(onSuccess: (result: NewSpaceResult) => void) {
      if (!live || draft.pending) return;
      draft.submit(onSuccess);
    },
  };
}

function useWorkspaceDraft(
  agentId: string,
  onCreated: OnWorkspaceCreated,
  setCreating: React.Dispatch<React.SetStateAction<"workspace" | "space" | null>>,
  live: boolean,
) {
  const create = useRpc(createWorkspace);
  const focusAfterCreation = useRef(false);
  const request = useRef<{ id: string; signature: string } | null>(null);
  const draft = useFormDraft(agentId, blankWorkspace, async (values) => {
    const title = values.title.trim();
    const directory = values.directory.trim() || undefined;
    const signature = JSON.stringify([agentId, title, directory]);
    if (request.current?.signature !== signature) {
      request.current = {
        id: Date.now().toString(36) + "-" + Math.random().toString(36).slice(2),
        signature,
      };
    }
    const attempt = request.current;
    const result = await create({ agentId, requestId: attempt.id, title, directory });
    // A lost response keeps the key for retry. Confirmed success ends this
    // intent even when the user has navigated away from the form.
    if (request.current === attempt) request.current = null;
    return result;
  });
  const toggle = useCallback(
    () => setCreating((mode) => (mode === "workspace" ? null : "workspace")),
    [setCreating],
  );
  const setTitle = useCallback((title: string) => draft.edit({ title }), [draft]);
  const setDirectory = useCallback((directory: string) => draft.edit({ directory }), [draft]);
  const submit = useCallback(() => {
    if (!live || draft.pending || !draft.values.title.trim()) return;
    focusAfterCreation.current = true;
    draft.submit((created) => {
      const focus = focusAfterCreation.current;
      onCreated(created, focus);
      if (focus) setCreating("space");
    });
  }, [live, draft, onCreated, setCreating]);
  return {
    ...draft,
    live,
    toggle,
    submit,
    setTitle,
    setDirectory,
    focusAfterCreation,
  };
}

function WorkspaceForm({
  styles,
  draft,
}: {
  styles: Styles;
  draft: ReturnType<typeof useWorkspaceDraft>;
}) {
  const disabled = !draft.live || draft.pending || !draft.values.title.trim();
  return (
    <View style={styles.card}>
      <Text style={styles.title}>新建工作区</Text>
      <Field
        styles={styles}
        label="工作区名称"
        value={draft.values.title}
        onChange={draft.setTitle}
        maxLength={120}
        disabled={draft.pending}
      />
      <Field
        styles={styles}
        label="项目目录（选填）"
        value={draft.values.directory}
        onChange={draft.setDirectory}
        maxLength={4096}
        disabled={draft.pending}
      />
      <Text style={styles.meta}>
        留空会创建独立空目录。使用已有项目时，请填写主机上的绝对路径。
      </Text>
      {draft.error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {draft.error}
        </Text>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="创建工作区"
        disabled={disabled}
        onPress={draft.submit}
        style={disabled ? styles.primaryDisabled : styles.primary}
      >
        <Text style={styles.primaryText}>
          {draft.pending ? "正在创建…" : "创建工作区并填写事项"}
        </Text>
      </Pressable>
    </View>
  );
}

function Spaces({
  styles,
  spaces,
  selectedId,
  creating,
  workspace,
  creatingWorkspace,
  canCreate,
  name,
  goal,
  error,
  pending,
  targetLabel,
  targetDirectory,
  showWorkspace,
  spaceMode,
  onSpaceMode,
  newTarget,
  live,
  worktreeSourceId,
  worktreeSources,
  worktreeSourceAvailable,
  onWorktreeSourceId,
  onCreateNewTarget,
  onSelect,
  onToggleCreate,
  onName,
  onGoal,
  onCreate,
}: {
  styles: Styles;
  spaces: Placed<Space>[];
  selectedId: string | null;
  creating: boolean;
  workspace?: ReturnType<typeof useWorkspaceDraft>;
  creatingWorkspace: boolean;
  canCreate: boolean;
  name: string;
  goal: string;
  error?: string;
  pending: boolean;
  targetLabel: string;
  targetDirectory?: string | null;
  showWorkspace: boolean;
  spaceMode: SpaceTargetMode;
  onSpaceMode: (mode: SpaceTargetMode) => void;
  newTarget: ReturnType<typeof useNewSpaceDraft>;
  live: boolean;
  worktreeSourceId: string;
  worktreeSources: FleetWorkspace[];
  worktreeSourceAvailable: boolean;
  onWorktreeSourceId: (id: string) => void;
  onCreateNewTarget: () => void;
  onSelect: (id: string) => void;
  onToggleCreate: () => void;
  onName: (value: string) => void;
  onGoal: (value: string) => void;
  onCreate: () => void;
}) {
  const showCreate = creating && (spaceMode === "existing" ? canCreate : true);
  const renderSpace = useCallback(
    (item: Placed<Space>) => (
      <ActionFor
        key={item.id}
        accessibilityLabel={item.name}
        selected={item.id === selectedId}
        value={item.id}
        onSelect={onSelect}
        style={item.id === selectedId ? styles.gridSelected : styles.gridCard}
      >
        <View style={styles.cardHeading}>
          <OrbitEmblem name="layers" color={styles.activeNavText.color} />
          <Text style={styles.cardTitle}>{item.name}</Text>
        </View>
        <Text style={styles.body}>{item.goal}</Text>
        <Text style={styles.meta}>
          {showWorkspace ? `${item.workspaceName} · ` : ""}
          {item.status === "done" ? "已完成" : "进行中"} · 简报 v{item.revision}
        </Text>
      </ActionFor>
    ),
    [selectedId, onSelect, showWorkspace, styles],
  );
  return (
    <View>
      <View style={styles.createActions}>
        {canCreate ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="新建事项"
            onPress={onToggleCreate}
            style={styles.secondary}
          >
            <Text style={styles.secondaryText}>{creating ? "收起" : "新事项"}</Text>
          </Pressable>
        ) : null}
        {workspace ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="新建工作区"
            onPress={workspace.toggle}
            style={styles.secondary}
          >
            <Text style={styles.secondaryText}>
              {creatingWorkspace ? "收起工作区表单" : "新建工作区"}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {workspace && creatingWorkspace ? <WorkspaceForm styles={styles} draft={workspace} /> : null}
      {showCreate ? (
        <View style={styles.card}>
          <View style={styles.tabs}>
            {targetModes.map((item) => (
              <Choice
                key={item.id}
                styles={styles}
                value={item.id}
                current={spaceMode}
                label={item.label}
                onSelect={onSpaceMode}
              />
            ))}
          </View>
          {spaceMode === "existing" ? (
            <>
              <Text style={styles.meta}>创建到 {targetLabel}</Text>
              {targetDirectory ? (
                <Text selectable style={styles.meta}>
                  {targetDirectory}
                </Text>
              ) : null}
              <Field styles={styles} label="名称" value={name} onChange={onName} />
              <Field styles={styles} label="目标" value={goal} onChange={onGoal} multiline />
              {error ? <Text style={styles.error}>{error}</Text> : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="创建事项"
                disabled={pending}
                onPress={onCreate}
                style={styles.primary}
              >
                <Text style={styles.primaryText}>{pending ? "创建中…" : "创建"}</Text>
              </Pressable>
            </>
          ) : (
            <NewTargetFields
              styles={styles}
              spaceMode={spaceMode}
              newTarget={newTarget}
              live={live}
              worktreeSourceId={worktreeSourceId}
              worktreeSources={worktreeSources}
              worktreeSourceAvailable={worktreeSourceAvailable}
              onWorktreeSourceId={onWorktreeSourceId}
              onCreateNewTarget={onCreateNewTarget}
            />
          )}
        </View>
      ) : null}
      {spaces.length === 0 ? <Text style={styles.meta}>还没有事项。</Text> : null}
      <DateGroups styles={styles} items={spaces} render={renderSpace} />
    </View>
  );
}

function NewTargetFields({
  styles,
  spaceMode,
  newTarget,
  live,
  worktreeSourceId,
  worktreeSources,
  worktreeSourceAvailable,
  onWorktreeSourceId,
  onCreateNewTarget,
}: {
  styles: Styles;
  spaceMode: Exclude<SpaceTargetMode, "existing">;
  newTarget: ReturnType<typeof useNewSpaceDraft>;
  live: boolean;
  worktreeSourceId: string;
  worktreeSources: FleetWorkspace[];
  worktreeSourceAvailable: boolean;
  onWorktreeSourceId: (id: string) => void;
  onCreateNewTarget: () => void;
}) {
  const edit = newTarget.edit;
  const setWorkspaceTitle = useCallback((value: string) => edit({ workspaceTitle: value }), [edit]);
  const setDirectory = useCallback((value: string) => edit({ directory: value }), [edit]);
  const setAction = useCallback((value: WorktreeAction) => edit({ action: value }), [edit]);
  const setRefName = useCallback((value: string) => edit({ refName: value }), [edit]);
  const setBranchName = useCallback((value: string) => edit({ branchName: value }), [edit]);
  const setWorktreeSlug = useCallback((value: string) => edit({ worktreeSlug: value }), [edit]);
  const setName = useCallback((value: string) => edit({ name: value }), [edit]);
  const setGoal = useCallback((value: string) => edit({ goal: value }), [edit]);
  const disabled =
    !live || newTarget.pending || (spaceMode === "worktree" && !worktreeSourceAvailable);
  return (
    <>
      {spaceMode === "directory" ? (
        <>
          <Field
            styles={styles}
            label="工作区名称"
            value={newTarget.values.workspaceTitle}
            onChange={setWorkspaceTitle}
            maxLength={120}
            disabled={newTarget.pending}
          />
          <Field
            styles={styles}
            label="项目目录"
            value={newTarget.values.directory}
            onChange={setDirectory}
            maxLength={4096}
            disabled={newTarget.pending}
          />
          <Text style={styles.meta}>请填写主机上已有目录的绝对路径。</Text>
        </>
      ) : (
        <>
          <Text style={styles.meta}>来源工作区</Text>
          {worktreeSources.length ? (
            <View style={styles.tabs}>
              {worktreeSources.map((item) => (
                <Choice
                  key={item.id}
                  styles={styles}
                  value={item.id}
                  current={worktreeSourceId}
                  label={item.name}
                  onSelect={onWorktreeSourceId}
                />
              ))}
            </View>
          ) : null}
          {!worktreeSourceAvailable ? (
            <Text style={styles.meta}>所选来源工作区尚未同步或已移除。</Text>
          ) : null}
          <Text style={styles.meta}>worktree 方式</Text>
          <View style={styles.tabs}>
            {worktreeActions.map((item) => (
              <Choice
                key={item.id}
                styles={styles}
                value={item.id}
                current={newTarget.values.action}
                label={item.label}
                onSelect={setAction}
              />
            ))}
          </View>
          <Field
            styles={styles}
            label="工作区名称"
            value={newTarget.values.workspaceTitle}
            onChange={setWorkspaceTitle}
            maxLength={120}
            disabled={newTarget.pending}
          />
          <Field
            styles={styles}
            label="基础引用（选填）"
            value={newTarget.values.refName}
            onChange={setRefName}
            maxLength={255}
            disabled={newTarget.pending}
          />
          <Field
            styles={styles}
            label="新分支名（选填）"
            value={newTarget.values.branchName}
            onChange={setBranchName}
            maxLength={255}
            disabled={newTarget.pending}
          />
          <Field
            styles={styles}
            label="Worktree 目录名（选填）"
            value={newTarget.values.worktreeSlug}
            onChange={setWorktreeSlug}
            maxLength={255}
            disabled={newTarget.pending}
          />
        </>
      )}
      <Field
        styles={styles}
        label="名称"
        value={newTarget.values.name}
        onChange={setName}
        disabled={newTarget.pending}
      />
      <Field
        styles={styles}
        label="目标"
        value={newTarget.values.goal}
        onChange={setGoal}
        multiline
        disabled={newTarget.pending}
      />
      {newTarget.error ? <Text style={styles.error}>{newTarget.error}</Text> : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="创建工作区并创建事项"
        disabled={disabled}
        onPress={onCreateNewTarget}
        style={styles.primary}
      >
        <Text style={styles.primaryText}>
          {newTarget.pending ? "创建中…" : "创建工作区并创建事项"}
        </Text>
      </Pressable>
    </>
  );
}

function useTaskDetail(
  tasks: Placed<Assignment>[],
  workspaceFilter: string,
  selectedSpaceId: string | undefined,
) {
  const [detail, setDetail] = useState<{
    workspaceId: string;
    assignmentId: string;
    workspaceFilter: string;
    selectedSpaceId: string | undefined;
  } | null>(null);
  const detailTask =
    detail &&
    detail.workspaceFilter === workspaceFilter &&
    detail.selectedSpaceId === selectedSpaceId
      ? tasks.find(
          (item) => item.workspaceId === detail.workspaceId && item.id === detail.assignmentId,
        )
      : undefined;
  const openDetail = useCallback(
    (item: Placed<Assignment>) =>
      setDetail({
        workspaceId: item.workspaceId,
        assignmentId: item.id,
        workspaceFilter,
        selectedSpaceId,
      }),
    [workspaceFilter, selectedSpaceId],
  );
  const closeDetail = useCallback(() => setDetail(null), []);
  useEffect(() => {
    if (detail && !detailTask) closeDetail();
  }, [detail, detailTask, closeDetail]);
  return { detailTask, openDetail, closeDetail };
}

function Tasks({
  styles,
  compact,
  dispatchFirst,
  contentHeight,
  child,
  agentId,
  cleanupTarget,
  longTaskIds,
  tasks,
  workspaceFilter,
  writable,
  selected,
  showWorkspace,
  title,
  brief,
  role,
  mode,
  onMode,
  openWorkspace,
  pending,
  onTitle,
  onBrief,
  onRole,
  onCreate,
  onOpen,
}: {
  styles: Styles;
  compact: boolean;
  dispatchFirst: boolean;
  contentHeight: number;
  tasks: Placed<Assignment>[];
  workspaceFilter: string;
  child: boolean;
  agentId: string;
  cleanupTarget: { workspaceId: string; spaceId?: string } | null;
  longTaskIds: string[];
  writable: boolean;
  selected: Placed<Space> | null;
  showWorkspace: boolean;
  title: string;
  brief: string;
  role: Role;
  mode: TaskMode;
  onMode: (mode: TaskMode) => void;
  openWorkspace?: (input: { workspaceId: string }) => void;
  pending: boolean;
  onTitle: (value: string) => void;
  onBrief: (value: string) => void;
  onRole: (value: Role) => void;
  onCreate: () => void;
  onOpen: (agentId: string) => void;
}) {
  const { height } = useWindowDimensions();
  const dispatchScrollStyle = useMemo(
    () => ({ ...styles.dispatchScroll, maxHeight: Math.min(200, (contentHeight || height) * 0.4) }),
    [styles, contentHeight, height],
  );
  const [cleanupError, setCleanupError] = useState("");
  const { detailTask, openDetail, closeDetail } = useTaskDetail(
    tasks,
    workspaceFilter,
    selected?.id,
  );
  const cleanup = useRpc(cleanupAssignments);
  const cleanupMutation = useMutation({
    mutationFn: (target: { workspaceId: string; spaceId?: string }) =>
      cleanup({ ...target, agentId }),
    onSuccess: () => setCleanupError(""),
    onError: (reason) => setCleanupError(problem(reason)),
  });
  useEffect(() => {
    setCleanupError("");
  }, [selected?.id, selected?.workspaceId]);
  const longTasks = useMemo(() => new Set(longTaskIds), [longTaskIds]);
  const staleBefore = Date.now() - DAY_MS;
  const expandDate = useCallback(
    (item: Assignment) => longTasks.has(item.id) || !(Date.parse(item.createdAt) < staleBefore),
    [longTasks, staleBefore],
  );
  const runCleanup = useCallback(() => {
    if (cleanupTarget) cleanupMutation.mutate(cleanupTarget);
  }, [cleanupMutation, cleanupTarget]);
  const renderTask = useCallback(
    (item: Placed<Assignment>) => (
      <TaskCard
        key={item.id}
        styles={styles}
        item={item}
        agentId={agentId}
        selected={selected}
        writable={writable}
        showWorkspace={showWorkspace}
        longTask={longTasks.has(item.id)}
        onOpen={onOpen}
        openWorkspace={openWorkspace}
        onDetail={openDetail}
      />
    ),
    [
      styles,
      agentId,
      selected,
      writable,
      showWorkspace,
      longTasks,
      onOpen,
      openDetail,
      openWorkspace,
    ],
  );
  const dispatchCard =
    selected && writable ? (
      <View style={styles.card}>
        <Text style={styles.meta}>
          派到「{selected.name}」· {selected.workspaceName} · 探查和核验只读
        </Text>
        <Field styles={styles} label="标题" value={title} onChange={onTitle} />
        <Field styles={styles} label="说明" value={brief} onChange={onBrief} multiline />
        <TaskModeFields
          styles={styles}
          workflow={selected.workflow}
          mode={mode}
          onMode={onMode}
          role={role}
          onRole={onRole}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="派发任务"
          disabled={pending}
          onPress={onCreate}
          style={styles.primary}
        >
          <Text style={styles.primaryText}>{pending ? "派发中…" : "派发"}</Text>
        </Pressable>
      </View>
    ) : null;
  const dispatchForm =
    dispatchCard && compact ? (
      <ScrollView
        style={dispatchScrollStyle}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
      >
        {dispatchCard}
      </ScrollView>
    ) : (
      dispatchCard
    );

  return (
    <View>
      {dispatchFirst ? dispatchForm : null}
      {child ? <Text style={styles.meta}>请回到主管会话派发任务。</Text> : null}
      {!child && !selected ? <Text style={styles.meta}>先选择一个事项，再派发任务。</Text> : null}
      {cleanupTarget ? (
        <View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="清理旧任务"
            disabled={cleanupMutation.isPending}
            onPress={runCleanup}
            style={styles.secondary}
          >
            <Text style={styles.secondaryText}>
              {cleanupMutation.isPending ? "清理中…" : "清理旧任务"}
            </Text>
          </Pressable>
          {cleanupError ? <Text style={styles.error}>{cleanupError}</Text> : null}
        </View>
      ) : null}
      {tasks.length === 0 ? <Text style={styles.meta}>还没有任务。</Text> : null}
      <DateGroups styles={styles} items={tasks} render={renderTask} expand={expandDate} />
      {dispatchFirst ? null : dispatchForm}
      <TaskDetail styles={styles} item={detailTask} onClose={closeDetail} />
    </View>
  );
}

function TaskModeFields({
  styles,
  workflow,
  mode,
  onMode,
  role,
  onRole,
}: {
  styles: Styles;
  workflow: Space["workflow"];
  mode: TaskMode;
  onMode: (value: TaskMode) => void;
  role: Role;
  onRole: (role: Role) => void;
}) {
  return (
    <>
      {workflow || mode === "workflow" ? (
        <View style={styles.tabs}>
          <Choice
            styles={styles}
            value="agent"
            label="普通 Agent"
            current={mode}
            onSelect={onMode}
          />
          <Choice
            styles={styles}
            value="workflow"
            label="固定工作流"
            current={mode}
            onSelect={onMode}
          />
        </View>
      ) : null}
      {mode === "workflow" ? (
        <Text style={styles.meta}>{workflow?.path ?? "请重新绑定工作流或改选普通 Agent。"}</Text>
      ) : (
        <View style={styles.tabs}>
          {roles.map((item) => (
            <Choice
              key={item.id}
              styles={styles}
              value={item.id}
              current={role}
              label={item.label}
              onSelect={onRole}
            />
          ))}
        </View>
      )}
    </>
  );
}

function agentStatusLabel(agent: {
  status: string;
  requiresAttention?: boolean;
  attentionReason?: string | null;
}) {
  if (agent.status === "error" || agent.attentionReason === "error") return "异常";
  if (agent.attentionReason === "permission") return "等待授权";
  switch (agent.status) {
    case "initializing":
      return "启动中";
    case "running":
      return "执行中";
    case "idle":
      return "空闲";
    case "closed":
      return "已关闭";
    default:
      return agent.status;
  }
}

function TaskCard({
  styles,
  item,
  agentId,
  selected,
  writable,
  showWorkspace,
  longTask,
  onOpen,
  openWorkspace,
  onDetail,
}: {
  styles: Styles;
  item: Placed<Assignment>;
  agentId: string;
  selected: Placed<Space> | null;
  writable: boolean;
  showWorkspace: boolean;
  longTask: boolean;
  onOpen: (agentId: string) => void;
  openWorkspace?: (input: { workspaceId: string }) => void;
  onDetail: (item: Placed<Assignment>) => void;
}) {
  const agent = useAgent(item.agentId ?? "");
  const agentState = agent ? agentStatusLabel(agent) : null;
  const failed = item.status === "failed" || item.status === "canceled";
  const agentError = agent?.status === "error" && !item.error;
  const restingTone =
    item.status === "needs_summary" ? styles.taskWarning.color : styles.activeNavText.color;
  const tone = failed ? styles.taskDanger.color : restingTone;
  return (
    <View style={styles.gridCard}>
      <ActionFor accessibilityLabel={`查看任务详情 ${item.title}`} value={item} onSelect={onDetail}>
        <View style={styles.cardHeading}>
          <OrbitEmblem name="tasks" color={tone} />
          <View style={styles.cardCopy}>
            <Text style={styles.title}>{item.title}</Text>
            <Text style={styles.meta}>
              {showWorkspace ? `${item.workspaceName} · ` : ""}
              {roles.find((entry) => entry.id === item.role)?.label} · {taskStatus[item.status]}
              {item.attempt ? ` · 第 ${item.attempt + 1} 次尝试` : ""}
              {item.model ? ` · ${item.model}` : ""}
            </Text>
          </View>
        </View>
        {longTask ? <Text style={styles.meta}>长任务线</Text> : null}
        {agentState ? <Text style={styles.meta}>子代理：{agentState}</Text> : null}
        {item.error ? <Text style={styles.error}>{item.error}</Text> : null}
        {agentError ? <Text style={styles.error}>子代理执行异常。</Text> : null}
        {item.status === "needs_summary" ? (
          <Text style={styles.meta}>尚未收到总结。打开任务请子代理补交，或由主管核实后登记。</Text>
        ) : null}
        {item.summary ? <Text style={styles.body}>{item.summary}</Text> : null}
      </ActionFor>
      {item.workflow ? (
        <WorkflowProgress styles={styles} item={item} openWorkspace={openWorkspace} />
      ) : null}
      <TaskActions
        styles={styles}
        item={item}
        agentId={agentId}
        selected={selected}
        writable={writable}
        longTask={longTask}
        failed={failed}
        onOpen={onOpen}
      />
    </View>
  );
}

function WorkflowProgress({
  styles,
  item,
  openWorkspace,
}: {
  styles: Styles;
  item: Placed<Assignment>;
  openWorkspace?: (input: { workspaceId: string }) => void;
}) {
  const layout = useWorkspaceLayout(item.workspaceId);
  const [error, setError] = useState("");
  const open = useCallback(() => {
    if (!item.agentId) return;
    try {
      layout.open({
        panelId: "agent-orchestration/orchestration",
        params: { agentId: item.agentId },
      });
      openWorkspace?.({ workspaceId: item.workspaceId });
      setError("");
    } catch (reason) {
      setError(`编排面板不可用。请检查编排插件。 ${problem(reason)}`);
    }
  }, [layout, item.agentId, item.workspaceId, openWorkspace]);
  const labels = {
    planning: "正在准备",
    approval: "等待审批",
    running: "执行中",
    done: "已完成",
    failed: "失败",
    canceled: "已取消",
  };
  const stage = item.workflow?.stage;
  return (
    <>
      <Text style={styles.meta}>固定工作流 · {stage ? labels[stage] : "等待编排插件接收"}</Text>
      {item.agentId && (!stage || item.workflow?.runId) ? (
        <Pressable accessibilityRole="button" onPress={open} style={styles.secondary}>
          <Text style={styles.secondaryText}>
            {stage === "approval" ? "打开工作流审批" : "查看编排"}
          </Text>
        </Pressable>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </>
  );
}

function TaskDetail({
  styles,
  item,
  onClose,
}: {
  styles: Styles;
  item: Placed<Assignment> | undefined;
  onClose: () => void;
}) {
  if (!item) return null;
  return (
    <Modal title={item.title} open onOpenChange={onClose}>
      <Modal.Content>
        <Text style={styles.meta}>
          {taskStatus[item.status]} · {item.workspaceName}
        </Text>
        <Text accessibilityRole="header" style={styles.title}>
          任务说明
        </Text>
        <Text selectable style={styles.body}>
          {item.brief}
        </Text>
        {item.summary ? (
          <>
            <Text accessibilityRole="header" style={styles.title}>
              任务总结
            </Text>
            <Text selectable style={styles.body}>
              {item.summary}
            </Text>
          </>
        ) : null}
        {item.error ? (
          <Text selectable style={styles.error}>
            {item.error}
          </Text>
        ) : null}
        <Pressable accessibilityRole="button" onPress={onClose} style={styles.secondary}>
          <Text style={styles.secondaryText}>关闭任务详情</Text>
        </Pressable>
      </Modal.Content>
    </Modal>
  );
}

function TaskActions({
  styles,
  item,
  agentId,
  selected,
  writable,
  longTask,
  failed,
  onOpen,
}: {
  styles: Styles;
  item: Placed<Assignment>;
  agentId: string;
  selected: Placed<Space> | null;
  writable: boolean;
  longTask: boolean;
  failed: boolean;
  onOpen: (agentId: string) => void;
}) {
  const remove = useRpc(deleteAssignment);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const deletion = useMutation({
    mutationFn: () => remove({ workspaceId: item.workspaceId, agentId, assignmentId: item.id }),
    onSuccess: () => setConfirmDelete(false),
  });
  const openDelete = useCallback(() => setConfirmDelete(true), []);
  const confirm = useCallback(() => deletion.mutate(), [deletion]);
  const closeDelete = useCallback(() => {
    if (!deletion.isPending) {
      setConfirmDelete(false);
      deletion.reset();
    }
  }, [deletion]);
  const setLongTaskRpc = useRpc(setLongTask);
  const retryRpc = useRpc(retryAssignment);
  const [error, setError] = useState("");
  const longTaskMutation = useMutation({
    mutationFn: (assignmentId: string | null) =>
      setLongTaskRpc({
        workspaceId: item.workspaceId,
        spaceId: item.spaceId,
        assignmentId,
      }),
    onSuccess: () => setError(""),
    onError: (reason) => setError(problem(reason)),
  });
  const retryMutation = useMutation({
    mutationFn: () =>
      retryRpc({
        workspaceId: item.workspaceId,
        agentId,
        assignmentId: item.id,
      }),
    onSuccess: () => setError(""),
    onError: (reason) => setError(problem(reason)),
  });
  const canLongTask = Boolean(selected && selected.id === item.spaceId && writable);
  const canRetry = writable && failed;
  const toggleLongTask = useCallback(
    () => longTaskMutation.mutate(longTask ? null : item.id),
    [longTaskMutation, longTask, item.id],
  );
  const retry = useCallback(() => retryMutation.mutate(), [retryMutation]);
  let longTaskLabel = longTask ? "取消长任务线" : "设为长任务线";
  if (longTaskMutation.isPending) longTaskLabel = "更新中…";
  return (
    <>
      {canLongTask ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            longTask ? `取消长任务线 ${item.title}` : `设为长任务线 ${item.title}`
          }
          disabled={longTaskMutation.isPending}
          onPress={toggleLongTask}
          style={styles.secondary}
        >
          <Text style={styles.secondaryText}>{longTaskLabel}</Text>
        </Pressable>
      ) : null}
      {failed && !item.workflow ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`重试任务 ${item.title}`}
          disabled={!canRetry || retryMutation.isPending}
          onPress={retry}
          style={styles.secondary}
        >
          <Text style={styles.secondaryText}>{retryMutation.isPending ? "重试中…" : "重试"}</Text>
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`删除任务 ${item.title}`}
        onPress={openDelete}
        style={styles.secondary}
      >
        <Text style={styles.secondaryText}>删除任务</Text>
      </Pressable>
      {confirmDelete ? (
        <Modal title={`删除任务「${item.title}」？`} open onOpenChange={closeDelete}>
          <Modal.Content>
            <Text style={styles.body}>将移除该任务及其交付物索引。项目文件和会话会保留。</Text>
            {deletion.error ? <Text style={styles.error}>{problem(deletion.error)}</Text> : null}
            <Pressable
              accessibilityRole="button"
              disabled={deletion.isPending}
              onPress={closeDelete}
              style={styles.secondary}
            >
              <Text style={styles.secondaryText}>取消</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={deletion.isPending}
              onPress={confirm}
              style={styles.secondary}
            >
              <Text style={styles.secondaryText}>
                {deletion.isPending ? "删除中…" : "确认删除"}
              </Text>
            </Pressable>
          </Modal.Content>
        </Modal>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {item.agentId && !item.workflow ? (
        <ActionFor
          accessibilityLabel={`打开任务 ${item.title}`}
          value={item.agentId}
          onSelect={onOpen}
          style={styles.secondary}
        >
          <Text style={styles.secondaryText}>打开任务</Text>
        </ActionFor>
      ) : null}
    </>
  );
}

function Library({
  styles,
  files,
  assignments,
  here,
  canOpenElsewhere,
  onOpen,
  onAgent,
}: {
  styles: Styles;
  files: Placed<Deliverable>[];
  assignments: Assignment[];
  here: string;
  canOpenElsewhere: boolean;
  onOpen: (file: Placed<Deliverable>) => void;
  onAgent: (agentId: string) => void;
}) {
  if (files.length === 0) return <Text style={styles.meta}>还没有交付物。</Text>;
  return (
    <View style={styles.grid}>
      {files.map((file) => {
        const task = assignments.find((item) => item.id === file.assignmentId);
        const local = file.workspaceId === here;
        return (
          <View key={file.id} style={styles.gridCard}>
            <OrbitEmblem name="file" color={styles.activeNavText.color} />
            {local || canOpenElsewhere ? (
              <ActionFor
                accessibilityLabel={
                  local ? `打开 ${file.path}` : `打开工作区 ${file.workspaceName}`
                }
                value={file}
                onSelect={onOpen}
              >
                <Text style={styles.title}>{file.path}</Text>
              </ActionFor>
            ) : (
              <Text style={styles.title}>{file.path}</Text>
            )}
            <Text style={styles.meta}>
              {file.workspaceName} · {stamp(file.createdAt)}
              {local ? "" : " · 打开所在工作区后再看文件"}
            </Text>
            {task?.agentId ? (
              <ActionFor
                accessibilityLabel="打开产出这个文件的任务"
                value={task.agentId}
                onSelect={onAgent}
                style={styles.secondary}
              >
                <Text style={styles.secondaryText}>打开产出会话</Text>
              </ActionFor>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function WorkflowBinding({
  styles,
  space,
  agentId,
  writable,
}: {
  styles: Styles;
  space: Placed<Space>;
  agentId: string;
  writable: boolean;
}) {
  const bind = useRpc(bindWorkflow);
  const [draft, setDraft] = useState<string | null>(null);
  const mutation = useMutation({
    mutationFn: (path: string | null) =>
      bind({ workspaceId: space.workspaceId, spaceId: space.id, agentId, path }),
    onSuccess: () => setDraft(null),
  });
  const path = draft ?? space.workflow?.path ?? "";
  const save = useCallback(() => mutation.mutate(path.trim() || null), [mutation, path]);
  return (
    <View style={styles.card}>
      <Text style={styles.title}>固定工作流</Text>
      {writable ? (
        <>
          <Field styles={styles} label="事项工作区内的 .py 路径" value={path} onChange={setDraft} />
          <Pressable
            accessibilityRole="button"
            disabled={mutation.isPending || draft === null}
            onPress={save}
            style={styles.secondary}
          >
            <Text style={styles.secondaryText}>
              {mutation.isPending ? "保存中…" : "保存工作流绑定"}
            </Text>
          </Pressable>
        </>
      ) : (
        <Text style={styles.meta}>{space.workflow?.path ?? "未绑定"}</Text>
      )}
      {mutation.error ? <Text style={styles.error}>{problem(mutation.error)}</Text> : null}
    </View>
  );
}

function BriefRefreshStatus({
  styles,
  space,
  writable,
}: {
  styles: Styles;
  space: Placed<Space>;
  writable: boolean;
}) {
  const retryRefresh = useRpc(retryBriefRefresh);
  const retry = useMutation({
    mutationFn: () => retryRefresh({ workspaceId: space.workspaceId, spaceId: space.id }),
  });
  const refresh = space.briefRefresh;
  const labels = {
    queued: "等待主管更新",
    running: "主管正在重写",
    saved: "已更新",
    failed: "更新失败",
  };
  const runRetry = useCallback(() => retry.mutate(), [retry]);
  return (
    <>
      <Text style={styles.meta}>
        {refresh
          ? `${labels[refresh.state]} · 触发于 ${stamp(refresh.triggeredAt)}`
          : "尚未触发自动更新"}
      </Text>
      {refresh?.updatedAt ? (
        <Text style={styles.meta}>上次自动更新 {stamp(refresh.updatedAt)}</Text>
      ) : null}
      {refresh?.error ? <Text style={styles.error}>{refresh.error}</Text> : null}
      {refresh?.state === "failed" && writable ? (
        <Pressable
          accessibilityRole="button"
          onPress={runRetry}
          disabled={retry.isPending}
          style={styles.secondary}
        >
          <Text style={styles.secondaryText}>{retry.isPending ? "正在重试…" : "重试更新简报"}</Text>
        </Pressable>
      ) : null}
      {retry.error ? <Text style={styles.error}>{problem(retry.error)}</Text> : null}
    </>
  );
}

function Brief({
  styles,
  space,
  writable,
  editing,
  pending,
  onEdit,
  onChange,
  onSave,
  onCancel,
}: {
  styles: Styles;
  space: Placed<Space>;
  writable: boolean;
} & ReturnType<typeof useBriefDrafts>) {
  const conflicted = editing?.conflict !== undefined;
  const saveLabel = conflicted ? "保存合并后的简报" : "保存简报";
  const cancelLabel = conflicted ? "放弃草稿，使用最新版本" : "取消编辑简报";
  return (
    <View style={styles.card}>
      <Text style={styles.title}>简报</Text>
      <BriefRefreshStatus styles={styles} space={space} writable={writable} />
      {space.projects.length ? <Text style={styles.meta}>{space.projects.join(" · ")}</Text> : null}
      {editing ? (
        <View>
          {conflicted ? (
            <View style={styles.conflict}>
              <Text style={styles.title}>简报已更新 · v{editing.revision}</Text>
              <Text style={styles.meta}>
                你的草稿已保留。请对照下方版本，在编辑框里合并后保存。
              </Text>
              <Text selectable style={styles.body}>
                {editing.conflict || "（最新版本为空）"}
              </Text>
            </View>
          ) : null}
          {editing.error ? <Text style={styles.error}>{editing.error}</Text> : null}
          <TextInput
            editable={!pending && writable}
            accessibilityLabel="事项简报"
            multiline
            value={editing.text}
            onChangeText={onChange}
            placeholder="这段事项要记住的约束、决定和死路"
            placeholderTextColor={styles.placeholder.color}
            style={styles.input}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={saveLabel}
            disabled={pending || !writable}
            onPress={onSave}
            style={styles.primary}
          >
            <Text style={styles.primaryText}>{pending ? "保存中…" : saveLabel}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={cancelLabel}
            disabled={pending}
            onPress={onCancel}
            style={styles.secondary}
          >
            <Text style={styles.secondaryText}>{conflicted ? cancelLabel : "取消"}</Text>
          </Pressable>
        </View>
      ) : (
        <View>
          <Text style={styles.body}>{space.context || "还没有简报。"}</Text>
          {writable ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="编辑简报"
              onPress={onEdit}
              style={styles.secondary}
            >
              <Text style={styles.secondaryText}>编辑简报</Text>
            </Pressable>
          ) : null}
        </View>
      )}
    </View>
  );
}

function Field({
  styles,
  label,
  value,
  onChange,
  multiline,
  disabled,
  maxLength,
}: {
  styles: Styles;
  label: string;
  value: string;
  onChange: (value: string) => void;
  multiline?: boolean;
  disabled?: boolean;
  maxLength?: number;
}) {
  return (
    <View>
      <Text style={styles.meta}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        editable={!disabled}
        maxLength={maxLength}
        multiline={multiline}
        onChangeText={onChange}
        placeholderTextColor={styles.placeholder.color}
        style={styles.input}
      />
    </View>
  );
}

function stamp(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

type Styles = ReturnType<typeof createStyles>;

function createStyles(colors: Colors, compact: boolean) {
  const pad = compact ? 12 : 20;
  const foreground = colors.foreground.match(/^#([\da-f]{6})$/i)?.[1];
  const dark = foreground
    ? Number.parseInt(foreground.slice(0, 2), 16) +
        Number.parseInt(foreground.slice(2, 4), 16) +
        Number.parseInt(foreground.slice(4), 16) >
      382
    : false;
  const surface = dark ? "#0b1421" : "#f2f7fb";
  const panel = dark ? "#121e2d" : "#fcfdff";
  const border = dark ? "#263952" : "#ccddeb";
  const active = dark ? "#56def8" : "#006d9d";
  const primary = {
    alignSelf: "flex-start" as const,
    marginTop: 4,
    marginBottom: 8,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
    backgroundColor: dark ? "#53dff7" : "#006fa7",
  };
  const navItem = {
    minHeight: 44,
    gap: 4,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    flexDirection: "row" as const,
    borderBottomWidth: 2,
    borderColor: "transparent",
  };
  const card = {
    marginBottom: 8,
    padding: pad,
    borderRadius: 12,
    backgroundColor: panel,
    borderWidth: 1,
    borderColor: border,
  };
  const cardSelected = {
    marginBottom: 8,
    padding: pad,
    borderRadius: 8,
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.accent,
  };
  const title = {
    color: colors.foreground,
    fontSize: compact ? 15 : 16,
    fontWeight: "600" as const,
    marginBottom: 4,
  };
  const gridWidth = compact ? ("100%" as const) : ("49%" as const);
  return {
    screen: { flex: 1, minHeight: 0, backgroundColor: surface },
    header: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 9,
      paddingHorizontal: pad,
      paddingVertical: 12,
    },
    logo: {
      width: 36,
      height: 36,
      borderRadius: 9,
      borderWidth: 1,
      borderColor: "#3985a6",
      backgroundColor: "#112e4b",
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    brand: { fontSize: compact ? 19 : 22, fontWeight: "700" as const, color: colors.foreground },
    headerContext: { flex: 1, color: colors.foregroundMuted, fontSize: 12 },
    dispatch: {
      ...primary,
      marginTop: 0,
      marginBottom: 0,
      marginLeft: "auto" as const,
      alignSelf: "center" as const,
    },
    navigation: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: compact ? ("space-between" as const) : ("flex-start" as const),
      gap: compact ? 2 : 20,
      paddingHorizontal: pad,
      borderBottomWidth: 1,
      borderColor: border,
    },
    navItem,
    navSelected: { ...navItem, borderColor: active },
    navText: { color: colors.foregroundMuted, fontSize: 13 },
    activeNavText: { color: active, fontSize: 13, fontWeight: "600" as const },
    grid: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      gap: 8,
      alignItems: "flex-start" as const,
    },
    gridCard: { ...card, width: gridWidth, minWidth: 0 },
    gridSelected: { ...cardSelected, width: gridWidth, minWidth: 0 },
    cardTitle: { ...title, flex: 1, minWidth: 0 },
    cardHeading: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 10,
      marginBottom: 6,
    },
    cardCopy: { flex: 1, minWidth: 0 },
    taskGroup: { marginTop: 12 },
    count: {
      color: colors.foregroundMuted,
      fontSize: 12,
      backgroundColor: colors.surface2,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 4,
    },
    taskDanger: { color: dark ? "#ff8994" : "#b6333c" },
    taskWarning: { color: dark ? "#ffbc60" : "#955200" },
    content: { padding: pad, paddingTop: 0 },
    dispatchScroll: {
      flexGrow: 0,
      ...Platform.select({ web: { overscrollBehaviorY: "contain" } }),
    },
    workspaceBar: { flexGrow: 0, flexShrink: 0, paddingHorizontal: pad, gap: 4 },
    workspaceList: { maxHeight: 84 },
    workspaceChoice: { maxWidth: "100%" as const, flexShrink: 1, marginRight: 0 },
    workspaceChoiceLabel: { flexDirection: "row" as const, alignItems: "center" as const },
    workspaceChoiceName: { flexShrink: 1, minWidth: 0 },
    workspaceSearch: { color: colors.foreground, minWidth: 100, flex: 1, padding: 4 },
    createActions: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
    tabs: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      gap: 4,
      padding: pad,
      paddingBottom: 8,
    },
    tab: {
      marginRight: 8,
      paddingVertical: 6,
      paddingHorizontal: 10,
      borderRadius: 8,
      backgroundColor: colors.surface1,
    },
    tabSelected: {
      marginRight: 8,
      paddingVertical: 6,
      paddingHorizontal: 10,
      borderRadius: 8,
      backgroundColor: colors.accent,
    },
    tabText: { color: colors.foreground, fontSize: 13 },
    tabSelectedText: { color: colors.accentForeground, fontSize: 13 },
    card,
    cardSelected,
    title,
    body: { color: colors.foreground, fontSize: 14, marginBottom: 4 },
    meta: { color: colors.foregroundMuted, fontSize: 12, marginBottom: 6 },
    error: { color: colors.statusDanger, fontSize: 13, marginHorizontal: pad, marginBottom: 8 },
    banner: {
      marginHorizontal: pad,
      marginBottom: 8,
      padding: pad,
      borderRadius: 8,
      backgroundColor: colors.surface2,
    },
    bannerText: { color: colors.foreground, fontSize: 14 },
    conflict: {
      padding: pad,
      backgroundColor: colors.surface2,
      borderLeftWidth: 3,
      borderLeftColor: colors.accent,
      marginBottom: 8,
    },
    input: {
      color: colors.foreground,
      backgroundColor: colors.surface2,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 8,
      padding: 8,
      marginBottom: 8,
      minHeight: 40,
    },
    placeholder: { color: colors.foregroundMuted },
    primary,
    primaryDisabled: { ...primary, opacity: 0.5 },
    primaryText: { color: dark ? "#04213a" : "#ffffff", fontSize: 14, fontWeight: "600" as const },
    secondary: {
      alignSelf: "flex-start" as const,
      marginTop: 4,
      marginBottom: 8,
      paddingVertical: 8,
      paddingHorizontal: 12,
      borderRadius: 8,
      backgroundColor: colors.surface2,
    },
    secondaryText: { color: colors.foreground, fontSize: 14 },
  };
}
