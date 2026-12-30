/* eslint-disable react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-array-as-prop, react-perf/jsx-no-new-object-as-prop, jsx-max-depth, no-nested-ternary -- The card binds handlers to its own pending request. */
import { useLayoutEffect, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput as NativeTextInput,
  type TextInputKeyPressEvent,
  useWindowDimensions,
  View,
} from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { answerInput, listArtifacts, readArtifact, type Run } from "../shared/contracts.js";
import { approvalNumber, fieldValid } from "../shared/approval.js";
import type { ApprovalField } from "../shared/workflow-definition.js";
import {
  approvalPresentation,
  explicitApprovalAnswer,
  pendingRequestStore,
  usePendingRequests,
  type PendingRequestState,
} from "./pending-requests.js";

type Colors = Record<string, string>;

function handleApprovalFieldKey(event: TextInputKeyPressEvent) {
  const key = event.nativeEvent;
  if (Platform.OS !== "web" || !(key instanceof KeyboardEvent)) return;
  if (key.key !== "End" || key.shiftKey || key.ctrlKey || key.altKey || key.metaKey) return;
  if (!key.cancelable || key.defaultPrevented || key.isComposing || key.keyCode === 229) return;
  const input = key.target;
  if (
    !(input instanceof HTMLInputElement) ||
    input.type !== "text" ||
    input.readOnly ||
    input.disabled
  )
    return;
  if (!Object.is(input, event.currentTarget) || input.ownerDocument.activeElement !== input) return;
  // On macOS the browser can scroll the enclosing card even when the caret is already at the end.
  event.preventDefault();
  input.setSelectionRange(input.value.length, input.value.length);
}

function fieldValue(field: ApprovalField, raw: string) {
  if (!raw.trim()) return undefined;
  if (field.type === "number") return approvalNumber(raw);
  if (field.type === "boolean") return raw === "true";
  return raw;
}

function requestAnswer(
  state: PendingRequestState,
  approved: boolean,
  values: Record<string, string | number | boolean>,
) {
  return explicitApprovalAnswer(state, approved, values);
}

function PendingMaterials({
  state,
  colors,
  onRevisions,
}: {
  state: PendingRequestState;
  colors: Colors;
  onRevisions(revisions?: Record<string, string>): void;
}) {
  const list = useRpc(listArtifacts);
  const read = useRpc(readArtifact);
  const [files, setFiles] = useState<
    Array<{ path: string; contents?: string; revision?: string; error?: string }>
  >([]);
  const open = state.materialsOpen ?? false;
  const [error, setError] = useState("");
  const scrollRef = useRef<ScrollView>(null);
  useEffect(() => {
    if (!open || files.length) return;
    let cancelled = false;
    const load = async () => {
      setError("");
      try {
        const listed = await list({ agentId: state.agentId, runId: state.runId });
        const revisions: Record<string, string> = {};
        const entries = await Promise.all(
          listed.files.slice(0, 12).map(async (path) => {
            try {
              const result = await read({ agentId: state.agentId, runId: state.runId, path });
              revisions[path] = result.revision;
              return { path, contents: result.contents, revision: result.revision };
            } catch (cause) {
              return { path, error: cause instanceof Error ? cause.message : String(cause) };
            }
          }),
        );
        if (cancelled) return;
        setFiles(entries);
        onRevisions(Object.keys(revisions).length === listed.files.length ? revisions : undefined);
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [open, files.length, list, read, onRevisions, state.agentId, state.runId]);
  useEffect(() => {
    if (!open || !files.length) return;
    const timer = setTimeout(() => {
      const top = pendingRequestStore.get(state.key)?.materialsScrollTop ?? 0;
      if (!top) return;
      const node = scrollRef.current as unknown as {
        scrollTo?: (options: { y: number; animated?: boolean }) => void;
        getScrollableNode?: () => { scrollTop: number } | null;
      } | null;
      if (node?.scrollTo) node.scrollTo({ y: top, animated: false });
      else {
        const scrollable = node?.getScrollableNode?.();
        if (scrollable) scrollable.scrollTop = top;
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [open, files.length, state.key]);
  return (
    <View style={{ gap: 6 }}>
      <Pressable
        accessibilityRole="button"
        onPress={() => pendingRequestStore.setMaterialsOpen(state.key, !open)}
      >
        <Text style={{ color: colors.accent }}>{open ? "收起材料" : "展开材料"}</Text>
      </Pressable>
      {error ? <Text style={{ color: colors.statusDanger }}>{error}</Text> : null}
      {open ? (
        <ScrollView
          ref={scrollRef}
          testID="pending-materials-scroll"
          style={{ maxHeight: 180 }}
          nestedScrollEnabled
          onScroll={(event) => {
            const y =
              event.nativeEvent?.contentOffset?.y ??
              (event.target as unknown as { scrollTop?: number })?.scrollTop ??
              0;
            pendingRequestStore.setMaterialsScrollTop(state.key, y);
          }}
          scrollEventThrottle={16}
        >
          {files.map((file) => (
            <View key={file.path} style={{ gap: 2 }}>
              <Text style={{ color: colors.foregroundMuted }}>{file.path}</Text>
              <Text selectable style={{ color: colors.foreground }}>
                {file.error ?? file.contents}
              </Text>
            </View>
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

function panelScrollParent(body: HTMLElement) {
  for (
    let parent = body.parentElement;
    parent && parent !== document.body;
    parent = parent.parentElement
  ) {
    if (
      /^(auto|scroll)$/.test(getComputedStyle(parent).overflowY) &&
      parent.scrollHeight > parent.clientHeight
    )
      return parent;
  }
  return null;
}

function fieldBounds(body: HTMLElement, materials: HTMLElement) {
  const viewport = window.visualViewport;
  let top = viewport?.offsetTop ?? 0;
  let bottom = top + (viewport?.height ?? window.innerHeight);
  for (let node: HTMLElement | null = body; node; node = node.parentElement) {
    if (getComputedStyle(node).overflowY === "visible") continue;
    const start = node.getBoundingClientRect().top + node.clientTop;
    top = Math.max(top, start);
    bottom = Math.min(bottom, start + node.clientHeight);
  }
  return { top: Math.max(top, materials.getBoundingClientRect().bottom), bottom };
}

function watchPanelKeyboard(body: HTMLElement, materials: HTMLElement) {
  const viewport = window.visualViewport;
  const height = () => viewport?.height ?? window.innerHeight;
  let baseline = height();
  let width = window.innerWidth;
  let saved: { field: HTMLElement; panel: HTMLElement; outer: number; inner: number } | undefined;
  let frame = 0;
  const adjust = () => {
    if (!saved || saved.field !== document.activeElement) return;
    const { field, panel, outer, inner } = saved;
    if (height() >= baseline) {
      panel.scrollTop = outer;
      body.scrollTop = inner;
      saved = undefined;
      return;
    }
    const rect = field.getBoundingClientRect();
    const before = fieldBounds(body, materials);
    const shortfall = before.top + rect.height - before.bottom;
    if (shortfall > 0)
      panel.scrollTop += Math.min(
        Math.ceil(shortfall),
        Math.max(0, panel.scrollHeight - panel.clientHeight - panel.scrollTop),
      );
    const { top, bottom } = fieldBounds(body, materials);
    const box = field.getBoundingClientRect();
    if (bottom - top < box.height) return;
    if (box.top < top) body.scrollTop += box.top - top;
    else if (box.bottom > bottom) body.scrollTop += box.bottom - bottom;
  };
  const resize = () => {
    cancelAnimationFrame(frame);
    if (viewport && viewport.scale !== 1) return;
    const field = document.activeElement;
    if (
      window.innerWidth !== width ||
      !(field instanceof HTMLElement) ||
      !body.contains(field) ||
      !field.matches("input,textarea")
    ) {
      width = window.innerWidth;
      baseline = height();
      saved = undefined;
      return;
    }
    if (!saved && height() >= baseline) {
      baseline = height();
      return;
    }
    const panel = panelScrollParent(body);
    if (!panel) return;
    if (!saved || saved.field !== field)
      saved = { field, panel, outer: panel.scrollTop, inner: body.scrollTop };
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(adjust);
    });
  };
  window.addEventListener("resize", resize);
  viewport?.addEventListener("resize", resize);
  return () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("resize", resize);
    viewport?.removeEventListener("resize", resize);
  };
}

function PendingReceiptCard({
  state,
  styles,
}: {
  state: PendingRequestState;
  styles: ReturnType<typeof makeStyles>;
}) {
  const [expanded, setExpanded] = useState(false);
  const receipt = state.receipt;
  if (!receipt) return null;
  const prefix =
    receipt.external === true
      ? "另一设备已处理："
      : receipt.external === false
        ? "回执："
        : "已处理：";
  const outcome = receipt.approved === false ? "已拒绝" : "已提交";
  const source = receipt.source === "model" ? "模型自动审批" : "人工处理";
  const draftLabel =
    receipt.external === true
      ? "另一设备已处理，保留本机未发送草稿（可复制）："
      : receipt.external === false
        ? "保留本机草稿（可复制）："
        : "处理结果已同步，保留本机草稿（可复制）：";
  return (
    <View testID={`pending-receipt-${state.key}`} style={styles.card}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${prefix}${outcome} · ${source} · ${expanded ? "收起" : "展开"}`}
        onPress={() => setExpanded((value) => !value)}
      >
        <Text style={styles.receipt} selectable>
          {prefix}
          {outcome} · {source}
        </Text>
        <Text style={styles.muted}>{expanded ? "收起" : "展开"}</Text>
      </Pressable>
      {expanded ? (
        <View style={{ gap: 4 }}>
          <Text style={styles.text} selectable>
            答复：{receipt.answer}
          </Text>
          {receipt.source === "model" ? (
            <Text style={styles.muted} selectable>
              来源：模型 {receipt.model ?? "未知"} · 依据：{receipt.rationale ?? "未提供"}
            </Text>
          ) : null}
          {state.preservedDraft ? (
            <Text selectable style={styles.muted}>
              {draftLabel}
              {JSON.stringify(state.preservedDraft)}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

// eslint-disable-next-line complexity
export function PendingRequestCard({
  agentId,
  run,
  runs,
  colors,
  compact = false,
  initialCollapsed = true,
  inPanel = false,
  testID,
}: {
  agentId: string;
  run: Run | null;
  runs?: Run[];
  colors: Colors;
  compact?: boolean;
  initialCollapsed?: boolean;
  inPanel?: boolean;
  testID?: string;
}) {
  const requests = usePendingRequests();
  const answer = useRpc(answerInput);
  const [revisionsByRequest, setRevisionsByRequest] = useState<
    Record<string, Record<string, string> | undefined>
  >({});
  const [selectedKey, setSelectedKey] = useState<string>();
  const [inlineError, setInlineError] = useState<Record<string, string>>({});

  useEffect(() => {
    if (runs) {
      for (const activeRun of runs) pendingRequestStore.syncRun(agentId, activeRun);
    } else {
      pendingRequestStore.syncRun(agentId, run);
    }
  }, [agentId, run, runs]);

  const allowedRunIds = useMemo(() => {
    if (runs) return new Set(runs.map((activeRun) => activeRun.id));
    if (run?.id) return new Set([run.id]);
    return undefined;
  }, [run?.id, runs]);
  const visible = useMemo(
    () =>
      requests.filter(
        (state) =>
          state.agentId === agentId &&
          (!allowedRunIds || allowedRunIds.has(state.runId)) &&
          (state.active || state.receipt),
      ),
    [requests, agentId, allowedRunIds],
  );
  const active = visible.filter((state) => state.active && !state.receipt);
  const selected = active.find((state) => state.key === selectedKey) ?? active[0];
  const styles = makeStyles(colors, compact);
  const { height: viewportHeight } = useWindowDimensions();
  const bodyRef = useRef<ScrollView>(null);
  const materialsRef = useRef<View>(null);
  const visibleKey = selected?.key;
  const collapsedCard = selected?.collapseChosen ? selected.collapsed : compact && initialCollapsed;
  useLayoutEffect(() => {
    if (Platform.OS !== "web" || typeof HTMLElement === "undefined") return;
    const body: unknown = bodyRef.current?.getNativeScrollRef();
    const materials: unknown = materialsRef.current;
    if (!(body instanceof HTMLElement) || !(materials instanceof HTMLElement)) return;
    function preventPinch(event: WheelEvent) {
      if (event.ctrlKey && event.cancelable) event.preventDefault();
    }
    body.addEventListener("wheel", preventPinch, { passive: false });
    // Keep the reference material in place while the form scrolls underneath.
    materials.style.position = "sticky";
    materials.style.top = "0";
    return () => {
      body.removeEventListener("wheel", preventPinch);
      materials.style.position = "";
      materials.style.top = "";
    };
  }, [visibleKey, collapsedCard, compact]);
  useLayoutEffect(() => {
    if (Platform.OS !== "web" || typeof HTMLElement === "undefined") return;
    const body: unknown = bodyRef.current?.getNativeScrollRef();
    const materials: unknown = materialsRef.current;
    if (!(body instanceof HTMLElement) || !(materials instanceof HTMLElement)) return;
    if (compact && inPanel) return;
    const field = body.ownerDocument.activeElement;
    if (
      !(field instanceof HTMLElement) ||
      !body.contains(field) ||
      !field.matches("input,textarea")
    )
      return;
    const frame = requestAnimationFrame(() => {
      if (field !== body.ownerDocument.activeElement) return;
      const bounds = body.getBoundingClientRect();
      const top = compact ? materials.getBoundingClientRect().bottom : bounds.top;
      const bottom = Math.min(bounds.bottom, viewportHeight);
      const rect = field.getBoundingClientRect();
      if (rect.top < top) body.scrollTop += rect.top - top;
      else if (rect.bottom > bottom) body.scrollTop += rect.bottom - bottom;
    });
    return () => cancelAnimationFrame(frame);
  }, [viewportHeight, compact, inPanel]);
  useLayoutEffect(() => {
    if (!compact || !inPanel || Platform.OS !== "web" || typeof HTMLElement === "undefined") return;
    const body: unknown = bodyRef.current?.getNativeScrollRef();
    const materials: unknown = materialsRef.current;
    if (body instanceof HTMLElement && materials instanceof HTMLElement)
      return watchPanelKeyboard(body, materials);
  }, [compact, inPanel, visibleKey, collapsedCard]);

  const submit = async (state: PendingRequestState, approved: boolean) => {
    const validAnswer = requestAnswer(
      state,
      approved,
      Object.fromEntries(
        state.fields
          .map((field) => {
            const raw = state.draft.fields[field.key] ?? "";
            const value = fieldValue(field, raw);
            return value === undefined ? undefined : [field.key, value];
          })
          .filter((entry): entry is [string, string | number | boolean] => Boolean(entry)),
      ),
    );
    if (validAnswer === undefined) {
      setInlineError((current) => ({
        ...current,
        [state.key]: approved ? "请先填写必填项或输入答复。" : "无可提交内容。",
      }));
      return;
    }
    if (state.kind === "approval" && approved) {
      const values = Object.fromEntries(
        state.fields
          .map((field) => [field.key, fieldValue(field, state.draft.fields[field.key] ?? "")])
          .filter(([, value]) => value !== undefined),
      );
      const invalid = state.fields.some(
        (field) =>
          !fieldValid(field, Object.hasOwn(values, field.key) ? values[field.key] : undefined),
      );
      if (invalid) {
        setInlineError((current) => ({ ...current, [state.key]: "请完整填写审批表单。" }));
        return;
      }
    }
    if (!pendingRequestStore.beginSubmit(state.key)) return;
    try {
      await answer({
        agentId: state.agentId,
        runId: state.runId,
        node: state.node,
        answer: validAnswer,
        ...(revisionsByRequest[state.key] ? { revisions: revisionsByRequest[state.key] } : {}),
      });
      pendingRequestStore.markSubmitted(state.key, {
        answer: validAnswer,
        approved: state.kind === "approval" ? approved : undefined,
        source: "user",
        at: Date.now(),
      });
    } catch (cause) {
      pendingRequestStore.markFailed(
        state.key,
        cause instanceof Error ? cause.message : String(cause),
      );
    }
  };

  if (!visible.length) return null;

  if (!selected) {
    return (
      <View style={styles.wrap} testID={testID}>
        {visible
          .filter((state) => state.receipt)
          .map((state) => (
            <PendingReceiptCard key={state.key} state={state} styles={styles} />
          ))}
      </View>
    );
  }

  const materialChanged =
    selected.materialChangedFrom !== undefined &&
    selected.materialConfirmedVersion !== selected.materialVersion;
  const presentation =
    selected.kind === "approval"
      ? approvalPresentation({
          kind: "approval",
          id: selected.node,
          label: selected.label,
          question: selected.question,
          output: "",
          fields: selected.fields,
          ...(selected.onReject ? { onReject: selected.onReject } : {}),
        } as Parameters<typeof approvalPresentation>[0])
      : undefined;
  if (collapsedCard) {
    return (
      <View style={styles.wrap} testID={testID}>
        <Pressable
          accessibilityRole="button"
          style={styles.card}
          onPress={() => pendingRequestStore.setCollapsed(selected.key, false)}
        >
          <Text style={styles.title}>待处理 · {active.length}（不抢焦点）</Text>
          <Text style={styles.muted} numberOfLines={1}>
            {presentation?.object ?? selected.question}
          </Text>
        </Pressable>
      </View>
    );
  }

  const materials = (
    <View ref={materialsRef} style={styles.materials}>
      <PendingMaterials
        key={`${selected.key}:${selected.materialVersion}`}
        state={selected}
        colors={colors}
        onRevisions={(revisions) =>
          setRevisionsByRequest((current) => ({ ...current, [selected.key]: revisions }))
        }
      />
    </View>
  );
  return (
    <View style={styles.wrap} testID={testID}>
      {active.length > 1 ? (
        <View style={styles.tabs}>
          {active.map((state) => (
            <Pressable
              key={state.key}
              accessibilityRole="button"
              style={[styles.tab, state.key === selected.key && styles.tabActive]}
              onPress={() => setSelectedKey(state.key)}
            >
              <Text style={styles.text}>{state.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      <View style={styles.card} key={selected.key}>
        <Text style={styles.title}>
          {selected.label} · {selected.kind === "approval" ? "人工审批" : "问答"}
          {selected.source === "model" ? " · 模型自动审批（独立来源）" : ""}
        </Text>
        {selected.source === "model" ? (
          <Text style={styles.muted}>
            来源：模型 {selected.model ?? "未知"} · 依据：{selected.rationale ?? "未提供"}
          </Text>
        ) : null}
        <Text style={styles.text}>{selected.question}</Text>
        {presentation ? (
          <Text style={styles.muted}>
            对象：{presentation.object}；范围：{presentation.scope}；
            {presentation.rejectConsequence}
          </Text>
        ) : null}
        {selected.materialChangedFrom ? (
          <View style={styles.warning}>
            <Text style={styles.text}>
              材料已变化：{selected.materialChangedFrom} → {selected.materialVersion}
            </Text>
            {materialChanged ? (
              <Pressable
                accessibilityRole="button"
                style={styles.button}
                onPress={() => pendingRequestStore.confirmMaterial(selected.key)}
              >
                <Text style={styles.text}>查看差异并确认最新材料</Text>
              </Pressable>
            ) : (
              <Text style={styles.muted}>已确认最新材料</Text>
            )}
          </View>
        ) : null}
        <ScrollView
          ref={bodyRef}
          testID="pending-card-body-scroll"
          style={{ maxHeight: Math.max(180, viewportHeight * (compact ? 0.6 : 0.48)) }}
          contentContainerStyle={{ gap: 8 }}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
        >
          <View style={[styles.body, !compact && styles.bodyWide]}>
            {compact && materials}
            {selected.kind === "user-input" ? (
              <View style={styles.form}>
                {selected.options?.map((option) => (
                  <Pressable
                    key={option}
                    accessibilityRole="button"
                    style={styles.button}
                    onPress={() => pendingRequestStore.setQuestionOptions(selected.key, option)}
                  >
                    <Text style={styles.text}>{option}</Text>
                  </Pressable>
                ))}
                <NativeTextInput
                  accessibilityLabel="补充输入"
                  editable={!selected.submitting && !selected.receipt && !materialChanged}
                  multiline
                  style={styles.input}
                  value={selected.draft.answer}
                  onChangeText={(value) =>
                    pendingRequestStore.setDraft(selected.key, { answer: value, choice: undefined })
                  }
                />
              </View>
            ) : (
              <View style={styles.form}>
                {selected.fields.map((field) => (
                  <View key={field.key} style={{ gap: 4 }}>
                    <Text style={styles.muted}>
                      {field.label}
                      {field.required === false ? "（选填）" : ""}
                    </Text>
                    {field.type === "choice" ? (
                      <View style={styles.tabs}>
                        {(field.options ?? []).map((option) => (
                          <Pressable
                            key={option}
                            accessibilityRole="button"
                            style={[
                              styles.tab,
                              (selected.draft.fields[field.key] ?? "") === option &&
                                styles.tabActive,
                            ]}
                            onPress={() =>
                              pendingRequestStore.setDraft(selected.key, {
                                fields: { [field.key]: option },
                              })
                            }
                          >
                            <Text style={styles.text}>{option}</Text>
                          </Pressable>
                        ))}
                      </View>
                    ) : field.type === "boolean" ? (
                      <View style={styles.tabs}>
                        {["true", "false"].map((option) => (
                          <Pressable
                            key={option}
                            accessibilityRole="button"
                            style={[
                              styles.tab,
                              (selected.draft.fields[field.key] ?? "") === option &&
                                styles.tabActive,
                            ]}
                            onPress={() =>
                              pendingRequestStore.setDraft(selected.key, {
                                fields: { [field.key]: option },
                              })
                            }
                          >
                            <Text style={styles.text}>{option === "true" ? "是" : "否"}</Text>
                          </Pressable>
                        ))}
                      </View>
                    ) : (
                      <NativeTextInput
                        accessibilityLabel={field.label}
                        onKeyPress={handleApprovalFieldKey}
                        editable={!selected.submitting && !selected.receipt && !materialChanged}
                        style={styles.input}
                        value={selected.draft.fields[field.key] ?? ""}
                        onChangeText={(value) =>
                          pendingRequestStore.setDraft(selected.key, {
                            fields: { [field.key]: value },
                          })
                        }
                      />
                    )}
                  </View>
                ))}
                <NativeTextInput
                  accessibilityLabel="补充说明"
                  editable={!selected.submitting && !selected.receipt && !materialChanged}
                  placeholder="补充说明（选填）"
                  style={styles.input}
                  value={selected.draft.comment}
                  onChangeText={(value) =>
                    pendingRequestStore.setDraft(selected.key, { comment: value })
                  }
                />
              </View>
            )}
            {!compact && materials}
          </View>
          {selected.failed || inlineError[selected.key] ? (
            <Text accessibilityRole="alert" style={styles.danger}>
              {selected.failed ?? inlineError[selected.key]}
            </Text>
          ) : null}
          <View style={styles.actions}>
            {selected.kind === "approval" ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  disabled={
                    selected.submitting ||
                    materialChanged ||
                    selected.materialConfirmedVersion !== selected.materialVersion
                  }
                  style={[styles.primaryButton, selected.submitting && styles.disabled]}
                  onPress={() => void submit(selected, true)}
                >
                  <Text style={styles.primaryText}>
                    {selected.submitting ? "提交中…" : (presentation?.approveLabel ?? "明确批准")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={
                    selected.submitting ||
                    materialChanged ||
                    selected.materialConfirmedVersion !== selected.materialVersion
                  }
                  style={[styles.button, selected.submitting && styles.disabled]}
                  onPress={() => void submit(selected, false)}
                >
                  <Text style={styles.text}>{presentation?.rejectLabel ?? "明确拒绝"}</Text>
                </Pressable>
              </>
            ) : (
              <Pressable
                accessibilityRole="button"
                disabled={
                  selected.submitting ||
                  materialChanged ||
                  selected.materialConfirmedVersion !== selected.materialVersion
                }
                style={[styles.primaryButton, selected.submitting && styles.disabled]}
                onPress={() => void submit(selected, true)}
              >
                <Text style={styles.primaryText}>
                  {selected.submitting ? "提交中…" : "提交答复"}
                </Text>
              </Pressable>
            )}
            <Pressable
              accessibilityRole="button"
              disabled={selected.submitting}
              style={styles.button}
              onPress={() => pendingRequestStore.setCollapsed(selected.key, true)}
            >
              <Text style={styles.text}>稍后处理</Text>
            </Pressable>
          </View>
          <Text style={styles.muted}>关闭卡片、聊天回复、超时或连续回车都不会代替明确批准。</Text>
        </ScrollView>
      </View>
      {visible
        .filter((state) => !state.active && state.receipt)
        .map((state) => (
          <PendingReceiptCard key={state.key} state={state} styles={styles} />
        ))}
    </View>
  );
}

function makeStyles(colors: Colors, compact: boolean) {
  return StyleSheet.create({
    wrap: { gap: 8, paddingVertical: compact ? 4 : 8 },
    card: {
      gap: 8,
      padding: 12,
      borderRadius: 8,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border ?? "#444950",
      backgroundColor: colors.surface1 ?? "#1c1f26",
    },
    title: { color: colors.foreground ?? "#fff", fontWeight: "600", fontSize: 14 },
    text: { color: colors.foreground ?? "#fff", fontSize: 13 },
    muted: { color: colors.foregroundMuted ?? "#babeca", fontSize: 12 },
    danger: { color: colors.statusDanger ?? "#fc8087", fontSize: 12 },
    warning: {
      gap: 6,
      padding: 8,
      borderRadius: 6,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.statusWarning ?? "#ffc059",
    },
    body: { gap: 8 },
    bodyWide: { flexDirection: "row", alignItems: "flex-start" },
    materials: {
      ...(compact ? {} : { flex: 1 }),
      zIndex: 1,
      backgroundColor: colors.surface1 ?? "#1c1f26",
    },
    form: { gap: 8, ...(compact ? {} : { flex: 1 }) },
    input: {
      color: colors.foreground ?? "#fff",
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border ?? "#444950",
      borderRadius: 6,
      paddingHorizontal: 8,
      paddingVertical: 6,
      minHeight: 36,
    },
    actions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
    tabs: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
    tab: {
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 6,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border ?? "#444950",
    },
    tabActive: { borderColor: colors.accent ?? "#316ad8" },
    button: {
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 6,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border ?? "#444950",
    },
    primaryButton: {
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 6,
      backgroundColor: colors.accent ?? "#316ad8",
    },
    primaryText: { color: colors.accentForeground ?? "#fff", fontSize: 13, fontWeight: "600" },
    disabled: { opacity: 0.5 },
    receipt: { color: colors.statusSuccess ?? "#58c080", fontSize: 12 },
  });
}
