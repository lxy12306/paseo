/* eslint-disable react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-array-as-prop, react-perf/jsx-no-new-object-as-prop -- The recursive editor binds controls to the current local document and renders them together. */
import { WorkflowSetting } from "./workflow-setting.js";
import { useWorkflowTranslation, type WorkflowTranslate } from "./workflow-messages.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { PanResponder, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { usePaseo, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import {
  branchLabel,
  nodeIcons,
  WorkflowCanvas,
  type CanvasDocumentChange,
  type CanvasDocumentState,
} from "./workflow-canvas.js";
import { attachPointerDrag } from "./web.js";
import { WorkflowLibrary } from "./workflow-library.js";
import { convertInput, type ApprovalNode } from "../shared/approval.js";
import {
  childLists,
  parseWorkflowSource,
  workflowSource,
  workflowDefinition,
  overlaps,
  type AgentTarget,
  type WorkflowDefinition,
  type WorkflowNode,
} from "../shared/workflow-definition.js";

type Kind = WorkflowNode["kind"];
const kinds: Kind[] = [
  "create-agent",
  "agent-turn",
  "user-input",
  "approval",
  "parallel",
  "condition",
  "loop",
  "end",
];
type Theme = PluginAgentPanelProps["theme"]["colors"];
type Styles = ReturnType<typeof stylesFor>;
type AgentNode = Extract<WorkflowNode, { kind: "create-agent" }>;

function emptyNode(kind: Kind, label: string): WorkflowNode {
  const fields = { id: kind + "-" + Math.random().toString(36).slice(2, 10), label };
  const condition = { file: "review.json", key: "approved", equals: true };
  switch (kind) {
    case "end":
      return { ...fields, kind };
    case "create-agent":
      return { ...fields, kind, access: "write" };
    case "agent-turn":
      return { ...fields, kind, agent: "", prompt: "" };
    case "user-input":
      return { ...fields, kind, question: "", output: "answer.txt" };
    case "approval":
      return { ...fields, kind, question: "", output: "approvals/" + fields.id + ".json" };
    case "parallel":
      return { ...fields, kind, branches: [[], []] };
    case "condition":
      return { ...fields, kind, condition, whenTrue: [], otherwise: [] };
    case "loop":
      return { ...fields, kind, maxIterations: 2, until: condition, body: [], onLimit: [] };
  }
}

function allAgents(nodes: WorkflowNode[]): AgentNode[] {
  return nodes.flatMap((node) =>
    node.kind === "create-agent" ? [node] : childLists(node).flatMap(allAgents),
  );
}

function Button({
  icon,
  label,
  onPress,
  selected,
  disabled,
  styles,
}: {
  icon?: string;
  label: string;
  onPress(): void;
  selected?: boolean;
  disabled?: boolean;
  styles: Styles;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, selected && styles.selected, disabled && styles.disabled]}
    >
      {icon && (
        <Icon
          name={icon}
          color={selected ? styles.selected.borderColor : styles.muted.color}
          size={15}
        />
      )}
      <Text style={styles.text}>{label}</Text>
    </Pressable>
  );
}

function Field({
  label,
  value,
  onChange,
  styles,
  multiline,
  disabled,
}: {
  label: string;
  value: string;
  onChange(value: string): void;
  styles: Styles;
  multiline?: boolean;
  disabled?: boolean;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.muted}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        editable={!disabled}
        value={value}
        onChangeText={onChange}
        multiline={multiline}
        style={[styles.input, multiline && styles.multiline]}
      />
    </View>
  );
}

function AgentTargetSettings({
  value,
  change,
  styles,
  disabled,
  allowInherit = true,
}: {
  value: AgentTarget;
  change(next: AgentTarget): void;
  styles: Styles;
  disabled: boolean;
  allowInherit?: boolean;
}) {
  const { t } = useWorkflowTranslation();
  const paseo = usePaseo();
  const [catalog, setCatalog] = useState<{
    providers: { id: string; label: string }[];
    profiles: { id: string; label: string; provider: string; model?: string }[];
  }>({ providers: [], profiles: [] });
  const [models, setModels] = useState<
    { id: string; label: string; thinkingOptions?: { id: string; label: string }[] }[]
  >([]);
  const [catalogError, setCatalogError] = useState("");
  useEffect(() => {
    let live = true;
    void Promise.all([paseo.providers.listAvailable(), paseo.config.get()])
      .then(([available, { config }]) => {
        if (!live) return;
        return setCatalog({
          providers: available.providers
            .filter((provider) => provider.available)
            .map((provider) => ({ id: provider.provider, label: provider.provider })),
          profiles: (config.agentProfiles ?? []).map((profile) => ({
            id: profile.id,
            label: profile.name,
            provider: profile.provider,
            model: profile.model,
          })),
        });
      })
      .catch((error: unknown) => {
        if (live) setCatalogError(String(error));
      });
    return () => {
      live = false;
    };
  }, [paseo]);
  const selectedProfile = catalog.profiles.find((profile) => profile.id === value.profile);
  const provider = value.provider ?? selectedProfile?.provider;
  useEffect(() => {
    let live = true;
    setModels([]);
    if (provider)
      void paseo.providers
        .listModels(provider)
        .then(({ models: available, error }) => {
          if (!live) return;
          setModels((available ?? []).filter((model) => model.isSelectable !== false));
          return setCatalogError(error ?? "");
        })
        .catch((error: unknown) => {
          if (live) setCatalogError(String(error));
        });
    return () => {
      live = false;
    };
  }, [paseo, provider]);
  const selected = models.find(({ id }) => id === (value.model ?? selectedProfile?.model));
  return (
    <>
      <Text style={styles.muted}>{t("provider")}</Text>
      <View style={styles.buttons}>
        {allowInherit && (
          <Button
            disabled={disabled}
            label={t("inherit")}
            selected={!value.provider && !value.profile}
            onPress={() =>
              change({
                provider: undefined,
                profile: undefined,
                model: undefined,
                thinking: undefined,
              })
            }
            styles={styles}
          />
        )}
        {catalog.providers.map((item) => (
          <Button
            disabled={disabled}
            key={item.id}
            label={item.label}
            selected={value.provider === item.id}
            onPress={() =>
              change({
                provider: item.id,
                profile: undefined,
                model: undefined,
                thinking: undefined,
              })
            }
            styles={styles}
          />
        ))}
      </View>
      {catalog.profiles.length > 0 && (
        <View style={styles.buttons}>
          {catalog.profiles.map((profile) => (
            <Button
              disabled={disabled}
              key={profile.id}
              label={profile.label}
              selected={value.profile === profile.id}
              onPress={() =>
                change({
                  provider: undefined,
                  profile: profile.id,
                  model: undefined,
                  thinking: undefined,
                })
              }
              styles={styles}
            />
          ))}
        </View>
      )}
      <Field
        disabled={disabled}
        label={t("model")}
        value={value.model ?? ""}
        onChange={(model) => change({ ...value, model: model || undefined, thinking: undefined })}
        styles={styles}
      />
      {models.length > 0 && (
        <View style={styles.buttons}>
          {models.map((model) => (
            <Button
              disabled={disabled}
              key={model.id}
              label={model.label}
              selected={selected?.id === model.id}
              onPress={() => change({ ...value, model: model.id, thinking: undefined })}
              styles={styles}
            />
          ))}
        </View>
      )}
      <Field
        disabled={disabled}
        label={t("thinking")}
        value={value.thinking ?? ""}
        onChange={(thinking) => change({ ...value, thinking: thinking || undefined })}
        styles={styles}
      />
      {selected?.thinkingOptions && selected.thinkingOptions.length > 0 && (
        <View style={styles.buttons}>
          {selected.thinkingOptions.map((option) => (
            <Button
              disabled={disabled}
              key={option.id}
              label={option.label}
              selected={value.thinking === option.id}
              onPress={() => change({ ...value, thinking: option.id })}
              styles={styles}
            />
          ))}
        </View>
      )}
      {!!catalogError && <Text style={styles.muted}>{catalogError}</Text>}
    </>
  );
}

function AgentSettings({
  node,
  change,
  styles,
  disabled,
}: {
  node: AgentNode;
  change(node: AgentNode): void;
  styles: Styles;
  disabled: boolean;
}) {
  const { t } = useWorkflowTranslation();
  return (
    <>
      <AgentTargetSettings
        value={{
          provider: node.provider,
          profile: node.profile,
          model: node.model,
          thinking: node.thinking,
        }}
        change={(next) => change({ ...node, ...next })}
        styles={styles}
        disabled={disabled}
      />
      <View style={styles.buttons}>
        {(["write", "read-only"] as const).map((access) => (
          <Button
            disabled={disabled}
            key={access}
            label={access === "write" ? t("write") : t("readOnly")}
            selected={node.access === access}
            onPress={() => change({ ...node, access })}
            styles={styles}
          />
        ))}
      </View>
      <Text style={styles.muted}>{t("backupAgent")}</Text>
      {node.backup ? (
        <>
          <Text style={styles.muted}>{t("backupAgentHint")}</Text>
          <AgentTargetSettings
            value={node.backup}
            change={(backup) => change({ ...node, backup })}
            styles={styles}
            disabled={disabled}
            allowInherit={false}
          />
          <Button
            disabled={disabled}
            label={t("removeBackup")}
            styles={styles}
            onPress={() => change({ ...node, backup: undefined })}
          />
        </>
      ) : (
        <Button
          disabled={disabled}
          label={t("addBackup")}
          styles={styles}
          onPress={() => change({ ...node, backup: {} })}
        />
      )}
    </>
  );
}

function LoopLimit({
  node,
  change,
  disabled,
  styles,
}: {
  node: Extract<WorkflowNode, { kind: "loop" }>;
  change(node: WorkflowNode): void;
  disabled: boolean;
  styles: Styles;
}) {
  const { t } = useWorkflowTranslation();
  return (
    <>
      <Pressable
        accessibilityRole="checkbox"
        accessibilityLabel={t("unlimitedIterations")}
        aria-checked={node.maxIterations === "unlimited"}
        disabled={disabled || node.onLimit.length > 0}
        style={[styles.button, node.maxIterations === "unlimited" && styles.selected]}
        onPress={() =>
          change({
            ...node,
            maxIterations: node.maxIterations === "unlimited" ? 2 : "unlimited",
          })
        }
      >
        <Text style={styles.text}>
          {node.maxIterations === "unlimited" ? "☑ " : "☐ "}
          {t("unlimitedIterations")}
        </Text>
      </Pressable>
      {node.onLimit.length > 0 && <Text style={styles.muted}>{t("limitBranchHint")}</Text>}
    </>
  );
}

function NodeSettings({
  node,
  nodes,
  update,
  change,
  agents,
  styles,
  disabled,
}: {
  nodes: WorkflowNode[];
  update(nodes: WorkflowNode[]): void;
  node: WorkflowNode;
  change(node: WorkflowNode): void;
  agents: AgentNode[];
  styles: Styles;
  disabled: boolean;
}) {
  const { t } = useWorkflowTranslation();
  const field = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    multiline = false,
  ) => (
    <Field
      label={label}
      value={value}
      onChange={onChange}
      styles={styles}
      multiline={multiline}
      disabled={disabled}
    />
  );
  const conversion = node.kind === "user-input" ? convertInput(nodes, node) : undefined;
  let condition: Extract<WorkflowNode, { kind: "condition" }>["condition"] | undefined;
  if (node.kind === "condition") condition = node.condition;
  if (node.kind === "loop") condition = node.until;
  const changeCondition = (next: NonNullable<typeof condition>) => {
    if (node.kind === "condition") change({ ...node, condition: next });
    if (node.kind === "loop") change({ ...node, until: next });
  };
  return (
    <>
      {field(t("name"), node.label, (label) => change({ ...node, label }))}
      {node.kind === "end" && (
        <>
          <Pressable
            accessibilityRole="checkbox"
            accessibilityLabel={t("cleanup")}
            aria-checked={Boolean(node.cleanupSharedDirectory)}
            disabled={disabled}
            style={[styles.button, node.cleanupSharedDirectory && styles.selected]}
            onPress={() =>
              change({ ...node, cleanupSharedDirectory: !node.cleanupSharedDirectory })
            }
          >
            <Text style={styles.text}>
              {node.cleanupSharedDirectory ? "☑ " : "☐ "}
              {t("cleanup")}
            </Text>
          </Pressable>
          <Text style={node.cleanupSharedDirectory ? styles.error : styles.muted}>
            {t(node.cleanupSharedDirectory ? "cleanupWarning" : "cleanupOff")}
          </Text>
        </>
      )}
      {node.kind === "create-agent" && (
        <AgentSettings node={node} change={change} styles={styles} disabled={disabled} />
      )}
      {node.kind === "agent-turn" && (
        <>
          <View style={styles.buttons}>
            {agents.map((agent) => (
              <Button
                disabled={disabled}
                key={agent.id}
                label={agent.label}
                selected={node.agent === agent.id}
                onPress={() => change({ ...node, agent: agent.id })}
                styles={styles}
              />
            ))}
          </View>
          {field(t("prompt"), node.prompt, (prompt) => change({ ...node, prompt }), true)}
          <LineList
            disabled={disabled}
            key={node.id + "-inputs"}
            label={t("inputs")}
            values={node.inputs}
            onChange={(inputs) => change({ ...node, inputs })}
            styles={styles}
          />
          <LineList
            disabled={disabled}
            key={node.id + "-outputs"}
            label={t("outputs")}
            values={node.outputs}
            onChange={(outputs) => change({ ...node, outputs })}
            styles={styles}
          />
        </>
      )}
      {(node.kind === "user-input" || node.kind === "approval") && (
        <>
          {field(t("question"), node.question, (question) => change({ ...node, question }), true)}
          <LineList
            label={t("reviewPaths")}
            values={node.inputs}
            onChange={(inputs) => change({ ...node, inputs })}
            disabled={disabled}
            styles={styles}
          />
          {field(t("answerPath"), node.output, (output) => change({ ...node, output }))}
          {node.kind === "approval" ? (
            <ApprovalSettings node={node} change={change} styles={styles} disabled={disabled} />
          ) : (
            <>
              <Button
                label={t("convert")}
                disabled={disabled || !conversion}
                styles={styles}
                onPress={() => conversion && update(conversion)}
              />
              <Text style={styles.muted}>
                {conversion ? t("convertHint") : t("convertBlocked")}
              </Text>
            </>
          )}
        </>
      )}
      {node.kind === "loop" && (
        <>
          <LoopLimit node={node} change={change} disabled={disabled} styles={styles} />
          {node.maxIterations !== "unlimited" &&
            field(t("iterations"), String(node.maxIterations), (value) =>
              change({ ...node, maxIterations: Number(value) || 0 }),
            )}
        </>
      )}
      {condition && (
        <>
          {field(t("conditionFile"), condition.file, (file) =>
            changeCondition({ ...condition, file }),
          )}
          {field(t("jsonKey"), condition.key ?? "", (key) =>
            changeCondition({ ...condition, key: key || undefined }),
          )}
          <ConditionValue
            disabled={disabled}
            key={node.id}
            value={condition.equals}
            onChange={(equals) => changeCondition({ ...condition, equals })}
            styles={styles}
          />
        </>
      )}
    </>
  );
}

function ApprovalSettings({
  node,
  change,
  styles,
  disabled,
}: {
  node: ApprovalNode;
  change(node: WorkflowNode): void;
  styles: Styles;
  disabled: boolean;
}) {
  const { t } = useWorkflowTranslation();
  const fields = node.fields ?? [];
  // Keys stay stable while the result key and label are being typed.
  const [rows, setRows] = useState(() => fields.map((field) => field.key));
  function add() {
    let index = fields.length + 1;
    while (fields.some((item) => item.key === "field" + index)) index++;
    setRows([...rows, "field" + index + "-" + Math.random().toString(36).slice(2)]);
    change({ ...node, fields: [...fields, { key: "field" + index, label: "", type: "text" }] });
  }
  return (
    <>
      <Text style={styles.muted}>{t("approvalHint")}</Text>
      <Text style={styles.text}>{t("onReject")}</Text>
      <View style={styles.buttons}>
        {(["stop", "continue"] as const).map((mode) => (
          <Button
            key={mode}
            label={mode === "stop" ? t("stopWorkflow") : t("continue")}
            styles={styles}
            disabled={disabled}
            selected={(node.onReject ?? "stop") === mode}
            onPress={() => change({ ...node, onReject: mode })}
          />
        ))}
      </View>
      {fields.map((item, index) => {
        const update = (patch: Partial<typeof item>) =>
          change({
            ...node,
            fields: fields.map((field, i) => (i === index ? { ...field, ...patch } : field)),
          });
        return (
          <View key={rows[index]} style={styles.node}>
            <Field
              label={t("fieldLabel")}
              value={item.label}
              onChange={(label) => update({ label })}
              styles={styles}
              disabled={disabled}
            />
            <Field
              label={t("resultKey")}
              value={item.key}
              onChange={(key) => update({ key })}
              styles={styles}
              disabled={disabled}
            />
            <View style={styles.buttons}>
              {(["text", "number", "choice", "boolean"] as const).map((type) => (
                <Button
                  key={type}
                  label={t(type)}
                  selected={item.type === type}
                  disabled={disabled}
                  styles={styles}
                  onPress={() =>
                    update({ type, options: type === "choice" ? (item.options ?? []) : undefined })
                  }
                />
              ))}
            </View>
            {item.type === "choice" && (
              <LineList
                label={t("choices")}
                values={item.options}
                onChange={(options) => update({ options })}
                styles={styles}
                disabled={disabled}
              />
            )}
            <View style={styles.buttons}>
              <Button
                label={item.required === false ? t("optional") : t("required")}
                selected={item.required !== false}
                disabled={disabled}
                styles={styles}
                onPress={() => update({ required: item.required === false })}
              />
              <Button
                label={t("removeField")}
                disabled={disabled}
                styles={styles}
                onPress={() => {
                  setRows(rows.filter((_, i) => i !== index));
                  change({ ...node, fields: fields.filter((_, i) => i !== index) });
                }}
              />
            </View>
          </View>
        );
      })}
      <Button
        label={t("addField")}
        disabled={disabled || fields.length >= 30}
        styles={styles}
        onPress={add}
      />
    </>
  );
}

function LineList({
  label,
  values,
  onChange,
  styles,
  disabled,
}: {
  label: string;
  values?: string[];
  onChange(values: string[]): void;
  styles: Styles;
  disabled: boolean;
}) {
  const [text, setText] = useState(values?.join("\n") ?? "");
  return (
    <Field
      disabled={disabled}
      label={label}
      value={text}
      styles={styles}
      multiline
      onChange={(value) => {
        setText(value);
        onChange(
          value
            .split("\n")
            .map((entry) => entry.trim())
            .filter(Boolean),
        );
      }}
    />
  );
}

function ConditionValue({
  value,
  onChange,
  styles,
  disabled,
}: {
  value: unknown;
  onChange(
    value: NonNullable<Extract<WorkflowNode, { kind: "loop" }>["until"]["equals"]> | null,
  ): void;
  styles: Styles;
  disabled: boolean;
}) {
  const { t } = useWorkflowTranslation();
  const [text, setText] = useState(JSON.stringify(value));
  return (
    <Field
      disabled={disabled}
      label={t("equals")}
      value={text}
      styles={styles}
      onChange={(next) => {
        setText(next);
        try {
          onChange(JSON.parse(next));
        } catch {
          onChange(next);
        }
      }}
    />
  );
}

function replaceBranch(node: WorkflowNode, index: number, nodes: WorkflowNode[]): WorkflowNode {
  switch (node.kind) {
    case "parallel":
      return {
        ...node,
        branches: node.branches.map((branch, i) => (i === index ? nodes : branch)),
      };
    case "condition":
      return index === 0 ? { ...node, whenTrue: nodes } : { ...node, otherwise: nodes };
    case "loop":
      return index === 0 ? { ...node, body: nodes } : { ...node, onLimit: nodes };
    default:
      return node;
  }
}

interface NodeLocation {
  nodes: WorkflowNode[];
  index: number;
  update(nodes: WorkflowNode[]): void;
}

function locate(
  nodes: WorkflowNode[],
  id: string | null,
  update: NodeLocation["update"],
): NodeLocation | undefined {
  for (const [index, node] of nodes.entries()) {
    if (node.id === id) return { nodes, index, update };
    for (const [slot, branch] of childLists(node).entries()) {
      const found = locate(branch, id, (next) =>
        update(nodes.map((item, i) => (i === index ? replaceBranch(item, slot, next) : item))),
      );
      if (found) return found;
    }
  }
}

function insertionLabel(t: WorkflowTranslate, node?: WorkflowNode, branch?: number) {
  if (!node) return t("addNode");
  if (branch !== undefined) return t("addBranchNode", { branch: branchLabel(t, node, branch) });
  return t(node.kind === "end" ? "addBefore" : "addAfter", { name: node.label });
}

function useReorderGesture(
  enabled: boolean,
  options: {
    revision: string;
    selected: string | null;
    location: NodeLocation | undefined;
    disabled: boolean;
    moveCandidate(index: number): WorkflowNode[] | undefined;
    moveTo(index: number): void;
  },
) {
  const [dropIndex, setDropIndex] = useState<number>();
  const drag = useRef<{ revision: string; selected: string | null; index: number } | undefined>(
    undefined,
  );
  const handle = useRef<View>(null);
  const gesture = useRef(options);
  gesture.current = options;
  const cancel = useCallback(() => {
    drag.current = undefined;
    setDropIndex(undefined);
  }, []);
  const actions = useMemo(() => {
    const candidate = (dy: number) => {
      const current = gesture.current;
      const original = drag.current;
      if (
        current.disabled ||
        !original ||
        original.revision !== current.revision ||
        original.selected !== current.selected ||
        !current.location
      )
        return undefined;
      const index = Math.max(
        0,
        Math.min(current.location.nodes.length - 1, original.index + Math.round(dy / 30)),
      );
      return current.moveCandidate(index) ? index : undefined;
    };
    return {
      start() {
        const { revision, selected, location, disabled } = gesture.current;
        if (disabled || !location) return false;
        drag.current = { revision, selected, index: location.index };
        return true;
      },
      move: (dy: number) => setDropIndex(candidate(dy)),
      release(dy: number) {
        const index = candidate(dy);
        cancel();
        if (index !== undefined) gesture.current.moveTo(index);
      },
      cancel,
    };
  }, [cancel]);
  useLayoutEffect(() => {
    if (enabled) return attachPointerDrag(handle.current, actions);
  }, [enabled, actions]);
  const panHandlers = useMemo(
    () =>
      Platform.OS === "web"
        ? undefined
        : PanResponder.create({
            onStartShouldSetPanResponder: () => !gesture.current.disabled,
            onPanResponderGrant: actions.start,
            onPanResponderMove: (_, { dy }) => actions.move(dy),
            onPanResponderRelease: (_, { dy }) => actions.release(dy),
            onPanResponderTerminate: actions.cancel,
          }).panHandlers,
    [actions],
  );
  return { dropIndex, handle, panHandlers, cancel };
}

function branchDependencies(nodes: WorkflowNode[], inherited = new Set<string>()) {
  const agents = new Set(inherited);
  for (const node of nodes) {
    if (node.kind === "create-agent") agents.add(node.id);
    if (node.kind === "agent-turn" && !agents.has(node.agent)) return false;
    if (childLists(node).some((branch) => !branchDependencies(branch, agents))) return false;
  }
  return true;
}

function sequenceAccess(node: WorkflowNode): { reads: string[]; writes: string[] } {
  switch (node.kind) {
    case "agent-turn":
      return { reads: node.inputs ?? [], writes: node.outputs ?? [] };
    case "approval":
    case "user-input":
      return { reads: node.inputs ?? [], writes: [node.output] };
    default: {
      const children = childLists(node).flat().map(sequenceAccess);
      const reads = children.flatMap((child) => child.reads);
      if (node.kind === "condition") reads.push(node.condition.file);
      if (node.kind === "loop") reads.push(node.until.file);
      return { reads, writes: children.flatMap((child) => child.writes) };
    }
  }
}

function independent(first: WorkflowNode, second: WorkflowNode) {
  const left = sequenceAccess(first);
  const right = sequenceAccess(second);
  return (
    !left.writes.some((file) =>
      [...right.reads, ...right.writes].some((name) => overlaps(name, file)),
    ) && !right.writes.some((file) => left.reads.some((name) => overlaps(name, file)))
  );
}

function reorderSequence(nodes: WorkflowNode[], location: NodeLocation, index: number) {
  const { nodes: siblings, index: previous } = location;
  const node = siblings[previous];
  const destination = siblings[index];
  if (!destination || index === previous || node.kind === "end" || destination.kind === "end")
    return undefined;
  const start = Math.min(index, previous);
  const end = Math.max(index, previous);
  if (siblings.slice(start, end + 1).some((other) => other !== node && !independent(node, other)))
    return undefined;
  const sequence = [...siblings];
  sequence.splice(previous, 1);
  sequence.splice(index, 0, node);
  let candidate = nodes;
  locate(nodes, node.id, (next) => {
    candidate = next;
  })?.update(sequence);
  return branchDependencies(candidate) &&
    workflowDefinition.safeParse({ version: 1, nodes: candidate }).success
    ? sequence
    : undefined;
}

function SequenceControls({
  nodes,
  location,
  node,
  revision,
  clearSelection,
  disabled,
  styles,
}: {
  nodes: WorkflowNode[];
  location: NodeLocation;
  node: WorkflowNode;
  revision: string;
  clearSelection(): void;
  disabled: boolean;
  styles: Styles;
}) {
  const { t } = useWorkflowTranslation();
  const selected = node.id;
  function moveCandidate(index: number) {
    return location && reorderSequence(nodes, location, index);
  }
  function moveTo(index: number) {
    const candidate = moveCandidate(index);
    if (location && candidate) location.update(candidate);
  }
  const canDrag = !disabled && node.kind !== "end" && location.nodes.length > 1;
  const { dropIndex, handle, panHandlers, cancel } = useReorderGesture(canDrag, {
    revision,
    selected,
    location,
    disabled,
    moveCandidate,
    moveTo,
  });
  return (
    <>
      {dropIndex !== undefined && (
        <View style={styles.buttons}>
          <Text accessibilityLiveRegion="polite" style={styles.muted}>
            {t(dropIndex < location.index ? "dropBefore" : "dropAfter", {
              label: location.nodes[dropIndex]?.label ?? "",
            })}
          </Text>
          <Button label={t("cancelReorder")} onPress={cancel} styles={styles} />
        </View>
      )}
      <View style={styles.buttons}>
        {canDrag && (
          <View
            ref={handle}
            {...panHandlers}
            style={styles.dragHandle}
            accessible
            accessibilityLabel={t("reorderHandle")}
          >
            <Text style={styles.text}>⠿ {t("reorderHandle")}</Text>
          </View>
        )}
        <Button
          label={t("moveUp")}
          disabled={disabled || !moveCandidate(location.index - 1)}
          onPress={() => moveTo(location.index - 1)}
          styles={styles}
        />
        <Button
          label={t("moveDown")}
          disabled={disabled || !moveCandidate(location.index + 1)}
          onPress={() => moveTo(location.index + 1)}
          styles={styles}
        />
        <Button
          label={t("remove")}
          disabled={disabled}
          onPress={() => {
            location.update(location.nodes.filter((item) => item.id !== node.id));
            clearSelection();
          }}
          styles={styles}
        />
      </View>
    </>
  );
}

function CanvasEditor({
  nodes,
  update,
  selected,
  revision,
  select,
  theme,
  styles,
  disabled,
  compact,
  documentId,
  documentState,
  onDocumentStateChange,
}: {
  nodes: WorkflowNode[];
  update(nodes: WorkflowNode[]): void;
  selected: string | null;
  revision: string;
  select(id: string | null): void;
  theme: Theme;
  styles: Styles;
  disabled: boolean;
  compact: boolean;
  documentId?: string;
  documentState?: CanvasDocumentState;
  onDocumentStateChange?(update: CanvasDocumentChange): void;
}) {
  const { t } = useWorkflowTranslation();
  const [branch, setBranch] = useState<number>();
  const location = locate(nodes, selected, update);
  const node = location?.nodes[location.index];
  const branches = node ? childLists(node) : [];
  const target = branch === undefined ? undefined : branches[branch];
  function selectNode(id: string | null) {
    select(id);
    onDocumentStateChange?.({ documentId, selection: id });
    setBranch(undefined);
  }
  function change(next: WorkflowNode) {
    if (!location) return;
    location.update(location.nodes.map((item, i) => (i === location.index ? next : item)));
  }
  function insert(kind: Kind) {
    const next = emptyNode(kind, t(`node.${kind}`));
    if (kind === "end") {
      update([...nodes, next]);
    } else if (node && target && branch !== undefined) {
      change(replaceBranch(node, branch, [...target, next]));
    } else if (location) {
      const copy = [...location.nodes];
      copy.splice(location.index + (node?.kind === "end" ? 0 : 1), 0, next);
      location.update(copy);
    } else {
      const copy = [...nodes];
      const index = selected === "shared-directory" ? 0 : nodes.length - Number(hasEnd);
      copy.splice(index, 0, next);
      update(copy);
    }
    selectNode(next.id);
  }
  const hasEnd = nodes.at(-1)?.kind === "end";
  const canEnd = !hasEnd && !target && (location?.nodes ?? nodes) === nodes;
  const insertLabel = insertionLabel(t, node, target ? branch : undefined);
  return (
    <>
      <WorkflowCanvas
        nodes={nodes}
        allowFreePan={!compact}
        colors={theme}
        selected={selected}
        select={selectNode}
        documentId={documentId}
        documentState={documentState}
        onDocumentStateChange={onDocumentStateChange}
        reorder={
          disabled
            ? undefined
            : (source, destination, commit) => {
                const origin = locate(nodes, source, update);
                const landing = locate(nodes, destination, update);
                if (!origin || !landing || origin.nodes !== landing.nodes) return;
                const candidate = reorderSequence(nodes, origin, landing.index);
                if (!candidate) return;
                if (commit) {
                  origin.update(candidate);
                  selectNode(source);
                }
                return landing.index < origin.index ? "before" : "after";
              }
        }
      />
      {node && location && (
        <View style={styles.node}>
          <SequenceControls
            nodes={nodes}
            location={location}
            node={node}
            revision={revision}
            clearSelection={() => selectNode(null)}
            disabled={disabled}
            styles={styles}
          />
          <NodeSettings
            key={node.id + ":" + revision}
            node={node}
            change={change}
            nodes={nodes}
            update={update}
            agents={allAgents(nodes)}
            styles={styles}
            disabled={disabled}
          />
        </View>
      )}
      <View style={styles.field}>
        {node && branches.length > 0 && (
          <View style={styles.buttons}>
            <Button
              label={t("after")}
              selected={branch === undefined}
              onPress={() => setBranch(undefined)}
              styles={styles}
            />
            {branches.map((_, index) => {
              const label = branchLabel(t, node, index);
              return (
                <Button
                  key={label}
                  label={label}
                  selected={branch === index}
                  onPress={() => setBranch(index)}
                  styles={styles}
                />
              );
            })}
            {node.kind === "parallel" && branches.length < 6 && (
              <Button
                label={t("addBranch")}
                disabled={disabled}
                onPress={() => {
                  change({ ...node, branches: [...branches, []] });
                  setBranch(branches.length);
                }}
                styles={styles}
              />
            )}
          </View>
        )}
        <Text style={styles.muted}>{insertLabel}</Text>
        <View style={styles.buttons}>
          {kinds.map((kind) => (
            <Button
              key={kind}
              icon={nodeIcons[kind]}
              label={t(`node.${kind}`)}
              disabled={disabled || (kind === "end" && !canEnd)}
              styles={styles}
              onPress={() => insert(kind)}
            />
          ))}
        </View>
      </View>
    </>
  );
}

type EditorError = string | { key: "freeForm" | "invalidSource" | "endPlacement"; detail?: string };

function editorError(t: WorkflowTranslate, error: EditorError) {
  return typeof error === "string" ? error : [t(error.key), error.detail].filter(Boolean).join(" ");
}

function DefaultAutoOptimizeToggle({
  graph,
  disabled,
  colors,
  onChange,
}: {
  graph: WorkflowDefinition;
  disabled: boolean;
  colors: Theme;
  onChange(next: WorkflowDefinition): void;
}) {
  const { t } = useWorkflowTranslation();
  const autoOptimize = graph.autoOptimize ?? true;
  return (
    <WorkflowSetting
      colors={colors}
      icon="Sparkles"
      label={t("defaultAutoOptimize")}
      hint={t("autoOptimizeHint")}
      checked={autoOptimize}
      disabled={disabled}
      onPress={() => {
        const { autoOptimize: _previous, ...rest } = graph;
        onChange(autoOptimize ? { ...rest, autoOptimize: false } : rest);
      }}
    />
  );
}

function restoredGraph(source: string) {
  try {
    return parseWorkflowSource(source);
  } catch {
    return undefined;
  } // A partially typed structured draft can still be edited as Python.
}

// eslint-disable-next-line complexity -- the editor coordinates canvas, source and document state
export function WorkflowEditor({
  agentId,
  runId,
  initialSource,
  digest,
  definition,
  save,
  askAi,
  disabled,
  compact = true,
  theme,
  dirty,
  onOpeningChange,
  documentId,
  documentState,
  onDocumentStateChange,
}: {
  agentId: string;
  runId?: string;
  initialSource: string;
  digest: string;
  definition?: WorkflowDefinition;
  save?(source: string, digest: string): void;
  askAi?(instruction: string, source: string, digest: string): Promise<unknown>;
  disabled: boolean;
  compact?: boolean;
  theme: Theme;
  dirty?(dirty: boolean): void;
  onOpeningChange?(opening: boolean): void;
  documentId?: string;
  documentState?: CanvasDocumentState & { source?: string; digest?: string; baseline?: string };
  onDocumentStateChange?(
    update: CanvasDocumentChange & {
      source?: string;
      digest?: string;
      baseline?: string;
      dirty?: boolean;
    },
  ): void;
}) {
  const { t } = useWorkflowTranslation();
  const [view, setView] = useState<"canvas" | "python">(definition ? "canvas" : "python");
  const [source, setSource] = useState(documentState?.source ?? initialSource);
  const [base, setBase] = useState({
    digest: documentState?.digest ?? digest,
    source: documentState?.baseline ?? documentState?.source ?? initialSource,
  });
  const [graph, setGraph] = useState(() =>
    documentState?.source !== undefined ? restoredGraph(documentState.source) : definition,
  );
  const [selected, select] = useState<string | null>(documentState?.selection ?? null);
  const activeDocument = useRef(documentId);
  const latestDocumentChange = useRef(onDocumentStateChange);
  latestDocumentChange.current = onDocumentStateChange;
  useEffect(() => {
    if (!documentId || activeDocument.current === documentId) return;
    activeDocument.current = documentId;
    if (!documentState) return;
    const nextSource = documentState.source ?? initialSource;
    setSource(nextSource);
    setBase({
      digest: documentState.digest ?? digest,
      source: documentState.baseline ?? nextSource,
    });
    setGraph(restoredGraph(nextSource));
    select(documentState.selection ?? null);
    setSent(false);
  }, [digest, documentId, documentState, initialSource]);
  const [instruction, setInstruction] = useState("");
  const [requesting, setRequesting] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<EditorError>("");
  const styles = stylesFor(theme);
  const changed = source !== base.source;
  const conflict = base.digest !== digest && changed && source !== initialSource;
  const locked = disabled || requesting || conflict;

  useEffect(() => {
    dirty?.(changed);
  }, [changed, dirty]);
  useEffect(() => {
    if (!documentId || activeDocument.current !== documentId) return;
    latestDocumentChange.current?.({
      documentId,
      source,
      digest: base.digest,
      baseline: base.source,
      dirty: changed,
    });
  }, [base.digest, base.source, changed, documentId, source]);
  useEffect(() => {
    if (base.digest === digest || conflict) return;
    setBase({ digest, source: initialSource });
    setSource(initialSource);
    setGraph(definition);
    setSent(false);
    if (!definition) setView("python");
  }, [base.digest, conflict, definition, digest, initialSource]);

  function changeSource(next: string) {
    setSource(next);
    setError("");
  }

  function canvas() {
    if (view === "canvas") return;
    try {
      const next = parseWorkflowSource(source);
      if (!next) return setError({ key: "freeForm" });
      setGraph(next);
      setView("canvas");
      setError("");
    } catch (failure) {
      setError({
        key:
          failure instanceof z.ZodError &&
          failure.issues.some(
            (issue) => issue.code === "custom" && issue.params?.rule === "endPlacement",
          )
            ? "endPlacement"
            : "invalidSource",
        detail: failure instanceof Error ? failure.message : String(failure),
      });
    }
  }

  function requestEdit() {
    setError("");
    setSent(false);
    setRequesting(true);
    if (!askAi) return;
    void askAi(instruction.trim(), source, base.digest)
      .then(() => {
        setInstruction("");
        return setSent(true);
      })
      .catch((failure: unknown) => {
        setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => setRequesting(false));
  }

  return (
    <View style={styles.node}>
      <View style={styles.buttons}>
        <Button
          icon="Workflow"
          label={t("canvas")}
          selected={view === "canvas"}
          onPress={canvas}
          styles={styles}
        />
        <Button
          icon="CodeXml"
          label="Python"
          selected={view === "python"}
          onPress={() => setView("python")}
          styles={styles}
        />
        {save && (
          <Button
            icon="Check"
            label={t("apply")}
            disabled={!changed || locked}
            onPress={() => save(source, base.digest)}
            styles={styles}
          />
        )}
      </View>
      {runId && (
        <WorkflowLibrary
          agentId={agentId}
          colors={theme}
          disabled={locked}
          review={{ runId, digest: base.digest, script: changed ? source : undefined }}
          onOpeningChange={onOpeningChange}
        />
      )}
      {conflict && save && (
        <View style={styles.field}>
          <Text accessibilityRole="alert" style={styles.muted}>
            {t("conflict")}
          </Text>
          <View style={styles.buttons}>
            <Button
              label={t("load")}
              styles={styles}
              disabled={disabled}
              onPress={() => changeSource(initialSource)}
            />
            <Button
              label={t("useMine")}
              styles={styles}
              disabled={disabled}
              onPress={() => save(source, digest)}
            />
          </View>
        </View>
      )}
      {error !== "" && (
        <Text accessibilityRole="alert" style={styles.error}>
          {editorError(t, error)}
        </Text>
      )}
      {view === "python" ? (
        <TextInput
          accessibilityLabel={t("pythonSource")}
          editable={!disabled}
          value={source}
          onChangeText={changeSource}
          multiline
          autoCapitalize="none"
          autoCorrect={false}
          style={[styles.input, styles.source]}
        />
      ) : (
        graph && (
          <>
            <DefaultAutoOptimizeToggle
              graph={graph}
              disabled={locked}
              colors={theme}
              onChange={(next) => {
                setGraph(next);
                changeSource(workflowSource(next));
              }}
            />
            <CanvasEditor
              nodes={graph.nodes}
              compact={compact}
              selected={selected}
              revision={base.digest}
              select={select}
              styles={styles}
              theme={theme}
              documentId={documentId}
              documentState={documentState}
              onDocumentStateChange={onDocumentStateChange}
              disabled={locked}
              update={(nodes) => {
                const next = { ...graph, nodes };
                setGraph(next);
                changeSource(workflowSource(next));
              }}
            />
          </>
        )
      )}
      {askAi && (
        <>
          <Field
            label={t("aiChanges")}
            disabled={disabled}
            value={instruction}
            onChange={setInstruction}
            styles={styles}
            multiline
          />
          <View style={styles.buttons}>
            <Button
              icon="Sparkles"
              label={t("askAi")}
              styles={styles}
              disabled={locked || !instruction.trim()}
              onPress={requestEdit}
            />
            {sent && (
              <Text accessibilityLiveRegion="polite" style={styles.muted}>
                {t("sent")}
              </Text>
            )}
          </View>
        </>
      )}
    </View>
  );
}

function stylesFor(colors: Theme) {
  return StyleSheet.create({
    node: {
      gap: 10,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 8,
      padding: 10,
      backgroundColor: colors.surface1,
    },
    dragHandle: {
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 5,
      backgroundColor: colors.surface2,
    },
    buttons: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
    button: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      minHeight: 36,
      backgroundColor: colors.surface2,
      padding: 8,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: colors.border,
    },
    selected: { borderColor: colors.accent, backgroundColor: colors.surface0 },
    disabled: { opacity: 0.5 },
    text: { color: colors.foreground },
    muted: { color: colors.foregroundMuted, fontSize: 13, lineHeight: 19 },
    error: { color: colors.statusDanger },
    field: { gap: 4 },
    input: {
      padding: 8,
      color: colors.foreground,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 6,
    },
    multiline: { minHeight: 60, textAlignVertical: "top" },
    source: { minHeight: 260, fontFamily: "monospace", textAlignVertical: "top" },
  });
}
