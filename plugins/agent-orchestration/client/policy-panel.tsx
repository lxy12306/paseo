/* eslint-disable react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-array-as-prop, react-perf/jsx-no-new-object-as-prop, complexity, no-nested-ternary, react/no-array-index-key -- The policy editor binds fields to local drafts and renders each role together. */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  useRpc,
  useSubscription,
  type PluginAgentPanelProps,
  type PluginSubscriptionState,
} from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import {
  deletePolicy,
  launch,
  listPolicies,
  observeRun,
  savePolicy,
  sendPost,
  type Run,
  type StoredSwarmPolicy,
  type SwarmPolicy,
  type SwarmPolicyRole,
} from "../shared/contracts.js";

type Colors = PluginAgentPanelProps["theme"]["colors"];

interface Draft {
  policy: SwarmPolicy;
  baseRevision?: number;
  serverRevision?: number;
  dirty: boolean;
  saving?: boolean;
  error?: string;
}

function draftFromStored(stored: StoredSwarmPolicy): Draft {
  return {
    policy: {
      id: stored.id,
      name: stored.name,
      description: stored.description,
      version: stored.version,
      coordinator: stored.coordinator ? { ...stored.coordinator } : undefined,
      members: stored.members?.map((role) => ({ ...role })) ?? [],
      team: stored.team ? { ...stored.team } : undefined,
      budget: stored.budget ? { ...stored.budget } : undefined,
      acceptance: stored.acceptance
        ? {
            ...stored.acceptance,
            allowedPaths: stored.acceptance.allowedPaths
              ? [...stored.acceptance.allowedPaths]
              : undefined,
            rules: stored.acceptance.rules ? [...stored.acceptance.rules] : undefined,
          }
        : undefined,
    },
    baseRevision: stored.revision,
    dirty: false,
  };
}

function blankPolicy(): SwarmPolicy {
  return {
    name: "新主从策略",
    description: "",
    coordinator: { name: "coordinator", role: "主 Agent", brief: "" },
    members: [
      {
        name: "worker-1",
        role: "worker",
        count: 1,
        brief: "",
        readOnly: false,
      },
    ],
    team: { maxWorkers: 4, maxMembers: 6 },
    budget: {},
    acceptance: {
      requireEvidence: false,
      allowZeroWorkers: false,
      allowedPaths: [],
      rules: [],
    },
  };
}

function numberValue(text: string) {
  if (!text.trim()) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

function normalizePolicy(policy: SwarmPolicy): SwarmPolicy {
  return JSON.parse(
    JSON.stringify(
      {
        ...policy,
        name: policy.name.trim() || "未命名主从策略",
      },
      (_key, value) => (value === "" ? undefined : value),
    ),
  );
}

function Action({
  styles,
  label,
  onPress,
  primary,
  disabled,
}: {
  styles: ReturnType<typeof makeStyles>;
  label: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={[primary ? styles.primaryButton : styles.button, disabled && styles.disabled]}
    >
      <Text style={primary ? styles.primaryText : styles.text}>{label}</Text>
    </Pressable>
  );
}

function Field({
  styles,
  label,
  value,
  onChangeText,
  multiline,
  placeholder,
}: {
  styles: ReturnType<typeof makeStyles>;
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  multiline?: boolean;
  placeholder?: string;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        placeholder={placeholder}
        placeholderTextColor={styles.muted.color}
        value={value}
        onChangeText={onChangeText}
        multiline={multiline}
        style={[styles.input, multiline && styles.multiline]}
      />
    </View>
  );
}

function Toggle({
  styles,
  label,
  value,
  onPress,
}: {
  styles: ReturnType<typeof makeStyles>;
  label: string;
  value: boolean;
  onPress: () => void;
}) {
  return (
    <View style={styles.row}>
      <Text style={styles.label}>{label}</Text>
      <Action styles={styles} label={value ? "是" : "否"} onPress={onPress} />
    </View>
  );
}

function RunObserver({
  agentId,
  onRun,
  onStatus,
}: {
  agentId: string;
  onRun: (run: Run | null) => void;
  onStatus: (status: PluginSubscriptionState) => void;
}) {
  const status = useSubscription(observeRun, { agentId }, (event) => onRun(event.run));
  useEffect(() => onStatus(status), [onStatus, status]);
  return null;
}

const statusLabel: Record<string, string> = {
  planning: "规划中",
  approval: "待审批",
  running: "运行中",
  done: "已完成",
  failed: "失败",
  canceled: "已停止",
};

const memberStatusLabel: Record<string, string> = {
  starting: "启动中",
  running: "执行中",
  permission: "等待权限",
  waiting: "等待中",
  retired: "已退出",
  done: "已完成",
  failed: "失败",
  canceled: "已停止",
};

export function SwarmPolicyPanel({
  params: { agentId },
  theme: { colors },
  layout,
  tab,
  navigation,
}: PluginAgentPanelProps) {
  const styles = useMemo(() => makeStyles(colors, layout.compact), [colors, layout.compact]);
  const listRpc = useRpc(listPolicies);
  const saveRpc = useRpc(savePolicy);
  const deleteRpc = useRpc(deletePolicy);
  const launchRpc = useRpc(launch);
  const postRpc = useRpc(sendPost);
  const [policies, setPolicies] = useState<StoredSwarmPolicy[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [selectedKey, setSelectedKey] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [run, setRun] = useState<Run | null>(null);
  const [runStatus, setRunStatus] = useState<PluginSubscriptionState>({ status: "connecting" });
  const [runKey, setRunKey] = useState(0);
  const [task, setTask] = useState("");
  const [launchMessage, setLaunchMessage] = useState("");
  const [replyText, setReplyText] = useState("");
  const [replyItemId, setReplyItemId] = useState<string>();
  const deletedRef = useState(() => new Set<string>())[0];

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await listRpc({ agentId });
      setPolicies(result.policies);
      setDrafts((previous) => {
        const next = { ...previous };
        for (const policy of result.policies) {
          const current = next[policy.id];
          if (!current) {
            next[policy.id] = draftFromStored(policy);
          } else if (!current.dirty && !current.saving) {
            next[policy.id] = draftFromStored(policy);
          } else if (!current.saving) {
            next[policy.id] = {
              ...current,
              serverRevision:
                current.baseRevision === policy.revision ? undefined : policy.revision,
            };
          }
        }
        for (const key of Object.keys(next)) {
          if (!key.startsWith("new-") && !result.policies.some((policy) => policy.id === key))
            delete next[key];
        }
        return next;
      });
      setSelectedKey((current) => {
        if (
          current &&
          (result.policies.some((policy) => policy.id === current) || current.startsWith("new-"))
        )
          return current;
        return result.policies[0]?.id;
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [agentId, listRpc]);

  useEffect(() => {
    void load();
  }, [load]);

  const selected = selectedKey ? drafts[selectedKey] : undefined;
  const selectedStored = policies.find((policy) => policy.id === selectedKey);
  useEffect(() => {
    tab.setModified(Boolean(selected?.dirty));
  }, [selected?.dirty, tab]);

  const updateDraft = useCallback((key: string, update: (policy: SwarmPolicy) => SwarmPolicy) => {
    setDrafts((previous) => {
      const current = previous[key];
      if (!current) return previous;
      return {
        ...previous,
        [key]: { ...current, policy: update(current.policy), dirty: true, error: undefined },
      };
    });
  }, []);

  const changePolicy = useCallback(
    (update: (policy: SwarmPolicy) => SwarmPolicy) => {
      if (!selectedKey) return;
      updateDraft(selectedKey, update);
    },
    [selectedKey, updateDraft],
  );

  const createPolicy = useCallback(() => {
    const key = "new-" + Date.now();
    setDrafts((previous) => ({
      ...previous,
      [key]: { policy: blankPolicy(), dirty: true },
    }));
    setSelectedKey(key);
    setError("");
  }, []);

  const save = useCallback(async () => {
    if (!selectedKey) return;
    const draft = drafts[selectedKey];
    if (!draft) return;
    if (!draft.policy.name.trim()) {
      updateDraft(selectedKey, (policy) => ({ ...policy, name: "未命名主从策略" }));
    }
    const policyInput = normalizePolicy(draft.policy);
    const snapshot = JSON.stringify(policyInput);
    const originKey = selectedKey;
    setDrafts((previous) => ({
      ...previous,
      [originKey]: { ...previous[originKey]!, saving: true, error: undefined },
    }));
    try {
      const result = await saveRpc({
        agentId,
        policy: policyInput,
        expectedRevision: draft.baseRevision ?? null,
      });
      if (deletedRef.has(originKey) || deletedRef.has(result.policy.id)) return;
      const saved = result.policy;
      setPolicies((previous) => {
        const index = previous.findIndex((policy) => policy.id === saved.id);
        if (index >= 0) {
          const next = [...previous];
          next[index] = saved;
          return next;
        }
        return [saved, ...previous];
      });
      setDrafts((previous) => {
        const current = previous[originKey];
        if (!current) return previous;
        const next = { ...previous };
        delete next[originKey];
        const edited = JSON.stringify(normalizePolicy(current.policy)) !== snapshot;
        next[saved.id] = edited
          ? {
              ...current,
              policy: { ...current.policy, id: saved.id },
              baseRevision: saved.revision,
              serverRevision: undefined,
              dirty: true,
              saving: false,
              error: undefined,
            }
          : { ...draftFromStored(saved), saving: false };
        return next;
      });
      setSelectedKey((current) => (current === originKey ? saved.id : current));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setDrafts((previous) =>
        previous[originKey]
          ? {
              ...previous,
              [originKey]: { ...previous[originKey]!, saving: false, error: message },
            }
          : previous,
      );
      if (/changed on disk/i.test(message)) void load();
    }
  }, [agentId, deletedRef, drafts, load, saveRpc, selectedKey, updateDraft]);

  const remove = useCallback(async () => {
    if (!selectedKey || !selectedStored) return;
    const id = selectedStored.id;
    deletedRef.add(id);
    setError("");
    try {
      await deleteRpc({
        agentId,
        id,
        expectedRevision: drafts[selectedKey]?.baseRevision ?? null,
      });
      setPolicies((previous) => {
        const next = previous.filter((policy) => policy.id !== id);
        setSelectedKey((current) => (current === id ? next[0]?.id : current));
        return next;
      });
      setDrafts((previous) => {
        const next = { ...previous };
        delete next[id];
        return next;
      });
    } catch (cause) {
      deletedRef.delete(id);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [agentId, deleteRpc, deletedRef, drafts, selectedKey, selectedStored]);

  const cancel = useCallback(() => {
    if (!selectedKey) return;
    if (selectedStored) {
      setDrafts((previous) => ({
        ...previous,
        [selectedStored.id]: draftFromStored(selectedStored),
      }));
    } else {
      setDrafts((previous) => {
        const next = { ...previous };
        delete next[selectedKey];
        return next;
      });
      setSelectedKey(policies[0]?.id);
    }
  }, [policies, selectedKey, selectedStored]);

  const adoptServerPolicy = useCallback(() => {
    if (!selectedKey) return;
    const stored = policies.find((policy) => policy.id === selectedKey);
    if (!stored) return;
    setDrafts((previous) => ({
      ...previous,
      [selectedKey]: draftFromStored(stored),
    }));
  }, [policies, selectedKey]);

  const mergeServerRevision = useCallback(() => {
    if (!selectedKey) return;
    const revision =
      policies.find((policy) => policy.id === selectedKey)?.revision ?? selected?.serverRevision;
    if (!revision) return;
    setDrafts((previous) =>
      previous[selectedKey]
        ? {
            ...previous,
            [selectedKey]: {
              ...previous[selectedKey]!,
              baseRevision: revision,
              serverRevision: undefined,
              dirty: true,
              error: undefined,
            },
          }
        : previous,
    );
  }, [policies, selected, selectedKey]);

  const startWithPolicy = useCallback(async () => {
    if (!selectedKey) return;
    const policyId = selectedStored?.id ?? selected?.policy.id;
    if (!policyId) {
      setLaunchMessage("请先保存策略，再启动 Swarm。");
      return;
    }
    setLaunchMessage("");
    try {
      await launchRpc({
        agentId,
        mode: "swarm",
        request:
          task.trim() ||
          `使用主从策略「${selected?.policy.name ?? selectedStored?.name}」启动 Swarm`,
        policyId,
      });
      setLaunchMessage("已使用该策略启动 Swarm。");
    } catch (cause) {
      setLaunchMessage(cause instanceof Error ? cause.message : String(cause));
    }
  }, [agentId, launchRpc, selected, selectedKey, selectedStored, task]);

  const sendReply = useCallback(async () => {
    if (!run || !replyItemId || !replyText.trim()) return;
    const item = run.needsMe?.find((candidate) => candidate.id === replyItemId);
    try {
      await postRpc({
        agentId,
        runId: run.id,
        to: item?.memberId,
        text: replyText.trim(),
      });
      setReplyText("");
      setReplyItemId(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [agentId, postRpc, replyItemId, replyText, run]);

  const updateRole = useCallback(
    (index: number, patch: Partial<SwarmPolicyRole>) => {
      changePolicy((policy) => ({
        ...policy,
        members: (policy.members ?? []).map((role, i) => {
          if (i !== index) return role;
          return Object.assign({}, role, patch);
        }),
      }));
    },
    [changePolicy],
  );

  const coordinator = selected?.policy.coordinator;
  const roles = selected?.policy.members ?? [];
  const conflictRevision =
    selected?.dirty && selected.baseRevision !== undefined && selectedStored
      ? selectedStored.revision > selected.baseRevision
        ? selectedStored.revision
        : selected.serverRevision && selected.serverRevision !== selected.baseRevision
          ? selected.serverRevision
          : undefined
      : undefined;
  const launchBlocked = !selectedStored || Boolean(selected?.dirty) || Boolean(selected?.saving);

  return (
    <ScrollView
      style={styles.surface}
      contentContainerStyle={styles.wrapper}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.row}>
        <Text style={styles.title}>主从策略</Text>
        <Action styles={styles} label="刷新" onPress={() => void load()} />
        <Action styles={styles} label="新建策略" primary onPress={createPolicy} />
      </View>
      {loading && <Text style={styles.muted}>正在加载策略…</Text>}
      {Boolean(error) && (
        <Text accessibilityRole="alert" style={styles.danger}>
          {error}
        </Text>
      )}
      <View style={styles.card}>
        <Text style={styles.section}>策略列表</Text>
        {policies.length === 0 && <Text style={styles.muted}>还没有保存的主从策略。</Text>}
        <View style={styles.row}>
          {policies.map((policy) => (
            <Action
              key={policy.id}
              styles={styles}
              label={`${policy.name} · v${policy.revision}`}
              primary={selectedKey === policy.id}
              onPress={() => setSelectedKey(policy.id)}
            />
          ))}
          {Object.entries(drafts)
            .filter(([key]) => key.startsWith("new-"))
            .map(([key, draft]) => (
              <Action
                key={key}
                styles={styles}
                label={`${draft.policy.name} · 草稿`}
                primary={selectedKey === key}
                onPress={() => setSelectedKey(key)}
              />
            ))}
        </View>
      </View>

      {selected && (
        <>
          <View style={styles.card}>
            <Text style={styles.section}>策略配置</Text>
            <Field
              styles={styles}
              label="策略名称"
              value={selected.policy.name}
              onChangeText={(name) => changePolicy((policy) => ({ ...policy, name }))}
            />
            <Field
              styles={styles}
              label="策略说明"
              value={selected.policy.description ?? ""}
              onChangeText={(description) => changePolicy((policy) => ({ ...policy, description }))}
              multiline
            />
            {selected.error && (
              <Text accessibilityRole="alert" style={styles.danger}>
                {selected.error}
              </Text>
            )}
            {conflictRevision && (
              <View style={styles.group}>
                <Text style={styles.warning}>
                  服务端已有 revision {conflictRevision}；当前草稿基于 revision{" "}
                  {selected?.baseRevision ?? "-"}。
                </Text>
                <View style={styles.row}>
                  <Action styles={styles} label="采用服务端版本" onPress={adoptServerPolicy} />
                  <Action
                    styles={styles}
                    label={`基于 revision ${conflictRevision} 合并保存`}
                    onPress={mergeServerRevision}
                  />
                </View>
              </View>
            )}
            <View style={styles.row}>
              <Action
                styles={styles}
                label={selected.saving ? "保存中…" : "保存策略"}
                primary
                disabled={selected.saving}
                onPress={() => void save()}
              />
              <Action styles={styles} label="取消修改" onPress={cancel} />
              <Action
                styles={styles}
                label="删除策略"
                disabled={!selectedStored || selected.saving}
                onPress={() => void remove()}
              />
            </View>
          </View>

          <View style={styles.card}>
            <Text style={styles.section}>主 Agent（coordinator / master）</Text>
            <Text style={styles.muted}>
              主 Agent 沿用当前会话的 provider/model/权限/工具/MCP/工作区；以下主 Agent
              配置随策略记录并用于提示与展示。
            </Text>
            <Field
              styles={styles}
              label="主 Agent 名称"
              value={coordinator?.name ?? ""}
              onChangeText={(name) =>
                changePolicy((policy) => ({
                  ...policy,
                  coordinator: { ...policy.coordinator, name },
                }))
              }
            />
            <Field
              styles={styles}
              label="主 Agent 角色"
              value={coordinator?.role ?? ""}
              onChangeText={(role) =>
                changePolicy((policy) => ({
                  ...policy,
                  coordinator: { ...policy.coordinator, role },
                }))
              }
            />
            <Field
              styles={styles}
              label="主 Agent Provider"
              value={coordinator?.provider ?? ""}
              onChangeText={(provider) =>
                changePolicy((policy) => ({
                  ...policy,
                  coordinator: { ...policy.coordinator, provider },
                }))
              }
            />
            <Field
              styles={styles}
              label="主 Agent Model"
              value={coordinator?.model ?? ""}
              onChangeText={(model) =>
                changePolicy((policy) => ({
                  ...policy,
                  coordinator: { ...policy.coordinator, model },
                }))
              }
            />
            <Field
              styles={styles}
              label="主 Agent 职责边界"
              value={coordinator?.brief ?? coordinator?.duties ?? ""}
              onChangeText={(brief) =>
                changePolicy((policy) => ({
                  ...policy,
                  coordinator: { ...policy.coordinator, brief },
                }))
              }
              multiline
            />
            <Toggle
              styles={styles}
              label="主 Agent 只读"
              value={Boolean(coordinator?.readOnly)}
              onPress={() =>
                changePolicy((policy) => ({
                  ...policy,
                  coordinator: {
                    ...policy.coordinator,
                    readOnly: !policy.coordinator?.readOnly,
                  },
                }))
              }
            />
          </View>

          <View style={styles.card}>
            <Text style={styles.section}>从 Agent 角色</Text>
            {roles.map((role, index) => (
              <View key={index} style={styles.roleCard}>
                <Text style={styles.label}>角色 {index + 1}</Text>
                <Field
                  styles={styles}
                  label="角色名称"
                  value={role.name ?? role.id ?? ""}
                  onChangeText={(name) => updateRole(index, { name })}
                />
                <View style={styles.row}>
                  {(["worker", "verifier", "monitor"] as const).map((kind) => (
                    <Action
                      key={kind}
                      styles={styles}
                      label={
                        kind === "worker" ? "worker" : kind === "verifier" ? "verifier" : "monitor"
                      }
                      primary={(role.role ?? "worker") === kind}
                      onPress={() => updateRole(index, { role: kind })}
                    />
                  ))}
                </View>
                <Field
                  styles={styles}
                  label="团队数量"
                  value={role.count?.toString() ?? ""}
                  onChangeText={(text) => updateRole(index, { count: numberValue(text) })}
                />
                <Field
                  styles={styles}
                  label="角色分组"
                  value={role.group ?? ""}
                  onChangeText={(group) => updateRole(index, { group: group.trim() || undefined })}
                />
                <Field
                  styles={styles}
                  label="角色 Provider"
                  value={role.provider ?? ""}
                  onChangeText={(provider) =>
                    updateRole(index, { provider: provider.trim() || undefined })
                  }
                />
                <Field
                  styles={styles}
                  label="角色 Profile"
                  value={role.profile ?? ""}
                  onChangeText={(profile) =>
                    updateRole(index, { profile: profile.trim() || undefined })
                  }
                />
                <Field
                  styles={styles}
                  label="角色 Model"
                  value={role.model ?? ""}
                  onChangeText={(model) => updateRole(index, { model: model.trim() || undefined })}
                />
                <Field
                  styles={styles}
                  label="Workspace（inherit / branch / share）"
                  value={role.workspace ?? ""}
                  onChangeText={(workspace) =>
                    updateRole(index, {
                      workspace: ["inherit", "branch", "share"].includes(workspace.trim())
                        ? (workspace.trim() as SwarmPolicyRole["workspace"])
                        : undefined,
                    })
                  }
                />
                <Field
                  styles={styles}
                  label="权限模式 permissionMode"
                  value={role.permissionMode ?? ""}
                  onChangeText={(permissionMode) =>
                    updateRole(index, { permissionMode: permissionMode.trim() || undefined })
                  }
                />
                <Field
                  styles={styles}
                  label="允许工具（逗号分隔）"
                  value={(role.toolsAllow ?? []).join(", ")}
                  onChangeText={(text) =>
                    updateRole(index, {
                      toolsAllow: text
                        .split(",")
                        .map((item) => item.trim())
                        .filter(Boolean),
                    })
                  }
                />
                <Field
                  styles={styles}
                  label="禁止工具（逗号分隔）"
                  value={(role.toolsDeny ?? []).join(", ")}
                  onChangeText={(text) =>
                    updateRole(index, {
                      toolsDeny: text
                        .split(",")
                        .map((item) => item.trim())
                        .filter(Boolean),
                    })
                  }
                />
                <Field
                  styles={styles}
                  label="职责边界"
                  value={role.brief ?? role.duties ?? ""}
                  onChangeText={(brief) => updateRole(index, { brief })}
                  multiline
                />
                <Toggle
                  styles={styles}
                  label="只读角色"
                  value={Boolean(role.readOnly)}
                  onPress={() => updateRole(index, { readOnly: !role.readOnly })}
                />
                <Action
                  styles={styles}
                  label="移除角色"
                  onPress={() =>
                    changePolicy((policy) => ({
                      ...policy,
                      members: (policy.members ?? []).filter((_, i) => i !== index),
                    }))
                  }
                />
              </View>
            ))}
            <Action
              styles={styles}
              label="添加从 Agent 角色"
              onPress={() =>
                changePolicy((policy) => ({
                  ...policy,
                  members: [
                    ...(policy.members ?? []),
                    {
                      name: `worker-${(policy.members?.length ?? 0) + 1}`,
                      role: "worker",
                      count: 1,
                      brief: "",
                    },
                  ],
                }))
              }
            />
          </View>

          <View style={styles.card}>
            <Text style={styles.section}>主从关系</Text>
            <Text style={styles.text}>
              主 Agent：{coordinator?.name || "coordinator"}
              {coordinator?.role ? `（${coordinator.role}）` : ""}
            </Text>
            {roles.length === 0 && <Text style={styles.muted}>尚未配置从 Agent 角色。</Text>}
            {roles.map((role, index) => (
              <Text key={index} style={styles.text}>
                └─ 从 Agent：
                {(role.role ?? "worker") + " " + (role.name ?? role.id ?? `role-${index + 1}`)}
                {role.count && role.count > 1 ? ` ×${role.count}` : ""}
                {role.group ? ` · 分组 ${role.group}` : ""}
                {role.readOnly ? " · 只读" : " · 可写"}
                {role.provider ? ` · ${role.provider}` : ""}
                {role.model ? `/${role.model}` : ""}
              </Text>
            ))}
            <Text style={styles.muted}>
              验证与验收：{selected.policy.acceptance?.requireEvidence ? "要求证据" : "证据可选"} ·{" "}
              {selected.policy.acceptance?.allowZeroWorkers ? "允许 0 worker" : "至少 1 个 worker"}
            </Text>
          </View>

          <View style={styles.card}>
            <Text style={styles.section}>团队规模与预算</Text>
            <Field
              styles={styles}
              label="最大 worker 数"
              value={selected.policy.team?.maxWorkers?.toString() ?? ""}
              onChangeText={(text) =>
                changePolicy((policy) => ({
                  ...policy,
                  team: { ...policy.team, maxWorkers: numberValue(text) },
                }))
              }
            />
            <Field
              styles={styles}
              label="最大成员数"
              value={selected.policy.team?.maxMembers?.toString() ?? ""}
              onChangeText={(text) =>
                changePolicy((policy) => ({
                  ...policy,
                  team: { ...policy.team, maxMembers: numberValue(text) },
                }))
              }
            />
            <Field
              styles={styles}
              label="Token 预算上限"
              value={selected.policy.budget?.maxTokens?.toString() ?? ""}
              onChangeText={(text) =>
                changePolicy((policy) => ({
                  ...policy,
                  budget: { ...policy.budget, maxTokens: numberValue(text) },
                }))
              }
            />
            <Field
              styles={styles}
              label="成本预算上限（USD）"
              value={selected.policy.budget?.maxCostUsd?.toString() ?? ""}
              onChangeText={(text) =>
                changePolicy((policy) => ({
                  ...policy,
                  budget: { ...policy.budget, maxCostUsd: numberValue(text) },
                }))
              }
            />
            <Field
              styles={styles}
              label="最大轮次"
              value={selected.policy.budget?.maxTurns?.toString() ?? ""}
              onChangeText={(text) =>
                changePolicy((policy) => ({
                  ...policy,
                  budget: { ...policy.budget, maxTurns: numberValue(text) },
                }))
              }
            />
            <Field
              styles={styles}
              label="最长运行时间（毫秒）"
              value={selected.policy.budget?.maxWallClockMs?.toString() ?? ""}
              onChangeText={(text) =>
                changePolicy((policy) => ({
                  ...policy,
                  budget: { ...policy.budget, maxWallClockMs: numberValue(text) },
                }))
              }
            />
          </View>

          <View style={styles.card}>
            <Text style={styles.section}>验收与证据规则</Text>
            <Toggle
              styles={styles}
              label="要求 verifier 提交结构化证据"
              value={Boolean(selected.policy.acceptance?.requireEvidence)}
              onPress={() =>
                changePolicy((policy) => ({
                  ...policy,
                  acceptance: {
                    ...policy.acceptance,
                    requireEvidence: !policy.acceptance?.requireEvidence,
                  },
                }))
              }
            />
            <Toggle
              styles={styles}
              label="允许 0 个 worker 签收"
              value={Boolean(selected.policy.acceptance?.allowZeroWorkers)}
              onPress={() =>
                changePolicy((policy) => ({
                  ...policy,
                  acceptance: {
                    ...policy.acceptance,
                    allowZeroWorkers: !policy.acceptance?.allowZeroWorkers,
                  },
                }))
              }
            />
            <Field
              styles={styles}
              label="Verifier Provider"
              value={selected.policy.acceptance?.verifierProvider ?? ""}
              onChangeText={(verifierProvider) =>
                changePolicy((policy) => ({
                  ...policy,
                  acceptance: {
                    ...policy.acceptance,
                    verifierProvider: verifierProvider.trim() || undefined,
                  },
                }))
              }
            />
            <Field
              styles={styles}
              label="Verifier Model"
              value={selected.policy.acceptance?.verifierModel ?? ""}
              onChangeText={(verifierModel) =>
                changePolicy((policy) => ({
                  ...policy,
                  acceptance: {
                    ...policy.acceptance,
                    verifierModel: verifierModel.trim() || undefined,
                  },
                }))
              }
            />
            <Field
              styles={styles}
              label="Verifier Profile"
              value={selected.policy.acceptance?.verifierProfile ?? ""}
              onChangeText={(verifierProfile) =>
                changePolicy((policy) => ({
                  ...policy,
                  acceptance: {
                    ...policy.acceptance,
                    verifierProfile: verifierProfile.trim() || undefined,
                  },
                }))
              }
            />
            <Field
              styles={styles}
              label="允许路径（每行一个）"
              value={(selected.policy.acceptance?.allowedPaths ?? []).join("\n")}
              onChangeText={(text) =>
                changePolicy((policy) => ({
                  ...policy,
                  acceptance: {
                    ...policy.acceptance,
                    allowedPaths: text
                      .split("\n")
                      .map((item) => item.trim())
                      .filter(Boolean),
                  },
                }))
              }
              multiline
            />
            <Field
              styles={styles}
              label="验收规则（每行一条）"
              value={(selected.policy.acceptance?.rules ?? []).join("\n")}
              onChangeText={(text) =>
                changePolicy((policy) => ({
                  ...policy,
                  acceptance: {
                    ...policy.acceptance,
                    rules: text
                      .split("\n")
                      .map((item) => item.trim())
                      .filter(Boolean),
                  },
                }))
              }
              multiline
            />
          </View>

          <View style={styles.card}>
            <Text style={styles.section}>使用此策略启动 Swarm</Text>
            <Field
              styles={styles}
              label="任务描述"
              value={task}
              onChangeText={setTask}
              placeholder="描述要交给主从团队的任务"
            />
            {selected?.dirty && (
              <Text style={styles.warning}>
                当前草稿有未保存修改，请先保存或取消后再启动；启动将使用已保存的 revision{" "}
                {selectedStored?.revision ?? "-"}。
              </Text>
            )}
            <Action
              styles={styles}
              label="使用此策略启动 Swarm"
              primary
              disabled={launchBlocked || runStatus.status !== "live"}
              onPress={() => void startWithPolicy()}
            />
            {runStatus.status !== "live" && (
              <View style={styles.row}>
                <Text style={styles.muted}>
                  {runStatus.status === "error"
                    ? `当前状态连接中断：${runStatus.error.message}`
                    : "正在连接当前运行状态…"}
                </Text>
                <Action
                  styles={styles}
                  label="重新连接"
                  onPress={() => {
                    setRunKey((value) => value + 1);
                    void load();
                  }}
                />
              </View>
            )}
            {Boolean(launchMessage) && <Text style={styles.text}>{launchMessage}</Text>}
          </View>
        </>
      )}

      <View style={styles.card}>
        <View style={styles.row}>
          <Text style={styles.section}>当前运行状态</Text>
          <Action
            styles={styles}
            label="刷新状态"
            onPress={() => {
              setRunKey((value) => value + 1);
              void load();
            }}
          />
        </View>
        <RunObserver key={runKey} agentId={agentId} onRun={setRun} onStatus={setRunStatus} />
        {!run && <Text style={styles.muted}>当前 Agent 还没有 Swarm 运行记录。</Text>}
        {run && (
          <>
            <Text style={styles.text}>
              状态：{statusLabel[run.status] ?? run.status} · 策略：
              {run.policy?.name ?? "未使用策略"} · 修订 {run.policy?.revision ?? "-"}
            </Text>
            <Text style={styles.muted}>
              用量：
              {run.usage
                ? [
                    run.usage.inputTokens !== undefined
                      ? `输入 ${run.usage.inputTokens}`
                      : "输入未采集",
                    run.usage.cachedInputTokens !== undefined
                      ? `缓存 ${run.usage.cachedInputTokens}`
                      : "缓存未采集",
                    run.usage.outputTokens !== undefined
                      ? `输出 ${run.usage.outputTokens}`
                      : "输出未采集",
                    run.usage.totalCostUsd !== undefined
                      ? `成本 $${run.usage.totalCostUsd}`
                      : "成本未采集",
                    run.usage.turns !== undefined ? `轮次 ${run.usage.turns}` : "轮次未采集",
                  ].join(" · ")
                : "未采集 / 不支持"}
            </Text>
            <Text style={styles.muted}>
              预算：
              {run.budget
                ? [
                    run.budget.maxTokens !== undefined
                      ? `Token ≤ ${run.budget.maxTokens}`
                      : undefined,
                    run.budget.maxCostUsd !== undefined
                      ? `成本 ≤ $${run.budget.maxCostUsd}`
                      : undefined,
                    run.budget.maxTurns !== undefined ? `轮次 ≤ ${run.budget.maxTurns}` : undefined,
                    run.budget.maxWallClockMs !== undefined
                      ? `时长 ≤ ${run.budget.maxWallClockMs}ms`
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "未设置"
                : "未设置"}
            </Text>
            {run.members.map((member) => (
              <View key={member.id} style={styles.entry}>
                <Text style={styles.text}>
                  @{member.id} · {memberStatusLabel[member.status] ?? member.status}
                  {member.kind ? ` · ${member.kind}` : ""}
                  {member.provider ? ` · ${member.provider}` : ""}
                  {member.model ? `/${member.model}` : ""}
                </Text>
                <Text style={styles.muted}>
                  能力：
                  {member.capabilities?.readOnly ? "只读" : "可写"}
                  {member.capabilities?.readOnly
                    ? member.capabilities.enforced
                      ? "（已强制）"
                      : "（未强制）"
                    : ""}
                  {member.capabilities?.permissionMode
                    ? ` · 模式 ${member.capabilities.permissionMode}`
                    : ""}
                  {member.capabilities?.workspace ? ` · ${member.capabilities.workspace}` : ""}
                  {member.capabilities?.toolsAllow?.length
                    ? ` · 允许工具 ${member.capabilities.toolsAllow.join(", ")}`
                    : ""}
                  {member.capabilities?.toolsDeny?.length
                    ? ` · 禁止工具 ${member.capabilities.toolsDeny.join(", ")}`
                    : ""}
                  {member.capabilities?.toolsEnforced !== undefined
                    ? member.capabilities.toolsEnforced
                      ? "（工具策略已映射）"
                      : "（工具策略未强制）"
                    : ""}
                  {member.capabilities?.notes?.length
                    ? ` · ${member.capabilities.notes.join("；")}`
                    : ""}
                  {" · "}
                  {member.usage
                    ? [
                        member.usage.inputTokens !== undefined
                          ? `输入 ${member.usage.inputTokens}`
                          : "输入未采集",
                        member.usage.outputTokens !== undefined
                          ? `输出 ${member.usage.outputTokens}`
                          : "输出未采集",
                        member.usage.totalCostUsd !== undefined
                          ? `$${member.usage.totalCostUsd}`
                          : "成本未采集",
                      ].join(" · ")
                    : "用量未采集"}
                </Text>
                {member.verdict && (
                  <Text style={styles.muted}>
                    验证：{member.verdict.approved ? "通过" : "未通过"} · 修订{" "}
                    {member.verdict.revision} ·{" "}
                    {member.verdict.evidence?.unverified?.length ? "未验证" : "已附证据"}
                  </Text>
                )}
                {navigation && member.agentId && (
                  <Action
                    styles={styles}
                    label="打开 Agent"
                    onPress={() => navigation.openAgent({ agentId: member.agentId! })}
                  />
                )}
              </View>
            ))}
            <Text style={styles.section}>需要我处理（needs-me）</Text>
            {(run.needsMe ?? []).length === 0 && (
              <Text style={styles.muted}>当前没有待处理事项。</Text>
            )}
            {(run.needsMe ?? []).map((item) => (
              <View key={item.id} style={styles.entry}>
                <Text style={item.status === "open" ? styles.text : styles.muted}>
                  [{item.kind}] {item.summary} · {item.status === "open" ? "待处理" : "已处理"}
                </Text>
                {item.status === "open" && run.status === "running" && (
                  <View style={styles.row}>
                    <Action
                      styles={styles}
                      label="回复"
                      onPress={() => {
                        setReplyItemId(item.id);
                        setReplyText("");
                      }}
                    />
                    {item.memberId &&
                      navigation &&
                      run.members.find((member) => member.id === item.memberId)?.agentId && (
                        <Action
                          styles={styles}
                          label="打开 Agent"
                          onPress={() => {
                            const target = run.members.find(
                              (member) => member.id === item.memberId,
                            )?.agentId;
                            if (target) navigation.openAgent({ agentId: target });
                          }}
                        />
                      )}
                  </View>
                )}
                {replyItemId === item.id && (
                  <View>
                    <Field
                      styles={styles}
                      label={`回复 @${item.memberId ?? "coordinator"}`}
                      value={replyText}
                      onChangeText={setReplyText}
                    />
                    <Action
                      styles={styles}
                      label="发送回复"
                      primary
                      disabled={!replyText.trim()}
                      onPress={() => void sendReply()}
                    />
                  </View>
                )}
              </View>
            ))}
          </>
        )}
      </View>
    </ScrollView>
  );
}

function makeStyles(colors: Colors, compact: boolean) {
  return StyleSheet.create({
    surface: { flex: 1, backgroundColor: colors.surface0 },
    wrapper: {
      padding: compact ? 12 : 20,
      gap: 12,
      paddingBottom: 48,
    },
    title: { color: colors.foreground, fontSize: 20, fontWeight: "700" },
    card: {
      backgroundColor: colors.surface1,
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: 10,
      padding: 12,
      gap: 8,
    },
    roleCard: {
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: 8,
      padding: 10,
      gap: 6,
    },
    entry: { gap: 4, paddingVertical: 4 },
    group: { gap: 6 },
    row: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
    field: { gap: 4 },
    label: { color: colors.foreground, fontSize: 12, fontWeight: "600" },
    section: { color: colors.foreground, fontSize: 15, fontWeight: "700" },
    text: { color: colors.foreground, fontSize: 13 },
    muted: { color: colors.foregroundMuted, fontSize: 12 },
    warning: { color: colors.statusWarning, fontSize: 12 },
    danger: { color: colors.statusDanger, fontSize: 12 },
    input: {
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: 6,
      color: colors.foreground,
      paddingHorizontal: 8,
      paddingVertical: 6,
      fontSize: 13,
    },
    multiline: { minHeight: 60, textAlignVertical: "top" },
    button: {
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: 6,
      paddingHorizontal: 10,
      paddingVertical: 6,
    },
    primaryButton: {
      backgroundColor: colors.accent,
      borderRadius: 6,
      paddingHorizontal: 10,
      paddingVertical: 6,
    },
    disabled: { opacity: 0.5 },
    primaryText: { color: colors.accentForeground, fontSize: 13, fontWeight: "600" },
  });
}
