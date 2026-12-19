import { useMutation } from "@tanstack/react-query";
import {
  useAgent,
  useRpc,
  useSubscription,
  useWorkspaceLayout,
  type PluginAgentPanelProps,
} from "@getpaseo/plugin/client";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { useFormDraft } from "./form-drafts.js";
import { useBriefDrafts } from "./brief-drafts.js";
import { taskStatus } from "./segment.js";
import {
  applyBunnyEvent,
  isBunnyChild,
  cleanupAssignments,
  createAssignment,
  createSpace,
  createWorkspace,
  enableBunny,
  newSegment,
  retryAssignment,
  setLongTask,
  updateSpace,
  watchBunny,
  type FleetWorkspace,
  type CreatedWorkspace,
  type Assignment,
  type Deliverable,
  type FleetView,
  type Role,
  type Space,
} from "../shared/contracts.js";

interface BunnyParams {
  view?: "spaces" | "tasks" | "library";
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
const blankTask: { title: string; brief: string; role: Role } = {
  title: "",
  brief: "",
  role: "worker",
};

const views: { id: ViewName; label: string }[] = [
  { id: "spaces", label: "事项" },
  { id: "tasks", label: "任务" },
  { id: "library", label: "交付物" },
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
  const [filter, setFilter] = useState("all");
  const [needsReopen, setNeedsReopen] = useState(params.notice === "reopen");
  const { snapshot, stopped, live, reconnect, setCreated, notice, failure } = useBunnyFleet();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const enable = useRpc(enableBunny);
  const startSegment = useRpc(newSegment);
  const compact = layout.compact;
  const styles = useMemo(() => createStyles(theme.colors, compact), [theme, compact]);

  useEffect(() => {
    if (params.view) setView(params.view);
    setNeedsReopen(params.notice === "reopen");
  }, [params.view, params.notice, revision]);
  const workspaces = useMemo(() => {
    const list = snapshot?.workspaces ?? [];
    const current = list.find((item) => item.id === workspaceId);
    const rest = list.filter((item) => item.id !== workspaceId);
    return current ? [current, ...rest] : list;
  }, [snapshot, workspaceId]);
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

  return (
    <View style={styles.screen}>
      <ScrollView
        horizontal
        style={styles.workspaceBar}
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.tabs}
      >
        <Choice
          styles={styles}
          value="all"
          label="全部"
          accessibilityLabel="全部工作区"
          current={filter}
          onSelect={filterWorkspace}
        />
        {workspaces.map((workspace) => (
          <Choice
            key={workspace.id}
            styles={styles}
            value={workspace.id}
            current={filter}
            label={workspace.id === workspaceId ? `${workspace.name} · 当前` : workspace.name}
            accessibilityLabel={workspace.name}
            onSelect={filterWorkspace}
          />
        ))}
      </ScrollView>
      <View style={styles.tabs}>
        {views.map((item) => (
          <Choice
            key={item.id}
            styles={styles}
            value={item.id}
            current={view}
            label={item.label}
            onSelect={setView}
          />
        ))}
      </View>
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
      <ScrollView contentContainerStyle={styles.content}>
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
            view={view}
            filter={filter}
            selection={selection}
            onWorkspaceCreated={onWorkspaceCreated}
            setSelectedId={setSelectedId}
            openAgent={openAgent}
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

function PanelContent({
  agentId,
  setModified,
  child,
  live,
  workspaceId,
  workspaces,
  styles,
  view,
  filter,
  selection,
  onWorkspaceCreated,
  setSelectedId,
  openAgent,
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
  view: ViewName;
  filter: string;
  selection: ReturnType<typeof useSelection>;
  onWorkspaceCreated: OnWorkspaceCreated;
  setSelectedId: React.Dispatch<React.SetStateAction<string | null>>;
  openAgent: (agentId: string) => void;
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
  const addAssignment = useRpc(createAssignment);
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
  const task = useFormDraft(selected?.id ?? "", blankTask, (values) => {
    if (!selected) throw new Error("先选择一个事项。");
    return addAssignment({
      workspaceId: selected.workspaceId,
      spaceId: selected.id,
      agentId,
      ...values,
    });
  });
  const modified = [drafts, newSpace, workspace, task, newTarget].some((draft) => draft.modified);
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
  const setRole = useCallback((role: Role) => task.edit({ role }), [task]);
  return (
    <>
      {error ? <Text style={styles.error}>{error}</Text> : null}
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
          tasks={tasks}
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
          pending={task.pending}
          onTitle={setTitle}
          onBrief={setBrief}
          onRole={setRole}
          onCreate={submitAssignment}
          onOpen={openAgent}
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
      {selected && view === "spaces" ? (
        <>
          {writable ? <SpaceStatus key={selected.id} space={selected} styles={styles} /> : null}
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
  style,
}: {
  value: T;
  onSelect: (value: T) => void;
  selected?: boolean;
  children: ReactNode;
  accessibilityLabel: string;
  style?: Styles["secondary"] | Styles["card"] | Styles["tab"];
}) {
  const press = useCallback(() => onSelect(value), [onSelect, value]);
  const state = useMemo(() => (selected === undefined ? undefined : { selected }), [selected]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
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
  onSelect,
}: {
  styles: Styles;
  value: T;
  current: T;
  label: string;
  accessibilityLabel?: string;
  onSelect: (value: T) => void;
}) {
  const selected = value === current;
  return (
    <ActionFor
      value={value}
      selected={selected}
      onSelect={onSelect}
      accessibilityLabel={accessibilityLabel ?? label}
      style={selected ? styles.tabSelected : styles.tab}
    >
      <Text style={selected ? styles.tabSelectedText : styles.tabText}>{label}</Text>
    </ActionFor>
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
      {spaces.length === 0 ? (
        <Text style={styles.meta}>还没有事项。一个事项比单次任务活得更久。</Text>
      ) : null}
      {spaces.map((item) => (
        <ActionFor
          key={item.id}
          accessibilityLabel={item.name}
          selected={item.id === selectedId}
          value={item.id}
          onSelect={onSelect}
          style={item.id === selectedId ? styles.cardSelected : styles.card}
        >
          <Text style={styles.title}>{item.name}</Text>
          <Text style={styles.body}>{item.goal}</Text>
          <Text style={styles.meta}>
            {showWorkspace ? `${item.workspaceName} · ` : ""}
            {item.status === "done" ? "已完成" : "进行中"} · 简报 v{item.revision}
          </Text>
        </ActionFor>
      ))}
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

function Tasks({
  styles,
  child,
  agentId,
  cleanupTarget,
  longTaskIds,
  tasks,
  writable,
  selected,
  showWorkspace,
  title,
  brief,
  role,
  pending,
  onTitle,
  onBrief,
  onRole,
  onCreate,
  onOpen,
}: {
  styles: Styles;
  tasks: Placed<Assignment>[];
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
  pending: boolean;
  onTitle: (value: string) => void;
  onBrief: (value: string) => void;
  onRole: (value: Role) => void;
  onCreate: () => void;
  onOpen: (agentId: string) => void;
}) {
  const [showOld, setShowOld] = useState(false);
  const [cleanupError, setCleanupError] = useState("");
  const cleanup = useRpc(cleanupAssignments);
  const cleanupMutation = useMutation({
    mutationFn: (target: { workspaceId: string; spaceId?: string }) =>
      cleanup({ ...target, agentId }),
    onSuccess: () => setCleanupError(""),
    onError: (reason) => setCleanupError(problem(reason)),
  });
  useEffect(() => {
    setShowOld(false);
    setCleanupError("");
  }, [selected?.id, selected?.workspaceId]);
  const longTasks = new Set(longTaskIds);
  const staleBefore = Date.now() - DAY_MS;
  const isStale = (item: Assignment) =>
    !longTasks.has(item.id) && Date.parse(item.createdAt) < staleBefore;
  const currentTasks = tasks.filter((item) => !isStale(item));
  const oldTasks = tasks.filter((item) => isStale(item));
  const runCleanup = useCallback(() => {
    if (cleanupTarget) cleanupMutation.mutate(cleanupTarget);
  }, [cleanupMutation, cleanupTarget]);
  const toggleOld = useCallback(() => setShowOld((value) => !value), []);
  const renderTask = (item: Placed<Assignment>) => (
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
    />
  );
  return (
    <View>
      {selected && writable ? (
        <View style={styles.card}>
          <Text style={styles.meta}>
            派到「{selected.name}」· {selected.workspaceName}
            。探查和核验只读，实现沿用主管或事项上的模型。任务在这个事项所在的工作区里跑。
          </Text>
          <Field styles={styles} label="标题" value={title} onChange={onTitle} />
          <Field styles={styles} label="说明" value={brief} onChange={onBrief} multiline />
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
      ) : null}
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
      {currentTasks.map(renderTask)}
      {oldTasks.length ? (
        <View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={showOld ? "收起超过一天的任务" : "展开超过一天的任务"}
            onPress={toggleOld}
            style={styles.secondary}
          >
            <Text style={styles.secondaryText}>
              {showOld
                ? `收起超过一天的任务 (${oldTasks.length})`
                : `展开超过一天的任务 (${oldTasks.length})`}
            </Text>
          </Pressable>
          {showOld ? oldTasks.map(renderTask) : null}
        </View>
      ) : null}
    </View>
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
}: {
  styles: Styles;
  item: Placed<Assignment>;
  agentId: string;
  selected: Placed<Space> | null;
  writable: boolean;
  showWorkspace: boolean;
  longTask: boolean;
  onOpen: (agentId: string) => void;
}) {
  const agent = useAgent(item.agentId ?? "");
  const agentState = agent ? agentStatusLabel(agent) : null;
  const failed = item.status === "failed" || item.status === "canceled";
  const agentError = agent?.status === "error" && !item.error;
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{item.title}</Text>
      <Text style={styles.meta}>
        {showWorkspace ? `${item.workspaceName} · ` : ""}
        {roles.find((entry) => entry.id === item.role)?.label} · {taskStatus[item.status]}
        {item.attempt ? ` · 第 ${item.attempt + 1} 次尝试` : ""}
        {item.model ? ` · ${item.model}` : ""}
      </Text>
      {longTask ? <Text style={styles.meta}>长任务线</Text> : null}
      {agentState ? <Text style={styles.meta}>子代理：{agentState}</Text> : null}
      {item.error ? <Text style={styles.error}>{item.error}</Text> : null}
      {agentError ? <Text style={styles.error}>子代理执行异常。</Text> : null}
      {item.status === "needs_summary" ? (
        <Text style={styles.meta}>尚未收到总结。打开任务请子代理补交，或由主管核实后登记。</Text>
      ) : null}
      {item.summary ? <Text style={styles.body}>{item.summary}</Text> : null}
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
      {failed ? (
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
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {item.agentId ? (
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
  if (files.length === 0)
    return (
      <Text style={styles.meta}>
        还没有交付物。任务用 bunny_assignment_summary 登记路径后会出现在这里。
      </Text>
    );
  return (
    <View>
      {files.map((file) => {
        const task = assignments.find((item) => item.id === file.assignmentId);
        const local = file.workspaceId === here;
        return (
          <View key={file.id} style={styles.card}>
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
  space: Space;
  writable: boolean;
} & ReturnType<typeof useBriefDrafts>) {
  const conflicted = editing?.conflict !== undefined;
  const saveLabel = conflicted ? "保存合并后的简报" : "保存简报";
  const cancelLabel = conflicted ? "放弃草稿，使用最新版本" : "取消编辑简报";
  return (
    <View style={styles.card}>
      <Text style={styles.title}>简报</Text>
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
  const pad = compact ? 12 : 16;
  const primary = {
    alignSelf: "flex-start" as const,
    marginTop: 4,
    marginBottom: 8,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
    backgroundColor: colors.accent,
  };
  return {
    screen: { flex: 1, backgroundColor: colors.surface0 },
    content: { padding: pad, paddingTop: 0 },
    workspaceBar: { flexGrow: 0, flexShrink: 0 },
    createActions: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
    tabs: { flexDirection: "row" as const, padding: pad, paddingBottom: 8 },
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
    card: {
      marginBottom: 8,
      padding: pad,
      borderRadius: 8,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
    },
    cardSelected: {
      marginBottom: 8,
      padding: pad,
      borderRadius: 8,
      backgroundColor: colors.surface2,
      borderWidth: 1,
      borderColor: colors.accent,
    },
    title: { color: colors.foreground, fontSize: compact ? 15 : 16, marginBottom: 4 },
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
    primaryText: { color: colors.accentForeground, fontSize: 14 },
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
