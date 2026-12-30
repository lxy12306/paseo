// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  PluginChatFooterItemProps,
  PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";
import {
  PaseoApiProvider,
  PluginTranslationProvider,
  PluginTranslationRuntime,
  PluginRpcProvider,
  PluginWorkspaceLayoutProvider,
  type PluginSubscriptionObserver,
} from "@getpaseo/plugin/client/host";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import { workflowExample } from "../server/workflow-example.fixture.js";
import { ArtifactViewer, SharedArtifacts } from "./shared-artifacts.js";
import { WorkflowLibrary } from "./workflow-library.js";
import {
  configureAutoApproval,
  revokeAutoApproval,
  optimizationSourceApprovalError,
  retryVersionPublication,
  retryDraftSnapshot,
  answerInput,
  approve,
  inspect,
  listRuns,
  observeRun,
  cancel,
  rerunWorkflow,
  retryWorkflowWithAi,
  retryOptimization,
  deleteSharedDirectory,
  listArtifacts,
  listWorkflowHistory,
  readArtifact,
  writeArtifact,
  type Run,
} from "../shared/contracts.js";
import { parseWorkflowSource, workflowSource } from "../shared/workflow-definition.js";
import { attachPointerDrag } from "./web.js";
import { WorkflowCanvas } from "./workflow-canvas.js";
import { WorkflowEditor } from "./workflow-editor.js";
import { OrchestrationPanel } from "./panel.js";
import { PendingRequestCard } from "./pending-request-card.js";
import { approvalPresentation, pendingRequestStore, requestKey } from "./pending-requests.js";
import contribute from "../index.client.js";
import { WorkflowReview } from "./workflow-review.js";

vi.mock("react-native", () => vi.importActual("react-native-web"));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const web = await vi.importActual<typeof import("react-native")>("react-native-web");
  const Modal = Object.assign(({ children }: { children: React.ReactNode }) => children, {
    Content: web.View,
  });
  return { ...web, Modal, Markdown: web.Text, Icon: () => null };
});

const definition = { version: 1 as const, nodes: [] };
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

function input(label: string) {
  return screen.getByLabelText<HTMLInputElement | HTMLTextAreaElement>(label);
}

test("switching locale preserves the selected end, unsaved input and reviewed source", () => {
  let locale = "en";
  const listeners = new Set<() => void>();
  const runtime = new PluginTranslationRuntime({
    getLocale: () => locale,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  function changeLanguage(next: string) {
    act(() => {
      locale = next;
      for (const notify of listeners) notify();
    });
  }
  const save = vi.fn<(script: string, digest: string) => void>();
  const initialSource = workflowSource(definition);
  const button = (name: string) => screen.getByRole("button", { name });
  try {
    render(
      <PluginTranslationProvider runtime={runtime}>
        <WorkflowEditor
          agentId="agent"
          runId="run"
          definition={definition}
          initialSource={initialSource}
          digest="reviewed"
          theme={colors}
          disabled={false}
          save={save}
          askAi={vi.fn()}
          dirty={vi.fn()}
          onOpeningChange={vi.fn()}
        />
      </PluginTranslationProvider>,
    );
    fireEvent.click(button("End"));
    expect(button("End").hasAttribute("disabled")).toBe(true);
    expect(button("Move up").hasAttribute("disabled")).toBe(true);
    fireEvent.change(input("Name"), {
      target: { value: "Keep my label" },
    });
    fireEvent.change(input("Changes for AI"), { target: { value: "草稿" } });
    changeLanguage("zh-CN");
    expect(input("名称").value).toBe("Keep my label");
    expect(input("希望 AI 修改的内容").value).toBe("草稿");
    fireEvent.click(screen.getByRole("checkbox", { name: "成功后删除共享文件" }));
    expect(screen.getByText(/运行成功后将永久删除/)).toBeTruthy();
    fireEvent.click(button("Python"));
    const source = input("Python 源码").value;
    changeLanguage("en");
    expect(input("Python source").value).toBe(source);
    fireEvent.click(button("Canvas"));
    expect(
      screen
        .getByRole("checkbox", { name: "Delete shared files on success" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(button("Apply changes"));
    expect(save).toHaveBeenCalledWith(source, "reviewed");
    expect(parseWorkflowSource(source)?.nodes).toEqual([
      expect.objectContaining({
        kind: "end",
        label: "Keep my label",
        cleanupSharedDirectory: true,
      }),
    ]);
    fireEvent.click(button("Remove node"));
    fireEvent.click(button("End"));
    fireEvent.click(button("Wait for input"));
    expect(button("Move down").hasAttribute("disabled")).toBe(true);
    fireEvent.change(input("Question"), {
      target: { value: "Ready?" },
    });
    fireEvent.click(button("Apply changes"));
    const nodes = parseWorkflowSource(save.mock.lastCall![0])?.nodes;
    expect(nodes?.map((node) => node.kind)).toEqual(["user-input", "end"]);
    expect(nodes?.at(-1)).not.toHaveProperty("cleanupSharedDirectory");
  } finally {
    cleanup();
    runtime.dispose();
  }
});

const agentParams = { agentId: "agent" };

function panelFixture(locale: string) {
  const runtime = new PluginTranslationRuntime({
    getLocale: () => locale,
    subscribe: () => () => {},
  });
  const client = new QueryClient();
  const layout = {
    workspaceId: "space",
    open: vi.fn(),
    focus: vi.fn(),
    close: vi.fn(),
    move: vi.fn(),
    closePane: vi.fn(),
    explorer: { show: vi.fn(), hide: vi.fn(), toggle: vi.fn() },
    get: vi.fn().mockReturnValue({
      panes: [],
      tabs: [],
      focusedPaneId: null,
      focusedTabId: null,
      explorer: { visible: false },
    } satisfies PluginWorkspaceLayoutState),
    subscribe: vi.fn(() => () => {}),
  };
  const openAgent = vi.fn();
  const navigation = { openAgent } as unknown as NonNullable<
    Parameters<typeof OrchestrationPanel>[0]["navigation"]
  >;
  const props = {
    workspaceId: layout.workspaceId,
    theme: { colors },
    host: { id: "local", label: "Local" },
    layout: { compact: locale === "zh-CN", platform: "web" as const },
    revision: 1,
    openScreen: vi.fn(),
    navigation,
    tab: {
      id: "panel",
      state: undefined,
      setState: vi.fn(),
      setTitle: vi.fn(),
      setModified: vi.fn(),
    },
  };
  const observers = new Set<PluginSubscriptionObserver>();
  const subscriptions = new Set<{
    input: unknown;
    observer: PluginSubscriptionObserver;
  }>();
  function subscribe(
    _method: string,
    subscriptionInput: unknown,
    next: PluginSubscriptionObserver,
  ) {
    observers.add(next);
    const entry = { input: subscriptionInput, observer: next };
    subscriptions.add(entry);
    return Object.assign(
      () => {
        observers.delete(next);
        subscriptions.delete(entry);
      },
      { ready: Promise.resolve(), release: async () => {} },
    );
  }
  const invoke = vi.fn(async (_method: string, _input: unknown) => ({}));
  const workspace = { source: { layout: () => layout } };
  const api = { invoke, subscribe };
  async function mount(children: React.ReactNode) {
    // Flush the subscription acknowledgement before delivering the first live snapshot.
    await act(async () => {
      render(
        <PluginWorkspaceLayoutProvider {...workspace}>
          <PluginTranslationProvider runtime={runtime}>
            <PluginRpcProvider {...api}>
              <QueryClientProvider client={client}>{children}</QueryClientProvider>
            </PluginRpcProvider>
          </PluginTranslationProvider>
        </PluginWorkspaceLayoutProvider>,
      );
    });
  }
  function publish(run: Run) {
    act(() => {
      for (const observer of observers) observer.event({ run });
    });
  }
  function publishEvent(
    event: { run?: Run | null; runs?: unknown[] },
    predicate: (input: unknown) => boolean = () => true,
  ) {
    act(() => {
      for (const { input: subscriptionInput, observer } of subscriptions) {
        if (predicate(subscriptionInput)) observer.event(event);
      }
    });
  }
  function dispose() {
    cleanup();
    client.clear();
    runtime.dispose();
  }
  const panel = (
    <OrchestrationPanel {...props} context="agent" agentId="agent" params={agentParams} />
  );
  return {
    props,
    layout,
    panel,
    mount,
    publish,
    publishEvent,
    invoke,
    dispose,
    observers,
    subscriptions,
    openAgent,
  };
}

test("the graph locates deep activity and the tab title clears after a rerun", async () => {
  const { props, panel, mount, publish, dispose } = panelFixture("en");
  const graph = parseWorkflowSource(
    workflowSource({
      version: 1,
      nodes: [
        {
          kind: "loop",
          id: "loop",
          label: "Review loop",
          maxIterations: 2,
          until: { file: "review.json", equals: true },
          body: [
            {
              kind: "user-input",
              id: "review",
              label: "Review draft",
              question: "Continue?",
              output: "review.json",
            },
          ],
          onLimit: [],
        },
      ],
    }),
  )!;
  const review = {
    nodeId: "review",
    key: "loop:0/review",
    label: "Review draft",
    kind: "user-input",
  };
  const run: Run = {
    id: crypto.randomUUID(),
    request: "Check nested activity",
    mode: "workflow",
    status: "running",
    definition: graph,
    execution: [{ ...review, status: "waiting" }],
    members: [],
    posts: [],
  };
  try {
    await mount(panel);
    publish(run);
    expect(props.tab.setTitle).toHaveBeenLastCalledWith("… Awaiting reply");
    expect(screen.getByTestId("workflow-run-status").textContent).toBe("Awaiting reply");
    expect(screen.queryByTestId("workflow-canvas")).toBeNull();
    const locate = screen.getByRole("button", { name: "Locate Review draft in workflow graph" });
    fireEvent.click(locate);
    expect(screen.getByRole("button", { name: "Collapse all branches" })).toBeTruthy();
    publish({
      ...run,
      status: "failed",
      execution: [{ ...review, status: "failed", error: "Stopped" }],
    });
    expect(props.tab.setTitle).toHaveBeenLastCalledWith("⚠ Workflow failed");
    expect(screen.getByTestId("workflow-canvas")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Collapse workflow graph" }));
    expect(screen.queryByTestId("workflow-canvas")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Locate Review draft in workflow graph" }).textContent,
    ).toContain("Failed");
    publish({ ...run, id: crypto.randomUUID(), execution: [] });
    expect(props.tab.setTitle).toHaveBeenLastCalledWith("◉ Workflow running");
    publish({ ...run, status: "done", execution: [{ ...review, status: "done" }] });
    expect(props.tab.setTitle).toHaveBeenLastCalledWith(null);
  } finally {
    dispose();
  }
});

test("R27 shows pending approval until the server confirms the decision", async () => {
  const { panel, props, mount, publish, dispose } = panelFixture("zh-CN");
  const step = {
    key: "cycle:1/sign",
    nodeId: "sign",
    label: "Sign",
    kind: "approval",
    status: "waiting",
  } as const;
  const run: Run = {
    id: crypto.randomUUID(),
    mode: "workflow",
    request: "Sign off",
    status: "running",
    members: [],
    posts: [],
    execution: [step],
  };
  try {
    await mount(panel);
    publish(run);
    expect(screen.getByTestId("workflow-run-status").textContent).toBe("待审批");
    expect(props.tab.setTitle).toHaveBeenLastCalledWith("⚠ 工作流待审批");
    const ask = {
      ...step,
      key: "ask",
      nodeId: "ask",
      kind: "user-input" as const,
      label: "Question",
      question: "Ready?",
    };
    publish({ ...run, execution: [ask, step] });
    expect(screen.getByTestId("workflow-run-status").textContent).toBe("待审批");
    publish({ ...run, execution: [ask, { ...step, decision: false }] });
    expect(screen.getByTestId("workflow-run-status").textContent).toBe("待回复");
    expect(props.tab.setTitle).toHaveBeenLastCalledWith("… 工作流待回复");
    const delivery = { route: "push", status: "pending-push-confirmation" } as const;
    publish({ ...run, execution: [], delivery });
    expect(screen.getByTestId("workflow-run-status").textContent).toBe("运行中");
    publish({ ...run, status: "done", execution: [], delivery });
    expect(screen.getByTestId("workflow-run-status").textContent).toBe("待审批");
    publish({ ...run, execution: [{ ...step, answer: "yes" }] });
    expect(screen.getByTestId("workflow-run-status").textContent).toBe("运行中");
    publish({ ...run, status: "canceled" });
    expect(screen.getByTestId("workflow-run-status").textContent).toBe("已停止");
    expect(props.tab.setTitle).toHaveBeenLastCalledWith(null);
  } finally {
    dispose();
  }
});

test("the panel distinguishes a blocked delivery from successful completion and still offers rerun", async () => {
  const { panel, mount, publish, dispose } = panelFixture("en");
  const run: Run = {
    id: crypto.randomUUID(),
    request: "Publish",
    mode: "workflow",
    status: "done",
    script: workflowSource(definition),
    definition,
    digest: "approved",
    members: [],
    posts: [],
  };
  try {
    await mount(panel);
    publish({ ...run, outcome: "blocked" });
    await screen.findByText("Blocked");
    expect(screen.getByRole("button", { name: "Run from start" })).toBeTruthy();
    publish(run);
    await screen.findByText("Completed");
    expect(screen.queryByText("Blocked")).toBeNull();
  } finally {
    dispose();
  }
});

test("the run and rerun controls default on and preserve a saved retry choice", async () => {
  const { panel, mount, publish, invoke, dispose } = panelFixture("en");
  const agentId = "agent";
  const run: Run = {
    id: crypto.randomUUID(),
    request: "Publish",
    mode: "workflow",
    status: "approval",
    script: workflowSource(definition),
    definition,
    digest: "approved",
    members: [],
    posts: [],
  };
  const checkbox = () =>
    screen.getByRole("checkbox", { name: "Automatically diagnose and retry with AI" });
  const button = (name: string) => screen.getByRole("button", { name });
  try {
    await mount(panel);
    publish(run);
    await waitFor(() => expect(button("Approve and run").hasAttribute("disabled")).toBe(false));
    expect(checkbox().getAttribute("aria-checked")).toBe("true");
    fireEvent.click(checkbox());
    expect(checkbox().getAttribute("aria-checked")).toBe("false");
    fireEvent.click(button("This conversation"));
    await act(async () => {
      fireEvent.click(button("Approve and run"));
    });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(approve.name, {
        agentId,
        runId: run.id,
        digest: run.digest,
        remember: "conversation",
        autoRetry: false,
        autoOptimize: true,
        autoOptimizeRetry: true,
      }),
    );
    publish({ ...run, status: "done", autoRetry: "disabled", autoOptimizeRetry: true });
    expect(checkbox().getAttribute("aria-checked")).toBe("false");
    fireEvent.click(checkbox());
    expect(checkbox().getAttribute("aria-checked")).toBe("true");
    const reviewRetry = screen.getByRole("checkbox", {
      name: "Retry AI optimization with backoff",
    });
    expect(reviewRetry.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(reviewRetry);
    expect(reviewRetry.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      fireEvent.click(button("Run from start"));
    });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(rerunWorkflow.name, {
        agentId,
        runId: run.id,
        autoRetry: true,
        autoOptimize: true,
        autoOptimizeRetry: false,
      }),
    );
    publish({ ...run, status: "done", id: crypto.randomUUID() });
    expect(checkbox().getAttribute("aria-checked")).toBe("true");
    publish({ ...run, status: "done", script: "print(42)", definition: undefined });
    expect(
      screen.queryByRole("checkbox", { name: "Automatically diagnose and retry with AI" }),
    ).toBeNull();
    expect(
      screen
        .getByRole("checkbox", { name: "Automatically optimize workflow after run" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(screen.getByText(/Free-form Python/)).toBeTruthy();
  } finally {
    dispose();
  }
});

test("automatic diagnosis offers stop and leaves manual retry available on failure", async () => {
  const { panel, mount, publish, invoke, dispose } = panelFixture("zh-CN");
  const agentId = "agent",
    runId = crypto.randomUUID();
  const run: Run = {
    id: runId,
    request: "Publish",
    mode: "workflow",
    status: "running",
    autoRetry: "used",
    definition,
    members: [],
    posts: [],
    execution: [
      {
        key: "work",
        nodeId: "work",
        kind: "agent-turn",
        label: "Work",
        agentId: "worker",
        status: "failed",
      },
    ],
  };
  const recovery = { id: "diagnosis", node: "work", previousError: "Missing file" };
  try {
    await mount(panel);
    publish({ ...run, recovery: { ...recovery, status: "diagnosing" } });
    expect(screen.getByText(/AI 正在诊断/)).toBeTruthy();
    expect(screen.getByText(/自动重试次数不限/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "用 AI 诊断并重试" })).toBeNull();
    const stop = screen.getByRole("button", { name: "停止运行" });
    await waitFor(() => expect(stop.hasAttribute("disabled")).toBe(false));
    await act(async () => {
      fireEvent.click(stop);
    });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(cancel.name, { agentId, runId }));
    publish({
      ...run,
      status: "failed",
      recovery: { ...recovery, status: "failed", error: "Invalid guidance" },
    });
    expect(screen.getByText("Invalid guidance")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "用 AI 诊断并重试" })[0]);
    });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(retryWorkflowWithAi.name, { agentId, runId }),
    );
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "直接重试" })[0]);
    });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(retryWorkflowWithAi.name, {
        agentId,
        runId,
        skipDiagnosis: true,
      }),
    );
  } finally {
    dispose();
  }
});

test("both retry actions follow the publication check across connection and run changes", async () => {
  const { panel, mount, publish, invoke, dispose, observers } = panelFixture("en");
  const run: Run = {
    id: crypto.randomUUID(),
    request: "Publish",
    mode: "workflow",
    status: "failed",
    definition,
    script: workflowSource(definition),
    members: [],
    posts: [],
    execution: [
      {
        key: "work",
        nodeId: "work",
        kind: "agent-turn",
        label: "Work",
        agentId: "worker",
        status: "failed",
      },
    ],
  };
  const blocked: Run = {
    ...run,
    publicationIssue: "unresolved",
    error: "Review input-staging for routing.json",
    recovery: { id: "diagnosis", node: "work", previousError: "Missing file", status: "failed" },
  };
  const retries = () => screen.queryAllByRole("button", { name: "Diagnose and retry with AI" });
  function checkBlocked() {
    expect(retries()).toHaveLength(0);
    expect(screen.getByText(/review the file and staging directory/i)).toBeTruthy();
    expect(screen.getByText(/input-staging/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Diagnose with AI" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Review and rerun" })).toBeTruthy();
  }
  try {
    await mount(panel);
    publish(blocked);
    checkBlocked();
    publish(run);
    expect(retries()).toHaveLength(2);
    publish(blocked);
    checkBlocked();
    act(() => {
      for (const observer of observers) observer.closed(new Error("Disconnected"));
    });
    expect(retries()).toHaveLength(0);
    cleanup();
    await mount(panel);
    publish(blocked);
    checkBlocked();
    publish({ ...run, publicationIssue: "unverified", error: "Cannot verify files" });
    expect(retries()).toHaveLength(0);
    expect(invoke.mock.calls.some(([method]) => method === retryWorkflowWithAi.name)).toBe(false);
    publish({ ...run, id: crypto.randomUUID() });
    expect(retries()).toHaveLength(2);
  } finally {
    dispose();
  }
});

test("an unverified retry reservation still offers stop for this run", async () => {
  const { panel, mount, publish, invoke, dispose } = panelFixture("en");
  const id = crypto.randomUUID(),
    retryId = crypto.randomUUID();
  try {
    await mount(panel);
    publish({
      id,
      request: "Paused",
      mode: "workflow",
      status: "running",
      members: [],
      posts: [],
      definition,
      publicationIssue: "unverified",
      autoRetry: "used",
      recovery: {
        id: retryId,
        status: "retrying",
        node: "work",
        retryAttempt: 2,
        guidance: "Resume",
        previousError: "Missing",
      },
      execution: [
        {
          kind: "agent-turn",
          key: "work",
          nodeId: "work",
          label: "Work",
          agentId: "worker",
          status: "failed",
          attempt: 1,
        },
      ],
    });
    const stop = screen.getByRole("button", { name: "Stop run" });
    expect(stop.hasAttribute("disabled")).toBe(false);
    fireEvent.click(stop);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(cancel.name, { agentId: "agent", runId: id, retryId }),
    );
  } finally {
    dispose();
  }
});

test.each(["unverified", "unresolved"] as const)(
  "%s publication locks the directory and open draft",
  async (publicationIssue) => {
    const { mount, publish, invoke, dispose } = panelFixture("en");
    const { runId, selection, draft } = artifactFixture();
    const run: Run = { ...historyRun(runId), status: "failed", sharedDirectory: "/shared" };
    const open = vi.fn();
    const restricted = historyRun(runId);
    restricted.status = run.status;
    restricted.sharedDirectory = run.sharedDirectory;
    restricted.publicationIssue = publicationIssue;
    restricted.error = "Verify input-123";
    invoke.mockImplementation(async (method) =>
      method === listArtifacts.name
        ? { files: ["draft.md"] }
        : { contents: "saved", revision: draft.revision },
    );
    try {
      await mount(
        <>
          <SharedArtifacts agentId="agent" run={restricted} colors={colors} openArtifact={open} />
          <ArtifactViewer
            selection={selection}
            savedDraft={draft}
            colors={colors}
            onClose={vi.fn()}
            onDraftChange={vi.fn()}
          />
        </>,
      );
      publish(restricted);
      const save = await screen.findByRole("button", { name: "Save artifact" });
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByRole("button", { name: "New artifact" })).toBeNull();
      expect(screen.queryByRole("button", { name: "draft.md" })).toBeNull();
      expect(screen.getByText("/shared")).toBeTruthy();
      expect(screen.getAllByText(/Verify input-123/).length).toBeGreaterThan(0);
      expect(save.hasAttribute("disabled")).toBe(true);
      fireEvent.click(save);
      expect(
        invoke.mock.calls.filter(([m]) => m === readArtifact.name || m === writeArtifact.name),
      ).toHaveLength(0);
      expect(input("Artifact contents").value).toBe("local edits");
      publish(run);
      await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
      expect(input("Artifact contents").value).toBe("local edits");
    } finally {
      dispose();
    }
  },
);

test("multiple failed workers offer review without a single-step retry", async () => {
  const { panel, mount, publish, dispose } = panelFixture("en");
  try {
    await mount(panel);
    publish({
      id: crypto.randomUUID(),
      request: "Parallel work",
      mode: "workflow",
      status: "failed",
      definition,
      script: workflowSource(definition),
      autoRetry: "enabled",
      members: [],
      posts: [],
      execution: ["A", "B"].map((key) => ({
        key,
        nodeId: key,
        label: key,
        kind: "agent-turn",
        status: "failed",
        agentId: key,
        error: key + " failed",
      })),
    });
    expect(screen.queryByRole("button", { name: "Diagnose and retry with AI" })).toBeNull();
    expect(screen.getByRole("button", { name: "Review and rerun" })).toBeTruthy();
    expect(screen.getByText(/multiple Agent steps failed/i)).toBeTruthy();
    expect(screen.getByText("A failed")).toBeTruthy();
    expect(screen.getByText("B failed")).toBeTruthy();
  } finally {
    dispose();
  }
});

test("parallel review tabs keep their drafts but pause submissions during diagnosis", async () => {
  const { props, mount, publish, invoke, dispose } = panelFixture("en");
  const runId = crypto.randomUUID();
  const nodes = ["first", "second"].map((id) => ({
    id,
    kind: "approval" as const,
    label: id,
    question: "Review " + id,
    output: id + ".json",
    inputs: [id + ".md"],
    fields: [{ key: "days", type: "number" as const, label: id + " days" }],
  }));
  const run: Run = {
    id: runId,
    status: "running",
    request: "Parallel",
    mode: "workflow",
    members: [],
    posts: [],
    definition: {
      version: 1,
      nodes: [
        {
          id: "parallel",
          label: "Reviews",
          kind: "parallel",
          branches: nodes.map((node) => [node]),
        },
      ],
    },
    execution: nodes.map(({ id, kind, label }) => ({
      key: id,
      nodeId: id,
      kind,
      label,
      status: "waiting",
    })),
  };
  const recovery = { id: "diagnosis", node: "work", previousError: "Missing file" };
  let revision = "a".repeat(64);
  invoke.mockImplementation(async (method, payload) => {
    if (method === readArtifact.name)
      return { contents: readArtifact.input.parse(payload).path + " preview", revision };
    const answer = answerInput.input.parse(payload);
    if (answer.revisions?.["first.md"] !== revision) throw new Error("Review file changed");
    return {};
  });
  const tabs = nodes.map(({ id }, index) => ({
    params: { agentId: "agent", runId, node: id },
    tab: {
      ...props.tab,
      id,
      state: { answer: "", comment: "", fields: { days: String(index + 1) } },
    },
  }));
  const confirm = () => screen.getAllByRole("button", { name: "Confirm" })[0];
  try {
    await mount(
      <>
        {tabs.map((tab) => (
          <WorkflowReview key={tab.tab.id} {...props} context="workspace" {...tab} />
        ))}
      </>,
    );
    publish(run);
    await screen.findByText("first.md preview");
    await screen.findByText("second.md preview");
    await waitFor(() => expect(confirm().hasAttribute("disabled")).toBe(false));
    const calls = invoke.mock.calls.length;
    publish({ ...run, publicationIssue: "unverified", error: "Cannot scan this run" });
    expect(screen.getAllByText(/Cannot scan this run/)).toHaveLength(2);
    for (const button of screen.getAllByRole("button", { name: /Refresh files|Confirm|Reject/ })) {
      expect(button.hasAttribute("disabled")).toBe(true);
      fireEvent.click(button);
    }
    expect(invoke.mock.calls).toHaveLength(calls);
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Reconnect" })[0]));
    expect(confirm().hasAttribute("disabled")).toBe(true);
    expect(invoke.mock.calls).toHaveLength(calls);
    expect(input("first days").value).toBe("1");
    expect(input("second days").value).toBe("2");
    publish(run);
    await waitFor(() => expect(confirm().hasAttribute("disabled")).toBe(false));
    publish({ ...run, autoRetry: "used", recovery: { ...recovery, status: "diagnosing" } });
    expect(confirm().hasAttribute("disabled")).toBe(true);
    expect(screen.getAllByRole("button", { name: "Reject" })[1].hasAttribute("disabled")).toBe(
      true,
    );
    expect(input("first days").value).toBe("1");
    expect(input("second days").value).toBe("2");
    publish({ ...run, autoRetry: "used", recovery: { ...recovery, status: "retrying" } });
    revision = "b".repeat(64);
    fireEvent.click(confirm());
    await screen.findByText("Review file changed");
    fireEvent.click(screen.getAllByRole("button", { name: "Refresh files" })[0]);
    await waitFor(() => expect(confirm().hasAttribute("disabled")).toBe(false));
    fireEvent.click(confirm());
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(answerInput.name, {
        agentId: "agent",
        runId,
        node: "first",
        revisions: { "first.md": revision },
        answer: JSON.stringify({ approved: true, values: { days: 1 } }),
      }),
    );
    expect(input("second days").value).toBe("2");
  } finally {
    dispose();
  }
});

test("a legacy text step still submits its original answer after retry", async () => {
  const { props, mount, publish, invoke, dispose } = panelFixture("en");
  const step = {
    id: "ask",
    kind: "user-input" as const,
    label: "Ask",
    question: "Why?",
    output: "why.txt",
    inputs: ["source.md"],
  };
  const params = { agentId: "agent", runId: crypto.randomUUID(), node: "cycle:2/ask" };
  const view = {
    params,
    tab: { ...props.tab, state: { answer: "A reason", fields: {}, comment: "" } },
  };
  const revision = "f".repeat(64);
  invoke.mockResolvedValueOnce({ contents: "Notes", revision });
  try {
    await mount(<WorkflowReview {...props} context="workspace" {...view} />);
    publish({
      id: params.runId,
      status: "running",
      request: "Question",
      mode: "workflow",
      members: [],
      posts: [],
      autoRetry: "used",
      recovery: { id: "diagnosis", node: "work", previousError: "Error", status: "retrying" },
      definition: { version: 1, nodes: [step] },
      execution: [
        {
          key: params.node,
          nodeId: step.id,
          kind: step.kind,
          label: step.label,
          status: "waiting",
        },
      ],
    });
    await screen.findByText("Notes");
    fireEvent.click(screen.getByRole("button", { name: "Submit answer" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(answerInput.name, {
        ...params,
        revisions: { "source.md": revision },
        answer: "A reason",
      }),
    );
  } finally {
    dispose();
  }
});

function artifactFixture() {
  const runId = crypto.randomUUID();
  const selection = { agentId: "agent", runId, path: "draft.md" };
  const draft = { ...selection, contents: "local edits", name: "", revision: "a".repeat(64) };
  const invoke = vi.fn(async (method: string) =>
    method === listArtifacts.name
      ? { files: ["draft.md"] }
      : { contents: "saved", revision: draft.revision },
  );
  let observer: PluginSubscriptionObserver | undefined;
  function subscribe(_method: string, _input: unknown, next: PluginSubscriptionObserver) {
    observer = next;
    return Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} });
  }
  function completed(id: string, status = "done") {
    const end = { id: "end", kind: "end", label: "End", cleanupSharedDirectory: true };
    act(() =>
      observer?.event({
        run: {
          id,
          mode: "workflow",
          request: "Review",
          status: "done",
          members: [],
          posts: [],
          definition: { version: 1, nodes: [end] },
          execution: [{ key: end.id, nodeId: end.id, kind: end.kind, label: end.label, status }],
        },
      }),
    );
  }
  const newFile = { ...selection, path: null };
  const newDraft = { ...draft, path: null, revision: null, name: "new.md", contents: "new draft" };
  return { runId, selection, draft, newFile, newDraft, invoke, subscribe, completed };
}

test("an open artifact keeps its unsaved draft but cannot save after its run is cleaned", async () => {
  const client = new QueryClient();
  const runtime = new PluginTranslationRuntime({
    getLocale: () => "zh-CN",
    subscribe: () => () => {},
  });
  const { runId, selection, draft, invoke, subscribe, completed } = artifactFixture();
  try {
    render(
      <PluginTranslationProvider runtime={runtime}>
        <PluginRpcProvider invoke={invoke} subscribe={subscribe}>
          <QueryClientProvider client={client}>
            <ArtifactViewer
              selection={selection}
              savedDraft={draft}
              colors={colors}
              onClose={vi.fn()}
              onDraftChange={vi.fn()}
            />
          </QueryClientProvider>
        </PluginRpcProvider>
      </PluginTranslationProvider>,
    );
    const save = await screen.findByRole("button", { name: "保存共享文件" });
    completed(crypto.randomUUID());
    expect(save.hasAttribute("disabled")).toBe(true);
    await waitFor(() =>
      expect(invoke.mock.calls.filter(([method]) => method === listArtifacts.name)).toHaveLength(2),
    );
    await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
    completed(runId);
    expect(await screen.findByText("共享目录已删除。")).toBeTruthy();
    expect(save.hasAttribute("disabled")).toBe(true);
    expect(input("共享文件内容").value).toBe("local edits");
  } finally {
    cleanup();
    client.clear();
    runtime.dispose();
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function historyRun(id: string): Run {
  return {
    id,
    mode: "workflow",
    status: "done",
    request: "Target",
    members: [],
    posts: [],
    sharedDirectory: "/target",
  };
}

test("manual deletion clears both mounted histories, open confirmations and a late history result", async () => {
  const client = new QueryClient();
  const runtime = new PluginTranslationRuntime({
    getLocale: () => "en",
    subscribe: () => () => {},
  });
  const runId = crypto.randomUUID(),
    other = crypto.randomUUID();
  const workflows = [
    { runId, request: "Target", status: "done", sharedDirectory: "/target" },
    { runId: other, request: "Other", status: "done", sharedDirectory: "/other" },
  ];
  const late = deferred<{ workflows: typeof workflows }>();
  let requests = 0;
  const invoke = vi.fn(async (method: string) => {
    if (method === listWorkflowHistory.name) return ++requests === 3 ? late.promise : { workflows };
    if (method === listArtifacts.name) return { files: ["notes"] };
    if (method === deleteSharedDirectory.name) return {};
    throw new Error(method);
  });
  const run = historyRun(runId);
  const button = (name: string) => screen.queryAllByRole("button", { name });
  try {
    render(
      <PluginTranslationProvider runtime={runtime}>
        <PluginRpcProvider invoke={invoke} subscribe={artifactFixture().subscribe}>
          <QueryClientProvider client={client}>
            <SharedArtifacts agentId="agent" run={run} colors={colors} openArtifact={vi.fn()} />
            {[1, 2, 3].map((i) => (
              <WorkflowLibrary key={i} agentId="agent" colors={colors} alwaysOpen />
            ))}
          </QueryClientProvider>
        </PluginRpcProvider>
      </PluginTranslationProvider>,
    );
    await waitFor(() => expect(button("Delete shared directory for Target")).toHaveLength(2));
    fireEvent.click(button("Delete shared directory for Target")[0]);
    fireEvent.click(button("Delete shared directory")[0]);
    expect(button("Delete directory")).toHaveLength(2);
    fireEvent.click(button("Delete directory")[0]);
    await screen.findAllByText("Shared directory deleted.");
    await act(async () => late.resolve({ workflows }));
    await waitFor(() => expect(button("Delete shared directory for Other")).toHaveLength(3));
    expect(button("Delete shared directory for Target")).toHaveLength(0);
    expect(button("Delete directory")).toHaveLength(0);
    expect(invoke.mock.calls.filter(([m]) => m === deleteSharedDirectory.name)).toHaveLength(1);
  } finally {
    cleanup();
    client.clear();
    runtime.dispose();
  }
});

test.each([true, false])(
  "a different run snapshot rechecks the old artifact after missing cleanup, deleted=%s",
  async (deleted) => {
    const client = new QueryClient();
    const runtime = new PluginTranslationRuntime({
      getLocale: () => "en",
      subscribe: () => () => {},
    });
    const { runId, selection, draft, subscribe, completed } = artifactFixture();
    const fresh = deferred<{ files: string[]; directoryDeleted?: true }>();
    let reads = 0;
    const invoke = vi.fn(async (method: string) => {
      if (method === listArtifacts.name)
        return ++reads === 1 ? { files: ["draft.md"] } : fresh.promise;
      return { contents: "saved", revision: draft.revision };
    });
    try {
      render(
        <PluginTranslationProvider runtime={runtime}>
          <PluginRpcProvider invoke={invoke} subscribe={subscribe}>
            <QueryClientProvider client={client}>
              <ArtifactViewer
                selection={selection}
                savedDraft={draft}
                colors={colors}
                onClose={vi.fn()}
                onDraftChange={vi.fn()}
              />
            </QueryClientProvider>
          </PluginRpcProvider>
        </PluginTranslationProvider>,
      );
      const save = await screen.findByRole("button", { name: "Save artifact" });
      await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
      completed(runId, "running");
      await screen.findByText("Deleting shared files…");
      completed(crypto.randomUUID());
      expect(save.hasAttribute("disabled")).toBe(true);
      await waitFor(() => expect(reads).toBeGreaterThan(1));
      expect(invoke).toHaveBeenCalledWith(listArtifacts.name, { agentId: "agent", runId });
      await act(async () =>
        fresh.resolve(deleted ? { files: [], directoryDeleted: true } : { files: ["draft.md"] }),
      );
      await waitFor(() => expect(screen.queryByText("Deleting shared files…")).toBeNull());
      if (deleted) await screen.findByText("Shared directory deleted.");
      expect(save.hasAttribute("disabled")).toBe(deleted);
      expect(input("Artifact contents").value).toBe("local edits");
    } finally {
      cleanup();
      client.clear();
      runtime.dispose();
    }
  },
);

test.each(["deleted", "available", "error"])(
  "a missed cleanup locks the cached draft until the latest check reports %s",
  async (outcome) => {
    const client = new QueryClient();
    const runtime = new PluginTranslationRuntime({
      getLocale: () => "en",
      subscribe: () => () => {},
    });
    const { selection, draft, subscribe, completed, runId } = artifactFixture();
    const pending = deferred<{ files: string[]; directoryDeleted?: true }>();
    let reads = 0;
    const invoke = vi.fn(async (method: string) => {
      if (method === listArtifacts.name) {
        if (++reads === 2) {
          const data = await pending.promise;
          if (outcome === "error") throw new Error("recheck failed");
          return data;
        }
        return { files: ["draft.md"] };
      }
      return { contents: "saved", revision: draft.revision };
    });
    const view = (online: boolean) => (
      <PluginTranslationProvider runtime={runtime}>
        <PluginRpcProvider invoke={invoke} subscribe={subscribe}>
          <QueryClientProvider client={client}>
            <ArtifactViewer
              selection={selection}
              savedDraft={draft}
              colors={colors}
              online={online}
              onClose={vi.fn()}
              onDraftChange={vi.fn()}
            />
          </QueryClientProvider>
        </PluginRpcProvider>
      </PluginTranslationProvider>
    );
    try {
      const ui = render(view(true));
      const save = await screen.findByRole("button", { name: "Save artifact" });
      await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
      completed(crypto.randomUUID());
      await waitFor(() => expect(reads).toBe(2));
      expect(save.hasAttribute("disabled")).toBe(true);
      fireEvent.click(save);
      expect(invoke).toHaveBeenCalledWith(listArtifacts.name, { agentId: "agent", runId });
      await act(async () =>
        pending.resolve(
          outcome === "deleted" ? { files: [], directoryDeleted: true } : { files: ["draft.md"] },
        ),
      );
      if (outcome === "error") {
        await screen.findByText("recheck failed");
        expect(save.hasAttribute("disabled")).toBe(true);
        fireEvent.click(save);
        fireEvent.click(screen.getByRole("button", { name: "Retry opening file" }));
      }
      await waitFor(() => expect(save.hasAttribute("disabled")).toBe(outcome === "deleted"));
      if (outcome === "available") {
        ui.rerender(view(false));
        expect(save.hasAttribute("disabled")).toBe(true);
        fireEvent.click(save);
        ui.rerender(view(true));
        expect(save.hasAttribute("disabled")).toBe(true);
        completed(runId, "failed");
        await waitFor(() => expect(save.hasAttribute("disabled")).toBe(false));
      }
      expect(invoke.mock.calls.some(([m]) => m === writeArtifact.name)).toBe(false);
      expect(input("Artifact contents").value).toBe("local edits");
    } finally {
      cleanup();
      client.clear();
      runtime.dispose();
    }
  },
);

test("an unverifiable staged directory keeps a visible retry after the server refuses deletion", async () => {
  const client = new QueryClient();
  const runtime = new PluginTranslationRuntime({
    getLocale: () => "en",
    subscribe: () => () => {},
  });
  const run = historyRun(crypto.randomUUID());
  const invoke = vi.fn(async (method: string) => {
    if (method === listArtifacts.name) return { files: [], directoryDeletionPending: true };
    throw new Error("Unrecognized staged directory. Files were preserved.");
  });
  try {
    render(
      <PluginTranslationProvider runtime={runtime}>
        <PluginRpcProvider invoke={invoke} subscribe={artifactFixture().subscribe}>
          <QueryClientProvider client={client}>
            <SharedArtifacts agentId="agent" run={run} colors={colors} openArtifact={vi.fn()} />
          </QueryClientProvider>
        </PluginRpcProvider>
      </PluginTranslationProvider>,
    );
    const retry = await screen.findByRole("button", { name: "Retry deleting shared directory" });
    fireEvent.click(retry);
    fireEvent.click(screen.getByRole("button", { name: "Delete directory" }));
    await screen.findByText(/Unrecognized staged directory/);
    expect(retry.isConnected).toBe(true);
    expect(screen.queryByText("Shared directory deleted.")).toBeNull();
  } finally {
    cleanup();
    client.clear();
    runtime.dispose();
  }
});

test("an old availability response cannot unlock a cleaned draft", async () => {
  const client = new QueryClient();
  const runtime = new PluginTranslationRuntime({
    getLocale: () => "en",
    subscribe: () => () => {},
  });
  const { runId, selection, draft, subscribe, completed } = artifactFixture();
  const pending = deferred<{ files: string[] }>();
  const invoke = vi.fn(async (method: string) =>
    method === listArtifacts.name
      ? pending.promise
      : { contents: "saved", revision: draft.revision },
  );
  try {
    render(
      <PluginTranslationProvider runtime={runtime}>
        <PluginRpcProvider invoke={invoke} subscribe={subscribe}>
          <QueryClientProvider client={client}>
            <ArtifactViewer
              selection={selection}
              savedDraft={draft}
              colors={colors}
              onClose={vi.fn()}
              onDraftChange={vi.fn()}
            />
          </QueryClientProvider>
        </PluginRpcProvider>
      </PluginTranslationProvider>,
    );
    const save = await screen.findByRole("button", { name: "Save artifact" });
    expect(save.hasAttribute("disabled")).toBe(true);
    completed(runId);
    await act(async () => pending.resolve({ files: ["draft.md"] }));
    await screen.findByText("Shared directory deleted.");
    expect(save.hasAttribute("disabled")).toBe(true);
    expect(input("Artifact contents").value).toBe("local edits");
  } finally {
    cleanup();
    client.clear();
    runtime.dispose();
  }
});

test.each(["deleted", "available", "failed then available", "both failed"])(
  "staggered reconnect keeps both drafts locked until the shared response: %s",
  async (outcome) => {
    const client = new QueryClient();
    let locale = "en";
    const listeners = new Set<() => void>();
    const runtime = new PluginTranslationRuntime({
      getLocale: () => locale,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const { runId, draft } = artifactFixture(),
      newer = historyRun(crypto.randomUUID());
    const observers: PluginSubscriptionObserver[] = [];
    const subscribe = vi.fn(
      (_method: string, _input: unknown, next: PluginSubscriptionObserver) => {
        observers.push(next);
        return Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} });
      },
    );
    const pages = ["a.md", "b.md"].map((path) => ({
      selection: { agentId: "agent", runId, path },
      savedDraft: { ...draft, path, contents: "local " + path },
    }));
    const held = [deferred<void>(), deferred<void>()];
    let reads = 0;
    const invoke = vi.fn(async (method: string) => {
      if (method !== listArtifacts.name) return { contents: "old", revision: draft.revision };
      const index = reads++;
      if (index === 1 || index === 2) {
        await held[index - 1].promise;
        if (outcome === "both failed" || (outcome === "failed then available" && index === 1))
          throw new Error("unavailable " + index);
        if (index === 2 && outcome === "deleted") return { files: [], directoryDeleted: true };
      }
      return { files: ["a.md", "b.md"] };
    });
    const view = (online: boolean) => (
      <PluginTranslationProvider runtime={runtime}>
        <PluginRpcProvider invoke={invoke} subscribe={subscribe}>
          <QueryClientProvider client={client}>
            {pages.map(({ selection, savedDraft }) => (
              <ArtifactViewer
                key={selection.path}
                selection={selection}
                online={online}
                savedDraft={savedDraft}
                colors={colors}
                onClose={vi.fn()}
                onDraftChange={vi.fn()}
              />
            ))}
          </QueryClientProvider>
        </PluginRpcProvider>
      </PluginTranslationProvider>
    );
    const saves = () =>
      screen.getAllByRole("button", { name: locale === "en" ? "Save artifact" : "保存共享文件" });
    const locked = () => saves().map((button) => button.hasAttribute("disabled"));
    try {
      const ui = render(view(true));
      await waitFor(() => expect(locked()).toEqual([false, false]));
      ui.rerender(view(false));
      ui.rerender(view(true));
      expect(locked()).toEqual([true, true]);
      act(() => observers[0].event({ run: newer }));
      await waitFor(() => expect(reads).toBe(2));
      if (outcome.includes("failed")) {
        await act(async () => held[0].resolve());
        await screen.findAllByText("unavailable 1");
      }
      await act(async () => observers[1].event({ run: newer }));
      await waitFor(() => expect(reads).toBe(3));
      expect(locked()).toEqual([true, true]);
      for (const button of saves()) fireEvent.click(button);
      act(() => {
        locale = "zh-CN";
        for (const notify of listeners) notify();
      });
      expect(locked()).toEqual([true, true]);
      await act(async () => held[1].resolve());
      if (outcome === "both failed") {
        await screen.findAllByText("unavailable 2");
        expect(locked()).toEqual([true, true]);
        act(() => {
          locale = "en";
          for (const notify of listeners) notify();
        });
        fireEvent.click(screen.getAllByRole("button", { name: "Retry opening file" })[0]);
      }
      if (outcome === "deleted") await screen.findAllByText("共享目录已删除。");
      const expected = outcome === "deleted" ? [true, true] : [false, false];
      await waitFor(() => expect(locked()).toEqual(expected));
      await act(async () => held[0].resolve());
      expect(locked()).toEqual(expected);
      expect(
        screen.getAllByRole("textbox").map((el) => el.getAttribute("aria-label")),
      ).toHaveLength(2);
      expect(screen.getByDisplayValue("local a.md")).toBeTruthy();
      expect(screen.getByDisplayValue("local b.md")).toBeTruthy();
      expect(invoke.mock.calls.some(([m]) => m === writeArtifact.name)).toBe(false);
    } finally {
      for (const req of held) req.resolve();
      cleanup();
      client.clear();
      runtime.dispose();
    }
  },
);

test("partial cleanup keeps files readable but locks existing and new drafts", async () => {
  const client = new QueryClient(),
    runtime = new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} });
  const { selection, draft, newFile, newDraft, subscribe } = artifactFixture();
  const invoke = vi.fn(async (method: string) =>
    method === listArtifacts.name
      ? { files: ["draft.md"], directoryDeletionPending: true }
      : { contents: "visible original", revision: draft.revision },
  );
  try {
    render(
      <PluginTranslationProvider runtime={runtime}>
        <PluginRpcProvider invoke={invoke} subscribe={subscribe}>
          <QueryClientProvider client={client}>
            <ArtifactViewer
              selection={selection}
              savedDraft={null}
              colors={colors}
              onClose={vi.fn()}
              onDraftChange={vi.fn()}
            />
            <ArtifactViewer
              selection={selection}
              savedDraft={draft}
              colors={colors}
              onClose={vi.fn()}
              onDraftChange={vi.fn()}
            />
            <ArtifactViewer
              selection={newFile}
              savedDraft={newDraft}
              colors={colors}
              onClose={vi.fn()}
              onDraftChange={vi.fn()}
            />
          </QueryClientProvider>
        </PluginRpcProvider>
      </PluginTranslationProvider>,
    );
    await screen.findAllByText("Shared directory cleanup was interrupted.");
    await screen.findByText("visible original");
    expect(screen.queryByRole("button", { name: "Edit artifact" })).toBeNull();
    for (const b of screen.getAllByRole("button", { name: "Save artifact" })) {
      expect(b.hasAttribute("disabled")).toBe(true);
      fireEvent.click(b);
    }
    expect(screen.getByDisplayValue("local edits")).toBeTruthy();
    expect(screen.getByDisplayValue("new draft")).toBeTruthy();
    expect(invoke.mock.calls.some(([m]) => m === writeArtifact.name)).toBe(false);
  } finally {
    cleanup();
    client.clear();
    runtime.dispose();
  }
});

test("history can retry a failed receipt without reading a file that is already gone", async () => {
  const client = new QueryClient();
  const runtime = new PluginTranslationRuntime({
    getLocale: () => "en",
    subscribe: () => () => {},
  });
  const { runId, selection, draft, subscribe } = artifactFixture();
  const invoke = vi.fn(async (method: string) => {
    if (method === listWorkflowHistory.name)
      return {
        workflows: [
          {
            runId,
            request: "Target",
            status: "done",
            sharedDirectory: "/target",
            cleanupError: "receipt unavailable",
          },
        ],
      };
    if (method === listArtifacts.name) return { files: [], directoryDeletionPending: true };
    if (method === deleteSharedDirectory.name) return {};
    throw new Error(method);
  });
  try {
    render(
      <PluginTranslationProvider runtime={runtime}>
        <PluginRpcProvider invoke={invoke} subscribe={subscribe}>
          <QueryClientProvider client={client}>
            <WorkflowLibrary agentId="agent" colors={colors} alwaysOpen />
            <ArtifactViewer
              selection={selection}
              savedDraft={draft}
              colors={colors}
              onClose={vi.fn()}
              onDraftChange={vi.fn()}
            />
          </QueryClientProvider>
        </PluginRpcProvider>
      </PluginTranslationProvider>,
    );
    await screen.findByText("receipt unavailable");
    await screen.findByText("Shared directory cleanup was interrupted.");
    fireEvent.click(screen.getByRole("button", { name: "Delete shared directory for Target" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete directory" }));
    await waitFor(() => expect(screen.queryByText("receipt unavailable")).toBeNull());
    expect(screen.getAllByText("Shared directory deleted.")).toHaveLength(2);
    expect(input("Artifact contents").value).toBe("local edits");
    expect(invoke.mock.calls.filter(([m]) => m === deleteSharedDirectory.name)).toHaveLength(1);
    expect(
      invoke.mock.calls.some(([m]) => m === readArtifact.name || m === writeArtifact.name),
    ).toBe(false);
  } finally {
    cleanup();
    client.clear();
    runtime.dispose();
  }
});

test.each(["panel", "history", "blocked"])(
  "legacy removal shows the reviewed inventory and binds confirmation from %s",
  async (source) => {
    const client = new QueryClient(),
      runtime = new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} });
    const run = historyRun(crypto.randomUUID()),
      confirmation = "b".repeat(64);
    const invoke = vi.fn(async (method: string) => {
      if (method === listWorkflowHistory.name)
        return {
          workflows: [
            { runId: run.id, request: "Target", status: "done", sharedDirectory: "/target" },
          ],
        };
      if (method === listArtifacts.name)
        return source === "blocked"
          ? { files: ["notes.md"], removalBlocked: true }
          : { files: ["notes.md"], legacyRemoval: { path: "/target", confirmation } };
      if (method === deleteSharedDirectory.name) return {};
      throw new Error(method);
    });
    try {
      render(
        <PluginTranslationProvider runtime={runtime}>
          <PluginRpcProvider invoke={invoke} subscribe={artifactFixture().subscribe}>
            <QueryClientProvider client={client}>
              {source === "panel" ? (
                <SharedArtifacts agentId="agent" run={run} colors={colors} openArtifact={vi.fn()} />
              ) : (
                <WorkflowLibrary agentId="agent" colors={colors} alwaysOpen />
              )}
            </QueryClientProvider>
          </PluginRpcProvider>
        </PluginTranslationProvider>,
      );
      const open = await screen.findByRole("button", {
        name: source === "panel" ? "Delete shared directory" : "Delete shared directory for Target",
      });
      fireEvent.click(open);
      if (source === "blocked") {
        await screen.findByText(/cannot verify/i);
        expect(
          screen.getByRole("button", { name: "Delete directory" }).hasAttribute("disabled"),
        ).toBe(true);
      } else {
        await screen.findByText(/older run/i);
        expect(screen.getAllByText("/target").length).toBeGreaterThan(0);
        expect(
          screen.getByText("notes.md", { selector: "[data-testid=legacy-inventory]" }),
        ).toBeTruthy();
      }
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(invoke.mock.calls.some(([m]) => m === deleteSharedDirectory.name)).toBe(false);
      if (source !== "blocked") {
        fireEvent.click(open);
        await screen.findByText(/older run/i);
        await act(async () => {
          client.setQueryData(["workflow-artifacts", "agent", run.id], {
            files: ["replacement.md"],
            legacyRemoval: { path: "/target", confirmation: "c".repeat(64) },
          });
        });
        expect(screen.getByTestId("legacy-inventory").textContent).toBe("notes.md");
        fireEvent.click(screen.getByRole("button", { name: "Delete directory" }));
        await screen.findByText("Shared directory deleted.");
        expect(invoke).toHaveBeenCalledWith(deleteSharedDirectory.name, {
          agentId: "agent",
          runId: run.id,
          confirmation,
        });
      }
    } finally {
      cleanup();
      client.clear();
      runtime.dispose();
    }
  },
);

test("end placement diagnostics follow locale without changing the rejected source", () => {
  let locale = "zh-CN";
  const listeners = new Set<() => void>();
  const runtime = new PluginTranslationRuntime({
    getLocale: () => locale,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const save = vi.fn();
  const end = { kind: "end", label: "Stop", id: "stop" } as const;
  const ask = {
    kind: "user-input",
    id: "ask",
    label: "Ask",
    question: "?",
    output: "out",
  } as const;
  try {
    render(
      <PluginTranslationProvider runtime={runtime}>
        <WorkflowEditor
          agentId="agent"
          runId="run"
          initialSource={workflowSource(definition)}
          digest="reviewed"
          theme={colors}
          disabled={false}
          save={save}
          askAi={vi.fn()}
          dirty={vi.fn()}
          onOpeningChange={vi.fn()}
        />
      </PluginTranslationProvider>,
    );
    fireEvent.change(input("希望 AI 修改的内容"), { target: { value: "草稿" } });
    for (const source of [
      workflowSource({ version: 1, nodes: [end, ask] }),
      workflowSource({ version: 1, nodes: [end, { ...end, id: "again" }] }),
      workflowSource({
        version: 1,
        nodes: [{ kind: "parallel", id: "p", label: "P", branches: [[end], [ask]] }],
      }),
    ]) {
      fireEvent.change(input("Python 源码"), { target: { value: source } });
      fireEvent.click(screen.getByRole("button", { name: "画布" }));
      expect(screen.getByText(/结束节点只能出现一次/)).toBeTruthy();
      expect(input("Python 源码").value).toBe(source);
    }
    const source = input("Python 源码").value;
    act(() => {
      locale = "en";
      listeners.forEach((f) => f());
    });
    expect(screen.getByText(/Use a single End/)).toBeTruthy();
    expect(screen.getByText(/End must be the last top-level node/)).toBeTruthy();
    expect(input("Python source").value).toBe(source);
    expect(input("Changes for AI").value).toBe("草稿");
    expect(save).not.toHaveBeenCalled();
  } finally {
    cleanup();
    runtime.dispose();
  }
});

test("detaching a threshold drag preserves the compact canvas touch policy", () => {
  const canvas = document.createElement("div");
  canvas.style.touchAction = "none";
  const drag = { start: () => true, move: vi.fn(), release: vi.fn(), cancel: vi.fn() };
  const detach = attachPointerDrag(canvas, drag, 8);
  // React removes the wide layout's inline style before the drag effect cleans up.
  canvas.style.touchAction = "";
  detach?.();
  expect(canvas.style.touchAction).toBe("");
});

test.each(["touch", "mouse"])(
  "%s drag survives implicit capture transfer from a card but stops on canvas capture loss",
  (pointerType) => {
    const canvas = document.createElement("div");
    const card = canvas.appendChild(document.createElement("button"));
    document.body.appendChild(canvas);
    const drag = { start: () => true, move: vi.fn(), release: vi.fn(), cancel: vi.fn() };
    Object.assign(canvas, { setPointerCapture: vi.fn(), hasPointerCapture: () => false });
    const detach = attachPointerDrag(canvas, drag, 7);
    const pointer = (target: HTMLElement, type: string, clientY: number) =>
      fireEvent(
        target,
        Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
          isPrimary: true,
          pointerType,
          button: 0,
          pointerId: 9,
          clientX: 0,
          clientY,
        }),
      );
    try {
      pointer(card, "pointerdown", 0);
      pointer(card, "pointermove", 12);
      pointer(card, "lostpointercapture", 12);
      pointer(canvas, "pointerup", 30);
      expect(drag.cancel).not.toHaveBeenCalled();
      expect(drag.release).toHaveBeenCalledExactlyOnceWith(30, expect.any(Event));
      pointer(card, "pointerdown", 0);
      pointer(card, "pointermove", 12);
      pointer(canvas, "lostpointercapture", 12);
      pointer(canvas, "pointerup", 30);
      expect(drag.cancel).toHaveBeenCalledTimes(1);
      expect(drag.release).toHaveBeenCalledTimes(1);
    } finally {
      detach?.();
      canvas.remove();
    }
  },
);

test("the loop editor preserves unlimited mode and can restore a finite limit", () => {
  const source = workflowSource({
    version: 1,
    nodes: [
      {
        id: "repeat",
        kind: "loop",
        label: "Check again",
        maxIterations: "unlimited",
        until: { file: "choice.json", key: "approved", equals: true },
        body: [
          {
            kind: "approval",
            id: "confirm",
            label: "Confirm",
            question: "Ready?",
            output: "choice.json",
          },
        ],
        onLimit: [],
      },
    ],
  });
  const runtime = new PluginTranslationRuntime({
    getLocale: () => "en",
    subscribe: () => () => {},
  });
  try {
    render(
      <PluginTranslationProvider runtime={runtime}>
        <WorkflowEditor
          agentId="agent"
          runId="run"
          definition={parseWorkflowSource(source)!}
          initialSource={source}
          digest="reviewed"
          theme={colors}
          disabled={false}
          save={vi.fn()}
          askAi={vi.fn()}
          dirty={vi.fn()}
          onOpeningChange={vi.fn()}
        />
      </PluginTranslationProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand workflow graph" }));
    const canvas = screen.getByTestId("workflow-canvas") as HTMLElement & {
      __reactLayoutHandler(event: {
        nativeEvent: { layout: { width: number; height: number } };
      }): void;
    };
    act(() =>
      canvas.__reactLayoutHandler({ nativeEvent: { layout: { width: 900, height: 350 } } }),
    );
    const button = (name: string) => screen.getByRole("button", { name });
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    fireEvent.click(button("Expand Check again"));
    expect(button("Confirm")).toBeTruthy();
    fireEvent.click(button("Collapse all branches"));
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    fireEvent.click(button("Expand all branches"));
    fireEvent.click(button("Confirm"));
    fireEvent.click(button("Collapse Check again"));
    fireEvent.click(button("Locate selected step"));
    expect(button("Confirm")).toBeTruthy();
    fireEvent.click(button("Collapse workflow graph"));
    expect(screen.queryByTestId("workflow-canvas")).toBeNull();
    fireEvent.click(button("Expand workflow graph"));
    expect(button("Collapse all branches")).toBeTruthy();
    const reopened = screen.getByTestId("workflow-canvas") as typeof canvas;
    act(() =>
      reopened.__reactLayoutHandler({ nativeEvent: { layout: { width: 900, height: 350 } } }),
    );
    fireEvent.click(button("Check again"));
    const toggle = () =>
      screen.getByRole("checkbox", { name: "Repeat until the condition passes" });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByLabelText("Iteration limit")).toBeNull();
    fireEvent.click(toggle());
    expect(input("Iteration limit").value).toBe("2");
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole("button", { name: "Python" }));
    expect(parseWorkflowSource(input("Python source").value)?.nodes[0]).toMatchObject({
      maxIterations: "unlimited",
      onLimit: [],
    });
  } finally {
    cleanup();
    runtime.dispose();
  }
});

test("sequence movement preserves Agent and artifact dependencies", () => {
  const source = workflowSource({
    version: 1,
    nodes: [
      { kind: "create-agent", id: "agent", label: "Build agent", access: "write" },
      {
        kind: "agent-turn",
        id: "build",
        label: "Build artifact",
        agent: "agent",
        prompt: "Build",
        outputs: ["build.md"],
      },
      {
        kind: "approval",
        id: "review",
        label: "Review artifact",
        question: "Approve the build?",
        inputs: ["build.md"],
        output: "review.json",
      },
      {
        kind: "user-input",
        id: "input",
        label: "Independent input",
        question: "Anything else?",
        output: "extra.txt",
      },
    ],
  });
  const graph = parseWorkflowSource(source)!;
  const runtime = new PluginTranslationRuntime({
    getLocale: () => "en",
    subscribe: () => () => {},
  });
  const save = vi.fn();
  const button = (name: string) => screen.getByRole("button", { name });
  try {
    render(
      <PluginTranslationProvider runtime={runtime}>
        <WorkflowEditor
          agentId="agent"
          runId="run"
          definition={graph}
          initialSource={source}
          digest="reviewed"
          theme={colors}
          disabled={false}
          save={save}
          askAi={vi.fn()}
          dirty={vi.fn()}
          onOpeningChange={vi.fn()}
        />
      </PluginTranslationProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand workflow graph" }));
    const canvas = screen.getByTestId("workflow-canvas") as HTMLElement & {
      __reactLayoutHandler(event: {
        nativeEvent: { layout: { width: number; height: number } };
      }): void;
    };
    act(() =>
      canvas.__reactLayoutHandler({ nativeEvent: { layout: { width: 900, height: 350 } } }),
    );
    fireEvent.click(button("Build artifact"));
    expect(button("Move up").hasAttribute("disabled")).toBe(true);
    expect(button("Move down").hasAttribute("disabled")).toBe(true);
    fireEvent.click(button("Independent input"));
    expect(button("Move up").hasAttribute("disabled")).toBe(false);
    const handle = screen.getByLabelText("Drag to reorder");
    Object.assign(handle, {
      setPointerCapture: vi.fn(),
      hasPointerCapture: () => true,
      releasePointerCapture: vi.fn(),
    });
    const pointer = (type: string, clientY: number) =>
      fireEvent(
        handle,
        Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
          isPrimary: true,
          button: 0,
          pointerId: 1,
          clientY,
        }),
      );
    expect(pointer("pointerdown", 100)).toBe(false);
    pointer("pointermove", 70);
    expect(screen.getByText("Move before Review artifact")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    pointer("pointerup", 70);
    expect(screen.queryByText("Move before Review artifact")).toBeNull();
    expect(button("Apply changes").hasAttribute("disabled")).toBe(true);
    pointer("pointerdown", 100);
    pointer("pointermove", 70);
    pointer("pointerup", 70);
    pointer("pointermove", 40);
    expect(screen.queryByText("Move before Review artifact")).toBeNull();
    fireEvent.click(button("Apply changes"));
    expect(save).toHaveBeenCalledTimes(1);
    expect(parseWorkflowSource(save.mock.lastCall![0])?.nodes.map((node) => node.id)).toEqual([
      "agent",
      "build",
      "input",
      "review",
    ]);
  } finally {
    cleanup();
    runtime.dispose();
  }
});

test("canvas default autoOptimize toggle defaults to on and stores an explicit off choice", () => {
  const runtime = new PluginTranslationRuntime({
    getLocale: () => "en",
    subscribe: () => () => {},
  });
  const save = vi.fn<(script: string, digest: string) => void>();
  const initialSource = workflowSource(definition);
  try {
    render(
      <PluginTranslationProvider runtime={runtime}>
        <WorkflowEditor
          agentId="agent"
          runId="run"
          definition={definition}
          initialSource={initialSource}
          digest="reviewed"
          theme={colors}
          disabled={false}
          save={save}
          askAi={vi.fn()}
          dirty={vi.fn()}
          onOpeningChange={vi.fn()}
        />
      </PluginTranslationProvider>,
    );
    const toggle = () =>
      screen.getByRole("checkbox", { name: "Enable automatic optimization by default" });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Apply changes" }));
    const disabledSource = save.mock.lastCall![0];
    expect(parseWorkflowSource(disabledSource)).toEqual({
      version: 1,
      nodes: [],
      autoOptimize: false,
    });

    // Enabling the default again restores the original source.
    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("button", { name: "Apply changes" }).hasAttribute("disabled")).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("button", { name: "Python" }));
    expect(input("Python source").value).toBe(initialSource);
    expect(input("Python source").value).not.toContain("autoOptimize");
  } finally {
    cleanup();
    runtime.dispose();
  }
});

test("autoOptimize run control supports structured and Python runs and renders OptimizationDetails states", async () => {
  const { panel, mount, publish, invoke, dispose, openAgent } = panelFixture("en");
  const agentId = "agent";
  const optDefinition = { version: 1 as const, autoOptimize: true, nodes: [] };
  const run: Run = {
    id: crypto.randomUUID(),
    request: "Optimize pipeline",
    mode: "workflow",
    status: "approval",
    script: workflowSource(optDefinition),
    definition: optDefinition,
    digest: "digest-opt",
    members: [],
    posts: [],
  };
  const checkbox = () =>
    screen.getByRole("checkbox", { name: "Automatically optimize workflow after run" });
  const button = (name: string) => screen.getByRole("button", { name });
  try {
    await mount(panel);
    publish(run);
    await waitFor(() => expect(button("Approve and run").hasAttribute("disabled")).toBe(false));
    // Inherits definition.autoOptimize === true by default, and allows per-run uncheck override.
    expect(checkbox().getAttribute("aria-checked")).toBe("true");
    fireEvent.click(checkbox());
    expect(checkbox().getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      fireEvent.click(button("Approve and run"));
    });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(approve.name, {
        agentId,
        runId: run.id,
        digest: run.digest,
        autoRetry: true,
        autoOptimize: false,
      }),
    );

    // Free-form Python completion can opt in to autoOptimize on rerun.
    const pythonDone: Run = {
      ...run,
      id: crypto.randomUUID(),
      status: "done",
      script: "print('hi')",
      definition: undefined,
      autoOptimize: false,
    };
    publish(pythonDone);
    expect(checkbox().getAttribute("aria-checked")).toBe("false");
    const retryReview = () =>
      screen.queryByRole("checkbox", { name: "Retry AI optimization with backoff" });
    expect(retryReview()).toBeNull();
    fireEvent.click(checkbox());
    expect(retryReview()?.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(retryReview()!);
    expect(retryReview()?.getAttribute("aria-checked")).toBe("false");
    expect(checkbox().getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      fireEvent.click(button("Run from start"));
    });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(rerunWorkflow.name, {
        agentId,
        runId: pythonDone.id,
        autoRetry: undefined,
        autoOptimizeRetry: false,
        autoOptimize: true,
      }),
    );

    // Running optimization state keeps Stop run available and renders optimizer link.
    publish({
      ...run,
      status: "running",
      autoOptimize: true,
      optimization: {
        status: "running",
        retried: true,
        workflowKey: "a".repeat(64),
        agentId: "optimizer-agent-1",
      },
    });
    expect(screen.getByText("Optimizing workflow…")).toBeTruthy();
    expect(screen.getByText("AI optimization retries: 1.")).toBeTruthy();
    expect(button("Stop run").hasAttribute("disabled")).toBe(false);
    fireEvent.click(button("Open optimizer"));
    expect(openAgent).toHaveBeenCalledWith({ agentId: "optimizer-agent-1" });

    // Done optimization state renders revision, counts, and summary.
    publish({
      ...run,
      status: "done",
      autoOptimize: true,
      optimization: {
        status: "done",
        workflowKey: "a".repeat(64),
        agentId: "optimizer-agent-1",
        revision: 3,
        summary: "Extracted schema validator and build lesson.",
        lessonsAdded: 1,
        lessonsUpdated: 2,
        scriptsAdded: 1,
        scriptsUpdated: 0,
      },
    });
    expect(screen.getByText("Workflow optimization updated")).toBeTruthy();
    expect(screen.getByText("Revision 3")).toBeTruthy();
    expect(screen.getByText("Lessons: +1 / 2 updated · Scripts: +1 / 0 updated")).toBeTruthy();
    expect(screen.getByText("Extracted schema validator and build lesson.")).toBeTruthy();

    // Failed optimization state renders alert error.
    publish({
      ...run,
      status: "done",
      autoOptimize: true,
      optimization: {
        status: "failed",
        workflowKey: "a".repeat(64),
        agentId: "optimizer-agent-1",
        error: "Optimizer did not return valid JSON.",
      },
    });
    expect(screen.getByText("Workflow optimization failed")).toBeTruthy();
    expect(screen.getByText("Optimizer did not return valid JSON.")).toBeTruthy();
  } finally {
    dispose();
  }
});

function optimizationArtifactFixture() {
  const runId = crypto.randomUUID();
  const end = {
    id: "end",
    kind: "end" as const,
    label: "End",
    cleanupSharedDirectory: true,
  };
  const optimizingRun: Run = {
    id: runId,
    mode: "workflow",
    request: "Review",
    status: "running",
    autoOptimize: true,
    optimization: {
      status: "running",
      workflowKey: "a".repeat(64),
      agentId: "optimizer-1",
    },
    members: [],
    posts: [],
    definition: { version: 1, nodes: [end] },
    execution: [
      { key: end.id, nodeId: end.id, kind: end.kind, label: end.label, status: "running" },
    ],
  };
  const cleanedRun: Run = {
    ...optimizingRun,
    status: "done",
    optimization: {
      status: "done",
      workflowKey: "a".repeat(64),
      agentId: "optimizer-1",
      revision: 1,
      summary: "Saved lesson.",
      lessonsAdded: 1,
      lessonsUpdated: 0,
      scriptsAdded: 0,
      scriptsUpdated: 0,
    },
    execution: [{ key: end.id, nodeId: end.id, kind: end.kind, label: end.label, status: "done" }],
  };
  const selection = { agentId: "agent", runId, path: "draft.md" };
  const draft = {
    agentId: "agent",
    runId,
    path: "draft.md",
    name: "",
    contents: "unsaved edit",
    revision: "a".repeat(64),
  };
  const invoke = vi.fn(async (method: string) =>
    method === listArtifacts.name
      ? { files: ["draft.md"] }
      : { contents: "saved contents", revision: "a".repeat(64) },
  );
  const observers = new Set<PluginSubscriptionObserver>();
  function subscribe(_method: string, _input: unknown, next: PluginSubscriptionObserver) {
    observers.add(next);
    return Object.assign(() => observers.delete(next), {
      ready: Promise.resolve(),
      release: async () => {},
    });
  }
  function emitRun(run: Run) {
    act(() => {
      for (const observer of observers) observer.event({ run });
    });
  }
  return {
    optimizingRun,
    cleanedRun,
    selection,
    draft,
    invoke,
    subscribe,
    emitRun,
    openArtifact: vi.fn(),
    onClose: vi.fn(),
    onDraftChange: vi.fn(),
  };
}

test("shared artifacts remain readable and read-only while optimization runs before End cleanup", async () => {
  const client = new QueryClient();
  const runtime = new PluginTranslationRuntime({
    getLocale: () => "en-US",
    subscribe: () => () => {},
  });
  const {
    optimizingRun,
    cleanedRun,
    selection,
    draft,
    invoke,
    subscribe,
    emitRun,
    openArtifact,
    onClose,
    onDraftChange,
  } = optimizationArtifactFixture();
  try {
    const view = render(
      <PluginTranslationProvider runtime={runtime}>
        <PluginRpcProvider invoke={invoke} subscribe={subscribe}>
          <QueryClientProvider client={client}>
            <SharedArtifacts
              agentId="agent"
              run={optimizingRun}
              colors={colors}
              openArtifact={openArtifact}
            />
            <ArtifactViewer
              selection={selection}
              savedDraft={null}
              colors={colors}
              onClose={onClose}
              onDraftChange={onDraftChange}
            />
            <ArtifactViewer
              selection={selection}
              savedDraft={draft}
              colors={colors}
              onClose={onClose}
              onDraftChange={onDraftChange}
            />
          </QueryClientProvider>
        </PluginRpcProvider>
      </PluginTranslationProvider>,
    );
    emitRun(optimizingRun);
    await screen.findByRole("button", { name: "draft.md" });
    await screen.findByText("saved contents");
    expect(
      screen.getByRole("button", { name: "Delete shared directory" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(screen.queryByText("Deleting shared files…")).toBeNull();
    expect(screen.queryByText("Shared directory cleanup was interrupted.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit artifact" })).toBeNull();
    expect(screen.getByRole("button", { name: "New artifact" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(screen.getByRole("button", { name: "Save artifact" }).hasAttribute("disabled")).toBe(
      true,
    );

    view.rerender(
      <PluginTranslationProvider runtime={runtime}>
        <PluginRpcProvider invoke={invoke} subscribe={subscribe}>
          <QueryClientProvider client={client}>
            <SharedArtifacts
              agentId="agent"
              run={cleanedRun}
              colors={colors}
              openArtifact={openArtifact}
            />
            <ArtifactViewer
              selection={selection}
              savedDraft={null}
              colors={colors}
              onClose={onClose}
              onDraftChange={onDraftChange}
            />
            <ArtifactViewer
              selection={selection}
              savedDraft={draft}
              colors={colors}
              onClose={onClose}
              onDraftChange={onDraftChange}
            />
          </QueryClientProvider>
        </PluginRpcProvider>
      </PluginTranslationProvider>,
    );
    emitRun(cleanedRun);
    await waitFor(() =>
      expect(screen.getAllByText("Shared directory deleted.").length).toBeGreaterThanOrEqual(2),
    );
  } finally {
    cleanup();
    client.clear();
    runtime.dispose();
  }
});

test.each([false, true])(
  "wide canvas releases wheel scrolling at the boundary (trackpad=%s)",
  (trackpad) => {
    const runtime = new PluginTranslationRuntime({
      getLocale: () => "en",
      subscribe: () => () => {},
    });
    try {
      render(
        <PluginTranslationProvider runtime={runtime}>
          <WorkflowCanvas nodes={definition.nodes} colors={colors} allowFreePan />
        </PluginTranslationProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Expand workflow graph" }));
      const canvas = screen.getByTestId("workflow-canvas") as HTMLElement & {
        __reactLayoutHandler(event: {
          nativeEvent: { layout: { width: number; height: number } };
        }): void;
      };
      act(() =>
        canvas.__reactLayoutHandler({ nativeEvent: { layout: { width: 900, height: 350 } } }),
      );
      const delta = { deltaX: trackpad ? 1000 : 0, deltaY: 1000 };
      expect(fireEvent.wheel(canvas, delta)).toBe(false);
      expect(fireEvent.wheel(canvas, delta)).toBe(true);
      expect(fireEvent.wheel(canvas, { deltaY: -1000 })).toBe(false);
      expect(fireEvent.wheel(canvas, { deltaY: 10, ctrlKey: true })).toBe(false);
    } finally {
      cleanup();
      runtime.dispose();
    }
  },
);

test.each([
  ["en", "AI review waiting to retry", "AI review attempts: 2", "Retry AI review", "Stop run"],
  ["zh-CN", "AI 复盘等待重试", "AI 复盘尝试 2 次", "重试 AI 复盘", "停止运行"],
])(
  "the review shows its own backoff and can be retried separately (%s)",
  async (locale, waiting, attempts, retry, stop) => {
    const { panel, mount, publish, invoke, dispose } = panelFixture(locale);
    const run: Run = {
      id: crypto.randomUUID(),
      request: "Review",
      mode: "workflow",
      status: "running",
      members: [],
      posts: [],
      optimization: {
        status: "running",
        workflowKey: "review",
        attempt: 2,
        nextRetryAt: Date.now() + 30_000,
        latestError: "Provider disconnected",
      },
    };
    try {
      await mount(panel);
      publish(run);
      expect(screen.getByText(waiting).textContent).toBe(waiting);
      const countdown = locale === "en" ? /^Next attempt in \d+ s$/ : /^\d+ 秒后再次尝试$/;
      expect(screen.getByText(countdown).textContent).toMatch(countdown);
      expect(screen.getByText(attempts).textContent).toBe(attempts);
      expect(screen.getByText("Provider disconnected").textContent).toBe("Provider disconnected");
      expect(screen.getByRole("button", { name: stop }).hasAttribute("disabled")).toBe(false);
      expect(screen.queryByRole("button", { name: retry })).toBeNull();
      publish({
        ...run,
        status: "done",
        optimization: { ...run.optimization!, status: "failed", nextRetryAt: undefined },
      });
      await act(async () => fireEvent.click(screen.getByRole("button", { name: retry })));
      expect(invoke).toHaveBeenCalledExactlyOnceWith(retryOptimization.name, {
        agentId: "agent",
        runId: run.id,
      });
    } finally {
      dispose();
    }
  },
);

test.each([
  ["en", "An original workflow artifact has changed: kept.md"],
  ["zh-CN", "原始工作流附件已变更：kept.md"],
])("shows the review material conflict in the current language (%s)", async (locale, message) => {
  const { panel, mount, publish, dispose } = panelFixture(locale);
  try {
    await mount(panel);
    publish({
      id: crypto.randomUUID(),
      request: "Review",
      mode: "workflow",
      status: "done",
      members: [],
      posts: [],
      optimization: {
        status: "failed",
        workflowKey: "review",
        error: "An original workflow artifact has changed: kept.md",
      },
    });
    expect(screen.getByRole("alert").textContent).toBe(message);
  } finally {
    dispose();
  }
});

test("legacy Python publication recovery requires explicit confirmation", async () => {
  const { panel, mount, publish, invoke, dispose } = panelFixture("en");
  const run: Run = {
    id: "legacy-review",
    request: "Review Python",
    status: "done",
    mode: "workflow",
    script: "pass",
    digest: "digest",
    members: [],
    posts: [],
    optimization: {
      status: "done",
      workflowKey: "a".repeat(64),
      versionError: optimizationSourceApprovalError,
    },
  };
  const button = (name: string) => screen.getByRole("button", { name });
  try {
    await mount(panel);
    publish(run);
    expect(screen.queryByRole("button", { name: "Retry saving version" })).toBeNull();
    fireEvent.click(button("Save original with verified assets"));
    fireEvent.click(button("Cancel"));
    expect(invoke).not.toHaveBeenCalledWith(retryVersionPublication.name, expect.anything());
    fireEvent.click(button("Save original with verified assets"));
    await act(async () => {
      fireEvent.click(button("Confirm saving original"));
    });
    expect(invoke).toHaveBeenCalledWith(retryVersionPublication.name, {
      agentId: "agent",
      runId: run.id,
      destinationDirectory: undefined,
      originalSourceOnly: true,
    });
  } finally {
    dispose();
  }
});

test("create-agent backup Provider/model/thinking can be configured, saved and reopened without touching the primary", async () => {
  const runtime = new PluginTranslationRuntime({
    getLocale: () => "en",
    subscribe: () => () => {},
  });
  // eslint-disable-next-line react-perf/jsx-no-new-object-as-prop
  // eslint-disable-next-line react-perf/jsx-no-new-object-as-prop
  const paseo = {
    providers: {
      listAvailable: async () => ({
        providers: [
          { provider: "codex", available: true },
          { provider: "pi", available: true },
        ],
      }),
      listModels: async (provider: string) => ({
        models:
          provider === "pi"
            ? [
                { id: "m1", label: "Model 1" },
                {
                  id: "m2",
                  label: "Model 2",
                  thinkingOptions: [
                    { id: "low", label: "Low" },
                    { id: "high", label: "High" },
                  ],
                },
              ]
            : [{ id: "c1", label: "Codex 1" }],
      }),
    },
    config: {
      get: async () => ({
        config: {
          agentProfiles: [
            { id: "backup-profile", name: "Backup Profile", provider: "codex", model: "c1" },
          ],
        },
      }),
    },
  } as unknown as Parameters<typeof PaseoApiProvider>[0]["paseo"];
  const source = workflowSource({
    version: 1,
    nodes: [
      {
        kind: "create-agent",
        id: "worker",
        label: "Worker",
        access: "write",
        provider: "codex",
        model: "c1",
        thinking: "high",
      },
      {
        kind: "create-agent",
        id: "plain",
        label: "Plain",
        access: "read-only",
        provider: "pi",
        model: "m1",
      },
    ],
  });
  const save = vi.fn();
  try {
    render(
      // eslint-disable-next-line react-perf/jsx-no-new-object-as-prop
      <PaseoApiProvider paseo={paseo}>
        <PluginTranslationProvider runtime={runtime}>
          <WorkflowEditor
            agentId="agent"
            runId="run"
            initialSource={source}
            definition={parseWorkflowSource(source)!}
            digest="reviewed"
            theme={colors}
            disabled={false}
            save={save}
            askAi={vi.fn()}
            dirty={vi.fn()}
            onOpeningChange={vi.fn()}
          />
        </PluginTranslationProvider>
      </PaseoApiProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand workflow graph" }));
    const canvas = screen.getByTestId("workflow-canvas") as HTMLElement & {
      __reactLayoutHandler(event: {
        nativeEvent: { layout: { width: number; height: number } };
      }): void;
    };
    act(() =>
      canvas.__reactLayoutHandler({ nativeEvent: { layout: { width: 900, height: 350 } } }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Worker" }));
    fireEvent.click(screen.getByRole("button", { name: "Add backup Agent" }));
    const models = screen.getAllByLabelText<HTMLInputElement>("Model ID");
    expect(models).toHaveLength(2);
    const piButtons = await screen.findAllByRole("button", { name: "pi" });
    fireEvent.click(piButtons.at(-1)!);
    const backupModel = await screen.findByRole("button", { name: "Model 2" });
    fireEvent.click(backupModel);
    const low = await screen.findByRole("button", { name: "Low" });
    fireEvent.click(low);
    fireEvent.click(screen.getByRole("button", { name: "Apply changes" }));
    expect(save).toHaveBeenCalledTimes(1);
    const saved = parseWorkflowSource(save.mock.lastCall![0])!;
    expect(saved.nodes[0]).toMatchObject({
      kind: "create-agent",
      provider: "codex",
      model: "c1",
      thinking: "high",
      backup: { provider: "pi", model: "m2", thinking: "low" },
    });
    expect(saved.nodes[1]).toMatchObject({
      kind: "create-agent",
      id: "plain",
      provider: "pi",
      model: "m1",
    });
    expect(saved.nodes[1]).not.toHaveProperty("backup");

    cleanup();
    render(
      // eslint-disable-next-line react-perf/jsx-no-new-object-as-prop
      <PaseoApiProvider paseo={paseo}>
        <PluginTranslationProvider runtime={runtime}>
          <WorkflowEditor
            agentId="agent"
            runId="run"
            initialSource={save.mock.lastCall![0]}
            definition={parseWorkflowSource(save.mock.lastCall![0])!}
            digest="reviewed"
            theme={colors}
            disabled={false}
            save={save}
            askAi={vi.fn()}
            dirty={vi.fn()}
            onOpeningChange={vi.fn()}
          />
        </PluginTranslationProvider>
      </PaseoApiProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand workflow graph" }));
    const reopenedCanvas = screen.getByTestId("workflow-canvas") as typeof canvas;
    act(() =>
      reopenedCanvas.__reactLayoutHandler({
        nativeEvent: { layout: { width: 360, height: 520 } },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Worker" }));
    expect(screen.getAllByLabelText<HTMLInputElement>("Model ID")[1]?.value).toBe("m2");
    expect(screen.getByRole("button", { name: "Remove backup Agent" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Plain" }));
    expect(screen.getAllByLabelText<HTMLInputElement>("Model ID")[0]?.value).toBe("m1");
    expect(screen.getByRole("button", { name: "Add backup Agent" })).toBeTruthy();
  } finally {
    cleanup();
    runtime.dispose();
  }
});

test("the panel shows failed and unknown session close states and keeps legacy steps readable", async () => {
  const { panel, mount, publish, dispose } = panelFixture("en");
  const run: Run = {
    id: crypto.randomUUID(),
    request: "Close",
    mode: "workflow",
    status: "failed",
    script: workflowSource(definition),
    definition,
    digest: "approved",
    members: [],
    posts: [],
    execution: [
      {
        key: "shared-directory",
        nodeId: "shared-directory",
        label: "Create shared directory",
        kind: "shared-directory",
        status: "done",
      },
      {
        key: "work",
        nodeId: "work",
        label: "Work",
        kind: "agent-turn",
        status: "failed",
        error: "Turn failed",
        close: { status: "failed", message: "Provider close failed", at: 1 },
      },
    ],
  };
  try {
    await mount(panel);
    publish(run);
    await screen.findByText(/Session close failed: Provider close failed/);
    const unknownExecution = [...run.execution!];
    const workIndex = unknownExecution.findIndex((item) => item.key === "work");
    unknownExecution[workIndex] = {
      ...unknownExecution[workIndex]!,
      close: { status: "unknown", message: "close refused", at: 2 },
    };
    publish({ ...run, execution: unknownExecution });
    await screen.findByText(/Session close unknown: close refused/);
    publish({
      ...run,
      execution: run.execution!.map((item) => {
        const { close: _close, ...legacy } = item;
        return legacy;
      }),
    });
    await screen.findByText("Work");
    expect(screen.queryByText(/Session close/)).toBeNull();
  } finally {
    dispose();
  }
});

test("ACP recovery panel shows failed branch, probe and next retry, then clears queue state after cancel and reopen", async () => {
  const entry = {
    id: "run:review-b:10:1",
    runId: "run-1",
    nodeKey: "review-b",
    branch: "review-b",
    round: 10,
    attempt: 1,
    model: "gemini",
    thinking: "high",
    status: "waiting" as const,
    failures: 2,
    cause: "model-configuration",
    lastError: "models list only",
    nextRetryAt: 123456789,
    probe: { ok: false, error: "models list only", at: 1 },
    createdAt: 1,
    updatedAt: 2,
  };
  const baseRun: Run = {
    id: crypto.randomUUID(),
    request: "ACP recovery",
    mode: "workflow",
    status: "failed",
    members: [],
    posts: [],
    acpRecovery: { entries: [entry] },
  };
  const otherRun: Run = {
    ...baseRun,
    id: crypto.randomUUID(),
    request: "Other run",
    acpRecovery: {
      entries: [
        { ...entry, id: "other", runId: "run-2", branch: "other-branch", status: "waiting" },
      ],
    },
  };
  const otherSnapshot = JSON.stringify(otherRun);
  const fixture = panelFixture("zh-CN");
  let reopened: ReturnType<typeof panelFixture> | undefined;
  try {
    await fixture.mount(fixture.panel);
    fixture.publish(baseRun);
    const recoveryText = await screen.findByText(/ACP 恢复/);
    expect(recoveryText.textContent).toContain("review-b");
    expect(recoveryText.textContent).toContain("第 10 轮/尝试 1");
    expect(recoveryText.textContent).toContain("waiting");
    expect(recoveryText.textContent).toContain("model-configuration");
    expect(recoveryText.textContent).toContain("models list only");
    expect(recoveryText.textContent).toContain("下次 123456789");
    fixture.publish({
      ...baseRun,
      acpRecovery: { entries: [{ ...entry, status: "probing", nextRetryAt: undefined }] },
    });
    const probing = screen.getByText(/ACP 恢复 · review-b/);
    expect(probing.textContent).toContain("probing");
    expect(probing.textContent).not.toContain("下次 123456789");
    fixture.publish({
      ...baseRun,
      acpRecovery: {
        entries: [
          entry,
          {
            ...entry,
            id: "second",
            branch: "review-a",
            round: 9,
            status: "manual",
            nextRetryAt: undefined,
          },
        ],
      },
    });
    expect(screen.getByText(/ACP 恢复 · review-a/).textContent).toContain("第 9 轮/尝试 1");
    expect(screen.getByText(/ACP 恢复 · review-b/).textContent).toContain("下次 123456789");
    const canceled: Run = {
      ...baseRun,
      acpRecovery: {
        entries: [
          {
            ...entry,
            status: "canceled",
            nextRetryAt: undefined,
            probe: { ok: false, error: "models list only", at: 1 },
            updatedAt: 3,
          },
        ],
      },
    };
    fixture.publish(canceled);
    await waitFor(() => {
      const texts = screen
        .getAllByText(/ACP 恢复/)
        .map((node) => node.textContent ?? "")
        .join("\n");
      expect(texts).toContain("canceled");
      expect(texts).toContain("review-b");
      expect(texts).not.toContain("下次 123456789");
    });
    fixture.dispose();
    reopened = panelFixture("zh-CN");
    await reopened.mount(reopened.panel);
    reopened.publish(canceled);
    const reopenedText = await screen.findByText(/ACP 恢复/);
    expect(reopenedText.textContent).toContain("canceled");
    expect(reopenedText.textContent).not.toContain("下次 123456789");
    expect(JSON.stringify(otherRun)).toBe(otherSnapshot);
  } finally {
    fixture.dispose();
    reopened?.dispose();
  }
});

test("R24 review rechecks focus before closing a confirmed temporary tab", async () => {
  const { props, layout, mount, publish, dispose } = panelFixture("en");
  const runId = crypto.randomUUID();
  const node = {
    id: "review",
    kind: "approval" as const,
    label: "Review focus",
    question: "Approve focus?",
    output: "focus.json",
  };
  const waiting: Run = {
    id: runId,
    status: "running",
    request: "Focus review",
    mode: "workflow",
    members: [],
    posts: [],
    definition: { version: 1, nodes: [node] },
    execution: [
      { key: "review", nodeId: "review", kind: "approval", label: node.label, status: "waiting" },
    ],
  };
  const done: Run = {
    ...waiting,
    status: "done",
    execution: [
      {
        key: "review",
        nodeId: "review",
        kind: "approval",
        label: node.label,
        status: "done",
        answer: JSON.stringify({ approved: true, values: {}, comment: "ok" }),
      },
    ],
  };
  const frames: FrameRequestCallback[] = [];
  const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.push(callback);
    return frames.length;
  });
  const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  // eslint-disable-next-line react-perf/jsx-no-new-object-as-prop
  const tab = { ...props.tab, id: "temp-review" };
  layout.get.mockReturnValue({
    tabs: [{ id: "temp-review" }, { id: "fixed" }, { id: "history" }, { id: "b" }],
    focusedTabId: "other",
  });
  try {
    await mount(
      // eslint-disable-next-line react-perf/jsx-no-new-object-as-prop
      <WorkflowReview
        {...props}
        context="workspace"
        // eslint-disable-next-line react-perf/jsx-no-new-object-as-prop
        params={{ agentId: "agent", runId, node: "review" }}
        // eslint-disable-next-line react-perf/jsx-no-new-object-as-prop
        tab={tab}
      />,
    );
    publish(waiting);
    expect(layout.close).not.toHaveBeenCalled();
    publish(done);
    expect(frames.length).toBeGreaterThan(0);
    expect(layout.close).not.toHaveBeenCalled();
    // The user returns to this tab before the controlled frame runs; keep it as history.
    layout.get.mockReturnValue({
      tabs: [{ id: "temp-review" }, { id: "fixed" }, { id: "history" }, { id: "b" }],
      focusedTabId: "temp-review",
    });
    act(() => frames.shift()?.(16));
    expect(layout.close).not.toHaveBeenCalled();
    expect(tab.setModified).toHaveBeenCalledWith(false);
    // A duplicate confirmation does not schedule another close or close other tabs.
    publish({ ...done });
    expect(layout.close).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
    cancelFrame.mockRestore();
    dispose();
  }
});

test("R24 closes the confirmed temporary tab once across duplicate snapshots before the frame", async () => {
  const controlledFrames = () => {
    const pending = new Map<number, FrameRequestCallback>();
    const scheduled: number[] = [];
    const canceled: number[] = [];
    const executed: number[] = [];
    let nextId = 1;
    let frameTime = 0;
    const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      const id = nextId++;
      pending.set(id, callback);
      scheduled.push(id);
      return id;
    });
    const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      if (typeof id !== "number") return;
      if (pending.delete(id)) canceled.push(id);
    });
    const runNextFrame = () => {
      frameTime += 16;
      // A callback can cancel a later one or queue work for the next frame.
      const frameIds = Array.from(pending.keys());
      for (const id of frameIds) {
        const callback = pending.get(id);
        if (!callback) continue;
        pending.delete(id);
        executed.push(id);
        callback(frameTime);
      }
    };
    const restore = () => {
      request.mockRestore();
      cancelFrame.mockRestore();
    };
    return { pending, scheduled, canceled, executed, runNextFrame, restore };
  };
  const reviewRun = (fixture: ReturnType<typeof panelFixture>) => {
    const runId = crypto.randomUUID();
    const node = {
      id: "review",
      kind: "approval" as const,
      label: "Review close frame",
      question: "Approve close frame?",
      output: "close-frame.json",
    };
    const waiting: Run = {
      id: runId,
      status: "running",
      request: "Close frame review",
      mode: "workflow",
      members: [],
      posts: [],
      definition: { version: 1, nodes: [node] },
      execution: [
        {
          key: "review",
          nodeId: "review",
          kind: "approval",
          label: node.label,
          status: "waiting",
        },
      ],
    };
    const done: Run = {
      ...waiting,
      status: "done",
      execution: [
        {
          key: "review",
          nodeId: "review",
          kind: "approval",
          label: node.label,
          status: "done",
          answer: JSON.stringify({ approved: true, values: {}, comment: "ok" }),
        },
      ],
    };
    return {
      waiting,
      done,
      tab: { ...fixture.props.tab, id: "temp-review" },
      params: { agentId: "agent", runId, node: "review" },
    };
  };
  const tabs = [{ id: "temp-review" }, { id: "fixed" }, { id: "history" }, { id: "other-run" }];
  {
    const fixture = panelFixture("en");
    const frames = controlledFrames();
    const { waiting, done, tab, params } = reviewRun(fixture);
    fixture.layout.get.mockReturnValue({ tabs, focusedTabId: "other-run" });
    try {
      await fixture.mount(
        <WorkflowReview {...fixture.props} context="workspace" params={params} tab={tab} />,
      );
      fixture.publish(waiting);
      expect(fixture.layout.close).not.toHaveBeenCalled();
      fixture.publish(done);
      const duplicate = { ...done };
      expect(duplicate).not.toBe(done);
      expect(duplicate).toEqual(done);
      expect(frames.scheduled).toEqual([1]);
      expect(fixture.layout.close).not.toHaveBeenCalled();
      fixture.publish(duplicate);
      expect(frames.scheduled).toEqual([1]);
      expect(frames.canceled).toEqual([]);
      expect(frames.executed).toEqual([]);
      expect(fixture.layout.close).not.toHaveBeenCalled();
      act(() => frames.runNextFrame());
      expect(frames.executed).toEqual([1]);
      expect(frames.canceled).toEqual([]);
      expect(fixture.layout.close.mock.calls).toEqual([["temp-review"]]);
      expect(tab.setModified).toHaveBeenCalledWith(false);
      fixture.publish({ ...done });
      act(() => frames.runNextFrame());
      expect(frames.executed).toEqual([1]);
      expect(fixture.layout.close.mock.calls).toEqual([["temp-review"]]);
      expect(fixture.layout.focus).not.toHaveBeenCalled();
      expect(fixture.layout.open).not.toHaveBeenCalled();
      expect(frames.pending.size).toBe(0);
    } finally {
      frames.restore();
      fixture.dispose();
    }
  }
  {
    const fixture = panelFixture("en");
    const frames = controlledFrames();
    const { waiting, done, tab, params } = reviewRun(fixture);
    fixture.layout.get.mockReturnValue({ tabs, focusedTabId: "temp-review" });
    try {
      await fixture.mount(
        <WorkflowReview {...fixture.props} context="workspace" params={params} tab={tab} />,
      );
      fixture.publish(waiting);
      fixture.publish(done);
      fixture.publish({ ...done });
      expect(frames.scheduled).toEqual([]);
      expect(frames.canceled).toEqual([]);
      expect(frames.executed).toEqual([]);
      act(() => frames.runNextFrame());
      expect(fixture.layout.close).not.toHaveBeenCalled();
      expect(tab.setModified).toHaveBeenCalledWith(false);
      expect(fixture.layout.focus).not.toHaveBeenCalled();
      expect(fixture.layout.open).not.toHaveBeenCalled();
    } finally {
      frames.restore();
      fixture.dispose();
    }
  }
  {
    const fixture = panelFixture("en");
    const frames = controlledFrames();
    const { waiting, done, tab, params } = reviewRun(fixture);
    fixture.layout.get.mockReturnValue({ tabs, focusedTabId: "other-run" });
    try {
      await fixture.mount(
        <WorkflowReview {...fixture.props} context="workspace" params={params} tab={tab} />,
      );
      fixture.publish(waiting);
      fixture.publish(done);
      expect(frames.scheduled).toEqual([1]);
      expect(fixture.layout.close).not.toHaveBeenCalled();
      fixture.layout.get.mockReturnValue({ tabs, focusedTabId: "temp-review" });
      act(() => frames.runNextFrame());
      expect(frames.executed).toEqual([1]);
      expect(frames.canceled).toEqual([]);
      expect(fixture.layout.close).not.toHaveBeenCalled();
      fixture.publish({ ...done });
      act(() => frames.runNextFrame());
      expect(fixture.layout.close).not.toHaveBeenCalled();
      expect(fixture.layout.focus).not.toHaveBeenCalled();
      expect(fixture.layout.open).not.toHaveBeenCalled();
    } finally {
      frames.restore();
      fixture.dispose();
    }
  }
});

test("R24 approval card validates fields and only collapses on later without approving", async () => {
  const { mount, invoke, dispose } = panelFixture("en");
  pendingRequestStore.reset();
  // eslint-disable-next-line react-perf/jsx-no-new-object-as-prop
  const run: Run = {
    id: crypto.randomUUID(),
    request: "Approve config",
    mode: "workflow",
    status: "running",
    members: [],
    posts: [],
    definition: {
      version: 1,
      nodes: [
        {
          kind: "approval",
          id: "approve",
          label: "Deploy config",
          question: "Apply this config?",
          output: "approval.json",
          fields: [
            { key: "count", type: "number", label: "Count" },
            { key: "note", type: "text", label: "Note" },
          ],
        },
      ],
    },
    execution: [
      {
        key: "approve",
        nodeId: "approve",
        kind: "approval",
        label: "Deploy config",
        status: "waiting",
      },
    ],
  };
  try {
    await mount(
      // eslint-disable-next-line react-perf/jsx-no-new-object-as-prop
      <PendingRequestCard
        agentId="agent"
        run={run}
        colors={colors}
        compact
        initialCollapsed
        testID="pending-card-test"
      />,
    );
    const summary = screen.getByText(/待处理 · 1/);
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.click(summary);
    const card = await screen.findByTestId("pending-card-test");
    expect(card.textContent).toContain("Apply this config?");
    expect(card.textContent).toContain("拒绝后将停止此工作流");
    const approveButton = screen.getByRole("button", { name: /^批准：Deploy config/ });
    fireEvent.click(approveButton);
    await screen.findByText("请完整填写审批表单。");
    expect(invoke).not.toHaveBeenCalledWith(answerInput.name, expect.anything());
    fireEvent.change(input("Count"), { target: { value: "not-a-number" } });
    fireEvent.change(input("Note"), { target: { value: "keep this note" } });
    fireEvent.click(approveButton);
    expect(invoke).not.toHaveBeenCalledWith(answerInput.name, expect.anything());
    fireEvent.keyDown(input("Count"), { key: "Enter" });
    fireEvent.keyDown(input("Note"), { key: "Enter" });
    expect(invoke).not.toHaveBeenCalledWith(answerInput.name, expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "稍后处理" }));
    await screen.findByText(/待处理 · 1/);
    expect(invoke).not.toHaveBeenCalledWith(answerInput.name, expect.anything());
    fireEvent.click(screen.getByText(/待处理 · 1/));
    expect(input("Note").value).toBe("keep this note");
    fireEvent.change(input("Count"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: /^批准：Deploy config/ }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(answerInput.name, {
        agentId: "agent",
        runId: run.id,
        node: "approve",
        answer: JSON.stringify({ approved: true, values: { count: 2, note: "keep this note" } }),
      }),
    );
    await screen.findByText(/回执：已提交 · 人工处理/);
    expect(screen.queryByText(/另一设备已处理/)).toBeNull();
  } finally {
    dispose();
    pendingRequestStore.reset();
  }
});
test("shows the configured rejection consequence in both inline approval surfaces", async () => {
  pendingRequestStore.reset();
  for (const locale of ["en", "zh-CN"] as const) {
    for (const variant of ["footer", "panel"] as const) {
      for (const mode of ["continue", "stop", undefined] as const) {
        const fixture = panelFixture(locale);
        const agentId = `agent-reject-${locale}-${variant}-${mode ?? "legacy"}`;
        const label = locale === "en" ? "Deploy config" : "部署配置";
        const fieldLabel = locale === "en" ? "Environment" : "目标环境";
        const node = {
          kind: "approval" as const,
          id: "approve",
          label,
          question: locale === "en" ? "Apply this config?" : "应用此配置？",
          output: "approval.json",
          fields: [{ key: "target", type: "text" as const, label: fieldLabel }],
          ...(mode ? { onReject: mode } : {}),
        };
        const run: Run = {
          id: crypto.randomUUID(),
          request: "Approve config",
          mode: "workflow",
          status: "running",
          members: [],
          posts: [],
          definition: { version: 1, nodes: [node] },
          execution: [
            {
              key: "approve",
              nodeId: "approve",
              kind: "approval",
              label,
              status: "waiting",
              question: node.question,
            },
          ],
        };
        try {
          await fixture.mount(
            <PendingRequestCard
              agentId={agentId}
              {...(variant === "footer" ? { run: null, runs: [run] } : { run })}
              colors={colors}
              compact={variant === "footer"}
              initialCollapsed={false}
              inPanel={variant === "panel"}
              testID={`reject-${locale}-${variant}-${mode ?? "legacy"}`}
            />,
          );
          const card = await screen.findByTestId(`reject-${locale}-${variant}-${mode ?? "legacy"}`);
          const expected = approvalPresentation(node as never);
          expect(card.textContent).toContain(`对象：${expected.object}`);
          expect(card.textContent).toContain(`范围：${expected.scope}`);
          expect(card.textContent).toContain(expected.rejectConsequence);
          expect(within(card).getByRole("button", { name: expected.approveLabel })).toBeTruthy();
          expect(within(card).getByRole("button", { name: expected.rejectLabel })).toBeTruthy();
          // eslint-disable-next-line max-depth
          if (mode === "continue") {
            expect(expected.rejectLabel).toContain("跳过并继续");
            expect(expected.rejectConsequence).toContain("流程继续");
          } else {
            expect(expected.rejectLabel).toContain("停止工作流");
            expect(expected.rejectConsequence).toContain("停止此工作流");
          }
          const state = pendingRequestStore.get(
            requestKey({ agentId, runId: run.id, node: "approve", nodeInstance: "approve" }),
          );
          expect(state?.onReject).toBe(mode);
          expect(expected.scope).toContain(label);
          expect(expected.scope).toContain(fieldLabel);
        } finally {
          fixture.dispose();
          pendingRequestStore.reset();
        }
      }
    }
  }
});

test("renders a single expandable receipt per request with or without another active request", async () => {
  pendingRequestStore.reset();
  for (const variant of ["footer", "panel"] as const) {
    const fixture = panelFixture("en");
    const agentId = `agent-receipt-once-${variant}`;
    const runId = crypto.randomUUID();
    const receiptDefinition = {
      version: 1 as const,
      nodes: [
        {
          kind: "approval" as const,
          id: "a",
          label: "Approval A",
          question: "Approve A?",
          output: "a.json",
        },
        {
          kind: "user-input" as const,
          id: "b",
          label: "Question B",
          question: "Answer B?",
          output: "b.json",
        },
      ],
    };
    const makeRun = (aDone: boolean, bDone: boolean): Run => ({
      id: runId,
      request: "Parallel requests",
      mode: "workflow",
      status: "running",
      startedAt: 1,
      members: [],
      posts: [],
      definition: receiptDefinition,
      execution: [
        {
          key: "a",
          nodeId: "a",
          kind: "approval",
          label: "Approval A",
          status: aDone ? "done" : "waiting",
          question: "Approve A?",
          ...(aDone
            ? {
                answer: JSON.stringify({ approved: true, values: {}, comment: "approved" }),
                decision: true,
              }
            : {}),
        },
        {
          key: "b",
          nodeId: "b",
          kind: "user-input",
          label: "Question B",
          status: bDone ? "done" : "waiting",
          question: "Answer B?",
          ...(bDone ? { answer: "B answer", decision: true } : {}),
        },
      ],
    });
    const waiting = makeRun(false, false);
    const allDone = makeRun(true, true);
    const keyA = requestKey({ agentId, runId, node: "a", nodeInstance: "a" });
    const keyB = requestKey({ agentId, runId, node: "b", nodeInstance: "b" });
    const testID = `receipt-once-${variant}`;
    try {
      await fixture.mount(
        <PendingRequestCard
          agentId={agentId}
          {...(variant === "footer" ? { run: null, runs: [waiting] } : { run: waiting })}
          colors={colors}
          compact={variant === "footer"}
          initialCollapsed={false}
          inPanel={variant === "panel"}
          testID={testID}
        />,
      );
      const container = await screen.findByTestId(testID);
      act(() => {
        pendingRequestStore.setDraft(keyB, { answer: "draft B" });
        pendingRequestStore.beginSubmit(keyA);
        pendingRequestStore.markSubmitted(keyA, {
          answer: JSON.stringify({ approved: true, values: {}, comment: "approved" }),
          approved: true,
          source: "user",
          at: 2,
        });
      });
      expect(within(container).getAllByTestId(`pending-receipt-${keyA}`)).toHaveLength(1);
      expect(input("补充输入").value).toBe("draft B");
      const localSummary = within(container).getByRole("button", {
        name: /回执：已提交 · 人工处理/,
      });
      fireEvent.click(localSummary);
      const rowA = within(container).getByTestId(`pending-receipt-${keyA}`);
      expect(rowA.textContent).toContain("答复：");
      expect(within(rowA).getByText("收起")).toBeTruthy();
      fireEvent.click(localSummary);
      expect(within(rowA).queryByText("答复：")).toBeNull();
      expect(within(rowA).getByText("展开")).toBeTruthy();

      act(() => {
        pendingRequestStore.syncRun(agentId, allDone, 5);
        pendingRequestStore.syncRun(agentId, allDone, 6);
        pendingRequestStore.syncRun(agentId, allDone, 7);
      });
      expect(within(container).getAllByTestId(/^pending-receipt-/)).toHaveLength(2);
      expect(within(container).getAllByTestId(`pending-receipt-${keyA}`)).toHaveLength(1);
      expect(within(container).getAllByTestId(`pending-receipt-${keyB}`)).toHaveLength(1);
      const rowB = within(container).getByTestId(`pending-receipt-${keyB}`);
      expect(rowB.textContent).toContain("另一设备已处理：已提交 · 人工处理");
      fireEvent.click(within(rowB).getByRole("button", { name: /另一设备已处理：已提交/ }));
      expect(rowB.textContent).toContain("draft B");
      expect(rowB.textContent).toContain("另一设备已处理，保留本机未发送草稿（可复制）：");
      expect(pendingRequestStore.get(keyB)?.draft.answer).toBe("draft B");
    } finally {
      fixture.dispose();
      pendingRequestStore.reset();
    }
  }
});

// eslint-disable-next-line complexity
test("distinguishes local and external completion across receipt synchronization", async () => {
  const originDefinition = {
    version: 1 as const,
    nodes: [
      {
        kind: "approval" as const,
        id: "a",
        label: "Approve A",
        question: "Approve A?",
        output: "a.json",
      },
      {
        kind: "user-input" as const,
        id: "b",
        label: "Question B",
        question: "Type B?",
        output: "b.json",
      },
    ],
  };
  const script = workflowSource(originDefinition);
  const digest = createHash("sha256").update(script).digest("hex");
  const realMaterialVersion = () =>
    createHash("sha256")
      .update(JSON.stringify({ digest, materials: {}, sharedDirectory: null }))
      .digest("hex");
  const materialVersion = realMaterialVersion();
  const answerA = JSON.stringify({
    approved: true,
    values: {},
    comment: "模型自动审批：safe decision",
  });
  type Decision = NonNullable<NonNullable<Run["autoApproval"]>["decisions"]>[number];
  const makeDecision = (runId: string, nodeInstance = "a:"): Decision => ({
    id: `decision-${runId}`,
    requestId: "request-a",
    node: "a",
    nodeInstance,
    materialVersion,
    decidedAt: 2,
    source: "model",
    grantVersion: 1,
    model: "fake-judge",
    rationale: "safe decision",
    approvedItemIds: ["op-1"],
    manualItemIds: [],
    receipt: { consumedAt: 3, grantVersion: 1, remainingUses: 0, itemIds: ["op-1"] },
    outcome: "auto-approved",
  });
  const makeRun = (
    runId: string,
    options: {
      status?: "running" | "done";
      aDone?: boolean;
      bDone?: boolean;
      decision?: Decision;
      bAnswer?: string;
    } = {},
  ): Run => {
    const grant = {
      enabled: true,
      operations: ["approve-a"],
      files: [],
      environments: [],
      maxUses: 1,
      used: options.decision ? 1 : 0,
      version: 1,
      source: "user" as const,
      updatedAt: 1,
    };
    const request = {
      id: "request-a",
      runId,
      node: "a",
      nodeInstance: "a:",
      materialVersion,
      createdAt: 1,
      items: [
        {
          id: "op-1",
          kind: "operation" as const,
          operation: "approve-a",
          summary: "Approve routine A",
          count: 1,
        },
      ],
    };
    return {
      id: runId,
      mode: "workflow",
      request: "Origin review",
      status: options.status ?? "running",
      startedAt: 1,
      members: [],
      posts: [],
      digest,
      script,
      definition: originDefinition,
      args: { autoApprovalRequest: request },
      autoApproval: {
        grant,
        decisions: options.decision ? [options.decision] : [],
        pending: options.decision ? [] : [request],
      },
      execution: [
        {
          key: "a",
          nodeId: "a",
          kind: "approval",
          label: "Approve A",
          status: options.aDone ? "done" : "waiting",
          question: "Approve A?",
          ...(options.aDone ? { answer: answerA, decision: true } : {}),
        },
        {
          key: "b",
          nodeId: "b",
          kind: "user-input",
          label: "Question B",
          status: options.bDone ? "done" : "waiting",
          question: "Type B?",
          ...(options.bDone ? { answer: options.bAnswer ?? "B answer", decision: true } : {}),
        },
      ],
    };
  };
  // The card uses the execution key. The runner also binds the iteration to its decision.
  const keyFor = (runId: string, node: "a" | "b") =>
    requestKey({ agentId: "agent", runId, node, nodeInstance: node });
  const runEntry = (run: Run) => ({
    runId: run.id,
    request: run.request,
    workflowName: run.request,
    status: run.status,
    waitingForUser: run.status === "running",
    pendingCount: run.execution?.filter((step) => step.status === "waiting").length ?? 0,
    startedAt: run.startedAt ?? 1,
    writeConflict: false,
  });
  const pendingCard = (surface: "footer" | "panel") =>
    screen.findByTestId(surface === "footer" ? "workflow-chat-footer" : "workflow-panel-pending");
  const draftValue = (container: HTMLElement) =>
    (within(container).getByLabelText("补充输入") as HTMLInputElement | HTMLTextAreaElement).value;

  // Real subscription frames: model source beside a preserved B draft, then stale/duplicate frames.
  for (const surface of ["footer", "panel"] as const) {
    pendingRequestStore.reset();
    const runId = crypto.randomUUID();
    const decision = makeDecision(runId);
    const waiting = makeRun(runId);
    const completed = makeRun(runId, { aDone: true, decision });
    const staleWaiting = makeRun(runId);
    let fixture: ReturnType<typeof panelFixture> | ReturnType<typeof footerFixture> | undefined;
    let currentRun = waiting;
    let listCalls = 0;
    let inspectCalls = 0;
    const send = async (frame: Run) => {
      if (!fixture) throw new Error("Pending surface was not mounted");
      const beforeSync = pendingRequestStore.getSnapshot();
      currentRun = frame;
      if (surface === "panel") {
        (fixture as ReturnType<typeof panelFixture>).publishEvent({ run: frame });
      } else {
        const beforeList = listCalls;
        const beforeInspect = inspectCalls;
        (fixture as ReturnType<typeof footerFixture>).wake();
        expect(
          await waitForUi(() => listCalls > beforeList && inspectCalls > beforeInspect, 100, 10),
        ).toBe(true);
      }
      expect(await waitForUi(() => pendingRequestStore.getSnapshot() !== beforeSync)).toBe(true);
    };
    try {
      if (surface === "panel") {
        fixture = panelFixture("zh-CN");
        await (fixture as ReturnType<typeof panelFixture>).mount(
          (fixture as ReturnType<typeof panelFixture>).panel,
        );
        await send(waiting);
      } else {
        fixture = footerFixture();
        (fixture as ReturnType<typeof footerFixture>).invoke.mockImplementation(
          async (method: string) => {
            if (method === listRuns.name) {
              listCalls += 1;
              return { runs: [runEntry(currentRun)] };
            }
            if (method === inspect.name) {
              inspectCalls += 1;
              return { run: currentRun };
            }
            if (method === answerInput.name) return {};
            return {};
          },
        );
        await (fixture as ReturnType<typeof footerFixture>).mount("agent");
        expect(await waitForUi(() => pendingRequestStore.active("agent", runId).length === 2)).toBe(
          true,
        );
        await send(waiting);
      }
      const card = await pendingCard(surface);
      if (surface === "footer") fireEvent.click(within(card).getByText(/待处理 · 2/));
      fireEvent.click(await within(card).findByRole("button", { name: "Question B" }));
      if (surface === "footer") {
        // The compact footer remembers expansion separately for each request.
        const collapsedB = within(card).getByRole("button", { name: /待处理 · 2.*Type B\?/ });
        expect(within(card).queryByLabelText("补充输入")).toBeNull();
        fireEvent.click(collapsedB);
      }
      const inputB = await within(card).findByLabelText("补充输入");
      expect(within(card).getByText("Type B?")).toBeTruthy();
      fireEvent.change(inputB, { target: { value: "B draft stays" } });
      expect(draftValue(card)).toBe("B draft stays");

      await send(completed);
      expect(
        await waitForUi(() => within(card).queryAllByTestId(/^pending-receipt-/).length === 1),
      ).toBe(true);
      expect(card.textContent).toContain("另一设备已处理：已提交 · 模型自动审批");
      const keyA = keyFor(runId, "a");
      const keyB = keyFor(runId, "b");
      expect(within(card).getAllByTestId(/^pending-receipt-/)).toHaveLength(1);
      expect(within(card).getByTestId(`pending-receipt-${keyA}`)).toBeTruthy();
      const receiptRow = within(card).getByTestId(`pending-receipt-${keyA}`);
      fireEvent.click(within(receiptRow).getByRole("button", { name: /模型自动审批 · 展开/ }));
      expect(receiptRow.textContent).toContain("fake-judge");
      expect(receiptRow.textContent).toContain("safe decision");
      expect(completed.autoApproval?.decisions).toMatchObject([
        { node: "a", nodeInstance: "a:", materialVersion, source: "model" },
      ]);
      expect(pendingRequestStore.get(keyA)).toMatchObject({
        nodeInstance: "a",
        materialVersion: `${digest}:none`,
        active: false,
        receipt: { source: "model", model: "fake-judge", rationale: "safe decision" },
      });
      expect(pendingRequestStore.get(keyB)?.draft.answer).toBe("B draft stays");
      expect(draftValue(card)).toBe("B draft stays");
      fireEvent.click(within(receiptRow).getByRole("button", { name: /模型自动审批 · 收起/ }));
      expect(within(receiptRow).queryByText(/fake-judge/)).toBeNull();

      await send(staleWaiting);
      expect(pendingRequestStore.get(keyA)?.active).toBe(false);
      expect(pendingRequestStore.get(keyA)?.receipt?.source).toBe("model");
      expect(within(card).getAllByTestId(/^pending-receipt-/)).toHaveLength(1);
      expect(within(card).getByTestId(`pending-receipt-${keyA}`)).toBeTruthy();
      expect(draftValue(card)).toBe("B draft stays");

      await send(completed);
      expect(within(card).getAllByTestId(/^pending-receipt-/)).toHaveLength(1);
      const rowAfterDuplicates = within(card).getByTestId(`pending-receipt-${keyA}`);
      const expand = within(rowAfterDuplicates).getByRole("button", {
        name: /模型自动审批 · 展开/,
      });
      fireEvent.click(expand);
      expect(rowAfterDuplicates.textContent).toContain("fake-judge");
      fireEvent.click(expand);
      expect(within(rowAfterDuplicates).queryByText(/fake-judge/)).toBeNull();
      expect(pendingRequestStore.get(keyB)?.draft.answer).toBe("B draft stays");
      expect(draftValue(card)).toBe("B draft stays");
    } finally {
      if (fixture) {
        if (surface === "panel") (fixture as ReturnType<typeof panelFixture>).dispose();
        else (fixture as ReturnType<typeof footerFixture>).destroy();
      }
      pendingRequestStore.reset();
    }
  }

  // A decision for another node instance must not lend its model source to A.
  pendingRequestStore.reset();
  const mismatchRunId = crypto.randomUUID();
  const mismatchKey = keyFor(mismatchRunId, "a");
  pendingRequestStore.syncRun("agent", makeRun(mismatchRunId), 1);
  pendingRequestStore.syncRun(
    "agent",
    makeRun(mismatchRunId, { aDone: true, decision: makeDecision(mismatchRunId, "a:1") }),
    2,
  );
  expect(pendingRequestStore.get(mismatchKey)?.receipt?.source).toBe("user");
  expect(pendingRequestStore.get(mismatchKey)?.receipt?.model).toBeUndefined();
  pendingRequestStore.reset();

  // Local commit, then a late sync frame: origin stays local and appears once.
  const localRunId = crypto.randomUUID();
  const localKey = keyFor(localRunId, "b");
  pendingRequestStore.syncRun("agent", makeRun(localRunId), 1);
  pendingRequestStore.setDraft(localKey, { answer: "local answer" });
  pendingRequestStore.beginSubmit(localKey);
  pendingRequestStore.markSubmitted(localKey, {
    answer: "local answer",
    approved: true,
    source: "user",
    at: 2,
  });
  pendingRequestStore.syncRun("agent", makeRun(localRunId, { bDone: true }), 3);
  pendingRequestStore.syncRun("agent", makeRun(localRunId, { bDone: true }), 4);
  expect(pendingRequestStore.get(localKey)?.receipt?.external).toBe(false);
  expect(pendingRequestStore.get(localKey)?.receipt?.source).toBe("user");

  // External completion observed before subscribing, with duplicate frames.
  const externalRunId = crypto.randomUUID();
  const externalKey = keyFor(externalRunId, "b");
  pendingRequestStore.syncRun("agent", makeRun(externalRunId), 1);
  pendingRequestStore.setDraft(externalKey, { answer: "unsent local draft" });
  const externalDone = makeRun(externalRunId, { status: "done", bDone: true });
  pendingRequestStore.syncRun("agent", externalDone, 2);
  pendingRequestStore.syncRun("agent", externalDone, 3);
  expect(pendingRequestStore.get(externalKey)?.receipt).toMatchObject({
    external: true,
    source: "user",
  });
  expect(pendingRequestStore.get(externalKey)?.preservedDraft?.answer).toBe("unsent local draft");

  // Ambiguous reconnect race stays neutral and keeps the unsent draft.
  const unknownRunId = crypto.randomUUID();
  const unknownKey = keyFor(unknownRunId, "b");
  pendingRequestStore.syncRun("agent", makeRun(unknownRunId), 1);
  pendingRequestStore.setDraft(unknownKey, { answer: "race draft" });
  pendingRequestStore.beginSubmit(unknownKey);
  pendingRequestStore.recoverAfterReconnect(unknownKey, true);
  pendingRequestStore.syncRun("agent", makeRun(unknownRunId, { status: "done", bDone: true }), 2);
  expect(pendingRequestStore.get(unknownKey)?.receipt?.external).toBeUndefined();
  expect(pendingRequestStore.get(unknownKey)?.preservedDraft?.answer).toBe("race draft");

  // Confirmation arriving after a pending sync frame restores local origin.
  const raceRunId = crypto.randomUUID();
  const raceKey = keyFor(raceRunId, "b");
  const raceDone = makeRun(raceRunId, { status: "done", bDone: true });
  pendingRequestStore.syncRun("agent", makeRun(raceRunId), 1);
  pendingRequestStore.setDraft(raceKey, { answer: "race local answer" });
  pendingRequestStore.beginSubmit(raceKey);
  pendingRequestStore.syncRun("agent", raceDone, 2);
  pendingRequestStore.markSubmitted(raceKey, {
    answer: "race local answer",
    approved: true,
    source: "user",
    at: 3,
  });
  pendingRequestStore.syncRun("agent", raceDone, 4);
  expect(pendingRequestStore.get(raceKey)?.receipt?.external).toBe(false);
  expect(pendingRequestStore.get(raceKey)?.receipt?.source).toBe("user");
  pendingRequestStore.reset();
});

// eslint-disable-next-line complexity
test("等待后直接终态仍按唯一匹配的模型决定显示外部回执", async () => {
  const originDefinition = {
    version: 1 as const,
    nodes: [
      {
        kind: "approval" as const,
        id: "a",
        label: "Approve A",
        question: "Approve A?",
        output: "a.json",
      },
      {
        kind: "user-input" as const,
        id: "b",
        label: "Question B",
        question: "Type B?",
        output: "b.json",
      },
    ],
  };
  const script = workflowSource(originDefinition);
  const digest = createHash("sha256").update(script).digest("hex");
  const materialVersion = createHash("sha256")
    .update(JSON.stringify({ digest, materials: {}, sharedDirectory: null }))
    .digest("hex");
  const answerA = JSON.stringify({
    approved: true,
    values: {},
    comment: "模型自动审批：safe terminal decision",
  });
  type Decision = NonNullable<NonNullable<Run["autoApproval"]>["decisions"]>[number];
  const makeDecision = (runId: string, patch: Partial<Decision> = {}): Decision => ({
    id: `decision-${runId}`,
    requestId: "request-a",
    node: "a",
    nodeInstance: "a:",
    materialVersion,
    decidedAt: 2,
    source: "model",
    grantVersion: 1,
    model: "fake-judge",
    rationale: "safe terminal decision",
    approvedItemIds: ["op-1"],
    manualItemIds: [],
    receipt: { consumedAt: 3, grantVersion: 1, remainingUses: 0, itemIds: ["op-1"] },
    outcome: "auto-approved",
    ...patch,
  });
  const request = (runId: string) => ({
    id: "request-a",
    runId,
    node: "a",
    nodeInstance: "a:",
    materialVersion,
    createdAt: 1,
    items: [
      {
        id: "op-1",
        kind: "operation" as const,
        operation: "approve-a",
        summary: "Approve routine A",
        count: 1,
      },
    ],
  });
  const makeRun = (
    runId: string,
    options: {
      status?: Run["status"];
      aDone?: boolean;
      bDone?: boolean;
      decisions?: Decision[];
      aAnswer?: string;
    } = {},
  ): Run => ({
    id: runId,
    mode: "workflow",
    request: "Terminal origin review",
    status: options.status ?? "running",
    startedAt: 1,
    members: [],
    posts: [],
    digest,
    script,
    definition: originDefinition,
    args: { autoApprovalRequest: request(runId) },
    autoApproval: {
      grant: {
        enabled: true,
        operations: ["approve-a"],
        files: [],
        environments: [],
        maxUses: 1,
        used: options.decisions?.length ? 1 : 0,
        version: 1,
        source: "user",
        updatedAt: 1,
      },
      decisions: options.decisions ?? [],
      pending: options.aDone ? [] : [request(runId)],
    },
    execution: [
      {
        key: "a",
        nodeId: "a",
        kind: "approval",
        label: "Approve A",
        status: options.aDone ? "done" : "waiting",
        question: "Approve A?",
        ...(options.aDone ? { answer: options.aAnswer ?? answerA, decision: true } : {}),
      },
      {
        key: "b",
        nodeId: "b",
        kind: "user-input",
        label: "Question B",
        status: options.bDone ? "done" : "waiting",
        question: "Type B?",
        ...(options.bDone ? { answer: "B answer", decision: true } : {}),
      },
    ],
  });
  const keyFor = (runId: string, node: "a" | "b") =>
    requestKey({ agentId: "agent", runId, node, nodeInstance: node });
  const runEntry = (run: Run) => ({
    runId: run.id,
    request: run.request,
    workflowName: run.request,
    status: run.status,
    waitingForUser: run.status === "running",
    pendingCount: run.execution?.filter((step) => step.status === "waiting").length ?? 0,
    startedAt: run.startedAt ?? 1,
    writeConflict: false,
  });
  const pendingCard = (surface: "footer" | "panel") =>
    screen.findByTestId(surface === "footer" ? "workflow-chat-footer" : "workflow-panel-pending");
  const draftValue = (container: HTMLElement) =>
    (within(container).getByLabelText("补充输入") as HTMLInputElement | HTMLTextAreaElement).value;
  const evidence: unknown[] = [];

  for (const surface of ["footer", "panel"] as const) {
    pendingRequestStore.reset();
    const runId = crypto.randomUUID();
    const decision = makeDecision(runId);
    const waiting = makeRun(runId);
    const done = makeRun(runId, { status: "done", aDone: true, decisions: [decision] });
    const staleWaiting = makeRun(runId);
    let fixture: ReturnType<typeof panelFixture> | ReturnType<typeof footerFixture> | undefined;
    let currentRun = waiting;
    let listedRun = waiting;
    let listCalls = 0;
    let inspectCalls = 0;
    const send = async (frame: Run, listed: Run = frame) => {
      if (!fixture) throw new Error("Pending surface was not mounted");
      const beforeSync = pendingRequestStore.getSnapshot();
      currentRun = frame;
      listedRun = listed;
      if (surface === "panel") {
        (fixture as ReturnType<typeof panelFixture>).publishEvent({ run: frame });
      } else {
        const beforeList = listCalls;
        const beforeInspect = inspectCalls;
        (fixture as ReturnType<typeof footerFixture>).wake();
        expect(
          await waitForUi(() => listCalls > beforeList && inspectCalls > beforeInspect, 100, 10),
        ).toBe(true);
      }
      expect(await waitForUi(() => pendingRequestStore.getSnapshot() !== beforeSync)).toBe(true);
    };
    try {
      if (surface === "panel") {
        fixture = panelFixture("zh-CN");
        await (fixture as ReturnType<typeof panelFixture>).mount(
          (fixture as ReturnType<typeof panelFixture>).panel,
        );
        await send(waiting);
      } else {
        fixture = footerFixture();
        (fixture as ReturnType<typeof footerFixture>).invoke.mockImplementation(
          async (method: string) => {
            if (method === listRuns.name) {
              listCalls += 1;
              return { runs: [runEntry(listedRun)] };
            }
            if (method === inspect.name) {
              inspectCalls += 1;
              return { run: currentRun };
            }
            if (method === answerInput.name) return {};
            return {};
          },
        );
        await (fixture as ReturnType<typeof footerFixture>).mount("agent");
        expect(await waitForUi(() => pendingRequestStore.active("agent", runId).length === 2)).toBe(
          true,
        );
        await send(waiting);
      }
      const card = await pendingCard(surface);
      if (surface === "footer") fireEvent.click(within(card).getByText(/待处理 · 2/));
      fireEvent.click(await within(card).findByRole("button", { name: "Question B" }));
      if (surface === "footer") {
        const collapsedB = within(card).getByRole("button", { name: /待处理 · 2.*Type B\?/ });
        expect(within(card).queryByLabelText("补充输入")).toBeNull();
        fireEvent.click(collapsedB);
      }
      const inputB = await within(card).findByLabelText("补充输入");
      expect(within(card).getByText("Type B?")).toBeTruthy();
      fireEvent.change(inputB, { target: { value: "B draft stays" } });
      inputB.focus();
      expect(document.activeElement).toBe(inputB);
      expect(draftValue(card)).toBe("B draft stays");
      const waitingSnapshot = {
        surface,
        draft: pendingRequestStore.get(keyFor(runId, "b"))?.draft.answer,
        active: pendingRequestStore.active("agent", runId).length,
        focused: document.activeElement === inputB,
      };

      await send(done);
      expect(
        await waitForUi(() => within(card).queryAllByTestId(/^pending-receipt-/).length === 1),
      ).toBe(true);
      expect(card.textContent).toContain("另一设备已处理：已提交 · 模型自动审批");
      expect(card.textContent).not.toContain("人工处理");
      const keyA = keyFor(runId, "a");
      const keyB = keyFor(runId, "b");
      expect(within(card).getAllByTestId(/^pending-receipt-/)).toHaveLength(1);
      const receiptRow = within(card).getByTestId(`pending-receipt-${keyA}`);
      fireEvent.click(within(receiptRow).getByRole("button", { name: /模型自动审批 · 展开/ }));
      expect(receiptRow.textContent).toContain("fake-judge");
      expect(receiptRow.textContent).toContain("safe terminal decision");
      expect(done.autoApproval?.decisions).toMatchObject([
        {
          node: "a",
          nodeInstance: "a:",
          requestId: "request-a",
          materialVersion,
          grantVersion: 1,
          source: "model",
          receipt: { grantVersion: 1, itemIds: ["op-1"] },
        },
      ]);
      expect(pendingRequestStore.get(keyA)).toMatchObject({
        nodeInstance: "a",
        materialVersion: `${digest}:none`,
        active: false,
        receipt: {
          source: "model",
          model: "fake-judge",
          rationale: "safe terminal decision",
          external: true,
        },
      });
      expect(pendingRequestStore.get(keyB)?.draft.answer).toBe("B draft stays");
      const activeAfterDone = document.activeElement;
      expect(activeAfterDone === document.body || activeAfterDone === inputB).toBe(true);
      if (inputB.isConnected) expect(draftValue(card)).toBe("B draft stays");
      const terminalSnapshot = {
        surface,
        draft: pendingRequestStore.get(keyB)?.draft.answer,
        active: pendingRequestStore.active("agent", runId).length,
        focused: activeAfterDone === inputB,
        focusTag: activeAfterDone?.tagName ?? null,
        receipt: pendingRequestStore.get(keyA)?.receipt,
      };

      await send(staleWaiting);
      expect(pendingRequestStore.get(keyA)?.receipt?.source).toBe("model");
      expect(within(card).getAllByTestId(/^pending-receipt-/)).toHaveLength(1);
      expect(pendingRequestStore.get(keyB)?.draft.answer).toBe("B draft stays");
      // After the last pending item closes, only a running list entry triggers
      // another footer inspection. The detail response is already terminal.
      await send(done, staleWaiting);
      expect(within(card).getAllByTestId(/^pending-receipt-/)).toHaveLength(1);
      const rowAfterReconnect = within(card).getByTestId(`pending-receipt-${keyA}`);
      // B's waiting frame can remount A's receipt. Compare both sets of expanded details.
      const expandReceipt = within(rowAfterReconnect).queryByRole("button", {
        name: /模型自动审批 · 展开/,
      });
      if (expandReceipt) fireEvent.click(expandReceipt);
      expect(rowAfterReconnect.textContent).toBe(receiptRow.textContent);
      expect(pendingRequestStore.get(keyB)?.draft.answer).toBe("B draft stays");
      evidence.push({ waitingSnapshot, terminalSnapshot });
    } finally {
      if (fixture) {
        if (surface === "panel") (fixture as ReturnType<typeof panelFixture>).dispose();
        else (fixture as ReturnType<typeof footerFixture>).destroy();
      }
      pendingRequestStore.reset();
    }
  }

  // Local commit is never relabeled as an external model approval.
  const localId = crypto.randomUUID();
  const localKey = keyFor(localId, "a");
  pendingRequestStore.reset();
  pendingRequestStore.syncRun("agent", makeRun(localId), 1);
  pendingRequestStore.setDraft(localKey, { answer: "local draft" });
  pendingRequestStore.beginSubmit(localKey);
  pendingRequestStore.markSubmitted(localKey, {
    answer: answerA,
    approved: true,
    source: "user",
    at: 2,
  });
  pendingRequestStore.syncRun(
    "agent",
    makeRun(localId, { status: "done", aDone: true, decisions: [makeDecision(localId)] }),
    3,
  );
  expect(pendingRequestStore.get(localKey)?.receipt).toMatchObject({
    external: false,
    source: "user",
  });
  expect(pendingRequestStore.get(localKey)?.receipt?.model).toBeUndefined();

  // Manual decisions without a matching model receipt stay user sourced.
  const manualId = crypto.randomUUID();
  const manualKey = keyFor(manualId, "a");
  pendingRequestStore.reset();
  pendingRequestStore.syncRun("agent", makeRun(manualId), 1);
  const manualDecision = makeDecision(manualId, {
    source: "user",
    outcome: "manual",
    approvedItemIds: [],
    manualItemIds: ["op-1"],
    receipt: undefined,
    model: "human",
    rationale: "manual answer",
  });
  pendingRequestStore.syncRun(
    "agent",
    makeRun(manualId, {
      status: "done",
      aDone: true,
      decisions: [manualDecision],
      aAnswer: JSON.stringify({ approved: true, values: {}, comment: "human handled" }),
    }),
    2,
  );
  expect(pendingRequestStore.get(manualKey)?.receipt).toMatchObject({
    source: "user",
    external: true,
  });
  expect(pendingRequestStore.get(manualKey)?.receipt?.model).toBeUndefined();

  // A terminal snapshot without any decision cannot invent a model origin.
  const missingId = crypto.randomUUID();
  const missingKey = keyFor(missingId, "a");
  pendingRequestStore.reset();
  pendingRequestStore.syncRun("agent", makeRun(missingId), 1);
  pendingRequestStore.syncRun("agent", makeRun(missingId, { status: "done", aDone: true }), 2);
  expect(pendingRequestStore.get(missingKey)?.receipt).toMatchObject({
    source: "user",
    external: true,
  });
  expect(pendingRequestStore.get(missingKey)?.receipt?.model).toBeUndefined();

  for (const [label, decisions] of [
    ["request", [makeDecision("mismatch-request", { requestId: "other-request" })]],
    ["instance", [makeDecision("mismatch-instance", { nodeInstance: "a:1" })]],
    ["material", [makeDecision("mismatch-material", { materialVersion: "other-material" })]],
    [
      "receipt-version",
      [
        makeDecision("mismatch-receipt", {
          receipt: { consumedAt: 3, grantVersion: 2, remainingUses: 0, itemIds: ["op-1"] },
        }),
      ],
    ],
    [
      "duplicate",
      [
        makeDecision("duplicate-decision", { id: "decision-1" }),
        makeDecision("duplicate-decision", { id: "decision-2", decidedAt: 3 }),
      ],
    ],
  ] as const) {
    const mismatchId = crypto.randomUUID();
    const mismatchKey = keyFor(mismatchId, "a");
    pendingRequestStore.reset();
    pendingRequestStore.syncRun("agent", makeRun(mismatchId), 1);
    pendingRequestStore.setDraft(mismatchKey, { answer: "mismatch draft" });
    const variants = [...decisions];
    pendingRequestStore.syncRun(
      "agent",
      makeRun(mismatchId, { status: "done", aDone: true, decisions: variants }),
      2,
    );
    expect(pendingRequestStore.get(mismatchKey)?.receipt, label).toMatchObject({
      source: "user",
      external: true,
    });
    expect(pendingRequestStore.get(mismatchKey)?.receipt?.model, label).toBeUndefined();
    expect(pendingRequestStore.get(mismatchKey)?.preservedDraft?.answer, label).toBe(
      "mismatch draft",
    );
  }
  pendingRequestStore.reset();
  console.info("R24 terminal model origin", JSON.stringify(evidence));
});

test("R22 late replies and subscriptions preserve selected draft", async () => {
  const { panel, mount, publishEvent, invoke, subscriptions, dispose } = panelFixture("en");
  pendingRequestStore.reset();
  const runA: Run = {
    id: crypto.randomUUID(),
    request: "Run A",
    mode: "workflow",
    status: "running",
    startedAt: 1,
    members: [],
    posts: [],
    sharedDirectory: "/tmp/run-a-shared",
    definition: {
      version: 1,
      nodes: [
        {
          kind: "user-input",
          id: "ask",
          label: "Same ask",
          question: "A question?",
          output: "answer.json",
        },
      ],
    },
    execution: [
      {
        key: "ask",
        nodeId: "ask",
        label: "Same ask",
        kind: "user-input",
        status: "waiting",
        question: "A question?",
      },
    ],
  };
  const runB: Run = {
    ...runA,
    id: crypto.randomUUID(),
    request: "Run B",
    startedAt: 2,
    sharedDirectory: "/tmp/run-b-shared",
    definition: {
      version: 1,
      nodes: [
        {
          kind: "user-input",
          id: "ask",
          label: "Same ask",
          question: "B question?",
          output: "answer.json",
        },
      ],
    },
    execution: [
      {
        key: "ask",
        nodeId: "ask",
        label: "Same ask",
        kind: "user-input",
        status: "waiting",
        question: "B question?",
      },
    ],
  };
  const entryA = {
    runId: runA.id,
    request: runA.request,
    workflowName: runA.request,
    status: runA.status,
    waitingForUser: true,
    pendingCount: 1,
    startedAt: runA.startedAt,
    writeConflict: false,
    run: runA,
  };
  const entryB = {
    ...entryA,
    runId: runB.id,
    request: runB.request,
    workflowName: runB.request,
    startedAt: runB.startedAt,
    run: runB,
  };
  let resolveAList!: (value: { files: string[] }) => void;
  const aList = new Promise<{ files: string[] }>((resolve) => {
    resolveAList = resolve;
  });
  invoke.mockImplementation(async (method: string, payload: unknown) => {
    if (method === listArtifacts.name) {
      const { runId } = payload as { runId: string };
      if (runId === runA.id) return aList;
      if (runId === runB.id) return { files: ["b.txt"] };
    }
    if (method === answerInput.name) return {};
    return {};
  });
  const tabs = (run: Run) => screen.getByRole("button", { name: new RegExp(run.request) });
  try {
    await mount(panel);
    publishEvent({ runs: [entryA, entryB], run: runA });
    fireEvent.click(tabs(runA));
    await waitFor(() =>
      expect(
        [...subscriptions].some((item) => (item.input as { runId?: string }).runId === runA.id),
      ).toBe(true),
    );
    publishEvent(
      { run: runA },
      (filterInput) => (filterInput as { runId?: string }).runId === runA.id,
    );
    expect((await screen.findAllByText("A question?")).length).toBeGreaterThan(0);
    fireEvent.change(input("补充输入"), { target: { value: "A draft" } });
    const oldA = [...subscriptions].find(
      (item) => (item.input as { runId?: string }).runId === runA.id,
    );
    expect(oldA).toBeTruthy();
    fireEvent.click(tabs(runB));
    await waitFor(() =>
      expect(
        [...subscriptions].some((item) => (item.input as { runId?: string }).runId === runB.id),
      ).toBe(true),
    );
    publishEvent(
      { run: runB },
      (filterInput) => (filterInput as { runId?: string }).runId === runB.id,
    );
    expect((await screen.findAllByText("B question?")).length).toBeGreaterThan(0);
    expect(input("补充输入").value).toBe("");
    fireEvent.change(input("补充输入"), { target: { value: "B draft" } });
    expect(input("补充输入").value).toBe("B draft");
    expect(screen.queryByText("A question?")).toBeNull();
    await act(async () => resolveAList({ files: ["a.txt"] }));
    expect(screen.queryByText("a.txt")).toBeNull();
    expect(screen.queryByText("A question?")).toBeNull();
    expect(input("补充输入").value).toBe("B draft");
    act(() => oldA!.observer.event({ run: { ...runA, request: "Late A question" } }));
    await screen.findByText("b.txt");
    expect(screen.queryByText("a.txt")).toBeNull();
    expect(screen.queryByText("Late A question")).toBeNull();
    expect(screen.queryByText("A question?")).toBeNull();
    expect(invoke.mock.calls.filter(([name]) => name === answerInput.name)).toHaveLength(0);
    expect(tabs(runB).getAttribute("style")).toContain("49,106,216");
    expect(input("补充输入").value).toBe("B draft");
    fireEvent.click(screen.getByRole("button", { name: "提交答复" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(answerInput.name, {
        agentId: "agent",
        runId: runB.id,
        node: "ask",
        answer: "B draft",
      }),
    );
    await screen.findByText(/回执：已提交 · 人工处理/);
    expect(screen.queryByText(/另一设备已处理/)).toBeNull();
    publishEvent(
      { run: { ...runB, request: "Run B updated" } },
      (item) => (item as { runId?: string }).runId === runB.id,
    );
    await screen.findByText("Run B updated");
    fireEvent.click(tabs(runA));
    await waitFor(() =>
      expect(
        [...subscriptions].some((item) => (item.input as { runId?: string }).runId === runA.id),
      ).toBe(true),
    );
    publishEvent(
      { run: runA },
      (filterInput) => (filterInput as { runId?: string }).runId === runA.id,
    );
    expect((await screen.findAllByText("A question?")).length).toBeGreaterThan(0);
    expect(tabs(runA).getAttribute("style")).toContain("49,106,216");
    expect(input("补充输入").value).toBe("A draft");
    await screen.findByText("a.txt");
    expect(screen.queryByText("b.txt")).toBeNull();
    expect(screen.queryByText(/另一设备已处理/)).toBeNull();
  } finally {
    dispose();
    pendingRequestStore.reset();
  }
});

test("R20.1-E3 切换运行不能沿用另一运行的授权草稿", async () => {
  const { panel, mount, publish, dispose, invoke } = panelFixture("zh-CN");
  const first: Run = {
    id: crypto.randomUUID(),
    mode: "workflow",
    request: "First",
    status: "running",
    members: [],
    posts: [],
  };
  try {
    await mount(panel);
    publish(first);
    fireEvent.click(screen.getByText("展开自动审批设置"));
    fireEvent.click(screen.getByText("已关闭（点击开启）"));
    fireEvent.change(input("允许的操作"), { target: { value: "browser-test" } });
    const second = { ...first, id: crypto.randomUUID(), request: "Second" };
    publish(second);
    if (screen.queryByText("展开自动审批设置"))
      fireEvent.click(screen.getByText("展开自动审批设置"));
    expect(input("允许的操作").value).toBe("");
    expect(screen.getByText("已关闭（点击开启）")).toBeTruthy();
    expect(invoke.mock.calls.some(([name]) => name === configureAutoApproval.name)).toBe(false);
    fireEvent.click(screen.getByText("已关闭（点击开启）"));
    fireEvent.change(input("允许的操作"), { target: { value: "isolated-test" } });
    fireEvent.change(input("允许的环境"), { target: { value: "isolated" } });
    fireEvent.change(input("允许次数"), { target: { value: "1.5" } });
    fireEvent.click(screen.getByText("保存授权设置"));
    expect(screen.getByText("允许次数须为 1 至 1000 的整数。")).toBeTruthy();
    expect(invoke.mock.calls.some(([name]) => name === configureAutoApproval.name)).toBe(false);
    fireEvent.change(input("允许次数"), { target: { value: "2" } });
    await act(async () => {
      fireEvent.click(screen.getByText("保存授权设置"));
    });
    expect(invoke.mock.calls.filter(([name]) => name === configureAutoApproval.name)).toEqual([
      [
        configureAutoApproval.name,
        {
          agentId: "agent",
          runId: second.id,
          enabled: true,
          operations: ["isolated-test"],
          files: [],
          environments: ["isolated"],
          maxUses: 2,
        },
      ],
    ]);
    await act(async () => {
      fireEvent.click(screen.getByText("撤销授权"));
    });
    expect(invoke).toHaveBeenCalledWith(revokeAutoApproval.name, {
      agentId: "agent",
      runId: second.id,
    });
  } finally {
    dispose();
  }
});

test("R25.2-E1 只读审查示例在 Python 和画布间保留用户标签与输出", () => {
  const example = workflowExample();
  const edited = structuredClone(example.definition);
  edited.nodes[0].label = "Edited by user";
  const recovered = parseWorkflowSource(workflowSource(edited));
  expect(recovered?.nodes).toEqual(edited.nodes);
  expect(recovered?.nodes[0]).toMatchObject({
    id: "reviewer",
    access: "read-only",
    label: "Edited by user",
  });
  expect(recovered?.nodes[1]).toMatchObject({ agent: "reviewer", outputs: ["review.md"] });
});

test("R23.2-E2 保存并重试只提交当前运行一次，成功后移除入口", async () => {
  const { panel, mount, publish, dispose, invoke } = panelFixture("zh-CN");
  const run: Run = {
    id: crypto.randomUUID(),
    request: "Save",
    mode: "workflow",
    status: "done",
    members: [],
    posts: [],
  };
  const pending = deferred<object>();
  invoke.mockImplementation(async (method) =>
    method === retryDraftSnapshot.name ? pending.promise : {},
  );
  try {
    await mount(panel);
    publish({
      ...run,
      optimization: {
        status: "done",
        workflowKey: "snapshot",
        snapshotError: "保存获批工作流快照失败",
      },
    });
    const retry = screen.getByRole("button", { name: "保存并重试" });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(invoke.mock.calls.filter(([method]) => method === retryDraftSnapshot.name)).toEqual([
      [retryDraftSnapshot.name, { agentId: "agent", runId: run.id }],
    ]);
    await act(async () => {
      pending.resolve({ run });
      await pending.promise;
    });
    publish(run);
    expect(screen.queryByText("保存并重试")).toBeNull();
  } finally {
    pending.resolve({});
    dispose();
  }
});

test("R20 repeated material differences notify once per grant version", async () => {
  const { registerAutoApprovalRequest } = await import("../server/model-approval.js");
  const { panel, mount, publish, invoke, dispose } = panelFixture("zh-CN");
  const runs = [crypto.randomUUID(), crypto.randomUUID()];
  const notices: string[] = [];
  try {
    await mount(panel);
    const scenarios = runs.flatMap((runId) => [0, 1, 2].map((version) => ({ runId, version })));
    for (const { runId, version } of scenarios) {
      let state: NonNullable<Run["autoApproval"]> = {
        pending: [],
        decisions: [],
        grant: version
          ? {
              enabled: true,
              operations: ["read"],
              files: [],
              environments: ["isolated"],
              maxUses: 1,
              used: 0,
              version,
              source: "user",
              updatedAt: version,
            }
          : undefined,
      };
      for (const id of ["a", "b"]) {
        const marker = [runId, version, id].join("/");
        for (const materialVersion of ["old", "new", "new"]) {
          const req = {
            id,
            runId,
            node: "approve",
            nodeInstance: id,
            materialVersion,
            createdAt: 1,
            items: [
              {
                id: "item",
                kind: "operation" as const,
                operation: "outside",
                summary: marker,
                count: 1,
              },
            ],
          };
          const changed = registerAutoApprovalRequest(state, req);
          state = changed.state;
          notices.push(...(changed.reminder ? [marker] : []));
          const event: Run = {
            id: runId,
            mode: "workflow",
            status: "running",
            request: "Review",
            posts: [],
            members: [],
            autoApproval: state,
          };
          publish(event);
          publish(structuredClone(event));
          expect(screen.getByTestId("workflow-auto-approval")).toBeTruthy();
          expect(state.pending.filter((entry) => entry.id === id)).toHaveLength(1);
          expect(
            invoke.mock.calls.filter(
              ([name]) => name === answerInput.name || name === configureAutoApproval.name,
            ),
          ).toHaveLength(0);
        }
        expect(notices.filter((item) => item === marker)).toHaveLength(1);
        expect.soft(screen.getByTestId("workflow-auto-approval").textContent).toContain(marker);
      }
    }
    expect(notices).toHaveLength(12);
  } finally {
    dispose();
  }
});

function pendingLaterRun(label = "Deploy config"): Run {
  const run: Run = {
    id: crypto.randomUUID(),
    request: "Approve config",
    mode: "workflow",
    status: "running",
    startedAt: 1,
    members: [],
    posts: [],
    definition: {
      version: 1,
      nodes: [
        {
          kind: "approval",
          id: "approve",
          label,
          question: "Apply this config?",
          output: "approval.json",
          fields: [
            { key: "count", type: "number", label: "Count" },
            { key: "note", type: "text", label: "Note" },
          ],
        },
      ],
    },
    execution: [
      {
        key: "approve",
        nodeId: "approve",
        kind: "approval",
        label,
        status: "waiting",
      },
    ],
  };
  return run;
}

async function mountPendingLaterVariant(
  variant: "wide-footer" | "wide-panel" | "compact-panel",
  agentId: string,
  run: Run,
) {
  const fixture = panelFixture("en");
  pendingRequestStore.reset();
  const shared = { agentId, colors, testID: `pending-later-${variant}` };
  const footer = variant === "wide-footer";
  const cardProps = footer ? { run: null, runs: [run] } : { run };
  const card = (
    <PendingRequestCard
      {...shared}
      {...cardProps}
      compact={variant === "compact-panel"}
      initialCollapsed={footer}
      inPanel={!footer}
    />
  );
  await fixture.mount(card);
  return fixture;
}

test("PendingRequestCard defers and reopens in wide footer", async () => {
  const agentId = "agent-wide-footer";
  const run = pendingLaterRun();
  const otherRun = pendingLaterRun("Other config");
  const fixture = await mountPendingLaterVariant("wide-footer", agentId, run);
  const otherKey = requestKey({
    agentId: "agent-other",
    runId: otherRun.id,
    node: "approve",
    nodeInstance: "approve",
  });
  try {
    act(() => {
      pendingRequestStore.syncRun("agent-other", otherRun);
      pendingRequestStore.setDraft(otherKey, { comment: "other draft" });
    });
    expect(screen.queryByText(/待处理 · 1/)).toBeNull();
    expect(input("Note")).toBeTruthy();
    fireEvent.change(input("Note"), { target: { value: "keep this note" } });
    input("Note").focus();
    expect(document.activeElement).toBe(input("Note"));
    fireEvent.click(screen.getByRole("button", { name: "稍后处理" }));
    expect(screen.queryByLabelText("Note")).toBeNull();
    expect(screen.getByText(/待处理 · 1/)).toBeTruthy();
    act(() => {
      pendingRequestStore.syncRun(agentId, { ...run }, 12345);
    });
    expect(screen.queryByLabelText("Note")).toBeNull();
    fireEvent.click(screen.getByText(/待处理 · 1/));
    expect(input("Note").value).toBe("keep this note");
    input("Note").focus();
    expect(document.activeElement).toBe(input("Note"));
    expect(screen.queryByRole("button", { name: "Deploy config" })).toBeNull();
    expect(fixture.invoke.mock.calls.filter(([name]) => name === answerInput.name)).toHaveLength(0);
    expect(pendingRequestStore.get(otherKey)).toMatchObject({
      active: true,
      collapsed: true,
      draft: expect.objectContaining({ comment: "other draft" }),
    });
  } finally {
    fixture.dispose();
    pendingRequestStore.reset();
  }
});

test("PendingRequestCard defers and reopens in wide panel", async () => {
  const agentId = "agent-wide-panel";
  const run = pendingLaterRun();
  const otherRun = pendingLaterRun("Other config");
  const fixture = await mountPendingLaterVariant("wide-panel", agentId, run);
  const otherKey = requestKey({
    agentId: "agent-other-panel",
    runId: otherRun.id,
    node: "approve",
    nodeInstance: "approve",
  });
  try {
    act(() => {
      pendingRequestStore.syncRun("agent-other-panel", otherRun);
      pendingRequestStore.setDraft(otherKey, { comment: "other draft" });
    });
    expect(screen.queryByText(/待处理 · 1/)).toBeNull();
    expect(input("Note")).toBeTruthy();
    fireEvent.change(input("Note"), { target: { value: "keep this note" } });
    input("Note").focus();
    expect(document.activeElement).toBe(input("Note"));
    fireEvent.click(screen.getByRole("button", { name: "稍后处理" }));
    expect(screen.queryByLabelText("Note")).toBeNull();
    expect(screen.getByText(/待处理 · 1/)).toBeTruthy();
    act(() => {
      pendingRequestStore.syncRun(agentId, { ...run }, 12345);
    });
    expect(screen.queryByLabelText("Note")).toBeNull();
    fireEvent.click(screen.getByText(/待处理 · 1/));
    expect(input("Note").value).toBe("keep this note");
    input("Note").focus();
    expect(document.activeElement).toBe(input("Note"));
    expect(screen.queryByRole("button", { name: "Deploy config" })).toBeNull();
    expect(fixture.invoke.mock.calls.filter(([name]) => name === answerInput.name)).toHaveLength(0);
    expect(pendingRequestStore.get(otherKey)).toMatchObject({
      active: true,
      collapsed: true,
      draft: expect.objectContaining({ comment: "other draft" }),
    });
  } finally {
    fixture.dispose();
    pendingRequestStore.reset();
  }
});

test("PendingRequestCard defers and reopens in compact panel", async () => {
  const agentId = "agent-compact-panel";
  const run = pendingLaterRun();
  const otherRun = pendingLaterRun("Other config");
  const fixture = await mountPendingLaterVariant("compact-panel", agentId, run);
  const otherKey = requestKey({
    agentId: "agent-other-compact",
    runId: otherRun.id,
    node: "approve",
    nodeInstance: "approve",
  });
  try {
    act(() => {
      pendingRequestStore.syncRun("agent-other-compact", otherRun);
      pendingRequestStore.setDraft(otherKey, { comment: "other draft" });
    });
    expect(screen.queryByText(/待处理 · 1/)).toBeNull();
    expect(input("Note")).toBeTruthy();
    fireEvent.change(input("Note"), { target: { value: "keep this note" } });
    input("Note").focus();
    expect(document.activeElement).toBe(input("Note"));
    fireEvent.click(screen.getByRole("button", { name: "稍后处理" }));
    expect(screen.queryByLabelText("Note")).toBeNull();
    expect(screen.getByText(/待处理 · 1/)).toBeTruthy();
    act(() => {
      pendingRequestStore.syncRun(agentId, { ...run }, 12345);
    });
    expect(screen.queryByLabelText("Note")).toBeNull();
    fireEvent.click(screen.getByText(/待处理 · 1/));
    expect(input("Note").value).toBe("keep this note");
    input("Note").focus();
    expect(document.activeElement).toBe(input("Note"));
    expect(screen.queryByRole("button", { name: "Deploy config" })).toBeNull();
    expect(fixture.invoke.mock.calls.filter(([name]) => name === answerInput.name)).toHaveLength(0);
    expect(pendingRequestStore.get(otherKey)).toMatchObject({
      active: true,
      collapsed: true,
      draft: expect.objectContaining({ comment: "other draft" }),
    });
  } finally {
    fixture.dispose();
    pendingRequestStore.reset();
  }
});

function footerFixture() {
  const runtime = new PluginTranslationRuntime({
    getLocale: () => "zh-CN",
    subscribe: () => () => {},
  });
  const client = new QueryClient();
  let Footer: React.ComponentType<PluginChatFooterItemProps> | undefined;
  const subscriptions: Array<{
    method: string;
    input: unknown;
    observer: PluginSubscriptionObserver;
    disposed: boolean;
  }> = [];
  const intervalSpy = vi
    .spyOn(globalThis, "setInterval")
    .mockImplementation((() => 0) as unknown as typeof setInterval);
  const invoke = vi.fn(async (_method: string, _input: unknown): Promise<unknown> => ({}));
  const subscribe = vi.fn(
    (method: string, params: unknown, observer: PluginSubscriptionObserver) => {
      const entry = { method, input: params, observer, disposed: false };
      subscriptions.push(entry);
      const stop = vi.fn(() => {
        entry.disposed = true;
      });
      return Object.assign(() => stop(), {
        ready: Promise.resolve(),
        release: async () => {
          stop();
        },
      });
    },
  );
  const noop = vi.fn(() => () => {});
  const context = {
    addChatFooterItem: vi.fn(
      (contribution: { Component: React.ComponentType<PluginChatFooterItemProps> }) => {
        Footer = contribution.Component;
        return () => {};
      },
    ),
    addWorkspaceRowBadgeItem: noop,
    addAgentPanel: noop,
    addWorkspacePanel: noop,
    addCommandCenterItem: noop,
    addSlashCommand: noop,
    subscribe,
    openPanel: vi.fn(),
  };
  const removePlugin = contribute(context as never);
  async function mount(agentId: string) {
    if (!Footer) throw new Error("Chat footer was not registered");
    const FooterComponent = Footer;
    const props: PluginChatFooterItemProps = {
      agentId,
      theme: { colors } as never,
      host: { id: "local", label: "Local" },
      layout: { compact: true, platform: "web" },
      openScreen: vi.fn(),
    };
    await act(async () => {
      render(
        <PluginTranslationProvider runtime={runtime}>
          <PluginRpcProvider invoke={invoke} subscribe={subscribe as never}>
            <QueryClientProvider client={client}>
              <FooterComponent {...props} />
            </QueryClientProvider>
          </PluginRpcProvider>
        </PluginTranslationProvider>,
      );
    });
  }
  function wake() {
    act(() => {
      for (const entry of subscriptions) {
        if (entry.method === observeRun.name) entry.observer.event({ run: null });
      }
    });
  }
  function destroy() {
    cleanup();
    removePlugin();
    client.clear();
    runtime.dispose();
    intervalSpy.mockRestore();
    return subscriptions.find((entry) => entry.method === observeRun.name)?.disposed ?? false;
  }
  return { invoke, subscribe, subscriptions, mount, wake, destroy };
}

async function waitForUi(predicate: () => boolean, attempts = 150, interval = 10) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (predicate()) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, interval));
  }
  return predicate();
}

// eslint-disable-next-line complexity
async function exerciseTerminalFooter(status: "done" | "failed" | "canceled", realAnswer: boolean) {
  pendingRequestStore.reset();
  const fixture = footerFixture();
  let result:
    | {
        status: string;
        realAnswer: boolean;
        activeAfterTerminal: number;
        activeAfterLate: number;
        receiptCountAfterTerminal: number;
        receiptCountAfterReconnect: number;
        receiptCountAfterLate: number;
        copyText: string;
        preservedDraft: string | undefined;
        storeReceiptAnswer: string | undefined;
        storeActive: boolean | undefined;
        finalStatus: string | undefined;
        otherActive: boolean | undefined;
        otherCollapsed: boolean | undefined;
        otherDraft: string | undefined;
        invokeMethods: string[];
        subscriptionDisposed: boolean;
      }
    | undefined;
  try {
    const agentId = "agent-footer-" + status + "-" + String(realAnswer);
    const otherAgentId = "agent-other-" + status;
    const runId = crypto.randomUUID();
    const footerDefinition = {
      version: 1 as const,
      nodes: [
        {
          kind: "user-input" as const,
          id: "ask",
          label: "Final question",
          question: "Final question?",
          output: "answer.json",
        },
      ],
    };
    const step = {
      key: "ask",
      nodeId: "ask",
      label: "Final question",
      kind: "user-input" as const,
      status: "waiting" as const,
      question: "Final question?",
    };
    const run: Run = {
      id: runId,
      request: "Footer terminal",
      mode: "workflow",
      status: "running",
      startedAt: 1,
      members: [],
      posts: [],
      definition: footerDefinition,
      execution: [step],
    };
    const finalRun: Run = {
      ...run,
      status,
      execution: [
        {
          ...step,
          status: realAnswer ? "done" : "waiting",
          ...(realAnswer ? { answer: "cross-device reply", decision: true } : {}),
        },
      ],
    };
    const otherRun: Run = {
      ...run,
      id: crypto.randomUUID(),
      request: "Other footer run",
      definition: {
        version: 1,
        nodes: [
          {
            kind: "user-input",
            id: "ask",
            label: "Final question",
            question: "Other question?",
            output: "answer.json",
          },
        ],
      },
      execution: [{ ...step, question: "Other question?" }],
    };
    const entry = (value: Run) => ({
      runId: value.id,
      request: value.request,
      workflowName: value.request,
      status: value.status,
      waitingForUser: value.status === "running",
      pendingCount: value.status === "running" ? 1 : 0,
      startedAt: 1,
      writeConflict: false,
    });
    let phase: "initial" | "terminal" | "late" = "initial";
    let listCalls = 0;
    fixture.invoke.mockImplementation(async (method, payload) => {
      if (method === listRuns.name) {
        listCalls += 1;
        const params = payload as { agentId?: string };
        if (params.agentId !== agentId) return { runs: [] };
        if (phase === "initial" || phase === "late") return { runs: [entry(run)] };
        return { runs: [entry(finalRun)] };
      }
      if (method === inspect.name) {
        const params = payload as { runId?: string };
        if (params.runId === runId) return { run: phase === "terminal" ? finalRun : run };
        if (params.runId === otherRun.id) return { run: otherRun };
        return { run: null };
      }
      throw new Error("Unexpected footer RPC: " + method);
    });
    await fixture.mount(agentId);
    const key = requestKey({
      agentId,
      runId,
      node: "ask",
      nodeInstance: "ask",
    });
    const otherKey = requestKey({
      agentId: otherAgentId,
      runId: otherRun.id,
      node: "ask",
      nodeInstance: "ask",
    });
    act(() => {
      pendingRequestStore.syncRun(otherAgentId, otherRun);
      pendingRequestStore.setDraft(otherKey, { comment: "other draft" });
    });
    await waitForUi(() => Boolean(screen.queryByText(/待处理 · 1/)));
    fireEvent.click(screen.getByText(/待处理 · 1/));
    await waitForUi(() => Boolean(screen.queryByLabelText("补充输入")));
    fireEvent.change(input("补充输入"), { target: { value: "unsent draft" } });
    await waitForUi(() =>
      fixture.subscriptions.some((subscription) => subscription.method === observeRun.name),
    );
    phase = "terminal";
    fixture.wake();
    await waitForUi(() => pendingRequestStore.get(key)?.active === false, 150);
    if (realAnswer) {
      await waitForUi(() => screen.queryAllByText(/已提交 · 人工处理/).length > 0, 50);
      act(() => {
        for (const receipt of screen.queryAllByRole("button", {
          name: /已提交 · 人工处理/,
        })) {
          fireEvent.click(receipt);
        }
      });
      await waitForUi(() => screen.queryAllByText(/unsent draft/).length > 0, 50);
    }
    const activeAfterTerminal = pendingRequestStore.active(agentId).length;
    const receiptCountAfterTerminal = screen.queryAllByText(/已提交 · 人工处理/).length;
    const copyText = screen
      .queryAllByText(/unsent draft/)
      .map((node) => node.textContent ?? "")
      .join(" ");
    const terminalState = pendingRequestStore.get(key);
    const callsBeforeReconnect = listCalls;
    fixture.wake();
    await waitForUi(() => listCalls > callsBeforeReconnect, 80);
    await new Promise<void>((resolve) => setTimeout(resolve, 80));
    const receiptCountAfterReconnect = screen.queryAllByText(/已提交 · 人工处理/).length;
    phase = "late";
    const lateCallsBefore = listCalls;
    fixture.wake();
    await waitForUi(() => listCalls > lateCallsBefore, 80);
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    const activeAfterLate = pendingRequestStore.active(agentId).length;
    const receiptCountAfterLate = screen.queryAllByText(/已提交 · 人工处理/).length;
    const afterLateState = pendingRequestStore.get(key);
    const otherState = pendingRequestStore.get(otherKey);
    result = {
      status,
      realAnswer,
      activeAfterTerminal,
      activeAfterLate,
      receiptCountAfterTerminal,
      receiptCountAfterReconnect,
      receiptCountAfterLate,
      copyText,
      preservedDraft: afterLateState?.preservedDraft?.answer ?? afterLateState?.draft.answer,
      storeReceiptAnswer: terminalState?.receipt?.answer,
      storeActive: terminalState?.active,
      finalStatus: terminalState && afterLateState?.active === false ? status : undefined,
      otherActive: otherState?.active,
      otherCollapsed: otherState?.collapsed,
      otherDraft: otherState?.draft.comment,
      invokeMethods: fixture.invoke.mock.calls.map(([method]) => method),
      subscriptionDisposed: false,
    };
  } finally {
    const disposed = fixture.destroy();
    if (result) result.subscriptionDisposed = disposed;
    pendingRequestStore.reset();
  }
  return result!;
}

test("WorkflowPendingFooter reconciles final request on done", async () => {
  for (const realAnswer of [true, false]) {
    const outcome = await exerciseTerminalFooter("done", realAnswer);
    expect(outcome.activeAfterTerminal).toBe(0);
    expect(outcome.storeActive).toBe(false);
    expect(outcome.activeAfterLate).toBe(0);
    expect(outcome.finalStatus).toBe("done");
    expect(outcome.otherActive).toBe(true);
    expect(outcome.otherCollapsed).toBe(true);
    expect(outcome.otherDraft).toBe("other draft");
    expect(outcome.invokeMethods.every((method) => method !== answerInput.name)).toBe(true);
    if (realAnswer) {
      expect(outcome.receiptCountAfterTerminal).toBe(1);
      expect(outcome.receiptCountAfterReconnect).toBe(1);
      expect(outcome.receiptCountAfterLate).toBe(1);
      expect(outcome.storeReceiptAnswer).toBe("cross-device reply");
      expect(outcome.copyText).toContain("unsent draft");
      expect(outcome.copyText).toContain("另一设备已处理");
    } else {
      expect(outcome.receiptCountAfterTerminal).toBe(0);
      expect(outcome.receiptCountAfterReconnect).toBe(0);
      expect(outcome.receiptCountAfterLate).toBe(0);
      expect(outcome.storeReceiptAnswer).toBeUndefined();
      expect(outcome.preservedDraft).toBe("unsent draft");
    }
    expect(outcome.subscriptionDisposed).toBe(true);
  }
});

test("WorkflowPendingFooter reconciles final request on failed", async () => {
  for (const realAnswer of [true, false]) {
    const outcome = await exerciseTerminalFooter("failed", realAnswer);
    expect(outcome.activeAfterTerminal).toBe(0);
    expect(outcome.storeActive).toBe(false);
    expect(outcome.activeAfterLate).toBe(0);
    expect(outcome.finalStatus).toBe("failed");
    expect(outcome.otherActive).toBe(true);
    expect(outcome.otherCollapsed).toBe(true);
    expect(outcome.otherDraft).toBe("other draft");
    expect(outcome.invokeMethods.every((method) => method !== answerInput.name)).toBe(true);
    if (realAnswer) {
      expect(outcome.receiptCountAfterTerminal).toBe(1);
      expect(outcome.receiptCountAfterReconnect).toBe(1);
      expect(outcome.receiptCountAfterLate).toBe(1);
      expect(outcome.storeReceiptAnswer).toBe("cross-device reply");
      expect(outcome.copyText).toContain("unsent draft");
      expect(outcome.copyText).toContain("另一设备已处理");
    } else {
      expect(outcome.receiptCountAfterTerminal).toBe(0);
      expect(outcome.receiptCountAfterReconnect).toBe(0);
      expect(outcome.receiptCountAfterLate).toBe(0);
      expect(outcome.storeReceiptAnswer).toBeUndefined();
      expect(outcome.preservedDraft).toBe("unsent draft");
    }
    expect(outcome.subscriptionDisposed).toBe(true);
  }
});

test("WorkflowPendingFooter reconciles final request on canceled", async () => {
  for (const realAnswer of [true, false]) {
    const outcome = await exerciseTerminalFooter("canceled", realAnswer);
    expect(outcome.activeAfterTerminal).toBe(0);
    expect(outcome.storeActive).toBe(false);
    expect(outcome.activeAfterLate).toBe(0);
    expect(outcome.finalStatus).toBe("canceled");
    expect(outcome.otherActive).toBe(true);
    expect(outcome.otherCollapsed).toBe(true);
    expect(outcome.otherDraft).toBe("other draft");
    expect(outcome.invokeMethods.every((method) => method !== answerInput.name)).toBe(true);
    if (realAnswer) {
      expect(outcome.receiptCountAfterTerminal).toBe(1);
      expect(outcome.receiptCountAfterReconnect).toBe(1);
      expect(outcome.receiptCountAfterLate).toBe(1);
      expect(outcome.storeReceiptAnswer).toBe("cross-device reply");
      expect(outcome.copyText).toContain("unsent draft");
      expect(outcome.copyText).toContain("另一设备已处理");
    } else {
      expect(outcome.receiptCountAfterTerminal).toBe(0);
      expect(outcome.receiptCountAfterReconnect).toBe(0);
      expect(outcome.receiptCountAfterLate).toBe(0);
      expect(outcome.storeReceiptAnswer).toBeUndefined();
      expect(outcome.preservedDraft).toBe("unsent draft");
    }
    expect(outcome.subscriptionDisposed).toBe(true);
  }
});
