import { useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { useWindowDimensions } from "react-native";
import { PluginTranslationProvider, PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { WorkflowCanvas } from "../../plugins/agent-orchestration/client/workflow-canvas";
import { WorkflowEditor } from "../../plugins/agent-orchestration/client/workflow-editor";
import { parseWorkflowSource } from "../../plugins/agent-orchestration/shared/workflow-definition";

const colors = {
  surface0: "#14161b",
  surface1: "#1c1f26",
  surface2: "#292e38",
  border: "#444950",
  foreground: "#fafafa",
  foregroundMuted: "#babeca",
  accent: "#316ad8",
  accentForeground: "#fff",
  statusDanger: "#fc8087",
  statusWarning: "#ffc059",
  statusSuccess: "#58c080",
};
const noop = () => {};
const runtime = new PluginTranslationRuntime({ getLocale: () => "zh-CN", subscribe: () => noop });
const source = window.workflowSource;
const definition = parseWorkflowSource(source);
const execution = [
  {
    key: "request",
    nodeId: "request",
    status: "done",
    kind: "approval",
    label: "填写修改需求",
  },
];
function save(next) {
  window.saved.push(parseWorkflowSource(next).nodes.map((node) => node.id));
  window.savedSources.push(next);
}
function Preview() {
  const { width } = useWindowDimensions();
  const compact = width < 768;
  const [mode, setMode] = useState("edit");
  const [revision, reset] = useState(0);
  const [selected, select] = useState();
  const resetEditor = useCallback(() => reset((current) => current + 1), []);
  const showRunning = useCallback(() => setMode("running"), []);
  return (
    <PluginTranslationProvider runtime={runtime}>
      <header>
        <button type="button" onClick={resetEditor}>
          重置
        </button>
        <button type="button" onClick={showRunning}>
          运行态
        </button>
        <span>画布模拟验收 · {window.buildId}</span>
      </header>
      {mode === "running" ? (
        <WorkflowCanvas
          allowFreePan={!compact}
          nodes={definition.nodes}
          colors={colors}
          selected={selected}
          select={select}
          runStatus="running"
          execution={execution}
        />
      ) : (
        <WorkflowEditor
          compact={compact}
          key={revision}
          agentId="preview"
          runId="preview"
          definition={definition}
          initialSource={source}
          digest="draft"
          theme={colors}
          disabled={false}
          save={save}
          askAi={noop}
          dirty={noop}
          onOpeningChange={noop}
        />
      )}
    </PluginTranslationProvider>
  );
}
createRoot(document.querySelector("#root")).render(<Preview />);
