/* eslint-disable react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-array-as-prop, react-perf/jsx-no-new-object-as-prop -- The recursive editor binds controls to the current local document and renders them together. */
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { usePaseo, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { WorkflowLibrary } from "./workflow-library.js";
import {
  childLists,
  parseWorkflowSource,
  workflowSource,
  type WorkflowDefinition,
  type WorkflowNode,
} from "../shared/workflow-definition.js";

const kinds = {
  "create-agent": "Create Agent",
  "agent-turn": "Run Agent",
  "user-input": "Wait for input",
  parallel: "Parallel",
  condition: "Condition",
  loop: "Loop",
} as const;

type Kind = keyof typeof kinds;
type Theme = PluginAgentPanelProps["theme"]["colors"];
type Styles = ReturnType<typeof stylesFor>;
type AgentNode = Extract<WorkflowNode, { kind: "create-agent" }>;

function emptyNode(kind: Kind): WorkflowNode {
  const fields = { id: kind + "-" + Math.random().toString(36).slice(2, 10), label: kinds[kind] };
  const condition = { file: "review.json", key: "approved", equals: true };
  switch (kind) {
    case "create-agent":
      return { ...fields, kind, access: "write" };
    case "agent-turn":
      return { ...fields, kind, agent: "", prompt: "" };
    case "user-input":
      return { ...fields, kind, question: "", output: "answer.txt" };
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
  label,
  onPress,
  selected,
  disabled,
  styles,
}: {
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
}: {
  label: string;
  value: string;
  onChange(value: string): void;
  styles: Styles;
  multiline?: boolean;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.muted}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChange}
        multiline={multiline}
        style={[styles.input, multiline && styles.multiline]}
      />
    </View>
  );
}

function AgentSettings({
  node,
  change,
  styles,
}: {
  node: AgentNode;
  change(node: AgentNode): void;
  styles: Styles;
}) {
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
  const selectedProfile = catalog.profiles.find((profile) => profile.id === node.profile);
  const provider = node.provider ?? selectedProfile?.provider;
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
  const selected = models.find(({ id }) => id === (node.model ?? selectedProfile?.model));

  return (
    <>
      <Text style={styles.muted}>Provider</Text>
      <View style={styles.buttons}>
        <Button
          label="Inherit"
          selected={!node.provider && !node.profile}
          onPress={() =>
            change({
              ...node,
              provider: undefined,
              profile: undefined,
              model: undefined,
              thinking: undefined,
            })
          }
          styles={styles}
        />
        {catalog.providers.map((item) => (
          <Button
            key={item.id}
            label={item.label}
            selected={node.provider === item.id}
            onPress={() =>
              change({
                ...node,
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
              key={profile.id}
              label={profile.label}
              selected={node.profile === profile.id}
              onPress={() =>
                change({
                  ...node,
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
        label="Model ID"
        value={node.model ?? ""}
        onChange={(model) => change({ ...node, model: model || undefined, thinking: undefined })}
        styles={styles}
      />
      {models.length > 0 && (
        <View style={styles.buttons}>
          {models.map((model) => (
            <Button
              key={model.id}
              label={model.label}
              selected={selected?.id === model.id}
              onPress={() => change({ ...node, model: model.id, thinking: undefined })}
              styles={styles}
            />
          ))}
        </View>
      )}
      <Field
        label="Thinking level"
        value={node.thinking ?? ""}
        onChange={(thinking) => change({ ...node, thinking: thinking || undefined })}
        styles={styles}
      />
      <View style={styles.buttons}>
        {selected?.thinkingOptions?.map((option) => (
          <Button
            key={option.id}
            label={option.label}
            selected={node.thinking === option.id}
            onPress={() => change({ ...node, thinking: option.id })}
            styles={styles}
          />
        ))}
        {(["write", "read-only"] as const).map((access) => (
          <Button
            key={access}
            label={access === "write" ? "Workspace write" : "Request read-only"}
            selected={node.access === access}
            onPress={() => change({ ...node, access })}
            styles={styles}
          />
        ))}
      </View>
      {!!catalogError && <Text style={styles.muted}>{catalogError}</Text>}
    </>
  );
}

function NodeSettings({
  node,
  change,
  agents,
  styles,
}: {
  node: WorkflowNode;
  change(node: WorkflowNode): void;
  agents: AgentNode[];
  styles: Styles;
}) {
  const field = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    multiline = false,
  ) => (
    <Field label={label} value={value} onChange={onChange} styles={styles} multiline={multiline} />
  );
  let condition: Extract<WorkflowNode, { kind: "condition" }>["condition"] | undefined;
  if (node.kind === "condition") condition = node.condition;
  if (node.kind === "loop") condition = node.until;
  const changeCondition = (next: NonNullable<typeof condition>) => {
    if (node.kind === "condition") change({ ...node, condition: next });
    if (node.kind === "loop") change({ ...node, until: next });
  };
  return (
    <>
      {field("Name", node.label, (label) => change({ ...node, label }))}
      {node.kind === "create-agent" && (
        <AgentSettings node={node} change={change} styles={styles} />
      )}
      {node.kind === "agent-turn" && (
        <>
          <View style={styles.buttons}>
            {agents.map((agent) => (
              <Button
                key={agent.id}
                label={agent.label}
                selected={node.agent === agent.id}
                onPress={() => change({ ...node, agent: agent.id })}
                styles={styles}
              />
            ))}
          </View>
          {field("Prompt", node.prompt, (prompt) => change({ ...node, prompt }), true)}
          <ArtifactNames
            key={node.id + "-inputs"}
            label="Input paths, one per line"
            values={node.inputs}
            onChange={(inputs) => change({ ...node, inputs })}
            styles={styles}
          />
          <ArtifactNames
            key={node.id + "-outputs"}
            label="Output paths, one per line"
            values={node.outputs}
            onChange={(outputs) => change({ ...node, outputs })}
            styles={styles}
          />
        </>
      )}
      {node.kind === "user-input" && (
        <>
          {field("Question", node.question, (question) => change({ ...node, question }), true)}
          {field("Answer path", node.output, (output) => change({ ...node, output }))}
        </>
      )}
      {node.kind === "loop" &&
        field("Iteration limit", String(node.maxIterations), (value) =>
          change({ ...node, maxIterations: Number(value) || 0 }),
        )}
      {condition && (
        <>
          {field("Condition artifact", condition.file, (file) =>
            changeCondition({ ...condition, file }),
          )}
          {field("JSON key", condition.key ?? "", (key) =>
            changeCondition({ ...condition, key: key || undefined }),
          )}
          <ConditionValue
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

function ArtifactNames({
  label,
  values,
  onChange,
  styles,
}: {
  label: string;
  values?: string[];
  onChange(values: string[]): void;
  styles: Styles;
}) {
  const [text, setText] = useState(values?.join("\n") ?? "");
  return (
    <Field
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
}: {
  value: unknown;
  onChange(
    value: NonNullable<Extract<WorkflowNode, { kind: "loop" }>["until"]["equals"]> | null,
  ): void;
  styles: Styles;
}) {
  const [text, setText] = useState(JSON.stringify(value));
  return (
    <Field
      label="Equals (JSON)"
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

function Lane({
  nodes,
  update,
  styles,
  agents,
  selected,
  select,
}: {
  nodes: WorkflowNode[];
  update(nodes: WorkflowNode[]): void;
  styles: Styles;
  agents: AgentNode[];
  selected: string | null;
  select(id: string | null): void;
}) {
  return (
    <View style={styles.lane}>
      {nodes.map((node, index) => {
        const setNode = (next: WorkflowNode) =>
          update(nodes.map((item, i) => (i === index ? next : item)));
        const shift = (direction: number) => {
          const copy = [...nodes];
          copy.splice(index, 1);
          copy.splice(index + direction, 0, node);
          update(copy);
        };
        const branchLabels = { condition: ["If true", "Otherwise"], loop: ["Repeat", "On limit"] };
        const slots =
          node.kind === "condition" || node.kind === "loop" ? branchLabels[node.kind] : undefined;
        return (
          <View key={node.id} style={styles.node}>
            <View style={styles.buttons}>
              <Button
                label={node.label || kinds[node.kind]}
                selected={selected === node.id}
                onPress={() => select(selected === node.id ? null : node.id)}
                styles={styles}
              />
              {selected === node.id && (
                <>
                  <Button
                    label="Move up"
                    disabled={index === 0}
                    onPress={() => shift(-1)}
                    styles={styles}
                  />
                  <Button
                    label="Move down"
                    disabled={index === nodes.length - 1}
                    onPress={() => shift(1)}
                    styles={styles}
                  />
                  <Button
                    label="Remove"
                    onPress={() => update(nodes.filter((item) => item.id !== node.id))}
                    styles={styles}
                  />
                </>
              )}
            </View>
            {selected === node.id && (
              <NodeSettings node={node} change={setNode} agents={agents} styles={styles} />
            )}
            {childLists(node).map((branch, branchIndex) => {
              const slot = slots?.[branchIndex] ?? "Branch " + (branchIndex + 1);
              return (
                <View key={slot} style={styles.field}>
                  <Text style={styles.muted}>{slot}</Text>
                  <Lane
                    nodes={branch}
                    agents={agents}
                    select={select}
                    selected={selected}
                    styles={styles}
                    update={(next) => {
                      if (node.kind === "parallel")
                        setNode({
                          ...node,
                          branches: node.branches.map((previous, i) =>
                            i === branchIndex ? next : previous,
                          ),
                        });
                      if (node.kind === "condition")
                        setNode({ ...node, [branchIndex === 0 ? "whenTrue" : "otherwise"]: next });
                      if (node.kind === "loop")
                        setNode({ ...node, [branchIndex === 0 ? "body" : "onLimit"]: next });
                    }}
                  />
                </View>
              );
            })}
            {node.kind === "parallel" && node.branches.length < 6 && selected === node.id && (
              <Button
                label="Add branch"
                onPress={() => setNode({ ...node, branches: [...node.branches, []] })}
                styles={styles}
              />
            )}
          </View>
        );
      })}
      <View style={styles.buttons}>
        {(Object.keys(kinds) as Kind[]).map((kind) => (
          <Button
            key={kind}
            label={kinds[kind]}
            styles={styles}
            onPress={() => {
              const node = emptyNode(kind);
              update([...nodes, node]);
              select(node.id);
            }}
          />
        ))}
      </View>
    </View>
  );
}

export function WorkflowEditor({
  agentId,
  runId,
  initialSource,
  digest,
  definition,
  save,
  askAi,
  disabled,
  theme,
  dirty,
}: {
  agentId: string;
  runId: string;
  initialSource: string;
  digest: string;
  definition?: WorkflowDefinition;
  save(source: string, digest: string): void;
  askAi(instruction: string, source: string, digest: string): Promise<unknown>;
  disabled: boolean;
  theme: Theme;
  dirty(dirty: boolean): void;
}) {
  const [view, setView] = useState<"canvas" | "python">(definition ? "canvas" : "python");
  const [source, setSource] = useState(initialSource);
  const [base, setBase] = useState({ digest, source: initialSource });
  const [graph, setGraph] = useState(definition);
  const [selected, select] = useState<string | null>(null);
  const [instruction, setInstruction] = useState("");
  const [requesting, setRequesting] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const styles = stylesFor(theme);
  const changed = source !== base.source;
  const conflict = base.digest !== digest && changed && source !== initialSource;

  useEffect(() => {
    dirty(changed);
  }, [changed, dirty]);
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
    try {
      const next = parseWorkflowSource(source);
      if (!next) throw new Error("This Python source uses the free-form runtime.");
      setGraph(next);
      setView("canvas");
      setError("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  function requestEdit() {
    setError("");
    setSent(false);
    setRequesting(true);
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
        <Button label="Canvas" selected={view === "canvas"} onPress={canvas} styles={styles} />
        <Button
          label="Python"
          selected={view === "python"}
          onPress={() => setView("python")}
          styles={styles}
        />
        <Button
          label="Apply changes"
          disabled={!changed || conflict || disabled || requesting}
          onPress={() => save(source, base.digest)}
          styles={styles}
        />
      </View>
      <WorkflowLibrary
        agentId={agentId}
        colors={theme}
        disabled={disabled || requesting || conflict}
        review={{ runId, digest: base.digest, script: changed ? source : undefined }}
      />
      {conflict && (
        <View style={styles.field}>
          <Text accessibilityRole="alert" style={styles.muted}>
            The saved draft changed. Your local changes are still here.
          </Text>
          <View style={styles.buttons}>
            <Button
              label="Load saved draft"
              styles={styles}
              disabled={disabled}
              onPress={() => changeSource(initialSource)}
            />
            <Button
              label="Apply my version"
              styles={styles}
              disabled={disabled}
              onPress={() => save(source, digest)}
            />
          </View>
        </View>
      )}
      {error !== "" && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      )}
      {view === "python" ? (
        <TextInput
          accessibilityLabel="Python source"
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
            <Text style={styles.text}>Create shared directory</Text>
            <Lane
              nodes={graph.nodes}
              agents={allAgents(graph.nodes)}
              selected={selected}
              select={select}
              styles={styles}
              update={(nodes) => {
                const next = { ...graph, nodes };
                setGraph(next);
                changeSource(workflowSource(next));
              }}
            />
          </>
        )
      )}
      <Field
        label="Changes for AI"
        value={instruction}
        onChange={setInstruction}
        styles={styles}
        multiline
      />
      <View style={styles.buttons}>
        <Button
          label="Ask AI to edit"
          styles={styles}
          disabled={disabled || requesting || conflict || !instruction.trim()}
          onPress={requestEdit}
        />
        {sent && (
          <Text accessibilityLiveRegion="polite" style={styles.muted}>
            Edit requested
          </Text>
        )}
      </View>
    </View>
  );
}

function stylesFor(colors: Theme) {
  return StyleSheet.create({
    lane: { borderLeftWidth: 2, borderColor: colors.border, paddingLeft: 10, gap: 12 },
    node: {
      gap: 10,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 8,
      padding: 10,
      backgroundColor: colors.surface1,
    },
    buttons: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
    button: {
      backgroundColor: colors.surface2,
      padding: 8,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: colors.border,
    },
    selected: { borderColor: colors.accent },
    disabled: { opacity: 0.5 },
    text: { color: colors.foreground },
    muted: { color: colors.foregroundMuted },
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
