import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useRpc, useSubscription, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import {
  answerInput,
  approve,
  cancel,
  diagnoseWorkflow,
  findFailedAgentStep,
  retryWorkflowWithAi,
  launch,
  listArtifacts,
  observeRun,
  openWorkflow,
  readArtifact,
  reviseWorkflow,
  requestWorkflowEdit,
  save,
  sendPost,
  writeArtifact,
  type Run,
} from "../shared/contracts.js";
import { workflowSource, type ExecutionNode } from "../shared/workflow-definition.js";
import { stepStatus, WorkflowCanvas } from "./workflow-canvas.js";
import { WorkflowEditor } from "./workflow-editor.js";
import { WorkflowLibrary } from "./workflow-library.js";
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

export function WorkflowLibraryPanel({
  params: { agentId },
  workspaceId,
  theme: { colors },
  layout,
  openRun,
}: PluginAgentPanelProps & { openRun(workspaceId: string, agentId: string): void }) {
  const [run, setRun] = useState<Run | null>(null);
  const subscription = useSubscription(observeRun, { agentId }, (event) => setRun(event.run));
  const styles = useMemo(() => createStyles(colors, layout.compact), [colors, layout.compact]);
  const showRun = useCallback(() => openRun(workspaceId, agentId), [agentId, openRun, workspaceId]);
  const active =
    run &&
    (["planning", "approval", "running"].includes(run.status) ||
      run.recovery?.status === "diagnosing");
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
      {active && (
        <View style={styles.group}>
          <Text style={styles.muted}>
            Open the current workflow to continue editing or stop the run.
          </Text>
          <Action styles={styles} label="Open current workflow" onPress={showRun} />
        </View>
      )}
      <WorkflowLibrary
        agentId={agentId}
        colors={colors}
        disabled={subscription.status !== "live" || Boolean(active)}
        alwaysOpen
        onOpened={showRun}
      />
    </ScrollView>
  );
}

function RunPanel({
  params: { agentId },
  theme: { colors },
  layout,
  navigation,
  tab,
}: PluginAgentPanelProps) {
  const [run, setRun] = useState<Run | null>(null);
  const subscription = useSubscription(observeRun, { agentId }, (event) => setRun(event.run));
  const styles = useMemo(() => createStyles(colors, layout.compact), [colors, layout.compact]);
  const live = subscription.status === "live";
  const create = useRpc(launch);
  const [createError, setCreateError] = useState("");
  const [creating, setCreating] = useState(false);
  const createWorkflow = useCallback(() => {
    setCreateError("");
    setCreating(true);
    void create({
      agentId,
      mode: "workflow",
      request: "New workflow",
      script: workflowSource({ version: 1, nodes: [] }),
    })
      .catch((error: unknown) => {
        setCreateError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setCreating(false));
  }, [agentId, create]);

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
      {Boolean(createError) && (
        <Text accessibilityRole="alert" style={styles.danger}>
          {createError}
        </Text>
      )}
      {live && (!run || ["done", "failed", "canceled"].includes(run.status)) && (
        <View style={styles.row}>
          <Action
            label="New workflow"
            styles={styles}
            primary
            onPress={createWorkflow}
            disabled={creating || run?.recovery?.status === "diagnosing"}
          />
          <WorkflowLibrary
            agentId={agentId}
            colors={colors}
            disabled={creating || run?.recovery?.status === "diagnosing"}
          />
        </View>
      )}
      {run ? (
        <RunDetails
          key={run.id}
          agentId={run.coordinator ?? agentId}
          run={run}
          live={live}
          styles={styles}
          colors={colors}
          navigation={navigation}
          markModified={tab.setModified}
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
  colors: PluginAgentPanelProps["theme"]["colors"];
  navigation: Navigation;
  markModified: PluginAgentPanelProps["tab"]["setModified"];
}
function getStopLabel(run: Run) {
  if (
    ["planning", "approval", "running"].includes(run.status) ||
    run.recovery?.status === "diagnosing"
  )
    return "Stop run";
  if (
    (run.status === "canceled" && run.error) ||
    run.recovery?.diagnosisTurnId ||
    run.recovery?.diagnosisAdmissionPending
  )
    return "Retry stopping";
}

function RunDetails({
  agentId,
  run,
  live,
  styles,
  colors,
  navigation,
  markModified,
}: RunDetailsProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const approveRun = useRpc(approve);
  const stopRun = useRpc(cancel);
  const revise = useRpc(reviseWorkflow);
  const requestEdit = useRpc(requestWorkflowEdit);
  const [dirty, setDirty] = useState(false);
  const [opening, setOpening] = useState(false);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [remember, setRemember] = useState<"conversation" | "workspace">();
  const plannerId = run.plannerId;
  const stopLabel = getStopLabel(run);
  const disabled = busy || opening || !live;
  const hasDraftChanges = run.status === "approval" && dirty;

  useEffect(() => {
    markModified(hasDraftChanges);
    if (!hasDraftChanges) setConfirmingStop(false);
    if (run.status !== "approval") setDirty(false);
  }, [hasDraftChanges, markModified, run.status]);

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
  const requestStop = useCallback(() => {
    if (hasDraftChanges) setConfirmingStop(true);
    else onStop();
  }, [hasDraftChanges, onStop]);
  const keepEditing = useCallback(() => setConfirmingStop(false), []);
  const applySource = useCallback(
    (script: string, digest: string) =>
      void act(() => revise({ agentId, runId: run.id, digest, script })),
    [act, revise, agentId, run.id],
  );
  const askAi = useCallback(
    (instruction: string, script: string, digest: string) =>
      requestEdit({ agentId, runId: run.id, digest, script, instruction }),
    [requestEdit, agentId, run.id],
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
        <WorkflowRecovery
          agentId={agentId}
          run={run}
          styles={styles}
          act={act}
          disabled={disabled}
        />
        <View style={styles.row}>
          {run.status === "approval" && (
            <Action
              styles={styles}
              label="Approve and run"
              primary
              disabled={disabled || hasDraftChanges}
              onPress={onApprove}
            />
          )}
          {stopLabel && (
            <Action styles={styles} label={stopLabel} disabled={disabled} onPress={requestStop} />
          )}
          {plannerId && navigation && (
            <Action styles={styles} label="Open planner" onPress={openAgent} value={plannerId} />
          )}
        </View>
        {confirmingStop && hasDraftChanges && (
          <View style={styles.group}>
            <Text accessibilityRole="alert" style={styles.danger}>
              Stopping the workflow will discard your unapplied changes.
            </Text>
            <View style={styles.row}>
              <Action styles={styles} label="Keep editing" onPress={keepEditing} />
              <Action
                styles={styles}
                label="Discard changes and stop"
                disabled={disabled}
                onPress={onStop}
              />
            </View>
          </View>
        )}
        {run.script && run.status === "approval" && run.digest && (
          <WorkflowEditor
            agentId={agentId}
            runId={run.id}
            initialSource={run.script}
            digest={run.digest}
            definition={run.definition}
            disabled={disabled}
            askAi={askAi}
            theme={colors}
            dirty={setDirty}
            onOpeningChange={setOpening}
            save={applySource}
          />
        )}
        {run.script && (
          <ScriptPreview
            agentId={agentId}
            run={run}
            styles={styles}
            disabled={disabled || hasDraftChanges}
            act={act}
            remember={remember}
            chooseApproval={chooseApproval}
          />
        )}
      </View>
      <RunOutput
        run={run}
        agentId={agentId}
        styles={styles}
        navigation={navigation}
        openAgent={openAgent}
        disabled={disabled}
        colors={colors}
      />
    </>
  );
}

function WorkflowRecovery({
  agentId,
  run,
  styles,
  act,
  disabled,
}: Pick<RunDetailsProps, "agentId" | "run" | "styles"> & {
  act: (action: () => Promise<unknown>) => Promise<void>;
  disabled: boolean;
}) {
  const diagnose = useRpc(diagnoseWorkflow);
  const reopen = useRpc(openWorkflow);
  const recovery = run.recovery;
  const recovering = recovery?.status === "diagnosing" || recovery?.status === "retrying";
  const [diagnosisRequested, setDiagnosisRequested] = useState(false);
  const onDiagnose = useCallback(
    () =>
      void act(async () => {
        await diagnose({ agentId, runId: run.id });
        setDiagnosisRequested(true);
      }),
    [act, agentId, diagnose, run.id],
  );
  const onRerun = useCallback(
    () => void act(() => reopen({ agentId, source: { kind: "history", runId: run.id } })),
    [act, agentId, reopen, run.id],
  );
  const canResume = run.definition && findFailedAgentStep(run);
  const failed = run.mode === "workflow" && run.status === "failed";
  return (
    <>
      {failed && (
        <View style={styles.row}>
          {canResume && (
            <RetryWorkflowAction
              run={run}
              agentId={agentId}
              styles={styles}
              disabled={disabled || recovering}
              primary
            />
          )}
          <Action
            styles={styles}
            label={diagnosisRequested ? "Diagnose again with AI" : "Diagnose with AI"}
            onPress={onDiagnose}
            disabled={disabled || recovering}
          />
          {run.script && (
            <Action
              styles={styles}
              label="Review and rerun"
              onPress={onRerun}
              disabled={disabled || recovering}
            />
          )}
        </View>
      )}
      {recovery && <RecoveryDetails run={run} styles={styles} />}
      {failed && !recovery && diagnosisRequested && (
        <Text style={styles.muted} accessibilityLiveRegion="polite">
          Diagnosis requested in this conversation.
        </Text>
      )}
    </>
  );
}

function RetryWorkflowAction({
  run,
  agentId,
  styles,
  disabled,
  primary,
}: Pick<RunDetailsProps, "run" | "agentId" | "styles"> & {
  disabled: boolean;
  primary?: boolean;
}) {
  const retry = useRpc(retryWorkflowWithAi);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const onRetry = useCallback(() => {
    setBusy(true);
    setError("");
    void retry({ agentId, runId: run.id })
      .catch((failure: unknown) =>
        setError(failure instanceof Error ? failure.message : String(failure)),
      )
      .finally(() => setBusy(false));
  }, [agentId, retry, run.id]);
  return (
    <View style={styles.group}>
      <Action
        styles={styles}
        label="Diagnose and retry with AI"
        primary={primary}
        onPress={onRetry}
        disabled={disabled || busy}
      />
      {Boolean(error) && (
        <Text accessibilityRole="alert" style={styles.danger}>
          {error}
        </Text>
      )}
    </View>
  );
}

const recoveryLabels = {
  diagnosing: "AI is diagnosing",
  retrying: "Retrying",
  done: "Retried successfully",
  failed: "Recovery stopped",
} as const;

function RecoveryDetails({ run, styles }: Pick<RunDetailsProps, "run" | "styles">) {
  const recovery = run.recovery!;
  const step = run.execution?.find(({ key }) => key === recovery.node);
  return (
    <View style={styles.card}>
      <Text style={styles.section} accessibilityLiveRegion="polite">
        {recoveryLabels[recovery.status]}
        {step ? " · " + step.label : ""}
      </Text>
      {recovery.cause && (
        <Disclosure
          styles={styles}
          label="AI diagnosis"
          defaultExpanded={recovery.status === "failed"}
        >
          <Text selectable style={styles.text}>
            {recovery.cause}
          </Text>
        </Disclosure>
      )}
      {recovery.error && (
        <Text accessibilityRole="alert" style={styles.danger}>
          {recovery.error}
        </Text>
      )}
      <Disclosure styles={styles} label="Original step error">
        <Text selectable style={styles.danger}>
          {recovery.previousError}
        </Text>
      </Disclosure>
    </View>
  );
}

function RunOutput({
  run,
  agentId,
  styles,
  navigation,
  openAgent,
  disabled,
  colors,
}: {
  run: Run;
  agentId: string;
  styles: Styles;
  navigation: Navigation;
  openAgent: ActionProps["onPress"];
  disabled: boolean;
  colors: RunDetailsProps["colors"];
}) {
  return (
    <>
      {run.definition && run.status !== "approval" && (
        <WorkflowCanvas
          nodes={run.definition.nodes}
          colors={colors}
          execution={run.execution}
          runStatus={run.status}
        />
      )}
      <WorkflowSteps
        run={run}
        agentId={agentId}
        styles={styles}
        openAgent={openAgent}
        disabled={disabled}
      />
      {run.sharedDirectory && <SharedArtifacts agentId={agentId} run={run} styles={styles} />}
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

function WorkflowSteps({
  run,
  agentId,
  styles,
  openAgent,
  disabled,
}: Pick<RunDetailsProps, "run" | "agentId" | "styles"> & {
  openAgent: ActionProps["onPress"];
  disabled: boolean;
}) {
  const completed: ExecutionNode[] = [];
  const remaining: ExecutionNode[] = [];
  for (const node of run.execution ?? []) {
    (node.status === "done" ? completed : remaining).push(node);
  }
  const retryStep =
    run.status === "failed" && run.definition ? findFailedAgentStep(run) : undefined;
  const recovering = run.recovery?.status === "diagnosing" || run.recovery?.status === "retrying";
  const retryAction = (
    <RetryWorkflowAction
      run={run}
      agentId={agentId}
      styles={styles}
      disabled={disabled || recovering}
    />
  );
  const renderStep = (node: ExecutionNode) => (
    <WorkflowExecution
      key={node.key}
      node={node}
      run={run}
      agentId={agentId}
      styles={styles}
      openAgent={openAgent}
      retryAction={retryStep?.key === node.key ? retryAction : undefined}
    />
  );
  return (
    <>
      {remaining.map(renderStep)}
      {completed.length > 0 && (
        <View style={styles.card}>
          <Disclosure styles={styles} label={`Completed steps (${completed.length})`}>
            {completed.map(renderStep)}
          </Disclosure>
        </View>
      )}
    </>
  );
}

function Disclosure({
  styles,
  label,
  defaultExpanded = false,
  children,
}: {
  styles: Styles;
  label: string;
  defaultExpanded?: boolean;
  children: ReactNode;
}) {
  const [choice, setChoice] = useState<boolean>();
  const expanded = choice ?? defaultExpanded;
  const toggle = useCallback(() => setChoice(!expanded), [expanded]);
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        aria-expanded={expanded}
        accessibilityState={accessibilityState}
        onPress={toggle}
        style={styles.row}
      >
        <Text style={styles.muted}>{expanded ? "▾" : "▸"}</Text>
        <Text style={styles.section}>{label}</Text>
      </Pressable>
      {expanded && children}
    </>
  );
}

function WorkflowExecution({
  node,
  run,
  agentId,
  openAgent,
  styles,
  retryAction,
}: {
  node: ExecutionNode;
  run: Run;
  agentId: string;
  openAgent: ActionProps["onPress"];
  styles: Styles;
  retryAction?: ReactNode;
}) {
  const submit = useRpc(answerInput);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const answer = useCallback(() => {
    setBusy(true);
    setError("");
    void submit({ agentId, runId: run.id, node: node.key, answer: value })
      .catch((failure: unknown) =>
        setError(failure instanceof Error ? failure.message : String(failure)),
      )
      .finally(() => setBusy(false));
  }, [submit, agentId, run.id, node.key, value]);
  const member = run.members.find((item) => item.agentId === node.agentId);
  const hasDetails = [member, node.question, node.answer, node.result, error].some(
    (detail) => detail !== undefined && detail !== "",
  );
  return (
    <View style={styles.card} testID={"workflow-step-" + node.key}>
      <View style={styles.row}>
        <Text style={styles.section}>{node.label}</Text>
        <Text style={styles.muted}>{stepStatus(node.status, run.status)}</Text>
        {node.attempt && node.attempt > 1 ? (
          <Text style={styles.muted}>Attempt {node.attempt}</Text>
        ) : null}
        {node.iteration !== undefined && (
          <Text style={styles.muted}>Iteration {node.iteration}</Text>
        )}
        {node.agentId && (
          <Action label="Open Agent" styles={styles} value={node.agentId} onPress={openAgent} />
        )}
      </View>
      {node.error && (
        <Text selectable accessibilityRole="alert" style={styles.danger}>
          {node.error}
        </Text>
      )}
      {retryAction}
      {hasDetails && (
        <Disclosure
          styles={styles}
          label="Step details"
          defaultExpanded={run.status === "running" && node.status === "waiting"}
        >
          {member && (
            <Text style={styles.muted}>
              {[member.provider, member.model, member.thinking].filter(Boolean).join(" · ")}
            </Text>
          )}
          {node.question && <Text style={styles.text}>{node.question}</Text>}
          {run.status === "running" && node.status === "waiting" && node.answer === undefined && (
            <>
              <TextInput
                accessibilityLabel="Workflow answer"
                value={value}
                onChangeText={setValue}
                multiline
                style={styles.input}
              />
              <View style={styles.row}>
                <Action
                  label="Submit answer"
                  onPress={answer}
                  styles={styles}
                  primary
                  disabled={busy}
                />
              </View>
            </>
          )}
          {node.answer !== undefined && (
            <Text selectable style={styles.code}>
              {node.answer}
            </Text>
          )}
          {node.result !== undefined && (
            <Text selectable style={styles.code}>
              {typeof node.result === "string" ? node.result : JSON.stringify(node.result)}
            </Text>
          )}
          {Boolean(error) && (
            <Text accessibilityRole="alert" style={styles.danger}>
              {error}
            </Text>
          )}
        </Disclosure>
      )}
    </View>
  );
}

function SharedArtifacts({ agentId, run, styles }: { agentId: string; run: Run; styles: Styles }) {
  const list = useRpc(listArtifacts);
  const read = useRpc(readArtifact);
  const write = useRpc(writeArtifact);
  const [files, setFiles] = useState<string[]>([]);
  const [file, setFile] = useState("");
  const [contents, setContents] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    setFiles((await list({ agentId, runId: run.id })).files);
  }, [list, agentId, run.id]);
  const act = useCallback((action: () => Promise<void>) => {
    setError("");
    setBusy(true);
    void action()
      .catch((failure: unknown) => {
        setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => setBusy(false));
  }, []);
  useEffect(() => {
    void refresh().catch((failure: unknown) => setError(String(failure)));
  }, [refresh, run.status, run.execution?.length]);
  const open = useCallback(
    (path?: string) => {
      if (!path) return;
      act(async () => {
        const result = await read({ agentId, runId: run.id, path });
        setFile(path);
        setContents(result.contents);
      });
    },
    [act, read, agentId, run.id],
  );
  const saveFile = useCallback(
    () =>
      act(async () => {
        await write({ agentId, runId: run.id, path: file.trim(), contents });
        await refresh();
      }),
    [act, write, agentId, run.id, file, contents, refresh],
  );
  const refreshFiles = useCallback(() => act(refresh), [act, refresh]);
  return (
    <View style={styles.card}>
      <Text style={styles.section}>Shared directory</Text>
      <Text selectable style={styles.muted}>
        {run.sharedDirectory}
      </Text>
      <View style={styles.row}>
        <Action label="Refresh files" styles={styles} disabled={busy} onPress={refreshFiles} />
        {files.map((name) => (
          <Action
            key={name}
            label={name}
            value={name}
            onPress={open}
            styles={styles}
            disabled={busy}
          />
        ))}
      </View>
      <TextInput
        accessibilityLabel="Artifact path"
        placeholder="Artifact path"
        value={file}
        placeholderTextColor={styles.muted.color}
        onChangeText={setFile}
        style={styles.input}
      />
      <TextInput
        accessibilityLabel="Artifact contents"
        placeholder="Artifact contents"
        placeholderTextColor={styles.muted.color}
        value={contents}
        onChangeText={setContents}
        multiline
        style={styles.input}
      />
      <View style={styles.row}>
        <Action
          label="Save artifact"
          styles={styles}
          onPress={saveFile}
          disabled={busy || !file.trim()}
        />
      </View>
      {Boolean(error) && (
        <Text accessibilityRole="alert" style={styles.danger}>
          {error}
        </Text>
      )}
    </View>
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
  const [folder, setFolder] = useState("");
  const [saved, setSaved] = useState("");
  const onSave = useCallback(
    () =>
      void act(async () => {
        if (!run.digest) return;
        const result = await saveRun({
          agentId,
          runId: run.id,
          digest: run.digest,
          path: filename.trim(),
          destinationDirectory: folder.trim() || undefined,
        });
        setSaved(result.path ?? filename.trim());
      }),
    [act, agentId, run.id, run.digest, saveRun, filename, folder],
  );
  return (
    <View style={styles.card}>
      <Disclosure
        styles={styles}
        label={run.path ?? "Workflow script"}
        defaultExpanded={run.status === "approval"}
      >
        {run.status !== "approval" && (
          <Text selectable style={styles.code}>
            {run.script}
          </Text>
        )}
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
            accessibilityLabel="Save folder on Paseo host"
            placeholder="Save folder on Paseo host (optional)"
            placeholderTextColor={styles.muted.color}
            value={folder}
            onChangeText={setFolder}
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.input}
          />
          <TextInput
            accessibilityLabel="Workflow script path"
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
      </Disclosure>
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
              <Disclosure styles={styles} label={name}>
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
                      <Disclosure styles={styles} label="Step summary">
                        <Text selectable style={styles.muted}>
                          {turn.summary}
                        </Text>
                      </Disclosure>
                    )}
                  </View>
                ))}
                {logs.length > 0 && (
                  <Text selectable style={styles.code}>
                    {logs.map((entry) => entry.text).join("\n")}
                  </Text>
                )}
              </Disclosure>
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
