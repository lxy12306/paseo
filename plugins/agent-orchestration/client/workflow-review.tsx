/* eslint-disable react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-array-as-prop -- Each control binds to a field in this tab's draft. */
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRunSubscription } from "./use-run-subscription.js";
import { useWorkflowTranslation } from "./workflow-messages.js";
import { z } from "zod";
import {
  defineTranslations,
  useTranslation,
  useRpc,
  useTabState,
  useWorkspaceLayout,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Markdown, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { answerInput, cancel, listArtifacts, readArtifact, type Run } from "../shared/contracts.js";
import {
  answerLimit,
  approvalNumber,
  fieldValid,
  legacyDecision,
  parseDecision,
  type ApprovalDecision,
  type InputNode,
} from "../shared/approval.js";
import {
  findWorkflowNode,
  type ApprovalField,
  type ExecutionNode,
} from "../shared/workflow-definition.js";

export const REVIEW_PANEL = "workflow-review";
export const reviewParams = z.object({
  agentId: z.string().min(1),
  runId: z.uuid(),
  node: z.string().min(1),
});
type Props = PluginWorkspacePanelProps<z.infer<typeof reviewParams>>;
type Styles = ReturnType<typeof makeStyles>;
const draftSchema = z.object({
  custom: z.boolean().optional(),
  answer: z.string(),
  comment: z.string(),
  fields: z.record(z.string(), z.string()),
});
const emptyDraft: z.infer<typeof draftSchema> = { answer: "", comment: "", fields: {} };

export const reviewMessages = defineTranslations({
  resources: {
    en: {
      pending: "Needs your input",
      review: "Review",
      receipt: "View response",
      workflow: "Back to workflow",
      waiting: "Awaiting decision",
      paused: "Review paused while AI diagnoses a failed step.",
      approved: "Approved",
      rejected: "Rejected",
      submitted: "Answer submitted",
      closed: "This step is no longer waiting for input.",
      stale: "This run is no longer current. Open the workflow to review its latest steps.",
      loading: "Connecting…",
      files: "Review files",
      refresh: "Refresh files",
      empty: "This file is empty.",
      noFiles: "There are no shared files yet.",
      tooLong: "The combined response is too long. Shorten your answers to confirm.",
      loadingFiles: "Loading files…",
      answer: "Workflow answer",
      submit: "Submit answer",
      decision: "Your decision",
      confirm: "Confirm",
      reject: "Reject",
      stop: "Reject and stop",
      stopHint: "Rejecting stops the workflow.",
      continueHint: "Rejecting sends the decision to the next step.",
      comment: "Comment (optional)",
      optional: "Optional",
      yes: "Yes",
      no: "No",
      invalid: "Enter a valid number.",
      submitting: "Submitting…",
      missing: "Complete the required fields to confirm.",
      clear: "Clear selection",
      manual: "Write a custom answer",
      quick: "Use decision buttons",
    },
    "zh-CN": {
      pending: "待处理",
      review: "查看审批",
      receipt: "查看回执",
      workflow: "返回工作流",
      waiting: "等待审批",
      paused: "AI 正在诊断失败的步骤，暂时无法提交。",
      approved: "已通过",
      rejected: "已拒绝",
      submitted: "已提交",
      closed: "此节点已结束，不能再提交。",
      stale: "这次运行已经结束，请返回工作流查看最新进度。",
      loading: "正在连接…",
      files: "审批材料",
      refresh: "刷新材料",
      empty: "文件内容为空。",
      noFiles: "暂无共享文件。",
      tooLong: "答复总长度超出限制，请精简后再确定。",
      loadingFiles: "正在读取材料…",
      answer: "填写答复",
      submit: "确定",
      decision: "审批意见",
      confirm: "确定",
      reject: "拒绝",
      stop: "拒绝并停止",
      stopHint: "拒绝后，工作流将停止。",
      continueHint: "拒绝后，下一节点将收到拒绝结果。",
      comment: "补充说明（选填）",
      optional: "选填",
      yes: "是",
      no: "否",
      invalid: "请输入有效数字。",
      submitting: "正在提交…",
      missing: "请先填写必填项。",
      clear: "清除选择",
      manual: "自定义答复",
      quick: "使用审批按钮",
    },
  },
});

export function reviewTitle(step: ExecutionNode, execution?: ExecutionNode[]) {
  const peers = execution?.filter((entry) => entry.label === step.label);
  if (!peers || peers.length < 2) return step.label;
  return step.label + " · " + (peers.findIndex((entry) => entry.key === step.key) + 1);
}

// eslint-disable-next-line complexity
export function WorkflowReview(props: Props) {
  const {
    params: { agentId, runId, node },
    workspaceId,
    tab,
    theme: { colors },
    layout,
  } = props;
  const workspace = useWorkspaceLayout(workspaceId);
  const { t } = useTranslation(reviewMessages);
  const [run, setRun] = useState<Run | null>();
  const connection = useRunSubscription(agentId, setRun, runId);
  const { live } = connection;
  const step = run?.id === runId ? run.execution?.find((entry) => entry.key === node) : undefined;
  const definition = step && run?.definition && findWorkflowNode(run.definition.nodes, step.nodeId);
  const styles = useMemo(() => makeStyles(colors, layout.compact), [colors, layout.compact]);
  const { setTitle, setModified } = tab;
  const title = step && reviewTitle(step, run?.execution);
  useEffect(() => {
    if (title) setTitle(title);
  }, [title, setTitle]);
  const current =
    run?.id === runId &&
    step &&
    (definition?.kind === "approval" || definition?.kind === "user-input");
  const waiting = Boolean(current && step?.status === "waiting" && step.answer === undefined);
  const confirmed = Boolean(live && current && step.status === "done" && step.answer !== undefined);
  const target = JSON.stringify([workspaceId, agentId, runId, node, tab.id]);
  const pendingTarget = useRef<string | null>(null);
  useEffect(() => {
    if (live && run !== undefined && !current) setModified(false);
  }, [live, run, current, setModified]);
  useEffect(() => {
    // Duplicate run snapshots must not cancel the frame or replace its focus snapshot.
    if (waiting || pendingTarget.current !== target) {
      pendingTarget.current = waiting ? target : null;
      return;
    }
    if (!confirmed) return;
    pendingTarget.current = null;
    const snapshot = workspace.get();
    if (!snapshot.tabs.some((entry) => entry.id === tab.id)) return;
    setModified(false);
    // Keep the receipt open if the user is reading it or returns before the frame.
    if (snapshot.focusedTabId === tab.id) return;
    const frame = requestAnimationFrame(() => {
      const latest = workspace.get();
      if (!latest.tabs.some((entry) => entry.id === tab.id)) return;
      if (latest.focusedTabId === tab.id) return;
      workspace.close(tab.id);
    });
    return () => cancelAnimationFrame(frame);
  }, [confirmed, setModified, tab.id, target, waiting, workspace]);
  return (
    <View style={styles.page} testID="workflow-review">
      <View style={styles.nav}>
        <Button
          styles={styles}
          label={t("workflow")}
          onPress={() => workspace.open({ panelId: "orchestration", params: { agentId } })}
        />
        {current && (
          <Text numberOfLines={1} style={styles.context}>
            {run.request}
          </Text>
        )}
      </View>
      <ReviewConnection connection={connection} run={current ? run : undefined} styles={styles} />
      {current ? (
        <ReviewBody
          key={JSON.stringify([agentId, runId, node])}
          {...props}
          definition={definition}
          step={step}
          live={live}
          run={run}
          styles={styles}
        />
      ) : (
        <Text style={styles.notice}>{live && run !== undefined ? t("stale") : t("loading")}</Text>
      )}
    </View>
  );
}

function ReviewConnection({
  connection,
  run,
  styles,
}: {
  connection: ReturnType<typeof useRunSubscription>;
  run?: Run;
  styles: Styles;
}) {
  const { t: workflowText } = useWorkflowTranslation();
  const { subscription, canReconnect, reconnect } = connection;
  return (
    <>
      {subscription.status === "error" && (
        <Text accessibilityRole="alert" style={styles.danger}>
          {subscription.error.message}
        </Text>
      )}
      {run?.publicationIssue && (
        <Text selectable accessibilityRole="alert" style={styles.danger}>
          {workflowText(
            run.publicationIssue === "unverified"
              ? "unverifiedPublication"
              : "unresolvedPublication",
          )}{" "}
          {run.error}
        </Text>
      )}
      {canReconnect(run) && (
        <Button styles={styles} label={workflowText("reconnect")} onPress={reconnect} />
      )}
    </>
  );
}

function typedValue(field: ApprovalField, raw: string) {
  if (!raw.trim()) return undefined;
  if (field.type === "number") return approvalNumber(raw);
  if (field.type === "boolean") return raw === "true";
  return raw;
}

type Draft = z.infer<typeof draftSchema>;
type ReviewProps = Props & {
  definition: InputNode;
  step: ExecutionNode;
  run: Run;
  live: boolean;
  styles: Styles;
};

function useReviewFiles(
  { agentId, runId, node }: Props["params"],
  definition: InputNode,
  revision: number,
  enabled: boolean,
) {
  const read = useRpc(readArtifact);
  const list = useRpc(listArtifacts);
  const [selected, setSelected] = useState("");
  const client = useQueryClient();
  const queryKey = useMemo(
    () => ["workflow-review-files", agentId, runId, node, revision, selected],
    [agentId, runId, node, revision, selected],
  );
  useEffect(() => {
    if (!enabled) void client.cancelQueries({ queryKey, exact: true });
  }, [client, enabled, queryKey]);
  const files = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const ref = { agentId, runId };
      const declared = definition.inputs ?? [];
      const names = declared.length
        ? [...new Set(declared)]
        : (await list(ref)).files.filter((name) => name !== definition.output);
      signal.throwIfAborted();
      const active = names.includes(selected)
        ? selected
        : (names.find((name) => definition.question.includes(name)) ?? names[0]);
      const paths = declared.length ? names : [active].filter(Boolean);
      const previews = await Promise.all(
        paths.map(async (path) => {
          try {
            const { contents, revision: fileRevision } = await read({ ...ref, path });
            return { path, contents, revision: fileRevision };
          } catch (cause) {
            return {
              path,
              revision: undefined,
              contents: undefined,
              error: cause instanceof Error ? cause.message : String(cause),
            };
          }
        }),
      );
      return { names, active, previews };
    },
    enabled,
    retry: false,
    networkMode: "always",
    refetchOnWindowFocus: false,
  });
  const { names = [], active, previews = [] } = files.data ?? {};
  const requiredFiles = Boolean(definition.inputs?.length);
  const ready =
    !requiredFiles ||
    (files.isSuccess && !files.isFetching && previews.every((item) => item.revision));

  const revisions =
    requiredFiles && ready
      ? Object.fromEntries(previews.map((file) => [file.path, file.revision!]))
      : undefined;
  return {
    ready,
    revisions,
    files,
    names,
    active,
    previews,
    setSelected,
  };
}

function buildResponse(definition: InputNode, draft: Draft) {
  const approval = definition.kind === "approval";
  const fields = approval ? (definition.fields ?? []) : [];
  const values: ApprovalDecision["values"] = {};
  for (const field of fields) {
    const raw = Object.hasOwn(draft.fields, field.key) ? draft.fields[field.key] : "";
    const value = typedValue(field, raw);
    if (value !== undefined) values[field.key] = value;
  }
  const valid = approval
    ? fields.every((field) =>
        fieldValid(field, Object.hasOwn(values, field.key) ? values[field.key] : undefined),
      )
    : true;
  const comment = draft.comment.trim() || undefined;
  const confirm = approval ? JSON.stringify({ approved: true, values, comment }) : draft.answer;
  const reject = JSON.stringify({ approved: false, values: {}, comment });
  return { valid, confirm, reject, fields };
}

function useReview(props: ReviewProps) {
  const {
    params: { agentId, runId, node },
    tab,
    definition,
    step,
    live,
    run,
    revision,
  } = props;

  const [draft, saveDraft] = useTabState(tab, draftSchema, emptyDraft);
  const { setModified } = tab;
  const [busy, setBusy] = useState(false);
  const posting = useRef(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const submit = useRpc(answerInput);
  const stop = useRpc(cancel);
  const approval = definition.kind === "approval";
  const waiting =
    run.status === "running" && step.status === "waiting" && step.answer === undefined && !sent;
  const disabled =
    !waiting || busy || !live || !!run.publicationIssue || run.recovery?.status === "diagnosing";
  const dirty = !!(draft.answer || draft.comment || Object.values(draft.fields).some(Boolean));
  useEffect(() => {
    setModified(waiting && dirty);
  }, [setModified, dirty, waiting]);

  const materials = useReviewFiles(
    props.params,
    definition,
    revision,
    live && waiting && !run.publicationIssue,
  );
  const legacy = useMemo(
    () =>
      definition.kind === "user-input" && run.definition
        ? legacyDecision(run.definition.nodes, definition)
        : undefined,
    [definition, run.definition],
  );
  const custom = draft.custom ?? Boolean(draft.answer);
  const quick = custom ? undefined : legacy;
  const response = buildResponse(definition, draft);
  const { fields } = response;
  const answers = quick ?? response;
  const tooLong = answers.confirm.length > answerLimit;
  const valid = !tooLong && (Boolean(quick) || response.valid);
  const { ready } = materials;
  async function respond(approved: boolean) {
    if (disabled || posting.current || (approved && (!valid || !ready))) return;
    posting.current = true;
    setBusy(true);
    setError("");
    try {
      if (!quick && !approval && !approved) await stop({ agentId, runId, waitingNode: node });
      else {
        const answer = approved ? answers.confirm : answers.reject;
        const revisions = approved ? materials.revisions : undefined;
        await submit({ agentId, runId, node, answer, revisions });
      }
      setSent(true);
      saveDraft(emptyDraft);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      posting.current = false;
      setBusy(false);
    }
  }

  function refresh() {
    setError("");
    if (live && waiting && !run.publicationIssue) void materials.files.refetch();
  }
  return {
    respond,
    refresh,
    refreshDisabled: !live || !waiting || !!run.publicationIssue,
    materials,
    approval,
    waiting,
    disabled,
    draft,
    saveDraft,
    fields,
    valid,
    tooLong,
    busy,
    error,
    ready,
    sent,
    legacy,
    quick,
    setCustom: (enabled: boolean) => saveDraft({ ...draft, custom: enabled }),
  };
}
type ReviewState = ReturnType<typeof useReview>;

function useReceipt(
  { step, definition, run }: ReviewProps,
  { waiting, approval, sent }: ReviewState,
) {
  const { t } = useTranslation(reviewMessages);
  const done = step.status === "done";
  const recorded =
    done && definition.kind === "approval" && step.answer !== undefined
      ? parseDecision(definition, step.answer)
      : undefined;
  let status = t("closed");
  if (waiting) status = t(approval ? "waiting" : "pending");
  if (waiting && run.recovery?.status === "diagnosing") status = t("paused");
  if (sent && run.status === "running") status = t("submitting");
  if (done && step.answer !== undefined) status = t("submitted");
  if (recorded) status = t(recorded.approved ? "approved" : "rejected");
  if (step.status === "failed" && step.error) status = step.error;
  return { done, recorded, status };
}

function ReviewBody(props: ReviewProps) {
  const { step, definition, styles } = props;
  const state = useReview(props);
  const { waiting } = state;
  const { done, recorded, status } = useReceipt(props, state);
  const error = waiting ? state.error : props.run.status === "canceled" && props.run.error;
  const [wide, setWide] = useState(false);
  return (
    <View style={styles.body} onLayout={(event) => setWide(event.nativeEvent.layout.width >= 800)}>
      <ScrollView
        style={styles.body}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.stack}>
          <Text
            accessibilityLiveRegion="polite"
            style={[
              styles.status,
              waiting && styles.pending,
              recorded && (recorded.approved ? styles.success : styles.danger),
            ]}
          >
            {status}
          </Text>
          <Text accessibilityRole="header" style={styles.title}>
            {step.label}
          </Text>
          <Text selectable style={styles.question}>
            {definition.question}
          </Text>
        </View>
        {waiting ? (
          <View style={wide ? styles.columns : styles.stack}>
            <ReviewFiles wide={wide} styles={styles} definition={definition} state={state} />
            <ReviewForm wide={wide} styles={styles} definition={definition} state={state} />
          </View>
        ) : (
          <ReviewReceipt
            styles={styles}
            fields={state.fields}
            recorded={recorded}
            answer={done ? step.answer : undefined}
          />
        )}
      </ScrollView>
      {Boolean(error) && (
        <Text selectable accessibilityRole="alert" style={styles.danger}>
          {error}
        </Text>
      )}
      {waiting && <ReviewFooter styles={styles} state={state} />}
    </View>
  );
}

interface SectionProps {
  wide: boolean;
  styles: Styles;
  definition: InputNode;
  state: ReviewState;
}
function ReviewFiles({ wide, styles, definition, state }: SectionProps) {
  const { t } = useTranslation(reviewMessages);
  const {
    materials: { files, names, active, previews, setSelected },
    refresh,
  } = state;
  return (
    <View style={[styles.section, wide && styles.materials]}>
      <View style={styles.row}>
        <Text style={styles.heading}>{t("files")}</Text>
        <Button
          label={t("refresh")}
          disabled={state.refreshDisabled || files.isFetching}
          styles={styles}
          onPress={() => {
            refresh();
          }}
        />
      </View>
      {files.isFetching && <Text style={styles.muted}>{t("loadingFiles")}</Text>}
      {files.isSuccess && !files.isFetching && !names.length && (
        <Text style={styles.muted}>{t("noFiles")}</Text>
      )}
      {files.error && (
        <Text accessibilityRole="alert" style={styles.danger}>
          {files.error.message}
        </Text>
      )}
      {!definition.inputs?.length && names.length > 1 && (
        <View style={styles.row}>
          {names.map((name) => (
            <Button
              label={name}
              key={name}
              selected={active === name}
              styles={styles}
              onPress={() => setSelected(name)}
            />
          ))}
        </View>
      )}
      {previews.map((file) => (
        <View style={styles.file} key={file.path}>
          <Text selectable style={styles.fileName}>
            {file.path}
          </Text>
          {file.error !== undefined ? (
            <Text accessibilityRole="alert" style={styles.danger}>
              {file.error}
            </Text>
          ) : (
            <Preview path={file.path} contents={file.contents ?? ""} styles={styles} />
          )}
        </View>
      ))}
    </View>
  );
}

function ReviewForm({ wide, styles, definition, state }: SectionProps) {
  const { t } = useTranslation(reviewMessages);
  const { draft, saveDraft, fields, disabled, approval, legacy, quick, setCustom } = state;
  const routesRejection =
    Boolean(quick) || (definition.kind === "approval" && definition.onReject === "continue");
  return (
    <View style={[styles.section, wide && styles.form]}>
      <Text style={styles.heading}>{t(approval || quick ? "decision" : "answer")}</Text>
      {fields.map((field) => (
        <ReviewField
          key={field.key}
          field={field}
          styles={styles}
          disabled={disabled}
          value={Object.hasOwn(draft.fields, field.key) ? draft.fields[field.key] : ""}
          change={(value) =>
            saveDraft({ ...draft, fields: { ...draft.fields, [field.key]: value } })
          }
        />
      ))}
      {approval && <Text style={styles.text}>{t("comment")}</Text>}
      {!quick && (
        <TextInput
          accessibilityLabel={t(approval ? "comment" : "answer")}
          multiline
          style={[styles.input, styles.multiline]}
          editable={!disabled}
          maxLength={approval ? 6000 : answerLimit}
          value={approval ? draft.comment : draft.answer}
          onChangeText={(value) =>
            saveDraft({ ...draft, [approval ? "comment" : "answer"]: value })
          }
        />
      )}
      <Text style={styles.muted}>{t(routesRejection ? "continueHint" : "stopHint")}</Text>
      {legacy && (
        <Button
          styles={styles}
          label={t(quick ? "manual" : "quick")}
          disabled={disabled}
          onPress={() => setCustom(Boolean(quick))}
        />
      )}
    </View>
  );
}

function ReviewReceipt({
  styles,
  fields,
  recorded,
  answer,
}: {
  styles: Styles;
  fields: ApprovalField[];
  recorded?: ApprovalDecision;
  answer?: string;
}) {
  const { t } = useTranslation(reviewMessages);
  if (!answer || (recorded && !recorded.comment && !Object.keys(recorded.values).length))
    return null;
  return (
    <View style={styles.section}>
      {recorded ? (
        <>
          {fields.map(
            (field) =>
              Object.hasOwn(recorded.values, field.key) && (
                <View key={field.key} style={styles.stack}>
                  <Text style={styles.muted}>{field.label}</Text>
                  <Text selectable style={styles.text}>
                    {typeof recorded.values[field.key] === "boolean"
                      ? t(recorded.values[field.key] ? "yes" : "no")
                      : String(recorded.values[field.key])}
                  </Text>
                </View>
              ),
          )}
          {Boolean(recorded.comment) && (
            <Text selectable style={styles.text}>
              {recorded.comment}
            </Text>
          )}
        </>
      ) : (
        <Text selectable style={styles.text}>
          {answer}
        </Text>
      )}
    </View>
  );
}

function ReviewFooter({ styles, state }: { styles: Styles; state: ReviewState }) {
  const { t } = useTranslation(reviewMessages);
  const { valid, disabled, busy, ready, respond } = state;
  const approval = state.approval || Boolean(state.quick);
  return (
    <View style={styles.footer}>
      {state.tooLong && (
        <Text accessibilityRole="alert" style={styles.danger}>
          {t("tooLong")}
        </Text>
      )}
      {approval && !valid && !state.tooLong && <Text style={styles.muted}>{t("missing")}</Text>}
      <View style={styles.actions}>
        <Button
          label={t(approval ? "reject" : "stop")}
          styles={styles}
          danger
          disabled={disabled}
          onPress={() => void respond(false)}
        />
        <Button
          label={busy ? t("submitting") : t(approval ? "confirm" : "submit")}
          styles={styles}
          primary
          disabled={disabled || !valid || !ready}
          onPress={() => void respond(true)}
        />
      </View>
    </View>
  );
}

function ReviewField({
  field,
  value,
  change,
  styles,
  disabled,
}: {
  field: ApprovalField;
  value: string;
  change(value: string): void;
  styles: Styles;
  disabled: boolean;
}) {
  const { t } = useTranslation(reviewMessages);
  const options = field.type === "boolean" ? ["true", "false"] : field.options;
  return (
    <View style={styles.stack}>
      <Text style={styles.text}>
        {field.label}
        {field.required === false ? " · " + t("optional") : " *"}
      </Text>
      {options ? (
        <View style={styles.row}>
          {options.map((option) => (
            <Button
              key={option}
              label={field.type === "boolean" ? t(option === "true" ? "yes" : "no") : option}
              styles={styles}
              selected={option === value}
              disabled={disabled}
              onPress={() => change(option)}
            />
          ))}
          {Boolean(value) && field.required === false && (
            <Button
              styles={styles}
              label={t("clear")}
              disabled={disabled}
              onPress={() => change("")}
            />
          )}
        </View>
      ) : (
        <TextInput
          accessibilityLabel={field.label}
          style={styles.input}
          editable={!disabled}
          value={value}
          onChangeText={change}
          maxLength={20000}
          keyboardType={field.type === "number" ? "numeric" : "default"}
        />
      )}
      {field.type === "number" &&
        Boolean(value.trim()) &&
        !fieldValid(field, typedValue(field, value)) && (
          <Text style={styles.danger}>{t("invalid")}</Text>
        )}
    </View>
  );
}

function Preview({ path, contents, styles }: { path: string; contents: string; styles: Styles }) {
  const { t } = useTranslation(reviewMessages);
  if (!contents) return <Text style={styles.muted}>{t("empty")}</Text>;
  if (/\.(md|markdown)$/i.test(path)) return <Markdown>{contents}</Markdown>;
  return (
    <Text selectable style={styles.code}>
      {contents}
    </Text>
  );
}

function Button({
  styles,
  label,
  onPress,
  disabled,
  primary,
  danger,
  selected,
}: {
  styles: Styles;
  label: string;
  onPress(): void;
  disabled?: boolean;
  primary?: boolean;
  danger?: boolean;
  selected?: boolean;
}) {
  const accessibilityState = useMemo(() => ({ disabled, selected }), [disabled, selected]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      disabled={disabled}
      style={[
        styles.button,
        selected && styles.selected,
        primary && styles.primary,
        disabled && styles.disabled,
      ]}
      onPress={onPress}
    >
      <Text
        style={[
          styles.buttonLabel,
          selected && styles.selectedText,
          primary && styles.primaryText,
          danger && styles.danger,
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function makeStyles(colors: Props["theme"]["colors"], compact: boolean) {
  const padding = compact ? 14 : 24;
  return StyleSheet.create({
    page: { flex: 1, backgroundColor: colors.surface0 },
    body: { flex: 1, minHeight: 0 },
    nav: {
      flexDirection: "row",
      gap: 16,
      paddingHorizontal: padding,
      paddingVertical: 12,
      alignItems: "center",
      borderBottomWidth: 1,
      borderColor: colors.border,
    },
    context: { flex: 1, color: colors.foregroundMuted, fontSize: 13 },
    content: { padding, gap: 22, maxWidth: 1160, width: "100%", alignSelf: "center" },
    columns: { flexDirection: "row", gap: 20, alignItems: "flex-start" },
    stack: { gap: 9 },
    title: { fontSize: compact ? 22 : 26, fontWeight: "600", color: colors.foreground },
    question: { fontSize: 16, lineHeight: 24, color: colors.foreground },
    notice: { padding, color: colors.foregroundMuted },
    status: { fontSize: 13, fontWeight: "600", color: colors.foregroundMuted },
    pending: { color: colors.statusWarning },
    success: { color: colors.statusSuccess },
    section: {
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      padding: compact ? 14 : 18,
      gap: 16,
    },
    form: { flex: 4, minWidth: 300 },
    materials: { flex: 6, minWidth: 0 },
    heading: { fontSize: 16, fontWeight: "600", color: colors.foreground, flexGrow: 1 },
    row: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
    file: { borderTopWidth: 1, borderColor: colors.border, paddingTop: 12, gap: 10, minWidth: 0 },
    fileName: { fontSize: 13, color: colors.foregroundMuted, fontWeight: "600" },
    code: { fontSize: 13, fontFamily: "monospace", color: colors.foreground, lineHeight: 20 },
    text: { fontSize: 14, color: colors.foreground, fontWeight: "500" },
    muted: { fontSize: 13, color: colors.foregroundMuted, lineHeight: 19 },
    danger: { color: colors.statusDanger },
    input: {
      borderRadius: 7,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface0,
      padding: 10,
      color: colors.foreground,
      minHeight: 40,
    },
    multiline: { minHeight: 88, textAlignVertical: "top" },
    footer: {
      paddingHorizontal: padding,
      paddingVertical: 14,
      borderTopWidth: 1,
      borderColor: colors.border,
      gap: 9,
      backgroundColor: colors.surface0,
    },
    actions: { flexDirection: "row", gap: 10, justifyContent: "flex-end", flexWrap: "wrap" },
    button: {
      alignItems: "center",
      justifyContent: "center",
      borderWidth: 1,
      borderRadius: 8,
      paddingHorizontal: 14,
      paddingVertical: 9,
      minHeight: 36,
      maxWidth: "100%",
      backgroundColor: colors.surface0,
      borderColor: colors.border,
    },
    buttonLabel: { fontWeight: "500", fontSize: 14, color: colors.foreground },
    selected: { borderColor: colors.accent, backgroundColor: colors.surface2 },
    selectedText: { color: colors.accent, fontWeight: "600" },
    primary: { backgroundColor: colors.accent, borderColor: colors.accent, minWidth: 110 },
    primaryText: { color: colors.accentForeground, fontWeight: "600" },
    disabled: { opacity: 0.45 },
  });
}
