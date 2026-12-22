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
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CDPSession, TestInfo } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { openCommandCenter } from "../support/helpers/command-center";
import { submitMessage } from "../support/helpers/composer";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { addConnectedHostAndReload } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { buildAgentRoute } from "../support/helpers/mock-agent";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { expectMobileAgentSidebarHidden } from "../support/helpers/sidebar";
import {
  switchWorkspaceViaSidebar,
  waitForWorkspaceInSidebar,
} from "../support/helpers/workspace-ui";

import { workflowSource } from "../../../../plugins/agent-orchestration/shared/workflow-definition";
import {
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
  writeContext,
} from "../../../../plugins/bunny/shared/contracts";
import {
  answerInput,
  approve,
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
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const overflow = getComputedStyle(parent).overflowY;
      if (["auto", "scroll"].includes(overflow) && parent.scrollHeight > parent.clientHeight) {
        return parent;
      }
    }
    throw new Error("Expected the Bunny content to scroll");
  });
}

function setScrollOffset(element: HTMLElement, top: number) {
  element.scrollTop = top;
}

function scrollOffset(element: HTMLElement) {
  return element.scrollTop;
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

function readBunnyOffsets(scroller: BunnyScroller, outer: BunnyScroller | null) {
  return scroller.evaluate((target, list) => {
    const ancestors: [number, number][] = [];
    for (let node = target.parentElement; node; node = node.parentElement) {
      ancestors.push([node.scrollLeft, node.scrollTop]);
    }
    return {
      top: target.scrollTop,
      left: target.scrollLeft,
      ancestors,
      list: list ? [list.scrollLeft, list.scrollTop] : null,
      page: [window.scrollX, window.scrollY],
    };
  }, outer);
}

async function settledBunnyOffsets(scroller: BunnyScroller, outer: BunnyScroller | null) {
  let latest = await readBunnyOffsets(scroller, outer);
  let unchangedSince = Date.now();
  await expect
    .poll(
      async () => {
        const offsets = await readBunnyOffsets(scroller, outer);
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
  content,
  input,
  direction,
}: {
  page: Page;
  session: CDPSession;
  scroller: BunnyScroller;
  outer?: BunnyScroller | null;
  content: ReturnType<Page["getByText"]>;
  input: "touchscreen" | "trackpad";
  direction: 1 | -1;
}) {
  const touchscreen = input === "touchscreen";
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: touchscreen });
  const before = await settledBunnyOffsets(scroller, outer);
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
    direction * ((await readBunnyOffsets(scroller, outer)).top - before.top);
  await expect.poll(readMovement).toBeGreaterThan(0);
  const during = await readBunnyOffsets(scroller, outer);
  if (touchscreen) {
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  const after = await settledBunnyOffsets(scroller, outer);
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

async function verifyWideCanvasGestures(page: Page) {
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
  try {
    for (const horizontalDelta of [0, 25]) {
      await scroller.evaluate((element) => {
        element.scrollTop = 0;
      });
      await fit.click();
      const surface = (await canvas.boundingBox())!;
      await page.mouse.move(surface.x + 30, surface.y + 210);
      const before = await startNodeY();
      const outer = await scroller.evaluate((element) => element.scrollTop);
      await page.mouse.wheel(horizontalDelta, 120);
      await expect.poll(startNodeY).toBeLessThan(before);
      expect(await scroller.evaluate((element) => element.scrollTop)).toBe(outer);
      await page.mouse.wheel(horizontalDelta ? 2000 : 0, 2000);
      await expect.poll(startNodeY).toBeLessThan(before - 120);
      expect(await scroller.evaluate((element) => element.scrollTop)).toBe(outer);
      await page.mouse.wheel(horizontalDelta, 200);
      await expect
        .poll(() => scroller.evaluate((element) => element.scrollTop))
        .toBeGreaterThan(outer);
    }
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
  await client.archiveWorkspace(created.id);
  if (kind === "directory") {
    await rmdir(directory);
    await rmdir(base).catch(() => undefined);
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

async function withBunnyPanel(
  page: Page,
  run: (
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
    await runCommand(page, "Open Bunny");
    await run({
      client,
      workspaceId,
      workspaceDirectory: workspace.workspaceDirectory,
      agentId: agent.id,
      spaceId: space.id,
    });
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

test.describe("plugin workspace panels and Command Center", () => {
  test.describe.configure({ timeout: 240_000 });

  test("Bunny adapts its task cards and dispatch form to narrow touch viewports", async ({
    page,
  }, testInfo) => {
    const gate = await installDaemonWebSocketGate(page);
    await page.emulateMedia({ colorScheme: "dark" });
    await withBunnyPanel(page, async ({ client, workspaceId, spaceId, agentId }) => {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const title = page.getByRole("textbox", { name: "标题", exact: true });
      const longTitle = "A".repeat(120);
      const names = [longTitle, "Second task"];
      for (const name of names) {
        await client.invokePluginRpc("bunny", createAssignment.name, {
          workspaceId,
          agentId,
          spaceId,
          title: name,
          brief: "Check the pane layout",
          role: "worker",
        });
      }
      await button("Bunny Docs").click();
      await button("打开派发表单").click();
      await title.fill("Keep this draft");
      const first = page.getByText(longTitle, { exact: true });
      const second = page.getByText("Second task", { exact: true });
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
        const readings = [];
        for (const input of ["trackpad", "touchscreen"] as const) {
          await list.evaluate(setScrollOffset, 0);
          readings.push(
            await scrollBunnyContent({
              page,
              session: touch,
              content: progress,
              scroller: list,
              input,
              direction: 1,
            }),
          );
          await expect(title).toHaveValue("Keep this draft");
          await expect(page.getByRole("heading", { name: "进行中", exact: true })).toBeVisible();
          await expect(page.getByText(/派到「Bunny Docs」/)).toBeVisible();
        }
        await testInfo.attach(`bunny-list-input-${width}`, {
          body: JSON.stringify(readings),
          contentType: "application/json",
        });
        if (width === 320) await capture(page, testInfo, "bunny-orbit-320-light-scrolled");
        await list.dispose();
      }
      expectNoBunnyActions(gate);
      await touch.detach();
    });
  });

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
    await withBunnyPanel(page, async ({ client, workspaceId, spaceId, agentId }) => {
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
      const entry = page.getByRole("button", { name: `查看任务详情 ${title}`, exact: true });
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
      await scroller.dispose();
      await page.getByRole("button", { name: "关闭任务详情", exact: true }).click();
      await expect(body).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "待处理", exact: true })).toBeVisible();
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
        const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
        const [year, month, day] = old.slice(0, 10).split("-");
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
        await expect(page.getByText("Old done", { exact: true })).toHaveCount(0);
        await expect(page.getByText("Old failed", { exact: true })).toHaveCount(0);
        await expect(page.getByText("Old open", { exact: true })).toHaveCount(0);
        await expect(button("查看任务详情 Shanghai local date")).toHaveCount(0);
        await expect(page.getByText("Long line", { exact: true })).toBeVisible();
        await expect(page.getByText("Recent done", { exact: true })).toBeVisible();
        await expect(button("查看任务详情 Ambiguous date")).toBeVisible();
        await capture(page, testInfo, "bunny-old-folded");
        await button("展开超过一天的任务").click();
        await expect(page.getByText("Old done", { exact: true })).toBeVisible();
        await expect(page.getByText("Old failed", { exact: true })).toBeVisible();
        await expect(page.getByText("Old open", { exact: true })).toBeVisible();
        await expect(button("查看任务详情 Shanghai local date")).toBeVisible();
        await capture(page, testInfo, "bunny-old-expanded");
        await button("清理旧任务").click();
        await expect(page.getByText("Old done", { exact: true })).toHaveCount(0);
        await expect(page.getByText("Old failed", { exact: true })).toHaveCount(0);
        await expect(button("查看任务详情 Shanghai local date")).toHaveCount(0);
        await expect(page.getByText("Old open", { exact: true })).toBeVisible();
        await expect(page.getByText("Long line", { exact: true })).toBeVisible();
        await expect(page.getByText("Recent done", { exact: true })).toBeVisible();
        await expect(button("查看任务详情 Ambiguous date")).toBeVisible();
        await expect(button("收起超过一天的任务")).toBeVisible();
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
      await verifyWideCanvasGestures(page);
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
