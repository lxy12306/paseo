/* eslint-disable react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-object-as-prop, react-perf/jsx-no-new-array-as-prop -- The panel renders inline controls bound to the selected run. */
import { WorkflowSetting } from "./workflow-setting.js";
import { useRunSubscription } from "./use-run-subscription.js";
import {
  formatOptimizationMaterialError,
  useWorkflowTranslation,
  type WorkflowTranslate,
} from "./workflow-messages.js";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  useRpc,
  useSubscription,
  useTabState,
  useTranslation,
  useWorkspaceLayout,
  type PluginAgentPanelProps,
  type PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import {
  approve,
  cancel,
  configureAutoApproval,
  retryDraftSnapshot,
  revokeAutoApproval,
  canRerunWorkflow,
  canPublishOriginalWorkflow,
  cleanupNode,
  diagnoseWorkflow,
  failedAgentSteps,
  findFailedAgentStep,
  isOptimizing,
  reservedRetryId,
  runIndicator,
  workflowWaitStatus,
  retryWorkflowWithAi,
  launch,
  observeRun,
  openWorkflow,
  retryOptimization,
  retryVersionPublication,
  rerunWorkflow,
  reviseWorkflow,
  requestWorkflowEdit,
  save,
  sendPost,
  sharedCleanupStep,
  type Run,
  type RunListEntry,
} from "../shared/contracts.js";
import { workflowSource, type ExecutionNode } from "../shared/workflow-definition.js";
import { deliverySummary } from "../shared/delivery.js";
import { classifyVerificationEvidence, verificationSummary } from "../shared/verification.js";
import { stepStatus, WorkflowCanvas } from "./workflow-canvas.js";
import { WorkflowEditor } from "./workflow-editor.js";
import { REVIEW_PANEL, reviewMessages, reviewTitle } from "./workflow-review.js";
import {
  WorkflowLibrary,
  WorkflowManager,
  makeStyles as makeLibraryStyles,
  useWorkflowManager,
} from "./workflow-library.js";
import { PendingRequestCard } from "./pending-request-card.js";
import { BoardGraph } from "./board-graph.js";
import {
  ArtifactViewer,
  SharedArtifacts,
  WORKFLOW_ARTIFACT_PANEL,
  artifactTabState,
  type ArtifactSelection,
  type SavedArtifactDraft,
} from "./shared-artifacts.js";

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

const AGENT_PANEL_ID = "paseo/agent";
const ORCHESTRATION_PANEL_ID = "agent-orchestration/orchestration";

function agentChatTabId(state: PluginWorkspaceLayoutState, agentId: string): string | undefined {
  const matches = state.tabs.filter(
    (entry) => entry.panelId === AGENT_PANEL_ID && entry.params.agentId === agentId,
  );
  return matches.length === 1 ? matches[0].id : undefined;
}

export function OrchestrationPanel(props: PluginAgentPanelProps) {
  return (
    <AgentWorkflows key={JSON.stringify([props.workspaceId, props.params.agentId])} {...props} />
  );
}
// eslint-disable-next-line complexity -- selected document and run are independently navigable
function AgentWorkflows(props: PluginAgentPanelProps) {
  const { t } = useWorkflowTranslation();
  const agentId = props.params.agentId;
  const workspace = useWorkspaceLayout(props.workspaceId);
  const backTabId = useWorkspaceLayout(props.workspaceId, (state) =>
    agentChatTabId(state, agentId),
  );
  const manager = useWorkflowManager(agentId);
  const [managerOpen, setManagerOpen] = useState(false);
  const styles = useMemo(() => makeLibraryStyles(props.theme.colors), [props.theme.colors]);
  const goBack = useCallback(() => {
    const state = workspace.get();
    const current = state.tabs.find((entry) => entry.id === props.tab.id);
    if (
      !current ||
      current.panelId !== ORCHESTRATION_PANEL_ID ||
      current.params.agentId !== agentId ||
      !backTabId
    )
      return;
    const target = agentChatTabId(state, agentId);
    if (target !== backTabId) return;
    workspace.focus(target);
  }, [workspace, agentId, backTabId, props.tab.id]);
  const [selectedRunId, setSelectedRunId] = useState<string | undefined>();
  const [runs, setRuns] = useState<RunListEntry[]>([]);
  useSubscription(observeRun, { agentId, allRuns: true }, (event) => {
    if (event.runs) setRuns(event.runs);
  });
  const effectiveRunId = selectedRunId ?? runs[0]?.runId;
  const colors = props.theme.colors;
  const view = manager.view;
  const [showRun, setShowRun] = useState(false);
  useEffect(() => {
    setShowRun(false);
  }, [view?.selectedDocumentId]);
  const showDocument = () => {
    setShowRun(false);
    setManagerOpen(false);
  };
  const draft = manager.detail;
  const activeDraft =
    !showRun && draft?.source !== undefined && draft.digest
      ? { ...draft, source: draft.source, digest: draft.digest }
      : undefined;

  const documents = useMemo(
    () =>
      view
        ? view.openOrder
            .map((id) => view.documents.find((doc) => doc.documentId === id))
            .filter((doc): doc is NonNullable<typeof doc> => Boolean(doc))
        : [],
    [view],
  );
  const selectedDocument = view?.documents.find(
    (doc) => doc.documentId === view.selectedDocumentId,
  );
  const counts = {
    unsaved: view ? view.documents.filter((doc) => doc.dirty).length : 0,
    running: runs.filter((run) => run.waitingStatus === undefined && run.status === "running")
      .length,
    approval: runs.filter((run) => run.waitingStatus === "approval").length,
    input: runs.filter((run) => run.waitingStatus === "input").length,
    failed: runs.filter((run) => run.status === "failed").length,
  };
  const navigateTab = useCallback(
    (offset: number) => {
      if (!view || documents.length === 0) return;
      const current = view.selectedDocumentId
        ? documents.findIndex((doc) => doc.documentId === view.selectedDocumentId)
        : -1;
      const next = (current + offset + documents.length) % documents.length;
      void manager.selectDocument(documents[next]!.documentId);
    },
    [documents, manager, view],
  );
  const showManager = props.layout.compact && managerOpen;
  const wideSidebar = !props.layout.compact;
  return (
    <View testID="orchestration-panel" style={{ flex: 1 }}>
      {props.layout.compact && backTabId ? (
        <View style={{ paddingHorizontal: 12, paddingTop: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("back")}
            onPress={goBack}
            style={{
              alignSelf: "flex-start",
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 6,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: colors.border,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: 12 }}>{t("back")}</Text>
          </Pressable>
        </View>
      ) : null}
      <View style={{ flexDirection: "row", flex: 1 }}>
        {wideSidebar && view ? (
          <ScrollView testID="workflow-sidebar" style={{ width: 280, flexGrow: 0, padding: 8 }}>
            <WorkflowManager
              manager={manager}
              styles={styles}
              colors={colors}
              liveCounts={counts}
              onOpenDocument={showDocument}
            />
          </ScrollView>
        ) : null}
        <View style={{ flex: 1 }}>
          {props.layout.compact ? (
            <View
              style={{
                paddingHorizontal: 12,
                paddingTop: 8,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
              }}
            >
              <Pressable
                testID="workflow-name-button"
                accessibilityRole="button"
                accessibilityLabel={t("manageWorkflows")}
                onPress={() => setManagerOpen(true)}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 6,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: colors.border,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: 12 }}>
                  {selectedDocument?.name ?? selectedDocument?.path ?? t("workflowManager")} ·{" "}
                  {t("manageWorkflows")}
                </Text>
              </Pressable>
              <Text
                testID="workflow-counts-compact"
                style={{ color: colors.foregroundMuted, fontSize: 11 }}
              >
                {t("unsavedDraft")} {counts.unsaved} · {t("runningCount")} {counts.running} ·{" "}
                {t("approvalCount")} {counts.approval} · {t("inputCount")} {counts.input} ·{" "}
                {t("failedCount")} {counts.failed}
              </Text>
            </View>
          ) : null}
          {showManager ? (
            <View testID="workflow-manager-sheet" style={{ padding: 8, maxHeight: "70%" }}>
              <ScrollView>
                <WorkflowManager
                  manager={manager}
                  styles={styles}
                  colors={colors}
                  liveCounts={counts}
                  onOpenDocument={showDocument}
                />
              </ScrollView>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("back")}
                onPress={() => setManagerOpen(false)}
                style={{ padding: 8 }}
              >
                <Text style={{ color: colors.foreground }}>{t("back")}</Text>
              </Pressable>
            </View>
          ) : null}
          {documents.length ? (
            <ScrollView
              horizontal
              style={{ maxHeight: 44 }}
              contentContainerStyle={{
                flexDirection: "row",
                gap: 6,
                paddingHorizontal: 12,
                paddingTop: 8,
              }}
            >
              {documents.map((doc) => {
                const active = doc.documentId === view?.selectedDocumentId;
                return (
                  <View key={doc.documentId} style={{ flexDirection: "row", alignItems: "center" }}>
                    <Pressable
                      testID={`workflow-document-tab-${doc.documentId}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      accessibilityLabel={`${doc.name ?? doc.path}${doc.dirty ? " " + t("unsavedDraft") : ""}`}
                      onPress={() => {
                        showDocument();
                        void manager.selectDocument(doc.documentId);
                      }}
                      {...({
                        onKeyDown: (event: { key?: string; preventDefault?: () => void }) => {
                          if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
                            event.preventDefault?.();
                            navigateTab(event.key === "ArrowRight" ? 1 : -1);
                          }
                        },
                      } as object)}
                      style={{
                        paddingHorizontal: 8,
                        paddingVertical: 4,
                        borderRadius: 6,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: active ? colors.accent : colors.border,
                      }}
                    >
                      <Text style={{ color: colors.foreground, fontSize: 12 }}>
                        {doc.name ?? doc.path}
                        {doc.dirty ? " •" : ""}
                        {doc.origin === "history-draft" ? " · draft" : ""}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("closeDocument", { name: doc.path })}
                      onPress={() => void manager.closeDocument(doc.documentId)}
                      style={{ paddingHorizontal: 4, paddingVertical: 4 }}
                    >
                      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>×</Text>
                    </Pressable>
                  </View>
                );
              })}
            </ScrollView>
          ) : null}
          {manager.closeConfirm ? (
            <View testID="workflow-close-confirm" style={{ padding: 12, gap: 8 }}>
              <Text style={{ color: colors.foreground }}>{t("closeDirtyTitle")}</Text>
              <Text style={{ color: colors.foregroundMuted }}>{t("closeDirtyHint")}</Text>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("keepEditing")}
                  onPress={manager.cancelClose}
                  style={{ padding: 8, borderWidth: 1, borderColor: colors.border }}
                >
                  <Text style={{ color: colors.foreground }}>{t("keepEditing")}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("discardClose")}
                  onPress={() => void manager.confirmClose()}
                  style={{ padding: 8, borderWidth: 1, borderColor: colors.statusDanger }}
                >
                  <Text style={{ color: colors.statusDanger }}>{t("discardClose")}</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
          {runs.length ? (
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: 6,
                paddingHorizontal: 12,
                paddingTop: 8,
              }}
            >
              {runs.map((entry) => {
                const active = entry.runId === effectiveRunId;
                return (
                  <Pressable
                    key={entry.runId}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={`${entry.workflowName} · ${t(`status.${entry.waitingStatus ?? entry.status}`)} · Run ${entry.request} ${entry.runId}${entry.pendingCount ? " 待办 " + entry.pendingCount : ""}`}
                    onPress={() => {
                      setSelectedRunId(entry.runId);
                      setShowRun(true);
                    }}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 6,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: active ? colors.accent : colors.border,
                    }}
                  >
                    <Text style={{ color: colors.foreground, fontSize: 12 }}>
                      {entry.workflowName} · {t(`status.${entry.waitingStatus ?? entry.status}`)} ·{" "}
                      {entry.runId.slice(0, 8)}
                      {entry.pendingCount ? ` · 待办 ${entry.pendingCount}` : ""}
                      {entry.writeConflict ? " · 写入冲突" : ""}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          {activeDraft && (
            <ScrollView style={{ flex: 1 }}>
              <WorkflowEditor
                key={activeDraft.documentId}
                agentId={agentId}
                documentId={activeDraft.documentId}
                initialSource={activeDraft.source}
                digest={activeDraft.digest}
                documentState={activeDraft}
                disabled={false}
                compact={props.layout.compact}
                theme={colors}
                onDocumentStateChange={manager.changeDocument}
              />
            </ScrollView>
          )}
          <View style={{ flex: 1, display: activeDraft ? "none" : "flex" }}>
            <RunPanel
              key={`${agentId}:${effectiveRunId ?? "latest"}`}
              {...props}
              selectedRunId={effectiveRunId}
            />
          </View>
        </View>
      </View>
    </View>
  );
}

export function WorkflowLibraryPanel({
  params: { agentId },
  workspaceId,
  theme: { colors },
  layout,
  openRun,
}: PluginAgentPanelProps & { openRun(workspaceId: string, agentId: string): void }) {
  const { t } = useWorkflowTranslation();
  const [run, setRun] = useState<Run | null>(null);
  const subscription = useSubscription(observeRun, { agentId }, (event) => setRun(event.run));
  const styles = useMemo(() => createStyles(colors, layout.compact), [colors, layout.compact]);
  const showRun = useCallback(() => openRun(workspaceId, agentId), [agentId, openRun, workspaceId]);
  const active =
    run &&
    (run.publicationIssue === "unverified" ||
      ["planning", "approval", "running"].includes(run.status) ||
      run.recovery?.status === "diagnosing" ||
      isOptimizing(run));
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
          <Text style={styles.muted}>{t("currentHint")}</Text>
          <Action styles={styles} label={t("current")} onPress={showRun} />
        </View>
      )}
      <WorkflowLibrary
        agentId={agentId}
        colors={colors}
        disabled={subscription.status !== "live" || Boolean(active)}
        historyRun={run}
        alwaysOpen
        onOpened={showRun}
      />
    </ScrollView>
  );
}

function canStartWorkflow(run: Run | null) {
  return (
    !run ||
    (run.publicationIssue !== "unverified" &&
      !isOptimizing(run) &&
      ["done", "failed", "canceled"].includes(run.status))
  );
}

// eslint-disable-next-line complexity
function RunPanel({
  params: { agentId },
  workspaceId,
  theme: { colors },
  layout,
  navigation,
  tab,
  selectedRunId,
}: PluginAgentPanelProps & {
  selectedRunId?: string;
}) {
  const { t } = useWorkflowTranslation();
  const [run, setRun] = useState<Run | null>(null);
  const [artifactState, setArtifactState] = useTabState(tab, artifactTabState, { draft: null });
  const [recoveringDraft, setRecoveringDraft] = useState(false);
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const [modifiedWorkflowId, setModifiedWorkflowId] = useState<string | null>(null);
  const runId = run?.id;
  const markWorkflowModified = useCallback(
    (modified: boolean) => {
      setModifiedWorkflowId(modified ? (runId ?? null) : null);
    },
    [runId],
  );
  const trackArtifactDraft = useCallback(
    (draft: SavedArtifactDraft | null) => {
      setArtifactState({ draft });
    },
    [setArtifactState],
  );
  const resumeDraft = useCallback(() => setRecoveringDraft(true), []);
  const closeRecoveredDraft = useCallback(() => setRecoveringDraft(false), []);
  const { setModified, setTitle } = tab;
  useEffect(() => {
    setModified(
      Boolean(artifactState.draft) || (modifiedWorkflowId !== null && modifiedWorkflowId === runId),
    );
  }, [artifactState.draft, modifiedWorkflowId, runId, setModified]);
  const { subscription, live, canReconnect, reconnect } = useRunSubscription(
    agentId,
    setRun,
    selectedRunId,
  );
  const indicator = live ? runIndicator(run) : undefined;
  useEffect(() => {
    if (indicator === "running") setTitle?.(`◉ ${t("workflowRunningIndicator")}`);
    else if (indicator === "approval") setTitle?.(`⚠ ${t("workflowApprovalIndicator")}`);
    else if (indicator === "input") setTitle?.(`… ${t("workflowInputIndicator")}`);
    else if (indicator === "failed") setTitle?.(`⚠ ${t("workflowFailedIndicator")}`);
    else setTitle?.(null);
  }, [indicator, setTitle, t]);
  const styles = useMemo(() => createStyles(colors, layout.compact), [colors, layout.compact]);
  const create = useRpc(launch);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const openReview = useCallback(
    (step: ExecutionNode) => {
      if (!run) return;
      setError("");
      try {
        workspaceLayout.open({
          panelId: REVIEW_PANEL,
          params: {
            agentId: run.coordinator ?? agentId,
            runId: run.id,
            node: step.key,
          },
        });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [workspaceLayout, run, agentId],
  );
  const openArtifact = useCallback(
    ({ agentId: owner, runId: artifactRunId, path }: ArtifactSelection) => {
      setError("");
      try {
        workspaceLayout.open({
          panelId: WORKFLOW_ARTIFACT_PANEL,
          params: { agentId: owner, runId: artifactRunId, ...(path !== null ? { path } : {}) },
        });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [workspaceLayout],
  );
  const createWorkflow = useCallback(() => {
    setError("");
    setCreating(true);
    void create({
      agentId,
      mode: "workflow",
      request: t("newWorkflow"),
      script: workflowSource({ version: 1, nodes: [] }),
    })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => setCreating(false));
  }, [agentId, create, t]);

  // Drafts from before artifact tabs were introduced are saved on the orchestration tab.
  if (recoveringDraft && artifactState.draft) {
    return (
      <ArtifactViewer
        selection={artifactState.draft}
        savedDraft={artifactState.draft}
        colors={colors}
        onClose={closeRecoveredDraft}
        onDraftChange={trackArtifactDraft}
      />
    );
  }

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
      {Boolean(error) && (
        <Text accessibilityRole="alert" style={styles.danger}>
          {error}
        </Text>
      )}
      {artifactState.draft && (
        <Action styles={styles} label={t("resumeDraft")} onPress={resumeDraft} />
      )}
      {live && canStartWorkflow(run) && (
        <View style={styles.row}>
          <Action
            label={t("newWorkflow")}
            styles={styles}
            primary
            onPress={createWorkflow}
            disabled={creating || run?.recovery?.status === "diagnosing"}
          />
          <WorkflowLibrary
            historyRun={run}
            agentId={agentId}
            colors={colors}
            disabled={creating || run?.recovery?.status === "diagnosing"}
          />
        </View>
      )}
      {canReconnect(run) && <Action styles={styles} label={t("reconnect")} onPress={reconnect} />}
      <PendingReviews run={run} openReview={openReview} styles={styles} />
      <PendingRequestCard
        agentId={agentId}
        run={run}
        colors={colors}
        compact={layout.compact}
        initialCollapsed={false}
        inPanel
        testID="workflow-panel-pending"
      />
      {run ? (
        <AutoApprovalControls
          key={JSON.stringify([run.id, run.autoApproval?.grant?.version])}
          agentId={run.coordinator ?? agentId}
          run={run}
          styles={styles}
          colors={colors}
        />
      ) : null}
      {run ? (
        <RunDetails
          key={run.id}
          agentId={run.coordinator ?? agentId}
          run={run}
          live={live}
          styles={styles}
          compact={layout.compact}
          colors={colors}
          navigation={navigation}
          markModified={markWorkflowModified}
          openArtifact={openArtifact}
          openReview={openReview}
        />
      ) : (
        <Text style={styles.muted}>{live ? t("startHint") : t("connecting")}</Text>
      )}
    </ScrollView>
  );
}

interface RunDetailsProps {
  agentId: string;
  run: Run;
  compact: boolean;
  live: boolean;
  styles: Styles;
  colors: PluginAgentPanelProps["theme"]["colors"];
  navigation: Navigation;
  markModified: PluginAgentPanelProps["tab"]["setModified"];
  openArtifact(selection: ArtifactSelection): void;
  openReview(step: ExecutionNode): void;
}
function getStopLabel(run: Run, t: WorkflowTranslate) {
  if (sharedCleanupStep(run)?.status === "running" && !isOptimizing(run)) return;
  if (
    ["planning", "approval", "running"].includes(run.status) ||
    run.recovery?.status === "diagnosing" ||
    isOptimizing(run)
  )
    return t("stopRun");
  if (
    (run.status === "canceled" && run.error) ||
    (run.optimization?.status === "canceled" && Boolean(run.optimization.error)) ||
    run.recovery?.diagnosisTurnId ||
    run.recovery?.diagnosisAdmissionPending
  )
    return t("retryStop");
}

function CleanupWarning({ run, styles }: Pick<RunDetailsProps, "run" | "styles">) {
  const { t } = useWorkflowTranslation();
  if (run.status !== "approval" || !cleanupNode(run)) return null;
  return (
    <Text accessibilityRole="alert" style={styles.danger}>
      {t("cleanupWarning")}
    </Text>
  );
}

function runAvailability(run: Run, unavailable: boolean) {
  const retryId = run.publicationIssue === "unverified" ? reservedRetryId(run) : undefined;
  const disabled = unavailable || run.publicationIssue === "unverified";
  return { retryId, disabled, stopDisabled: retryId ? unavailable : disabled };
}

function displayRunStatus(run: Run) {
  const waiting = workflowWaitStatus(run);
  if (waiting) return waiting;
  // Followers still wait for optimization. The result is already committed.
  return run.status === "running" && !run.publicationIssue && isOptimizing(run)
    ? "done"
    : run.status;
}

function runStatusLabel(run: Run, t: WorkflowTranslate) {
  const status = displayRunStatus(run);
  if (status !== "approval" && status !== "input" && run.recovery?.nextRetryAt !== undefined)
    return t("retryWaiting");
  return t(`status.${status === "done" ? (run.outcome ?? status) : status}`);
}

function RunHeading({ run, colors, styles }: Pick<RunDetailsProps, "run" | "colors" | "styles">) {
  const { t } = useWorkflowTranslation();
  const status = displayRunStatus(run);
  const visual = {
    failed: { color: colors.statusDanger, icon: "CircleAlert" },
    running: { color: colors.accent, icon: "CirclePlay" },
    approval: { color: colors.statusWarning, icon: "ShieldAlert" },
    input: { color: colors.statusWarning, icon: "MessageCircle" },
    blocked: { color: colors.statusWarning, icon: "CircleSlash" },
    done: { color: colors.statusSuccess, icon: "CircleCheck" },
    canceled: { color: colors.foregroundMuted, icon: "Circle" },
    planning: { color: colors.foregroundMuted, icon: "Circle" },
  }[status === "done" ? (run.outcome ?? status) : status];
  return (
    <View style={styles.runHeader}>
      <View style={styles.runIdentity}>
        <Icon name={run.mode === "swarm" ? "Users" : "Workflow"} size={20} color={colors.accent} />
        <Text style={styles.title}>{run.mode === "swarm" ? "Swarm" : t("dynamic")}</Text>
      </View>
      <View style={styles.runStatus}>
        <Icon name={visual.icon} size={15} color={visual.color} />
        <Text accessibilityLiveRegion="polite" style={styles.muted} testID="workflow-run-status">
          {runStatusLabel(run, t)}
        </Text>
      </View>
      <Text selectable style={styles.request}>
        {run.request}
      </Text>
    </View>
  );
}

function probeLabel(probe: { ok: boolean; error?: string } | undefined) {
  if (!probe) return "未完成";
  if (probe.ok) return "成功";
  return probe.error ?? "失败";
}

// eslint-disable-next-line complexity
function AutoApprovalControls({
  agentId,
  run,
  styles,
  colors,
}: {
  agentId: string;
  run: Run;
  styles: Styles;
  colors: Record<string, string>;
}) {
  const configure = useRpc(configureAutoApproval);
  const revoke = useRpc(revokeAutoApproval);
  const retrySnapshot = useRpc(retryDraftSnapshot);
  const grant = run.autoApproval?.grant;
  const [enabled, setEnabled] = useState(grant?.enabled ?? false);
  const [operations, setOperations] = useState((grant?.operations ?? []).join(", "));
  const [files, setFiles] = useState((grant?.files ?? []).join(", "));
  const [environments, setEnvironments] = useState((grant?.environments ?? []).join(", "));
  const [maxUses, setMaxUses] = useState(String(grant?.maxUses ?? 1));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const saveGrant = useCallback(() => {
    const uses = Number(maxUses);
    if (!Number.isInteger(uses) || uses < 1 || uses > 1000) {
      setError("允许次数须为 1 至 1000 的整数。");
      return;
    }
    setBusy(true);
    setError("");
    const split = (value: string) =>
      value
        .split(/[,\n]/)
        .map((entry) => entry.trim())
        .filter(Boolean);
    void configure({
      agentId,
      runId: run.id,
      enabled,
      operations: split(operations),
      files: split(files),
      environments: split(environments),
      maxUses: uses,
    })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  }, [agentId, configure, enabled, environments, files, maxUses, operations, run.id]);
  const stop = useCallback(() => {
    setBusy(true);
    setError("");
    void revoke({ agentId, runId: run.id })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  }, [agentId, revoke, run.id]);
  const retry = useCallback(() => {
    setBusy(true);
    setError("");
    void retrySnapshot({ agentId, runId: run.id })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false));
  }, [agentId, retrySnapshot, run.id]);
  const decisions = run.autoApproval?.decisions.slice(-5) ?? [];
  const revocations = run.autoApproval?.revocations?.slice(-5) ?? [];
  const pending = new Map<string, NonNullable<Run["autoApproval"]>["pending"][number]>();
  for (const request of run.autoApproval?.pending ?? []) {
    if (request.runId !== run.id) continue;
    const key = JSON.stringify([run.id, request.id, request.nodeInstance, grant?.version]);
    pending.set(key, request);
  }
  const recovery = run.acpRecovery?.entries.slice(-4) ?? [];
  const snapshotError = run.optimization?.snapshotError;
  const versionError = run.optimization?.versionError;
  return (
    <View style={styles.card} testID="workflow-auto-approval">
      <Text style={styles.section}>模型自动审批（默认关闭）</Text>
      <Text style={styles.muted}>
        仅按用户显式授权判断，服务端提交时复核授权、材料版本与剩余次数。
        {grant ? ` 已用 ${grant.used}/${grant.maxUses}` : ""}
      </Text>
      <Pressable accessibilityRole="button" onPress={() => setExpanded(!expanded)}>
        <Text style={{ color: colors.accent, fontSize: 12 }}>
          {expanded ? "收起自动审批设置" : "展开自动审批设置"}
        </Text>
      </Pressable>
      {expanded ? (
        <View style={{ gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => setEnabled(!enabled)}
            style={styles.button}
          >
            <Text style={styles.text}>{enabled ? "已开启（点击关闭）" : "已关闭（点击开启）"}</Text>
          </Pressable>
          <TextInput
            accessibilityLabel="允许的操作"
            placeholder="允许的操作，逗号分隔"
            style={styles.input}
            value={operations}
            onChangeText={setOperations}
          />
          <TextInput
            accessibilityLabel="允许的文件"
            placeholder="允许的文件或目录前缀，逗号分隔"
            style={styles.input}
            value={files}
            onChangeText={setFiles}
          />
          <TextInput
            accessibilityLabel="允许的环境"
            placeholder="允许的环境，逗号分隔"
            style={styles.input}
            value={environments}
            onChangeText={setEnvironments}
          />
          <TextInput
            accessibilityLabel="允许次数"
            placeholder="允许次数"
            style={styles.input}
            value={maxUses}
            onChangeText={setMaxUses}
          />
        </View>
      ) : null}
      <View style={styles.row}>
        <Action
          styles={styles}
          label={busy ? "保存中…" : "保存授权设置"}
          primary
          disabled={busy}
          onPress={saveGrant}
        />
        <Action styles={styles} label="撤销授权" disabled={busy} onPress={stop} />
      </View>
      {Array.from(pending, ([key, request]) => (
        <View key={key + request.materialVersion} style={{ gap: 4 }}>
          <Text style={styles.muted} selectable>
            待审 · {request.id} · 材料 {request.materialVersion}
          </Text>
          {request.items.map((item) => (
            <Text key={item.id} style={styles.muted} selectable>
              {item.id} · {item.summary}
            </Text>
          ))}
        </View>
      ))}
      {decisions.length ? (
        <View style={{ gap: 4 }}>
          {decisions.map((decision) => (
            <Text key={decision.id} style={styles.muted} selectable>
              {decision.outcome} · 来源 {decision.source}
              {decision.model ? ` · ${decision.model}` : ""} · 依据 {decision.rationale ?? "无"} ·
              材料 {decision.materialVersion.slice(0, 24)}
              {decision.receipt ? ` · 回执剩余 ${decision.receipt.remainingUses}` : ""}
            </Text>
          ))}
        </View>
      ) : null}
      {revocations.length ? (
        <View style={{ gap: 4 }}>
          {revocations.map((entry) => (
            <Text key={entry.id} style={styles.muted} selectable>
              已撤销未生效 · 来源 {entry.decision.source}
              {entry.decision.model ? ` · ${entry.decision.model}` : ""} · 依据{" "}
              {entry.decision.rationale ?? "无"} · 版本 {entry.decision.grantVersion ?? "无"} · 材料{" "}
              {entry.decision.materialVersion.slice(0, 24)}
              {entry.decision.receipt
                ? ` · 原回执剩余 ${entry.decision.receipt.remainingUses}`
                : ""}{" "}
              · 撤销于 {entry.revokedAt}
            </Text>
          ))}
        </View>
      ) : null}
      {snapshotError || versionError ? (
        <View style={{ gap: 4 }}>
          <Text accessibilityRole="alert" style={styles.danger}>
            {snapshotError ?? versionError}
          </Text>
          <Action styles={styles} label="保存并重试" disabled={busy} onPress={retry} />
        </View>
      ) : null}
      {recovery.length ? (
        <View style={{ gap: 4 }}>
          {recovery.map((entry) => (
            <Text key={entry.id} style={styles.muted} selectable>
              ACP 恢复 · {entry.branch} · 第 {entry.round} 轮/尝试 {entry.attempt} · {entry.status}{" "}
              · 原因 {entry.cause} · 探测 {probeLabel(entry.probe)}
              {entry.nextRetryAt ? ` · 下次 ${entry.nextRetryAt}` : ""}
            </Text>
          ))}
        </View>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.danger}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

function RunDetails({
  agentId,
  run,
  compact,
  live,
  styles,
  colors,
  navigation,
  markModified,
  openArtifact,
  openReview,
}: RunDetailsProps) {
  const { t } = useWorkflowTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const stopRun = useRpc(cancel);
  const revise = useRpc(reviseWorkflow);
  const requestEdit = useRpc(requestWorkflowEdit);
  const [dirty, setDirty] = useState(false);
  const [opening, setOpening] = useState(false);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [remember, setRemember] = useState<"conversation" | "workspace">();
  const plannerId = run.plannerId;
  const stopLabel = getStopLabel(run, t);
  const { disabled, stopDisabled, retryId } = runAvailability(run, busy || opening || !live);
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
  const onStop = useCallback(
    () => void act(() => stopRun({ agentId, runId: run.id, ...(retryId ? { retryId } : {}) })),
    [act, stopRun, agentId, run.id, retryId],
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
        <RunHeading run={run} colors={colors} styles={styles} />
        {(error || run.error) && (
          <Text accessibilityRole="alert" style={styles.danger}>
            {formatOptimizationMaterialError(error || run.error, t)}
          </Text>
        )}
        <WorkflowRunActions
          agentId={agentId}
          run={run}
          styles={styles}
          act={act}
          disabled={disabled}
          openAgent={navigation ? openAgent : undefined}
        />
        <CleanupWarning run={run} styles={styles} />
        <RunControls
          colors={colors}
          key={run.id + ":" + run.status}
          agentId={agentId}
          run={run}
          styles={styles}
          act={act}
          busy={busy}
          disabled={disabled || hasDraftChanges}
          remember={remember}
        >
          {stopLabel && (
            <Action
              styles={styles}
              label={stopLabel}
              disabled={stopDisabled}
              onPress={requestStop}
            />
          )}
          {plannerId && navigation && (
            <Action styles={styles} label={t("planner")} onPress={openAgent} value={plannerId} />
          )}
        </RunControls>
        {confirmingStop && hasDraftChanges && (
          <View style={styles.group}>
            <Text accessibilityRole="alert" style={styles.danger}>
              {t("discardHint")}
            </Text>
            <View style={styles.row}>
              <Action styles={styles} label={t("keep")} onPress={keepEditing} />
              <Action
                styles={styles}
                label={t("discardStop")}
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
            compact={compact}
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
        compact={compact}
        agentId={agentId}
        styles={styles}
        navigation={navigation}
        openAgent={openAgent}
        disabled={disabled}
        colors={colors}
        openArtifact={openArtifact}
        openReview={openReview}
      />
    </>
  );
}

interface RunActionProps extends Pick<RunDetailsProps, "agentId" | "run" | "styles"> {
  act: (action: () => Promise<unknown>) => Promise<void>;
  disabled: boolean;
}

function RunTarget({ run, styles }: Pick<RunActionProps, "run" | "styles">) {
  const { t } = useWorkflowTranslation();
  if (!run.target) return null;
  const branch = run.target.branch ?? (run.target.revision ? t("detachedHead") : t("noBranch"));
  return (
    <Text selectable style={styles.muted}>
      {t("workflowTarget", { directory: run.target.directory, branch })}
    </Text>
  );
}

function runSettings(run: Run, retryChoice?: boolean, optimizeChoice?: boolean) {
  const optimizationSupported = run.optimizationAvailable !== false;
  const autoOptimize = optimizeChoice ?? run.autoOptimize ?? run.definition?.autoOptimize ?? true;
  return {
    checked: retryChoice ?? run.autoRetry !== "disabled",
    optimizationSupported,
    autoOptimize,
    retrySupported: Boolean(run.definition),
  };
}

function RunControls({
  colors,
  agentId,
  run,
  styles,
  act,
  disabled,
  busy,
  remember,
  children,
}: RunActionProps & {
  colors: RunDetailsProps["colors"];
  children: ReactNode;
  busy: boolean;
  remember?: "conversation" | "workspace";
}) {
  const { t } = useWorkflowTranslation();
  const approveRun = useRpc(approve);
  const rerun = useRpc(rerunWorkflow);
  const [retryChoice, setRetryChoice] = useState<boolean>();
  const [optimizeChoice, setOptimizeChoice] = useState<boolean>();
  const { checked, optimizationSupported, autoOptimize, retrySupported } = runSettings(
    run,
    retryChoice,
    optimizeChoice,
  );
  const [optimizationRetryChoice, setOptimizationRetryChoice] = useState<boolean>();
  const optimizationRetry =
    optimizationRetryChoice ?? run.autoOptimizeRetry ?? run.autoRetry !== "disabled";
  const retryLabel = t("autoRetry");
  const toggle = useCallback(() => setRetryChoice(!checked), [checked]);
  const toggleOptimize = useCallback(() => setOptimizeChoice(!autoOptimize), [autoOptimize]);
  const toggleOptimizationRetry = useCallback(
    () => setOptimizationRetryChoice(!optimizationRetry),
    [optimizationRetry],
  );
  const approval = run.status === "approval";
  const start = useCallback(() => {
    const ref = {
      agentId,
      runId: run.id,
      autoRetry: retrySupported ? checked : undefined,
      ...(optimizationSupported ? { autoOptimize } : {}),
      ...(autoOptimize && optimizationSupported ? { autoOptimizeRetry: optimizationRetry } : {}),
    };
    void act(() => (approval ? approveRun({ ...ref, digest: run.digest, remember }) : rerun(ref)));
  }, [
    act,
    agentId,
    run.id,
    retrySupported,
    checked,
    autoOptimize,
    optimizationSupported,
    optimizationRetry,
    approval,
    approveRun,
    run.digest,
    remember,
    rerun,
  ]);
  const label = approval ? t("approve") : t("rerun");
  if (!approval && !canRerunWorkflow(run)) return <View style={styles.row}>{children}</View>;
  return (
    <View style={styles.group}>
      <RunTarget run={run} styles={styles} />
      {retrySupported && (
        <WorkflowSetting
          colors={colors}
          icon="RotateCcw"
          label={retryLabel}
          hint={run.definition ? t("autoRetryHint") : undefined}
          checked={checked}
          disabled={disabled}
          onPress={toggle}
        />
      )}
      {run.script && !run.definition && <Text style={styles.muted}>{t("pythonRetryHint")}</Text>}
      {run.script && !optimizationSupported && (
        <Text style={styles.muted}>{t("optimizationUnavailable")}</Text>
      )}
      {run.script && optimizationSupported && (
        <>
          <WorkflowSetting
            colors={colors}
            icon="Sparkles"
            label={t("autoOptimize")}
            hint={t("autoOptimizeHint")}
            checked={autoOptimize}
            disabled={disabled}
            onPress={toggleOptimize}
          />
          {autoOptimize && (
            <WorkflowSetting
              colors={colors}
              icon="TimerReset"
              label={t("optimizationRetry")}
              checked={optimizationRetry}
              disabled={disabled}
              onPress={toggleOptimizationRetry}
            />
          )}
        </>
      )}
      <View style={styles.row}>
        <Action
          styles={styles}
          label={busy && !approval ? t("starting") : label}
          primary
          disabled={disabled}
          onPress={start}
        />
        {children}
      </View>
    </View>
  );
}

function autoRetryStatus(run: Run, t: WorkflowTranslate) {
  if (run.publicationIssue === "unresolved") return t("unresolvedPublication");
  if (run.publicationIssue === "unverified") return t("unverifiedPublication");
  if (run.status === "failed" && failedAgentSteps(run).length > 1)
    return t("reviewMultipleFailures");
  if (!run.definition || run.optimization || run.autoRetry !== "enabled" || run.recovery) return;
  if (run.status === "running") return t("autoRetryEnabled");
  if (run.status === "failed") return t("autoRetrySkipped");
}

function autoOptimizeStatus(run: Run, t: WorkflowTranslate) {
  if (run.autoOptimize && run.status === "running" && !run.optimization) {
    return t("autoOptimizeEnabled");
  }
}

function WorkflowRunActions({
  agentId,
  run,
  styles,
  act,
  disabled,
  openAgent,
}: RunActionProps & { openAgent?: ActionProps["onPress"] }) {
  const { t } = useWorkflowTranslation();
  const diagnose = useRpc(diagnoseWorkflow);
  const reopen = useRpc(openWorkflow);
  const retryVersion = useRpc(retryVersionPublication);
  const retryReview = useRpc(retryOptimization);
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
  const onReview = useCallback(
    () => void act(() => reopen({ agentId, source: { kind: "history", runId: run.id } })),
    [act, agentId, reopen, run.id],
  );
  const onOpenVersion = useCallback(
    (path: string, sourceDirectory: string) =>
      void act(() => reopen({ agentId, source: { kind: "file", path, sourceDirectory } })),
    [act, agentId, reopen],
  );
  const onRetryVersion = useCallback(
    (destinationDirectory?: string, originalSourceOnly?: boolean) =>
      void act(() =>
        retryVersion({ agentId, runId: run.id, destinationDirectory, originalSourceOnly }),
      ),
    [act, agentId, retryVersion, run.id],
  );
  const onRetryReview = useCallback(
    () => void act(() => retryReview({ agentId, runId: run.id })),
    [act, agentId, retryReview, run.id],
  );
  const canResume = run.definition && findFailedAgentStep(run);
  const failed = run.mode === "workflow" && run.status === "failed";
  const retryStatus = autoRetryStatus(run, t);
  const optimizeStatus = autoOptimizeStatus(run, t);
  return (
    <>
      {retryStatus && <Text style={styles.muted}>{retryStatus}</Text>}
      {optimizeStatus && <Text style={styles.muted}>{optimizeStatus}</Text>}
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
            label={diagnosisRequested ? t("diagnoseAgain") : t("diagnose")}
            onPress={onDiagnose}
            disabled={disabled || recovering}
          />
          {run.script && (
            <Action
              styles={styles}
              label={t("reviewAgain")}
              onPress={onReview}
              disabled={disabled || recovering}
            />
          )}
        </View>
      )}
      {recovery && <RecoveryDetails run={run} styles={styles} />}
      {run.optimization && (
        <OptimizationDetails
          key={run.id}
          run={run}
          styles={styles}
          openAgent={openAgent}
          openVersion={onOpenVersion}
          retryVersion={onRetryVersion}
          retryReview={onRetryReview}
          disabled={disabled}
        />
      )}
      {failed && !recovery && diagnosisRequested && (
        <Text style={styles.muted} accessibilityLiveRegion="polite">
          {t("requested")}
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
  const { t } = useWorkflowTranslation();
  const retry = useRpc(retryWorkflowWithAi);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const runRetry = useCallback(
    (skipDiagnosis?: boolean) => {
      setBusy(true);
      setError("");
      void retry(
        skipDiagnosis
          ? { agentId, runId: run.id, skipDiagnosis: true }
          : { agentId, runId: run.id },
      )
        .catch((failure: unknown) =>
          setError(failure instanceof Error ? failure.message : String(failure)),
        )
        .finally(() => setBusy(false));
    },
    [agentId, retry, run.id],
  );
  const onRetryWithAi = useCallback(() => runRetry(), [runRetry]);
  const onRetryDirect = useCallback(() => runRetry(true), [runRetry]);
  const preferDirect = Boolean(primary && run.recovery?.status === "failed");
  return (
    <View style={styles.group}>
      <View style={styles.row}>
        <Action
          styles={styles}
          label={t("retry")}
          primary={primary && !preferDirect}
          onPress={onRetryWithAi}
          disabled={disabled || busy}
        />
        <Action
          styles={styles}
          label={t("retryDirect")}
          primary={preferDirect}
          onPress={onRetryDirect}
          disabled={disabled || busy}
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

function RetryCountdown({ at, styles }: { at: number; styles: Styles }) {
  const { t } = useWorkflowTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [at]);
  return (
    <Text style={styles.muted}>
      {t("retryCountdown", { seconds: Math.max(0, Math.ceil((at - now) / 1000)) })}
    </Text>
  );
}

function RecoveryDetails({ run, styles }: Pick<RunDetailsProps, "run" | "styles">) {
  const { t } = useWorkflowTranslation();
  const recovery = run.recovery!;
  const step = run.execution?.find(({ key }) => key === recovery.node);
  return (
    <View style={styles.card}>
      <Text style={styles.section} accessibilityLiveRegion="polite">
        {recovery.nextRetryAt === undefined ? t(`recovery.${recovery.status}`) : t("retryWaiting")}
        {step ? " · " + step.label : ""}
      </Text>
      {run.autoRetry === "used" && <Text style={styles.muted}>{t("autoRetryUsed")}</Text>}
      {step?.attempt !== undefined && (
        <Text style={styles.muted}>{t("stepAttempts", { attempts: step.attempt })}</Text>
      )}
      {recovery.nextRetryAt !== undefined && (
        <RetryCountdown at={recovery.nextRetryAt} styles={styles} />
      )}
      {(recovery.latestError || recovery.nextRetryAt !== undefined) && (
        <Text selectable style={styles.muted}>
          {recovery.latestError ?? recovery.previousError}
        </Text>
      )}
      {recovery.cause && (
        <Disclosure
          styles={styles}
          label={t("diagnosis")}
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
      {(recovery.nextRetryAt === undefined || recovery.latestError) && (
        <Disclosure styles={styles} label={t("originalError")}>
          <Text selectable style={styles.danger}>
            {recovery.previousError}
          </Text>
        </Disclosure>
      )}
    </View>
  );
}

function OptimizationProgress({
  run,
  styles,
  openAgent,
  retryReview,
  disabled,
}: Pick<RunDetailsProps, "run" | "styles"> & {
  openAgent?: ActionProps["onPress"];
  retryReview(): void;
  disabled?: boolean;
}) {
  const { t } = useWorkflowTranslation();
  const optimization = run.optimization!;
  return (
    <>
      <View style={styles.row}>
        <Text style={styles.section} accessibilityLiveRegion="polite">
          {optimization.nextRetryAt === undefined
            ? t(`optimization.${optimization.status}`)
            : t("optimizationWaiting")}
        </Text>
        {optimization.attempt !== undefined && (
          <Text style={styles.muted}>
            {t("optimizationAttempts", { attempts: optimization.attempt })}
          </Text>
        )}
        {optimization.attempt === undefined && optimization.retried && (
          <Text style={styles.muted}>
            {t("optimizationRetried", { attempts: optimization.retryCount ?? 1 })}
          </Text>
        )}
        {optimization.revision !== undefined && (
          <Text style={styles.muted}>
            {t("optimizationRevision", { revision: optimization.revision })}
          </Text>
        )}
        {optimization.agentId && openAgent && (
          <Action
            styles={styles}
            label={t("openOptimizer")}
            value={optimization.agentId}
            onPress={openAgent}
          />
        )}
      </View>
      {optimization.nextRetryAt !== undefined && (
        <RetryCountdown at={optimization.nextRetryAt} styles={styles} />
      )}
      {optimization.latestError && !optimization.error && (
        <Text selectable style={styles.muted}>
          {formatOptimizationMaterialError(optimization.latestError, t)}
        </Text>
      )}
      {run.status === "done" && optimization.status === "failed" && (
        <Action
          styles={styles}
          label={t("retryOptimization")}
          onPress={retryReview}
          disabled={disabled || run.optimizationAvailable === false}
        />
      )}
    </>
  );
}

function OptimizationDetails({
  run,
  styles,
  openAgent,
  openVersion,
  retryVersion,
  retryReview,
  disabled,
}: Pick<RunDetailsProps, "run" | "styles"> & {
  openAgent?: ActionProps["onPress"];
  openVersion?(path: string, directory: string): void;
  retryVersion?(destinationDirectory?: string, originalSourceOnly?: boolean): void;
  retryReview(): void;
  disabled?: boolean;
}) {
  const { t } = useWorkflowTranslation();
  const optimization = run.optimization!;
  const version = optimization.version;
  const onOpenVersion = useCallback(() => {
    if (version) openVersion?.(version.path, version.directory);
  }, [openVersion, version]);
  const [versionFolder, setVersionFolder] = useState("");
  const [confirmedRun, setConfirmedRun] = useState<string>();
  const originalSourceOnly = canPublishOriginalWorkflow(run);
  const confirming = originalSourceOnly && confirmedRun === run.id;
  const requestOriginal = useCallback(() => setConfirmedRun(run.id), [run.id]);
  const cancelOriginal = useCallback(() => setConfirmedRun(undefined), []);
  const onRetryVersion = useCallback(
    () => retryVersion?.(versionFolder.trim() || undefined, originalSourceOnly || undefined),
    [retryVersion, versionFolder, originalSourceOnly],
  );
  const hasCounts = [
    optimization.lessonsAdded,
    optimization.lessonsUpdated,
    optimization.scriptsAdded,
    optimization.scriptsUpdated,
  ].some((count) => count !== undefined);
  return (
    <View style={styles.card} testID="workflow-optimization-details">
      <OptimizationProgress
        run={run}
        styles={styles}
        openAgent={openAgent}
        retryReview={retryReview}
        disabled={disabled}
      />
      {optimization.version && (
        <>
          <Text selectable style={styles.text}>
            {t("savedWorkflowVersion", { version: optimization.version.version })}
          </Text>
          <Text selectable style={styles.muted}>
            {optimization.version.path}
          </Text>
          <Text style={styles.text}>{optimization.version.summary}</Text>
          <Action
            styles={styles}
            label={t("openWorkflowVersion")}
            disabled={disabled || !openVersion}
            onPress={onOpenVersion}
          />
        </>
      )}
      {optimization.versionError && (
        <>
          <Text selectable accessibilityRole="alert" style={styles.danger}>
            {optimization.versionError}
          </Text>
          <TextInput
            accessibilityLabel={t("versionDestination")}
            placeholder={t("versionDestination")}
            style={styles.input}
            value={versionFolder}
            onChangeText={setVersionFolder}
            editable={!disabled && Boolean(retryVersion)}
            autoCapitalize="none"
            autoCorrect={false}
          />
          {originalSourceOnly ? (
            <View style={styles.group}>
              <Text style={styles.muted}>{t("originalVersionExplanation")}</Text>
              {confirming ? (
                <View style={styles.row}>
                  <Action
                    styles={styles}
                    label={t("confirmOriginalVersion")}
                    disabled={disabled || !retryVersion}
                    onPress={onRetryVersion}
                  />
                  <Action styles={styles} label={t("cancel")} onPress={cancelOriginal} />
                </View>
              ) : (
                <Action
                  styles={styles}
                  label={t("saveOriginalWithAssets")}
                  disabled={disabled || !retryVersion}
                  onPress={requestOriginal}
                />
              )}
            </View>
          ) : (
            <Action
              styles={styles}
              label={t(versionFolder.trim() ? "saveVersionToFolder" : "retryVersionPublication")}
              disabled={disabled || !retryVersion}
              onPress={onRetryVersion}
            />
          )}
        </>
      )}
      {hasCounts && (
        <Text style={styles.muted}>
          {t("optimizationCounts", {
            lessonsAdded: optimization.lessonsAdded ?? 0,
            lessonsUpdated: optimization.lessonsUpdated ?? 0,
            scriptsAdded: optimization.scriptsAdded ?? 0,
            scriptsUpdated: optimization.scriptsUpdated ?? 0,
          })}
        </Text>
      )}
      {Boolean(optimization.summary) && (
        <Text selectable style={styles.text}>
          {optimization.summary}
        </Text>
      )}
      {Boolean(optimization.error) && (
        <Text selectable accessibilityRole="alert" style={styles.danger}>
          {formatOptimizationMaterialError(optimization.error, t)}
        </Text>
      )}
    </View>
  );
}

function RunOutput({
  run,
  compact,
  agentId,
  styles,
  navigation,
  openAgent,
  disabled,
  colors,
  openArtifact,
  openReview,
}: {
  run: Run;
  compact: boolean;
  agentId: string;
  styles: Styles;
  navigation: Navigation;
  openAgent: ActionProps["onPress"];
  disabled: boolean;
  colors: RunDetailsProps["colors"];
  openArtifact(selection: ArtifactSelection): void;
  openReview(step: ExecutionNode): void;
}) {
  return (
    <>
      {run.definition && run.status !== "approval" && (
        <WorkflowCanvas
          key={run.id}
          nodes={run.definition.nodes}
          allowFreePan={!compact}
          colors={colors}
          execution={run.execution}
          runStatus={run.recovery?.nextRetryAt === undefined ? run.status : "failed"}
          openReview={openReview}
        />
      )}
      <WorkflowSteps
        openReview={openReview}
        run={run}
        agentId={agentId}
        styles={styles}
        openAgent={openAgent}
        disabled={disabled}
      />
      <RunDiagnostics run={run} styles={styles} />
      {run.sharedDirectory && (
        <SharedArtifacts agentId={agentId} run={run} colors={colors} openArtifact={openArtifact} />
      )}
      <Stages run={run} styles={styles} openAgent={navigation ? openAgent : undefined} />
      <LiveResults run={run} styles={styles} navigation={navigation} openAgent={openAgent} />
      {run.mode === "swarm" && (run.posts.length > 0 || run.status === "running") && (
        <SwarmBoard agentId={agentId} run={run} styles={styles} disabled={disabled} />
      )}
      {run.mode === "swarm" && (run.needsMe?.length ?? 0) > 0 && (
        <SwarmNeedsMe
          agentId={agentId}
          run={run}
          styles={styles}
          disabled={disabled}
          openAgent={navigation ? openAgent : undefined}
        />
      )}
      {run.mode === "swarm" && run.summary && (
        <Text selectable style={styles.text}>
          {run.summary}
        </Text>
      )}
    </>
  );
}

function RunDiagnostics({ run, styles }: { run: Run; styles: Styles }) {
  const { t } = useWorkflowTranslation();
  const preflight = run.preflight;
  const delivery = run.delivery;
  const assessments = run.verificationContext
    ? classifyVerificationEvidence(run.verifications ?? [], run.verificationContext)
    : [];
  return (
    <>
      {preflight && preflight.status !== "passed" && (
        <View style={styles.card}>
          <Text style={styles.section}>{t("preflightTitle")}</Text>
          {preflight.checks
            .filter((check) => check.status !== "compatible")
            .map((check) => (
              <Text
                key={[check.nodeId, check.kind, check.target, check.message].join("-")}
                selectable
                style={check.status === "incompatible" ? styles.danger : styles.muted}
              >
                {check.label}
                {check.target ? " (" + check.target + ")" : ""} · {check.kind} · {check.status}
                {check.config ? " · " + JSON.stringify(check.config) : ""} · {check.message}
              </Text>
            ))}
        </View>
      )}
      {delivery && (
        <View style={styles.card}>
          <Text style={styles.section}>{t("deliveryTitle")}</Text>
          <Text selectable style={styles.text}>
            {deliverySummary(delivery)}
          </Text>
          {delivery.approval && (
            <Text style={styles.muted}>
              {delivery.approval.nodeKey} · {delivery.approval.output} · {delivery.approval.status}
            </Text>
          )}
          {delivery.status === "pending-push-confirmation" && (
            <Text style={styles.muted}>{t("reconcilePending")}</Text>
          )}
        </View>
      )}
      {assessments.length > 0 && (
        <View style={styles.card}>
          <Text style={styles.section}>{t("verificationTitle")}</Text>
          {assessments.map((assessment) => (
            <Text
              key={assessment.executionId}
              selectable
              style={assessment.classification === "actual-run" ? styles.text : styles.muted}
            >
              {verificationSummary([assessment])}
            </Text>
          ))}
        </View>
      )}
    </>
  );
}

function WorkflowSteps({
  openReview,
  run,
  agentId,
  styles,
  openAgent,
  disabled,
}: Pick<RunDetailsProps, "run" | "agentId" | "styles" | "openReview"> & {
  openAgent: ActionProps["onPress"];
  disabled: boolean;
}) {
  const { t } = useWorkflowTranslation();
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
      openReview={openReview}
      node={node}
      run={run}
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
          <Disclosure styles={styles} label={t("completedSteps", { total: completed.length })}>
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

function PendingReviews({
  run,
  openReview,
  styles,
}: {
  run: Run | null;
  openReview(step: ExecutionNode): void;
  styles: Styles;
}) {
  const { t } = useTranslation(reviewMessages);
  const pending =
    run?.status === "running"
      ? (run.execution?.filter(
          (step) =>
            (step.kind === "approval" || step.kind === "user-input") &&
            step.status === "waiting" &&
            step.answer === undefined,
        ) ?? [])
      : [];
  if (!pending.length || run?.publicationIssue) return null;
  return (
    <View style={styles.card} testID="workflow-pending-reviews">
      <Text style={styles.section}>
        {t("pending")} · {pending.length}
      </Text>
      {pending.map((step) => (
        <PendingReview
          key={step.key}
          step={step}
          title={reviewTitle(step, run?.execution)}
          open={openReview}
          styles={styles}
        />
      ))}
    </View>
  );
}

function PendingReview({
  title,
  step,
  open,
  styles,
}: {
  title: string;
  step: ExecutionNode;
  open(step: ExecutionNode): void;
  styles: Styles;
}) {
  const { t } = useTranslation(reviewMessages);
  const show = useCallback(() => open(step), [open, step]);
  return (
    <View style={styles.row}>
      <Action label={t("review") + " · " + title} styles={styles} primary onPress={show} />
      <Text numberOfLines={2} style={styles.muted}>
        {step.question}
      </Text>
    </View>
  );
}

function workflowStepLabel(
  run: Run,
  node: ExecutionNode,
  t: WorkflowTranslate,
  decisionLabel: (key: "approved" | "rejected") => string,
) {
  if (node.interrupted) return t("interrupted");
  if (node.kind === "approval" && node.decision !== undefined)
    return decisionLabel(node.decision ? "approved" : "rejected");
  const status = run.recovery?.nextRetryAt === undefined ? run.status : "failed";
  return stepStatus(t, node.status, status, node === sharedCleanupStep(run));
}

// eslint-disable-next-line complexity
function WorkflowExecution({
  openReview,
  node,
  run,
  openAgent,
  styles,
  retryAction,
}: {
  openReview(step: ExecutionNode): void;
  node: ExecutionNode;
  run: Run;
  openAgent: ActionProps["onPress"];
  styles: Styles;
  retryAction?: ReactNode;
}) {
  const { t } = useWorkflowTranslation();
  const { t: review } = useTranslation(reviewMessages);
  const showReceipt = useCallback(() => openReview(node), [openReview, node]);
  const member = run.members.find((item) => item.agentId === node.agentId);
  const hasDetails = [member, node.question, node.answer, node.result].some(
    (detail) => detail !== undefined && detail !== "",
  );
  return (
    <View style={styles.card} testID={"workflow-step-" + node.key}>
      <View style={styles.row}>
        <Text style={styles.section}>
          {node.kind === "shared-directory"
            ? t("createDirectory")
            : reviewTitle(node, run.execution)}
        </Text>
        {node.status === "done" &&
          node.answer !== undefined &&
          ["approval", "user-input"].includes(node.kind) && (
            <Action label={review("receipt")} styles={styles} onPress={showReceipt} />
          )}
        <Text style={styles.muted}>{workflowStepLabel(run, node, t, review)}</Text>
        {node.attempt ? (
          <Text style={styles.muted}>{t("attempt", { number: node.attempt })}</Text>
        ) : null}
        {node.iteration !== undefined && (
          <Text style={styles.muted}>{t("iteration", { number: node.iteration })}</Text>
        )}
        {node.agentId && (
          <Action label={t("openAgent")} styles={styles} value={node.agentId} onPress={openAgent} />
        )}
      </View>
      {node.switchReason && (
        <Text selectable style={styles.muted}>
          {t("switchReason")}: {node.switchReason}
        </Text>
      )}
      {node.reconcile?.status === "unknown" && (
        <Text selectable accessibilityRole="alert" style={styles.danger}>
          {t("reconcilePending")}: {node.reconcile.message}
        </Text>
      )}
      {node.close && node.close.status !== "closed" && (
        <Text selectable style={node.close.status === "unknown" ? styles.danger : styles.muted}>
          {t("sessionCloseStatus", { status: node.close.status })}
          {node.close.message ? ": " + node.close.message : ""}
        </Text>
      )}
      {node.error && (
        <Text selectable accessibilityRole="alert" style={styles.danger}>
          {node.error}
        </Text>
      )}
      {retryAction}
      {hasDetails && (
        <Disclosure
          styles={styles}
          label={t("details")}
          defaultExpanded={run.status === "running" && node.status === "waiting"}
        >
          {member && (
            <Text style={styles.muted}>
              {[member.provider, member.model, member.thinking].filter(Boolean).join(" · ")}
            </Text>
          )}
          {node.question && <Text style={styles.text}>{node.question}</Text>}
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
        </Disclosure>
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
  const { t } = useWorkflowTranslation();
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
        label={run.path ?? t("script")}
        defaultExpanded={run.status === "approval"}
      >
        {run.status !== "approval" && (
          <Text selectable style={styles.code}>
            {run.script}
          </Text>
        )}
        {run.args && (
          <Text selectable style={styles.code}>
            {t("args")} · {JSON.stringify(run.args)}
          </Text>
        )}
        {run.status === "approval" && (
          <View style={styles.group}>
            <Text style={styles.muted}>{t("exactApproval")}</Text>
            <View style={styles.row}>
              <Action
                label={t("once")}
                styles={styles}
                primary={!remember}
                onPress={chooseApproval}
              />
              <Action
                label={t("conversation")}
                styles={styles}
                primary={remember === "conversation"}
                onPress={chooseApproval}
                value="conversation"
              />
              <Action
                label={t("workspaceScope")}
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
            accessibilityLabel={t("saveFolder")}
            placeholder={t("optionalFolder")}
            placeholderTextColor={styles.muted.color}
            value={folder}
            onChangeText={setFolder}
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.input}
          />
          <TextInput
            accessibilityLabel={t("scriptPath")}
            placeholder="scripts/review.py"
            placeholderTextColor={styles.muted.color}
            value={filename}
            onChangeText={setFilename}
            style={styles.input}
          />
          <View style={styles.row}>
            <Action
              label={t("copy")}
              styles={styles}
              onPress={onSave}
              disabled={disabled || !filename.trim()}
            />
          </View>
          {Boolean(saved) && (
            <Text accessibilityLiveRegion="polite" style={styles.muted}>
              {t("saved", { path: saved })}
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
  const { t } = useWorkflowTranslation();
  return (
    <>
      {" "}
      {run.mode === "workflow" &&
        run.phases &&
        [
          { name: t("workflow"), index: -1 },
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
                        {t(
                          `member.${
                            run.members.find(
                              (m) => m.agentId === turn.agentId && m.status === "permission",
                            )?.status ?? turn.status
                          }`,
                        )}
                      </Text>
                      {navigation && turn.agentId && (
                        <Action
                          label={t("open")}
                          styles={styles}
                          value={turn.agentId}
                          onPress={openAgent}
                        />
                      )}
                    </View>
                    {turn.summary && (
                      <Disclosure styles={styles} label={t("summary")}>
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
              <Text selectable style={styles.muted}>
                {[
                  capabilityLabel(m.capabilities),
                  m.capabilities?.permissionMode,
                  m.usage
                    ? `用量：${[
                        m.usage.inputTokens !== undefined
                          ? `输入 ${m.usage.inputTokens}`
                          : "输入未采集",
                        m.usage.outputTokens !== undefined
                          ? `输出 ${m.usage.outputTokens}`
                          : "输出未采集",
                        m.usage.totalCostUsd !== undefined
                          ? `成本 $${m.usage.totalCostUsd}`
                          : "成本未采集",
                      ].join(" / ")}`
                    : "用量：未采集 / 不支持",
                  m.verdict
                    ? `验证：${m.verdict.approved ? "通过" : "未通过"} · 修订 ${m.verdict.revision} · ${
                        m.verdict.evidence?.unverified?.length ? "未验证" : "已附证据"
                      }`
                    : undefined,
                ]
                  .filter(Boolean)
                  .join(" · ")}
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

function capabilityLabel(
  capabilities: NonNullable<Run["members"][number]["capabilities"]> | undefined,
) {
  if (!capabilities) return undefined;
  let mode = "";
  if (capabilities.readOnly) mode = capabilities.enforced ? "（已强制）" : "（未强制）";
  const parts = [`${capabilities.readOnly ? "只读" : "可写"}${mode}`];
  if (capabilities.toolsAllow?.length) parts.push(`允许工具 ${capabilities.toolsAllow.join(", ")}`);
  if (capabilities.toolsDeny?.length) parts.push(`禁止工具 ${capabilities.toolsDeny.join(", ")}`);
  if (capabilities.toolsEnforced !== undefined)
    parts.push(capabilities.toolsEnforced ? "工具策略已映射" : "工具策略未强制");
  if (capabilities.notes?.length) parts.push(...capabilities.notes);
  return parts.join(" · ");
}

function SwarmNeedsMe({
  agentId,
  run,
  styles,
  disabled,
  openAgent,
}: Pick<RunDetailsProps, "agentId" | "run" | "styles"> & {
  disabled: boolean;
  openAgent?: ActionProps["onPress"];
}) {
  const post = useRpc(sendPost);
  const [replying, setReplying] = useState<string>();
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const send = useCallback(
    async (memberId?: string) => {
      if (!text.trim()) return;
      setError("");
      try {
        await post({ agentId, runId: run.id, to: memberId, text: text.trim() });
        setText("");
        setReplying(undefined);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [agentId, post, run.id, text],
  );
  const startReply = useCallback((id?: string) => {
    if (!id) return;
    setReplying(id);
    setText("");
  }, []);
  const submitReply = useCallback(
    (memberId?: string) => {
      void send(memberId);
    },
    [send],
  );
  return (
    <View style={styles.card} testID="swarm-needs-me">
      <Text style={styles.section}>需要我处理（needs-me）</Text>
      {(run.needsMe ?? []).map((item) => {
        const member = item.memberId
          ? run.members.find((candidate) => candidate.id === item.memberId)
          : undefined;
        return (
          <View key={item.id} style={styles.entry}>
            <Text style={item.status === "open" ? styles.text : styles.muted}>
              [{item.kind}] {item.summary} · {item.status === "open" ? "待处理" : "已处理"}
            </Text>
            <View style={styles.row}>
              {item.status === "open" && run.status === "running" && (
                <Action styles={styles} label="回复" value={item.id} onPress={startReply} />
              )}
              {openAgent && member?.agentId && (
                <Action
                  styles={styles}
                  label="打开 Agent"
                  value={member.agentId}
                  onPress={openAgent}
                />
              )}
            </View>
            {replying === item.id && (
              <>
                <TextInput
                  accessibilityLabel={`回复 @${item.memberId ?? "coordinator"}`}
                  placeholder="输入回复内容"
                  placeholderTextColor={styles.muted.color}
                  value={text}
                  onChangeText={setText}
                  style={styles.input}
                />
                <Action
                  styles={styles}
                  label="发送回复"
                  primary
                  disabled={disabled || !text.trim()}
                  value={item.memberId}
                  onPress={submitReply}
                />
              </>
            )}
          </View>
        );
      })}
      {Boolean(error) && (
        <Text accessibilityRole="alert" style={styles.danger}>
          {error}
        </Text>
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
    runHeader: {
      padding: compact ? 10 : 14,
      flexDirection: "row",
      alignItems: "center",
      flexWrap: "wrap",
      gap: 10,
      backgroundColor: colors.surface1,
      borderRadius: 10,
    },
    runIdentity: { flexDirection: "row", alignItems: "center", gap: 8, flexGrow: 1 },
    runStatus: { flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%" },
    request: { flexBasis: "100%", flexShrink: 1, color: colors.foreground, lineHeight: 20 },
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
