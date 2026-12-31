import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { assertOutsideGitCheckout } from "../support/helpers/isolated-path";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { pluginRequirements } from "../support/helpers/plugin-fixture";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CDPSession, TestInfo, WebSocketRoute } from "@playwright/test";
import { expect, test as appTest, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { openCommandCenter } from "../support/helpers/command-center";
import { submitMessage } from "../support/helpers/composer";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { addConnectedHostAndReload } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { buildAgentRoute } from "../support/helpers/mock-agent";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import {
  connectSeedClient,
  seedWorkspace,
  type SeededWorkspace,
} from "../support/helpers/seed-client";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { createWsFrameAssembler, sendWsFrames } from "../support/helpers/ws-frames";
import type { BunnyEvent, FleetWorkspace } from "../../../../plugins/bunny/shared/contracts";
import { getServerId } from "../support/helpers/server-id";
import { expectMobileAgentSidebarHidden } from "../support/helpers/sidebar";
import {
  switchWorkspaceViaSidebar,
  waitForWorkspaceInSidebar,
} from "../support/helpers/workspace-ui";

import { workflowSource } from "../../../../plugins/agent-orchestration/shared/workflow-definition";
import {
  bindWorkflow,
  cancelDecision,
  cleanupAssignments,
  createAssignment,
  createDecision,
  createSpace,
  createWorkspace as createBunnyWorkspace,
  enableBunny,
  listDecisions,
  newSegment,
  respondDecision,
  reviewBatchRpc,
  setLongTask,
  space as bunnySpace,
  writeContext,
} from "../../../../plugins/bunny/shared/contracts";
import {
  answerInput,
  approve,
  cancel as cancelWorkflow,
  deleteSharedDirectory,
  inspect,
  launch,
  listArtifacts,
  listPolicies,
  savePolicy,
  rerunWorkflow,
  reviseWorkflow,
} from "../../../../plugins/agent-orchestration/shared/contracts";

const PLUGIN_ID = "workspace-panel-e2e";
const WIDE_VIEWPORT = { width: 1280, height: 900 };
const COMPACT_VIEWPORT = { width: 390, height: 844 };

// Record the browser context's own creation and completed close for targeted
// workflow evidence. Keep both files even when the test or later cleanup fails.
const test = appTest.extend({
  context: async ({ context }, provide, info) => {
    const executionId = process.env.PASEO_WORKFLOW_EXECUTION_ID;
    if (!executionId) return provide(context);
    const identity = {
      executionId,
      contextId: randomUUID(),
      testId: info.testId,
      title: info.title,
      retry: info.retry,
      worker: info.workerIndex,
    };
    const record = async (event: "created" | "closed") => {
      const file = info.outputPath(`browser-context-${event}.json`);
      await writeFile(file, JSON.stringify({ ...identity, event, at: Date.now() }), {
        flag: "wx",
        flush: true,
      });
      await info.attach(`browser-context-${event}`, {
        path: file,
        contentType: "application/json",
      });
    };
    await record("created");
    let closed = false;
    context.once("close", () => {
      closed = true;
    });
    try {
      await provide(context);
    } finally {
      await context.close();
      expect(closed, "BrowserContext.close must emit close").toBe(true);
      await record("closed");
    }
  },
});

function isSettledWorkspaceUrl(url: URL): boolean {
  return url.pathname.includes("/workspace/") && !url.searchParams.has("open");
}

function pluginClientSource(input: {
  workspaceId: string;
  agentId: string;
  remoteServerId: string;
  remoteWorkspaceId: string;
  remoteAgentId: string;
}): string {
  return `import React, { useRef } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useAgent, useWorkspace, openExternalUrl } from "@getpaseo/plugin/client";
import { ExternalLink } from "@getpaseo/plugin/client/ui";
import { recordComposerOpen } from "./shared/rpc";

function WorkspacePanel({ workspaceId, host, layout, openScreen }) {
  const workspace = useWorkspace(workspaceId, (value) => ({ id: value.id }));
  const renderCount = useRef(0);
  renderCount.current += 1;
  return <View>
    <Text>Workspace bridge {workspace?.id}</Text>
    <Text>Workspace renders {renderCount.current}</Text>
    <Text>Host {host.id}</Text>
    <Text>Layout {layout.compact ? "compact" : "wide"}</Text>
    <Pressable accessibilityRole="button" onPress={() => openScreen({ screenId: "details", params: { source: "workspace-panel", item: workspaceId } })}><Text>Open screen from workspace panel</Text></Pressable>
  </View>;
}

function AgentPanel({ workspaceId, agentId, host, layout, openScreen }) {
  const workspace = useWorkspace(workspaceId, (value) => ({ id: value.id }));
  const agent = useAgent(agentId, (value) => ({ id: value.id }));
  return <View>
    <Text>Agent bridge {agent?.id}</Text>
    <Text>Workspace {workspace?.id}</Text>
    <Text>Host {host.id}</Text>
    <Text>Layout {layout.compact ? "compact" : "wide"}</Text>
    <Pressable accessibilityRole="button" onPress={() => openScreen({ screenId: "details", params: { source: "agent-panel", item: agentId } })}><Text>Open screen from agent panel</Text></Pressable>
  </View>;
}

function DetailsScreen({ params, openScreen }) {
  return <View>
    <Text>{"Details screen: " + params.source + " / " + params.item}</Text>
    <Pressable accessibilityRole="button" onPress={() => openScreen({ screenId: "chained", params: { from: params.source ?? "" } })}><Text>Open chained screen</Text></Pressable>
  </View>;
}

function ChainedScreen({ params }) {
  return <View><Text>{"Chained screen from " + params.from}</Text></View>;
}

function DirectCollisionSurface({ navigation }) {
  return <View>
    <Text>Direct collision surface</Text>
    <Text>{navigation.openBrowser ? "Browser available" : "Browser unavailable"}</Text>
    <ExternalLink href="https://example.com/">Plugin documentation</ExternalLink>
    <Pressable accessibilityRole="button" onPress={() => openExternalUrl("https://example.com/")}><Text>Open external plugin URL</Text></Pressable>
    {navigation ? <>
      <Pressable accessibilityRole="button" onPress={() => navigation.openWorkspace({ workspaceId: ${JSON.stringify(input.workspaceId)} })}><Text>Open workspace from plugin</Text></Pressable>
      <Pressable accessibilityRole="button" onPress={() => navigation.openAgent({ agentId: ${JSON.stringify(input.agentId)} })}><Text>Open agent from plugin</Text></Pressable>
      <Pressable accessibilityRole="button" onPress={() => navigation.openWorkspace({ serverId: ${JSON.stringify(input.remoteServerId)}, workspaceId: ${JSON.stringify(input.remoteWorkspaceId)} })}><Text>Open remote workspace from plugin</Text></Pressable>
      <Pressable accessibilityRole="button" onPress={() => navigation.openAgent({ serverId: ${JSON.stringify(input.remoteServerId)}, agentId: ${JSON.stringify(input.remoteAgentId)} })}><Text>Open remote agent from plugin</Text></Pressable>
    </> : null}
  </View>;
}

function SidebarCollisionSurface() {
  return <View><Text>Sidebar collision surface</Text></View>;
}

function contributeClient(client) {
  const pills = new Map();
  const remove = (agentId) => {
    pills.get(agentId)?.();
    pills.delete(agentId);
  };
  const apply = (update) => {
    if (update.kind === "remove") {
      remove(update.agentId);
      return;
    }
    const agent = update.agent;
    if (agent.title !== "Plugin panel context agent" || !agent.workspaceId) return;
    remove(agent.id);
    const pill = client.addComposerPill({
      id: "review",
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      button: {
        title: "Open composer review",
        icon: "Scan",
        label: "Review",
        behavior: { kind: "action", async onPress() {
        await client.rpc(recordComposerOpen, { workspaceId: agent.workspaceId });
        pill.remove();
        client.openPanel("agent", {
          workspaceId: agent.workspaceId,
          agentId: agent.id,
        });
        } },
      },
    });
    pills.set(agent.id, () => pill.remove());
  };
  const lifetime = new AbortController();
  void client.paseo.agents.list({ subscribe: {}, signal: lifetime.signal }).then(({ subscription }) => {
    subscription.subscribe({
      snapshot({ entries }) {
        for (const removePill of pills.values()) removePill();
        pills.clear();
        for (const { agent } of entries) apply({ kind: "upsert", agent });
      },
      update(message) { if (message.type === "agent_update") apply(message.payload); },
    });
  }).catch((error) => { if (!lifetime.signal.aborted) console.error(error); });
  return () => {
    lifetime.abort();
    for (const removePill of pills.values()) removePill();
    pills.clear();
  };
}

export default function contribute(client) {
  client.addScreen({ id: "details", title: (params) => "Details: " + (params.source ?? ""), Component: DetailsScreen });
  client.addScreen({ id: "chained", title: "Chained", Component: ChainedScreen });
  client.addSurface("collision", DirectCollisionSurface);
  client.addSurface("sidebar-destination", SidebarCollisionSurface);
  client.addSidebarItem({ id: "collision", title: "Collision sidebar", icon: "Blocks", surface: "sidebar-destination" });
  client.addWorkspacePanel({ id: "workspace", title: "Workspace inspector", icon: "PanelsTopLeft", context: "workspace", Component: WorkspacePanel });
  client.addWorkspacePanel({ id: "agent", title: "Agent inspector", icon: "PanelTop", context: "agent", Component: AgentPanel });
  client.addCommandCenterItem({ id: "global", title: "Plugin global action", icon: "Blocks", context: "global", onSelect() {} });
  client.addCommandCenterItem({ id: "surface", title: "Open direct collision surface", icon: "Blocks", context: "workspace", onSelect({ openSurface }) { openSurface("collision"); } });
  client.addCommandCenterItem({ id: "workspace", title: "Open plugin workspace", icon: "PanelsTopLeft", context: "workspace", onSelect({ openPanel }) { openPanel("workspace"); } });
  client.addCommandCenterItem({ id: "agent", title: "Open plugin agent", icon: "PanelTop", context: "agent", onSelect({ openPanel }) { openPanel("agent"); } });
  return contributeClient(client);
}`;
}

const pluginSharedSource = `import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const recordComposerOpen = defineRpc({
  name: "composer.open",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({ opened: z.boolean() }),
});`;

const pluginServerSource = `import { recordComposerOpen } from "./shared/rpc";

export default function contribute(server) {
  server.handle(recordComposerOpen, async ({ workspaceId }, { paseo }) => {
    await paseo.workspaces.ref(workspaceId).setTitle("Opened from composer pill");
    return { opened: true };
  });
  return () => {};
}`;

async function writePluginSources(
  directory: string,
  input: {
    workspaceId: string;
    agentId: string;
    remoteServerId: string;
    remoteWorkspaceId: string;
    remoteAgentId: string;
  },
): Promise<void> {
  await mkdir(path.join(directory, "shared"), { recursive: true });
  await Promise.all([
    writeFile(path.join(directory, "index.client.tsx"), pluginClientSource(input)),
    writeFile(path.join(directory, "index.server.ts"), pluginServerSource),
    writeFile(path.join(directory, "shared", "rpc.ts"), pluginSharedSource),
  ]);
}

async function searchCommands(page: Page, query: string) {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill(query);
  return panel;
}

async function expectCommandAvailable(page: Page, title: string): Promise<void> {
  const panel = await searchCommands(page, title);
  await expect(panel.getByRole("button", { name: title, exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
}

async function expectCommandUnavailable(page: Page, title: string): Promise<void> {
  const panel = await searchCommands(page, title);
  await expect(panel.getByRole("button", { name: title, exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
}

async function runCommand(page: Page, title: string): Promise<void> {
  const panel = await searchCommands(page, title);
  await panel.getByRole("button", { name: title, exact: true }).click();
  await expect(panel).not.toBeVisible();
}

async function openPluginExternalTab(page: Page, role: "link" | "button", name: string) {
  const opened = page.context().waitForEvent("page");
  await page.getByRole(role, { name, exact: true }).click();
  const tab = await opened;
  await tab.waitForURL("https://example.com/");
  await tab.close();
}

interface RemoteNavigationTarget {
  serverId: string;
  workspaceId: string;
  agentId: string;
}

function remoteWorkspaceRoute(target: RemoteNavigationTarget): RegExp {
  return new RegExp(
    `/h/${encodeURIComponent(target.serverId)}/workspace/${encodeURIComponent(target.workspaceId)}(?:\\?.*)?$`,
  );
}

async function openRemoteWorkspaceFromPlugin(
  page: Page,
  target: RemoteNavigationTarget,
): Promise<void> {
  await page
    .getByRole("button", { name: "Open remote workspace from plugin", exact: true })
    .click();
  await page.waitForURL(remoteWorkspaceRoute(target));
  await expect(
    page
      .getByTestId(`workspace-deck-entry-${target.serverId}:${target.workspaceId}`)
      .getByTestId("workspace-header-title"),
  ).toBeVisible();
}

async function openRemoteAgentFromPlugin(
  page: Page,
  target: RemoteNavigationTarget,
): Promise<void> {
  await page.getByRole("button", { name: "Open remote agent from plugin", exact: true }).click();
  await page.waitForURL(remoteWorkspaceRoute(target));
  await expect(
    page.getByTestId(`workspace-tab-agent_${target.agentId}`).filter({ visible: true }).first(),
  ).toBeVisible();
}

async function openCompactSidebar(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await expect(page.getByTestId("sidebar-search")).toBeVisible();
}

async function openPluginScreenFromButton(
  page: Page,
  input: {
    buttonName: string;
    screenId: string;
    params: Record<string, string>;
    expectedText: string;
  },
): Promise<void> {
  await page.getByRole("button", { name: input.buttonName, exact: true }).click();
  const query = Object.entries(input.params)
    .map(([key, value]) => `${encodeURIComponent(`param.${key}`)}=${encodeURIComponent(value)}`)
    .join("&");
  await expect(page).toHaveURL(
    new RegExp(`/plugin/${PLUGIN_ID}/surface/${input.screenId}\\?${query.replaceAll(".", "\\.")}$`),
  );
  await expect(page.getByText(input.expectedText, { exact: true })).toBeVisible();
}

async function closeTopPluginScreen(
  page: Page,
  options: { compact?: boolean; expectedText: string },
): Promise<void> {
  const testId = options.compact ? "header-back-button" : "plugin-surface-close";
  await page.getByTestId(testId).filter({ visible: true }).last().click();
  await expect(page.getByText(options.expectedText, { exact: true })).toBeVisible();
}

async function capture(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const screenshot = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path: screenshot });
  await testInfo.attach(name, { path: screenshot, contentType: "image/png" });
}

async function tapBunnyControl(
  touch: CDPSession,
  control: ReturnType<Page["getByRole"]>,
  finish: "touchEnd" | "touchCancel" = "touchEnd",
) {
  await control.scrollIntoViewIfNeeded();
  const bounds = await control.boundingBox();
  if (!bounds) throw new Error("Bunny control has no bounds");
  const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  await touch.send("Input.dispatchTouchEvent", { type: finish, touchPoints: [] });
}

function readBunnySelection(page: Page) {
  return page.evaluate(() => {
    const selection = window.getSelection();
    return {
      text: selection?.toString(),
      anchor: selection?.anchorOffset,
      focus: selection?.focusOffset,
      window: window.scrollY,
    };
  });
}

function bunnyScroller(content: ReturnType<Page["getByRole"]>) {
  return content.evaluateHandle((element) => {
    let locked: HTMLElement | null = null;
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (parent.scrollHeight <= parent.clientHeight) continue;
      const overflow = getComputedStyle(parent).overflowY;
      if (["auto", "scroll"].includes(overflow)) return parent;
      if (!locked && overflow === "hidden" && parent.style.overflowY === "hidden") {
        locked = parent;
      }
    }
    if (locked) return locked;
    throw new Error("Expected the Bunny content to scroll");
  });
}

function setScrollOffset(element: HTMLElement, top: number) {
  element.scrollTop = top;
}

function scrollOffset(element: HTMLElement) {
  return element.scrollTop;
}

function isNestedBunnyScroller(element: HTMLElement, outer: HTMLElement) {
  return element !== outer && outer.contains(element);
}

function hasNonZeroAncestorScroll(pairs: [number, number][]) {
  for (const [left, top] of pairs) {
    if (left !== 0 || top !== 0) return true;
  }
  return false;
}

function nextPlaywrightFrame(page: Page) {
  return page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );
}

async function seedBunnyMidnightGroups(workspaceId: string, spaceId: string, earlierTitle: string) {
  const home = process.env.E2E_PASEO_HOME;
  if (!home) throw new Error("Missing the isolated Bunny worker home");
  assertOutsideGitCheckout(home);
  const filename = path.join(home, "plugin-settings", "bunny", "data", "ledger.json");
  const ledger = JSON.parse(await readFile(filename, "utf8"));
  const bucket = ledger.workspaces[workspaceId];
  const matter = bucket.spaces.find((item: { id: string }) => item.id === spaceId);
  if (!matter || bucket.assignments.length !== 2)
    throw new Error("Missing Bunny midnight fixtures");
  const midnight = Date.parse(new Date().toISOString().slice(0, 10));
  const earlier = new Date(midnight - 60_000).toISOString();
  const later = new Date(midnight + 60_000).toISOString();
  matter.createdAt = later;
  bucket.spaces.push({
    ...matter,
    id: "sp_previous_day",
    name: "Previous day matter",
    createdAt: earlier,
  });
  for (const item of bucket.assignments) {
    item.createdAt = item.title === earlierTitle ? earlier : later;
  }
  const staged = filename + ".midnight";
  await writeFile(staged, JSON.stringify(ledger), { flag: "wx" });
  await rename(staged, filename);
  return { earlier: earlier.slice(0, 10), later: later.slice(0, 10) };
}

async function readBunnyAssignment(workspaceId: string, assignmentId: string) {
  const home = process.env.E2E_PASEO_HOME;
  if (!home) throw new Error("Missing the isolated Bunny worker home");
  assertOutsideGitCheckout(home);
  const filename = path.join(home, "plugin-settings", "bunny", "data", "ledger.json");
  const snapshot = JSON.parse(await readFile(filename, "utf8"));
  return createAssignment.output
    .array()
    .parse(snapshot.workspaces[workspaceId].assignments)
    .find((item) => item.id === assignmentId);
}

function selectBunnyTaskText(body: ReturnType<Page["getByText"]>) {
  return body.evaluate((element) => {
    const node = element.firstChild;
    if (!node) throw new Error("Task details have no text node");
    window.getSelection()?.setBaseAndExtent(node, 0, node, 12);
  });
}

function bunnyAssignmentRequests(gate: Awaited<ReturnType<typeof installDaemonWebSocketGate>>) {
  return gate
    .getClientRequests("plugin.rpc.invoke.request")
    .filter((request) => "method" in request && request.method === createAssignment.name);
}

type BunnyScroller = Awaited<ReturnType<typeof bunnyScroller>>;

function expectNoBunnyActions(gate: Awaited<ReturnType<typeof installDaemonWebSocketGate>>) {
  expect(bunnyAssignmentRequests(gate)).toHaveLength(0);
  const decisions = gate
    .getClientRequests("plugin.rpc.invoke.request")
    .filter(
      (request) =>
        "method" in request &&
        (request.method === respondDecision.name || request.method === reviewBatchRpc.name),
    );
  expect(decisions).toHaveLength(0);
}

function bunnyScrollPoint(
  content: ReturnType<Page["getByText"]>,
  scroller: BunnyScroller,
  direction: number,
) {
  return content.evaluate(
    (element, { target, forward }) => {
      const contentBounds = element.getBoundingClientRect();
      const view = target.getBoundingClientRect();
      const left = Math.max(0, contentBounds.left, view.left);
      const right = Math.min(window.innerWidth, contentBounds.right, view.right);
      const top = Math.max(0, contentBounds.top, view.top);
      const bottom = Math.min(window.innerHeight, contentBounds.bottom, view.bottom);
      const x = left + Math.min(12, (right - left) / 2);
      const y = top + (bottom - top) * (forward ? 0.8 : 0.15);
      const hit = document.elementFromPoint(x, y);
      if (right <= left || bottom <= top || !element.contains(hit) || !target.contains(hit)) {
        throw new Error("Bunny gesture did not hit the target content");
      }
      return { x, y };
    },
    { target: scroller, forward: direction > 0 },
  );
}

function readBunnyOffsets(
  scroller: BunnyScroller,
  outer: BunnyScroller | null,
  dispatchForm: BunnyScroller | null = null,
) {
  return scroller.evaluate(
    (target, { list, form }) => {
      const ancestors: [number, number][] = [];
      for (let node = target.parentElement; node; node = node.parentElement) {
        ancestors.push([node.scrollLeft, node.scrollTop]);
      }
      return {
        top: target.scrollTop,
        left: target.scrollLeft,
        ancestors,
        list: list ? [list.scrollLeft, list.scrollTop] : null,
        ...(form && { form: [form.scrollLeft, form.scrollTop] }),
        page: [window.scrollX, window.scrollY],
      };
    },
    { list: outer, form: dispatchForm },
  );
}

async function settledBunnyOffsets(
  scroller: BunnyScroller,
  outer: BunnyScroller | null,
  form: BunnyScroller | null = null,
) {
  let latest = await readBunnyOffsets(scroller, outer, form);
  let unchangedSince = Date.now();
  await expect
    .poll(
      async () => {
        const offsets = await readBunnyOffsets(scroller, outer, form);
        if (JSON.stringify(offsets) !== JSON.stringify(latest)) {
          latest = offsets;
          unchangedSince = Date.now();
        }
        return Date.now() - unchangedSince;
      },
      { intervals: [40] },
    )
    .toBeGreaterThanOrEqual(240);
  return latest;
}

async function scrollBunnyContent({
  page,
  session,
  scroller,
  outer = null,
  form = null,
  content,
  input,
  direction,
}: {
  page: Page;
  session: CDPSession;
  scroller: BunnyScroller;
  outer?: BunnyScroller | null;
  form?: BunnyScroller | null;
  content: ReturnType<Page["getByText"]>;
  input: "touchscreen" | "trackpad";
  direction: 1 | -1;
}) {
  const touchscreen = input === "touchscreen";
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: touchscreen });
  const before = await settledBunnyOffsets(scroller, outer, form);
  const point = await bunnyScrollPoint(content, scroller, direction);
  if (touchscreen) {
    const height = page.viewportSize()!.height;
    const distance = Math.min(95, direction > 0 ? point.y - 2 : height - point.y - 2);
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    for (const fraction of [0.35, 0.7, 1]) {
      await session.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: point.x, y: point.y - direction * distance * fraction }],
      });
    }
  } else {
    await page.mouse.move(point.x, point.y);
    await page.mouse.wheel(0, direction * 120);
  }
  const readMovement = async () =>
    direction * ((await readBunnyOffsets(scroller, outer, form)).top - before.top);
  await expect.poll(readMovement).toBeGreaterThan(0);
  const during = await readBunnyOffsets(scroller, outer, form);
  if (touchscreen) {
    await nextPlaywrightFrame(page);
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  const after = await settledBunnyOffsets(scroller, outer, form);
  expect(direction * (after.top - before.top)).toBeGreaterThan(0);
  for (const sample of [during, after]) {
    expect({ ...sample, top: before.top }).toEqual(before);
  }
  return { input, direction, point, before, during, after };
}

async function dismissUnsavedClose(page: Page) {
  const dialog = page.waitForEvent("dialog").then(async (prompt) => {
    const message = prompt.message();
    await prompt.dismiss();
    return message;
  });
  await page.getByRole("menuitem", { name: "Close", exact: true }).click();
  expect(await dialog).toContain("Closing it will discard the draft.");
}

function useChineseWorkflowLabels() {
  const key = "@paseo:app-settings";
  const settings = JSON.parse(localStorage.getItem(key) ?? "{}");
  localStorage.setItem(key, JSON.stringify({ ...settings, language: "zh-CN" }));
}

async function withOrchestrationPanel(
  page: Page,
  check: (
    fixture: Pick<SeededWorkspace, "repoPath" | "client" | "workspaceId"> & { agentId: string },
  ) => Promise<void>,
) {
  const workspace = await seedWorkspace({ repoPrefix: "orchestration-panel-" });
  const { client, workspaceId, repoPath } = workspace;
  const plugin = "agent-orchestration";
  const prior = await client.getDaemonConfig();
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(
      path.resolve(__dirname, "../../../../plugins/agent-orchestration"),
    );
    const agent = await client.createAgent({
      provider: "mock",
      model: "ten-sentences",
      cwd: repoPath,
      workspaceId,
    });
    await page.setViewportSize(WIDE_VIEWPORT);
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, [plugin]);
    await page.goto(buildAgentRoute(workspaceId, agent.id));
    await expectCommandAvailable(page, "Open orchestration");
    await check({ repoPath, client, workspaceId, agentId: agent.id });
  } finally {
    await client.removePlugin(plugin).catch(() => undefined);
    await client.patchDaemonConfig({ pluginsEnabled: prior.config.pluginsEnabled ?? false });
    await workspace.cleanup();
  }
}

async function swipeFittedCanvas(page: Page, testInfo: TestInfo, entry: string) {
  const canvas = page.getByTestId("workflow-canvas");
  for (const input of ["wheel", "touch"]) {
    const monitor = await canvas.evaluateHandle((element) => {
      element.scrollIntoView({ block: "center", behavior: "instant" });
      const ancestors: HTMLElement[] = [];
      for (let parent = element.parentElement; parent; parent = parent.parentElement)
        ancestors.push(parent);
      const panel = ancestors.find(
        (parent) =>
          getComputedStyle(parent).overflowY === "auto" &&
          parent.scrollHeight > parent.clientHeight,
      );
      if (!panel) throw new Error("The workflow panel has no scrollable ancestor");
      const card = element.querySelector('[id^="workflow-card:"]');
      if (!card) throw new Error("The fitted canvas has no reference card");
      const background = Array.from(document.querySelectorAll("*")).filter(
        (candidate) =>
          !element.contains(candidate) &&
          !ancestors.some((parent) => parent === candidate) &&
          (candidate.scrollHeight > candidate.clientHeight ||
            candidate.scrollWidth > candidate.clientWidth) &&
          /^(auto|scroll)$/.test(getComputedStyle(candidate).overflow),
      );
      const read = () => {
        const view = element.getBoundingClientRect();
        const rect = card.getBoundingClientRect();
        return {
          top: panel.scrollTop,
          left: panel.scrollLeft,
          card: [rect.x - view.x, rect.y - view.y],
          background: [...ancestors.filter((parent) => parent !== panel), ...background].map(
            (parent) => [parent.scrollLeft, parent.scrollTop],
          ),
          window: [window.scrollX, window.scrollY],
        };
      };
      const box = element.getBoundingClientRect();
      const x = box.left + 24;
      const y = box.bottom - 32;
      const target = document.elementFromPoint(x, y);
      if (!element.contains(target) || target?.closest('[id^="workflow-card:"]'))
        throw new Error("Gesture missed the workflow canvas background");
      const initial = read();
      const frames = [initial];
      let frame = requestAnimationFrame(function sample() {
        frames.push(read());
        frame = requestAnimationFrame(sample);
      });
      return { x, y, initial, read, frames, stop: () => cancelAnimationFrame(frame) };
    });
    try {
      const start = await monitor.evaluate(({ x, y, initial }) => ({ x, y, initial }));
      if (input === "wheel") {
        await page.mouse.move(start.x, start.y);
        await page.mouse.wheel(0, 144);
      } else {
        await dragWithTouch(page, start.x, start.y, start.x, start.y - 144);
      }
      await expect
        .poll(() => monitor.evaluate(({ read }) => read().top))
        .toBeGreaterThan(start.initial.top + 40);
      const frames = await monitor.evaluate(async ({ frames: samples, stop }) => {
        let stable = 0;
        let previous = samples.at(-1)?.top;
        while (stable < 12) {
          await new Promise(requestAnimationFrame);
          const top = samples.at(-1)?.top;
          stable = top === previous ? stable + 1 : 0;
          previous = top;
        }
        stop();
        return samples;
      });
      await testInfo.attach(`${entry}-compact-${input}`, {
        body: JSON.stringify({ start, frames }),
        contentType: "application/json",
      });
      for (const { top, card, ...positions } of frames) {
        // Subtracting two DOMRects introduces floating-point noise as the page scrolls.
        expect(
          Math.hypot(card[0]! - start.initial.card[0]!, card[1]! - start.initial.card[1]!),
        ).toBeLessThan(0.01);
        expect(positions).toEqual({
          left: start.initial.left,
          background: start.initial.background,
          window: start.initial.window,
        });
        expect(top).toBeGreaterThanOrEqual(start.initial.top);
      }
      await capture(page, testInfo, `${entry}-compact-${input}`);
    } finally {
      await monitor.evaluate(({ stop }) => stop());
      await monitor.dispose();
    }
  }
}

async function dragWithTouch(
  page: Page,
  x: number,
  y: number,
  endX: number,
  endY: number,
  cancel?: () => Promise<void>,
) {
  const input = await page.context().newCDPSession(page);
  try {
    await input.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    for (let step = 1; step <= 8; step++) {
      await input.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: x + ((endX - x) * step) / 8, y: y + ((endY - y) * step) / 8 }],
      });
    }
    await cancel?.();
    await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await input.detach();
  }
}

async function verifyWideCanvasGestures(page: Page, testInfo: TestInfo) {
  const canvas = page.getByTestId("workflow-canvas");
  const startNode = page.getByRole("button", { name: "Create shared directory" });
  const fit = page.getByRole("button", { name: "Fit", exact: true });
  await fit.click();
  const snapshot = () =>
    canvas.evaluate((element) => {
      const card = element.querySelector('[id^="workflow-card:"]');
      if (!card) throw new Error("The canvas has no reference card");
      const outer = [[window.scrollX, window.scrollY]];
      for (let parent = element.parentElement; parent; parent = parent.parentElement)
        outer.push([parent.scrollLeft, parent.scrollTop]);
      return { cardY: card.getBoundingClientRect().y - element.getBoundingClientRect().y, outer };
    });
  const startNodeY = async () => (await startNode.boundingBox())!.y;
  const startY = await startNodeY();
  const box = (await canvas.boundingBox())!;
  const x = box.x + 24;
  const y = box.y + 260;
  await canvas.evaluate(
    (element, point) => {
      const hit = document.elementFromPoint(point.x, point.y);
      if (
        !element.contains(hit) ||
        hit?.closest('[id^="workflow-card:"], [id^="workflow-branch:"]')
      )
        throw new Error("Gesture missed the wide canvas background");
    },
    { x, y },
  );
  const initial = await snapshot();
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 140, { steps: 8 });
  const pressed = await snapshot();
  expect(pressed.cardY).toBeLessThan(initial.cardY);
  expect(pressed.outer).toEqual(initial.outer);
  await page.mouse.up();
  expect((await snapshot()).outer).toEqual(initial.outer);
  await fit.click();
  await expect.poll(startNodeY).toBe(startY);
  await dragWithTouch(page, x, y, x, y - 140, async () => {
    const during = await snapshot();
    expect(during.cardY).toBeLessThan(initial.cardY);
    expect(during.outer).toEqual(initial.outer);
  });
  await expect.poll(startNodeY).toBeLessThan(startY);
  expect((await snapshot()).outer).toEqual(initial.outer);
  await fit.click();
  await expect.poll(startNodeY).toBe(startY);
  // Chromium reports a pressed trackpad drag as a primary mouse pointer.
  const input = await page.context().newCDPSession(page);
  try {
    await input.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await input.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y: y - 140,
      buttons: 1,
    });
    await input.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y: y - 140,
      button: "left",
      clickCount: 1,
    });
  } finally {
    await input.detach();
  }
  await expect.poll(startNodeY).toBeLessThan(startY);
  await fit.click();
  await expect.poll(startNodeY).toBe(startY);
  const scroller = await canvas.evaluateHandle((element) => {
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (
        getComputedStyle(parent).overflowY === "auto" &&
        parent.scrollHeight > parent.clientHeight
      )
        return parent;
    }
    throw new Error("The wide workflow panel has no scrollable ancestor");
  });
  const scrollerIndex = await canvas.evaluate((element) => {
    let index = 0;
    for (let parent = element.parentElement; parent; parent = parent.parentElement, index += 1) {
      if (
        getComputedStyle(parent).overflowY === "auto" &&
        parent.scrollHeight > parent.clientHeight
      )
        return index;
    }
    return -1;
  });
  expect(scrollerIndex).toBeGreaterThanOrEqual(0);
  interface WheelSnapshot {
    relative: { x: number; y: number };
    page: [number, number];
    ancestors: { left: number; top: number }[];
    hit: {
      inside: boolean;
      blank: boolean;
      tag: string | null;
      testId: string | null;
      ariaLabel: string | null;
      point: { x: number; y: number };
    };
    viewport: { width: number; height: number };
  }
  const wheelSnapshot = (point: { x: number; y: number }): Promise<WheelSnapshot> =>
    canvas.evaluate((element, coords) => {
      const card = element.querySelector('[id^="workflow-card:"]');
      if (!card) throw new Error("The canvas has no reference card");
      const canvasBounds = element.getBoundingClientRect();
      const cardBounds = card.getBoundingClientRect();
      // Scrolling changes the floating-point precision of viewport coordinates.
      // Compare the card's local position before the viewport translation.
      const layer = card.parentElement;
      if (!layer || layer.parentElement !== element) throw new Error("Missing graph layer");
      const graph = getComputedStyle(layer);
      const nodeStyle = getComputedStyle(card);
      const matrix = new DOMMatrixReadOnly(graph.transform);
      const local = matrix.transformPoint({
        x: parseFloat(nodeStyle.left),
        y: parseFloat(nodeStyle.top),
      });
      const relative = {
        x: element.clientLeft + parseFloat(graph.left) + local.x,
        y: element.clientTop + parseFloat(graph.top) + local.y,
      };
      if (
        !(Math.abs(relative.x - (cardBounds.x - canvasBounds.x)) < 0.05) ||
        !(Math.abs(relative.y - (cardBounds.y - canvasBounds.y)) < 0.05)
      )
        throw new Error("Graph coordinates disagree with rendered card");
      const hit = document.elementFromPoint(coords.x, coords.y);
      const hitElement = hit instanceof HTMLElement ? hit : null;
      const testIdHost = hitElement?.closest("[data-testid]") as HTMLElement | null;
      const ancestors: { left: number; top: number }[] = [];
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        ancestors.push({ left: parent.scrollLeft, top: parent.scrollTop });
      }
      return {
        relative,
        page: [window.scrollX, window.scrollY],
        ancestors,
        hit: {
          inside: Boolean(hit && element.contains(hit)),
          blank: Boolean(
            hit &&
            element.contains(hit) &&
            !hit.closest('[id^="workflow-card:"], [id^="workflow-branch:"]'),
          ),
          tag: hit?.tagName ?? null,
          testId: testIdHost?.getAttribute("data-testid") ?? null,
          ariaLabel: hitElement?.getAttribute("aria-label") ?? null,
          point: coords,
        },
        viewport: { width: window.innerWidth, height: window.innerHeight },
      };
    }, point);
  const expectWheelOuterStable = (before: WheelSnapshot, after: WheelSnapshot) => {
    expect(after.page).toEqual(before.page);
    expect(after.ancestors.length).toBe(before.ancestors.length);
    for (let index = 0; index < before.ancestors.length; index += 1) {
      if (index === scrollerIndex) continue;
      expect(after.ancestors[index]).toEqual(before.ancestors[index]);
    }
    expect(after.ancestors[scrollerIndex]).toEqual(before.ancestors[scrollerIndex]);
    expect(after.viewport).toEqual(before.viewport);
  };
  const wheelEvidence: Record<string, unknown>[] = [];
  try {
    for (const horizontalDelta of [0, 25]) {
      await scroller.evaluate((element) => {
        element.scrollTop = 0;
      });
      await fit.click();
      const surface = (await canvas.boundingBox())!;
      // Keep the same screen point on the visible graph after the full 200px handoff.
      const clip = await scroller.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return { top: bounds.top, bottom: bounds.bottom };
      });
      const top = Math.max(surface.y, clip.top);
      const bottom = Math.min(surface.y + surface.height - 200, clip.bottom);
      expect(bottom - top).toBeGreaterThan(0);
      const wheelPoint = { x: surface.x + 30, y: (top + bottom) / 2 };
      await page.mouse.move(wheelPoint.x, wheelPoint.y);
      const before = await startNodeY();
      const outer = await scroller.evaluate((element) => element.scrollTop);
      const initialWheel = await wheelSnapshot(wheelPoint);
      expect(initialWheel.hit.inside).toBe(true);
      expect(initialWheel.hit.blank).toBe(true);
      expect(typeof initialWheel.relative.x).toBe("number");
      expect(typeof initialWheel.relative.y).toBe("number");
      await page.mouse.wheel(horizontalDelta, 120);
      await expect.poll(startNodeY).toBeLessThan(before);
      await expect
        .poll(async () => (await wheelSnapshot(wheelPoint)).relative.y)
        .toBeLessThan(initialWheel.relative.y);
      if (horizontalDelta > 0) {
        await expect
          .poll(async () => (await wheelSnapshot(wheelPoint)).relative.x)
          .toBeLessThan(initialWheel.relative.x);
      }
      const panned = await wheelSnapshot(wheelPoint);
      expect(panned.relative.y).toBeLessThan(initialWheel.relative.y);
      if (horizontalDelta > 0) expect(panned.relative.x).toBeLessThan(initialWheel.relative.x);
      expectWheelOuterStable(initialWheel, panned);
      expect(await scroller.evaluate((element) => element.scrollTop)).toBe(outer);
      await page.mouse.wheel(horizontalDelta ? 2000 : 0, 2000);
      await expect.poll(startNodeY).toBeLessThan(before - 120);
      expect(await scroller.evaluate((element) => element.scrollTop)).toBe(outer);
      const atEdge = await wheelSnapshot(wheelPoint);
      expect(atEdge.relative.y).toBeLessThan(panned.relative.y);
      if (horizontalDelta > 0) expect(atEdge.relative.x).toBeLessThan(panned.relative.x);
      expectWheelOuterStable(initialWheel, atEdge);
      await page.mouse.wheel(horizontalDelta, 200);
      await expect
        .poll(() => scroller.evaluate((element) => element.scrollTop))
        .toBeGreaterThan(outer);
      const afterEdge = await wheelSnapshot(wheelPoint);
      expect(afterEdge.relative).toEqual(atEdge.relative);
      expect(afterEdge.hit.inside).toBe(true);
      expect(afterEdge.hit.blank).toBe(true);
      expect(afterEdge.page).toEqual(initialWheel.page);
      expect(afterEdge.viewport).toEqual(initialWheel.viewport);
      expect(afterEdge.ancestors.length).toBe(initialWheel.ancestors.length);
      for (let index = 0; index < initialWheel.ancestors.length; index += 1) {
        if (index === scrollerIndex) continue;
        expect(afterEdge.ancestors[index]).toEqual(initialWheel.ancestors[index]);
      }
      const scrolledAncestor = afterEdge.ancestors[scrollerIndex];
      expect(scrolledAncestor.top).toBeGreaterThan(initialWheel.ancestors[scrollerIndex].top);
      wheelEvidence.push({
        horizontalDelta,
        verticalDelta: 120,
        edgeHorizontalDelta: horizontalDelta ? 2000 : 0,
        edgeVerticalDelta: 2000,
        continuedHorizontalDelta: horizontalDelta,
        continuedVerticalDelta: 200,
        hit: initialWheel.hit,
        scrollerIndex,
        initial: initialWheel,
        panned,
        atEdge,
        afterEdge,
      });
    }
    await testInfo.attach("workflow-canvas-wide-wheel", {
      body: JSON.stringify(wheelEvidence),
      contentType: "application/json",
    });
  } finally {
    await scroller.dispose();
  }
  await fit.click();
  await canvas.scrollIntoViewIfNeeded();
  const zoomBox = (await canvas.boundingBox())!;
  const zoomX = zoomBox.x + 40;
  const zoomY = zoomBox.y + 160;
  const widthBeforeZoom = (await startNode.boundingBox())!.width;
  const touch = await page.context().newCDPSession(page);
  try {
    await touch.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: zoomX,
      y: zoomY,
      deltaX: 0,
      deltaY: -120,
      modifiers: 2,
    });
    await expect
      .poll(async () => (await startNode.boundingBox())!.width)
      .toBeGreaterThan(widthBeforeZoom);
    await fit.click();
    await canvas.scrollIntoViewIfNeeded();
    const pinchBox = (await canvas.boundingBox())!;
    const pinchX = pinchBox.x + 40;
    const pinchY = pinchBox.y + 160;
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [
        { x: pinchX, y: pinchY, id: 1 },
        { x: pinchX + 25, y: pinchY, id: 2 },
      ],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [
        { x: pinchX, y: pinchY, id: 1 },
        { x: pinchX + 80, y: pinchY, id: 2 },
      ],
    });
    await expect
      .poll(async () => (await startNode.boundingBox())!.width)
      .toBeGreaterThan(widthBeforeZoom);
    await touch.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
  } finally {
    await touch.detach();
  }
  await fit.click();
  const firstNode = page.getByRole("button", { name: "Confirm code" });
  const secondNode = page.getByRole("button", { name: "Check answer", exact: true });
  await firstNode.click();
  const selectedName = page.getByLabel("Name", { exact: true });
  await expect(selectedName).toHaveValue("Confirm code");
  const firstBox = (await firstNode.boundingBox())!;
  const secondBox = (await secondNode.boundingBox())!;
  const cardX = firstBox.x + firstBox.width / 2;
  await dragWithTouch(page, cardX, firstBox.y + 20, cardX, secondBox.y + 20, async () => {
    await expect(canvas.locator('[id="workflow-card:prompt"]')).toHaveCSS("pointer-events", "none");
    await page.keyboard.press("Escape");
  });
  await expect(selectedName).toHaveValue("Confirm code");
  await expect(canvas.locator('[id="workflow-card:prompt"]')).toHaveCSS("translate", "none");
  expect((await firstNode.boundingBox())!.y).toBe(firstBox.y);
  expect((await secondNode.boundingBox())!.y).toBe(secondBox.y);
}

function decisionStatusOf(decisions: { id: string; status: string }[], id: string) {
  return decisions.find((item) => item.id === id)?.status;
}

async function findBunnyWorkspace(client: SeededWorkspace["client"], title: string) {
  const { entries } = await client.fetchWorkspaces();
  return entries.find((item) => "title" in item && item.title === title);
}

function bunnyWorkspaceRequests(gate: Awaited<ReturnType<typeof installDaemonWebSocketGate>>) {
  return gate
    .getClientRequests("plugin.rpc.invoke.request")
    .filter((request) => "method" in request && request.method === createBunnyWorkspace.name)
    .map((request) =>
      createBunnyWorkspace.input.parse("input" in request ? request.input : undefined),
    );
}

test("Bunny rejects test homes inside a checkout even through a symlink", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bunny-isolation-"));
  try {
    const checkout = path.join(root, "checkout");
    await mkdir(checkout);
    await writeFile(path.join(checkout, ".git"), "gitdir: ../metadata");
    const link = path.join(root, "alias");
    await symlink(checkout, link, "junction");
    for (const dir of [checkout, link]) {
      expect(() => assertOutsideGitCheckout(path.join(dir, ".dev", "worker-0"))).toThrow(
        /outside Git/,
      );
    }
    assertOutsideGitCheckout(path.join(root, "safe", "worker-0"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function cleanBunnyWorkspace(
  client: SeededWorkspace["client"],
  title: string,
  kind: "directory" | "worktree",
  beforeArchive?: (directory: string) => Promise<void>,
) {
  const created = await findBunnyWorkspace(client, title);
  if (!created) return;
  const home = process.env.E2E_PASEO_HOME;
  if (!home) throw new Error("Missing E2E worker home");
  const directory = created.workspaceDirectory;
  const base = kind === "directory" ? home + "-bunny-workspaces" : path.join(home, "worktrees");
  assertOutsideGitCheckout(base);
  const relative = path.relative(await realpath(base), await realpath(directory)).split(path.sep);
  expect((await lstat(directory)).isDirectory()).toBe(true);
  expect((await lstat(base)).isDirectory()).toBe(true);
  if (kind === "directory") {
    assertOutsideGitCheckout(directory);
    expect(relative).toEqual([expect.stringMatching(/^workspace-[a-f0-9]{24}$/)]);
  } else {
    expect(relative).toHaveLength(2);
    expect(relative[0]).not.toBe("..");
    expect(path.isAbsolute(relative.join(path.sep))).toBe(false);
    expect((await lstat(path.join(directory, ".git"))).isFile()).toBe(true);
  }
  await beforeArchive?.(directory);
  const result = await client.archiveWorkspace(created.id);
  expect(result.error).toBeNull();
  if (kind === "directory") {
    await rmdir(directory);
    await rmdir(base).catch(() => undefined);
  }
}

async function clearBunnyWorkflowFixtures(expected: string, checkout: string) {
  expect(await realpath(checkout)).toBe(expected);
  for (const file of ["fixture.py", "executed.txt", "finish-workflow", "neighbor.py"]) {
    await rm(path.join(expected, file), { force: true });
  }
}

async function checkBunnyWorker(
  client: SeededWorkspace["client"],
  agentId: string,
  workspaceId: string,
  target: { id: string; workspaceDirectory: string },
) {
  const { entries } = await client.fetchAgents({ scope: "active" });
  const worker = entries.find(({ agent }) => agent.workspaceId === target.id)?.agent;
  if (!worker) throw new Error("Expected an assignment in the new Bunny workspace");
  expect(worker.cwd).toBe(target.workspaceDirectory);
  expect(entries.find(({ agent }) => agent.id === agentId)?.agent.workspaceId).toBe(workspaceId);
  await client.cancelAgent(worker.id);
}

interface DeleteHost {
  paseoHome: string;
  port: number;
  getPid(): number | undefined;
  close(): Promise<void>;
}

async function recordDeleteCleanup(
  testInfo: TestInfo,
  host: DeleteHost,
  workspace: SeededWorkspace,
  neighbor: SeededWorkspace | undefined,
  expectedPluginsEnabled: boolean,
) {
  const restoredConfig = JSON.parse(
    await readFile(path.join(host.paseoHome, "config.json"), "utf8"),
  );
  const auditClient = await connectSeedClient({ port: host.port, projectOwnership: "host" });
  try {
    const active = await auditClient.fetchWorkspaces();
    const archived = await auditClient.listArchivedWorkspaces({
      limit: 100,
      includeBackground: true,
    });
    const projects = await auditClient.listProjects();
    const checkoutPaths = [
      ...new Set(
        [
          workspace.repoPath,
          workspace.workspaceDirectory,
          neighbor?.repoPath,
          neighbor?.workspaceDirectory,
        ].filter((value): value is string => Boolean(value)),
      ),
    ];
    const checkoutExists: Record<string, boolean> = {};
    for (const checkout of checkoutPaths) {
      checkoutExists[checkout] = await lstat(checkout)
        .then(() => true)
        .catch(() => false);
    }
    const cleanupEvidence = {
      home: host.paseoHome,
      port: host.port,
      target: {
        workspaceId: workspace.workspaceId,
        projectId: workspace.projectId,
        repoPath: workspace.repoPath,
        workspaceDirectory: workspace.workspaceDirectory,
      },
      neighbor: neighbor
        ? {
            workspaceId: neighbor.workspaceId,
            projectId: neighbor.projectId,
            repoPath: neighbor.repoPath,
            workspaceDirectory: neighbor.workspaceDirectory,
          }
        : null,
      restoredConfig,
      expectedPluginsEnabled,
      bunnyPluginSettingsPresent: await lstat(path.join(host.paseoHome, "plugin-settings", "bunny"))
        .then(() => true)
        .catch(() => false),
      activeWorkspaces: active.entries.map(({ id, projectId }) => ({ id, projectId })),
      archivedWorkspaces: archived.workspaces,
      projects: projects.projects.map(({ projectId }) => projectId),
      checkouts: checkoutExists,
    };
    await testInfo.attach("bunny-delete-cleanup", {
      body: JSON.stringify(cleanupEvidence),
      contentType: "application/json",
    });
  } finally {
    await auditClient.close();
  }
}

async function closeDeleteHostAndRecordRelease(
  testInfo: TestInfo,
  host: DeleteHost,
  restartedHost: { home: string; port: number; oldPid: number; pid: number } | null,
) {
  const secondary = restartedHost ?? {
    home: host.paseoHome,
    port: host.port,
    oldPid: host.getPid() ?? 0,
    pid: host.getPid() ?? 0,
  };
  const primaryPort = Number(process.env.E2E_DAEMON_PORT);
  const primaryHome = process.env.E2E_PASEO_HOME;
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const listeners = (port: number) => {
    try {
      return execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], {
        encoding: "utf8",
      })
        .split("\n")
        .filter((line) => line.startsWith("p"))
        .map((line) => Number(line.slice(1)));
    } catch {
      return [];
    }
  };
  const primaryListenersBefore = Number.isInteger(primaryPort) ? listeners(primaryPort) : [];
  await host.close();
  const homeExistsAfterClose = await lstat(secondary.home)
    .then(() => true)
    .catch(() => false);
  await testInfo.attach("bunny-delete-released", {
    body: JSON.stringify({
      secondary: {
        home: secondary.home,
        port: secondary.port,
        oldPid: secondary.oldPid,
        restartedPid: secondary.pid,
        oldPidAlive: isAlive(secondary.oldPid),
        restartedPidAlive: isAlive(secondary.pid),
        portListenersAfterClose: listeners(secondary.port),
        homeExistsAfterClose,
      },
      primary: {
        home: primaryHome,
        port: primaryPort,
        listenersBeforeSecondaryClose: primaryListenersBefore,
        listenersAfterSecondaryClose: Number.isInteger(primaryPort) ? listeners(primaryPort) : [],
        note: "primary worker daemon is fixture-owned until test teardown; external post-run receipt verifies final port/process release",
      },
    }),
    contentType: "application/json",
  });
}

async function withBunnyPanel(
  page: Page,
  run: (
    input: Pick<SeededWorkspace, "client" | "workspaceId" | "workspaceDirectory"> & {
      agentId: string;
      spaceId: string;
    },
  ) => Promise<void>,
  open?: (
    page: Page,
    input: Pick<SeededWorkspace, "client" | "workspaceId" | "workspaceDirectory"> & {
      agentId: string;
      spaceId: string;
    },
  ) => Promise<void>,
) {
  const workspace = await seedWorkspace({ repoPrefix: "bunny-panel-" });
  const { client, workspaceId, repoPath } = workspace;
  const prior = await client.getDaemonConfig();
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    const plugin = await client.installDirectoryPlugin(
      path.resolve(__dirname, "../../../../plugins/bunny"),
    );
    expect(plugin).toMatchObject({ id: "bunny", status: "running" });
    const agent = await client.createAgent({
      provider: "mock",
      model: "ten-second-stream",
      cwd: repoPath,
      workspaceId,
    });
    const space = createSpace.output.parse(
      await client.invokePluginRpc("bunny", createSpace.name, {
        workspaceId,
        name: "Bunny Docs",
        goal: "Publish the guide",
      }),
    );
    await page.setViewportSize(WIDE_VIEWPORT);
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, ["bunny"]);
    await page.goto(buildAgentRoute(workspaceId, agent.id));
    const input = {
      client,
      workspaceId,
      workspaceDirectory: workspace.workspaceDirectory,
      agentId: agent.id,
      spaceId: space.id,
    };
    if (open) await open(page, input);
    else await runCommand(page, "Open Bunny");
    await run(input);
    // Disconnect the panel before uninstalling the plugin it subscribes to.
    await page.goto("about:blank");
  } finally {
    await client.removePlugin("bunny").catch(() => undefined);
    await client.patchDaemonConfig({ pluginsEnabled: prior.config.pluginsEnabled ?? false });
    await workspace.cleanup();
  }
}

const shanghaiDaemonTest = test.extend({
  e2eDaemonEnvironment: async ({ e2eDaemonEnvironment }, provide) => {
    await provide({ ...e2eDaemonEnvironment, TZ: "Asia/Shanghai" });
  },
});

const historicalWorkspaceTest = test.extend({
  e2eDaemonEnvironment: async ({ e2eDaemonEnvironment }, provide, workerInfo) => {
    const root = process.env.E2E_PASEO_HOME;
    if (!root) throw new Error("An isolated worker home is required for historical workspace data");
    assertOutsideGitCheckout(root);
    const home = path.join(root, `worker-${workerInfo.workerIndex}`);
    const cwd = path.join(home + "-bunny-workspaces", "workspace-" + "1".repeat(24));
    const projects = path.join(home, "projects");
    assertOutsideGitCheckout(cwd);
    const stamp = "2025-01-01T00:00:00.000Z";
    await mkdir(home);
    await mkdir(projects);
    await mkdir(cwd, { recursive: true });
    const projectId = "prj_0000000000000001";
    await writeFile(
      path.join(projects, "projects.json"),
      JSON.stringify([
        {
          projectId,
          rootPath: cwd,
          kind: "non_git",
          displayName: "Historical project",
          createdAt: stamp,
          updatedAt: stamp,
          archivedAt: null,
        },
      ]),
      { flag: "wx" },
    );
    await writeFile(
      path.join(projects, "workspaces.v2.json"),
      JSON.stringify([
        {
          workspaceId: "wks_0000000000000001",
          projectId,
          cwd,
          kind: "directory",
          displayName: "Historical workspace",
          createdAt: stamp,
          updatedAt: stamp,
          archivedAt: null,
        },
      ]),
      { flag: "wx" },
    );
    await provide(e2eDaemonEnvironment);
  },
});

interface GuardMark {
  type: string;
  time: number;
  view: string;
  top: number;
  overflowY: string;
  label?: string;
}

function startGuardMarks(scroller: BunnyScroller) {
  return scroller.evaluate((target) => {
    const store = window as unknown as {
      __bunnyGuardMarks?: GuardMark[];
      __bunnyGuardNotify?: () => void;
      __stopBunnyGuardMarks?: () => GuardMark[];
    };
    const marks: GuardMark[] = [];
    const activeView = () => {
      if (target.querySelector('[aria-label="查看任务详情 Date input task"]')) return "tasks";
      if (target.querySelector('[aria-label="Bunny Docs"]')) return "spaces";
      return "other";
    };
    const mark = (type: string, label?: string, topOverride?: number) => {
      const entry: GuardMark = {
        type,
        time: performance.now(),
        view: activeView(),
        top: topOverride ?? target.scrollTop,
        overflowY: getComputedStyle(target).overflowY,
      };
      if (label !== undefined) entry.label = label;
      marks.push(entry);
      store.__bunnyGuardNotify?.();
    };
    let lastView = activeView();
    mark("start");
    const observer = new MutationObserver(() => {
      const next = activeView();
      if (next !== lastView) {
        lastView = next;
        mark("view");
      }
    });
    observer.observe(target, { childList: true, subtree: true, attributes: true });
    let lastTop = target.scrollTop;
    const onScroll = () => {
      if (target.scrollTop !== lastTop) {
        lastTop = target.scrollTop;
        mark("scroll");
      }
    };
    target.addEventListener("scroll", onScroll, { passive: true });
    const onEvent = (event: Event) => {
      const node = event.target as HTMLElement | null;
      const hitButton = node?.closest?.('[role="button"]') as HTMLElement | null;
      const label = (hitButton?.getAttribute("aria-label") ?? hitButton?.textContent ?? "").trim();
      mark(event.type, label);
    };
    const eventTypes = ["touchstart", "mousedown", "click"];
    for (const type of eventTypes) document.addEventListener(type, onEvent, true);
    const scrollTopDescriptor =
      Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop") ??
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTop");
    const hadOwnScrollTop = Object.prototype.hasOwnProperty.call(target, "scrollTop");
    const ownScrollTop = hadOwnScrollTop
      ? Object.getOwnPropertyDescriptor(target, "scrollTop")
      : undefined;
    if (scrollTopDescriptor?.get && scrollTopDescriptor.set) {
      Object.defineProperty(target, "scrollTop", {
        configurable: true,
        get() {
          return scrollTopDescriptor.get?.call(target);
        },
        set(value: number) {
          mark("scrolltop-set", undefined, value);
          scrollTopDescriptor.set?.call(target, value);
        },
      });
    }
    const hadOwnScroll = Object.prototype.hasOwnProperty.call(target, "scroll");
    const ownScroll = (target as unknown as { scroll?: unknown }).scroll;
    const originalScroll = target.scroll.bind(target);
    (target as unknown as { scroll: typeof target.scroll }).scroll = ((
      ...args: Parameters<HTMLElement["scroll"]>
    ) => {
      const first = args[0];
      const top =
        typeof first === "object" && first !== null && "top" in first
          ? Number((first as ScrollToOptions).top ?? 0)
          : undefined;
      mark("scroll-call", undefined, top);
      return originalScroll(...args);
    }) as typeof target.scroll;
    store.__bunnyGuardMarks = marks;
    store.__stopBunnyGuardMarks = () => {
      observer.disconnect();
      target.removeEventListener("scroll", onScroll);
      for (const type of eventTypes) document.removeEventListener(type, onEvent, true);
      mark("stop");
      if (hadOwnScrollTop && ownScrollTop) {
        Object.defineProperty(target, "scrollTop", ownScrollTop);
      } else {
        delete (target as unknown as { scrollTop?: number }).scrollTop;
      }
      if (hadOwnScroll) {
        (target as unknown as { scroll?: unknown }).scroll = ownScroll;
      } else {
        delete (target as unknown as { scroll?: unknown }).scroll;
      }
      return marks;
    };
  });
}

function stopGuardMarks(scroller: BunnyScroller) {
  return scroller.evaluate(() => {
    const store = window as unknown as {
      __bunnyGuardMarks?: GuardMark[];
      __stopBunnyGuardMarks?: () => GuardMark[];
    };
    const result = store.__stopBunnyGuardMarks?.() ?? [];
    delete store.__bunnyGuardMarks;
    delete store.__stopBunnyGuardMarks;
    return result;
  }) as Promise<GuardMark[]>;
}

function readGuardWrite(target: HTMLElement, expected: { otherTab: string; otherValue: number }) {
  const store = window as unknown as { __bunnyGuardMarks?: GuardMark[] };
  const expectedView = expected.otherTab === "事项" ? "spaces" : "tasks";
  for (const mark of store.__bunnyGuardMarks ?? []) {
    if (mark.view !== expectedView) continue;
    if (Math.abs(mark.top - expected.otherValue) > 0.5) continue;
    if (mark.type === "scroll" || mark.type === "scroll-call" || mark.type === "scrolltop-set") {
      return true;
    }
  }
  return false;
}

function summarizeGuardWindow(marks: GuardMark[], otherTab: string, otherValue: number) {
  const otherView = otherTab === "事项" ? "spaces" : "tasks";
  const clicks = marks.filter((mark) => mark.type === "click" && mark.label !== undefined);
  const firstClick = clicks.find((mark) => mark.label === otherTab);
  const secondClick = firstClick
    ? clicks.find((mark) => mark.label !== otherTab && mark.time >= firstClick.time)
    : undefined;
  const inWindow = (mark: GuardMark) =>
    Boolean(
      firstClick && secondClick && mark.time >= firstClick.time && mark.time <= secondClick.time,
    );
  const viewBetween = marks.some(
    (mark) => mark.type === "view" && mark.view === otherView && inWindow(mark),
  );
  const isWrite = (mark: GuardMark) =>
    mark.view === otherView &&
    Math.abs(mark.top - otherValue) <= 0.5 &&
    (mark.type === "scroll" || mark.type === "scroll-call" || mark.type === "scrolltop-set") &&
    firstClick &&
    mark.time >= firstClick.time;
  const firstWrite = marks.find(isWrite);
  const firstScrollCall = marks.find((mark) => isWrite(mark) && mark.type === "scroll-call");
  const firstScrollTopSet = marks.find((mark) => isWrite(mark) && mark.type === "scrolltop-set");
  const firstWriteBeforeSwitch = Boolean(
    firstWrite && secondClick && firstWrite.time <= secondClick.time,
  );
  const guardHiddenAtSwitch = secondClick?.overflowY === "hidden";
  return {
    hitGuardWindow: Boolean(
      firstClick && secondClick && viewBetween && firstWriteBeforeSwitch && guardHiddenAtSwitch,
    ),
    timeline: {
      firstClick: firstClick?.time,
      secondClick: secondClick?.time,
      firstWrite: firstWrite?.time,
      firstWriteType: firstWrite?.type,
      firstScrollCall: firstScrollCall?.time,
      firstScrollTopSet: firstScrollTopSet?.time,
      viewBetween,
      firstWriteBeforeSwitch,
      guardHiddenAtSwitch,
      overflowAtSwitch: secondClick?.overflowY,
    },
  };
}

function bunnyInputButton(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function activateBunnyInput(
  session: CDPSession,
  input: "touchscreen" | "trackpad",
  control: ReturnType<Page["getByRole"]>,
) {
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: input === "touchscreen" });
  if (input === "touchscreen") {
    await control.scrollIntoViewIfNeeded();
    expect(
      await control.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return element.contains(
          document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2),
        );
      }),
    ).toBe(true);
    await tapBunnyControl(session, control);
  } else {
    await control.click();
  }
}

async function confirmBunnyInputHost(page: Page, testInfo: TestInfo) {
  const home = process.env.E2E_PASEO_HOME;
  const root = process.env.CASE_ROOT;
  const port = Number(process.env.E2E_DAEMON_PORT);
  if (!home || !root || !Number.isInteger(port) || port <= 1024 || port === 6767) {
    throw new Error("Expected an isolated Bunny input host");
  }
  assertOutsideGitCheckout(home);
  expect(await realpath(home)).toBe(home);
  expect(path.dirname(home)).toBe(path.join(root, "home"));
  const config = JSON.parse(
    await readFile(path.join(home, "config.json"), "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "{}";
    }),
  );
  expect(config.plugins?.bunny).toBeUndefined();
  expect(config.plugins?.["agent-orchestration"]).toBeUndefined();
  const { execFileSync: readListeners } = await import("node:child_process");
  const listeners = readListeners("lsof", ["-nP", "-iTCP:" + port, "-sTCP:LISTEN", "-Fp"], {
    encoding: "utf8",
  });
  const pids = [...new Set(listeners.match(/^p[0-9]+$/gm))];
  expect(pids).toHaveLength(1);
  const pid = Number(pids[0].slice(1));
  const endpoint = "127.0.0.1:" + port;
  const credential = await readFile(path.join(home, "local-credential"), "utf8");
  const status = await fetch("http://" + endpoint + "/api/status", {
    headers: { authorization: "Bearer " + credential.trim() },
  });
  expect(status.ok).toBe(true);
  expect(await status.json()).toMatchObject({ serverId: process.env.E2E_SERVER_ID });
  const targets = new Set<string>();
  page.on("websocket", (socket) => {
    const url = new URL(socket.url());
    if (url.pathname === "/ws") targets.add(url.host);
  });
  return async () => {
    await testInfo.attach("bunny-input-isolation", {
      body: JSON.stringify({ home, pid, port, targets: [...targets] }),
      contentType: "application/json",
    });
    expect([...targets].map((target) => target.replace(/^localhost:/, "127.0.0.1:"))).toEqual([
      endpoint,
    ]);
  };
}

const bunnyInputViewports = [COMPACT_VIEWPORT, WIDE_VIEWPORT];
const bunnyInputs = ["touchscreen", "trackpad"] as const;

test("Bunny input delta date groups", async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  const earlier = "2025-01-10";
  const later = "2025-01-11";
  let fixtureWorkspace: string | undefined;
  let fixtureSpaceLimit: number | null = null;
  let fixtureTaskLimit: number | null = null;
  let fixtureWorkspaceEvents = 0;
  function seed(workspace: FleetWorkspace): FleetWorkspace {
    const matter = workspace.spaces.find((item) => item.name === "Bunny Docs");
    const task = workspace.assignments.find((item) => item.title === "Date input task");
    if (workspace.id !== fixtureWorkspace || !matter || !task) return workspace;
    const spaces = [later, earlier].flatMap((day) =>
      Array.from({ length: 8 }, (_, index) => ({
        ...matter,
        createdAt: day + "T12:00:00.000Z",
        id: day === later && index === 0 ? matter.id : "matter-" + day + "-" + index,
        name: day === later && index === 0 ? matter.name : "Matter " + day + " " + index,
        context:
          day === later && index === 0
            ? "Selected seeded matter " + matter.id
            : "Seeded matter " + day + " " + index,
        longTaskId: day === later ? task.id : "assignment-" + earlier + "-0",
      })),
    );
    const assignments = [later, earlier].flatMap((day) =>
      Array.from({ length: 8 }, (_, index) => ({
        ...task,
        createdAt: day + "T12:00:00.000Z",
        id: day === later && index === 0 ? task.id : "assignment-" + day + "-" + index,
        title: day === later && index === 0 ? task.title : "Assignment " + day + " " + index,
      })),
    );
    return {
      ...workspace,
      spaces: fixtureSpaceLimit === null ? spaces : spaces.slice(0, fixtureSpaceLimit),
      assignments: fixtureTaskLimit === null ? assignments : assignments.slice(0, fixtureTaskLimit),
    };
  }
  function routeSocket(socket: WebSocketRoute) {
    const server = socket.connectToServer();
    const assemble = createWsFrameAssembler();
    function receive(raw: string | Buffer) {
      const frame = assemble(raw);
      if (!frame) return;
      const envelope = frame.text ? JSON.parse(frame.text) : undefined;
      const message = envelope?.message ?? envelope;
      const event: BunnyEvent | undefined =
        message?.type === "plugin.rpc.event" ? message.payload.event : undefined;
      if (event?.type === "snapshot") {
        fixtureWorkspaceEvents += 1;
        message.payload.event = { ...event, workspaces: event.workspaces.map(seed) };
      } else if (event?.type === "workspace") {
        fixtureWorkspaceEvents += 1;
        message.payload.event = { ...event, workspace: seed(event.workspace) };
      } else {
        sendWsFrames(socket, frame.frames);
        return;
      }
      socket.send(JSON.stringify(envelope));
    }
    server.onMessage(receive);
  }
  await page.routeWebSocket(daemonWsRoutePattern(), routeSocket);
  const confirmClient = await confirmBunnyInputHost(page, testInfo);
  await withBunnyPanel(page, async ({ client, workspaceId, spaceId, agentId }) => {
    await confirmClient();
    fixtureWorkspace = workspaceId;
    const task = createAssignment.output.parse(
      await client.invokePluginRpc("bunny", createAssignment.name, {
        workspaceId,
        spaceId,
        agentId,
        title: "Date input task",
        brief: "Emit a synthetic turn failure",
      }),
    );
    const selectedMarker = "Selected seeded matter " + spaceId;
    const session = await page.context().newCDPSession(page);
    try {
      await session.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
      const button = (name: string) => bunnyInputButton(page, name);
      const dateHeader = (date: string, expanded: boolean) =>
        button((expanded ? "▾ " : "▸ ") + date + " · 8");
      const topBar = page.getByRole("textbox", { name: "搜索工作区" });
      const panel = page.getByTestId("plugin-panel-safe-area");
      async function readSelected(tab: string) {
        const heading = panel.getByRole("heading", { name: "Bunny Docs", exact: true });
        await expect(heading).toBeVisible();
        const observed = ((await heading.textContent()) ?? "").trim();
        expect(observed).toBe("Bunny Docs");
        await expect(panel.getByRole("heading", { name: "事项概览", exact: true })).toHaveCount(0);
        if (tab === "事项") {
          await expect(panel.getByText(selectedMarker, { exact: true })).toBeVisible();
        } else {
          const clear = panel.getByRole("button", { name: "全部事项", exact: true });
          await expect(clear).toContainText("Bunny Docs");
          await expect(page.getByText(/派到「Bunny Docs」/)).toHaveCount(1);
        }
        return observed;
      }
      async function readSelectionEvidence(tab: string) {
        const heading = panel.getByRole("heading", { name: "Bunny Docs", exact: true });
        const observedName = ((await heading.textContent()) ?? "").trim();
        const clear = panel.getByRole("button", { name: "全部事项", exact: true });
        const clearLabel = (await clear.count())
          ? ((await clear.textContent()) ?? "").trim()
          : null;
        const contextVisible =
          tab === "事项"
            ? await panel.getByText(selectedMarker, { exact: true }).isVisible()
            : false;
        return { seededId: spaceId, observedName, clearLabel, contextVisible };
      }
      const entryFor = (tab: string) =>
        tab === "事项" ? button("Bunny Docs") : button("查看任务详情 Date input task");
      async function expandDates() {
        for (const date of [later, earlier]) {
          if (await dateHeader(date, false).isVisible()) await dateHeader(date, false).click();
        }
        await expect(dateHeader(later, true)).toBeVisible();
        await expect(dateHeader(earlier, true)).toBeVisible();
      }
      const viewKey = (tab: string) => (tab === "事项" ? "spaces" : "tasks");
      async function startScrollSampler(scroller: Awaited<ReturnType<typeof bunnyScroller>>) {
        await scroller.evaluate((target) => {
          const view = target.ownerDocument.defaultView;
          if (!view) throw new Error("Missing window for scroll sampling");
          const read = () => {
            const rect = target.getBoundingClientRect();
            const style = view.getComputedStyle(target);
            const ancestors: [number, number][] = [];
            for (let node = target.parentElement; node; node = node.parentElement) {
              ancestors.push([node.scrollLeft, node.scrollTop]);
            }
            let active = "other";
            if (target.querySelector('[aria-label="Bunny Docs"]')) active = "spaces";
            else if (target.querySelector('[aria-label="查看任务详情 Date input task"]'))
              active = "tasks";
            return {
              time: view.performance.now(),
              top: target.scrollTop,
              left: target.scrollLeft,
              active,
              ancestors,
              page: [view.scrollX, view.scrollY] as [number, number],
              rect: [rect.x, rect.y] as [number, number],
              visible:
                rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== "hidden" &&
                style.display !== "none",
              overflowY: style.overflowY,
              scrollHeight: target.scrollHeight,
              clientHeight: target.clientHeight,
              maxScroll: Math.max(0, target.scrollHeight - target.clientHeight),
            };
          };
          const samples: ReturnType<typeof read>[] = [];
          let running = true;
          const tick = () => {
            if (!running) return;
            samples.push(read());
            view.requestAnimationFrame(tick);
          };
          tick();
          const store = view as unknown as {
            __bunnyScrollSamples?: typeof samples;
            __stopBunnyScrollSampler?: () => void;
          };
          store.__bunnyScrollSamples = samples;
          store.__stopBunnyScrollSampler = () => {
            if (!running) return;
            running = false;
            samples.push(read());
          };
        });
      }
      async function stopScrollSampler() {
        return page.evaluate(() => {
          const store = window as unknown as {
            __bunnyScrollSamples?: unknown[];
            __stopBunnyScrollSampler?: () => void;
          };
          store.__stopBunnyScrollSampler?.();
          const samples = store.__bunnyScrollSamples ?? [];
          delete store.__bunnyScrollSamples;
          delete store.__stopBunnyScrollSampler;
          return samples;
        });
      }
      async function exerciseDateInput(
        viewport: number,
        tab: string,
        input: "touchscreen" | "trackpad",
        phase = "",
      ) {
        const otherTab = tab === "事项" ? "任务" : "事项";
        const otherInitial = 60;
        const targetInitial = 150;
        await button(tab).click();
        expect(await readSelected(tab)).toBe("Bunny Docs");
        const initialList = await bunnyScroller(dateHeader(later, true));
        await settledBunnyOffsets(initialList, null);
        await initialList.dispose();
        for (const date of [later, earlier]) {
          if (await dateHeader(date, false).isVisible()) {
            await activateBunnyInput(session, input, dateHeader(date, false));
          }
          await expect(dateHeader(date, true)).toBeVisible();
        }
        const stableEntry = entryFor(tab);
        await expect(stableEntry).toHaveCount(1);
        const toggles: Record<string, unknown>[] = [];
        for (const [target, neighbor] of [
          [earlier, later],
          [later, earlier],
        ] as const) {
          const before = await readSelected(tab);
          await activateBunnyInput(session, input, dateHeader(target, true));
          await expect(dateHeader(target, false)).toBeVisible();
          await expect(dateHeader(neighbor, true)).toBeVisible();
          const collapsed = await readSelected(tab);
          expect(collapsed).toBe(before);
          await activateBunnyInput(session, input, dateHeader(target, false));
          await expect(dateHeader(target, true)).toBeVisible();
          await expect(dateHeader(neighbor, true)).toBeVisible();
          expect(await readSelected(tab)).toBe("Bunny Docs");
          toggles.push({ target, neighbor, before, collapsed, restored: "Bunny Docs" });
        }
        await expect(dateHeader(later, true)).toBeVisible();
        await expect(dateHeader(earlier, true)).toBeVisible();
        await button(otherTab).click();
        await expect(dateHeader(later, true)).toBeVisible();
        await expect(dateHeader(earlier, true)).toBeVisible();
        let list = await bunnyScroller(dateHeader(later, true));
        await settledBunnyOffsets(list, null);
        const otherMaxScroll = await list.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        );
        expect(otherMaxScroll).toBeGreaterThan(otherInitial);
        await list.evaluate(setScrollOffset, otherInitial);
        await settledBunnyOffsets(list, null);
        expect(await list.evaluate(scrollOffset)).toBe(otherInitial);
        await button(tab).click();
        await expect(dateHeader(later, true)).toBeVisible();
        await expect(dateHeader(earlier, true)).toBeVisible();
        await settledBunnyOffsets(list, null);
        const targetMaxScroll = await list.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        );
        expect(targetMaxScroll).toBeGreaterThan(targetInitial);
        await list.evaluate(setScrollOffset, targetInitial);
        await settledBunnyOffsets(list, null);
        expect(await list.evaluate(scrollOffset)).toBe(targetInitial);
        const top = await topBar.boundingBox();
        const selectedBefore = await readSelected(tab);
        await button(otherTab).click();
        expect((await settledBunnyOffsets(list, null)).top).toBe(otherInitial);
        await button(tab).click();
        expect((await settledBunnyOffsets(list, null)).top).toBe(targetInitial);
        const forward = await scrollBunnyContent({
          page,
          session,
          scroller: list,
          content: stableEntry,
          input,
          direction: 1,
        });
        expect(await topBar.boundingBox()).toEqual(top);
        expect(await readSelected(tab)).toBe(selectedBefore);
        const afterForward = await settledBunnyOffsets(list, null);
        expect(afterForward.top).toBe(forward.after.top);
        expect(afterForward.top).toBeGreaterThan(targetInitial);
        await button(otherTab).click();
        const otherAfterForward = await settledBunnyOffsets(list, null);
        expect(otherAfterForward.top).toBe(otherInitial);
        await button(tab).click();
        expect((await settledBunnyOffsets(list, null)).top).toBe(afterForward.top);
        await list.evaluate(setScrollOffset, targetInitial);
        await settledBunnyOffsets(list, null);
        const backward = await scrollBunnyContent({
          page,
          session,
          scroller: list,
          content: stableEntry,
          input,
          direction: -1,
        });
        expect(await topBar.boundingBox()).toEqual(top);
        expect(await readSelected(tab)).toBe(selectedBefore);
        const afterBackward = await settledBunnyOffsets(list, null);
        expect(afterBackward.top).toBe(backward.after.top);
        expect(afterBackward.top).toBeLessThan(afterForward.top);
        await button(otherTab).click();
        const otherAfterBackward = await settledBunnyOffsets(list, null);
        expect(otherAfterBackward.top).toBe(otherInitial);
        await button(tab).click();
        expect((await settledBunnyOffsets(list, null)).top).toBe(afterBackward.top);
        await testInfo.attach(
          "date-input-" + tab + "-" + viewport + "-" + input + (phase ? "-" + phase : ""),
          {
            body: JSON.stringify({
              workspaceId,
              spaceId,
              selectedId: spaceId,
              observedSelection: await readSelectionEvidence(tab),
              taskId: task.id,
              toggles,
              selectedBefore,
              targetInitial,
              otherInitial,
              targetMaxScroll,
              otherMaxScroll,
              forward,
              backward,
              afterForward,
              afterBackward,
              otherAfterForward,
              otherAfterBackward,
            }),
            contentType: "application/json",
          },
        );
        await list.evaluate(setScrollOffset, 0);
        await list.dispose();
      }
      async function showTaskDetails() {
        await page.getByRole("button", { name: "任务", exact: true }).click();
        const taskEntry = page.getByRole("button", {
          name: "查看任务详情 Date input task",
          exact: true,
        });
        if (!(await taskEntry.isVisible())) {
          const collapsedHeader = page.getByRole("button", {
            name: "▸ " + later + " · 8",
            exact: true,
          });
          if (await collapsedHeader.isVisible()) await collapsedHeader.click();
        }
        await expect(taskEntry).toBeVisible();
        await expect(page.getByText(/派到「Bunny Docs」/)).toHaveCount(1);
        await taskEntry.click();
        await expect(page.getByText(task.brief, { exact: true }).last()).toBeVisible();
        await button("关闭任务详情").click();
      }
      for (const tab of ["事项", "任务"]) {
        await button(tab).click();
        for (const date of [later, earlier]) {
          if (await dateHeader(date, false).isVisible()) await dateHeader(date, false).click();
        }
        await expect(dateHeader(later, true)).toBeVisible();
        await expect(dateHeader(earlier, true)).toBeVisible();
      }
      await button("事项").click();
      await button("Bunny Docs").click();
      expect(await readSelected("事项")).toBe("Bunny Docs");
      for (const viewport of bunnyInputViewports) {
        await page.setViewportSize(viewport);
        for (const tab of ["事项", "任务"]) {
          for (const input of bunnyInputs) {
            await exerciseDateInput(viewport.width, tab, input);
          }
          if (tab === "任务") await showTaskDetails();
          await capture(page, testInfo, "date-input-" + tab + "-" + viewport.width);
        }
      }
      const resizeEvidence: Record<string, unknown>[] = [];
      for (const tab of ["事项", "任务"]) {
        const otherTab = tab === "事项" ? "任务" : "事项";
        await page.mouse.move(380, 10);
        await page.setViewportSize(WIDE_VIEWPORT);
        await page.mouse.move(1000, 10);
        await expect(page.getByTestId("hover-card-workspace-host")).toHaveCount(0);
        await button(otherTab).click();
        await expandDates();
        let list = await bunnyScroller(dateHeader(later, true));
        await settledBunnyOffsets(list, null);
        await list.evaluate(setScrollOffset, 60);
        await settledBunnyOffsets(list, null);
        await button(tab).click();
        await expandDates();
        list = await bunnyScroller(dateHeader(later, true));
        await settledBunnyOffsets(list, null);
        const wideMax = await list.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        );
        expect(wideMax).toBeGreaterThan(300);
        await list.evaluate(setScrollOffset, 300);
        const wide = await settledBunnyOffsets(list, null);
        expect(wide.top).toBe(300);
        const selectedBeforeResize = await readSelected(tab);
        await page.setViewportSize(COMPACT_VIEWPORT);
        const narrowMax = await list.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        );
        const narrowed = await settledBunnyOffsets(list, null);
        expect(narrowed.top).toBeGreaterThan(0);
        expect(narrowed.top).toBeLessThanOrEqual(narrowMax);
        expect(narrowed.top).toBe(Math.min(wide.top, narrowMax));
        expect(await readSelected(tab)).toBe(selectedBeforeResize);
        await button(otherTab).click();
        const otherNarrow = await settledBunnyOffsets(list, null);
        expect(otherNarrow.top).toBe(60);
        await button(tab).click();
        const targetReturn = await settledBunnyOffsets(list, null);
        expect(targetReturn.top).toBe(narrowed.top);
        resizeEvidence.push({
          tab,
          wide,
          narrowed,
          narrowMax,
          otherNarrow: otherNarrow.top,
          targetReturn: targetReturn.top,
          selection: await readSelectionEvidence(tab),
        });
        for (const input of bunnyInputs) {
          await exerciseDateInput(390, tab, input, "after-resize");
        }
      }
      await testInfo.attach("date-input-resize-1280-390", {
        body: JSON.stringify(resizeEvidence),
        contentType: "application/json",
      });
      const inertiaEvidence: Record<string, unknown>[] = [];
      const takeoverEvidence: Record<string, unknown>[] = [];
      await page.setViewportSize(COMPACT_VIEWPORT);
      for (const tab of ["事项", "任务"]) {
        const otherTab = tab === "事项" ? "任务" : "事项";
        const targetView = viewKey(tab);
        const otherView = viewKey(otherTab);
        await button(otherTab).click();
        await expandDates();
        let list = await bunnyScroller(dateHeader(later, true));
        await settledBunnyOffsets(list, null);
        await list.evaluate(setScrollOffset, 60);
        await settledBunnyOffsets(list, null);
        await button(tab).click();
        await expandDates();
        list = await bunnyScroller(dateHeader(later, true));
        await settledBunnyOffsets(list, null);
        await list.evaluate(setScrollOffset, 150);
        const before = await settledBunnyOffsets(list, null);
        const selectedBeforeInertia = await readSelected(tab);
        const top = await topBar.boundingBox();
        const content = entryFor(tab);
        await expect(content).toHaveCount(1);
        await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
        const point = await bunnyScrollPoint(content, list, 1);
        const distance = Math.min(95, point.y - 2);
        await session.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [point],
        });
        for (const fraction of [0.35, 0.7, 1]) {
          await session.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x: point.x, y: point.y - distance * fraction }],
          });
        }
        await startScrollSampler(list);
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        const released = await readBunnyOffsets(list, null);
        expect(released.top).toBeGreaterThan(before.top);
        const switchContainer = await list.evaluate((target) => {
          const rect = target.getBoundingClientRect();
          const style = getComputedStyle(target);
          return {
            top: target.scrollTop,
            left: target.scrollLeft,
            visible:
              rect.width > 0 &&
              rect.height > 0 &&
              style.visibility !== "hidden" &&
              style.display !== "none",
            overflowY: style.overflowY,
            scrollHeight: target.scrollHeight,
            clientHeight: target.clientHeight,
            maxScroll: Math.max(0, target.scrollHeight - target.clientHeight),
          };
        });
        await button(otherTab).click();
        const otherImmediate = await readBunnyOffsets(list, null);
        const otherStable = await settledBunnyOffsets(list, null);
        expect(await readSelected(otherTab)).toBe(selectedBeforeInertia);
        const otherSelection = await readSelectionEvidence(otherTab);
        await button(tab).click();
        const targetImmediate = await readBunnyOffsets(list, null);
        const targetStable = await settledBunnyOffsets(list, null);
        const samples = (await stopScrollSampler()) as {
          time: number;
          top: number;
          left: number;
          active: string;
          ancestors: [number, number][];
          page: [number, number];
          rect: [number, number];
          visible: boolean;
          overflowY: string;
          scrollHeight: number;
          clientHeight: number;
          maxScroll: number;
        }[];
        expect(otherStable.top).toBe(60);
        expect(targetStable.top).toBeGreaterThan(before.top);
        expect(targetStable.top).toBeLessThanOrEqual(
          await list.evaluate((element) => element.scrollHeight - element.clientHeight),
        );
        expect(await topBar.boundingBox()).toEqual(top);
        expect(await readSelected(tab)).toBe(selectedBeforeInertia);
        expect(
          samples.filter(
            (sample) =>
              sample.page[0] !== 0 ||
              sample.page[1] !== 0 ||
              hasNonZeroAncestorScroll(sample.ancestors),
          ),
        ).toEqual([]);
        const otherSamples = samples.filter((sample) => sample.active === otherView);
        const firstOtherRecovery = otherSamples.findIndex(
          (sample) => Math.abs(sample.top - 60) <= 0.5,
        );
        expect(firstOtherRecovery).toBeGreaterThanOrEqual(0);
        expect(
          otherSamples
            .slice(firstOtherRecovery)
            .every((sample) => Math.abs(sample.top - 60) <= 0.5),
        ).toBe(true);
        const lastOtherIndex = samples.map((sample) => sample.active).lastIndexOf(otherView);
        const backSamples = samples
          .slice(lastOtherIndex + 1)
          .filter((sample) => sample.active === targetView);
        expect(backSamples.length).toBeGreaterThan(0);
        const firstBackRecovery = backSamples.findIndex(
          (sample) => Math.abs(sample.top - targetStable.top) <= 0.5,
        );
        expect(firstBackRecovery).toBeGreaterThanOrEqual(0);
        expect(
          backSamples
            .slice(firstBackRecovery)
            .every((sample) => Math.abs(sample.top - targetStable.top) <= 0.5),
        ).toBe(true);
        inertiaEvidence.push({
          tab,
          otherTab,
          before,
          released,
          switchContainer,
          otherImmediate,
          otherStable,
          otherSelection,
          targetImmediate,
          targetStable,
          frames: samples,
          selection: await readSelectionEvidence(tab),
        });
        await list.evaluate(setScrollOffset, 0);
        await settledBunnyOffsets(list, null);

        // New touch / trackpad input takes over during the recovery guard.
        await button(otherTab).click();
        await expandDates();
        await settledBunnyOffsets(list, null);
        await list.evaluate(setScrollOffset, 60);
        await settledBunnyOffsets(list, null);
        await button(tab).click();
        await expandDates();
        await settledBunnyOffsets(list, null);
        await list.evaluate(setScrollOffset, 150);
        const takeoverBefore = await settledBunnyOffsets(list, null);
        const takeoverSource = entryFor(tab);
        await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
        const takeoverGesture = await bunnyScrollPoint(takeoverSource, list, 1);
        const takeoverDistance = Math.min(95, takeoverGesture.y - 2);
        await session.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [takeoverGesture],
        });
        for (const fraction of [0.35, 0.7, 1]) {
          await session.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [
              { x: takeoverGesture.x, y: takeoverGesture.y - takeoverDistance * fraction },
            ],
          });
        }
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        const takeoverReleased = await readBunnyOffsets(list, null);
        expect(takeoverReleased.top).toBeGreaterThan(takeoverBefore.top);
        const guardContainer = await list.evaluate((target) => {
          const rect = target.getBoundingClientRect();
          const style = getComputedStyle(target);
          return {
            top: target.scrollTop,
            left: target.scrollLeft,
            visible:
              rect.width > 0 &&
              rect.height > 0 &&
              style.visibility !== "hidden" &&
              style.display !== "none",
            overflowY: style.overflowY,
            scrollHeight: target.scrollHeight,
            clientHeight: target.clientHeight,
            maxScroll: Math.max(0, target.scrollHeight - target.clientHeight),
          };
        });
        await button(otherTab).click();
        const guardImmediate = await readBunnyOffsets(list, null);
        const takeoverInput = tab === "事项" ? "trackpad" : "touchscreen";
        const takeoverContent = entryFor(otherTab);
        const takeoverPoint = await bunnyScrollPoint(takeoverContent, list, 1);
        if (takeoverInput === "trackpad") {
          await page.mouse.move(takeoverPoint.x, takeoverPoint.y);
          await page.mouse.wheel(0, 120);
        } else {
          await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
          const takeoverTapDistance = Math.min(95, takeoverPoint.y - 2);
          await session.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [takeoverPoint],
          });
          for (const fraction of [0.35, 0.7, 1]) {
            await session.send("Input.dispatchTouchEvent", {
              type: "touchMove",
              touchPoints: [
                { x: takeoverPoint.x, y: takeoverPoint.y - takeoverTapDistance * fraction },
              ],
            });
          }
          await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        }
        await expect
          .poll(async () => (await readBunnyOffsets(list, null)).top)
          .toBeGreaterThan(guardImmediate.top);
        const takeoverStable = await settledBunnyOffsets(list, null);
        expect(takeoverStable.top).toBeGreaterThan(60);
        expect(await topBar.boundingBox()).toEqual(top);
        expect(await readSelected(otherTab)).toBe(selectedBeforeInertia);
        const takeoverOtherSelection = await readSelectionEvidence(otherTab);
        await button(tab).click();
        const targetAfterTakeover = await settledBunnyOffsets(list, null);
        expect(targetAfterTakeover.top).toBeGreaterThan(takeoverBefore.top);
        expect(await readSelected(tab)).toBe(selectedBeforeInertia);
        takeoverEvidence.push({
          tab,
          otherTab,
          input: takeoverInput,
          guardContainer,
          guardImmediate,
          point: takeoverPoint,
          takeoverStable,
          targetAfterTakeover,
          otherSelection: takeoverOtherSelection,
          selection: await readSelectionEvidence(tab),
        });
        await list.evaluate(setScrollOffset, 0);
        await settledBunnyOffsets(list, null);
        await list.dispose();
      }
      await testInfo.attach("date-input-inertia-switch", {
        body: JSON.stringify(inertiaEvidence),
        contentType: "application/json",
      });
      await testInfo.attach("date-input-inertia-takeover", {
        body: JSON.stringify(takeoverEvidence),
        contentType: "application/json",
      });
      const hiddenEvidence: Record<string, unknown>[] = [];
      const syncFixture = async (title: string) => {
        const before = fixtureWorkspaceEvents;
        await client.setWorkspaceTitle(workspaceId, title);
        await expect.poll(() => fixtureWorkspaceEvents).toBeGreaterThan(before);
        await nextPlaywrightFrame(page);
        await nextPlaywrightFrame(page);
      };
      await page.setViewportSize(COMPACT_VIEWPORT);
      await button("事项").click();
      await expandDates();
      const spacesList = await bunnyScroller(button("Bunny Docs"));
      await settledBunnyOffsets(spacesList, null);
      await button("任务").click();
      await expandDates();
      const tasksList = await bunnyScroller(entryFor("任务"));
      await settledBunnyOffsets(tasksList, null);
      const taskMaxBefore = await tasksList.evaluate((element) =>
        Math.max(0, element.scrollHeight - element.clientHeight),
      );
      expect(taskMaxBefore).toBeGreaterThan(200);
      const taskDeep = Math.min(1200, taskMaxBefore - 20);
      await tasksList.evaluate(setScrollOffset, taskDeep);
      await settledBunnyOffsets(tasksList, null);
      expect(await tasksList.evaluate(scrollOffset)).toBe(taskDeep);
      await button("事项").click();
      await expandDates();
      await settledBunnyOffsets(spacesList, null);
      await spacesList.evaluate(setScrollOffset, 60);
      await settledBunnyOffsets(spacesList, null);
      expect(await spacesList.evaluate(scrollOffset)).toBe(60);
      fixtureTaskLimit = 2;
      await syncFixture("Bunny shortened tasks");
      await button("任务").click();
      const taskMaxAfter = await tasksList.evaluate((element) =>
        Math.max(0, element.scrollHeight - element.clientHeight),
      );
      const taskRestored = await settledBunnyOffsets(tasksList, null);
      expect(taskRestored.top).toBeLessThanOrEqual(taskMaxAfter);
      expect(taskRestored.top).toBe(Math.min(taskDeep, taskMaxAfter));
      await button("事项").click();
      expect((await settledBunnyOffsets(spacesList, null)).top).toBe(60);
      await button("任务").click();
      expect((await settledBunnyOffsets(tasksList, null)).top).toBe(taskRestored.top);
      hiddenEvidence.push({
        phase: "tasks-shortened",
        taskDeep,
        taskMaxBefore,
        taskMaxAfter,
        taskRestored: taskRestored.top,
        other: 60,
      });

      await tasksList.evaluate(setScrollOffset, 0);
      await settledBunnyOffsets(tasksList, null);
      await button("事项").click();
      await expandDates();
      await settledBunnyOffsets(spacesList, null);
      const spaceMaxBefore = await spacesList.evaluate((element) =>
        Math.max(0, element.scrollHeight - element.clientHeight),
      );
      expect(spaceMaxBefore).toBeGreaterThan(200);
      const spaceDeep = Math.min(600, spaceMaxBefore - 20);
      await spacesList.evaluate(setScrollOffset, spaceDeep);
      await settledBunnyOffsets(spacesList, null);
      expect(await spacesList.evaluate(scrollOffset)).toBe(spaceDeep);
      await button("任务").click();
      expect((await settledBunnyOffsets(tasksList, null)).top).toBe(0);
      fixtureSpaceLimit = 1;
      await syncFixture("Bunny shortened spaces");
      await button("事项").click();
      const spaceMaxAfter = await spacesList.evaluate((element) =>
        Math.max(0, element.scrollHeight - element.clientHeight),
      );
      const spaceRestored = await settledBunnyOffsets(spacesList, null);
      expect(spaceRestored.top).toBeLessThanOrEqual(spaceMaxAfter);
      expect(spaceRestored.top).toBe(Math.min(spaceDeep, spaceMaxAfter));
      await button("任务").click();
      expect((await settledBunnyOffsets(tasksList, null)).top).toBe(0);
      await button("事项").click();
      expect((await settledBunnyOffsets(spacesList, null)).top).toBe(spaceRestored.top);
      hiddenEvidence.push({
        phase: "spaces-shortened",
        spaceDeep,
        spaceMaxBefore,
        spaceMaxAfter,
        spaceRestored: spaceRestored.top,
        other: 0,
      });

      fixtureSpaceLimit = null;
      fixtureTaskLimit = null;
      await syncFixture("Bunny restored lists");
      await button("任务").click();
      await expandDates();
      await settledBunnyOffsets(tasksList, null);
      const fullTaskMax = await tasksList.evaluate((element) =>
        Math.max(0, element.scrollHeight - element.clientHeight),
      );
      expect(fullTaskMax).toBeGreaterThan(300);
      await tasksList.evaluate(setScrollOffset, 300);
      await settledBunnyOffsets(tasksList, null);
      expect(await tasksList.evaluate(scrollOffset)).toBe(300);
      await button("事项").click();
      await expandDates();
      await settledBunnyOffsets(spacesList, null);
      await spacesList.evaluate(setScrollOffset, 60);
      await settledBunnyOffsets(spacesList, null);
      fixtureTaskLimit = 0;
      fixtureSpaceLimit = 0;
      await syncFixture("Bunny empty lists");
      await button("任务").click();
      const emptyTaskMax = await tasksList.evaluate((element) =>
        Math.max(0, element.scrollHeight - element.clientHeight),
      );
      const emptyTask = await settledBunnyOffsets(tasksList, null);
      expect(emptyTaskMax).toBe(0);
      expect(emptyTask.top).toBe(0);
      await button("事项").click();
      const emptySpaceMax = await spacesList.evaluate((element) =>
        Math.max(0, element.scrollHeight - element.clientHeight),
      );
      const emptySpace = await settledBunnyOffsets(spacesList, null);
      expect(emptySpaceMax).toBe(0);
      expect(emptySpace.top).toBe(0);
      await button("任务").click();
      expect((await settledBunnyOffsets(tasksList, null)).top).toBe(0);
      await button("事项").click();
      expect((await settledBunnyOffsets(spacesList, null)).top).toBe(0);
      hiddenEvidence.push({
        phase: "empty-max-zero",
        fullTaskMax,
        emptyTaskMax,
        emptyTask: emptyTask.top,
        emptySpaceMax,
        emptySpace: emptySpace.top,
      });
      await testInfo.attach("date-input-hidden-shortened", {
        body: JSON.stringify(hiddenEvidence),
        contentType: "application/json",
      });

      // Rapid A -> B -> A switch before B's pending scroll restoration can write.
      async function verifyRapidSwitchMemory() {
        fixtureSpaceLimit = null;
        fixtureTaskLimit = null;
        await syncFixture("Bunny restored for rapid switch");
        const rapidValues: Record<string, number> = { 事项: 180, 任务: 360 };
        const rapidEvidence: {
          input: string;
          tab: string;
          otherTab: string;
          values: Record<string, number>;
          inputs: { view: string; time: number }[];
          inputEnd: number;
          frames: unknown[];
          afterRapid: Awaited<ReturnType<typeof readBunnyOffsets>>;
          afterRapidTop: Awaited<ReturnType<typeof topBar.boundingBox>>;
          afterRapidSelection: Awaited<ReturnType<typeof readSelectionEvidence>>;
          reopened: Awaited<ReturnType<typeof readBunnyOffsets>>;
          reopenedSelection: Awaited<ReturnType<typeof readSelectionEvidence>>;
          returned: Awaited<ReturnType<typeof readBunnyOffsets>>;
          returnedSelection: Awaited<ReturnType<typeof readSelectionEvidence>>;
          top: Awaited<ReturnType<typeof topBar.boundingBox>>;
          selection: Awaited<ReturnType<typeof readSelectionEvidence>>;
          domMarks: { type: string; time: number; view: string; top: number; label?: string }[];
          hitWindow: boolean;
        }[] = [];
        const scrollerFor = (tab: string) => (tab === "事项" ? spacesList : tasksList);
        const tabPoint = async (name: string) => {
          const bounds = await button(name).boundingBox();
          if (!bounds) throw new Error("Missing visible Bunny tab " + name);
          return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
        };
        for (const input of bunnyInputs) {
          for (const tab of ["事项", "任务"]) {
            const otherTab = tab === "事项" ? "任务" : "事项";
            const targetScroller = scrollerFor(tab);
            const otherScroller = scrollerFor(otherTab);
            const tabValue = rapidValues[tab];
            const otherValue = rapidValues[otherTab];
            await button(otherTab).click();
            await expandDates();
            await settledBunnyOffsets(otherScroller, null);
            expect(
              await otherScroller.evaluate(
                (element) => element.scrollHeight - element.clientHeight,
              ),
            ).toBeGreaterThan(otherValue);
            await otherScroller.evaluate(setScrollOffset, otherValue);
            await settledBunnyOffsets(otherScroller, null);
            expect(await otherScroller.evaluate(scrollOffset)).toBe(otherValue);
            await button(tab).click();
            await expandDates();
            await settledBunnyOffsets(targetScroller, null);
            expect(
              await targetScroller.evaluate(
                (element) => element.scrollHeight - element.clientHeight,
              ),
            ).toBeGreaterThan(tabValue);
            await targetScroller.evaluate(setScrollOffset, tabValue);
            await settledBunnyOffsets(targetScroller, null);
            expect(await targetScroller.evaluate(scrollOffset)).toBe(tabValue);
            const rapidTop = await topBar.boundingBox();
            const rapidSelection = await readSelectionEvidence(tab);
            const boxTab = await tabPoint(tab);
            const boxOther = await tabPoint(otherTab);
            await session.send("Emulation.setTouchEmulationEnabled", {
              enabled: input === "touchscreen",
            });
            if (input === "trackpad") await page.mouse.move(boxOther.x, boxOther.y);
            await spacesList.evaluate((target) => {
              const store = window as unknown as {
                __bunnyRapidMarks?: {
                  type: string;
                  time: number;
                  view: string;
                  top: number;
                  label?: string;
                }[];
                __stopBunnyRapidMarks?: () => typeof store.__bunnyRapidMarks;
              };
              const marks: NonNullable<typeof store.__bunnyRapidMarks> = [];
              const activeView = () => {
                if (target.querySelector('[aria-label="查看任务详情 Date input task"]')) {
                  return "tasks";
                }
                if (target.querySelector('[aria-label="Bunny Docs"]')) return "spaces";
                return "other";
              };
              const mark = (type: string, label?: string) => {
                const entry = {
                  type,
                  time: performance.now(),
                  view: activeView(),
                  top: target.scrollTop,
                } as { type: string; time: number; view: string; top: number; label?: string };
                if (label !== undefined) entry.label = label;
                marks.push(entry);
              };
              let lastView = activeView();
              let lastTop = target.scrollTop;
              mark("start");
              const observer = new MutationObserver(() => {
                const next = activeView();
                if (next !== lastView) {
                  lastView = next;
                  mark("view");
                }
              });
              observer.observe(target, { childList: true, subtree: true, attributes: true });
              const onScroll = () => {
                if (target.scrollTop !== lastTop) {
                  lastTop = target.scrollTop;
                  mark("scroll");
                }
              };
              target.addEventListener("scroll", onScroll, { passive: true });
              const onEvent = (event: Event) => {
                const node = event.target as HTMLElement | null;
                const hitButton = node?.closest?.('[role="button"]') as HTMLElement | null;
                const label = (
                  hitButton?.getAttribute("aria-label") ??
                  hitButton?.textContent ??
                  ""
                ).trim();
                mark(event.type, label);
              };
              const eventTypes = ["touchstart", "mousedown", "click"];
              for (const type of eventTypes) document.addEventListener(type, onEvent, true);
              store.__bunnyRapidMarks = marks;
              store.__stopBunnyRapidMarks = () => {
                observer.disconnect();
                target.removeEventListener("scroll", onScroll);
                for (const type of eventTypes) document.removeEventListener(type, onEvent, true);
                mark("stop");
                return marks;
              };
            });
            await startScrollSampler(spacesList);
            const inputs: { view: string; time: number }[] = [];
            const pendingInput: Promise<unknown>[] = [];
            inputs.push({ view: otherTab, time: Date.now() });
            if (input === "touchscreen") {
              pendingInput.push(
                session.send("Input.dispatchTouchEvent", {
                  type: "touchStart",
                  touchPoints: [boxOther],
                }),
                session.send("Input.dispatchTouchEvent", {
                  type: "touchEnd",
                  touchPoints: [],
                }),
              );
            } else {
              pendingInput.push(
                session.send("Input.dispatchMouseEvent", {
                  type: "mousePressed",
                  x: boxOther.x,
                  y: boxOther.y,
                  button: "left",
                  buttons: 1,
                  clickCount: 1,
                }),
                session.send("Input.dispatchMouseEvent", {
                  type: "mouseReleased",
                  x: boxOther.x,
                  y: boxOther.y,
                  button: "left",
                  buttons: 0,
                  clickCount: 1,
                }),
              );
            }
            inputs.push({ view: tab, time: Date.now() });
            if (input === "touchscreen") {
              pendingInput.push(
                session.send("Input.dispatchTouchEvent", {
                  type: "touchStart",
                  touchPoints: [boxTab],
                }),
                session.send("Input.dispatchTouchEvent", {
                  type: "touchEnd",
                  touchPoints: [],
                }),
              );
            } else {
              pendingInput.push(
                session.send("Input.dispatchMouseEvent", {
                  type: "mouseMoved",
                  x: boxTab.x,
                  y: boxTab.y,
                  button: "none",
                  buttons: 0,
                }),
                session.send("Input.dispatchMouseEvent", {
                  type: "mousePressed",
                  x: boxTab.x,
                  y: boxTab.y,
                  button: "left",
                  buttons: 1,
                  clickCount: 1,
                }),
                session.send("Input.dispatchMouseEvent", {
                  type: "mouseReleased",
                  x: boxTab.x,
                  y: boxTab.y,
                  button: "left",
                  buttons: 0,
                  clickCount: 1,
                }),
              );
            }
            await Promise.all(pendingInput);
            const inputEnd = Date.now();
            const afterRapid = await settledBunnyOffsets(spacesList, null);
            const afterRapidTop = await topBar.boundingBox();
            const afterRapidSelection = await readSelectionEvidence(tab);
            const frames = (await stopScrollSampler()) as unknown[];
            const domMarks = (await spacesList.evaluate(() => {
              const store = window as unknown as {
                __bunnyRapidMarks?: unknown[];
                __stopBunnyRapidMarks?: () => unknown[];
              };
              const marks = store.__stopBunnyRapidMarks?.() ?? [];
              delete store.__bunnyRapidMarks;
              delete store.__stopBunnyRapidMarks;
              return marks;
            })) as { type: string; time: number; view: string; top: number; label?: string }[];
            const otherView = otherTab === "事项" ? "spaces" : "tasks";
            const clicks = domMarks.filter(
              (mark) => mark.type === "click" && (mark.label === otherTab || mark.label === tab),
            ) as { type: string; time: number; view: string; top: number; label?: string }[];
            const firstClick = clicks.find((mark) => mark.label === otherTab);
            const secondClick = firstClick
              ? clicks.find((mark) => mark.label === tab && mark.time >= firstClick.time)
              : undefined;
            const viewBetween = Boolean(
              firstClick &&
              secondClick &&
              domMarks.some(
                (mark) =>
                  mark.type === "view" &&
                  mark.view === otherView &&
                  mark.time >= firstClick.time &&
                  mark.time <= secondClick.time,
              ),
            );
            const restoredBefore = Boolean(
              firstClick &&
              secondClick &&
              domMarks.some(
                (mark) =>
                  mark.type === "scroll" &&
                  mark.view === otherView &&
                  Math.abs(mark.top - otherValue) <= 0.5 &&
                  mark.time <= secondClick.time,
              ),
            );
            const hitWindow = Boolean(firstClick && secondClick && viewBetween && !restoredBefore);
            await button(otherTab).click();
            const reopened = await settledBunnyOffsets(spacesList, null);
            const reopenedSelection = await readSelectionEvidence(otherTab);
            await button(tab).click();
            const returned = await settledBunnyOffsets(spacesList, null);
            const returnedSelection = await readSelectionEvidence(tab);
            rapidEvidence.push({
              input,
              tab,
              otherTab,
              values: { [tab]: tabValue, [otherTab]: otherValue },
              inputs,
              inputEnd,
              frames,
              afterRapid,
              afterRapidTop,
              afterRapidSelection,
              reopened,
              reopenedSelection,
              returned,
              returnedSelection,
              top: rapidTop,
              selection: rapidSelection,
              domMarks: domMarks as {
                type: string;
                time: number;
                view: string;
                top: number;
                label?: string;
              }[],
              hitWindow,
            });
          }
        }
        await testInfo.attach("date-input-rapid-memory", {
          body: JSON.stringify(rapidEvidence),
          contentType: "application/json",
        });
        for (const entry of rapidEvidence) {
          expect(entry.afterRapid.top).toBe(entry.values[entry.tab]);
          expect(entry.reopened.top).toBe(entry.values[entry.otherTab]);
          expect(entry.returned.top).toBe(entry.values[entry.tab]);
          expect(entry.afterRapidTop).toEqual(entry.top);
          expect(entry.afterRapidSelection).toEqual(entry.selection);
          expect(entry.reopenedSelection).toMatchObject({
            seededId: entry.selection.seededId,
            observedName: entry.selection.observedName,
            contextVisible: entry.otherTab === "事项",
          });
          expect(entry.returnedSelection).toEqual(entry.selection);
          expect(entry.hitWindow).toBe(true);
        }
      }
      async function verifyRecentScrollGuardWindow() {
        fixtureSpaceLimit = null;
        fixtureTaskLimit = null;
        await syncFixture("Bunny restored for guard window");
        const values: Record<string, number> = { 事项: 220, 任务: 400 };
        const scrollerFor = (tab: string) => (tab === "事项" ? spacesList : tasksList);
        const tabPoint = async (name: string) => {
          const bounds = await button(name).boundingBox();
          if (!bounds) throw new Error("Missing visible Bunny tab " + name);
          return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
        };
        const evidence: {
          input: string;
          tab: string;
          otherTab: string;
          recentValue: number;
          otherValue: number;
          afterRapid: Awaited<ReturnType<typeof readBunnyOffsets>>;
          afterRapidTop: Awaited<ReturnType<typeof topBar.boundingBox>>;
          afterRapidSelection: Awaited<ReturnType<typeof readSelectionEvidence>>;
          reopened: Awaited<ReturnType<typeof readBunnyOffsets>>;
          reopenedSelection: Awaited<ReturnType<typeof readSelectionEvidence>>;
          returned: Awaited<ReturnType<typeof readBunnyOffsets>>;
          returnedSelection: Awaited<ReturnType<typeof readSelectionEvidence>>;
          top: Awaited<ReturnType<typeof topBar.boundingBox>>;
          selection: Awaited<ReturnType<typeof readSelectionEvidence>>;
          marks: GuardMark[];
          frames: unknown[];
          hitGuardWindow: boolean;
          writeObserved: boolean;
          timeline: Record<string, unknown>;
        }[] = [];
        for (const input of bunnyInputs) {
          for (const tab of ["事项", "任务"]) {
            const otherTab = tab === "事项" ? "任务" : "事项";
            const targetScroller = scrollerFor(tab);
            const otherScroller = scrollerFor(otherTab);
            const tabValue = values[tab];
            const otherValue = values[otherTab];
            await button(otherTab).click();
            await expandDates();
            await settledBunnyOffsets(otherScroller, null);
            expect(
              await otherScroller.evaluate(
                (element) => element.scrollHeight - element.clientHeight,
              ),
            ).toBeGreaterThan(otherValue);
            await otherScroller.evaluate(setScrollOffset, otherValue);
            await settledBunnyOffsets(otherScroller, null);
            expect(await otherScroller.evaluate(scrollOffset)).toBe(otherValue);
            await button(tab).click();
            await expandDates();
            await settledBunnyOffsets(targetScroller, null);
            expect(
              await targetScroller.evaluate(
                (element) => element.scrollHeight - element.clientHeight,
              ),
            ).toBeGreaterThan(tabValue + 12);
            await targetScroller.evaluate(setScrollOffset, tabValue);
            await settledBunnyOffsets(targetScroller, null);
            const recentValue = tabValue + 12;
            await targetScroller.evaluate(setScrollOffset, recentValue);
            await nextPlaywrightFrame(page);
            expect(await targetScroller.evaluate(scrollOffset)).toBe(recentValue);
            const rapidTop = await topBar.boundingBox();
            const rapidSelection = await readSelectionEvidence(tab);
            const boxTab = await tabPoint(tab);
            const boxOther = await tabPoint(otherTab);
            await session.send("Emulation.setTouchEmulationEnabled", {
              enabled: input === "touchscreen",
            });
            if (input === "trackpad") await page.mouse.move(boxOther.x, boxOther.y);
            await startGuardMarks(spacesList);
            await startScrollSampler(spacesList);
            if (input === "touchscreen") {
              await session.send("Input.dispatchTouchEvent", {
                type: "touchStart",
                touchPoints: [boxOther],
              });
              await session.send("Input.dispatchTouchEvent", {
                type: "touchEnd",
                touchPoints: [],
              });
              await session.send("Input.dispatchTouchEvent", {
                type: "touchStart",
                touchPoints: [boxTab],
              });
            } else {
              await session.send("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x: boxOther.x,
                y: boxOther.y,
                button: "left",
                buttons: 1,
                clickCount: 1,
              });
              await session.send("Input.dispatchMouseEvent", {
                type: "mouseReleased",
                x: boxOther.x,
                y: boxOther.y,
                button: "left",
                buttons: 0,
                clickCount: 1,
              });
              await session.send("Input.dispatchMouseEvent", {
                type: "mouseMoved",
                x: boxTab.x,
                y: boxTab.y,
                button: "none",
                buttons: 0,
              });
              await session.send("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x: boxTab.x,
                y: boxTab.y,
                button: "left",
                buttons: 1,
                clickCount: 1,
              });
            }
            let writeObserved = true;
            let writePollError: unknown;
            try {
              await expect
                .poll(async () => spacesList.evaluate(readGuardWrite, { otherTab, otherValue }), {
                  timeout: 2000,
                  intervals: [5],
                })
                .toBe(true);
            } catch (error) {
              writeObserved = false;
              writePollError = error;
            }
            if (input === "touchscreen") {
              await session.send("Input.dispatchTouchEvent", {
                type: "touchEnd",
                touchPoints: [],
              });
            } else {
              await session.send("Input.dispatchMouseEvent", {
                type: "mouseReleased",
                x: boxTab.x,
                y: boxTab.y,
                button: "left",
                buttons: 0,
                clickCount: 1,
              });
            }
            if (!writeObserved) throw writePollError;
            const afterRapid = await settledBunnyOffsets(spacesList, null);
            const afterRapidTop = await topBar.boundingBox();
            const afterRapidSelection = await readSelectionEvidence(tab);
            const frames = (await stopScrollSampler()) as unknown[];
            const marks = await stopGuardMarks(spacesList);
            const summary = summarizeGuardWindow(marks, otherTab, otherValue);
            await button(otherTab).click();
            const reopened = await settledBunnyOffsets(spacesList, null);
            const reopenedSelection = await readSelectionEvidence(otherTab);
            await button(tab).click();
            const returned = await settledBunnyOffsets(spacesList, null);
            const returnedSelection = await readSelectionEvidence(tab);
            evidence.push({
              input,
              tab,
              otherTab,
              recentValue,
              otherValue,
              afterRapid,
              afterRapidTop,
              afterRapidSelection,
              reopened,
              reopenedSelection,
              returned,
              returnedSelection,
              top: rapidTop,
              selection: rapidSelection,
              marks,
              frames,
              hitGuardWindow: summary.hitGuardWindow,
              writeObserved,
              timeline: summary.timeline,
            });
          }
        }
        await testInfo.attach("date-input-guard-window", {
          body: JSON.stringify(evidence),
          contentType: "application/json",
        });
        for (const entry of evidence) {
          expect(entry.writeObserved).toBe(true);
          expect(entry.hitGuardWindow).toBe(true);
          expect(entry.afterRapid.top).toBe(entry.recentValue);
          expect(entry.reopened.top).toBe(entry.otherValue);
          expect(entry.returned.top).toBe(entry.recentValue);
          expect(entry.afterRapidTop).toEqual(entry.top);
          expect(entry.afterRapidSelection).toEqual(entry.selection);
          expect(entry.reopenedSelection).toMatchObject({
            seededId: entry.selection.seededId,
            observedName: entry.selection.observedName,
            contextVisible: entry.otherTab === "事项",
          });
          expect(entry.returnedSelection).toEqual(entry.selection);
        }
      }
      await verifyRapidSwitchMemory();
      await verifyRecentScrollGuardWindow();
      await spacesList.dispose();
      await tasksList.dispose();
    } finally {
      await session.detach();
    }
  });
});

test("Bunny preserves manual navigation between explicit view requests", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  const fixtureDate = new Date().toISOString();
  let fixtureWorkspace: string | undefined;
  function seed(workspace: FleetWorkspace): FleetWorkspace {
    const matter = workspace.spaces.find((item) => item.name === "Bunny Docs");
    if (workspace.id !== fixtureWorkspace || !matter) return workspace;
    return {
      ...workspace,
      spaces: Array.from({ length: 8 }, (_, index) => ({
        ...matter,
        id: index === 0 ? matter.id : "matter-preserve-" + index,
        name: index === 0 ? matter.name : "Preserve space " + index,
        context:
          index === 0 ? "Selected seeded matter " + matter.id : "Preserve space brief " + index,
        createdAt: fixtureDate,
        updatedAt: fixtureDate,
        longTaskId: null,
      })),
      assignments: Array.from({ length: 10 }, (_, index) => ({
        id: "preserve-task-" + index,
        spaceId: matter.id,
        title: "Preserve task " + index,
        brief: "Preserve task brief " + index,
        role: "worker" as const,
        status: "failed" as const,
        agentId: null,
        coordinatorAgentId: "chief",
        provider: null,
        model: null,
        summary: null,
        error: "Preserved fixture failure " + index,
        attempt: 0,
        createdAt: fixtureDate,
        updatedAt: fixtureDate,
      })),
    };
  }
  function routeSocket(socket: WebSocketRoute) {
    const server = socket.connectToServer();
    const assemble = createWsFrameAssembler();
    function receive(raw: string | Buffer) {
      const frame = assemble(raw);
      if (!frame) return;
      const envelope = frame.text ? JSON.parse(frame.text) : undefined;
      const message = envelope?.message ?? envelope;
      const event: BunnyEvent | undefined =
        message?.type === "plugin.rpc.event" ? message.payload.event : undefined;
      if (event?.type === "snapshot") {
        message.payload.event = { ...event, workspaces: event.workspaces.map(seed) };
      } else if (event?.type === "workspace") {
        message.payload.event = { ...event, workspace: seed(event.workspace) };
      } else {
        sendWsFrames(socket, frame.frames);
        return;
      }
      socket.send(JSON.stringify(envelope));
    }
    server.onMessage(receive);
  }
  await page.routeWebSocket(daemonWsRoutePattern(), routeSocket);
  const confirmClient = await confirmBunnyInputHost(page, testInfo);
  await withBunnyPanel(
    page,
    async ({ spaceId, agentId }) => {
      await confirmClient();
      const panel = page.getByTestId("plugin-panel-safe-area");
      const button = (name: string) => bunnyInputButton(page, name);
      const selectedMarker = "Selected seeded matter " + spaceId;
      await expect(button("新建事项")).toBeVisible();
      await button("Bunny Docs").click();
      await expect(panel.getByRole("heading", { name: "Bunny Docs", exact: true })).toBeVisible();
      await expect(panel.getByText(selectedMarker, { exact: true })).toBeVisible();
      const session = await page.context().newCDPSession(page);
      const agentTab = page
        .getByTestId(`workspace-tab-agent_${agentId}`)
        .filter({ visible: true })
        .first();
      const bunnyTab = page
        .getByTestId(/^workspace-tab-plugin_agent_.*_bunny_/)
        .filter({ visible: true })
        .first();
      async function runSlashCommand(command: string) {
        // Touch emulation makes the web composer treat Enter as newline; restore desktop input first.
        await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
        await agentTab.click({ position: { x: 12, y: 13 } });
        await expect(agentTab).toHaveAttribute("aria-selected", "true");
        await submitMessage(page, command + " ");
        await expect(bunnyTab).toHaveAttribute("aria-selected", "true");
      }
      const readSelected = async (tab: string) => {
        const heading = panel.getByRole("heading", { name: "Bunny Docs", exact: true });
        await expect(heading).toBeVisible();
        const observed = ((await heading.textContent()) ?? "").trim();
        expect(observed).toBe("Bunny Docs");
        if (tab === "事项") {
          await expect(panel.getByText(selectedMarker, { exact: true })).toBeVisible();
        } else if (tab === "任务") {
          const clear = panel.getByRole("button", { name: "全部事项", exact: true });
          await expect(clear).toContainText("Bunny Docs");
        }
        return observed;
      };
      const expectSpaces = async () => {
        await expect(button("新建事项")).toBeVisible();
        await expect(panel.getByText(/派到「Bunny Docs」/)).toHaveCount(0);
      };
      const expectTasks = async () => {
        await expect(panel.getByText(/派到「Bunny Docs」/)).toHaveCount(1);
        await expect(button("新建事项")).toHaveCount(0);
      };
      const expectLibrary = async () => {
        await expect(panel.getByText("还没有交付物。", { exact: true })).toBeVisible();
        await expect(panel.getByText(/派到「Bunny Docs」/)).toHaveCount(0);
      };
      async function expandDates() {
        for (let attempt = 0; attempt < 4; attempt++) {
          const collapsed = panel.getByRole("button", { name: /^▸ / });
          if (!(await collapsed.count())) break;
          await collapsed.first().click();
        }
      }
      try {
        expect(await readSelected("事项")).toBe("Bunny Docs");
        await activateBunnyInput(session, "touchscreen", button("任务"));
        await expectTasks();
        await readSelected("任务");
        await button("打开派发表单").click();
        await expect(panel.getByRole("textbox", { name: "标题", exact: true })).toBeVisible();
        await expectTasks();
        await runSlashCommand("/library");
        await expectLibrary();
        await expect(panel.getByRole("textbox", { name: "标题", exact: true })).toHaveCount(0);
        await activateBunnyInput(session, "trackpad", button("事项"));
        await expectSpaces();
        expect(await readSelected("事项")).toBe("Bunny Docs");
        await activateBunnyInput(session, "touchscreen", button("任务"));
        await expectTasks();
        await runSlashCommand("/space");
        await expectSpaces();
        await activateBunnyInput(session, "touchscreen", button("交付物"));
        await expectLibrary();
        await runSlashCommand("/new-bunny");
        await expectSpaces();
        await activateBunnyInput(session, "trackpad", button("任务"));
        await expectTasks();
        const topBar = page.getByRole("textbox", { name: "搜索工作区" });
        const gestureEvidence: Record<string, unknown>[] = [];
        for (const viewport of [WIDE_VIEWPORT, COMPACT_VIEWPORT]) {
          await page.mouse.move(380, 10);
          await page.setViewportSize(viewport);
          await page.mouse.move(viewport.width > 600 ? 1000 : 200, 10);
          for (const input of bunnyInputs) {
            await activateBunnyInput(session, input, button("事项"));
            await expandDates();
            let list = await bunnyScroller(button("Bunny Docs"));
            await settledBunnyOffsets(list, null);
            const spacesMax = await list.evaluate(
              (element) => element.scrollHeight - element.clientHeight,
            );
            expect(spacesMax).toBeGreaterThan(120);
            await list.evaluate(setScrollOffset, 120);
            await settledBunnyOffsets(list, null);
            await activateBunnyInput(session, input, button("任务"));
            await expandDates();
            list = await bunnyScroller(button("查看任务详情 Preserve task 0"));
            await settledBunnyOffsets(list, null);
            const tasksMax = await list.evaluate(
              (element) => element.scrollHeight - element.clientHeight,
            );
            expect(tasksMax).toBeGreaterThan(60);
            await list.evaluate(setScrollOffset, 60);
            await settledBunnyOffsets(list, null);
            await activateBunnyInput(session, input, button("事项"));
            list = await bunnyScroller(button("Bunny Docs"));
            expect((await settledBunnyOffsets(list, null)).top).toBe(120);
            const top = await topBar.boundingBox();
            const spaces = await scrollBunnyContent({
              page,
              session,
              scroller: list,
              content: button("Bunny Docs"),
              input,
              direction: 1,
            });
            expect(await topBar.boundingBox()).toEqual(top);
            expect(await readSelected("事项")).toBe("Bunny Docs");
            await activateBunnyInput(session, input, button("任务"));
            list = await bunnyScroller(button("查看任务详情 Preserve task 0"));
            expect((await settledBunnyOffsets(list, null)).top).toBe(60);
            const tasks = await scrollBunnyContent({
              page,
              session,
              scroller: list,
              content: button("查看任务详情 Preserve task 0"),
              input,
              direction: 1,
            });
            expect(await topBar.boundingBox()).toEqual(top);
            expect(await readSelected("任务")).toBe("Bunny Docs");
            await activateBunnyInput(session, input, button("事项"));
            list = await bunnyScroller(button("Bunny Docs"));
            const spacesAfter = await settledBunnyOffsets(list, null);
            expect(spacesAfter.top).toBe(spaces.after.top);
            gestureEvidence.push({
              viewport: viewport.width,
              input,
              spacesMax,
              tasksMax,
              spaces,
              tasks,
              spacesAfter,
              observedSelection: await readSelected("事项"),
              seededId: spaceId,
            });
            await list.evaluate(setScrollOffset, 0);
            await list.dispose();
          }
        }
        await testInfo.attach("bunny-explicit-view-gestures", {
          body: JSON.stringify(gestureEvidence),
          contentType: "application/json",
        });
        await page.mouse.move(380, 10);
        await page.setViewportSize(WIDE_VIEWPORT);
        await page.mouse.move(1000, 10);
        await expect(page.getByTestId("hover-card-workspace-host")).toHaveCount(0);
        await activateBunnyInput(session, "trackpad", button("任务"));
        await expectTasks();
        // /bunny enables the chief (which may close the idle session); run it last.
        await runSlashCommand("/bunny");
        await expectSpaces();
        expect(await readSelected("事项")).toBe("Bunny Docs");
        await capture(page, testInfo, "bunny-explicit-view-preserved");
      } finally {
        await session.detach();
      }
    },
    async (targetPage, input) => {
      fixtureWorkspace = input.workspaceId;
      await submitMessage(targetPage, "/space ");
    },
  );
});

async function readDeleteOverlayState(
  page: Page,
  scroller: Awaited<ReturnType<typeof bunnyScroller>>,
  header: ReturnType<Page["getByRole"]>,
  target: ReturnType<Page["getByRole"]>,
  dialog: ReturnType<Page["getByText"]>,
  cancel: ReturnType<Page["getByRole"]>,
  label: string,
) {
  const roots = await scroller.evaluate((element) => {
    const ancestors: {
      tag: string;
      id: string | null;
      testId: string | null;
      left: number;
      top: number;
      scrollWidth: number;
      clientWidth: number;
      overflowX: string;
      overflowY: string;
    }[] = [];
    for (let node = element.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      ancestors.push({
        tag: node.tagName,
        id: node.id || null,
        testId: node.getAttribute("data-testid"),
        left: node.scrollLeft,
        top: node.scrollTop,
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
        overflowX: style.overflowX,
        overflowY: style.overflowY,
      });
    }
    const root = document.scrollingElement;
    return {
      window: [window.scrollX, window.scrollY],
      scrollingElement: root
        ? {
            tag: root.tagName,
            left: root.scrollLeft,
            top: root.scrollTop,
            scrollWidth: root.scrollWidth,
            clientWidth: root.clientWidth,
          }
        : null,
      ancestors,
    };
  });
  const active = await page.evaluate(() => {
    const element = document.activeElement as HTMLElement | null;
    const button = element?.closest?.('[role="button"]') as HTMLElement | null;
    let activeLabel: string | null = null;
    if (button)
      activeLabel = button.getAttribute("aria-label") ?? button.textContent?.trim() ?? null;
    return {
      tag: element?.tagName ?? null,
      role: element?.getAttribute("role") ?? null,
      label: activeLabel,
      text: element?.textContent?.trim().slice(0, 80) ?? null,
    };
  });
  const headerBox = (await header.isVisible().catch(() => false))
    ? await header.boundingBox().catch(() => null)
    : null;
  const targetBox = (await target.isVisible().catch(() => false))
    ? await target.boundingBox().catch(() => null)
    : null;
  const cancelBox = (await cancel.isVisible().catch(() => false))
    ? await cancel.boundingBox().catch(() => null)
    : null;
  const dialogVisible = await dialog.isVisible().catch(() => false);
  return { label, time: Date.now(), dialogVisible, active, roots, headerBox, targetBox, cancelBox };
}

async function activateDeleteOverlayControl(
  session: CDPSession,
  page: Page,
  scroller: Awaited<ReturnType<typeof bunnyScroller>>,
  input: (typeof bunnyInputs)[number],
  control: ReturnType<Page["getByRole"]>,
  onPrepared?: (hit: {
    point: { x: number; y: number };
    matched: boolean;
    targetLabel: string | null;
    hitLabel: string | null;
    hitTag: string | null;
    bounds: { x: number; y: number; width: number; height: number };
  }) => Promise<void>,
) {
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: input === "touchscreen" });
  await control.scrollIntoViewIfNeeded();
  await settledBunnyOffsets(scroller, null);
  const hit = await control.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    const actual = document.elementFromPoint(point.x, point.y);
    const hitButton = actual?.closest('[role="button"]') as HTMLElement | null;
    return {
      point,
      matched: element.contains(actual),
      targetLabel: element.getAttribute("aria-label") ?? element.textContent?.trim() ?? null,
      hitLabel: hitButton?.getAttribute("aria-label") ?? hitButton?.textContent?.trim() ?? null,
      hitTag: actual?.tagName ?? null,
      bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
    };
  });
  if (onPrepared) await onPrepared(hit);
  expect(hit.matched).toBe(true);
  if (input === "touchscreen") {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [hit.point],
    });
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } else {
    await page.mouse.click(hit.point.x, hit.point.y);
  }
  return {
    ...hit,
    dispatchedPoint: hit.point,
    dispatchMethod: input === "touchscreen" ? "cdp-touch" : "mouse-click",
  };
}
test("Bunny input delta delete overlay", async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  const gate = await installDaemonWebSocketGate(page);
  const confirmClient = await confirmBunnyInputHost(page, testInfo);
  await withBunnyPanel(page, async ({ client, workspaceId, spaceId, agentId }) => {
    await confirmClient();
    const button = (name: string) => bunnyInputButton(page, name);
    const titles = Array.from({ length: 6 }, (_, index) => "Overlay task " + index);
    const tasks: ReturnType<typeof createAssignment.output.parse>[] = [];
    for (const title of titles) {
      tasks.push(
        createAssignment.output.parse(
          await client.invokePluginRpc("bunny", createAssignment.name, {
            workspaceId,
            spaceId,
            agentId,
            title,
            brief: "Emit a synthetic turn failure",
          }),
        ),
      );
    }
    await button("Bunny Docs").click();
    await button("任务").click();
    await expect(page.getByText(/实现 · 失败/)).toHaveCount(titles.length);
    const session = await page.context().newCDPSession(page);
    async function sendGesture(
      input: (typeof bunnyInputs)[number],
      gesture: "tap" | "scroll",
      point: { x: number; y: number },
    ) {
      await session.send("Emulation.setTouchEmulationEnabled", {
        enabled: input === "touchscreen",
      });
      if (input === "touchscreen") {
        await session.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [point],
        });
        if (gesture === "scroll") {
          for (const distance of [20, 45, 65]) {
            await session.send("Input.dispatchTouchEvent", {
              type: "touchMove",
              touchPoints: [{ x: point.x, y: Math.max(1, point.y - distance) }],
            });
          }
        }
        await session.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
      } else if (gesture === "tap") {
        await page.mouse.click(point.x, point.y);
      } else {
        await page.mouse.move(point.x, point.y);
        await page.mouse.wheel(0, 120);
      }
    }
    const header = page.getByRole("button", { name: /^▾ .* · 6$/ });
    const collapsedHeader = page.getByRole("button", { name: /^▸ .* · 6$/ });
    const targetTitle = titles[titles.length - 1];
    const target = button("删除任务 " + targetTitle);
    const dialog = page.getByText("删除任务「" + targetTitle + "」？", { exact: true });
    const cancel = button("取消");
    const selection = page.getByRole("button", { name: "全部事项", exact: true });
    const expectedOrder = titles.map((title) => "查看任务详情 " + title);
    const taskOrder = () =>
      page.getByRole("button", { name: /^查看任务详情 Overlay task / }).evaluateAll((elements) => {
        const labels: string[] = [];
        for (const element of elements) labels.push(element.getAttribute("aria-label") ?? "");
        return labels;
      });
    const list = await bunnyScroller(header);
    await settledBunnyOffsets(list, null);
    const events: Record<string, unknown>[] = [];
    const record = async (label: string, extra: Record<string, unknown> = {}) => {
      events.push({
        ...(await readDeleteOverlayState(page, list, header, target, dialog, cancel, label)),
        ...extra,
      });
    };
    async function attachOverlayFailure(
      width: number,
      input: string,
      gesture: string,
      branchStart: number,
      firstError: unknown,
    ) {
      const prefix = "delete-overlay-failure-" + width + "-" + input + "-" + gesture;
      const payload = {
        width,
        input,
        gesture,
        firstError:
          firstError instanceof Error
            ? (firstError.stack ?? firstError.message)
            : String(firstError),
        events: events.slice(branchStart),
      };
      try {
        await testInfo.attach(prefix, {
          body: JSON.stringify(payload),
          contentType: "application/json",
        });
      } catch (attachError) {
        console.error("delete-overlay failure evidence attach failed", attachError);
      }
      try {
        const screenshot = await page.screenshot({ timeout: 5000 });
        await testInfo.attach(prefix + "-screenshot", {
          body: screenshot,
          contentType: "image/png",
        });
      } catch (screenshotError) {
        console.error("delete-overlay failure screenshot failed", screenshotError);
      }
    }
    await record("initial");
    function headerPoint() {
      return header.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return { x: rect.right - 6, y: rect.y + rect.height / 2 };
      });
    }
    async function runOverlayGesture(
      width: number,
      input: (typeof bunnyInputs)[number],
      gesture: "tap" | "scroll",
    ) {
      const branchStart = events.length;
      const activateLocal = async (
        control: ReturnType<Page["getByRole"]>,
        label: string,
        controlName: string,
      ) => {
        const hit = await activateDeleteOverlayControl(
          session,
          page,
          list,
          input,
          control,
          async (prepared) => {
            await record("prepared-" + label, {
              width,
              gesture,
              control: controlName,
              hit: prepared,
            });
          },
        );
        await record("dispatched-" + label, {
          width,
          gesture,
          control: controlName,
          hit,
        });
        return hit;
      };
      try {
        if (await collapsedHeader.isVisible()) {
          await record("before-expand", { width, gesture });
          await activateLocal(collapsedHeader, "expand", "collapse-header");
          await expect(header).toBeVisible();
        }
        await expect(header).toBeVisible();
        await target.scrollIntoViewIfNeeded();
        await expect(header).toBeInViewport();
        await expect(target).toBeVisible();
        await record("before-open", { width, gesture });
        const openHit = await activateLocal(target, "open", "delete-target");
        await record("after-open-dispatch", { width, gesture, hit: openHit });
        await expect(dialog).toBeVisible();
        await record("after-open", { width, gesture, hit: openHit });
        const point = await headerPoint();
        const stateOpen = await settledBunnyOffsets(list, null);
        function hitsHeader(element: HTMLElement, location: typeof point) {
          return element.contains(document.elementFromPoint(location.x, location.y));
        }
        expect(await header.evaluate(hitsHeader, point)).toBe(false);
        await record("before-first-cancel", { width, gesture });
        const firstCancelHit = await activateLocal(cancel, "first-cancel", "cancel");
        await record("after-first-cancel-dispatch", { width, gesture, hit: firstCancelHit });
        await expect(dialog).toHaveCount(0);
        await record("after-first-cancel", { width, gesture, hit: firstCancelHit });
        expect(await header.evaluate(hitsHeader, point)).toBe(true);
        const settledFirstCancel = await settledBunnyOffsets(list, null);
        await record("settled-first-cancel", { width, gesture, state: settledFirstCancel });
        expect(settledFirstCancel).toEqual(stateOpen);
        const baseline = await list.evaluate(scrollOffset);
        const orderBefore = await taskOrder();
        expect([...orderBefore].sort()).toEqual([...expectedOrder].sort());
        const selectionBefore = await selection.textContent();
        async function assertIdentity() {
          expect(await header.evaluate(hitsHeader, point)).toBe(true);
          expect(await taskOrder()).toEqual(orderBefore);
          expect(await selection.textContent()).toBe(selectionBefore);
          await expect(page.getByText(/派到「Bunny Docs」/)).toHaveCount(1);
        }
        if (gesture === "scroll") {
          await sendGesture(input, "scroll", point);
          await expect.poll(() => list.evaluate(scrollOffset)).toBeGreaterThan(baseline);
          await settledBunnyOffsets(list, null);
          await list.evaluate(setScrollOffset, baseline);
          await settledBunnyOffsets(list, null);
          expect(await list.evaluate(scrollOffset)).toBe(baseline);
        } else {
          expect(await header.evaluate(hitsHeader, point)).toBe(true);
        }
        await settledBunnyOffsets(list, null);
        expect(await headerPoint()).toEqual(point);
        await assertIdentity();
        await record("before-reopen", { width, gesture });
        const reopenHit = await activateLocal(target, "reopen", "delete-target");
        await expect(dialog).toBeVisible();
        await record("after-reopen", { width, gesture, hit: reopenHit });
        expect(await headerPoint()).toEqual(point);
        expect(await header.evaluate(hitsHeader, point)).toBe(false);
        const stateBefore = await settledBunnyOffsets(list, null);
        await record("settled-reopen", { width, gesture, state: stateBefore });
        expect(stateBefore).toEqual(stateOpen);
        await capture(page, testInfo, "delete-overlay-open-" + width + "-" + input + "-" + gesture);
        await record("before-blocked-gesture", { width, gesture });
        await sendGesture(input, gesture, point);
        const dismissedByBackdrop = !(await dialog.isVisible());
        if (!dismissedByBackdrop) await expect(dialog).toBeVisible();
        expect(await settledBunnyOffsets(list, null)).toEqual(stateBefore);
        await record("after-blocked-gesture", { width, gesture, dismissedByBackdrop });
        await expect(header).toHaveCount(1);
        expect(await taskOrder()).toEqual(orderBefore);
        expect(await selection.textContent()).toBe(selectionBefore);
        await capture(
          page,
          testInfo,
          "delete-overlay-blocked-" + width + "-" + input + "-" + gesture,
        );
        if (dismissedByBackdrop) {
          await record("before-backdrop-reopen", { width, gesture });
          const backdropHit = await activateLocal(target, "backdrop-reopen", "delete-target");
          await expect(dialog).toBeVisible();
          await record("after-backdrop-reopen", { width, gesture, hit: backdropHit });
        }
        await record("before-final-cancel", { width, gesture });
        const finalCancelHit = await activateLocal(cancel, "final-cancel", "cancel");
        await record("after-final-cancel-dispatch", { width, gesture, hit: finalCancelHit });
        await expect(dialog).toHaveCount(0);
        await record("after-final-cancel", { width, gesture, hit: finalCancelHit });
        const settledFinalCancel = await settledBunnyOffsets(list, null);
        await record("settled-final-cancel", { width, gesture, state: settledFinalCancel });
        expect(settledFinalCancel).toEqual(stateBefore);
        await assertIdentity();
        let recovery: unknown;
        if (gesture === "scroll") {
          await sendGesture(input, "scroll", point);
          await expect.poll(() => list.evaluate(scrollOffset)).toBeGreaterThan(baseline);
          recovery = await settledBunnyOffsets(list, null);
          await list.evaluate(setScrollOffset, baseline);
          await settledBunnyOffsets(list, null);
        } else {
          await sendGesture(input, "tap", point);
          await expect(collapsedHeader).toBeVisible();
          await record("before-recovery-expand", { width, gesture });
          const recoveryExpandHit = await activateLocal(
            collapsedHeader,
            "recovery-expand",
            "collapse-header",
          );
          await expect(header).toBeVisible();
          await record("after-recovery-expand", { width, gesture, hit: recoveryExpandHit });
          await list.evaluate(setScrollOffset, stateBefore.top);
          recovery = await settledBunnyOffsets(list, null);
        }
        expect(await headerPoint()).toEqual(point);
        await assertIdentity();
        expect(
          gate
            .getClientRequests("plugin.rpc.invoke.request")
            .filter(
              (request) => "method" in request && request.method === "bunny.assignment.delete",
            ),
        ).toHaveLength(0);
        await testInfo.attach("delete-overlay-" + width + "-" + input + "-" + gesture, {
          body: JSON.stringify({
            point,
            stateOpen,
            stateBefore,
            orderBefore,
            selectionBefore,
            recovery,
            dismissedByBackdrop,
            events: events.slice(branchStart),
            ids: tasks.map((task) => task.id),
          }),
          contentType: "application/json",
        });
      } catch (error) {
        await attachOverlayFailure(width, input, gesture, branchStart, error);
        throw error;
      }
    }
    try {
      for (const viewport of bunnyInputViewports) {
        await page.setViewportSize(viewport);
        for (const input of bunnyInputs) {
          for (const gesture of ["tap", "scroll"] as const) {
            await runOverlayGesture(viewport.width, input, gesture);
          }
        }
        await capture(page, testInfo, "delete-overlay-released-" + viewport.width);
      }
    } finally {
      await list.dispose();
      await session.detach();
    }
  });
});

test("Bunny input delta brief retry", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  const gate = await installDaemonWebSocketGate(page);
  const confirmClient = await confirmBunnyInputHost(page, testInfo);
  await withBunnyPanel(page, async ({ client, workspaceId, spaceId, agentId }) => {
    await confirmClient();
    const neighbor = await seedWorkspace({ repoPrefix: "bunny-retry-neighbor-" });
    const button = (name: string) => bunnyInputButton(page, name);
    const matter = async (target: string, name: string) =>
      createSpace.output.parse(
        await client.invokePluginRpc("bunny", createSpace.name, {
          workspaceId: target,
          name,
          goal: "Keep independent briefs",
        }),
      );
    const session = await page.context().newCDPSession(page);
    try {
      const local = await matter(workspaceId, "Local brief control");
      const other = await matter(neighbor.workspaceId, "Other workspace brief control");
      await client.invokePluginRpc("bunny", writeContext.name, {
        workspaceId,
        spaceId,
        revision: 1,
        context: "Emit a synthetic turn failure.",
      });
      const task = createAssignment.output.parse(
        await client.invokePluginRpc("bunny", createAssignment.name, {
          workspaceId,
          spaceId,
          agentId,
          title: "Trigger retry",
          brief: "Check the guide",
        }),
      );
      await button("Bunny Docs").click();
      const retry = button("重试更新简报");
      const home = process.env.E2E_PASEO_HOME!;
      assertOutsideGitCheckout(home);
      const ledgerPath = path.join(home, "plugin-settings", "bunny", "data", "ledger.json");
      const ledger = () => readFile(ledgerPath, "utf8").then((raw) => JSON.parse(raw).workspaces);
      const ledgerSignature = async () => {
        const info = await stat(ledgerPath);
        return `${info.ino}:${info.mtimeMs}:${info.size}`;
      };
      interface LedgerSpaceShape {
        id: string;
        context?: string;
        revision?: number;
        briefRefresh?: { state?: string };
      }
      function spaceById(spaces: unknown, id: string): LedgerSpaceShape | undefined {
        if (!Array.isArray(spaces)) return undefined;
        for (const space of spaces as LedgerSpaceShape[]) if (space.id === id) return space;
        return undefined;
      }
      await expect(retry).toBeVisible({ timeout: 30_000 });
      const initial = await ledger();
      const locals = initial[workspaceId].assignments;
      const targetBefore = spaceById(initial[workspaceId].spaces, spaceId)!;
      const localCount = initial[workspaceId].spaces.length;
      const neighborCount = initial[neighbor.workspaceId].spaces.length;
      const requests = () =>
        gate
          .getClientRequests("plugin.rpc.invoke.request")
          .filter((request) => "method" in request && request.method === "bunny.space.brief.retry");
      let count = 0;
      for (const viewport of bunnyInputViewports) {
        await page.setViewportSize(viewport);
        for (const input of bunnyInputs) {
          await gate.holdNextClientRequest("plugin.rpc.invoke.request");
          await activateBunnyInput(session, input, retry);
          await gate.waitForHeldClientRequest();
          const beforeRelease = await ledgerSignature();
          try {
            await expect.poll(() => requests().length).toBe(++count);
            expect(requests().at(-1)).toMatchObject({ input: { workspaceId, spaceId } });
          } finally {
            gate.releaseHeldClientRequest();
          }
          await expect
            .poll(
              async () => {
                const current = await ledger();
                const job = spaceById(current[workspaceId].spaces, spaceId)?.briefRefresh;
                return {
                  state: job?.state ?? null,
                  changed: (await ledgerSignature()) !== beforeRelease,
                };
              },
              { timeout: 30_000, intervals: [10] },
            )
            .toEqual({ state: "failed", changed: true });
          await expect(retry).toBeVisible();
          await expect(retry).toBeEnabled();
          expect(requests()).toHaveLength(count);
          expect(requests().at(-1)).toMatchObject({ input: { workspaceId, spaceId } });
          const after = await ledger();
          expect(Object.keys(after).sort()).toEqual(Object.keys(initial).sort());
          expect(spaceById(after[workspaceId].spaces, local.id)).toEqual(local);
          expect(spaceById(after[neighbor.workspaceId].spaces, other.id)).toEqual(other);
          expect(after[neighbor.workspaceId]).toEqual(initial[neighbor.workspaceId]);
          expect(after[workspaceId].assignments).toEqual(locals);
          expect(after[workspaceId].assignments.length).toBe(locals.length);
          expect(after[workspaceId].spaces.length).toBe(localCount);
          expect(after[neighbor.workspaceId].spaces.length).toBe(neighborCount);
          expect(after[workspaceId].assignments.map((item: { id: string }) => item.id)).toContain(
            task.id,
          );
          const targetAfter = spaceById(after[workspaceId].spaces, spaceId)!;
          expect({
            context: targetAfter.context,
            revision: targetAfter.revision,
            state: targetAfter.briefRefresh?.state,
          }).toEqual({
            context: targetBefore.context,
            revision: targetBefore.revision,
            state: "failed",
          });
          await testInfo.attach("brief-retry-state-" + viewport.width + "-" + input, {
            body: JSON.stringify({
              workspaceId,
              spaceId,
              neighbor: neighbor.workspaceId,
              taskId: task.id,
              requestCount: requests().length,
              target: { context: targetAfter.context, revision: targetAfter.revision },
              assignments: after[workspaceId].assignments.length,
              neighborUnchanged: true,
            }),
            contentType: "application/json",
          });
          await capture(page, testInfo, "brief-retry-" + viewport.width + "-" + input);
        }
      }
    } finally {
      await session.detach();
      await neighbor.cleanup();
    }
  });
});

test("Bunny input delta workflow mode", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  const gate = await installDaemonWebSocketGate(page);
  const confirmClient = await confirmBunnyInputHost(page, testInfo);
  await withBunnyPanel(page, async ({ client, workspaceId, agentId }) => {
    await confirmClient();
    const button = (name: string) => bunnyInputButton(page, name);
    const plugin = "agent-orchestration";
    const session = await page.context().newCDPSession(page);
    const trees: {
      id: string;
      name: string;
      directory: string;
      spaceId: string;
      matterName: string;
      script: string;
    }[] = [];
    let installed = false;
    try {
      const source = await client.installDirectoryPlugin(
        path.resolve(__dirname, "../../../../plugins", plugin),
      );
      installed = true;
      expect(source).toMatchObject({ id: plugin, status: "running" });
      await approveClientPluginsInUi(page, [plugin]);
      for (const index of [0, 1]) {
        const name = "Input worktree " + index;
        const tree = createBunnyWorkspace.output.parse(
          await client.invokePluginRpc("bunny", createBunnyWorkspace.name, {
            title: name,
            agentId,
            requestId: "input-worktree-" + index,
            worktree: { workspaceId, action: "branch-off", branchName: "input-tree-" + index },
          }),
        );
        if (!tree.directory) throw new Error("Expected isolated fixture checkout");
        const record = {
          id: tree.workspaceId,
          name,
          directory: tree.directory,
          spaceId: "",
          matterName: "Mode fixture matter " + index,
          script: "input-" + index + ".py",
        };
        trees.push(record);
        const matter = createSpace.output.parse(
          await client.invokePluginRpc("bunny", createSpace.name, {
            workspaceId: record.id,
            name: record.matterName,
            goal: "Retain the isolated draft",
          }),
        );
        record.spaceId = matter.id;
        await writeFile(
          path.join(record.directory, record.script),
          'print("Bunny mode fixture")\n',
          { flag: "wx" },
        );
        await client.invokePluginRpc("bunny", bindWorkflow.name, {
          workspaceId: record.id,
          spaceId: matter.id,
          agentId,
          path: record.script,
        });
      }
      async function openMatter(tree: (typeof trees)[number]) {
        await page.mouse.move(page.viewportSize()!.width - 2, 2);
        await button("事项").click();
        await button(tree.matterName).click();
        await button("任务").click();
        const taskLabel = page.getByText(
          new RegExp("派到「" + tree.matterName + "」· " + tree.name),
        );
        await expect(taskLabel).toBeVisible();
        const settledScroller = await bunnyScroller(taskLabel);
        await settledBunnyOffsets(settledScroller, null);
        await settledScroller.dispose();
      }
      const [first, second] = trees;
      const title = page.getByRole("textbox", { name: "标题", exact: true });
      await openMatter(first);
      await title.fill("First isolated draft");
      await openMatter(second);
      await title.fill("Second isolated draft");
      for (const viewport of bunnyInputViewports) {
        await page.setViewportSize(viewport);
        for (const input of bunnyInputs) {
          await openMatter(first);
          await activateBunnyInput(session, input, button("固定工作流"));
          await expect(page.getByText(first.script, { exact: true })).toBeVisible();
          await openMatter(second);
          await expect(title).toHaveValue("Second isolated draft");
          await expect(button("实现")).toBeVisible();
          await openMatter(first);
          await expect(title).toHaveValue("First isolated draft");
          await expect(page.getByText(first.script, { exact: true })).toBeVisible();
          await capture(page, testInfo, "workflow-mode-" + viewport.width + "-" + input);
          await activateBunnyInput(session, input, button("普通 Agent"));
          await expect(button("实现")).toBeVisible();
          await openMatter(second);
        }
      }
      expect(bunnyAssignmentRequests(gate)).toHaveLength(0);
      await testInfo.attach("workflow-mode-identities", {
        body: JSON.stringify(trees),
        contentType: "application/json",
      });
    } finally {
      try {
        for (const tree of trees.toReversed()) {
          expect(await findBunnyWorkspace(client, tree.name)).toMatchObject({
            id: tree.id,
            workspaceDirectory: tree.directory,
          });
          await cleanBunnyWorkspace(client, tree.name, "worktree", async (directory) => {
            expect(await realpath(tree.directory)).toBe(directory);
            await rm(path.join(directory, tree.script), { force: true });
          });
          await expect(lstat(tree.directory)).rejects.toMatchObject({ code: "ENOENT" });
        }
      } finally {
        if (installed) await client.removePlugin(plugin);
      }
      if (!page.isClosed()) await session.detach();
    }
  });
});

test("Bunny input delta workspace selection", async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  let neighborId: string | undefined;
  let fixtureWorkspaceId: string | undefined;
  const synthetics: Array<{
    id: string;
    name: string;
    creationSource?: "bunny" | "other";
    activityAt?: string;
  }> = [
    {
      id: "wks_sort_beta",
      name: "Beta newest",
      creationSource: "other",
      activityAt: "2026-12-26T00:00:00.000Z",
    },
    {
      id: "wks_sort_gamma",
      name: "Gamma same",
      creationSource: "other",
      activityAt: "2026-12-26T00:00:00.000Z",
    },
    {
      id: "wks_sort_delta",
      name: "Delta older",
      creationSource: "other",
      activityAt: "2026-12-25T00:00:00.000Z",
    },
    {
      id: "wks_sort_epoch",
      name: "Zulu epoch",
      creationSource: "other",
      activityAt: "1970-01-01T00:00:00.000Z",
    },
    {
      id: "wks_sort_invalid",
      name: "Alpha invalid",
      creationSource: "other",
      activityAt: "not-a-date",
    },
    {
      id: "wks_sort_missing",
      name: "Alpha missing",
      creationSource: "other",
    },
    {
      id: "wks_extra_bunny",
      name: "Bunny extra candidate",
      creationSource: "bunny",
      activityAt: "2026-12-24T00:00:00.000Z",
    },
    {
      id: "wks_extra_other",
      name: "Other extra candidate",
      creationSource: "other",
      activityAt: "2026-12-23T00:00:00.000Z",
    },
    {
      id: "wks_extra_unknown",
      name: "Unknown extra candidate",
      activityAt: "2026-12-22T00:00:00.000Z",
    },
  ];
  const sortingNames = [
    "Beta newest",
    "Gamma same",
    "Delta older",
    "Zulu epoch",
    "Alpha invalid",
    "Alpha missing",
  ];
  function decorate(workspace: FleetWorkspace): FleetWorkspace {
    if (workspace.id === neighborId) {
      return { ...workspace, creationSource: "bunny", source: "bunny" };
    }
    if (workspace.id === fixtureWorkspaceId) {
      return { ...workspace, creationSource: "other" };
    }
    return workspace;
  }
  function inject(workspaces: FleetWorkspace[]): FleetWorkspace[] {
    const base: FleetWorkspace[] = [];
    for (const workspace of workspaces) base.push(decorate(workspace));
    const template = base[0] ?? {
      segment: null,
      spaces: [],
      assignments: [],
      deliverables: [],
      decisions: [],
      attention: [],
      audit: [],
      reviewBatches: [],
    };
    const extra: FleetWorkspace[] = [];
    for (const entry of synthetics) {
      let exists = false;
      for (const workspace of base) if (workspace.id === entry.id) exists = true;
      if (exists) continue;
      extra.push({
        ...template,
        id: entry.id,
        name: entry.name,
        directory: null,
        source: entry.creationSource === "bunny" ? "bunny" : undefined,
        creationSource: entry.creationSource,
        activityAt: entry.activityAt,
        segment: null,
        spaces: [],
        assignments: [],
        deliverables: [],
        decisions: [],
        attention: [],
        audit: [],
        reviewBatches: [],
      });
    }
    return [...base, ...extra];
  }
  function routeSocket(socket: WebSocketRoute) {
    const server = socket.connectToServer();
    const assemble = createWsFrameAssembler();
    function receive(raw: string | Buffer) {
      const frame = assemble(raw);
      if (!frame) return;
      const envelope = frame.text ? JSON.parse(frame.text) : undefined;
      const message = envelope?.message ?? envelope;
      const event: BunnyEvent | undefined =
        message?.type === "plugin.rpc.event" ? message.payload.event : undefined;
      if (event?.type === "snapshot") {
        message.payload.event = { ...event, workspaces: inject(event.workspaces) };
      } else if (event?.type === "workspace") {
        message.payload.event = { ...event, workspace: decorate(event.workspace) };
      } else {
        sendWsFrames(socket, frame.frames);
        return;
      }
      socket.send(JSON.stringify(envelope));
    }
    server.onMessage(receive);
  }
  await page.routeWebSocket(daemonWsRoutePattern(), routeSocket);
  const confirmClient = await confirmBunnyInputHost(page, testInfo);
  await withBunnyPanel(page, async ({ client, workspaceId }) => {
    await confirmClient();
    fixtureWorkspaceId = workspaceId;
    const button = (name: string) => bunnyInputButton(page, name);
    const title = "Same name workspace";
    const session = await page.context().newCDPSession(page);
    const neighbor = await seedWorkspace({ repoPrefix: "bunny-input-selection-" });
    neighborId = neighbor.workspaceId;
    try {
      await client.setWorkspaceTitle(workspaceId, title);
      await client.invokePluginRpc("bunny", createSpace.name, {
        workspaceId: neighbor.workspaceId,
        name: "Neighbor identity matter",
        goal: "Identify same-name workspace",
      });
      await client.setWorkspaceTitle(neighbor.workspaceId, title);
      expect(neighbor.workspaceId).not.toBe(workspaceId);
      const panel = page.getByTestId("plugin-panel-safe-area");
      const candidate = (name: string) => panel.getByRole("button", { name, exact: true });
      const own = panel
        .getByRole("button", { name: title, exact: true })
        .filter({ hasText: "当前" });
      const other = panel
        .getByRole("button", { name: title, exact: true })
        .filter({ hasNotText: "当前" });
      const search = page.getByRole("textbox", { name: "搜索工作区" });
      const picker = button("全部工作区").locator("..");
      const candidateOrder = async () => {
        const names = await picker.getByRole("button").evaluateAll((elements) => {
          const labels: string[] = [];
          for (const element of elements) labels.push(element.getAttribute("aria-label") ?? "");
          return labels;
        });
        const ordered: string[] = [];
        for (const name of names) if (sortingNames.includes(name)) ordered.push(name);
        return ordered;
      };
      async function expectCurrentMatter() {
        await expect(button("Bunny Docs")).toBeVisible();
        await expect(button("Neighbor identity matter")).toHaveCount(0);
      }
      async function expectOtherMatter() {
        await expect(button("Neighbor identity matter")).toBeVisible();
        await expect(button("Bunny Docs")).toHaveCount(0);
      }
      async function expectBunnyCandidates() {
        await expect(other).toBeVisible();
        await expect(candidate("Bunny extra candidate")).toBeVisible();
        await expect(own).toHaveCount(0);
        await expect(candidate("Other extra candidate")).toHaveCount(0);
        await expect(candidate("Unknown extra candidate")).toHaveCount(0);
        await expect(candidate("Alpha missing")).toHaveCount(0);
      }
      async function expectOtherCandidates() {
        await expect(own).toBeVisible();
        await expect(candidate("Other extra candidate")).toBeVisible();
        await expect(other).toHaveCount(0);
        await expect(candidate("Bunny extra candidate")).toHaveCount(0);
        await expect(candidate("Unknown extra candidate")).toHaveCount(0);
        await expect(candidate("Alpha missing")).toBeVisible();
      }
      async function expectAllCandidates() {
        await expect(own).toBeVisible();
        await expect(other).toBeVisible();
        await expect(candidate("Bunny extra candidate")).toBeVisible();
        await expect(candidate("Other extra candidate")).toBeVisible();
        await expect(candidate("Unknown extra candidate")).toBeVisible();
        await expect(candidate("Alpha missing")).toBeVisible();
        expect(await candidateOrder()).toEqual(sortingNames);
      }
      async function expectEmptySearchRestores(assertCandidates: () => Promise<void>) {
        await search.fill("No possible workspace");
        await expect(page.getByText("没有匹配的工作区。")).toBeVisible();
        await expectCurrentMatter();
        await search.clear();
        await expect(page.getByText("没有匹配的工作区。")).toHaveCount(0);
        await assertCandidates();
        await expectCurrentMatter();
      }
      for (const viewport of bunnyInputViewports) {
        await page.setViewportSize(viewport);
        for (const input of bunnyInputs) {
          await activateBunnyInput(session, input, button("全部来源"));
          await expect(own).toBeVisible();
          await expect(other).toBeVisible();
          await activateBunnyInput(session, input, own);
          await expectCurrentMatter();
          await activateBunnyInput(session, input, button("Bunny 创建"));
          await expectBunnyCandidates();
          await expectCurrentMatter();
          await expectEmptySearchRestores(expectBunnyCandidates);
          await activateBunnyInput(session, input, button("非 Bunny 创建"));
          await expectOtherCandidates();
          await expectCurrentMatter();
          await expectEmptySearchRestores(expectOtherCandidates);
          await activateBunnyInput(session, input, button("全部来源"));
          await expectAllCandidates();
          await expectCurrentMatter();
          await expectEmptySearchRestores(expectAllCandidates);
          await testInfo.attach("workspace-identity-" + viewport.width + "-" + input, {
            body: JSON.stringify({
              selected: workspaceId,
              neighbor: neighbor.workspaceId,
              sources: { bunny: "bunny", other: "other", unknown: "unknown" },
              order: await candidateOrder(),
              synthetic: synthetics.map(({ id, name, creationSource, activityAt }) => ({
                id,
                name,
                creationSource: creationSource ?? "unknown",
                activityAt: activityAt ?? null,
              })),
            }),
            contentType: "application/json",
          });
          await capture(page, testInfo, "workspace-identity-" + viewport.width + "-" + input);
          await activateBunnyInput(session, input, other);
          await expectOtherMatter();
        }
      }
      await testInfo.attach("workspace-identity-ids", {
        body: JSON.stringify({ selected: workspaceId, neighbor: neighbor.workspaceId }),
        contentType: "application/json",
      });
    } finally {
      await session.detach();
      await neighbor.cleanup();
    }
  });
});

test.describe("plugin workspace panels and Command Center", () => {
  test.describe.configure({ timeout: 240_000 });

  function bunnyScrollLimit(element: HTMLElement) {
    return element.scrollHeight - element.clientHeight;
  }

  function bunnyScrollRoom(element: HTMLElement) {
    return {
      up: element.scrollTop,
      down: element.scrollHeight - element.clientHeight - element.scrollTop,
    };
  }

  function bunnyScrollHit(element: HTMLElement, point: { x: number; y: number }) {
    return element.contains(document.elementFromPoint(point.x, point.y));
  }

  test("Bunny adapts its task cards and dispatch form to narrow touch viewports", async ({
    page,
  }, testInfo) => {
    const gate = await installDaemonWebSocketGate(page);
    await page.emulateMedia({ colorScheme: "dark" });
    function browserDate(value: string) {
      return new Intl.DateTimeFormat("sv-SE", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(value));
    }
    await withBunnyPanel(page, async ({ client, workspaceId, spaceId, agentId }) => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const title = page.getByRole("textbox", { name: "标题", exact: true });
      const longTitle = "A".repeat(120);
      const names = [longTitle, "Second task"];
      const createdAt = [];
      for (const name of names) {
        const task = createAssignment.output.parse(
          await client.invokePluginRpc("bunny", createAssignment.name, {
            workspaceId,
            agentId,
            spaceId,
            title: name,
            brief: "Check the pane layout",
            role: "worker",
          }),
        );
        createdAt.push(task.createdAt);
      }
      await button("Bunny Docs").click();
      await button("打开派发表单").click();
      await title.fill("Keep this draft");
      const dates = [];
      for (const value of createdAt) dates.push(await page.evaluate(browserDate, value));
      expect(dates[0]).toBe(dates[1]);
      const dateHeader = button(`▾ ${dates[0]} · 2`);
      const dateGroup = dateHeader.locator("..");
      const first = dateGroup.getByText(longTitle, { exact: true });
      const second = dateGroup.getByText("Second task", { exact: true });
      const progress = page.getByRole("progressbar", { name: "已完成任务" });
      await expect(progress).toHaveAttribute("aria-valuemax", "2");
      await expect(first).toBeVisible();
      await expect(second).toBeVisible();
      const wideFirst = await first.boundingBox();
      const wideSecond = await second.boundingBox();
      expect(wideFirst!.x).not.toBe(wideSecond!.x);
      await button("交付物").click();
      await button("任务").click();
      await progress.scrollIntoViewIfNeeded();
      await capture(page, testInfo, "bunny-orbit-wide-dark");

      await page.emulateMedia({ colorScheme: "light" });
      const touch = await page.context().newCDPSession(page);
      await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true });
      const cardsFitInOneColumn = async () => {
        const a = await first.boundingBox();
        const b = await second.boundingBox();
        const { width } = page.viewportSize()!;
        return Boolean(a && b && Math.abs(a.x - b.x) < 1 && a.x + a.width <= width);
      };
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await button("交付物").click();
        const tasksTab = button("任务");
        const bounds = await tasksTab.boundingBox();
        expect(bounds).not.toBeNull();
        const point = { x: bounds!.x + bounds!.width / 2, y: bounds!.y + bounds!.height / 2 };
        await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await expect(title).toBeVisible();
        await expect(title).toHaveValue("Keep this draft");
        await expect.poll(cardsFitInOneColumn).toBe(true);
        await capture(page, testInfo, `bunny-orbit-${width}-light`);
        await progress.scrollIntoViewIfNeeded();
        const list = await bunnyScroller(progress);
        const dispatchTarget = page.getByText(/派到「Bunny Docs」/);
        const notes = page.getByRole("textbox", { name: "说明", exact: true });
        await button("打开派发表单").click();
        await notes.fill("Keep these dispatch notes");
        await title.scrollIntoViewIfNeeded();
        const form = await bunnyScroller(title);
        expect(
          await form.evaluate(isNestedBunnyScroller, list),
          "The dispatch form must scroll independently inside the task content",
        ).toBe(true);
        await form.evaluate(setScrollOffset, 0);
        const header = button("打开派发表单");
        const headerBefore = await header.boundingBox();
        const formReading = await scrollBunnyContent({
          page,
          session: touch,
          content: dispatchTarget,
          scroller: form,
          outer: list,
          input: "touchscreen",
          direction: 1,
        });
        expect(await header.boundingBox()).toEqual(headerBefore);
        await expect(title).toHaveValue("Keep this draft");
        await expect(notes).toHaveValue("Keep these dispatch notes");
        await expect(dispatchTarget).toContainText("Bunny Docs");
        const readings = [];
        for (const input of ["trackpad", "touchscreen"] as const) {
          await progress.scrollIntoViewIfNeeded();
          readings.push(
            await scrollBunnyContent({
              page,
              session: touch,
              content: progress,
              scroller: list,
              outer: form,
              input,
              direction: 1,
            }),
          );
          await expect(title).toHaveValue("Keep this draft");
          await expect(dateHeader).toBeVisible();
          await expect(first).toBeVisible();
          await expect(second).toBeVisible();
          await expect(page.getByText(/派到「Bunny Docs」/)).toBeVisible();
        }
        await form.evaluate(setScrollOffset, await form.evaluate(bunnyScrollLimit));
        await list.evaluate(setScrollOffset, 24);
        const boundaryReadings = [];
        for (const direction of [1, -1] as const) {
          const limit = await form.evaluate(bunnyScrollLimit);
          for (const content of [button("派发任务"), title]) {
            if (direction > 0 || (await form.evaluate(scrollOffset)) === 0) break;
            await scrollBunnyContent({
              page,
              session: touch,
              content,
              scroller: form,
              outer: list,
              input: "touchscreen",
              direction,
            });
          }
          const before = await settledBunnyOffsets(form, list);
          expect(before.top).toBe(direction > 0 ? limit : 0);
          const room = await list.evaluate(bunnyScrollRoom);
          expect(direction > 0 ? room.down : room.up).toBeGreaterThan(0);
          const heading = await header.boundingBox();
          const formBounds = await form.boundingBox();
          if (!formBounds) throw new Error("Expected a visible dispatch scroller");
          const boundaryPoint = { x: formBounds.x + 5, y: formBounds.y + formBounds.height / 2 };
          expect(await form.evaluate(bunnyScrollHit, boundaryPoint)).toBe(true);
          const shot = `bunny-dispatch-boundary-${width}-${direction}`;
          await capture(page, testInfo, `${shot}-before`);
          await touch.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [boundaryPoint],
          });
          for (const delta of [30, 60, 90]) {
            await touch.send("Input.dispatchTouchEvent", {
              type: "touchMove",
              touchPoints: [{ x: boundaryPoint.x, y: boundaryPoint.y - direction * delta }],
            });
          }
          const during = await readBunnyOffsets(form, list);
          await capture(page, testInfo, `${shot}-during`);
          await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          const released = await readBunnyOffsets(form, list);
          const settled = await settledBunnyOffsets(form, list);
          expect([during, released, settled]).toEqual([before, before, before]);
          expect(await header.boundingBox()).toEqual(heading);
          boundaryReadings.push({
            direction,
            point: boundaryPoint,
            room,
            before,
            during,
            released,
            settled,
          });
          await capture(page, testInfo, `${shot}-settled`);
        }
        await testInfo.attach(`bunny-dispatch-boundaries-${width}`, {
          body: JSON.stringify(boundaryReadings),
          contentType: "application/json",
        });
        await expect(title).toHaveValue("Keep this draft");
        await expect(notes).toHaveValue("Keep these dispatch notes");
        await expect(dispatchTarget).toBeVisible();

        expectNoBunnyActions(gate);
        await testInfo.attach(`bunny-dispatch-touch-${width}`, {
          body: JSON.stringify(formReading),
          contentType: "application/json",
        });
        await form.dispose();
        await testInfo.attach(`bunny-list-input-${width}`, {
          body: JSON.stringify(readings),
          contentType: "application/json",
        });
        if (width === 320) await capture(page, testInfo, "bunny-orbit-320-light-scrolled");
        await list.dispose();
      }
      expectNoBunnyActions(gate);
      await touch.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
      const { earlier, later } = await seedBunnyMidnightGroups(workspaceId, spaceId, longTitle);
      expect(await client.reloadPlugin("bunny")).toMatchObject({ status: "running" });
      await page.setViewportSize(WIDE_VIEWPORT);
      await page.goto(buildAgentRoute(workspaceId, agentId));
      await runCommand(page, "Open Bunny");
      await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true });
      await button("Bunny Docs").click();
      const expanded = button(`▾ ${earlier} · 1`);
      const folded = button(`▸ ${earlier} · 1`);
      const dateHeaders = page.getByRole("button", { name: /^[▸▾] \d{4}-\d{2}-\d{2} · 1$/ });

      function deletionCount() {
        let count = 0;
        for (const request of gate.getClientRequests("plugin.rpc.invoke.request")) {
          if ("method" in request && request.method === "bunny.assignment.delete") count += 1;
        }
        return count;
      }

      function readDateHit(node: Element) {
        const { x, y, width, height } = node.getBoundingClientRect();
        const point = { x: x + width / 2, y: y + height / 2 };
        const actual = document.elementFromPoint(point.x, point.y);
        return {
          point,
          target: node.textContent,
          hitLabel: actual?.closest("[role=button]")?.textContent,
          matched: node.contains(actual),
        };
      }

      async function tapDate(header: typeof expanded) {
        await header.scrollIntoViewIfNeeded();
        const hit = await header.evaluate(readDateHit);
        expect(hit.matched).toBe(true);
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [hit.point],
        });
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        return hit;
      }

      function readEntryLabels(nodes: Element[]) {
        const labels: (string | null)[] = [];
        for (const node of nodes) labels.push(node.getAttribute("aria-label"));
        return labels;
      }

      async function checkDateGroup(width: number, view: "事项" | "任务") {
        await button(view).click();
        const matters = view === "事项";
        const targetTitle = matters ? "Previous day matter" : `查看任务详情 ${longTitle}`;
        const otherTitle = matters ? "Bunny Docs" : "查看任务详情 Second task";
        const entries = page.getByRole("button", {
          name: new RegExp(`^(?:${targetTitle}|${otherTitle})$`),
        });
        const chosen = matters ? button("Bunny Docs") : page.getByText(/派到「Bunny Docs」/);
        const settledScroller = await bunnyScroller(chosen);
        await settledBunnyOffsets(settledScroller, null);
        await settledScroller.dispose();
        const beforeDeletes = deletionCount();
        const expectedHeaders = [`▾ ${later} · 1`, `▾ ${earlier} · 1`];
        // Older task groups may begin collapsed. Open the target before measuring the two taps.
        if (await folded.isVisible()) await tapDate(folded);
        await expect(dateHeaders).toHaveText(expectedHeaders);
        await expect(entries).toHaveCount(2);
        await expect(chosen).toBeVisible();
        const entryOrder = await entries.evaluateAll(readEntryLabels);
        expect(entryOrder).toEqual([otherTitle, targetTitle]);
        const selection = await chosen.getAttribute("class");
        expect(selection).toBeTruthy();

        async function assertState(labels: string[], visible: (string | null)[]) {
          await expect(dateHeaders).toHaveText(labels);
          await expect(entries).toHaveCount(visible.length);
          expect(await entries.evaluateAll(readEntryLabels)).toEqual(visible);
          await expect(chosen).toBeVisible();
          await expect(chosen).toHaveAttribute("class", selection!);
          await expect(button("关闭任务详情")).toHaveCount(0);
          await expect(page.getByText(/^删除任务「.*」？$/)).toHaveCount(0);
          expect(deletionCount()).toBe(beforeDeletes);
          expect(page.viewportSize()?.width).toBe(width);
          return { headers: labels, entries: visible, selection };
        }

        const label = `bunny-midnight-${matters ? "matters" : "tasks"}-${width}`;
        const initial = await assertState(expectedHeaders, entryOrder);
        await capture(page, testInfo, `${label}-initial`);
        const collapseHit = await tapDate(expanded);
        const collapsed = await assertState([expectedHeaders[0], `▸ ${earlier} · 1`], [otherTitle]);
        await capture(page, testInfo, `${label}-collapsed`);
        const restoreHit = await tapDate(folded);
        const restored = await assertState(expectedHeaders, entryOrder);
        await capture(page, testInfo, `${label}-restored`);
        await testInfo.attach(label, {
          body: JSON.stringify({
            width,
            view,
            initial,
            collapseHit,
            collapsed,
            restoreHit,
            restored,
          }),
          contentType: "application/json",
        });
      }

      for (const viewport of [WIDE_VIEWPORT, COMPACT_VIEWPORT, { width: 320, height: 844 }]) {
        await page.setViewportSize(viewport);
        await checkDateGroup(viewport.width, "事项");
        await checkDateGroup(viewport.width, "任务");
      }
      expectNoBunnyActions(gate);
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        const formToggle = button("打开派发表单");
        await tapBunnyControl(touch, formToggle);
        const assignmentTitle = `Touch dispatch at ${width}`;
        await title.fill(assignmentTitle);
        const notes = page.getByRole("textbox", { name: "说明", exact: true });
        await notes.fill("Verify selected matter");
        const form = await bunnyScroller(title);
        const submit = button("派发任务");
        await title.focus();
        const reveal = {
          page,
          session: touch,
          scroller: form,
          input: "touchscreen",
          direction: 1,
        } as const;
        const readings = [await scrollBunnyContent({ ...reveal, content: title })];
        if ((await form.evaluate(scrollOffset)) < (await form.evaluate(bunnyScrollLimit))) {
          readings.push(await scrollBunnyContent({ ...reveal, content: notes }));
        }
        await testInfo.attach(`bunny-dispatch-button-geometry-${width}`, {
          body: JSON.stringify({
            viewport: page.viewportSize(),
            form: await form.boundingBox(),
            submit: await submit.boundingBox(),
            readings,
          }),
          contentType: "application/json",
        });
        await expect(submit).toBeInViewport({ ratio: 1 });
        const bounds = (await submit.boundingBox())!;
        const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
        expect(await form.evaluate(bunnyScrollHit, point)).toBe(true);
        const before = bunnyAssignmentRequests(gate).length;
        await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await expect(button(`查看任务详情 ${assignmentTitle}`)).toBeVisible();
        expect(bunnyAssignmentRequests(gate).slice(before)).toEqual([
          expect.objectContaining({
            input: expect.objectContaining({
              workspaceId,
              spaceId,
              title: assignmentTitle,
            }),
          }),
        ]);
        await capture(page, testInfo, `bunny-touch-dispatch-result-${width}`);
        await form.dispose();
      }
      await touch.detach();
    });
  });

  test("Bunny confirms deletion and keeps adjacent history after reload", async ({
    page,
  }, testInfo) => {
    const host = await startIsolatedHostDaemon("bunny-delete-fixture");
    let restartedHost: { home: string; port: number; oldPid: number; pid: number } | null = null;
    try {
      expect(host.port).not.toBe(6767);
      expect(host.getPid()).toBeGreaterThan(0);
      assertOutsideGitCheckout(host.paseoHome);
      const workspace = await seedWorkspace({ repoPrefix: "bunny-delete-", port: host.port });
      const { client, workspaceId, repoPath } = workspace;
      const prior = await client.getDaemonConfig();
      let neighbor: SeededWorkspace | undefined;
      let installed = false;
      try {
        await client.patchDaemonConfig({ pluginsEnabled: true });
        await client.installDirectoryPlugin(path.resolve(__dirname, "../../../../plugins/bunny"));
        installed = true;
        neighbor = await seedWorkspace({ repoPrefix: "bunny-delete-neighbor-", port: host.port });
        const adjacentSession = await neighbor.client.createAgent({
          provider: "mock",
          model: "ten-second-stream",
          cwd: neighbor.repoPath,
          workspaceId: neighbor.workspaceId,
        });
        const coordinator = await client.createAgent({
          provider: "mock",
          model: "ten-second-stream",
          cwd: repoPath,
          workspaceId,
        });
        const matter = createSpace.output.parse(
          await client.invokePluginRpc("bunny", createSpace.name, {
            workspaceId,
            name: "Deletion fixture matter",
            goal: "Keep adjacent assignments",
          }),
        );
        const file = path.join(repoPath, "kept.txt");
        await writeFile(file, "Retained after deletion");
        const tasks: ReturnType<typeof createAssignment.output.parse>[] = [];
        const failurePrompt = "Emit a synthetic turn failure";
        const detailBrief = `${failurePrompt}. ${"Inspect the adjacent task. ".repeat(240).trim()}`;
        for (const title of ["Delete this task", "Keep this task"]) {
          tasks.push(
            createAssignment.output.parse(
              await client.invokePluginRpc("bunny", createAssignment.name, {
                workspaceId,
                spaceId: matter.id,
                agentId: coordinator.id,
                title,
                brief: title === "Keep this task" ? detailBrief : failurePrompt,
                role: "worker",
              }),
            ),
          );
        }
        const route = buildAgentRoute(workspaceId, coordinator.id, host.serverId);
        const onHost = async (firstVisit = false) => {
          await page.setViewportSize(WIDE_VIEWPORT);
          await addConnectedHostAndReload(page, {
            serverId: host.serverId,
            label: "Bunny deletion fixture",
            port: host.port,
            destination: route,
          });
          if (firstVisit) await approveClientPluginsInUi(page, ["bunny"]);
          await runCommand(page, "Open Bunny");
          await page.getByRole("button", { name: "Deletion fixture matter", exact: true }).click();
          await page.getByRole("button", { name: "任务", exact: true }).click();
          await page.setViewportSize(COMPACT_VIEWPORT);
        };
        await page.setViewportSize(WIDE_VIEWPORT);
        await gotoAppShell(page);
        await onHost(true);
        const target = page.getByRole("button", { name: "删除任务 Delete this task" });
        const kept = page.getByRole("button", { name: "查看任务详情 Keep this task" });
        await expect(page.getByText(/实现 · 失败/)).toHaveCount(2);
        const touch = await page.context().newCDPSession(page);
        await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true });
        const confirmation = page.getByText("删除任务「Delete this task」？", { exact: true });
        const list = page.getByRole("button", { name: /^查看任务详情 /, includeHidden: true });
        const ids = Object.fromEntries(tasks.map(({ id, title }) => [`查看任务详情 ${title}`, id]));
        const readOrder = () =>
          list.evaluateAll((rows, taskIds) => {
            const order = [];
            for (const row of rows) order.push(taskIds[row.getAttribute("aria-label") ?? ""]);
            return order;
          }, ids);
        const order = await readOrder();
        expect(order).toHaveLength(tasks.length);
        expect(order).toEqual(expect.arrayContaining(tasks.map(({ id }) => id)));
        await kept.click();
        const body = page.getByText(detailBrief, { exact: true });
        await expect(body).toBeVisible();
        const detail = await bunnyScroller(body);
        await detail.evaluate(setScrollOffset, 120);
        await selectBunnyTaskText(body);
        const before = {
          offset: await detail.evaluate(scrollOffset),
          selection: await readBunnySelection(page),
        };
        expect(before.offset).toBeGreaterThan(0);
        expect(before.selection.text).not.toBe("");
        const close = page.getByRole("button", { name: "关闭任务详情", exact: true });
        const background = page.getByRole("button", {
          name: "删除任务 Delete this task",
          includeHidden: true,
        });
        await background.scrollIntoViewIfNeeded();
        const hit = await background.evaluate((element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          const point = { x: x + width / 2, y: y + height / 2 };
          const node = document.elementFromPoint(point.x, point.y);
          return {
            point,
            reachable: element.contains(node),
            target: node?.outerHTML.split(">")[0],
          };
        });
        expect(hit.target).toBeTruthy();
        await capture(page, testInfo, "bunny-delete-detail-before");
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [hit.point],
        });
        await touch.send("Input.dispatchTouchEvent", {
          type: hit.reachable ? "touchEnd" : "touchCancel",
          touchPoints: [],
        });
        if (hit.reachable) {
          await expect(confirmation).toBeVisible();
          await page.getByRole("button", { name: "取消", exact: true }).click();
        }
        await expect(confirmation).toHaveCount(0);
        await expect(body).toBeVisible();
        const after = {
          offset: await detail.evaluate(scrollOffset),
          selection: await readBunnySelection(page),
        };
        expect(after).toEqual(before);
        expect(await readOrder()).toEqual(order);
        await capture(page, testInfo, "bunny-delete-detail-after");
        await testInfo.attach("bunny-delete-detail-hit", {
          body: JSON.stringify({ hit, taskId: tasks[1].id, order, before, after }),
          contentType: "application/json",
        });
        await close.click();
        await expect(page.getByLabel("Bottom sheet backdrop", { exact: true })).toHaveCount(0);
        await detail.dispose();
        await tapBunnyControl(touch, target);
        await expect(confirmation).toBeVisible();
        await page.getByRole("button", { name: "取消", exact: true }).click();
        await expect(confirmation).toHaveCount(0);
        await expect(target).toBeVisible();
        expect(await readOrder()).toEqual(order);
        await tapBunnyControl(touch, target);
        await expect(confirmation).toBeVisible();
        await capture(page, testInfo, "bunny-delete-confirmation");
        await page.getByRole("button", { name: "确认删除", exact: true }).click();
        await expect(target).toHaveCount(0);
        await expect(kept).toBeVisible();
        await touch.detach();
        await gotoAppShell(page);
        const oldPid = host.getPid()!;
        await host.restart();
        expect(host.getPid()).toBeGreaterThan(0);
        expect(host.getPid()).not.toBe(oldPid);
        await client.connect();
        await neighbor.client.connect();
        restartedHost = {
          home: host.paseoHome,
          port: host.port,
          oldPid,
          pid: host.getPid()!,
        };
        await testInfo.attach("bunny-delete-restarted-host", {
          body: JSON.stringify(restartedHost),
          contentType: "application/json",
        });
        await onHost();
        await expect(kept).toBeVisible();
        await expect(target).toHaveCount(0);
        expect(await readFile(file, "utf8")).toBe("Retained after deletion");
        expect((await client.fetchWorkspaces()).entries.map((item) => item.id)).toEqual(
          expect.arrayContaining([workspaceId, neighbor.workspaceId]),
        );
        expect(await client.fetchAgent({ agentId: adjacentSession.id })).toMatchObject({
          agent: { id: adjacentSession.id },
        });
        for (const task of tasks) {
          expect(task.agentId).toBeTruthy();
          expect(await client.fetchAgent({ agentId: task.agentId! })).toMatchObject({
            agent: { id: task.agentId },
          });
        }
        await capture(page, testInfo, "bunny-delete-after-restart");
      } finally {
        try {
          await page.goto("about:blank");
          await client.connect();
          if (installed) await client.removePlugin("bunny");
        } finally {
          try {
            await client.patchDaemonConfig({
              pluginsEnabled: prior.config.pluginsEnabled ?? false,
            });
          } finally {
            await neighbor?.cleanup();
            await workspace.cleanup();
            await recordDeleteCleanup(
              testInfo,
              host,
              workspace,
              neighbor,
              prior.config.pluginsEnabled ?? false,
            );
          }
        }
      }
    } finally {
      await closeDeleteHostAndRecordRelease(testInfo, host, restartedHost);
    }
  });

  test("Bunny refreshes a matter brief through the chief turn", async ({ page }, testInfo) => {
    const gate = await installDaemonWebSocketGate(page);
    await withBunnyPanel(page, async ({ client, workspaceId, spaceId, agentId }) => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const savedBrief = "Keep the prior brief. Emit a synthetic turn failure.";
      await client.invokePluginRpc("bunny", writeContext.name, {
        workspaceId,
        spaceId,
        revision: 1,
        context: savedBrief,
      });
      await button("Bunny Docs").click();
      await expect(page.getByText("尚未触发自动更新")).toBeVisible();
      await client.invokePluginRpc("bunny", createAssignment.name, {
        workspaceId,
        spaceId,
        agentId,
        title: "Task that triggers the rewrite",
        brief: "Check the guide",
        role: "worker",
      });
      await expect(page.getByText(/更新失败 · 触发于/)).toBeVisible({ timeout: 30_000 });
      await expect(
        page.getByText("Requested mock provider failure", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText(savedBrief, { exact: true })).toBeVisible();
      await capture(page, testInfo, "bunny-brief-failure");

      const beforeRetry = (await client.fetchAgents({ scope: "active" })).entries.length;
      await button("编辑简报").click();
      await page
        .getByRole("textbox", { name: "事项简报" })
        .fill("Preserve the latest user revision.");
      await button("保存简报").click();
      await expect(page.getByText("Preserve the latest user revision.")).toBeVisible();
      await button("重试更新简报").click();
      await expect(page.getByText(/主管正在重写 · 触发于/)).toBeVisible();
      const chiefStatus = async () => (await client.fetchAgent({ agentId }))?.agent.status;
      await expect.poll(chiefStatus).toBe("running");
      await expect(page.getByText(/上次自动更新/)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText("Preserve the latest user revision.")).toHaveCount(0);
      expect((await client.fetchAgents({ scope: "active" })).entries.length).toBe(beforeRetry);
      expect(bunnyAssignmentRequests(gate)).toHaveLength(0);
      await capture(page, testInfo, "bunny-brief-rewritten");
      const home = process.env.E2E_PASEO_HOME;
      if (!home) throw new Error("Missing the isolated Bunny worker home");
      assertOutsideGitCheckout(home);
      const filename = path.join(home, "plugin-settings", "bunny", "data", "ledger.json");
      const snapshot = JSON.parse(await readFile(filename, "utf8"));
      const [saved] = bunnySpace.array().parse(snapshot.workspaces[workspaceId].spaces);
      expect(saved).toMatchObject({ id: spaceId, revision: 4, briefRefresh: { state: "saved" } });
      expect(saved.context.trim()).not.toBe("");
      expect(saved.context).not.toContain(savedBrief);

      await button("任务").click();
      await page.getByRole("textbox", { name: "标题" }).fill("Read the rewritten brief");
      await page.getByRole("textbox", { name: "说明" }).fill("Verify the current context");
      await button("派发任务").click();
      await expect(button("查看任务详情 Read the rewritten brief")).toBeVisible();
      expect(bunnyAssignmentRequests(gate)).toHaveLength(1);
      const nextAssignments = JSON.parse(await readFile(filename, "utf8")).workspaces[workspaceId]
        .assignments;
      const next = nextAssignments.at(-1);
      if (next?.title !== "Read the rewritten brief" || !next.agentId)
        throw new Error("Expected the next Bunny worker session");
      await page.goto(buildAgentRoute(workspaceId, next.agentId));
      const excerpt = saved.context.trim().slice(0, 60);
      await expect(page.getByText(excerpt, { exact: false }).first()).toBeVisible();
    });
  });

  test("Bunny runs the bound workflow in the matter workspace", async ({ page }, testInfo) => {
    const gate = await installDaemonWebSocketGate(page);
    await withBunnyPanel(page, async ({ client, workspaceId, agentId }) => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const plugin = "agent-orchestration";
      const treeTitles = ["Bunny workflow target", "Bunny workflow neighbor"];
      const trees = [];
      let installed = false;
      const archived = new Map<string, { directory: string; checkoutRemoved: boolean }>();
      const archiveTree = async (title: string, id: string, directory: string) => {
        expect(await findBunnyWorkspace(client, title)).toMatchObject({
          id,
          workspaceDirectory: directory,
        });
        const actual = await realpath(directory);
        await cleanBunnyWorkspace(
          client,
          title,
          "worktree",
          clearBunnyWorkflowFixtures.bind(null, actual),
        );
        expect(await findBunnyWorkspace(client, title)).toBeUndefined();
        let checkoutRemoved = false;
        try {
          await lstat(actual);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          checkoutRemoved = true;
        }
        archived.set(id, { directory: actual, checkoutRemoved });
        expect(checkoutRemoved).toBe(true);
      };
      try {
        for (const [index, title] of treeTitles.entries()) {
          const tree = createBunnyWorkspace.output.parse(
            await client.invokePluginRpc("bunny", createBunnyWorkspace.name, {
              title,
              agentId,
              requestId: `workflow-tree-${index}`,
              worktree: { workspaceId, action: "branch-off", branchName: `bunny-test-${index}` },
            }),
          );
          if (!tree.directory) throw new Error("Missing temporary workflow worktree");
          trees.push({ ...tree, directory: tree.directory });
        }
        const [target, neighbor] = trees;
        expect(target.workspaceId).not.toBe(neighbor.workspaceId);
        const matter = createSpace.output.parse(
          await client.invokePluginRpc("bunny", createSpace.name, {
            workspaceId: target.workspaceId,
            name: "Bound workflow matter",
            goal: "Verify workspace isolation and approval",
          }),
        );
        const script = "fixture.py";
        const scriptPath = path.join(target.directory, script);
        const markerPath = path.join(target.directory, "executed.txt");
        const releasePath = path.join(target.directory, "finish-workflow");
        const python = (marker: string, waitForReceipt = false) =>
          [
            "from pathlib import Path",
            "import time",
            `assert Path.cwd() == Path(${JSON.stringify(target.directory)})`,
            `Path("executed.txt").write_text(${JSON.stringify(marker)})`,
            ...(waitForReceipt
              ? [
                  "for _ in range(200):",
                  '    if Path("finish-workflow").exists(): break',
                  "    time.sleep(0.1)",
                  'else: raise RuntimeError("Bunny did not report running")',
                ]
              : []),
            "",
          ].join("\n");
        await writeFile(scriptPath, python("old script"));
        await writeFile(
          path.join(neighbor.directory, script),
          'raise RuntimeError("Wrong tree")\n',
        );
        await client.invokePluginRpc("bunny", bindWorkflow.name, {
          workspaceId: target.workspaceId,
          agentId,
          spaceId: matter.id,
          path: script,
        });
        const nearby = createSpace.output.parse(
          await client.invokePluginRpc("bunny", createSpace.name, {
            workspaceId: neighbor.workspaceId,
            name: "Neighbor workflow matter",
            goal: "Keep a separate destination and draft",
          }),
        );
        await writeFile(
          path.join(neighbor.directory, "neighbor.py"),
          'print("neighbor fixture")\n',
        );
        await client.invokePluginRpc("bunny", bindWorkflow.name, {
          workspaceId: neighbor.workspaceId,
          agentId,
          spaceId: nearby.id,
          path: "neighbor.py",
        });
        await button("Bound workflow matter").click();
        await button("任务").click();
        await expect(button("普通 Agent")).toBeVisible();
        await expect(button("实现")).toBeVisible();
        const ordinary = createAssignment.output.parse(
          await client.invokePluginRpc("bunny", createAssignment.name, {
            workspaceId: target.workspaceId,
            spaceId: matter.id,
            agentId,
            title: "Ordinary assignment before workflow approval",
            brief: "Emit a synthetic turn failure",
          }),
        );
        expect(ordinary.workflow).toBeUndefined();
        await button("固定工作流").click();
        await expect(button("实现")).toHaveCount(0);
        const title = page.getByRole("textbox", { name: "标题", exact: true });
        const selectMatter = async (name: string) => {
          await button("事项").click();
          await button(name).click();
          await button("任务").click();
        };
        await title.fill("Target-specific draft");
        await selectMatter("Neighbor workflow matter");
        await expect(title).toHaveValue("");
        await button("固定工作流").click();
        await expect(page.getByText("neighbor.py", { exact: true })).toBeVisible();
        await title.fill("Neighbor-specific draft");
        await selectMatter("Bound workflow matter");
        await expect(title).toHaveValue("Target-specific draft");
        await expect(page.getByText(script, { exact: true })).toBeVisible();
        const dispatch = async (label: string) =>
          createAssignment.output.parse(
            await client.invokePluginRpc("bunny", createAssignment.name, {
              workspaceId: target.workspaceId,
              spaceId: matter.id,
              agentId,
              title: label,
              brief: "Run the bound fixture",
              mode: "workflow",
              expectedWorkflowPath: script,
              requestId: label,
            }),
          );
        const pending = await dispatch("Approved revised script");
        await expect(page.getByText("固定工作流 · 等待编排插件接收")).toBeVisible();
        await expect(lstat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(page.getByText(/编排插件尚未响应/)).toBeVisible({ timeout: 30_000 });
        const repo = path.resolve(__dirname, "../../../..");
        const pluginPath = path.join(repo, "plugins", plugin);
        const runningPlugin = await client.installDirectoryPlugin(pluginPath);
        installed = true;
        expect(runningPlugin).toMatchObject({ id: plugin, path: pluginPath, status: "running" });
        const versionFiles = [
          "plugins/bunny/index.server.ts",
          "plugins/agent-orchestration/index.server.ts",
          "plugins/agent-orchestration/server/runner.ts",
          "packages/client/dist/daemon-client.js",
          "packages/protocol/dist/messages.js",
        ];
        const hashes: Record<string, string> = {};
        for (const file of versionFiles) {
          hashes[file] = createHash("sha256")
            .update(await readFile(path.join(repo, file)))
            .digest("hex");
        }
        await testInfo.attach("bunny-workflow-loaded-inputs", {
          body: JSON.stringify({ pluginPath: runningPlugin.path, files: hashes }),
          contentType: "application/json",
        });
        await approveClientPluginsInUi(page, [plugin]);
        const inspectRun = async (workerId: string) =>
          inspect.output.parse(
            await client.invokePluginRpc(plugin, inspect.name, { agentId: workerId }),
          ).run;
        if (!pending.agentId) throw new Error("No agent for the bound workflow");
        const workerId = pending.agentId;
        await expect.poll(inspectRun.bind(null, workerId)).toMatchObject({ status: "approval" });
        const original = (await inspectRun(workerId))!;
        expect(original.script?.trim()).toBe(python("old script").trim());
        await writeFile(scriptPath, python("reviewed script", true));
        const approveRun = async (id: string, run: NonNullable<typeof original>) =>
          client.invokePluginRpc(plugin, approve.name, {
            agentId: id,
            runId: run.id,
            digest: run.digest,
            autoRetry: false,
            autoOptimize: false,
          });
        await expect(approveRun(workerId, original)).rejects.toThrow(/bound workflow changed/);
        await expect(lstat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
        const revised = (await inspectRun(workerId))!;
        expect(revised.id).toBe(original.id);
        expect(revised.digest).not.toBe(original.digest);
        await button("打开工作流审批").click();
        await expect(button("Approve and run")).toBeVisible();
        await capture(page, testInfo, "bunny-workflow-reapproval");
        await approveRun(workerId, revised);
        await expect
          .poll(readBunnyAssignment.bind(null, target.workspaceId, pending.id))
          .toMatchObject({ status: "running", workflow: { runId: revised.id, stage: "running" } });
        await writeFile(releasePath, "Running receipt verified", { flag: "wx" });
        await expect.poll(inspectRun.bind(null, workerId)).toMatchObject({
          id: revised.id,
          status: "done",
        });
        await expect
          .poll(readBunnyAssignment.bind(null, target.workspaceId, pending.id))
          .toMatchObject({ status: "succeeded", workflow: { runId: revised.id, stage: "done" } });
        expect(await readFile(markerPath, "utf8")).toBe("reviewed script");
        await expect(lstat(path.join(neighbor.directory, "executed.txt"))).rejects.toMatchObject({
          code: "ENOENT",
        });

        const metadataClient = client as typeof client &
          Pick<import("@getpaseo/client/internal/daemon-client").DaemonClient, "setAgentMetadata">;
        const late = {
          requestId: revised.id,
          runId: revised.id,
          status: "running",
          summary: "late fixture receipt",
        };
        const terminal = await readBunnyAssignment(target.workspaceId, pending.id);
        await writeFile(scriptPath, 'raise RuntimeError("Bunny bound fixture failure")\n');
        const adjacentTerminals = new Map();
        for (const outcome of ["failed", "canceled"] as const) {
          const task = await dispatch(`Workflow ${outcome}`);
          if (!task.agentId) throw new Error("No agent for the bound workflow");
          const id = task.agentId;
          await expect.poll(inspectRun.bind(null, id)).toMatchObject({ status: "approval" });
          const run = (await inspectRun(id))!;
          if (outcome === "failed") {
            await approveRun(id, run);
          } else {
            expect(
              await metadataClient.setAgentMetadata(workerId, {
                "bunny.workflowReceipt": late,
              }),
            ).toMatchObject({ "bunny.workflowReceipt": late });
            await client.invokePluginRpc(plugin, cancelWorkflow.name, {
              agentId: id,
              runId: run.id,
            });
          }
          await expect
            .poll(inspectRun.bind(null, id))
            .toMatchObject({ id: run.id, status: outcome });
          await expect
            .poll(readBunnyAssignment.bind(null, target.workspaceId, task.id))
            .toMatchObject({ status: outcome, workflow: { runId: run.id, stage: outcome } });
          // The later assignment's terminal receipt must be consumed after the late metadata write.
          expect(await readBunnyAssignment(target.workspaceId, pending.id)).toEqual(terminal);
          adjacentTerminals.set(task.id, await readBunnyAssignment(target.workspaceId, task.id));
        }
        expect(await readBunnyAssignment(target.workspaceId, pending.id)).toMatchObject({
          status: "succeeded",
          workflow: { runId: revised.id, stage: "done" },
        });
        const activeBefore = (await client.fetchAgents({ scope: "active" })).entries.length;
        await switchWorkspaceViaSidebar({ page, serverId: getServerId(), workspaceId });
        await expect(button("事项")).toBeVisible();
        await selectMatter("Neighbor workflow matter");
        await expect(title).toHaveValue("Neighbor-specific draft");
        await page
          .getByRole("textbox", { name: "说明", exact: true })
          .fill("Only the selected neighbor");
        await gate.holdNextClientRequest("plugin.rpc.invoke.request");
        await button("派发任务").click();
        await gate.waitForHeldClientRequest();
        try {
          const request = bunnyAssignmentRequests(gate).at(-1);
          expect(request).toMatchObject({
            input: {
              workspaceId: neighbor.workspaceId,
              spaceId: nearby.id,
              mode: "workflow",
              expectedWorkflowPath: "neighbor.py",
            },
          });
          await archiveTree(treeTitles[1], neighbor.workspaceId, neighbor.directory);
        } finally {
          gate.releaseHeldClientRequest();
        }
        await expect(page.getByText(/工作区不可用|已归档/).first()).toBeVisible();
        expect((await client.fetchAgents({ scope: "active" })).entries.length).toBe(activeBefore);
        expect(bunnyAssignmentRequests(gate)).toHaveLength(1);
        expect(await readBunnyAssignment(target.workspaceId, pending.id)).toEqual(terminal);
        await capture(page, testInfo, "bunny-workflow-target-gone");
        await selectMatter("Bound workflow matter");
        await expect(page.getByText("固定工作流 · 已完成", { exact: true })).toBeVisible();
        expect(await readBunnyAssignment(target.workspaceId, pending.id)).toEqual(terminal);
        expect(await readFile(markerPath, "utf8")).toBe("reviewed script");
        expect((await inspectRun(workerId))?.status).toBe("done");
        expect((await client.fetchAgents({ scope: "active" })).entries.length).toBe(activeBefore);
        for (const [id, snapshot] of adjacentTerminals) {
          expect(await readBunnyAssignment(target.workspaceId, id)).toEqual(snapshot);
        }
      } finally {
        try {
          if (installed) await client.removePlugin(plugin);
        } finally {
          for (const [index, tree] of trees.entries()) {
            if (archived.has(tree.workspaceId)) continue;
            await archiveTree(treeTitles[index]!, tree.workspaceId, tree.directory);
          }
          await testInfo.attach("bunny-workflow-archived-trees", {
            body: JSON.stringify(Object.fromEntries(archived)),
            contentType: "application/json",
          });
        }
      }
    });
  });

  historicalWorkspaceTest(
    "Bunny filters and searches workspaces without losing selection",
    async ({ page }, testInfo) => {
      const gate = await installDaemonWebSocketGate(page);
      await withBunnyPanel(
        page,
        async ({ client, workspaceId, workspaceDirectory, agentId, spaceId }) => {
          const button = (name: string) => page.getByRole("button", { name, exact: true });
          const search = page.getByRole("textbox", { name: "搜索工作区" });
          const all = button("全部工作区");
          const picker = all.locator("..");
          const workspaceButton = (name: string) =>
            picker.getByRole("button", { name, exact: true });
          const ownTitle = "Fixture workspace selected";
          const bunnyTitle = "Fixture workspace created by Bunny";
          const bunnyTree = "Fixture workspace Bunny worktree";
          const hostTree = "Fixture workspace host worktree";
          const legacyTitle = "Fixture workspace legacy directory with a long display name";
          const claimedHostTitle = "Fixture workspace host directory with marker";
          const added: SeededWorkspace[] = [];
          const home = process.env.E2E_PASEO_HOME;
          if (!home) throw new Error("Missing the isolated Bunny worker home");
          const legacyRoot = home + "-bunny-workspaces";
          assertOutsideGitCheckout(legacyRoot);
          const legacyDirectory = path.join(legacyRoot, "workspace-" + "1".repeat(24));
          const claimedHostDirectory = path.join(legacyRoot, "workspace-" + "2".repeat(24));
          const openedDirectory = path.join(legacyRoot, "workspace-" + "3".repeat(24));
          const openedTitle = "Fixture workspace opened by host";
          try {
            await client.setWorkspaceTitle(workspaceId, ownTitle);
            const directoryRequest = {
              agentId,
              title: bunnyTitle,
              requestId: "workspace-filter-directory",
            };
            const created = createBunnyWorkspace.output.parse(
              await client.invokePluginRpc("bunny", createBunnyWorkspace.name, directoryRequest),
            );
            expect(
              createBunnyWorkspace.output.parse(
                await client.invokePluginRpc("bunny", createBunnyWorkspace.name, directoryRequest),
              ),
            ).toEqual(created);
            await client.invokePluginRpc("bunny", createBunnyWorkspace.name, {
              agentId,
              title: bunnyTree,
              requestId: "workspace-filter-worktree",
              worktree: { workspaceId, action: "branch-off", branchName: "bunny-filter-worktree" },
            });
            const fixtureClient = client as unknown as Pick<
              import("@getpaseo/client/internal/daemon-client").DaemonClient,
              "openProject" | "setWorkspaceMetadata"
            >;
            await mkdir(openedDirectory);
            const opened = await fixtureClient.openProject(openedDirectory);
            expect(opened.workspace?.creationSource).toBe("other");
            if (!opened.workspace) throw new Error("Missing newly opened workspace");
            await client.setWorkspaceTitle(opened.workspace.id, openedTitle);
            // The worker loaded this record from its pre-start registry fixture.
            const legacy = await fixtureClient.openProject(legacyDirectory);
            if (!legacy.workspace)
              throw new Error(legacy.error ?? "Missing legacy directory workspace");
            expect(legacy.workspace.id).toBe("wks_0000000000000001");
            expect(legacy.workspace.creationSource).toBeUndefined();
            await client.setWorkspaceTitle(legacy.workspace.id, legacyTitle);
            const reopened = await fixtureClient.openProject(legacyDirectory);
            expect(reopened.workspace?.id).toBe(legacy.workspace.id);
            expect(reopened.workspace?.creationSource).toBeUndefined();
            const ordinaryTree = await client.createWorkspace({
              source: {
                kind: "worktree",
                cwd: workspaceDirectory,
                action: "branch-off",
                worktreeSlug: "bunny-filter-host",
              },
              title: hostTree,
            });
            if (!ordinaryTree.workspace)
              throw new Error(ordinaryTree.error ?? "Missing normal host worktree");
            await mkdir(claimedHostDirectory);
            const claimedHostInput = {
              source: { kind: "directory" as const, path: claimedHostDirectory },
              title: claimedHostTitle,
              metadata: { "bunny.createdWorkspace": true },
            };
            const claimedHost = await client.createWorkspace(claimedHostInput);
            if (!claimedHost.workspace)
              throw new Error(claimedHost.error ?? "Missing host fixture with a mutable marker");
            expect(claimedHost.workspace).toMatchObject({ creationSource: "other" });
            expect(await findBunnyWorkspace(client, claimedHostTitle)).toMatchObject({
              id: claimedHost.workspace.id,
              creationSource: "other",
              metadata: { "bunny.createdWorkspace": true },
            });
            for (let i = 0; i < 8; i += 1) {
              added.push(
                await seedWorkspace({
                  repoPrefix: "bunny-filter-directory-",
                  title: `Fixture workspace candidate ${i} with a long display name`,
                  git: false,
                }),
              );
            }
            const detailBrief = "Check scroll isolation. ".repeat(300).trim();
            const backgroundTasks = [];
            for (let i = 0; i < 10; i += 1) {
              const task = await client.invokePluginRpc("bunny", createAssignment.name, {
                workspaceId,
                spaceId,
                agentId,
                title: `Background task ${i}`,
                brief: i === 9 ? detailBrief : "Check scroll isolation",
              });
              backgroundTasks.push(createAssignment.output.parse(task));
            }
            await workspaceButton(ownTitle).click();
            await button("Bunny Docs").click();
            await button("任务").click();
            const title = page.getByRole("textbox", { name: "标题", exact: true });
            await title.fill("Draft remains on the selected workspace");
            await search.fill("fixture workspace");
            await button("Bunny 创建").click();
            await expect(workspaceButton(bunnyTitle)).toHaveText(bunnyTitle);
            await expect(workspaceButton(bunnyTree)).toHaveText(bunnyTree);
            await expect(workspaceButton(hostTree)).toHaveCount(0);
            await expect(workspaceButton(legacyTitle)).toHaveCount(0);
            await expect(workspaceButton(ownTitle)).toHaveCount(0);
            await expect(workspaceButton(claimedHostTitle)).toHaveCount(0);
            await button("非 Bunny 创建").click();
            await expect(workspaceButton(bunnyTitle)).toHaveCount(0);
            await expect(workspaceButton(bunnyTree)).toHaveCount(0);
            await expect(workspaceButton(claimedHostTitle)).toHaveText(claimedHostTitle);
            await expect(workspaceButton(hostTree)).toHaveText(hostTree);
            await expect(workspaceButton(openedTitle)).toHaveText(openedTitle);
            await fixtureClient.setWorkspaceMetadata(claimedHost.workspace.id, {
              "bunny.createdWorkspace": false,
            });
            expect((await fixtureClient.openProject(claimedHostDirectory)).workspace).toMatchObject(
              {
                id: claimedHost.workspace.id,
                creationSource: "other",
                metadata: { "bunny.createdWorkspace": false },
              },
            );
            await expect(workspaceButton(claimedHostTitle)).toHaveText(claimedHostTitle);
            await expect(workspaceButton(legacyTitle)).toHaveCount(0);
            await expect(workspaceButton(ownTitle)).toHaveText(`${ownTitle} · 当前`);
            await search.fill(legacyDirectory);
            await expect(page.getByText("没有匹配的工作区。")).toBeVisible();
            await button("全部来源").click();
            await expect(workspaceButton(legacyTitle)).toHaveText(`${legacyTitle} · 来源未确认`);
            await expect(workspaceButton(claimedHostTitle)).toHaveCount(0);
            await search.fill("fixture workspace");
            await expect(workspaceButton(claimedHostTitle)).toHaveText(claimedHostTitle);
            await expect(workspaceButton(bunnyTitle)).toHaveText(bunnyTitle);
            await expect(workspaceButton(bunnyTree)).toHaveText(bunnyTree);
            await expect(page.getByText(/派到「Bunny Docs」/)).toBeVisible();
            await search.fill("no workspace matches this");
            await expect(page.getByText("没有匹配的工作区。")).toBeVisible();
            await expect(title).toHaveValue("Draft remains on the selected workspace");
            await search.clear();
            await button("全部来源").click();
            await expect(page.getByText(/派到「Bunny Docs」/)).toBeVisible();
            const order = await picker.getByRole("button").allTextContents();
            const newest = order.indexOf("Fixture workspace candidate 7 with a long display name");
            const oldest = order.indexOf("Fixture workspace candidate 0 with a long display name");
            expect(newest).toBeGreaterThanOrEqual(0);
            expect(oldest).toBeGreaterThan(newest);

            const earlier = added[0]!;
            const active = await earlier.client.createAgent({
              provider: "mock",
              model: "ten-second-stream",
              cwd: earlier.workspaceDirectory,
              workspaceId: earlier.workspaceId,
            });
            await earlier.client.sendAgentMessage(
              active.id,
              "Record activity in the earlier workspace",
            );
            const compared = picker.getByRole("button", {
              name: /^Fixture workspace candidate [07] with a long display name$/,
            });
            await expect(compared).toHaveText([
              "Fixture workspace candidate 0 with a long display name",
              "Fixture workspace candidate 7 with a long display name",
            ]);
            await expect(title).toHaveValue("Draft remains on the selected workspace");
            await expect(page.getByText(/派到「Bunny Docs」/)).toBeVisible();

            const touch = await page.context().newCDPSession(page);
            for (const viewport of [WIDE_VIEWPORT, COMPACT_VIEWPORT]) {
              await page.setViewportSize(viewport);
              const taskRegion = page.getByText(/派到「Bunny Docs」/);
              await expect(taskRegion).toBeVisible();
              const list = await bunnyScroller(all);
              const tasks = await bunnyScroller(
                page.getByRole("progressbar", { name: "已完成任务" }),
              );
              await tasks.evaluate(setScrollOffset, 24);
              expect(await tasks.evaluate(scrollOffset)).toBe(24);
              const form = await bunnyScroller(title);
              if (viewport.width === COMPACT_VIEWPORT.width) {
                expect(await form.evaluate(isNestedBunnyScroller, tasks)).toBe(true);
              }
              await list.evaluate(setScrollOffset, 0);
              const point = await bunnyScrollPoint(picker, list, 1);
              const assignment = backgroundTasks[9];
              await button(`查看任务详情 ${assignment.title}`).click();
              const body = page.getByText(detailBrief, { exact: true });
              await expect(body).toBeVisible();
              const detail = await bunnyScroller(body);
              await detail.evaluate(setScrollOffset, 120);
              await selectBunnyTaskText(body);
              function readHit(target: HTMLElement, { x, y }: { x: number; y: number }) {
                const node = document.elementFromPoint(x, y);
                return { reachable: target.contains(node), target: node?.outerHTML.split(">")[0] };
              }
              const hit = await list.evaluate(readHit, point);
              expect(hit.target).toBeTruthy();
              const readState = async () => ({
                offsets: await readBunnyOffsets(list, tasks, form),
                detailOffset: await detail.evaluate(scrollOffset),
                selection: await readBunnySelection(page),
                selectedWorkspace: await picker
                  .getByRole("button", { name: ownTitle, exact: true, includeHidden: true })
                  .getAttribute("class"),
              });
              const before = await readState();
              expect(before.detailOffset).toBeGreaterThan(0);
              expect(before.selection.text).not.toBe("");
              expect(before.selectedWorkspace).toBeTruthy();
              await capture(page, testInfo, `bunny-workspace-detail-before-${viewport.width}`);
              await page.mouse.move(point.x, point.y);
              await page.mouse.wheel(0, 120);
              await settledBunnyOffsets(list, tasks, form);
              const after = await readState();
              expect({
                ...after,
                offsets: { ...after.offsets, top: before.offsets.top },
              }).toEqual(before);
              expect(
                hit.reachable
                  ? after.offsets.top > before.offsets.top
                  : after.offsets.top === before.offsets.top,
              ).toBe(true);
              await expect(body).toBeVisible();
              await capture(page, testInfo, `bunny-workspace-detail-after-${viewport.width}`);
              await testInfo.attach(`bunny-workspace-detail-hit-${viewport.width}`, {
                body: JSON.stringify({
                  point,
                  hit,
                  taskId: assignment.id,
                  workspaceId,
                  before,
                  after,
                }),
                contentType: "application/json",
              });
              await button("关闭任务详情").click();
              await expect(body).toHaveCount(0);
              await detail.dispose();
              await tasks.evaluate(setScrollOffset, 24);
              async function candidateReceivesInput() {
                return (await list.evaluate(readHit, point)).reachable;
              }
              await expect.poll(candidateReceivesInput).toBe(true);
              const position = await taskRegion.boundingBox();
              expect(position).not.toBeNull();
              for (const input of ["touchscreen", "trackpad"] as const) {
                await list.evaluate(setScrollOffset, 0);
                const result = await scrollBunnyContent({
                  page,
                  session: touch,
                  scroller: list,
                  outer: tasks,
                  form,
                  content: picker,
                  input,
                  direction: 1,
                });
                await testInfo.attach(`bunny-workspace-${viewport.width}-${input}`, {
                  body: JSON.stringify(result),
                  contentType: "application/json",
                });
                expect(await taskRegion.boundingBox()).toEqual(position);
                await expect(title).toHaveValue("Draft remains on the selected workspace");
                await expect(taskRegion).toBeVisible();
              }
              await form.dispose();
              await tasks.dispose();
              await list.dispose();
            }
            const label = workspaceButton(legacyTitle).getByText("· 来源未确认", { exact: true });
            await label.scrollIntoViewIfNeeded();
            await expect(label).toBeInViewport({ ratio: 1 });
            const bounds = (await label.boundingBox())!;
            const buttonBounds = (await workspaceButton(legacyTitle).boundingBox())!;
            expect(bounds.x).toBeGreaterThanOrEqual(buttonBounds.x);
            expect(bounds.x + bounds.width).toBeLessThanOrEqual(
              buttonBounds.x + buttonBounds.width,
            );
            expect(bounds.x + bounds.width).toBeLessThanOrEqual(COMPACT_VIEWPORT.width);
            await capture(page, testInfo, "bunny-workspace-unknown-narrow");
            await touch.detach();
            expect(bunnyAssignmentRequests(gate)).toHaveLength(0);
            await capture(page, testInfo, "bunny-workspace-filters");
          } finally {
            for (const workspace of added.toReversed()) await workspace.cleanup();
            await cleanBunnyWorkspace(client, hostTree, "worktree");
            await cleanBunnyWorkspace(client, bunnyTree, "worktree");
            await cleanBunnyWorkspace(client, claimedHostTitle, "directory");
            await cleanBunnyWorkspace(client, openedTitle, "directory");
            await cleanBunnyWorkspace(client, legacyTitle, "directory");
            await cleanBunnyWorkspace(client, bunnyTitle, "directory");
          }
        },
      );
    },
  );

  test("Bunny opens task details with pointer, keyboard and touch without dispatching", async ({
    page,
  }, testInfo) => {
    const brief = "Review the ledger before submitting. ".repeat(165).trim();
    const gate = await installDaemonWebSocketGate(page);
    await withBunnyPanel(page, async ({ client, workspaceId, spaceId, agentId }) => {
      const title = "Ledger review";
      await client.invokePluginRpc("bunny", createAssignment.name, {
        workspaceId,
        agentId,
        spaceId,
        title,
        brief,
      });
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const entry = button(`查看任务详情 ${title}`);
      const close = button("关闭任务详情");
      const body = page.getByText(brief, { exact: true });
      await button("Bunny Docs").click();
      await button("打开派发表单").click();
      const draft = page.getByRole("textbox", { name: "标题", exact: true });
      await draft.fill("Keep this dispatch draft");
      await button("任务").click();
      await entry.click();
      await expect(body).toHaveCount(1);
      await close.click();
      await expect(body).toHaveCount(0);
      await entry.focus();
      await entry.press("Enter");
      await expect(body).toHaveCount(1);
      await close.click();

      const touch = await page.context().newCDPSession(page);
      await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true });
      const progress = page.getByRole("progressbar", { name: "已完成任务" });
      for (const [width, colorScheme] of [
        [390, "light"],
        [320, "dark"],
      ] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true });
        await tapBunnyControl(touch, entry, "touchCancel");
        await expect(body).toHaveCount(0);
        const listScroller = await bunnyScroller(progress);
        await tapBunnyControl(touch, entry);
        await expect(body).toHaveCount(1);
        await capture(page, testInfo, `bunny-task-detail-${width}-${colorScheme}`);

        await selectBunnyTaskText(body);
        const selection = await readBunnySelection(page);
        expect(selection.text).toBe("Review the l");
        const detailScroller = await bunnyScroller(body);
        const readings = [];
        for (const input of ["trackpad", "touchscreen"] as const) {
          for (const direction of [1, -1] as const) {
            readings.push(
              await scrollBunnyContent({
                page,
                session: touch,
                content: body,
                scroller: detailScroller,
                outer: listScroller,
                input,
                direction,
              }),
            );
            expect(await readBunnySelection(page)).toEqual(selection);
          }
        }
        await testInfo.attach(`bunny-detail-input-${width}`, {
          body: JSON.stringify({ readings, selection }),
          contentType: "application/json",
        });
        if (width === 320) await capture(page, testInfo, "bunny-task-detail-scrolled");
        await detailScroller.dispose();
        await close.click();
        await expect(body).toHaveCount(0);
        await expect(draft).toHaveValue("Keep this dispatch draft");
        await expect(entry).toBeVisible();
        await expect(page.getByText(/派到「Bunny Docs」/)).toBeVisible();
        await listScroller.dispose();
      }
      await tapBunnyControl(touch, button(`设为长任务线 ${title}`));
      await expect(button(`取消长任务线 ${title}`)).toBeVisible();
      await expect(body).toHaveCount(0);
      await expect(progress).toHaveAttribute("aria-valuemax", "1");
      expectNoBunnyActions(gate);
      await touch.detach();
    });
  });

  test("Bunny keeps open task details when a live task changes groups", async ({
    page,
  }, testInfo) => {
    const brief = "Review the live assignment before submitting. ".repeat(160).trim();
    function browserDate(value: string) {
      return new Intl.DateTimeFormat("sv-SE", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(value));
    }
    let targetWorkspace: string | undefined;
    let publishFixture:
      | ((update: (workspace: FleetWorkspace) => FleetWorkspace) => void)
      | undefined;
    function observedWorkspace(event: BunnyEvent) {
      if (event.type === "snapshot")
        return event.workspaces.find((item) => item.id === targetWorkspace);
      if (event.type === "workspace" && event.workspace.id === targetWorkspace)
        return event.workspace;
    }
    function routeSocket(socket: WebSocketRoute) {
      const server = socket.connectToServer();
      const assemble = createWsFrameAssembler();
      function receive(raw: string | Buffer) {
        const frame = assemble(raw);
        if (!frame) return;
        const envelope = frame.text ? JSON.parse(frame.text) : undefined;
        const message = envelope?.message ?? envelope;
        const event = message?.type === "plugin.rpc.event" ? message.payload?.event : undefined;
        const workspace = event && observedWorkspace(event);
        if (workspace) {
          publishFixture = (update) => {
            message.payload.event = { type: "workspace", workspace: update(workspace) };
            socket.send(JSON.stringify(envelope));
          };
        }
        sendWsFrames(socket, frame.frames);
      }
      server.onMessage(receive);
    }
    await page.routeWebSocket(daemonWsRoutePattern(), routeSocket);
    function withNeighbors(
      workspace: FleetWorkspace,
      taskId: string,
      priorDay: string,
      moved: boolean,
    ) {
      const target = workspace.assignments.find((item) => item.id === taskId);
      if (!target || target.status !== "canceled") throw new Error("Missing canceled assignment");
      return {
        ...workspace,
        spaces: workspace.spaces.map((item) =>
          item.id === target.spaceId ? { ...item, longTaskId: "prior-day-neighbor" } : item,
        ),
        assignments: [
          ...workspace.assignments.filter((item) => item.id !== taskId),
          { ...target, createdAt: moved ? priorDay : target.createdAt },
          { ...target, id: "current-day-neighbor", title: "Current day neighbor" },
          {
            ...target,
            id: "prior-day-neighbor",
            title: "Prior day neighbor",
            createdAt: priorDay,
          },
        ],
      };
    }
    await withBunnyPanel(page, async ({ client, workspaceId, spaceId, agentId }) => {
      targetWorkspace = workspaceId;
      const title = "Live assignment";
      const worker = createAssignment.output.parse(
        await client.invokePluginRpc("bunny", createAssignment.name, {
          workspaceId,
          agentId,
          spaceId,
          title,
          brief,
        }),
      );
      if (!worker.agentId) throw new Error("Expected a running child");
      await page.getByRole("button", { name: "任务", exact: true }).click();
      const date = await page.evaluate(browserDate, worker.createdAt);
      const dateHeader = page.getByRole("button", { name: `▾ ${date} · 1`, exact: true });
      const entry = dateHeader
        .locator("..")
        .getByRole("button", { name: `查看任务详情 ${title}`, exact: true });
      await entry.click();
      const body = page.getByText(brief, { exact: true });
      await expect(body).toBeVisible();
      const scroller = await bunnyScroller(body);
      await scroller.evaluate(setScrollOffset, 120);
      const before = await scroller.evaluate(scrollOffset);
      expect(before).toBeGreaterThan(0);
      await selectBunnyTaskText(body);
      const selection = await readBunnySelection(page);
      expect(selection.text).toBe("Review the l");
      await capture(page, testInfo, "bunny-live-detail-running");

      await client.cancelAgent(worker.agentId);
      await expect(page.getByText("已取消 · main", { exact: true })).toBeVisible();
      await expect(body).toBeVisible();
      const after = await scroller.evaluate(scrollOffset);
      expect(after).toBe(before);
      expect(await readBunnySelection(page)).toEqual(selection);
      await testInfo.attach("bunny-live-detail-offsets", {
        body: JSON.stringify({ before, after, selection }),
        contentType: "application/json",
      });
      await capture(page, testInfo, "bunny-live-detail-canceled");
      // Only the isolated browser subscription receives a different creation date.
      // The real cancellation above leaves the production ledger date unchanged.
      const priorDay = new Date(Date.parse(worker.createdAt) - 172_800_000).toISOString();
      const destination = await page.evaluate(browserDate, priorDay);
      const publish = publishFixture;
      if (!publish) throw new Error("Missing the live Bunny workspace event");
      function seedNeighbors(snapshot: FleetWorkspace) {
        return withNeighbors(snapshot, worker.id, priorDay, false);
      }
      publish(seedNeighbors);
      const currentNeighbor = page.getByRole("button", {
        name: "查看任务详情 Current day neighbor",
      });
      const priorNeighbor = page.getByRole("button", { name: "查看任务详情 Prior day neighbor" });
      const from = page.getByRole("button", { name: new RegExp(`${date} · 2`) });
      const to = page.getByRole("button", { name: new RegExp(`${destination} · 1`) });
      await expect(
        from.locator("..").getByRole("button", { name: `查看任务详情 ${title}`, exact: true }),
      ).toHaveCount(1);
      await expect(to).toHaveCount(1);
      await expect(body).toBeVisible();
      await capture(page, testInfo, "bunny-live-detail-before-date-move");
      function moveTarget(snapshot: FleetWorkspace) {
        return withNeighbors(snapshot, worker.id, priorDay, true);
      }
      publish(moveTarget);
      const originalGroup = page
        .getByRole("button", { name: new RegExp(`${date} · 1`) })
        .locator("..");
      const newGroup = page
        .getByRole("button", { name: new RegExp(`${destination} · 2`) })
        .locator("..");
      await expect(
        originalGroup.getByRole("button", { name: `查看任务详情 ${title}`, exact: true }),
      ).toHaveCount(0);
      await expect(
        newGroup.getByRole("button", { name: `查看任务详情 ${title}`, exact: true }),
      ).toHaveCount(1);
      await expect(
        originalGroup.getByRole("button", { name: "查看任务详情 Current day neighbor" }),
      ).toHaveCount(1);
      await expect(
        newGroup.getByRole("button", { name: "查看任务详情 Prior day neighbor" }),
      ).toHaveCount(1);
      await expect(currentNeighbor).toHaveCount(1);
      await expect(priorNeighbor).toHaveCount(1);
      await expect(body).toBeVisible();
      expect(await scroller.evaluate(scrollOffset)).toBe(before);
      expect(await readBunnySelection(page)).toEqual(selection);
      await capture(page, testInfo, "bunny-live-detail-after-date-move");
      await testInfo.attach("bunny-live-detail-date-move", {
        body: JSON.stringify({ taskId: worker.id, date, destination, offset: before, selection }),
        contentType: "application/json",
      });
      function restoreSnapshot(snapshot: FleetWorkspace) {
        return snapshot;
      }
      publish(restoreSnapshot);
      await scroller.dispose();
      await page.getByRole("button", { name: "关闭任务详情", exact: true }).click();
      await expect(body).toHaveCount(0);
      // A live status change leaves createdAt and the task's date group intact.
      await expect(dateHeader).toBeVisible();
      await expect(entry.getByText(/实现 · 已取消/)).toBeVisible();
    });
  });

  test("Bunny creates an independent workspace, selects it and dispatches there", async ({
    page,
  }, testInfo) => {
    const gate = await installDaemonWebSocketGate(page);
    await withBunnyPanel(page, async ({ client, workspaceId, agentId }) => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const field = (name: string) => page.getByRole("textbox", { name, exact: true });
      const title = "Bunny 研究室";
      await button("新建事项").click();
      await button("创建事项").click();
      await expect(page.getByText("事项需要名称和目标。")).toBeVisible();
      await field("名称").fill("原工作区草稿");
      await button("新建工作区").click();
      await expect(page.getByText("事项需要名称和目标。")).toHaveCount(0);
      await expect(button("创建工作区")).toBeDisabled();
      await field("工作区名称").fill(title);
      await field("项目目录（选填）").fill("relative/path");
      await button("创建工作区").click();
      await expect(page.getByRole("alert").filter({ hasText: "绝对路径" })).toBeVisible();
      await expect(field("工作区名称")).toHaveValue(title);
      await field("工作区名称").fill(title + " ");
      await button("创建工作区").click();
      await expect(page.getByRole("alert").filter({ hasText: "绝对路径" })).toBeVisible();
      const requests = bunnyWorkspaceRequests(gate);
      expect(requests).toHaveLength(2);
      expect(requests[1]).toEqual(requests[0]);
      await field("项目目录（选填）").fill("");
      await capture(page, testInfo, "bunny-new-workspace");
      await button("创建工作区").click();
      try {
        await expect(page.getByText("创建到 " + title, { exact: true })).toBeVisible();
        const created = await findBunnyWorkspace(client, title);
        if (!created) throw new Error("Expected a new Bunny workspace");
        expect(created.id).not.toBe(workspaceId);
        const input = bunnyWorkspaceRequests(gate).at(-1);
        expect(input?.requestId).not.toBe(requests[0].requestId);
        await expect(
          client.invokePluginRpc("bunny", createBunnyWorkspace.name, input),
        ).resolves.toMatchObject({ workspaceId: created.id });
        expect(path.dirname(created.workspaceDirectory)).toBe(
          process.env.E2E_PASEO_HOME + "-bunny-workspaces",
        );
        expect(path.basename(created.workspaceDirectory)).toMatch(/^workspace-[a-f0-9]{24}$/);
        expect((await lstat(created.workspaceDirectory)).isDirectory()).toBe(true);
        await expect(page.getByText(created.workspaceDirectory, { exact: true })).toBeVisible();
        await expect(field("名称")).toHaveValue("");
        await field("名称").fill("设计评审");
        await field("目标").fill("整理评审意见");
        await page.emulateMedia({ colorScheme: "dark" });
        await page.setViewportSize(COMPACT_VIEWPORT);
        await capture(page, testInfo, "bunny-workspace-space");
        await button("创建事项").click();
        await expect(button("标记事项完成")).toBeVisible();
        await expect(button("Bunny Docs")).toHaveCount(0);
        await button("任务").click();
        await field("标题").fill("Collect feedback");
        await field("说明").fill("Summarize design notes");
        await button("派发任务").click();
        await expect(page.getByText(/实现 · 进行中/)).toBeVisible();
        await checkBunnyWorker(client, agentId, workspaceId, created);
        await button("全部工作区").click();
        await button("事项").click();
        await button("新建事项").click();
        await expect(field("名称")).toHaveValue("原工作区草稿");
      } finally {
        await cleanBunnyWorkspace(client, title, "directory");
      }
    });
  });

  test("Bunny creates a worktree space and toggles a long task line", async ({
    page,
  }, testInfo) => {
    await withBunnyPanel(page, async ({ client, workspaceId }) => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const field = (name: string) => page.getByRole("textbox", { name, exact: true });
      const title = "Bunny worktree project";
      try {
        await button("新建事项").click();
        await button("新建 worktree").click();
        await field("工作区名称").fill(title);
        await field("名称").fill("Worktree docs");
        await field("目标").fill("Ship the worktree change");
        await capture(page, testInfo, "bunny-worktree-form");
        await button("创建工作区并创建事项").click();
        await expect(button("Worktree docs")).toBeVisible();
        const created = await findBunnyWorkspace(client, title);
        if (!created) throw new Error("Expected a new worktree workspace");
        expect(created.id).not.toBe(workspaceId);
        await capture(page, testInfo, "bunny-worktree-created");
        await button("任务").click();
        await field("标题").fill("Long task");
        await field("说明").fill("Track this task line");
        await button("派发任务").click();
        await expect(page.getByText(/实现 · 进行中/)).toBeVisible();
        await button("设为长任务线 Long task").click();
        await expect(page.getByText("长任务线", { exact: true })).toBeVisible();
        await capture(page, testInfo, "bunny-long-task");
        await button("取消长任务线 Long task").click();
        await expect(page.getByText("长任务线", { exact: true })).toHaveCount(0);
        await expect(button("清理旧任务")).toBeVisible();
        const { entries } = await client.fetchAgents({ scope: "active" });
        let workerId: string | undefined;
        for (const entry of entries) {
          if (entry.agent.workspaceId === created.id) {
            workerId = entry.agent.id;
            break;
          }
        }
        if (!workerId) throw new Error("Expected a worker for the long task");
        await client.cancelAgent(workerId);
        await expect(button("重试任务 Long task")).toBeEnabled({ timeout: 20_000 });
        await capture(page, testInfo, "bunny-task-failed");
        await button("重试任务 Long task").click();
        await expect(page.getByText(/第 2 次尝试/)).toBeVisible();
        const after = await client.fetchAgents({ scope: "active" });
        for (const entry of after.entries) {
          if (entry.agent.workspaceId === created.id) {
            await client.cancelAgent(entry.agent.id);
          }
        }
      } finally {
        await cleanBunnyWorkspace(client, title, "worktree");
      }
    });
  });

  test("Bunny keeps directory drafts when switching target modes", async ({ page }) => {
    await withBunnyPanel(page, async () => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const field = (name: string) => page.getByRole("textbox", { name, exact: true });
      await button("新建事项").click();
      await button("按目录新建工作区").click();
      await field("工作区名称").fill("Directory draft");
      await field("项目目录").fill("/tmp/bunny-directory-draft");
      await field("名称").fill("Directory space");
      await field("目标").fill("Keep directory draft");
      await button("新建 worktree").click();
      await button("按目录新建工作区").click();
      await expect(field("工作区名称")).toHaveValue("Directory draft");
      await expect(field("项目目录")).toHaveValue("/tmp/bunny-directory-draft");
      await expect(field("名称")).toHaveValue("Directory space");
      await expect(field("目标")).toHaveValue("Keep directory draft");
    });
  });

  async function checkLegacyBunnyDates({ page }: { page: Page }, testInfo: TestInfo) {
    const timezone = await page.context().newCDPSession(page);
    await timezone.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
    const utcProbe = await page.evaluate(() => new Date("2026-01-02T00:00:00").toISOString());
    expect(utcProbe).toBe("2026-01-02T00:00:00.000Z");
    await withBunnyPanel(
      page,
      async ({ client, workspaceId, workspaceDirectory, agentId, spaceId }) => {
        const button = (name: string) => page.getByRole("button", { name, exact: true });
        const home = process.env.E2E_PASEO_HOME;
        if (!home) throw new Error("E2E_PASEO_HOME is required");
        const ledgerFile = path.join(home, "plugin-settings", "bunny", "data", "ledger.json");
        const ledger = JSON.parse(await readFile(ledgerFile, "utf8"));
        const bucket = ledger.workspaces[workspaceId];
        if (!bucket) throw new Error("Missing Bunny workspace bucket");
        const dayMs = 24 * 60 * 60 * 1000;
        const oldDate = new Date(Date.now() - 3 * dayMs).toISOString().slice(0, 10);
        const old = `${oldDate}T12:00:00.000Z`;
        // Shanghai midnight on the following date is still oldDate in the UTC browser.
        const [year, month, day] = new Date(Date.parse(old) + dayMs)
          .toISOString()
          .slice(0, 10)
          .split("-");
        const oldSlash = `${month}/${day}/${year}`;
        const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const now = new Date().toISOString();
        const make = (
          id: string,
          title: string,
          status: string,
          createdAt: string,
          extra: Record<string, unknown> = {},
        ) => ({
          id,
          spaceId,
          title,
          brief: "Do it",
          role: "worker",
          status,
          agentId: null,
          coordinatorAgentId: agentId,
          provider: null,
          model: null,
          summary: null,
          error: null,
          attempt: 0,
          createdAt,
          updatedAt: createdAt,
          ...extra,
        });
        const oldDone = make("as_old_done", "Old done", "succeeded", oldSlash, {
          summary: "Old done summary",
        });
        const oldFailed = make("as_old_failed", "Old failed", "failed", old, {
          error: "Old failure",
        });
        const oldOpen = make("as_old_open", "Old open", "queued", old, { updatedAt: now });
        const recentDone = make("as_recent_done", "Recent done", "succeeded", recent, {
          summary: "Recent done summary",
        });
        const longTask = make("as_long_line", "Long line", "succeeded", old, {
          summary: "Long line summary",
        });
        const ambiguous = make("as_ambiguous", "Ambiguous date", "succeeded", "01/01/0049");
        // Four hours newer than the cutoff in UTC, four hours older in Shanghai.
        const localDate = new Date(Date.now() - 20 * 60 * 60 * 1000).toISOString().slice(0, -1);
        const localDone = make("as_local_done", "Shanghai local date", "succeeded", localDate);
        const localInstant = Date.parse(`${localDate}+08:00`);
        const localUtcDate = new Date(localInstant).toISOString().slice(0, 10);
        expect(localInstant).toBeLessThan(Date.now() - dayMs);
        expect(Date.parse(`${localDate}Z`)).toBeGreaterThan(Date.now() - dayMs);
        bucket.assignments = [
          oldDone,
          oldFailed,
          oldOpen,
          recentDone,
          longTask,
          ambiguous,
          localDone,
        ];
        bucket.deliverables = [
          { id: "dl_old", spaceId, assignmentId: oldDone.id, path: "old.md", createdAt: old },
          { id: "dl_long", spaceId, assignmentId: longTask.id, path: "long.md", createdAt: old },
          {
            id: "dl_local",
            spaceId,
            assignmentId: localDone.id,
            path: "local.md",
            createdAt: old,
          },
          {
            id: "dl_ambiguous",
            spaceId,
            assignmentId: ambiguous.id,
            path: "ambiguous.md",
            createdAt: old,
          },
        ];
        let space: { longTaskId?: string | null } | undefined;
        for (const item of bucket.spaces) {
          if (item.id === spaceId) {
            space = item;
            break;
          }
        }
        if (!space) throw new Error("Missing Bunny space");
        space.longTaskId = longTask.id;
        await writeFile(path.join(workspaceDirectory, "long.md"), "# Long task report\n");
        await writeFile(
          path.join(workspaceDirectory, "ambiguous.md"),
          "# Preserved legacy report\n",
        );
        await writeFile(ledgerFile, JSON.stringify(ledger));
        expect(await client.reloadPlugin("bunny")).toMatchObject({ status: "running" });
        await page.goto(buildAgentRoute(workspaceId, agentId));
        await runCommand(page, "Open Bunny");
        await button("Bunny Docs").click();
        await button("任务").click();
        const oldExpanded = button(`▾ ${oldDate} · 4`);
        const oldCollapsed = button(`▸ ${oldDate} · 4`);
        const localCollapsed = button(`▸ ${localUtcDate} · 1`);
        const localExpanded = button(`▾ ${localUtcDate} · 1`);
        const oldTasks = ["Old done", "Old failed", "Old open", "Long line"];
        await expect(oldExpanded).toBeVisible();
        for (const title of oldTasks) {
          await expect(oldExpanded.locator("..").getByText(title, { exact: true })).toBeVisible();
        }
        await expect(localCollapsed).toBeVisible();
        await expect(button("查看任务详情 Shanghai local date")).toHaveCount(0);
        await expect(page.getByText("Recent done", { exact: true })).toBeVisible();
        await expect(button("查看任务详情 Ambiguous date")).toBeVisible();
        await oldExpanded.click();
        await expect(oldCollapsed).toBeVisible();
        for (const title of oldTasks) {
          await expect(page.getByText(title, { exact: true })).toHaveCount(0);
        }
        await expect(localCollapsed).toBeVisible();
        await expect(page.getByText("Recent done", { exact: true })).toBeVisible();
        await capture(page, testInfo, "bunny-old-folded");
        await localCollapsed.click();
        await expect(
          localExpanded.locator("..").getByText("Shanghai local date", { exact: true }),
        ).toBeVisible();
        await expect(oldCollapsed).toBeVisible();
        await oldCollapsed.click();
        for (const title of oldTasks) {
          await expect(oldExpanded.locator("..").getByText(title, { exact: true })).toBeVisible();
        }
        await expect(localExpanded).toBeVisible();
        await capture(page, testInfo, "bunny-old-expanded");
        await button("清理旧任务").click();
        await expect(page.getByText("Old done", { exact: true })).toHaveCount(0);
        await expect(page.getByText("Old failed", { exact: true })).toHaveCount(0);
        await expect(button("查看任务详情 Shanghai local date")).toHaveCount(0);
        await expect(page.getByText("Old open", { exact: true })).toBeVisible();
        await expect(page.getByText("Long line", { exact: true })).toBeVisible();
        await expect(page.getByText("Recent done", { exact: true })).toBeVisible();
        await expect(button("查看任务详情 Ambiguous date")).toBeVisible();
        await expect(button(`▾ ${oldDate} · 2`)).toBeVisible();
        await expect(localExpanded).toHaveCount(0);
        await capture(page, testInfo, "bunny-old-cleaned");
        await button("交付物").click();
        await expect(page.getByText("long.md", { exact: true })).toBeVisible();
        await expect(page.getByText("old.md", { exact: true })).toHaveCount(0);
        await expect(page.getByText("local.md", { exact: true })).toHaveCount(0);
        await expect(button("打开 ambiguous.md")).toBeVisible();
        await capture(page, testInfo, "bunny-deliverables");
        await button("打开 long.md").click();
        await expect(page.getByTestId("workspace-tab-file_long.md")).toBeVisible();
        await expect(
          page.getByTestId("workspace-file-pane").getByText("Long task report", { exact: true }),
        ).toBeVisible();
        await capture(page, testInfo, "bunny-deliverable-opened");
        await page.getByTestId(/^workspace-tab-plugin_agent_.*_bunny_/).click();
        await button("任务").click();
        await button("查看任务详情 Long line").click();
        await expect(button("关闭任务详情")).toBeVisible();
        await client.invokePluginRpc("bunny", setLongTask.name, {
          workspaceId,
          spaceId,
          assignmentId: null,
        });
        const removed = cleanupAssignments.output.parse(
          await client.invokePluginRpc("bunny", cleanupAssignments.name, {
            workspaceId,
            spaceId,
            agentId,
          }),
        );
        expect(removed.removedAssignmentIds).toEqual([longTask.id]);
        await expect(button("关闭任务详情")).toHaveCount(0);
        await expect(button("查看任务详情 Long line")).toHaveCount(0);
        await button("查看任务详情 Recent done").click();
        await expect(button("关闭任务详情")).toBeVisible();
        await expect(page.getByText("Recent done summary", { exact: true }).last()).toBeVisible();
        await button("关闭任务详情").click();
        await button("交付物").click();
        await button("打开 ambiguous.md").click();
        await expect(
          page
            .getByTestId("workspace-file-pane")
            .getByText("Preserved legacy report", { exact: true }),
        ).toBeVisible();
      },
    );
    await timezone.detach();
  }

  shanghaiDaemonTest.describe("Bunny legacy timestamps", () => {
    shanghaiDaemonTest(
      "Bunny folds old tasks, keeps long lines and cleans old closed tasks",
      checkLegacyBunnyDates,
    );
  });

  test("Bunny keeps the chosen destination across removal, late creation and restore", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    await withBunnyPanel(page, async ({ client, workspaceDirectory }) => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const title = "Bunny restore target";
      const missing = page.getByText(/所选工作区尚未同步或已移除/);
      await button("新建工作区").click();
      await page.getByLabel("工作区名称").fill(title);
      await page.getByLabel("项目目录（选填）").fill(workspaceDirectory);
      const response = "plugin.rpc.invoke.response";
      gate.holdNextServerMessage(response);
      await button("创建工作区").click();
      await gate.waitForHeldServerMessage(response);
      try {
        await expect(button(title).last()).toBeVisible();
        const created = await findBunnyWorkspace(client, title);
        if (!created) throw new Error("Missing workspace during delayed creation");
        await client.archiveWorkspace(created.id);
        await expect(button(title)).toHaveCount(0);
        gate.releaseHeldServerMessage(response);
        await expect(missing).toBeVisible();
        await expect(button("创建事项")).toHaveCount(0);
        await expect(button(title)).toHaveCount(0);
        await client.undoWorkspaceArchive(created.id);
        await expect(page.getByText("创建到 " + title, { exact: true })).toBeVisible();
        const name = page.getByRole("textbox", { name: "名称", exact: true });
        await name.fill("保留目标草稿");
        await client.archiveWorkspace(created.id);
        await expect(missing).toBeVisible();
        await expect(button("创建事项")).toHaveCount(0);
        await client.undoWorkspaceArchive(created.id);
        await expect(name).toHaveValue("保留目标草稿");
        await expect(page.getByText("创建到 " + title, { exact: true })).toBeVisible();
      } finally {
        const created = await findBunnyWorkspace(client, title);
        if (created) await client.archiveWorkspace(created.id);
      }
    });
  });

  for (const responseFirst of [false, true]) {
    const order = responseFirst ? "after" : "before";
    test(`Bunny reconnects when the list closes ${order} the workspace response`, async ({
      page,
    }) => {
      const gate = await installDaemonWebSocketGate(page);
      await withBunnyPanel(page, async ({ client, workspaceDirectory, workspaceId }) => {
        const button = (name: string) => page.getByRole("button", { name, exact: true });
        const title = "Bunny reconnected";
        await button("新建工作区").click();
        await page.getByLabel("工作区名称").fill(title);
        await page.getByLabel("项目目录（选填）").fill(workspaceDirectory);
        const event = "plugin.rpc.event";
        gate.holdNextServerMessage(event);
        await client.setWorkspaceTitle(workspaceId, "Bunny original");
        await gate.waitForHeldServerMessage(event);
        gate.closeHeldPluginSubscription();
        await expect(button("创建工作区")).toBeDisabled();
        await button("重新连接").click();
        await expect(button("创建工作区")).toBeEnabled();
        await expect(page.getByLabel("工作区名称")).toHaveValue(title);
        await expect(page.getByLabel("项目目录（选填）")).toHaveValue(workspaceDirectory);

        const response = "plugin.rpc.invoke.response";
        gate.holdNextServerMessage(event);
        gate.holdNextServerMessage(response);
        await button("创建工作区").click();
        await gate.waitForHeldServerMessage(response);
        try {
          await gate.waitForHeldServerMessage(event);
          if (responseFirst) {
            gate.releaseHeldServerMessage(response);
            await expect(page.getByText(/所选工作区尚未同步或已移除/)).toBeVisible();
          }
          gate.closeHeldPluginSubscription("Workspace stream interrupted");
          await expect(button("重新连接")).toBeVisible();
          if (!responseFirst) gate.releaseHeldServerMessage(response);
          await expect(page.getByText(/已创建，重新连接后即可查看/)).toBeVisible();
          await expect(button("创建事项")).toHaveCount(0);
          await button("重新连接").click();
          await expect(page.getByText("创建到 " + title, { exact: true })).toBeVisible();
          await expect(button("创建事项")).toBeEnabled();
          expect(bunnyWorkspaceRequests(gate)).toHaveLength(1);
        } finally {
          const created = await findBunnyWorkspace(client, title);
          if (created) await client.archiveWorkspace(created.id);
        }
      });
    });
  }

  test("Bunny keeps the selected view when creation from an existing directory completes late", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    await withBunnyPanel(page, async ({ client, workspaceId, workspaceDirectory }) => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const title = "Bunny project folder";
      await button("新建工作区").click();
      await page.getByLabel("工作区名称").fill(title);
      await page.getByLabel("项目目录（选填）").fill(workspaceDirectory);
      gate.holdNextClientRequest("plugin.rpc.invoke.request");
      await button("创建工作区").click();
      await gate.waitForHeldClientRequest();
      try {
        await expect(button("创建工作区")).toBeDisabled();
        await button("交付物").click();
      } finally {
        gate.releaseHeldClientRequest();
      }
      try {
        await expect(button(title).last()).toBeVisible();
        const created = await findBunnyWorkspace(client, title);
        expect(created?.workspaceDirectory).toBe(workspaceDirectory);
        expect(created?.id).not.toBe(workspaceId);
        await expect(page.getByText(/还没有交付物/)).toBeVisible();
        await button("事项").click();
        await expect(button("Bunny Docs")).toBeVisible();
        await expect(page.getByText("创建到 " + title, { exact: true })).toHaveCount(0);
      } finally {
        const created = await findBunnyWorkspace(client, title);
        if (created) await client.archiveWorkspace(created.id);
      }
    });
  });

  test("Bunny enables a busy chief without interrupting the current turn", async ({ page }) => {
    await withBunnyPanel(page, async ({ client, agentId }) => {
      const status = async () => (await client.fetchAgent({ agentId }))?.agent.status;
      const enable = () =>
        client.invokePluginRpc("bunny", enableBunny.name, { agentId, enabled: true });
      await client.sendAgentMessage(agentId, "Keep streaming while Bunny is enabled");
      await expect.poll(status).toBe("running");
      await enable();
      await enable();
      expect(await status()).toBe("running");
      await expect.poll(status, { timeout: 20000 }).toBe("closed");
      await client.sendAgentMessage(agentId, "Use the new chief session");
      await expect.poll(status).toBe("running");
      await enable();
      expect(await status()).toBe("running");
      await client.cancelAgent(agentId);
    });
  });

  test("Bunny follows replacement turns and rejects turning an assigned child into a chief", async ({
    page,
  }) => {
    await withBunnyPanel(page, async ({ client, workspaceId, agentId, spaceId }) => {
      const job = createAssignment.output.parse(
        await client.invokePluginRpc("bunny", createAssignment.name, {
          workspaceId,
          agentId,
          spaceId,
          title: "Review guide",
          brief: "Check guide",
          role: "explore",
        }),
      );
      if (!job.agentId) throw new Error("No child");
      const child = job.agentId;
      await page.getByRole("button", { name: "任务", exact: true }).click();
      await expect(page.getByText(/探查 · 进行中/)).toBeVisible();
      await expect(
        client.invokePluginRpc("bunny", enableBunny.name, { agentId: child, enabled: true }),
      ).rejects.toThrow(/子代理/);
      await client.sendAgentMessage(child, "Check index first", {
        activeTurnBehavior: "interrupt",
      });
      await expect(page.getByText(/探查 · 待补总结/)).toBeVisible({ timeout: 20000 });
      await page.goto(buildAgentRoute(workspaceId, agentId));
      await expect(page.getByText(/Bunny · Review guide · 待补总结/)).toBeVisible();
      await expect(page.getByText(/Bunny · Review guide · 已取消/)).toHaveCount(0);
    });
  });

  test("Bunny separates drafts and keeps edits made while a dispatch is pending", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    await withBunnyPanel(page, async ({ client }) => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const field = (name: string) => page.getByRole("textbox", { name, exact: true });
      const workspaceTabs = button("全部工作区").locator("..");
      const workspaceTab = (name: string) =>
        workspaceTabs.getByRole("button", { name, exact: true });
      await button("Bunny Docs").click();
      await button("任务").click();
      await field("标题").fill("Check A");
      await field("说明").fill("Check first project");
      await button("核验").click();
      const other = await seedWorkspace({ repoPrefix: "bunny-other-", title: "Another workspace" });
      try {
        await expect(workspaceTab("Another workspace")).toBeVisible();
        await client.setWorkspaceTitle(other.workspaceId, "Renamed workspace");
        await expect(workspaceTab("Renamed workspace")).toBeVisible();
        await workspaceTab("Renamed workspace").click();
        await button("事项").click();
        await button("新建事项").click();
        await field("名称").fill("Bunny B");
        await field("目标").fill("Ship B");
        await button("创建事项").click();
        await expect(button("Bunny B")).toBeVisible();
        await expect(button("标记事项完成")).toBeVisible();
        await button("标记事项完成").click();
        await button("重新打开事项").click();
        await expect(button("标记事项完成")).toBeVisible();
        await button("任务").click();
        await expect(field("标题")).toHaveValue("");
        await expect(field("说明")).toHaveValue("");
        await field("标题").fill("Edit B");
        await button("全部工作区").click();
        await button("事项").click();
        await button("Bunny Docs").click();
        await button("任务").click();
        await expect(field("标题")).toHaveValue("Check A");
        await expect(field("说明")).toHaveValue("Check first project");
        gate.holdNextClientRequest("plugin.rpc.invoke.request");
        await button("派发任务").click();
        await gate.waitForHeldClientRequest();
        try {
          await field("标题").fill("Next A");
          await button("交付物").click();
        } finally {
          gate.releaseHeldClientRequest();
        }
        await expect(page.getByText(/还没有交付物/)).toBeVisible();
        await button("任务").click();
        await expect(page.getByText(/核验 · 进行中/)).toBeVisible();
        await expect(field("标题")).toHaveValue("Next A");
        await button("全部工作区").click();
        await expect(field("标题")).toHaveCount(0);
        await expect(page.getByText("Check A", { exact: true })).toBeVisible();
        await button("事项").click();
        await button("Bunny B").click();
        await button("任务").click();
        await expect(field("标题")).toHaveValue("Edit B");
        await button("全部事项").click();
        await expect(page.getByText("Check A", { exact: true })).toBeVisible();
      } finally {
        await other.cleanup();
      }
    });
  });

  test("Bunny isolates simultaneous brief edits and does not redirect a late creation", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    await withBunnyPanel(page, async ({ client, workspaceId, spaceId }) => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const field = (name: string) => page.getByRole("textbox", { name, exact: true });
      await button("新建事项").click();
      await button("创建事项").click();
      await expect(page.getByText("事项需要名称和目标。")).toBeVisible();
      await field("名称").fill("Second brief");
      await field("目标").fill("Review");
      gate.holdNextClientRequest("plugin.rpc.invoke.request");
      await button("创建事项").click();
      await gate.waitForHeldClientRequest();
      try {
        await field("名称").fill("Next space");
        await button("Bunny Docs").click();
      } finally {
        gate.releaseHeldClientRequest();
      }
      await expect(button("Second brief")).toBeVisible();
      await expect(field("名称")).toHaveValue("Next space");
      await expect(button("编辑简报")).toBeVisible();
      await button("新建事项").click();
      await button("编辑简报").click();
      await field("事项简报").fill("Draft A");
      gate.holdNextClientRequest("plugin.rpc.invoke.request");
      await button("保存简报").click();
      await gate.waitForHeldClientRequest();
      try {
        await button("Second brief").click();
        await button("编辑简报").click();
        await expect(field("事项简报")).toBeEditable();
        await field("事项简报").fill("Draft B");
      } finally {
        gate.releaseHeldClientRequest();
      }
      await button("保存简报").click();
      await expect(page.getByText("Draft B", { exact: true })).toBeVisible();
      await button("Bunny Docs").click();
      await expect(page.getByText("Draft A", { exact: true })).toBeVisible();
      await expect(
        client.invokePluginRpc("bunny", writeContext.name, {
          workspaceId,
          spaceId,
          revision: 1,
          context: "stale",
        }),
      ).resolves.toMatchObject({ status: "conflict", revision: 2, context: "Draft A" });
    });
  });

  test("Bunny protects unsaved drafts across tabs and clears the warning after saving", async ({
    page,
  }) => {
    await withBunnyPanel(page, async () => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const field = (name: string) => page.getByRole("textbox", { name, exact: true });
      const tab = page
        .getByTestId(/^workspace-tab-plugin_agent_.*_bunny_/)
        .filter({ visible: true })
        .first();
      const unsaved = tab.getByTestId(/^workspace-tab-modified-/);
      await expect(tab).toBeVisible();
      await button("Bunny Docs").click();
      await button("编辑简报").click();
      await expect(unsaved).toHaveCount(0);
      await field("事项简报").fill("Keep this draft");
      await button("任务").click();
      await expect(unsaved).toBeVisible({ timeout: 3000 });
      await tab.click({ button: "right" });
      await dismissUnsavedClose(page);
      await field("标题").fill("Another draft");
      await button("事项").click();
      await expect(field("事项简报")).toHaveValue("Keep this draft");
      await button("保存简报").click();
      await expect(page.getByText("Keep this draft", { exact: true })).toBeVisible();
      await expect(unsaved).toBeVisible();
      await button("任务").click();
      await field("标题").clear();
      await expect(unsaved).toHaveCount(0);
      await button("事项").click();
      await button("新建事项").click();
      await field("名称").fill("Draft space");
      await button("新建事项").click();
      await expect(unsaved).toBeVisible();
      await button("新建事项").click();
      await field("名称").clear();
      await expect(unsaved).toHaveCount(0);
    });
  });

  test("Bunny blocks nested dispatch and planning from a child conversation", async ({ page }) => {
    await withBunnyPanel(page, async ({ client, workspaceId, agentId, spaceId }) => {
      const dispatch = (parent: string) =>
        client.invokePluginRpc("bunny", createAssignment.name, {
          workspaceId,
          agentId: parent,
          spaceId,
          title: "Review",
          brief: "Check",
          role: "explore",
        });
      const child = createAssignment.output.parse(await dispatch(agentId)).agentId;
      if (!child) throw new Error("No child");
      await expect(dispatch(child)).rejects.toThrow(/子代理/);
      await expect(
        client.invokePluginRpc("bunny", newSegment.name, { workspaceId, agentId: child }),
      ).rejects.toThrow(/子代理/);
      await expect(
        client.invokePluginRpc("bunny", createBunnyWorkspace.name, {
          agentId: child,
          title: "Unexpected nested workspace",
          requestId: "child-attempt",
        }),
      ).rejects.toThrow(/子代理/);
      await page.goto(buildAgentRoute(workspaceId, child));
      await runCommand(page, "Open Bunny");
      await expect(page.getByRole("button", { name: "新建工作区", exact: true })).toHaveCount(0);
      await page.getByRole("button", { name: "Bunny Docs", exact: true }).click();
      await page.getByRole("button", { name: "任务", exact: true }).click();
      await expect(page.getByText("请回到主管会话派发任务。")).toBeVisible();
      await expect(page.getByRole("button", { name: "派发任务" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "清理旧任务" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "把这段对话设为 Bunny 主管" })).toHaveCount(0);
      await client.cancelAgent(child);
    });
  });

  test("Bunny keeps the local draft until a conflicting brief is explicitly merged", async ({
    page,
  }, testInfo) => {
    test.setTimeout(60_000);
    await withBunnyPanel(page, async ({ client, workspaceId, spaceId }) => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      await button("Bunny Docs").click();
      await button("编辑简报").click();
      const draft = page.getByRole("textbox", { name: "事项简报" });
      await draft.fill("My local draft");
      const update = (revision: number, context: string) =>
        client.invokePluginRpc("bunny", writeContext.name, {
          workspaceId,
          spaceId,
          revision,
          context,
        });
      await update(1, "Another writer");
      await button("保存简报").click();
      await expect(page.getByText("Another writer", { exact: true })).toBeVisible();
      await expect(draft).toHaveValue("My local draft");
      await page.screenshot({ path: testInfo.outputPath("bunny-wide.png") });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.setViewportSize(COMPACT_VIEWPORT);
      await update(2, "A newer version");
      await button("保存合并后的简报").click();
      await expect(page.getByText("A newer version", { exact: true })).toBeVisible();
      await expect(draft).toHaveValue("My local draft");
      await page.screenshot({ path: testInfo.outputPath("bunny-compact.png") });
      await draft.fill("My local draft + A newer version");
      await button("保存合并后的简报").click();
      await expect(draft).not.toBeVisible();
      await expect(
        page.getByText("My local draft + A newer version", { exact: true }),
      ).toBeVisible();
      await expect(update(3, "stale")).resolves.toMatchObject({
        status: "conflict",
        revision: 4,
        context: "My local draft + A newer version",
      });
      await button("编辑简报").click();
      await draft.fill("Discard this draft");
      await update(4, "Last saved version");
      await button("保存简报").click();
      await button("放弃草稿，使用最新版本").click();
      await expect(draft).not.toBeVisible();
      await expect(page.getByText("Last saved version", { exact: true })).toBeVisible();
    });
  });

  test("Bunny reports canceled and unreported turns in the panel and chief timeline", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await withBunnyPanel(page, async ({ client, workspaceId, spaceId, agentId }) => {
      const dispatch = async (title: string) =>
        createAssignment.output.parse(
          await client.invokePluginRpc("bunny", createAssignment.name, {
            workspaceId,
            agentId,
            spaceId,
            title,
            brief: "Check the guide",
            role: "explore",
          }),
        );
      await page.getByRole("button", { name: "任务", exact: true }).click();
      const first = await dispatch("Interrupted");
      if (!first.agentId) throw new Error("Expected Bunny to attach the child before returning");
      await client.cancelAgent(first.agentId);
      await expect(page.getByText(/探查 · 已取消/)).toBeVisible();
      await dispatch("No report");
      await expect(page.getByText(/探查 · 待补总结/)).toBeVisible({ timeout: 25_000 });
      await page.goto(buildAgentRoute(workspaceId, agentId));
      await expect(page.getByText(/Bunny · Interrupted · 已取消/)).toBeVisible();
      await expect(page.getByText(/Bunny · No report · 待补总结/)).toBeVisible();
      await runCommand(page, "Open Bunny");
      await page.getByRole("button", { name: "任务", exact: true }).click();
      await expect(page.getByText(/探查 · 已取消/)).toBeVisible();
      await expect(page.getByText(/探查 · 待补总结/)).toBeVisible();
    });
  });

  test("Bunny retains the old approval note when replacement materials arrive", async ({
    page,
  }, testInfo) => {
    const gate = await installDaemonWebSocketGate(page);
    await withBunnyPanel(page, async ({ client, workspaceId, agentId, spaceId }) => {
      const create = async (title: string, scope: string) =>
        createDecision.output.parse(
          await client.invokePluginRpc("bunny", createDecision.name, {
            workspaceId,
            agentId,
            spaceId,
            title,
            kind: "confirmation",
            subject: "review",
            args: { scope },
          }),
        );
      const old = await create("Original materials", "old scope");
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      await button("决策").click();
      const note = page.getByRole("textbox", { name: "备注 Original materials" });
      await note.fill("Review only the original scope");
      gate.holdNextClientRequest("plugin.rpc.invoke.request");
      await button("批准 Original materials").click();
      await gate.waitForHeldClientRequest();
      let replacement: Awaited<ReturnType<typeof create>>;
      try {
        const closed = cancelDecision.output.parse(
          await client.invokePluginRpc("bunny", cancelDecision.name, {
            workspaceId,
            decisionId: old.id,
            reason: "Materials replaced",
          }),
        );
        expect(closed.applied).toBe(true);
        replacement = await create("Replacement materials", "new scope");
      } finally {
        gate.releaseHeldClientRequest();
      }
      await expect(page.getByText("not_pending · cancelled", { exact: true })).toBeVisible();
      await expect(note).toHaveValue("Review only the original scope");
      await expect(button("批准 Original materials")).toHaveCount(0);
      await expect(button("批准 Replacement materials")).toBeVisible();
      const listed = listDecisions.output.parse(
        await client.invokePluginRpc("bunny", listDecisions.name, { workspaceId }),
      );
      expect(decisionStatusOf(listed.decisions, replacement.id)).toBe("pending");
      await capture(page, testInfo, "bunny-decision-replaced-note");
      await button("丢弃备注 Original materials").click();
      await expect(note).toHaveCount(0);
    });
  });

  test("Bunny reviews decisions, batch results and attention in the panel", async ({
    page,
  }, testInfo) => {
    test.setTimeout(60_000);
    await withBunnyPanel(page, async ({ client, workspaceId, spaceId, agentId }) => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const field = (name: string) => page.getByRole("textbox", { name, exact: true });
      const create = async (input: Record<string, unknown>) =>
        createDecision.output.parse(
          await client.invokePluginRpc("bunny", createDecision.name, input),
        );
      const deploy = await create({
        workspaceId,
        agentId,
        spaceId,
        kind: "permission",
        title: "Deploy to prod",
        summary: "Deploy the build",
        subject: "shell",
        args: { command: "deploy --prod", paths: ["dist"], network: ["registry.npmjs.org"] },
        risk: { level: "high", reasons: ["production"], source: "rule" },
        options: [
          { id: "reject", kind: "reject", label: "Reject", scopePreview: "" },
          { id: "approve", kind: "approve", label: "Approve", scopePreview: "deploy --prod" },
        ],
        idempotencyKey: "e2e-decision-1",
      });
      const rollout = await create({
        workspaceId,
        agentId,
        spaceId,
        kind: "elicitation",
        title: "Choose rollout",
        summary: "Pick a rollout mode",
        subject: "rollout",
        args: { scope: "canary" },
        risk: { level: "medium", reasons: ["scope change"], source: "rule" },
        parseStatus: "failed",
        idempotencyKey: "e2e-decision-2",
      });
      const custom = await create({
        workspaceId,
        agentId,
        spaceId,
        kind: "question",
        title: "Pick custom",
        summary: "Choose a custom option",
        subject: "custom",
        args: { scope: "custom" },
        options: [
          { id: "choice-a", kind: "choice", label: "A", scopePreview: "A" },
          { id: "edit", kind: "edit", label: "Edit", scopePreview: "edit" },
          { id: "retry", kind: "retry", label: "Retry", scopePreview: "retry" },
        ],
        idempotencyKey: "e2e-decision-custom",
      });
      const reject = await create({
        workspaceId,
        agentId,
        spaceId,
        kind: "confirmation",
        title: "Reject me",
        subject: "reject",
        idempotencyKey: "e2e-decision-reject",
      });
      const cancel = await create({
        workspaceId,
        agentId,
        spaceId,
        kind: "confirmation",
        title: "Cancel me",
        subject: "cancel",
        idempotencyKey: "e2e-decision-cancel",
      });
      const batchCustom = await create({
        workspaceId,
        agentId,
        spaceId,
        kind: "question",
        title: "Batch custom",
        subject: "batch-custom",
        options: [
          { id: "choice-a", kind: "choice", label: "A", scopePreview: "A" },
          { id: "edit", kind: "edit", label: "Edit", scopePreview: "edit" },
        ],
        idempotencyKey: "e2e-decision-batch-custom",
      });
      await button("决策").click();
      await expect(page.getByText("决策队列", { exact: true })).toBeVisible();
      await expect(page.getByText("Deploy to prod", { exact: true })).toBeVisible();
      await expect(page.getByText("命令：deploy --prod", { exact: true })).toBeVisible();
      await expect(page.getByText("路径：dist", { exact: true })).toBeVisible();
      await expect(page.getByText("网络：registry.npmjs.org", { exact: true })).toBeVisible();
      await expect(page.getByText(/风险原因：production/)).toBeVisible();
      await expect(page.getByText("解析状态：failed", { exact: true })).toBeVisible();
      await expect(
        page.getByText(/选项 approve（approve）：Approve · 范围：deploy --prod/),
      ).toBeVisible();
      await expect(page.getByText(/批量仅匹配 approve\/reject 侧选项/)).toBeVisible();
      await capture(page, testInfo, "bunny-decisions-queue");
      await button("确认注意力 Deploy to prod").click();
      await expect(page.getByText(/已确认 user/).first()).toBeVisible();
      await field("备注 Deploy to prod").fill("ship it");
      await capture(page, testInfo, "bunny-decisions-note");
      await button("批准 Deploy to prod").click();
      await expect(page.getByText(/decided · approved/)).toBeVisible();
      await expect(page.getByText(/已批准/).first()).toBeVisible();
      await button("选项 Edit Pick custom").click();
      await expect(button("选项 Edit Pick custom")).toHaveCount(0);
      await button("拒绝 Reject me").click();
      await expect(button("拒绝 Reject me")).toHaveCount(0);
      await button("取消决策 Cancel me").click();
      await expect(button("取消决策 Cancel me")).toHaveCount(0);
      await button("选择决策 Choose rollout").click();
      await field("批量备注").fill("batch ok");
      await button("批量批准 1 项").click();
      await expect(page.getByText(/Choose rollout：decided · 已批准/)).toBeVisible();
      await button("选择决策 Batch custom").click();
      await field("批量备注").fill("custom batch");
      await button("批量批准 1 项").click();
      await expect(page.getByText(/Batch custom：invalid_option · 待决策/)).toBeVisible();
      const listed = listDecisions.output.parse(
        await client.invokePluginRpc("bunny", listDecisions.name, { workspaceId }),
      );
      expect(decisionStatusOf(listed.decisions, deploy.id)).toBe("approved");
      expect(decisionStatusOf(listed.decisions, rollout.id)).toBe("approved");
      expect(decisionStatusOf(listed.decisions, custom.id)).toBe("resolved");
      await expect(page.getByText(/已回应/).first()).toBeVisible();
      expect(decisionStatusOf(listed.decisions, reject.id)).toBe("rejected");
      expect(decisionStatusOf(listed.decisions, cancel.id)).toBe("cancelled");
      expect(decisionStatusOf(listed.decisions, batchCustom.id)).toBe("pending");
      await capture(page, testInfo, "bunny-decisions-resolved");
      await create({
        workspaceId,
        agentId,
        spaceId,
        kind: "confirmation",
        title: "Short lived",
        subject: "short-lived",
        expiresAt: new Date(Date.now() + 2500).toISOString(),
        idempotencyKey: "e2e-decision-short",
      });
      await expect(page.getByText("Short lived", { exact: true })).toBeVisible();
      await expect(page.getByText(/已过期/).first()).toBeVisible({ timeout: 10_000 });
      await page.setViewportSize(COMPACT_VIEWPORT);
      await page.emulateMedia({ colorScheme: "dark" });
      await capture(page, testInfo, "bunny-decisions-compact-dark");
    });
  });

  test("runs a reviewed Python script in the orchestration panel and follows a swarm board on compact screens", async ({
    page,
  }, testInfo) => {
    await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
      const script = 'phase("Check")\nprint("Workflow check passed")';
      await writeFile(path.join(repoPath, "review.py"), script);
      await submitMessage(page, "/run-workflow review.py");
      await expect(page.getByLabel("Python source")).toHaveValue(script);
      await page.getByLabel("Workflow script path").fill("review.py");
      await page.getByRole("button", { name: "Save a copy" }).click();
      await expect(page.getByRole("alert").filter({ hasText: /exist/i })).toBeVisible();
      await page.getByLabel("Workflow script path").fill("saved.py");
      await page.getByRole("button", { name: "Save a copy" }).click();
      await expect(page.getByText("Saved saved.py")).toBeVisible();
      // This scenario switches to a Swarm after executing the reviewed script.
      // The mock coordinator cannot supply a post-run AI optimization proposal.
      const optimize = page.getByRole("checkbox", {
        name: "Automatically optimize workflow after run",
      });
      await expect(optimize).toHaveAttribute("aria-checked", "true");
      await optimize.click();
      await expect(optimize).toHaveAttribute("aria-checked", "false");
      await page.getByRole("button", { name: "Approve and run" }).click();
      await page.getByRole("button", { name: "Check", exact: true }).click();
      await expect(page.getByText("Workflow check passed", { exact: true })).toBeVisible();
      await capture(page, testInfo, "workflow-wide");
      await expect(page.getByText("Completed", { exact: true }).first()).toBeVisible();
      const readCurrentRun = async () =>
        inspect.output.parse(
          await client.invokePluginRpc("agent-orchestration", inspect.name, { agentId }),
        ).run;
      await expect.poll(readCurrentRun).toMatchObject({ status: "done" });
      await page
        .getByTestId(`workspace-tab-agent_${agentId}`)
        .filter({ visible: true })
        .first()
        .click();
      await submitMessage(page, "/swarm Review this change");
      await page.setViewportSize(COMPACT_VIEWPORT);
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.getByText("Swarm board", { exact: true })).toBeVisible();
      const draft = page.getByRole("textbox", { name: "Board message" });
      await draft.fill("Shared review notes");
      await page.getByRole("button", { name: "Post", exact: true }).click();
      await expect(draft).toHaveValue("");
      await expect(page.getByText("Shared review notes", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Graph", exact: true }).click();
      await expect(page.getByLabel("Swarm mentions")).toBeVisible();
      await page.getByRole("button", { name: "Previous" }).click();
      await page.getByRole("button", { name: "Live", exact: true }).click();
      await capture(page, testInfo, "swarm-compact");
    });
  });

  test("opens the standalone Chinese master-worker policy page, saves, detects conflicts and shows current run status", async ({
    page,
  }, testInfo) => {
    test.setTimeout(45_000);
    await withOrchestrationPanel(page, async ({ agentId, client }) => {
      await runCommand(page, "打开主从策略");
      await expect(page.getByText("主从策略", { exact: true }).first()).toBeVisible();
      await page.getByRole("button", { name: "新建策略", exact: true }).click();
      await expect(page.getByLabel("主 Agent 名称")).toHaveValue("coordinator");
      await page.getByLabel("策略名称").fill("审查团队");
      await page.getByRole("button", { name: "保存策略", exact: true }).click();
      await expect(page.getByRole("button", { name: /审查团队 · v1/ })).toBeVisible();

      const listed = listPolicies.output.parse(
        await client.invokePluginRpc("agent-orchestration", listPolicies.name, { agentId }),
      );
      const saved = listed.policies[0]!;
      savePolicy.output.parse(
        await client.invokePluginRpc("agent-orchestration", savePolicy.name, {
          agentId,
          policy: { ...saved, name: "审查团队 v2" },
          expectedRevision: saved.revision,
        }),
      );
      await page.getByLabel("策略名称").fill("本地草稿");
      await page.getByRole("button", { name: "保存策略", exact: true }).click();
      await expect(page.getByText(/changed on disk/)).toBeVisible();
      await expect(page.getByLabel("策略名称")).toHaveValue("本地草稿");
      const launchButton = page.getByRole("button", { name: "使用此策略启动 Swarm", exact: true });
      await expect(launchButton).toBeDisabled();
      await capture(page, testInfo, "policy-conflict-merge");

      await page.getByRole("button", { name: "基于 revision 2 合并保存", exact: true }).click();
      await expect(page.getByText(/changed on disk/)).toHaveCount(0);
      await page.getByRole("button", { name: "保存策略", exact: true }).click();
      await expect(page.getByRole("button", { name: /本地草稿 · v3/ })).toBeVisible();
      await expect(launchButton).toBeEnabled();
      const listedAfterMerge = listPolicies.output.parse(
        await client.invokePluginRpc("agent-orchestration", listPolicies.name, { agentId }),
      );
      let merged = listedAfterMerge.policies[0]!;
      for (const policy of listedAfterMerge.policies) if (policy.id === saved.id) merged = policy;
      expect(merged).toMatchObject({ name: "本地草稿", revision: 3 });
      savePolicy.output.parse(
        await client.invokePluginRpc("agent-orchestration", savePolicy.name, {
          agentId,
          policy: { ...merged, name: "审查团队 v3" },
          expectedRevision: merged.revision,
        }),
      );
      await page.getByLabel("策略名称").fill("第二次草稿");
      await page.getByRole("button", { name: "保存策略", exact: true }).click();
      await expect(page.getByText(/changed on disk/)).toBeVisible();
      await expect(page.getByLabel("策略名称")).toHaveValue("第二次草稿");
      await expect(launchButton).toBeDisabled();
      await capture(page, testInfo, "policy-conflict-adopt");
      await page.getByRole("button", { name: "采用服务端版本", exact: true }).click();
      await expect(page.getByLabel("策略名称")).toHaveValue("审查团队 v3");
      await expect(launchButton).toBeEnabled();

      await page.getByLabel("任务描述").fill("界面启动任务");
      await launchButton.click();
      await expect(page.getByText("已使用该策略启动 Swarm。", { exact: true })).toBeVisible();
      await expect(page.getByText(/策略：审查团队/)).toBeVisible();
      await capture(page, testInfo, "policy-run-success-v2");
    });
  });

  test("shows live workflow status in its workspace and background orchestration tab", async ({
    page,
  }) => {
    await withOrchestrationPanel(page, async ({ workspaceId, client, agentId }) => {
      const other = await seedWorkspace({ repoPrefix: "workflow-status-unrelated-" });
      try {
        const plugin = "agent-orchestration";
        const server = getServerId();
        const workspaceRow = (id: string) =>
          page.getByTestId(`sidebar-workspace-row-${server}:${id}`).first();
        const row = workspaceRow(workspaceId);
        const otherRow = workspaceRow(other.workspaceId);
        await expect(otherRow).toBeVisible();
        const tab = page.getByTestId(/^workspace-tab-plugin_agent_.*_orchestration_/);
        const agentTab = page
          .getByTestId(`workspace-tab-agent_${agentId}`)
          .filter({ visible: true })
          .first();
        const read = async () =>
          inspect.output.parse(await client.invokePluginRpc(plugin, inspect.name, { agentId }))
            .run!;
        async function gateStatus() {
          for (const step of (await read()).execution ?? []) {
            if (step.nodeId === "gate") return step.status;
          }
        }
        const start = async (fail: boolean) => {
          await client.invokePluginRpc(plugin, launch.name, {
            agentId,
            mode: "workflow",
            request: "Indicator fixture",
            script: workflowSource({
              version: 1,
              nodes: [
                {
                  kind: "user-input",
                  id: "gate",
                  label: "Hold workflow",
                  question: "Continue?",
                  output: "answer.txt",
                },
                ...(fail
                  ? [
                      {
                        kind: "condition" as const,
                        id: "check",
                        label: "Check missing evidence",
                        condition: { file: "missing.json", equals: true },
                        whenTrue: [],
                        otherwise: [],
                      },
                    ]
                  : []),
              ],
            }),
          });
          const { id, digest } = await read();
          await client.invokePluginRpc(plugin, approve.name, {
            agentId,
            runId: id,
            digest,
            autoOptimize: false,
            autoRetry: false,
          });
          await expect.poll(gateStatus).toBe("waiting");
        };
        const release = async () => {
          const { id } = await read();
          await client.invokePluginRpc(plugin, answerInput.name, {
            agentId,
            runId: id,
            node: "gate",
            answer: "continue",
          });
        };

        await expect(tab).toHaveCount(0);
        await start(true);
        await expect(row.getByText("Workflow running", { exact: true })).toBeVisible();
        await expect(otherRow.getByText("Workflow running", { exact: true })).toHaveCount(0);
        await runCommand(page, "Open orchestration");
        await expect(tab).toContainText("Workflow running");
        await agentTab.click();
        await release();
        await expect(tab).toContainText("Workflow failed");
        await expect(row.getByText("Workflow failed", { exact: true })).toBeVisible();
        await expect(otherRow.getByText("Workflow failed", { exact: true })).toHaveCount(0);
        await start(false);
        await expect(tab).toContainText("Workflow running");
        await expect(row.getByText("Workflow failed", { exact: true })).toHaveCount(0);
        await release();
        await expect(tab).toContainText("Orchestration");
        await expect(row.getByText(/^Workflow (running|failed)$/)).toHaveCount(0);
      } finally {
        await other.cleanup();
      }
    });
  });

  test("shows a failed workflow and reruns a reviewed correction", async ({ page }) => {
    await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
      const file = path.join(repoPath, "measure.py");
      const inspectRun = async () =>
        inspect.output.parse(
          await client.invokePluginRpc("agent-orchestration", inspect.name, { agentId }),
        ).run!;
      const original = 'raise ValueError("fixture measurement missing")';
      await writeFile(file, original);
      await submitMessage(page, "/run-workflow measure.py");
      await expect(page.getByLabel("Python source")).toHaveValue(original);
      await page.getByRole("button", { name: "Approve and run" }).click();
      await expect(page.getByText("Failed", { exact: true }).first()).toBeVisible();
      const failure = page.getByRole("alert").filter({ hasText: /fixture measurement missing/ });
      await expect(failure).toBeVisible();
      const first = await inspectRun();
      await expect(page.getByRole("button", { name: "Diagnose with AI" })).toBeVisible();
      await page.getByRole("button", { name: "Review and rerun" }).click();
      const source = page.getByLabel("Python source");
      await expect(source).toHaveValue(original);
      await expect(failure).toHaveCount(0);
      const second = await inspectRun();
      expect(second.id).not.toBe(first.id);
      expect(second.status).toBe("approval");
      await source.fill('log("measurement 23")');
      await page.getByRole("button", { name: "Apply changes" }).click();
      await page.getByRole("button", { name: "Approve and run" }).click();
      await page.getByRole("button", { name: "Workflow", exact: true }).click();
      await expect(page.getByText("measurement 23", { exact: true })).toBeVisible();
      await expect(page.getByText("Completed", { exact: true }).first()).toBeVisible();
      await expect(page.getByTestId("workflow-run-status")).toHaveText("Completed");
      expect(await inspectRun()).toMatchObject({
        id: second.id,
        logs: [{ phase: -1, text: "measurement 23" }],
      });
    });
  });

  test("opens a workflow from Command Center, edits a canvas node, and folds step details", async ({
    page,
  }, testInfo) => {
    await withOrchestrationPanel(page, async ({ repoPath }) => {
      await writeFile(
        path.join(repoPath, "input.py"),
        workflowSource({
          version: 1,
          autoOptimize: false,
          nodes: [
            {
              kind: "user-input",
              id: "prompt",
              label: "Ask for code",
              question: "Enter the code",
              output: "answer.txt",
            },
            {
              kind: "condition",
              id: "check",
              label: "Check answer",
              condition: { file: "answer.txt", equals: "fixture answer" },
              whenTrue: [],
              otherwise: [],
            },
          ],
        }),
      );
      await runCommand(page, "Open workflow");
      await expect(page.getByRole("button", { name: "Recent workflows" })).toBeVisible();
      await page.getByRole("button", { name: "Workflow files" }).click();
      await page.getByRole("button", { name: "input.py" }).click();
      await page.getByRole("button", { name: "Expand workflow graph" }).click();
      await page.getByRole("button", { name: "Expand all branches" }).click();
      await expect(page.getByRole("button", { name: "Create shared directory" })).toBeVisible();
      await page.getByRole("button", { name: "Ask for code" }).click();
      await page.getByLabel("Name", { exact: true }).fill("Confirm code");
      await page.getByRole("button", { name: "Apply changes" }).click();
      await expect(page.getByRole("button", { name: "Confirm code" })).toBeVisible();
      await verifyWideCanvasGestures(page, testInfo);
      await expect(page.getByText("Otherwise", { exact: true })).toBeVisible();
      await capture(page, testInfo, "workflow-canvas");
      await page.setViewportSize({ width: COMPACT_VIEWPORT.width, height: 620 });
      await page.getByRole("button", { name: "Fit", exact: true }).click();
      await swipeFittedCanvas(page, testInfo, "from-wide");
      await page.setViewportSize(WIDE_VIEWPORT);
      await page.getByRole("button", { name: "Approve and run" }).click();
      await page.setViewportSize(COMPACT_VIEWPORT);
      await page.emulateMedia({ colorScheme: "dark" });
      const sharedDirectoryStep = page.getByTestId("workflow-step-shared-directory");
      const answerStep = page.getByTestId("workflow-step-prompt");
      const completed = page.getByRole("button", { name: /^Completed steps/ });
      const review = page.getByRole("button", { name: "Review · Confirm code" });
      await expect(review).toBeVisible();
      await expect(completed).toHaveAccessibleName("Completed steps (1)");
      await expect(completed).toHaveAttribute("aria-expanded", "false");
      await expect(sharedDirectoryStep).toHaveCount(0);
      await review.click();
      await page.getByLabel("Workflow answer").fill("fixture answer");
      await page.getByRole("button", { name: "Submit answer" }).click();
      await page.getByRole("button", { name: "Back to workflow" }).click();
      await expect(completed).toHaveAccessibleName("Completed steps (3)");
      await expect(answerStep).toHaveCount(0);
      await completed.click();
      await expect(sharedDirectoryStep).toBeVisible();
      const details = answerStep.getByRole("button", { name: "Step details" });
      await expect(details).toHaveAttribute("aria-expanded", "false");
      await details.click();
      await expect(answerStep.getByText("fixture answer", { exact: true })).toBeVisible();
      await answerStep.getByRole("button", { name: "View response" }).click();
      await expect(page.getByTestId("workflow-review").getByText("fixture answer")).toBeVisible();
      await expect(page.getByLabel("Workflow answer")).toHaveCount(0);
      await page.getByRole("button", { name: "Back to workflow" }).click();
      await completed.click();
      await expect(answerStep).toHaveCount(0);
      await capture(page, testInfo, "workflow-compact");
      await page.setViewportSize(WIDE_VIEWPORT);
      await runCommand(page, "Open workflow");
      await page.getByRole("button", { name: "Recent workflows" }).click();
      await expect(page.getByRole("button", { name: "input.py", exact: true })).toBeEnabled();
    });
  });

  test("opens parallel, conditional and loop branches in English and Chinese tabs", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await withOrchestrationPanel(page, async ({ repoPath }) => {
      const condition = { file: "answer.txt", equals: "ready" };
      await writeFile(
        path.join(repoPath, "branches.py"),
        workflowSource({
          version: 1,
          nodes: [
            {
              kind: "user-input",
              id: "answer",
              label: "Answer",
              question: "Ready?",
              output: "answer.txt",
            },
            {
              kind: "parallel",
              id: "both",
              label: "Both",
              branches: [
                [
                  {
                    kind: "condition",
                    id: "decision",
                    label: "Decision",
                    condition,
                    whenTrue: [],
                    otherwise: [],
                  },
                ],
                [
                  {
                    kind: "loop",
                    id: "repeat",
                    label: "Repeat check",
                    maxIterations: 2,
                    until: condition,
                    body: [
                      {
                        kind: "condition",
                        id: "verify",
                        label: "Verify",
                        condition,
                        whenTrue: [],
                        otherwise: [],
                      },
                    ],
                    onLimit: [],
                  },
                ],
              ],
            },
          ],
        }),
      );
      const expectBranchLabels = async (tab: Page, labels: string[]) => {
        const canvas = tab.getByTestId("workflow-canvas");
        for (const label of labels)
          await expect(canvas.getByText(label, { exact: true }).first()).toBeVisible();
      };
      await runCommand(page, "Open workflow");
      await page.getByRole("button", { name: "Workflow files" }).click();
      await page.getByRole("button", { name: "branches.py", exact: true }).click();
      await page.getByRole("button", { name: "Expand workflow graph" }).click();
      await page.getByRole("button", { name: "Expand all branches" }).click();
      await expectBranchLabels(page, ["Branch 1", "Otherwise", "Repeat"]);
      await page.getByRole("button", { name: "Collapse Branch 1", exact: true }).click();
      const canvas = page.getByTestId("workflow-canvas");
      await expect(canvas.getByRole("button", { name: "Decision", exact: true })).toHaveCount(0);
      await expect(canvas.getByRole("button", { name: "Repeat check", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Expand Branch 1", exact: true }).click();
      await expect(canvas.getByRole("button", { name: "Decision", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Apply changes" })).toBeDisabled();
      const chinese = await page.context().newPage();
      try {
        await chinese.setViewportSize(WIDE_VIEWPORT);
        await chinese.addInitScript(useChineseWorkflowLabels);
        await chinese.goto(page.url());
        await runCommand(chinese, "打开编排面板");
        await chinese.setViewportSize(COMPACT_VIEWPORT);
        await chinese.getByRole("button", { name: "展开工作流图" }).click();
        await chinese.getByRole("button", { name: "展开全部分支" }).click();
        await expectBranchLabels(chinese, ["分支 1", "否则", "重复"]);
      } finally {
        await chinese.close();
      }
    });
  });

  test("creates an approval on the canvas and rejects without filling required fields", async ({
    page,
  }) => {
    test.setTimeout(45_000);
    await withOrchestrationPanel(page, async ({ client, agentId }) => {
      await runCommand(page, "Open orchestration");
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      await button("New workflow").click();
      await button("Approval").click();
      await page.getByLabel("Name", { exact: true }).fill("Approve rollout");
      await page.getByLabel("Question", { exact: true }).fill("Publish the update?");
      await button("Add field").click();
      await page.getByLabel("Field label").fill("Region");
      await page.getByLabel("Result key").fill("region");
      await button("Single choice").click();
      await page.getByLabel("Choices, one per line").fill("East\nWest\n");
      await button("Apply changes").click();
      await button("Approve and run").click();
      await page.getByRole("button", { name: "Expand workflow graph" }).click();
      await page
        .getByTestId("workflow-canvas")
        .getByRole("button", { name: /Approve rollout, Waiting/ })
        .click();
      await expect(button("East")).toBeVisible();
      await expect(button("Confirm")).toBeDisabled();
      await button("Reject").click();
      await expect(page.getByText("Rejected", { exact: true })).toBeVisible();
      const check = async () =>
        inspect.output.parse(
          await client.invokePluginRpc("agent-orchestration", inspect.name, { agentId }),
        ).run;
      await expect.poll(check).toMatchObject({ status: "canceled" });
    });
  });

  test("reviews parallel approvals in separate tabs with inline files and typed decisions", async ({
    page,
  }, testInfo) => {
    test.setTimeout(60_000);
    await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
      const inspectRun = async () =>
        inspect.output.parse(
          await client.invokePluginRpc("agent-orchestration", inspect.name, { agentId }),
        ).run!;
      await writeFile(
        path.join(repoPath, "release.py"),
        workflowSource({
          version: 1,
          autoOptimize: false,
          nodes: [
            {
              kind: "parallel",
              id: "reviews",
              label: "Release checks",
              branches: [
                [
                  {
                    kind: "approval",
                    id: "scope",
                    label: "Release scope",
                    question: "Which audience should receive the update?",
                    inputs: ["release.md"],
                    output: "scope.json",
                    fields: [
                      {
                        key: "audience",
                        label: "Audience",
                        type: "choice",
                        options: ["Pilot team", "Everyone"],
                      },
                      { key: "days", label: "Trial days", type: "number" },
                      { key: "notify", label: "Notify the team", type: "boolean" },
                    ],
                  },
                ],
                [
                  {
                    kind: "approval",
                    id: "copy",
                    label: "Release notes",
                    question: "Are these notes ready to publish?",
                    inputs: ["release.md"],
                    output: "copy.json",
                    onReject: "continue",
                    fields: [{ key: "owner", label: "Owner", type: "text" }],
                  },
                ],
              ],
            },
          ],
        }),
      );
      await submitMessage(page, "/run-workflow release.py");
      await page.getByRole("button", { name: "Approve and run" }).click();
      const pending = page.getByTestId("workflow-pending-reviews");
      const scope = pending.getByRole("button", { name: "Review · Release scope" });
      await expect(scope).toBeVisible();
      const run = await inspectRun();
      const file = path.join(run.sharedDirectory!, "release.md");
      const notes =
        "# Workspace update\n\nThe new review page is ready for a trial.\n\n- All changes are reversible\n- Feedback will be collected after the trial";
      await writeFile(file, notes);
      await scope.click();
      const review = page.getByTestId("workflow-review").filter({ visible: true });
      const confirm = review.getByRole("button", { name: "Confirm", exact: true });
      await expect(review.getByRole("heading", { name: "Workspace update" })).toBeVisible();
      await expect(confirm).toBeDisabled();
      await review.getByRole("button", { name: "Pilot team" }).click();
      await review.getByLabel("Trial days").fill("9007199254740993");
      await review.getByRole("button", { name: "No", exact: true }).click();
      await expect(confirm).toBeDisabled();
      await review.getByLabel("Trial days").fill("7");
      await expect(confirm).toBeEnabled();
      const back = review.getByRole("button", { name: "Back to workflow" });
      await back.click();
      await pending.getByRole("button", { name: "Review · Release notes" }).click();
      await review.getByLabel("Comment (optional)").fill("Include rollback steps.");
      const tabs = page.getByTestId(/^workspace-tab-plugin_key_workspace_.*_workflow-review_/);
      await expect(tabs).toHaveCount(2);
      await back.click();
      await scope.click();
      await expect(tabs).toHaveCount(2);
      await expect(review.getByLabel("Trial days")).toHaveValue("7");
      await capture(page, testInfo, "approval-wide");
      await writeFile(file, notes + "\n- Updated release date");
      await confirm.click();
      await expect(review.getByRole("alert")).toContainText("changed");
      await review.getByRole("button", { name: "Refresh files" }).click();
      await expect(review.getByText("Updated release date")).toBeVisible();
      const output = path.join(run.sharedDirectory!, "scope.json");
      await mkdir(output);
      await confirm.click();
      await expect(review.getByRole("alert")).toContainText("regular output file");
      await expect(review.getByLabel("Trial days")).toHaveValue("7");
      await rm(output, { recursive: true });
      await confirm.click();
      await expect(review.getByText("Approved", { exact: true })).toBeVisible();
      await tabs.filter({ hasText: "Release notes" }).click();
      await expect(review.getByLabel("Comment (optional)")).toHaveValue("Include rollback steps.");
      await page.setViewportSize(COMPACT_VIEWPORT);
      await capture(page, testInfo, "approval-compact");
      await expect(confirm).toBeDisabled();
      await review.getByRole("button", { name: "Reject", exact: true }).click();
      await expect(review.getByText("Rejected", { exact: true })).toBeVisible();
      await expect.poll(inspectRun).toMatchObject({ status: "done" });
      expect(
        JSON.parse(await readFile(path.join(run.sharedDirectory!, "scope.json"), "utf8")),
      ).toEqual({
        approved: true,
        values: { audience: "Pilot team", days: 7, notify: false },
      });
      expect(
        JSON.parse(await readFile(path.join(run.sharedDirectory!, "copy.json"), "utf8")),
      ).toEqual({
        approved: false,
        values: {},
        comment: "Include rollback steps.",
      });
    });
  });

  test("clears stale review errors after a sibling stops the workflow", async ({ page }) => {
    test.setTimeout(60_000);
    const fields = Array.from({ length: 5 }, (_, index) => ({
      key: "text" + index,
      label: "Notes " + index,
      type: "text" as const,
    }));
    const textErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error" && message.text().includes("Unexpected text node"))
        textErrors.push(message.text());
    });
    await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
      await writeFile(
        path.join(repoPath, "stop-reviews.py"),
        workflowSource({
          version: 1,
          nodes: [
            {
              kind: "parallel",
              id: "reviews",
              label: "Review",
              branches: [
                [
                  {
                    kind: "approval",
                    id: "report",
                    label: "Check report",
                    question: "Ready?",
                    inputs: ["report.txt"],
                    output: "answer.json",
                  },
                ],
                [
                  {
                    kind: "approval",
                    id: "stop",
                    label: "Check scope",
                    question: "Proceed?",
                    output: "scope.json",
                    fields,
                  },
                ],
              ],
            },
          ],
        }),
      );
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      await submitMessage(page, "/run-workflow stop-reviews.py");
      await button("Approve and run").click();
      await button("Review · Check scope").click();
      const review = page.getByTestId("workflow-review").filter({ visible: true });
      await expect(review.getByText("There are no shared files yet.")).toBeVisible();
      const { run } = inspect.output.parse(
        await client.invokePluginRpc("agent-orchestration", inspect.name, { agentId }),
      );
      const file = path.join(run!.sharedDirectory!, "report.txt");
      await writeFile(file, "First version");
      await button("Refresh files").click();
      await expect(review.getByText("First version")).toBeVisible();
      for (let index = 0; index < 5; index++)
        await review.getByLabel("Notes " + index).fill("x".repeat(20_000));
      await expect(review.getByRole("alert")).toContainText("too long");
      await expect(button("Confirm")).toBeDisabled();
      await button("Back to workflow").click();
      await button("Review · Check report").click();
      await expect(review.getByText("First version")).toBeVisible();
      await writeFile(file, "Second version");
      await button("Confirm").click();
      await expect(review.getByRole("alert")).toContainText("changed");
      const tabs = page.getByTestId(/^workspace-tab-plugin_key_workspace_.*_workflow-review_/);
      await tabs.filter({ hasText: "Check scope" }).click();
      await button("Reject").click();
      await expect(review.getByText("Rejected", { exact: true })).toBeVisible();
      await tabs.filter({ hasText: "Check report" }).click();
      await expect(
        review.getByText("This step is no longer waiting for input.").first(),
      ).toBeVisible();
      await expect(review.getByRole("alert")).toHaveCount(0);
      await expect(review.getByRole("button", { name: "Confirm", exact: true })).toHaveCount(0);
      expect(textErrors).toEqual([]);
    });
  });

  test("reviews a legacy gate with fresh files, preserves JSON and accepts an empty text answer", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
      const inspectRun = async () =>
        inspect.output.parse(
          await client.invokePluginRpc("agent-orchestration", inspect.name, { agentId }),
        ).run!;
      await writeFile(
        path.join(repoPath, "legacy.py"),
        workflowSource({
          version: 1,
          autoOptimize: false,
          nodes: [
            {
              kind: "user-input",
              id: "gate",
              label: "Legacy decision",
              question: "Continue?",
              inputs: ["batch.json"],
              output: "result.txt",
            },
            {
              kind: "condition",
              id: "next",
              label: "Route",
              condition: { file: "result.txt", equals: "yes" },
              whenTrue: [
                {
                  kind: "user-input",
                  id: "blank",
                  label: "Leave blank",
                  question: "Comment?",
                  output: "comment.txt",
                },
              ],
              otherwise: [],
            },
          ],
        }),
      );
      await submitMessage(page, "/run-workflow legacy.py");
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      await button("Approve and run").click();
      await button("Review · Legacy decision").click();
      const review = page.getByTestId("workflow-review").filter({ visible: true });
      const confirm = review.getByRole("button", { name: "Confirm", exact: true });
      await expect(confirm).toBeDisabled();
      await button("Write a custom answer").click();
      await review.getByLabel("Workflow answer").fill("custom draft");
      await button("Use decision buttons").click();
      await page.reload();
      await expect(confirm).toBeVisible();
      await button("Write a custom answer").click();
      await expect(review.getByLabel("Workflow answer")).toHaveValue("custom draft");
      await button("Use decision buttons").click();
      const root = (await inspectRun()).sharedDirectory!;
      const file = path.join(root, "batch.json");
      const raw = '{"id":9007199254740993,"id":2}';
      await writeFile(file, raw);
      await button("Refresh files").click();
      await expect(review.getByText(raw, { exact: true })).toBeVisible();
      await writeFile(file, '{"id":3}');
      await confirm.click();
      await expect(review.getByRole("alert")).toContainText("changed");
      await button("Refresh files").click();
      await expect(review.getByText('{"id":3}', { exact: true })).toBeVisible();
      await confirm.click();
      await button("Back to workflow").click();
      await button("Review · Leave blank").click();
      await button("Submit answer").click();
      await expect.poll(inspectRun).toMatchObject({ status: "done" });
      expect(await readFile(path.join(root, "result.txt"), "utf8")).toBe("yes");
      expect(await readFile(path.join(root, "comment.txt"), "utf8")).toBe("");
    });
  });

  test("scrolls the compact panel through a fitted workflow canvas", async ({ page }, testInfo) => {
    test.setTimeout(45_000);
    await withOrchestrationPanel(page, async ({ repoPath }) => {
      await writeFile(path.join(repoPath, "fit.py"), workflowSource({ version: 1, nodes: [] }));
      await page.setViewportSize({ width: COMPACT_VIEWPORT.width, height: 620 });
      await submitMessage(page, "/run-workflow fit.py");
      await page.getByRole("button", { name: "Expand workflow graph" }).click();

      await page.getByRole("button", { name: "Fit", exact: true }).click();
      await swipeFittedCanvas(page, testInfo, "direct");
    });
  });

  test("opens shared workflow files in workspace tabs and deletes the directory only after completion", async ({
    page,
  }, testInfo) => {
    await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
      const plugin = "agent-orchestration";
      const source = workflowSource({
        version: 1,
        nodes: [
          {
            kind: "user-input",
            id: "confirm",
            label: "Confirm",
            question: "Continue?",
            output: "answer.txt",
          },
        ],
      });
      const scriptPath = path.join(repoPath, "shared.py");
      await writeFile(scriptPath, source);
      await submitMessage(page, "/run-workflow shared.py");
      await page.getByRole("button", { name: "Approve and run" }).click();

      const card = page.getByTestId("workflow-shared-directory");
      const deleteButton = card.getByRole("button", {
        name: "Delete shared directory",
        exact: true,
      });
      const answer = page.getByRole("button", { name: "Review · Confirm", exact: true });
      const inspectRun = async () =>
        inspect.output.parse(await client.invokePluginRpc(plugin, inspect.name, { agentId })).run!;
      await expect(answer).toBeVisible();
      const run = await inspectRun();
      const ref = { agentId, runId: run.id };
      const shared = run.sharedDirectory!;
      const workspaceUrl = page.url();
      const orchestrationTab = page.getByTestId(/^workspace-tab-plugin_agent_.*_orchestration_/);
      const artifactTabs = page.getByTestId(
        /^workspace-tab-plugin_key_workspace_.*_workflow-artifact_/,
      );
      const reviewTab = artifactTabs.filter({ hasText: "review.md" });
      await expect(deleteButton).toHaveCount(0);
      await expect(client.invokePluginRpc(plugin, deleteSharedDirectory.name, ref)).rejects.toThrow(
        "after the workflow completes",
      );

      await card.getByRole("button", { name: "New artifact", exact: true }).click();
      const viewer = page.getByTestId("workflow-artifact-pane").filter({ visible: true });
      const artifactPath = viewer.getByLabel("Artifact path");
      await artifactPath.fill("../review.md");
      await viewer
        .getByLabel("Artifact contents")
        .fill("# Review notes\n\n" + "Review details.\n\n".repeat(60) + "End of the review.");
      await viewer.getByRole("button", { name: "Save artifact" }).click();
      await expect(viewer.getByRole("alert")).toBeVisible();
      await artifactPath.fill("notes/review.md");
      await viewer.getByRole("button", { name: "Save artifact" }).click();
      await expect(viewer).toHaveCount(0);

      const file = card.getByRole("button", { name: "notes/review.md", exact: true });
      const storedFile = path.join(shared, "notes/review.md");
      const expectRestoredListing = async () => {
        await expect(file).toBeVisible();
        await expect(
          card.getByRole("button", { name: "notes/review.md.test-backup", exact: true }),
        ).toHaveCount(0);
      };
      await expect(file).toBeVisible();
      await card.getByRole("button", { name: "New artifact", exact: true }).click();
      await artifactPath.fill("notes/review.md");
      await viewer.getByLabel("Artifact contents").fill("Duplicate draft");
      await viewer.getByRole("button", { name: "Save artifact" }).click();
      await expect(viewer.getByRole("alert")).toContainText("already exists");
      expect(await readFile(storedFile, "utf8")).toContain("Review notes");
      await viewer.getByRole("button", { name: "Close artifact" }).click();
      await expect(viewer.getByText("This artifact has unsaved changes.")).toBeVisible();
      await expect(viewer.getByRole("button", { name: "Save artifact" })).toBeDisabled();
      await viewer.getByRole("button", { name: "Keep editing" }).click();
      await expect(viewer.getByLabel("Artifact contents")).toHaveValue("Duplicate draft");
      await viewer.getByRole("button", { name: "Close artifact" }).click();
      await viewer.getByRole("button", { name: "Discard draft" }).click();
      await expect(viewer).toHaveCount(0);

      await rename(storedFile, storedFile + ".test-backup");
      try {
        await file.click();
        await expect(viewer.getByRole("alert")).toContainText("ENOENT");
      } finally {
        await rename(storedFile + ".test-backup", storedFile);
      }
      await viewer.getByRole("button", { name: "Retry opening file" }).click();
      await expect(viewer.getByRole("heading", { name: "Review notes" })).toBeVisible();
      await expect(reviewTab).toHaveAttribute("aria-selected", "true");
      await expect(orchestrationTab).toBeVisible();
      await expect(page).toHaveURL(workspaceUrl);
      expect((await viewer.boundingBox())!.y).toBeGreaterThan(0);
      await orchestrationTab.click();
      await expectRestoredListing();
      const initialReview = await readFile(storedFile, "utf8");
      await writeFile(storedFile, initialReview + "\n\nUpdated by the workflow.");
      await file.click();
      await expect(reviewTab).toHaveCount(1);
      await expect(reviewTab).toHaveAttribute("aria-selected", "true");
      await expect(viewer.getByText("Updated by the workflow.", { exact: true })).toBeAttached();
      await viewer.getByText("End of the review.").scrollIntoViewIfNeeded();
      await expect(viewer.getByText("End of the review.")).toBeInViewport();
      await viewer.getByRole("button", { name: "Edit artifact" }).click();
      await viewer.getByLabel("Artifact contents").fill("# My draft");
      const workerUpdate = "# Worker update\n\nNew details.";
      await writeFile(storedFile, workerUpdate);
      await viewer.getByRole("button", { name: "Save artifact" }).click();
      await expect(viewer.getByRole("alert")).toContainText("changed after you opened it");
      await expect(viewer.getByLabel("Artifact contents")).toHaveValue("# My draft");
      expect(await readFile(storedFile, "utf8")).toBe(workerUpdate);
      await viewer.getByRole("button", { name: "Cancel edit" }).click();
      await viewer.getByRole("button", { name: "Discard draft" }).click();
      await expect(viewer.getByRole("heading", { name: "Worker update" })).toBeVisible();
      await viewer.getByRole("button", { name: "Edit artifact" }).click();
      await viewer.getByLabel("Artifact contents").fill("# Updated review\n\nReady to publish.");
      await viewer.getByRole("button", { name: "Save artifact" }).click();
      await expect(viewer.getByRole("heading", { name: "Updated review" })).toBeVisible();
      await capture(page, testInfo, "shared-artifact-wide");
      await viewer.getByRole("button", { name: "Close artifact" }).click();
      await expect(viewer).toHaveCount(0);

      await rename(storedFile, storedFile + ".test-backup");
      try {
        await file.click();
        await expect(viewer.getByRole("alert")).toContainText("ENOENT");
        await expect(viewer.getByRole("heading", { name: "Updated review" })).toHaveCount(0);
        await expect(viewer.getByRole("button", { name: "Edit artifact" })).toHaveCount(0);
      } finally {
        await rename(storedFile + ".test-backup", storedFile);
      }
      await viewer.getByRole("button", { name: "Close artifact" }).click();

      await expectRestoredListing();
      await answer.click();
      await page.getByLabel("Workflow answer").fill("yes");
      await page.getByRole("button", { name: "Submit answer" }).click();
      await page.getByRole("button", { name: "Back to workflow" }).click();
      await expect(deleteButton).toBeDisabled();
      await expect(card.getByText(/after AI optimization finishes/)).toBeVisible();
      await page.getByRole("button", { name: "Stop run", exact: true }).click();
      await expect(deleteButton).toBeEnabled();
      await file.click();
      await orchestrationTab.click();
      await card.getByRole("button", { name: "answer.txt", exact: true }).click();
      await expect(viewer.getByText("yes", { exact: true })).toBeVisible();
      await expect(artifactTabs).toHaveCount(2);
      await reviewTab.click();
      await expect(viewer.getByRole("heading", { name: "Updated review" })).toBeVisible();
      await viewer.getByRole("button", { name: "Close artifact" }).click();
      await artifactTabs.filter({ hasText: "answer.txt" }).click();
      await viewer.getByRole("button", { name: "Close artifact" }).click();
      await orchestrationTab.click();
      await page.setViewportSize(COMPACT_VIEWPORT);
      await page.emulateMedia({ colorScheme: "dark" });
      await file.click();
      await expect(viewer.getByRole("heading", { name: "Updated review" })).toBeVisible();
      await expect(page).toHaveURL(workspaceUrl);
      expect((await viewer.boundingBox())!.y).toBeGreaterThan(0);
      await capture(page, testInfo, "shared-artifact-compact");
      await viewer.getByRole("button", { name: "Close artifact" }).click();
      // The previous tab on compact layouts can be the submitted review.
      const back = page.getByRole("button", { name: "Back to workflow" });
      await expect(deleteButton.or(back)).toBeVisible();
      if (await back.isVisible()) await back.click();
      await deleteButton.click();
      const confirm = page.getByRole("button", { name: "Delete directory", exact: true });
      await expect(confirm).toBeVisible();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(confirm).toHaveCount(0);
      expect(await readFile(path.join(shared, "notes/review.md"), "utf8")).toContain(
        "Updated review",
      );

      const backup = shared + ".test-backup";
      const recheck = page.getByTestId("workflow-delete-recheck");
      // A replacement can be detected either when loading the dialog or by
      // the server if the path changes after the dialog was shown.
      for (const alreadyOpen of [false, true]) {
        if (alreadyOpen) {
          await deleteButton.click();
          await expect(confirm).toBeEnabled();
        }
        await rename(shared, backup);
        try {
          await writeFile(shared, "unexpected file in place of shared directory");
          if (alreadyOpen) await confirm.click();
          else await deleteButton.click();
          await expect(recheck.getByRole("alert")).toContainText(
            "Invalid workflow shared directory.",
          );
          await expect(confirm).toBeDisabled();
          expect(await readFile(shared, "utf8")).toBe(
            "unexpected file in place of shared directory",
          );
          expect(await readFile(path.join(backup, "notes/review.md"), "utf8")).toContain(
            "Updated review",
          );
        } finally {
          await rm(shared, { force: true });
          await rename(backup, shared);
        }
        await recheck.getByRole("button", { name: "Refresh files" }).click();
        await expect(recheck).toHaveCount(0);
        await expect(confirm).toBeEnabled();
        expect(await readFile(storedFile, "utf8")).toContain("Updated review");
        if (!alreadyOpen) {
          await page.getByRole("button", { name: "Cancel", exact: true }).click();
          await expect(confirm).toHaveCount(0);
        }
      }
      await confirm.click();
      await expect(card.getByText("Shared directory deleted.")).toBeVisible();
      await expect(file).toHaveCount(0);
      await expect(lstat(shared)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await inspectRun()).toMatchObject({ id: run.id, status: "done" });
      expect(await readFile(scriptPath, "utf8")).toBe(source);
      expect(await client.invokePluginRpc(plugin, listArtifacts.name, ref)).toEqual({
        files: [],
        directoryDeleted: true,
      });
    });
  });

  test("runs a completed workflow from the start with a new shared directory", async ({ page }) => {
    const gate = await installDaemonWebSocketGate(page);
    await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
      const plugin = "agent-orchestration";
      const source = workflowSource({
        version: 1,
        autoOptimize: false,
        nodes: [
          {
            kind: "user-input",
            id: "ask",
            label: "Ask for an answer",
            question: "What is your answer?",
            output: "answer.txt",
          },
        ],
      });
      const inspectRun = async () =>
        inspect.output.parse(await client.invokePluginRpc(plugin, inspect.name, { agentId })).run!;
      const file = path.join(repoPath, "repeat.py");
      await writeFile(file, source);
      await submitMessage(page, "/run-workflow repeat.py");
      await page.getByRole("button", { name: "Approve and run" }).click();
      const answer = page.getByLabel("Workflow answer");
      const submit = page.getByRole("button", { name: "Submit answer" });
      const review = page.getByRole("button", { name: "Review · Ask for an answer" });
      const back = page.getByRole("button", { name: "Back to workflow" });
      await review.click();
      await expect(answer).toBeVisible();
      const first = await inspectRun();
      const rerun = page.getByRole("button", { name: "Run from start", exact: true });
      await expect(rerun).toHaveCount(0);
      await expect(
        client.invokePluginRpc(plugin, rerunWorkflow.name, { agentId, runId: first.id }),
      ).rejects.toThrow("Only completed workflows");

      await answer.fill("first answer");
      await submit.click();
      await back.click();
      await expect(rerun).toBeEnabled();
      await writeFile(file, "log('changed on disk')");
      gate.holdNextClientRequest("plugin.rpc.invoke.request");
      await rerun.click();
      await gate.waitForHeldClientRequest();
      try {
        await expect(page.getByRole("button", { name: "Starting workflow…" })).toBeDisabled();
        expect((await inspectRun()).id).toBe(first.id);
      } finally {
        gate.releaseHeldClientRequest();
      }

      await review.click();
      await expect(answer).toHaveValue("");
      const second = await inspectRun();
      expect(second.id).not.toBe(first.id);
      expect(second.script).toBe(source);
      expect(second.sharedDirectory).not.toBe(first.sharedDirectory);
      expect(second.execution?.[0]).toMatchObject({ kind: "shared-directory", status: "done" });
      await expect(
        client.invokePluginRpc(plugin, rerunWorkflow.name, { agentId, runId: first.id }),
      ).rejects.toThrow("This run is no longer current");
      const previousAnswer = path.join(first.sharedDirectory!, "answer.txt");
      const nextAnswer = path.join(second.sharedDirectory!, "answer.txt");
      expect(await readFile(previousAnswer, "utf8")).toBe("first answer");
      await expect(lstat(nextAnswer)).rejects.toMatchObject({ code: "ENOENT" });
      await answer.fill("second answer");
      await submit.click();
      await back.click();
      await expect(rerun).toBeEnabled();
      expect(await readFile(nextAnswer, "utf8")).toBe("second answer");
      expect(await readFile(previousAnswer, "utf8")).toBe("first answer");
    });
  });

  test("cleans a previous run’s directory from recent workflows after starting another run", async ({
    page,
  }) => {
    await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
      const plugin = "agent-orchestration";
      const source = workflowSource({ version: 1, nodes: [] });
      await writeFile(path.join(repoPath, "historical.py"), source);
      await submitMessage(page, "/run-workflow historical.py");
      await page.getByRole("button", { name: "Approve and run" }).click();
      const card = page.getByTestId("workflow-shared-directory");
      const deleteDirectory = card.getByRole("button", {
        name: "Delete shared directory",
        exact: true,
      });
      await expect(deleteDirectory).toBeVisible();
      await expect(deleteDirectory).toBeDisabled();
      await expect(card.getByText(/after AI optimization finishes/)).toBeVisible();
      // The mock provider cannot produce a review. Stopping that review releases the files.
      await page.getByRole("button", { name: "Stop run", exact: true }).click();
      await expect(deleteDirectory).toBeEnabled();
      const inspectRun = async () =>
        inspect.output.parse(await client.invokePluginRpc(plugin, inspect.name, { agentId })).run!;
      const first = await inspectRun();
      const shared = first.sharedDirectory!;
      const result = path.join(shared, "result.txt");
      await writeFile(result, "previous run");
      await card.getByRole("button", { name: "Refresh files" }).click();
      await card.getByRole("button", { name: "result.txt", exact: true }).click();
      const viewer = page.getByTestId("workflow-artifact-pane").filter({ visible: true });
      await viewer.getByRole("button", { name: "Edit artifact" }).click();
      await viewer.getByLabel("Artifact contents").fill("Draft for the previous run");
      await expect(page.getByTestId(/^workspace-tab-modified-/)).toBeVisible();
      await client.invokePluginRpc(plugin, launch.name, {
        agentId,
        mode: "workflow",
        request: "Next workflow",
        script: workflowSource({
          version: 1,
          autoOptimize: false,
          nodes: [
            {
              kind: "user-input",
              id: "keep",
              label: "Keep current run",
              question: "What should be kept?",
              output: "current.txt",
            },
          ],
        }),
      });
      const second = await inspectRun();
      expect(second.id).not.toBe(first.id);
      await expect(viewer.getByLabel("Artifact contents")).toHaveValue(
        "Draft for the previous run",
      );
      await page.reload();
      await expect(viewer.getByLabel("Artifact contents")).toHaveValue(
        "Draft for the previous run",
      );
      await viewer.getByRole("button", { name: "Save artifact" }).click();
      await expect(viewer.getByLabel("Artifact contents")).toHaveCount(0);
      await expect(viewer.getByText("Draft for the previous run", { exact: true })).toBeVisible();
      expect(await readFile(result, "utf8")).toBe("Draft for the previous run");
      await viewer.getByRole("button", { name: "Close artifact" }).click();
      const approveRun = page.getByRole("button", { name: "Approve and run" });
      await expect(approveRun).toBeEnabled();
      expect(await inspectRun()).toMatchObject({ id: second.id, status: "approval" });
      await approveRun.click();
      const currentReview = page.getByRole("button", { name: "Review · Keep current run" });
      await expect(currentReview).toBeVisible();
      const currentShared = (await inspectRun()).sharedDirectory!;
      expect(currentShared).not.toBe(shared);
      const currentArtifact = path.join(currentShared, "keep.txt");
      await writeFile(currentArtifact, "current run");
      const verifyCurrentDirectory = async () => {
        expect(await readFile(currentArtifact, "utf8")).toBe("current run");
        expect(await readFile(path.join(repoPath, "historical.py"), "utf8")).toBe(source);
      };
      const verifyDirectories = async () => {
        expect(await readFile(result, "utf8")).toBe("Draft for the previous run");
        expect((await lstat(currentShared)).isDirectory()).toBe(true);
        await verifyCurrentDirectory();
      };
      await expect(
        client.invokePluginRpc(plugin, deleteSharedDirectory.name, {
          agentId: crypto.randomUUID(),
          runId: first.id,
        }),
      ).rejects.toThrow("unavailable in this conversation");
      await runCommand(page, "Open workflow");
      await page.getByRole("button", { name: "Recent workflows" }).click();
      const historicalDelete = page.getByRole("button", {
        name: "Delete shared directory for historical.py",
        exact: true,
      });
      await historicalDelete.click();
      const confirmDelete = page.getByRole("button", { name: "Delete directory", exact: true });
      await expect(confirmDelete).toBeEnabled();
      await verifyDirectories();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(confirmDelete).toHaveCount(0);
      await verifyDirectories();
      await historicalDelete.click();
      await confirmDelete.click();
      await expect(page.getByText("Shared directory deleted.")).toBeVisible();
      await expect(historicalDelete).toHaveCount(0);
      await expect(lstat(shared)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await lstat(currentShared)).isDirectory()).toBe(true);
      expect(await inspectRun()).toMatchObject({
        id: second.id,
        status: "running",
        sharedDirectory: currentShared,
      });
      await verifyCurrentDirectory();
      await page.getByRole("button", { name: "Open current workflow" }).click();
      await currentReview.click();
      await page.getByLabel("Workflow answer").fill("current run remains usable");
      await page.getByRole("button", { name: "Submit answer" }).click();
      await expect.poll(inspectRun).toMatchObject({ id: second.id, status: "done" });
      expect(await readFile(path.join(currentShared, "current.txt"), "utf8")).toBe(
        "current run remains usable",
      );
    });
  });

  test("opens the manually entered filename from the folder being browsed", async ({ page }) => {
    await withOrchestrationPanel(page, async ({ repoPath }) => {
      const folder = path.join(repoPath, "nested");
      await mkdir(folder);
      await writeFile(path.join(repoPath, "review.py"), "log('from root')");
      await writeFile(path.join(folder, "review.py"), "log('from nested')");
      await runCommand(page, "Open workflow");
      await page.getByRole("button", { name: "Workflow files" }).click();
      await page.getByRole("button", { name: "nested/", exact: true }).click();
      await page.getByLabel("Workflow file path").fill("review.py");
      await page.getByRole("button", { name: "Open file", exact: true }).click();
      await expect(page.getByLabel("Python source")).toHaveValue("log('from nested')");
    });
  });

  test("confirms stopping a workflow with edits and enables saving the stopped source", async ({
    page,
  }) => {
    test.setTimeout(45_000);
    await withOrchestrationPanel(page, async ({ repoPath }) => {
      const original = "log('saved review')";
      await writeFile(path.join(repoPath, "review.py"), original);
      await submitMessage(page, "/run-workflow review.py");
      const source = page.getByLabel("Python source");
      await source.fill("log('unapplied edit')");
      await expect(page.getByRole("button", { name: "Apply changes" })).toBeEnabled();
      const stop = page.getByRole("button", { name: "Stop run", exact: true });
      const warning = page.getByRole("alert").filter({ hasText: "discard your unapplied changes" });
      await stop.click();
      await expect(warning).toBeVisible();
      await page.getByRole("button", { name: "Keep editing" }).click();
      await expect(warning).toHaveCount(0);
      await expect(source).toHaveValue("log('unapplied edit')");

      await stop.click();
      await page.getByRole("button", { name: "Discard changes and stop" }).click();
      await expect(page.getByText("Stopped", { exact: true }).first()).toBeVisible();
      await expect(source).toHaveCount(0);
      await expect(page.getByTestId(/^workspace-tab-modified-/)).toHaveCount(0);
      await page.getByRole("button", { name: "review.py", exact: true }).click();
      await page.getByLabel("Workflow script path").fill("stopped-review.py");
      await page.getByRole("button", { name: "Save a copy" }).click();
      await expect(page.getByText("Saved stopped-review.py")).toBeVisible();
      expect(await readFile(path.join(repoPath, "stopped-review.py"), "utf8")).toBe(original);
    });
  });

  test("locks workflow editing until a pending open finishes and keeps the draft on failure", async ({
    page,
  }) => {
    test.setTimeout(45_000);
    const gate = await installDaemonWebSocketGate(page);
    await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
      const original = workflowSource({
        version: 1,
        nodes: [
          {
            kind: "user-input",
            id: "ask",
            label: "Ask user",
            question: "Proceed?",
            output: "answer.txt",
          },
        ],
      });
      const replacement = "log('replacement')";
      await writeFile(path.join(repoPath, "review.py"), original);
      await writeFile(path.join(repoPath, "replacement.py"), replacement);
      await submitMessage(page, "/run-workflow review.py");
      await page.getByRole("button", { name: "Expand workflow graph" }).click();
      await page.getByRole("button", { name: "Ask user", exact: true }).click();
      const name = page.getByLabel("Name", { exact: true });
      await name.fill("Local draft");
      await page.getByRole("button", { name: "Open workflow", exact: true }).click();
      await page.getByRole("button", { name: "Workflow files", exact: true }).click();
      const pathInput = page.getByLabel("Workflow file path");
      await pathInput.fill("absent.py");
      const open = page.getByRole("button", { name: "Open file", exact: true });
      gate.holdNextClientRequest("plugin.rpc.invoke.request");
      await open.click();
      await gate.waitForHeldClientRequest();
      try {
        await expect(name).not.toBeEditable();
        await expect(page.getByRole("button", { name: "Apply changes" })).toBeDisabled();
        await expect(page.getByRole("button", { name: "Stop run", exact: true })).toBeDisabled();
      } finally {
        gate.releaseHeldClientRequest();
      }
      await expect(name).toBeEditable();
      await expect(name).toHaveValue("Local draft");
      await page.getByRole("button", { name: "Python", exact: true }).click();
      const source = page.getByLabel("Python source");
      const local = await source.inputValue();
      expect(local).toContain("Local draft");

      await pathInput.fill("replacement.py");
      gate.holdNextClientRequest("plugin.rpc.invoke.request");
      await open.click();
      await gate.waitForHeldClientRequest();
      try {
        await expect(source).not.toBeEditable();
      } finally {
        gate.releaseHeldClientRequest();
      }
      await expect(source).toHaveValue(replacement);
      const current = inspect.output.parse(
        await client.invokePluginRpc("agent-orchestration", inspect.name, { agentId }),
      ).run;
      expect(current?.script).toBe(replacement);
      await page.getByRole("button", { name: "Open workflow", exact: true }).click();
      await page.getByRole("button", { name: "review.py", exact: true }).click();
      await page.getByRole("button", { name: "Expand workflow graph" }).click();
      await expect(page.getByRole("button", { name: "Local draft", exact: true })).toBeVisible();
    });
  });

  test("refreshes a remotely edited draft and protects unsaved canvas edits", async ({ page }) => {
    await withOrchestrationPanel(page, async ({ agentId, client, repoPath }) => {
      const source = (equals: string) =>
        workflowSource({
          version: 1,
          nodes: [
            {
              kind: "condition",
              id: "check",
              label: "Check verdict",
              condition: { file: "result.json", equals },
              whenTrue: [],
              otherwise: [],
            },
          ],
        });
      await writeFile(path.join(repoPath, "condition.py"), source("old value"));
      await submitMessage(page, "/run-workflow condition.py");
      await page.getByRole("button", { name: "Expand workflow graph" }).click();
      await page.getByRole("button", { name: "Check verdict", exact: true }).click();
      const condition = page.getByLabel("Equals (JSON)");
      await expect(condition).toHaveValue('"old value"');
      const current = inspect.output.parse(
        await client.invokePluginRpc("agent-orchestration", inspect.name, { agentId }),
      ).run!;
      await client.invokePluginRpc("agent-orchestration", reviseWorkflow.name, {
        agentId,
        runId: current.id,
        digest: current.digest,
        script: source("new value"),
      });
      await expect(condition).toHaveValue('"new value"');
      await condition.fill('"local draft"');
      const tab = page
        .getByTestId(/^workspace-tab-plugin_agent_.*_orchestration_/)
        .filter({ visible: true })
        .first();
      const unsaved = tab.getByTestId(/^workspace-tab-modified-/);
      await expect(unsaved).toBeVisible();
      await tab.click({ button: "right" });
      await dismissUnsavedClose(page);
      await expect(condition).toHaveValue('"local draft"');
      await page.getByRole("button", { name: "Apply changes", exact: true }).click();
      await expect(unsaved).toHaveCount(0);
    });
  });

  test("shows a parallel step as interrupted when its sibling fails", async ({ page }) => {
    await withOrchestrationPanel(page, async ({ repoPath }) => {
      await writeFile(
        path.join(repoPath, "interrupted.py"),
        workflowSource({
          version: 1,
          nodes: [
            {
              kind: "parallel",
              id: "parallel",
              label: "Parallel checks",
              branches: [
                [
                  {
                    kind: "user-input",
                    id: "waiting",
                    label: "Wait for a reply",
                    question: "What is the code?",
                    output: "answer.txt",
                  },
                ],
                [
                  {
                    kind: "condition",
                    id: "check",
                    label: "Check required artifact",
                    condition: { file: "missing.json", equals: true },
                    whenTrue: [],
                    otherwise: [],
                  },
                ],
              ],
            },
          ],
        }),
      );
      await submitMessage(page, "/run-workflow interrupted.py");
      await page.getByRole("button", { name: "Approve and run" }).click();
      const stopped = page.getByTestId("workflow-step-waiting");
      await expect(stopped.getByText("Interrupted", { exact: true })).toBeVisible();
      await expect(stopped.getByLabel("Workflow answer")).toHaveCount(0);
      await expect(page.getByTestId("workflow-step-check").getByRole("alert")).toContainText(
        "missing.json",
      );
      await page.getByRole("button", { name: "Expand workflow graph" }).click();
      await page.getByRole("button", { name: "Expand all branches" }).click();
      await expect(
        page.getByTestId("workflow-canvas").getByLabel("Wait for a reply, Interrupted"),
      ).toBeVisible();
    });
  });

  test("follows workspace, agent, host, compact, and unavailable state", async ({
    page,
  }, testInfo) => {
    await page
      .context()
      .route("https://example.com/", (route) => route.fulfill({ body: "Plugin documentation" }));
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-workspace-panel-e2e-"));
    const primaryClient = await connectNewWorkspaceDaemonClient({ ownProjects: false });
    const previousConfig = await primaryClient.getDaemonConfig();
    const primary = await seedWorkspace({ repoPrefix: "plugin-panel-primary-" });
    const secondaryDaemon = await startIsolatedHostDaemon("plugin-panel-secondary");
    const secondary = await seedWorkspace({
      repoPrefix: "plugin-panel-secondary-",
      port: secondaryDaemon.port,
    });
    const secondaryAgent = await secondary.client.createAgent({
      provider: "mock",
      cwd: secondary.repoPath,
      workspaceId: secondary.workspaceId,
      title: "Remote plugin navigation agent",
      model: "ten-second-stream",
      modeId: "load-test",
    });
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: PLUGIN_ID, requirements: pluginRequirements }),
    );
    await writePluginSources(directory, {
      workspaceId: primary.workspaceId,
      agentId: "missing-agent",
      remoteServerId: secondaryDaemon.serverId,
      remoteWorkspaceId: secondary.workspaceId,
      remoteAgentId: secondaryAgent.id,
    });

    try {
      await primaryClient.patchDaemonConfig({ pluginsEnabled: true });
      await primaryClient.installDirectoryPlugin(directory);
      await page.setViewportSize(WIDE_VIEWPORT);
      await gotoAppShell(page);
      await approveClientPluginsInUi(page, [PLUGIN_ID]);
      await addConnectedHostAndReload(page, {
        serverId: secondaryDaemon.serverId,
        label: "Secondary plugin host",
        port: secondaryDaemon.port,
        primaryLabel: "Primary plugin host",
      });
      await waitForWorkspaceInSidebar(page, {
        serverId: getServerId(),
        workspaceId: primary.workspaceId,
      });
      await waitForWorkspaceInSidebar(page, {
        serverId: secondaryDaemon.serverId,
        workspaceId: secondary.workspaceId,
      });

      await test.step("workspace context opens the real wide panel bridge", async () => {
        await switchWorkspaceViaSidebar({
          page,
          serverId: getServerId(),
          workspaceId: primary.workspaceId,
        });
        await expectCommandAvailable(page, "Plugin global action");
        await expectCommandAvailable(page, "Open plugin workspace");
        await expectCommandUnavailable(page, "Open plugin agent");
        await runCommand(page, "Open plugin workspace");
        await expect(page.getByText(`Workspace bridge ${primary.workspaceId}`)).toBeVisible();
        const renderCount = Number(
          (await page.getByText(/Workspace renders \d+/).textContent())?.split(" ").at(-1),
        );
        await primaryClient.setWorkspaceTitle(primary.workspaceId, "Unrelated title update");
        await expect(page.getByTestId("workspace-header-title")).toHaveText(
          "Unrelated title update",
        );
        expect(
          Number((await page.getByText(/Workspace renders \d+/).textContent())?.split(" ").at(-1)),
        ).toBe(renderCount);
        await expect(page.getByText(`Host ${getServerId()}`, { exact: true })).toBeVisible();
        await expect(page.getByText("Layout wide", { exact: true })).toBeVisible();
        await capture(page, testInfo, "plugin-workspace-panel-wide");
        await openPluginScreenFromButton(page, {
          buttonName: "Open screen from workspace panel",
          screenId: "details",
          params: { source: "workspace-panel", item: primary.workspaceId },
          expectedText: `Details screen: workspace-panel / ${primary.workspaceId}`,
        });
        await openPluginScreenFromButton(page, {
          buttonName: "Open chained screen",
          screenId: "chained",
          params: { from: "workspace-panel" },
          expectedText: "Chained screen from workspace-panel",
        });
        await closeTopPluginScreen(page, {
          expectedText: `Details screen: workspace-panel / ${primary.workspaceId}`,
        });
        await closeTopPluginScreen(page, {
          expectedText: `Workspace bridge ${primary.workspaceId}`,
        });
      });

      await test.step("plugin links open browser tabs and in-app browsing is unavailable", async () => {
        await runCommand(page, "Open direct collision surface");
        await expect(page.getByText("Browser unavailable", { exact: true })).toBeVisible();
        await openPluginExternalTab(page, "link", "Plugin documentation");
        await openPluginExternalTab(page, "button", "Open external plugin URL");
        await capture(page, testInfo, "plugin-external-links-web");
        await page.getByTestId("plugin-surface-close").click();
      });

      await test.step("direct and sidebar routes preserve same-id contribution kind", async () => {
        await runCommand(page, "Open direct collision surface");
        await expect(page.getByText("Direct collision surface", { exact: true })).toBeVisible();
        await expect(page.getByText("Sidebar collision surface", { exact: true })).toHaveCount(0);
        await page.getByTestId("plugin-surface-close").click();

        await page.getByTestId(`plugin-sidebar-${PLUGIN_ID}-collision`).click();
        await expect(page.getByText("Sidebar collision surface", { exact: true })).toBeVisible();
        await expect(page.getByText("Direct collision surface", { exact: true })).toHaveCount(0);
        await capture(page, testInfo, "plugin-surface-kind-collision");
        await page.getByTestId("plugin-surface-close").click();
      });

      await test.step("surface navigation opens host-owned workspace and agent routes", async () => {
        await runCommand(page, "Open direct collision surface");
        await page.getByRole("button", { name: "Open workspace from plugin", exact: true }).click();
        await page.waitForURL(isSettledWorkspaceUrl);
        await expect(page.getByTestId("workspace-header-title")).toBeVisible();

        const agent = await primary.client.createAgent({
          provider: "mock",
          cwd: primary.repoPath,
          workspaceId: primary.workspaceId,
          title: "Plugin navigation agent",
          model: "ten-second-stream",
          modeId: "load-test",
        });
        const navigationAgentId = agent.id;
        await writePluginSources(directory, {
          workspaceId: primary.workspaceId,
          agentId: navigationAgentId,
          remoteServerId: secondaryDaemon.serverId,
          remoteWorkspaceId: secondary.workspaceId,
          remoteAgentId: secondaryAgent.id,
        });
        await primaryClient.reloadPlugin(PLUGIN_ID);

        await runCommand(page, "Open direct collision surface");
        await page.getByRole("button", { name: "Open agent from plugin", exact: true }).click();
        await page.waitForURL(isSettledWorkspaceUrl);
        await expect(
          page
            .getByTestId(`workspace-tab-agent_${navigationAgentId}`)
            .filter({ visible: true })
            .first(),
        ).toBeVisible();
      });

      await test.step("surface navigation opens a workspace and agent on another host", async () => {
        const remoteTarget = {
          serverId: secondaryDaemon.serverId,
          workspaceId: secondary.workspaceId,
          agentId: secondaryAgent.id,
        };
        await runCommand(page, "Open direct collision surface");
        await openRemoteWorkspaceFromPlugin(page, remoteTarget);
        await switchWorkspaceViaSidebar({
          page,
          serverId: getServerId(),
          workspaceId: primary.workspaceId,
        });
        await runCommand(page, "Open direct collision surface");
        await openRemoteAgentFromPlugin(page, remoteTarget);
      });

      await test.step("switching hosts removes commands from an uninstalled host", async () => {
        await switchWorkspaceViaSidebar({
          page,
          serverId: secondaryDaemon.serverId,
          workspaceId: secondary.workspaceId,
        });
        await expectCommandUnavailable(page, "Plugin global action");
        await expectCommandUnavailable(page, "Open plugin workspace");
      });

      await test.step("legacy sidebar URLs survive a full browser navigation", async () => {
        await page.goto(`/h/${encodeURIComponent(getServerId())}/plugin/${PLUGIN_ID}/collision`);
        await page.waitForURL(new RegExp(`/plugin/${PLUGIN_ID}/sidebar/collision(?:\\?.*)?$`));
        await expect(page.getByText("Sidebar collision surface", { exact: true })).toBeVisible();
      });

      await test.step("agent context opens the compact panel with synchronous snapshots", async () => {
        const agent = await primary.client.createAgent({
          provider: "mock",
          cwd: primary.repoPath,
          workspaceId: primary.workspaceId,
          title: "Plugin panel context agent",
          model: "ten-second-stream",
          modeId: "load-test",
        });
        await page.goto(buildAgentRoute(primary.workspaceId, agent.id));
        await page.waitForURL(isSettledWorkspaceUrl, { timeout: 60_000 });
        await submitMessage(page, "emit 1 agent stream updates");
        await expect(page.getByRole("button", { name: "1/1 tasks" })).toBeVisible({
          timeout: 30_000,
        });
        const composerPill = page.getByRole("button", { name: "Open composer review" });
        await expect(composerPill).toContainText("Review");
        await capture(page, testInfo, "plugin-composer-pill-wide");
        await page.setViewportSize(COMPACT_VIEWPORT);
        await expect(page.getByRole("button", { name: "Open composer review" })).toBeVisible();
        await capture(page, testInfo, "plugin-composer-pill-compact");
        await page.getByRole("button", { name: "Open composer review" }).click();
        await expect(page.getByTestId("workspace-header-title")).toHaveText(
          "Opened from composer pill",
        );
        await expect(page.getByText(`Agent bridge ${agent.id}`)).toBeVisible();
        await expect(page.getByText("Layout compact", { exact: true })).toBeVisible();
        await capture(page, testInfo, "plugin-agent-panel-compact");

        await page.goto(buildAgentRoute(primary.workspaceId, agent.id));
        await page.waitForURL(isSettledWorkspaceUrl, { timeout: 60_000 });
        // Pressing removed the pill from that page only. The reloaded page evaluates
        // the plugin again, and its agents snapshot contributes the pill afresh.
        await expect(page.getByRole("button", { name: "Open composer review" })).toBeVisible();
        await openCompactSidebar(page);
        // The sidebar's Search row dismisses the compact sidebar on its way to the
        // command center, so nothing has to close it after the command runs.
        await runCommand(page, "Open plugin agent");
        await expectMobileAgentSidebarHidden(page);
        await expect(page.getByText(`Agent bridge ${agent.id}`)).toBeVisible();
        await expect(
          page.getByText(`Workspace ${primary.workspaceId}`, { exact: true }),
        ).toBeVisible();
        await expect(page.getByText(`Host ${getServerId()}`, { exact: true })).toBeVisible();
        await expect(page.getByText("Layout compact", { exact: true })).toBeVisible();
        await openPluginScreenFromButton(page, {
          buttonName: "Open screen from agent panel",
          screenId: "details",
          params: { source: "agent-panel", item: agent.id },
          expectedText: `Details screen: agent-panel / ${agent.id}`,
        });
        await closeTopPluginScreen(page, {
          compact: true,
          expectedText: `Agent bridge ${agent.id}`,
        });
      });

      await test.step("removing the active plugin renders the panel unavailable", async () => {
        await primaryClient.removePlugin(PLUGIN_ID);
        await expect(
          page.getByText("This plugin panel is unavailable.", { exact: true }),
        ).toBeVisible({
          timeout: 30_000,
        });
        await capture(page, testInfo, "plugin-panel-unavailable");
        await openCompactSidebar(page);
        await expectCommandUnavailable(page, "Open plugin agent");
      });
    } finally {
      await primaryClient.removePlugin(PLUGIN_ID).catch(() => undefined);
      await primaryClient
        .patchDaemonConfig({ pluginsEnabled: previousConfig.config.pluginsEnabled ?? false })
        .catch(() => undefined);
      await primaryClient.close().catch(() => undefined);
      await primary.cleanup().catch(() => undefined);
      await secondary.cleanup().catch(() => undefined);
      await secondaryDaemon.close().catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  });
});
