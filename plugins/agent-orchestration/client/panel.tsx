import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useRpc, useSubscription, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { approve, cancel, observeRun, save, sendPost, type Run } from "../shared/contracts.js";
import { BoardGraph } from "./board-graph.js";

const statuses: Record<Run["status"], string> = {
  planning: "Planning",
  approval: "Ready to review",
  running: "Running",
  done: "Completed",
  failed: "Failed",
  canceled: "Stopped",
};
const memberStatuses = {
  waiting: "Waiting",
  retired: "Retired",
  starting: "Starting",
  running: "Working",
  permission: "Needs approval",
  done: "Done",
  failed: "Failed",
  canceled: "Stopped",
};

type Styles = ReturnType<typeof createStyles>;
type Navigation = PluginAgentPanelProps["navigation"];

interface ActionProps {
  styles: Styles;
  label: string;
  onPress: (value?: string) => void;
  value?: string;
  primary?: boolean;
  disabled?: boolean;
}

function Action({ styles, label, onPress, value, primary, disabled }: ActionProps) {
  const press = useCallback(() => onPress(value), [onPress, value]);
  const style = useMemo(
    () => [primary ? styles.primaryButton : styles.button, disabled && styles.disabled],
    [styles, primary, disabled],
  );
  return (
    <Pressable accessibilityRole="button" disabled={disabled} onPress={press} style={style}>
      <Text style={primary ? styles.primaryText : styles.text}>{label}</Text>
    </Pressable>
  );
}

export function OrchestrationPanel(props: PluginAgentPanelProps) {
  return <RunPanel key={props.params.agentId} {...props} />;
}

function RunPanel({
  params: { agentId },
  theme: { colors },
  layout,
  navigation,
}: PluginAgentPanelProps) {
  const [run, setRun] = useState<Run | null>(null);
  const subscription = useSubscription(observeRun, { agentId }, (event) => setRun(event.run));
  const styles = useMemo(() => createStyles(colors, layout.compact), [colors, layout.compact]);
  const live = subscription.status === "live";

  return (
    <ScrollView
      style={styles.surface}
      contentContainerStyle={styles.wrapper}
      keyboardShouldPersistTaps="handled"
    >
      {subscription.status === "error" && (
        <Text accessibilityRole="alert" style={styles.danger}>
          {subscription.error.message}
        </Text>
      )}
      {run ? (
        <RunDetails
          key={run.id}
          agentId={run.coordinator ?? agentId}
          run={run}
          live={live}
          styles={styles}
          navigation={navigation}
        />
      ) : (
        <Text style={styles.muted}>
          {live ? "Start with /swarm or /run-workflow, followed by your task." : "Connecting…"}
        </Text>
      )}
    </ScrollView>
  );
}

interface RunDetailsProps {
  agentId: string;
  run: Run;
  live: boolean;
  styles: Styles;
  navigation: Navigation;
}
function RunDetails({ agentId, run, live, styles, navigation }: RunDetailsProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const approveRun = useRpc(approve);
  const stopRun = useRpc(cancel);
  const [remember, setRemember] = useState<"conversation" | "workspace">();
  const plannerId = run.plannerId;
  const active = ["planning", "approval", "running"].includes(run.status);
  const retryStop = run.status === "canceled" && Boolean(run.error);
  const disabled = busy || !live;

  const act = useCallback(async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, []);

  const chooseApproval = useCallback((value?: string) => {
    setRemember(value === "workspace" || value === "conversation" ? value : undefined);
  }, []);
  const onApprove = useCallback(
    () => void act(() => approveRun({ agentId, runId: run.id, digest: run.digest, remember })),
    [act, approveRun, agentId, run.id, run.digest, remember],
  );
  const onStop = useCallback(
    () => void act(() => stopRun({ agentId, runId: run.id })),
    [act, stopRun, agentId, run.id],
  );
  const openAgent = useCallback(
    (id?: string) => {
      if (id) navigation?.openAgent({ agentId: id });
    },
    [navigation],
  );
  return (
    <>
      <View style={styles.group}>
        <Text style={styles.title}>{run.mode === "swarm" ? "Swarm" : "Dynamic workflow"}</Text>
        <Text selectable style={styles.text}>
          {run.request}
        </Text>
        <Text accessibilityLiveRegion="polite" style={styles.muted}>
          {statuses[run.status]}
        </Text>
        {(error || run.error) && (
          <Text accessibilityRole="alert" style={styles.danger}>
            {error || run.error}
          </Text>
        )}
        {run.script && (
          <ScriptPreview
            agentId={agentId}
            run={run}
            styles={styles}
            disabled={disabled}
            act={act}
            remember={remember}
            chooseApproval={chooseApproval}
          />
        )}
        <View style={styles.row}>
          {run.status === "approval" && (
            <Action
              styles={styles}
              label="Approve and run"
              primary
              disabled={disabled}
              onPress={onApprove}
            />
          )}
          {(active || retryStop) && (
            <Action
              styles={styles}
              label={retryStop ? "Retry stopping" : "Stop run"}
              disabled={disabled}
              onPress={onStop}
            />
          )}
          {plannerId && navigation && (
            <Action styles={styles} label="Open planner" onPress={openAgent} value={plannerId} />
          )}
        </View>
      </View>
      <Stages run={run} styles={styles} openAgent={navigation ? openAgent : undefined} />
      <LiveResults run={run} styles={styles} navigation={navigation} openAgent={openAgent} />
      {run.mode === "swarm" && (run.posts.length > 0 || run.status === "running") && (
        <SwarmBoard agentId={agentId} run={run} styles={styles} disabled={disabled} />
      )}
      {run.mode === "swarm" && run.summary && (
        <Text selectable style={styles.text}>
          {run.summary}
        </Text>
      )}
    </>
  );
}

function ScriptPreview({
  agentId,
  run,
  styles,
  disabled,
  act,
  remember,
  chooseApproval,
}: Pick<RunDetailsProps, "agentId" | "run" | "styles"> & {
  disabled: boolean;
  act: (action: () => Promise<unknown>) => Promise<void>;
  remember?: "conversation" | "workspace";
  chooseApproval: ActionProps["onPress"];
}) {
  const saveRun = useRpc(save);
  const [filename, setFilename] = useState("");
  const [saved, setSaved] = useState("");
  const onSave = useCallback(
    () =>
      void act(async () => {
        if (!run.digest) return;
        await saveRun({ agentId, runId: run.id, digest: run.digest, path: filename.trim() });
        setSaved(filename.trim());
      }),
    [act, agentId, run.id, run.digest, saveRun, filename],
  );
  return (
    <View style={styles.card}>
      <Text style={styles.section}>{run.path ?? "Workflow script"}</Text>
      <Text selectable style={styles.code}>
        {run.script}
      </Text>
      {run.args && (
        <Text selectable style={styles.code}>
          Arguments · {JSON.stringify(run.args)}
        </Text>
      )}
      {run.status === "approval" && (
        <View style={styles.group}>
          <Text style={styles.muted}>Approval for this exact script</Text>
          <View style={styles.row}>
            <Action label="Once" styles={styles} primary={!remember} onPress={chooseApproval} />
            <Action
              label="This conversation"
              styles={styles}
              primary={remember === "conversation"}
              onPress={chooseApproval}
              value="conversation"
            />
            <Action
              label="This workspace"
              styles={styles}
              primary={remember === "workspace"}
              onPress={chooseApproval}
              value="workspace"
            />
          </View>
        </View>
      )}
      <View style={styles.group}>
        <TextInput
          accessibilityLabel="Project script path"
          placeholder="scripts/review.py"
          placeholderTextColor={styles.muted.color}
          value={filename}
          onChangeText={setFilename}
          style={styles.input}
        />
        <View style={styles.row}>
          <Action
            label="Save a copy"
            styles={styles}
            onPress={onSave}
            disabled={disabled || !filename.trim()}
          />
        </View>
        {Boolean(saved) && (
          <Text accessibilityLiveRegion="polite" style={styles.muted}>
            Saved {saved}
          </Text>
        )}
      </View>
    </View>
  );
}

function LiveResults({
  run,
  styles,
  navigation,
  openAgent,
}: Pick<RunDetailsProps, "run" | "styles" | "navigation"> & { openAgent: ActionProps["onPress"] }) {
  return (
    <>
      {" "}
      {run.mode === "workflow" &&
        run.phases &&
        [
          { name: "Workflow", index: -1 },
          ...run.phases.map((name, index) => ({ name, index })),
        ].map(({ name, index }) => {
          const logs = run.logs?.filter((entry) => entry.phase === index) ?? [];
          const turns = run.turns?.filter((entry) => entry.phase === index) ?? [];
          if (index === -1 && !logs.length && !turns.length) return null;
          return (
            <View key={index} style={styles.card}>
              <Text style={styles.section}>{name}</Text>
              {turns.map((turn) => (
                <View key={turn.key} style={styles.entry}>
                  <View style={styles.row}>
                    <Text style={styles.text}>
                      {turn.role} ·{" "}
                      {
                        memberStatuses[
                          run.members.find(
                            (m) => m.agentId === turn.agentId && m.status === "permission",
                          )?.status ?? turn.status
                        ]
                      }
                    </Text>
                    {navigation && turn.agentId && (
                      <Action
                        label="Open"
                        styles={styles}
                        value={turn.agentId}
                        onPress={openAgent}
                      />
                    )}
                  </View>
                  {turn.summary && (
                    <Text selectable style={styles.muted}>
                      {turn.summary}
                    </Text>
                  )}
                </View>
              ))}
              {logs.length > 0 && (
                <Text selectable style={styles.code}>
                  {logs.map((entry) => entry.text).join("\n")}
                </Text>
              )}
            </View>
          );
        })}
      {run.mode === "swarm" && run.coordinator && (
        <View style={styles.card}>
          <Text style={styles.section}>Members</Text>
          <Text style={styles.text}>@coordinator · this conversation</Text>
          {run.members.map((m) => (
            <View key={m.id} style={styles.entry}>
              <View style={styles.row}>
                <Text style={styles.text}>
                  @{m.id} · {memberStatuses[m.status]}
                </Text>
                {navigation && m.agentId && (
                  <Action label="Open" styles={styles} value={m.agentId} onPress={openAgent} />
                )}
              </View>
              <Text selectable style={styles.muted}>
                {[m.kind, m.group, m.provider, m.model, m.directory].filter(Boolean).join(" · ")}
              </Text>
              <Text selectable style={styles.text}>
                {m.brief}
              </Text>
              {m.error && <Text style={styles.danger}>{m.error}</Text>}
            </View>
          ))}
        </View>
      )}
    </>
  );
}

function Stages({
  run,
  styles,
  openAgent,
}: Pick<RunDetailsProps, "run" | "styles"> & { openAgent?: ActionProps["onPress"] }) {
  return run.plan?.phases.map((phase, index) => (
    <View key={phase.name} style={styles.card}>
      <Text style={styles.section}>{phase.name}</Text>
      {phase.tasks?.map((task) => (
        <Text key={task.id} selectable style={styles.muted}>
          {task.id} · {task.prompt}
        </Text>
      ))}
      {phase.each && (
        <Text selectable style={styles.muted}>
          One agent per item from {phase.each.from} · {phase.each.prompt}
        </Text>
      )}
      {run.members
        .filter((member) => member.phase === index)
        .map((member) => {
          const workerId = member.agentId;
          return (
            <View key={member.id} style={styles.entry}>
              <View style={styles.row}>
                <Text style={member.status === "failed" ? styles.danger : styles.text}>
                  {member.id} · {memberStatuses[member.status]}
                </Text>
                {workerId && openAgent && (
                  <Action styles={styles} label="Open" onPress={openAgent} value={workerId} />
                )}
              </View>
              {member.error && (
                <Text selectable style={styles.danger}>
                  {member.error}
                </Text>
              )}
              {member.result && (
                <Text selectable style={styles.muted}>
                  {[
                    member.result.summary,
                    ...(member.result.items ?? []).map((item) => `• ${item}`),
                  ].join("\n")}
                </Text>
              )}
            </View>
          );
        })}
    </View>
  ));
}

interface SwarmBoardProps extends Pick<RunDetailsProps, "agentId" | "run" | "styles"> {
  disabled: boolean;
}
function SwarmBoard({ agentId, run, styles, disabled }: SwarmBoardProps) {
  const [message, setMessage] = useState("");
  const [target, setTarget] = useState<string>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [graph, setGraph] = useState(false);
  const [step, setStep] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const end = run.posts.length;
  const cursor = step ?? end;
  useEffect(() => {
    if (!playing) return;
    if (cursor >= end) {
      setPlaying(false);
      return;
    }
    const next = setTimeout(() => setStep(cursor + 1), 500);
    return () => clearTimeout(next);
  }, [playing, cursor, end]);
  const showPosts = useCallback(() => setGraph(false), []);
  const showGraph = useCallback(() => setGraph(true), []);
  const back = useCallback(() => {
    setPlaying(false);
    setStep(Math.max(0, cursor - 1));
  }, [cursor]);
  const forward = useCallback(() => setStep(Math.min(end, cursor + 1)), [end, cursor]);
  const replay = useCallback(() => {
    if (!playing && cursor === end) setStep(0);
    setPlaying(!playing);
  }, [playing, cursor, end]);
  const live = useCallback(() => {
    setPlaying(false);
    setStep(null);
  }, []);
  const post = useRpc(sendPost);
  const members = run.members.filter(
    (member) =>
      (run.coordinator || member.phase === run.phase) &&
      member.status !== "retired" &&
      member.status !== "failed",
  );
  const targets = [
    ...new Set([
      ...(run.coordinator
        ? ["coordinator", "all", ...members.flatMap((m) => (m.group ? [m.group] : []))]
        : []),
      ...members.map((m) => m.id),
    ]),
  ];
  const selectedTarget = target && targets.includes(target) ? target : undefined;
  const posts = run.posts.slice(0, cursor);

  const send = useCallback(async () => {
    setSending(true);
    setError("");
    try {
      await post({ agentId, runId: run.id, text: message, to: selectedTarget });
      setMessage("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSending(false);
    }
  }, [post, agentId, run.id, message, selectedTarget]);

  const onPost = useCallback(() => void send(), [send]);
  return (
    <View style={styles.card}>
      <Text style={styles.section}>Swarm board</Text>
      {run.coordinator && (
        <View style={styles.group}>
          <View style={styles.row}>
            <Action styles={styles} label="Posts" primary={!graph} onPress={showPosts} />
            <Action styles={styles} label="Graph" primary={graph} onPress={showGraph} />
          </View>
          {graph ? (
            <BoardGraph
              posts={posts}
              color={styles.text.color}
              accent={styles.primaryButton.backgroundColor}
              background={styles.card.backgroundColor}
            />
          ) : (
            <TextInput
              accessibilityLabel="Filter posts"
              placeholder="Filter by member or text"
              value={filter}
              onChangeText={setFilter}
              placeholderTextColor={styles.muted.color}
              style={styles.input}
            />
          )}
          <View style={styles.row}>
            <Action styles={styles} label="Previous" disabled={!cursor} onPress={back} />
            <Action styles={styles} label="Next" disabled={cursor === end} onPress={forward} />
            <Action
              styles={styles}
              label={playing ? "Pause" : "Replay"}
              disabled={!end}
              onPress={replay}
            />
            <Action styles={styles} label="Live" primary={step === null} onPress={live} />
            <Text style={styles.muted}>
              {cursor} / {end}
            </Text>
          </View>
        </View>
      )}
      {!graph &&
        posts
          .filter((p) =>
            [p.from, p.to, ...(p.recipients ?? []), p.text]
              .join(" ")
              .toLowerCase()
              .includes(filter.toLowerCase()),
          )
          .map(({ id, from, to, text }) => (
            <View key={id} style={styles.entry}>
              <Text style={styles.muted}>
                {from}
                {to ? ` → @${to}` : ""}
              </Text>
              <Text selectable style={styles.text}>
                {text}
              </Text>
            </View>
          ))}
      {Boolean(error) && (
        <Text accessibilityRole="alert" style={styles.danger}>
          {error}
        </Text>
      )}
      {run.status === "running" && targets.length > 0 && (
        <>
          <View style={styles.row}>
            <Action
              styles={styles}
              label="Board only"
              onPress={setTarget}
              primary={!selectedTarget}
            />
            {targets.map((id) => (
              <Action
                key={id}
                styles={styles}
                label={`@${id}`}
                onPress={setTarget}
                value={id}
                primary={selectedTarget === id}
              />
            ))}
          </View>
          <TextInput
            accessibilityLabel="Board message"
            placeholder="Write a board message"
            placeholderTextColor={styles.muted.color}
            value={message}
            onChangeText={setMessage}
            multiline
            style={styles.input}
          />
          <View style={styles.row}>
            <Action
              styles={styles}
              label="Post"
              primary
              disabled={disabled || sending || !message.trim()}
              onPress={onPost}
            />
          </View>
        </>
      )}
    </View>
  );
}

function createStyles(colors: PluginAgentPanelProps["theme"]["colors"], compact: boolean) {
  const button = { paddingHorizontal: 10, paddingVertical: 8, borderRadius: 6 };
  return StyleSheet.create({
    surface: { backgroundColor: colors.surface0 },
    wrapper: { gap: 16, padding: compact ? 12 : 20 },
    group: { gap: 8 },
    title: { fontSize: 20, fontWeight: "600", color: colors.foreground },
    section: { fontSize: 15, fontWeight: "600", color: colors.foreground },
    card: {
      gap: 10,
      borderWidth: 1,
      borderRadius: 8,
      padding: 12,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
    },
    entry: { borderTopWidth: 1, paddingTop: 8, gap: 4, borderColor: colors.border },
    row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
    button: { ...button, backgroundColor: colors.surface2 },
    primaryButton: { ...button, backgroundColor: colors.accent },
    primaryText: { color: colors.accentForeground },
    disabled: { opacity: 0.5 },
    text: { color: colors.foreground },
    code: { color: colors.foreground, fontFamily: "monospace", fontSize: 13 },
    muted: { color: colors.foregroundMuted },
    danger: { color: colors.statusDanger },
    input: {
      minHeight: 46,
      borderWidth: 1,
      borderRadius: 6,
      padding: 8,
      textAlignVertical: "top",
      color: colors.foreground,
      borderColor: colors.border,
    },
  });
}
