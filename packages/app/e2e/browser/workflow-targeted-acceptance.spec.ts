/* eslint-disable max-nested-callbacks, complexity -- Target fixture nests workflow, panel, and evidence helpers. */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, test as appTest } from "../support/fixtures";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import { gotoAppShell } from "../support/helpers/app";
import { openCommandCenter } from "../support/helpers/command-center";
import { submitMessage } from "../support/helpers/composer";
import { buildAgentRoute } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { validateCompactInertia } from "../support/helpers/compact-inertia";
import { workflowSource } from "../../../../plugins/agent-orchestration/shared/workflow-definition";
import {
  answerInput,
  approve as approveRpc,
  configureAutoApproval,
  cancel as cancelWorkflow,
  inspect,
  launch,
  listRuns,
  readArtifact,
} from "../../../../plugins/agent-orchestration/shared/contracts";

const WIDE = { width: 1280, height: 900 };
const COMPACT = { width: 390, height: 844 };

// The worker and its HTTP server can stop without proving that this particular
// browser context closed. Keep both events even if the later report fails.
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

async function expectCommandAvailable(page: Page, title: string) {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill(title);
  await expect(panel.getByRole("button", { name: title, exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
}
async function runCommand(page: Page, title: string) {
  const search = page.getByTestId("sidebar-search");
  if (await search.isVisible().catch(() => false)) {
    await openCommandCenter(page);
  } else {
    await page.keyboard.press("ControlOrMeta+k");
  }
  const panel = page.getByTestId("command-center-panel");
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await panel.getByTestId("command-center-input").fill(title);
  await panel.getByRole("button", { name: title, exact: true }).click();
  await expect(panel).not.toBeVisible();
}
async function capture(page: Page, testInfo: TestInfo, name: string) {
  const file = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path: file });
  await testInfo.attach(name, { path: file, contentType: "image/png" });
}
async function saveEvidence(testInfo: TestInfo, name: string, value: unknown) {
  const file = testInfo.outputPath(`${name}.json`);
  await writeFile(file, JSON.stringify(value, null, 2));
  await testInfo.attach(name, { path: file, contentType: "application/json" });
}
async function withOrchestrationPanel(
  page: Page,
  check: (
    fixture: Awaited<ReturnType<typeof seedWorkspace>> & { agentId: string },
  ) => Promise<void>,
  viewport: { width: number; height: number } = WIDE,
) {
  const workspace = await seedWorkspace({ repoPrefix: "targeted-acceptance-" });
  const { client, workspaceId, repoPath } = workspace;
  const plugin = "agent-orchestration";
  let installed = false;
  let enabled = false;
  let previous = false;
  const executionId = process.env.PASEO_WORKFLOW_EXECUTION_ID;
  const recordPlugins = async (phase: string) => {
    if (!("listPlugins" in client) || typeof client.listPlugins !== "function")
      throw new Error("Plugin inventory unavailable");
    const items: unknown = await client.listPlugins();
    if (!Array.isArray(items)) throw new Error("Missing plugin inventory");
    const ids = items
      .map((item) => {
        if (typeof item?.id !== "string") throw new Error("Invalid plugin inventory");
        return String(item.id);
      })
      .sort();
    const config = await client.getDaemonConfig();
    const pluginsEnabled = config.config.pluginsEnabled ?? false;
    if (executionId) {
      const daemon = getE2EDaemonPort();
      const site = process.env.E2E_METRO_PORT;
      if (!site || !/^\d+$/.test(site) || site === "6767" || site === daemon)
        throw new Error("Invalid test site");
      const listeners = [daemon, site].map((port) =>
        execFileSync("lsof", ["-nP", "-iTCP:" + port, "-sTCP:LISTEN"], { encoding: "utf8" }),
      );
      expect(listeners[0]).toContain("127.0.0.1:" + daemon);
      const file = test.info().outputPath("plugin-" + phase + ".json");
      const rec = {
        executionId,
        at: Date.now(),
        workspaceId,
        home: await realpath(process.env.E2E_PASEO_HOME ?? ""),
        daemon,
        site,
        listeners,
        ids,
        pluginsEnabled,
      };
      await writeFile(file, JSON.stringify(rec), { flag: "wx", flush: true });
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual(rec);
    }
    return { ids, pluginsEnabled };
  };
  try {
    const prior = await recordPlugins("before");
    expect(prior.ids).not.toContain(plugin);
    previous = prior.pluginsEnabled;
    await client.patchDaemonConfig({ pluginsEnabled: true });
    enabled = true;
    await client.installDirectoryPlugin(
      path.resolve(__dirname, "../../../../plugins/agent-orchestration"),
    );
    installed = true;
    const agent = await client.createAgent({
      provider: "mock",
      model: "ten-sentences",
      cwd: repoPath,
      workspaceId,
    });
    await page.setViewportSize(WIDE);
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, [plugin]);
    await page.goto(buildAgentRoute(workspaceId, agent.id));
    await expectCommandAvailable(page, "Open orchestration");
    if (viewport.width !== WIDE.width || viewport.height !== WIDE.height) {
      await page.setViewportSize(viewport);
    }
    await check({ ...workspace, agentId: agent.id });
  } finally {
    try {
      try {
        if (installed) await client.removePlugin(plugin);
      } finally {
        if (enabled) await client.patchDaemonConfig({ pluginsEnabled: previous });
      }
      if (enabled) {
        const after = await recordPlugins("after");
        expect(after.ids).not.toContain(plugin);
        expect(after.pluginsEnabled).toBe(previous);
      }
    } finally {
      await workspace.cleanup();
    }
  }
}
function git(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd }).toString().trim();
}
function commitFile(repo: string, name: string, content: string) {
  const tmp = path.join(repo, name);
  execFileSync("sh", ["-c", `printf '%s' '${content}' > '${tmp}'`], { cwd: repo });
  execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "add", name],
    { cwd: repo },
  );
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "-m",
      "fixture " + name,
    ],
    { cwd: repo },
  );
  return git(repo, ["rev-parse", "HEAD"]);
}

async function dragTouch(page: Page, x: number, y: number, endY: number) {
  const input = await page.context().newCDPSession(page);
  try {
    await input.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    for (let step = 1; step <= 8; step += 1) {
      await input.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y: y + ((endY - y) * step) / 8 }],
      });
    }
    await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await input.detach();
  }
}

type IsolationRect = [number, number, number, number] | null;
interface IsolationLayer {
  id: string;
  connected: boolean;
  left: number;
  top: number;
  rect: IsolationRect;
}
interface IsolationChat extends IsolationLayer {
  anchor: { connected: boolean; rect: IsolationRect } | null;
}
interface IsolationFrame {
  phase: string;
  time: number;
  top: number;
  left: number;
  maxTop: number;
  card: [number, number];
  cardConnected: boolean;
  canvasConnected: boolean;
  panelConnected: boolean;
  identities: { canvas: string | null; card: string | null; panel: string | null };
  panel: { connected: boolean; left: number; top: number; rect: IsolationRect };
  ancestors: Array<[string, number, number, IsolationRect]>;
  window: [number, number];
  hit: { inside: boolean; blank: boolean; tag: string | null };
  target: { connected: boolean; token: string };
  siblings: IsolationLayer[];
  chat: IsolationChat;
}

function isolationRect(raw: unknown, label: string): IsolationRect {
  if (raw === null) return null;
  if (
    !Array.isArray(raw) ||
    raw.length !== 4 ||
    raw.some((value) => typeof value !== "number" || !Number.isFinite(value))
  )
    throw new Error("Invalid isolation rect: " + label);
  return [raw[0] as number, raw[1] as number, raw[2] as number, raw[3] as number];
}

function assertIsolationFrame(raw: unknown, index: number): IsolationFrame {
  if (!raw || typeof raw !== "object") throw new Error("Missing isolation frame " + index);
  const frame = raw as Record<string, unknown>;
  if (
    typeof frame.phase !== "string" ||
    !Number.isFinite(frame.time) ||
    !Number.isFinite(frame.top) ||
    !Number.isFinite(frame.left) ||
    !Number.isFinite(frame.maxTop)
  )
    throw new Error("Invalid isolation frame diagnostics at index " + index);
  if (
    !Array.isArray(frame.card) ||
    frame.card.length !== 2 ||
    frame.card.some((value) => !Number.isFinite(value)) ||
    typeof frame.cardConnected !== "boolean" ||
    typeof frame.canvasConnected !== "boolean" ||
    typeof frame.panelConnected !== "boolean"
  )
    throw new Error("Missing isolation geometry at index " + index);
  const identities = frame.identities as Record<string, unknown> | undefined;
  if (
    !identities ||
    ["canvas", "card", "panel"].some(
      (key) => identities[key] !== null && typeof identities[key] !== "string",
    )
  )
    throw new Error("Missing isolation identities at index " + index);
  const panel = frame.panel as Record<string, unknown> | undefined;
  if (
    !panel ||
    typeof panel.connected !== "boolean" ||
    !Number.isFinite(panel.left) ||
    !Number.isFinite(panel.top)
  )
    throw new Error("Missing panel isolation at index " + index);
  isolationRect(panel.rect, "panel@" + index);
  if (!Array.isArray(frame.ancestors))
    throw new Error("Missing isolation ancestors at index " + index);
  for (const [ancestorIndex, ancestor] of frame.ancestors.entries()) {
    if (
      !Array.isArray(ancestor) ||
      ancestor.length !== 4 ||
      typeof ancestor[0] !== "string" ||
      !Number.isFinite(ancestor[1]) ||
      !Number.isFinite(ancestor[2])
    )
      throw new Error(`Invalid ancestor ${ancestorIndex} at index ${index}`);
    isolationRect(ancestor[3], `ancestor-${ancestorIndex}@${index}`);
  }
  if (
    !Array.isArray(frame.window) ||
    frame.window.length !== 2 ||
    frame.window.some((value) => !Number.isFinite(value))
  )
    throw new Error("Missing window isolation at index " + index);
  const hit = frame.hit as Record<string, unknown> | undefined;
  if (!hit || typeof hit.inside !== "boolean" || typeof hit.blank !== "boolean")
    throw new Error("Missing hit diagnostics at index " + index);
  const target = frame.target as Record<string, unknown> | undefined;
  if (!target || typeof target.connected !== "boolean" || typeof target.token !== "string")
    throw new Error("Missing target identity at index " + index);
  const siblings = frame.siblings as unknown;
  if (!Array.isArray(siblings)) throw new Error("Missing sibling scroll layers at index " + index);
  for (const [siblingIndex, sibling] of siblings.entries()) {
    const layer = sibling as Record<string, unknown> | null;
    if (
      !layer ||
      typeof layer.id !== "string" ||
      typeof layer.connected !== "boolean" ||
      !Number.isFinite(layer.left) ||
      !Number.isFinite(layer.top)
    )
      throw new Error(`Invalid sibling layer ${siblingIndex} at index ${index}`);
    isolationRect(layer.rect, `sibling-${siblingIndex}@${index}`);
  }
  const chat = frame.chat as Record<string, unknown> | undefined;
  if (
    !chat ||
    typeof chat.connected !== "boolean" ||
    !Number.isFinite(chat.left) ||
    !Number.isFinite(chat.top)
  )
    throw new Error("Missing chat isolation at index " + index);
  isolationRect(chat.rect, "chat@" + index);
  if (chat.anchor !== null) {
    const anchor = chat.anchor as Record<string, unknown> | undefined;
    if (!anchor || typeof anchor.connected !== "boolean")
      throw new Error("Invalid chat anchor at index " + index);
    isolationRect(anchor.rect, "chat-anchor@" + index);
  }
  return raw as IsolationFrame;
}

function closePoint(left: number, right: number) {
  return Math.abs(left - right) < 0.05;
}

function sameRect(left: IsolationRect, right: IsolationRect) {
  if (left === null || right === null) return left === right;
  return left.every((value, index) => closePoint(value, right[index]!));
}

function validateCompactIsolation(initialRaw: unknown, framesRaw: unknown[]) {
  const initial = assertIsolationFrame(initialRaw, 0);
  if (!Array.isArray(framesRaw) || framesRaw.length < 2)
    throw new Error("Insufficient isolation frames");
  const frames = framesRaw.map((frame, index) => assertIsolationFrame(frame, index));
  if (!initial.target.connected) throw new Error("Gesture target was lost before input");
  for (const [index, frame] of frames.entries()) {
    if (
      !frame.canvasConnected ||
      !frame.cardConnected ||
      !frame.panelConnected ||
      !frame.panel.connected
    )
      throw new Error("Isolation node lost at frame " + index);
    for (const key of ["canvas", "card", "panel"] as const) {
      if (frame.identities[key] !== initial.identities[key])
        throw new Error(`Isolation node replaced: ${key} at frame ${index}`);
    }
    if (!frame.target.connected || frame.target.token !== initial.target.token)
      throw new Error("Gesture target lost at frame " + index);
    if (frame.window[0] !== initial.window[0] || frame.window[1] !== initial.window[1])
      throw new Error("Window moved at frame " + index);
    if (!closePoint(frame.panel.left, initial.panel.left))
      throw new Error("Panel scrolled horizontally at frame " + index);
    if (!sameRect(frame.panel.rect, initial.panel.rect))
      throw new Error("Panel bounds moved at frame " + index);
    if (frame.panel.top < initial.panel.top - 0.01)
      throw new Error("Panel scrolled backwards at frame " + index);
    if (frame.siblings.length !== initial.siblings.length)
      throw new Error("Sibling scroll layer count changed at frame " + index);
    for (const [siblingIndex, sibling] of frame.siblings.entries()) {
      const expected = initial.siblings[siblingIndex]!;
      if (sibling.id !== expected.id)
        throw new Error(`Sibling scroll layer replaced at frame ${index}: ${sibling.id}`);
      if (
        !sibling.connected ||
        !closePoint(sibling.left, expected.left) ||
        !closePoint(sibling.top, expected.top) ||
        !sameRect(sibling.rect, expected.rect)
      )
        throw new Error(`Sibling scroll layer moved at frame ${index}: ${sibling.id}`);
    }
    if (
      !frame.chat.connected ||
      !closePoint(frame.chat.left, initial.chat.left) ||
      !closePoint(frame.chat.top, initial.chat.top) ||
      !sameRect(frame.chat.rect, initial.chat.rect)
    )
      throw new Error("Background chat scroll moved at frame " + index);
    if (initial.chat.anchor === null) {
      if (frame.chat.anchor !== null) throw new Error("Background chat anchor appeared");
    } else if (
      !frame.chat.anchor ||
      !frame.chat.anchor.connected ||
      !sameRect(frame.chat.anchor.rect, initial.chat.anchor.rect)
    )
      throw new Error("Background chat anchor moved at frame " + index);
    if (frame.ancestors.length !== initial.ancestors.length)
      throw new Error("Outer scroll layer count changed at frame " + index);
    for (const [ancestorIndex, ancestor] of frame.ancestors.entries()) {
      const expected = initial.ancestors[ancestorIndex]!;
      if (ancestor[0] !== expected[0])
        throw new Error(`Outer scroll layer replaced at frame ${index}: ${ancestor[0]}`);
      if (ancestor[0] === "panel") continue;
      if (
        ancestor[1] !== expected[1] ||
        ancestor[2] !== expected[2] ||
        !sameRect(ancestor[3], expected[3])
      )
        throw new Error(`Outer scroll layer moved at frame ${index}: ${ancestor[0]}`);
    }
    const cardOffset = Math.hypot(frame.card[0] - initial.card[0], frame.card[1] - initial.card[1]);
    if (!(cardOffset < 0.05))
      throw new Error(`Reference card moved by ${cardOffset} at frame ${index}`);
  }
  return frames;
}

function selfCheckCompactIsolation(initial: IsolationFrame, frames: IsolationFrame[]) {
  const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const mutations: Array<[string, (copy: IsolationFrame[]) => void]> = [
    [
      "missing-field",
      (copy) => {
        delete (copy[1] as unknown as Record<string, unknown>).panel;
      },
    ],
    ["replaced-card", (copy) => (copy.at(-1)!.identities.card = "replaced-node")],
    ["lost-target", (copy) => (copy[1]!.target.connected = false)],
    ["horizontal-panel-drift", (copy) => (copy[1]!.panel.left += 1)],
    ["sibling-scroll", (copy) => (copy[1]!.siblings[0]!.top += 1)],
    ["chat-scroll", (copy) => (copy[1]!.chat.top += 1)],
    ["card-drift", (copy) => (copy.at(-1)!.card[1] += 1)],
  ];
  const rejected: Array<{ case: string; rejected: boolean }> = [];
  for (const [name, mutate] of mutations) {
    const base = clone(initial);
    const copy = clone(frames);
    copy[0] = clone(initial);
    mutate(copy);
    let didReject = false;
    try {
      validateCompactIsolation(base, copy);
    } catch {
      didReject = true;
    }
    if (!didReject) throw new Error("Isolation self-test accepted invalid case: " + name);
    rejected.push({ case: name, rejected: didReject });
  }
  return rejected;
}

async function swipeCompact(
  page: Page,
  testInfo: TestInfo,
  label: string,
  input: "wheel" | "touch",
) {
  const canvas = page.getByTestId("workflow-canvas");
  const monitor = await canvas.evaluateHandle((element) => {
    element.scrollIntoView({ block: "center", behavior: "instant" });
    const ancestors: HTMLElement[] = [];
    for (let parent = element.parentElement; parent; parent = parent.parentElement)
      ancestors.push(parent);
    const panel = ancestors.find(
      (parent) =>
        ["auto", "scroll"].includes(getComputedStyle(parent).overflowY) &&
        parent.scrollHeight > parent.clientHeight + 10,
    );
    if (!panel) throw new Error("The workflow panel has no scrollable ancestor");
    const card = element.querySelector<HTMLElement>('[id^="workflow-card:"]');
    if (!card) throw new Error("The fitted canvas has no reference card");
    const chat = document.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
    if (!chat) throw new Error("Background chat scroll was not found");
    const chatAnchor =
      chat.querySelector<HTMLElement>(
        '[data-testid="user-message"], [data-testid="turn-footer"], [data-testid="agent-message"]',
      ) ?? (chat.firstElementChild as HTMLElement | null);
    const token = (node: HTMLElement, role: string) => {
      const value = `${role}:${Math.random().toString(36).slice(2)}`;
      node.dataset.compactInertiaIdentity = value;
      return value;
    };
    const canvasIdentity = token(element as HTMLElement, "canvas");
    const cardIdentity = token(card, "card");
    const panelIdentity = token(panel, "panel");
    const box = element.getBoundingClientRect();
    const x = box.left + 24;
    const y = box.bottom - 32;
    const target = document.elementFromPoint(x, y);
    if (
      !element.contains(target) ||
      target?.closest('[id^="workflow-card:"], [id^="workflow-branch:"]')
    )
      throw new Error("Gesture missed the fitted canvas background");
    const targetToken = "gesture-target";
    const ancestorsSet = new Set(ancestors);
    const siblingEntries: Array<{ node: HTMLElement; id: string }> = [];
    const addSibling = (node: HTMLElement, id: string) => {
      if (siblingEntries.some((entry) => entry.node === node)) return;
      node.dataset.compactInertiaLayer = id;
      siblingEntries.push({ node, id });
    };
    addSibling(chat, "chat");
    for (const node of document.querySelectorAll<HTMLElement>("*")) {
      if (node === element || ancestorsSet.has(node) || element.contains(node)) continue;
      if (siblingEntries.some((entry) => entry.node === node)) continue;
      const style = getComputedStyle(node);
      const scrollable =
        /(auto|scroll)/.test(style.overflowY) || /(auto|scroll)/.test(style.overflowX);
      if (!scrollable) continue;
      const rect = node.getBoundingClientRect();
      if (
        rect.width <= 0 || rect.height <= 0 ? node.scrollTop === 0 && node.scrollLeft === 0 : false
      )
        continue;
      addSibling(
        node,
        `${node.getAttribute("data-testid") ?? node.tagName}:${siblingEntries.length}`,
      );
      if (siblingEntries.length >= 10) break;
    }
    const rectOf = (
      node: HTMLElement | null | undefined,
    ): [number, number, number, number] | null => {
      if (!node || !node.isConnected) return null;
      const rect = node.getBoundingClientRect();
      // Descendants move with the panel. Compare their content coordinates
      // while checking each layer's own scroll offsets independently.
      const contentY = node !== panel && panel.contains(node) ? rect.y + panel.scrollTop : rect.y;
      return [rect.x, contentY, rect.width, rect.height];
    };
    let phase = "idle";
    const read = () => {
      const viewRect = element.getBoundingClientRect();
      const rect = card.getBoundingClientRect();
      return {
        phase,
        time: performance.now(),
        top: panel.scrollTop,
        left: panel.scrollLeft,
        maxTop: Math.max(0, panel.scrollHeight - panel.clientHeight),
        card: [rect.x - viewRect.x, rect.y - viewRect.y] as [number, number],
        cardConnected: card.isConnected,
        canvasConnected: element.isConnected,
        panelConnected: panel.isConnected,
        identities: {
          canvas: element.isConnected ? canvasIdentity : null,
          card: card.isConnected ? cardIdentity : null,
          panel: panel.isConnected ? panelIdentity : null,
        },
        panel: {
          connected: panel.isConnected,
          left: panel.scrollLeft,
          top: panel.scrollTop,
          rect: rectOf(panel),
        },
        ancestors: ancestors.map(
          (parent) =>
            [
              parent === panel ? "panel" : (parent.getAttribute("data-testid") ?? parent.tagName),
              parent.scrollLeft,
              parent.scrollTop,
              rectOf(parent),
            ] as [string, number, number, [number, number, number, number] | null],
        ),
        window: [window.scrollX, window.scrollY] as [number, number],
        hit: {
          inside: Boolean(target && element.contains(target)),
          blank: Boolean(
            target &&
            element.contains(target) &&
            !target.closest('[id^="workflow-card:"], [id^="workflow-branch:"]'),
          ),
          tag: target?.tagName ?? null,
        },
        target: { connected: Boolean(target?.isConnected), token: targetToken },
        siblings: siblingEntries.map(({ node, id }) => ({
          id,
          connected: node.isConnected && node.dataset.compactInertiaLayer === id,
          left: node.scrollLeft,
          top: node.scrollTop,
          rect: rectOf(node),
        })),
        chat: {
          connected: chat.isConnected,
          left: chat.scrollLeft,
          top: chat.scrollTop,
          rect: rectOf(chat),
          anchor: chatAnchor
            ? { connected: chatAnchor.isConnected, rect: rectOf(chatAnchor) }
            : null,
        },
      };
    };
    const initial = read();
    const frames = [initial];
    let running = true;
    const tick = () => {
      if (!running) return;
      frames.push(read());
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return {
      x,
      y,
      initial,
      frames,
      setPhase: (value: string) => {
        phase = value;
      },
      stop: () => {
        running = false;
        return frames;
      },
    };
  });
  const start = await monitor.evaluate(({ x, y, initial }) => ({ x, y, initial }));
  if (input === "wheel") {
    await page.mouse.move(start.x, start.y);
    await page.mouse.wheel(0, 144);
  } else {
    await monitor.evaluate((handle) => handle.setPhase("touch-input"));
    await dragTouch(page, start.x, start.y, start.y - 144);
  }
  const inputEndPhase = input === "wheel" ? "after-wheel-input" : "after-touch-release";
  await monitor.evaluate(async (handle, phase) => {
    handle.setPhase(phase);
    await new Promise(requestAnimationFrame);
  }, inputEndPhase);
  await expect
    .poll(() => monitor.evaluate(({ frames }) => frames.at(-1)?.top ?? 0))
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
  await monitor.dispose();
  expect(start.initial.hit.blank).toBe(true);
  const isolationFrames = validateCompactIsolation(start.initial, frames);
  const isolationSelfTest = selfCheckCompactIsolation(
    start.initial as IsolationFrame,
    isolationFrames,
  );
  const settled = isolationFrames.at(-1)!;
  expect(settled.top).toBeGreaterThan(start.initial.top + 40);
  expect(settled.hit).toEqual(start.initial.hit);
  const inertia = validateCompactInertia(frames, input, inputEndPhase, settled.top);
  await saveEvidence(testInfo, `r8-compact-${label}`, {
    input,
    start,
    frames,
    converged: settled,
    inputEndPhase,
    inputEndFrameIndex: inertia.inputEndFrameIndex,
    inputEndTime: inertia.inputEndTime,
    inputEndTop: inertia.inputEndTop,
    postReleaseDeltas: input === "touch" ? inertia.postDeltas : null,
    postReleaseBlockMax: input === "touch" ? inertia.blockMax : null,
    isolationSelfTest,
  });
  await capture(page, testInfo, `r8-compact-${label}`);
}

type CompactInput = "wheel" | "touch";
interface CompactPanelState {
  panelFound: boolean;
  scrollable: boolean;
  panelTop: number | null;
  panelMaxTop: number | null;
  canvas: [number, number, number, number];
  cardRelative: [number, number];
  cardSize: [number, number];
  scale: number;
  ids: string[];
  offsets: { id: string; x: number; y: number; width: number; height: number }[];
  ancestors: [string, number, number][];
  window: [number, number];
  selected: string[];
  translates: [string, string][];
}
interface CompactFrame {
  phase: string;
  time: number;
  top: number;
  left: number;
  maxTop: number;
  card: [number, number];
  cardSize: [number, number];
  canvas: [number, number, number, number];
  ancestors: [string, number, number][];
  window: [number, number];
  selected: string[];
  translates: [string, string][];
}

async function measureCompactPanelState(page: Page): Promise<CompactPanelState> {
  return await page.getByTestId("workflow-canvas").evaluate((element) => {
    const el = element as HTMLElement;
    const ancestors: HTMLElement[] = [];
    for (let parent = el.parentElement; parent; parent = parent.parentElement)
      ancestors.push(parent);
    const panel = ancestors.find((parent) => {
      const overflow = getComputedStyle(parent).overflowY;
      return (
        ["auto", "scroll"].includes(overflow) && parent.scrollHeight > parent.clientHeight + 10
      );
    });
    const cards = [...el.querySelectorAll<HTMLElement>('[id^="workflow-card:"]')];
    const first = cards[0];
    if (!first) throw new Error("No workflow card");
    const firstRect = first.getBoundingClientRect();
    const scale = firstRect.width / 284;
    const view = el.getBoundingClientRect();
    const rects = cards.map((card) => {
      const rect = card.getBoundingClientRect();
      return {
        id: card.id.slice("workflow-card:".length),
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      };
    });
    return {
      panelFound: Boolean(panel),
      scrollable: Boolean(panel && panel.scrollHeight > panel.clientHeight + 10),
      panelTop: panel?.scrollTop ?? null,
      panelMaxTop: panel ? panel.scrollHeight - panel.clientHeight : null,
      canvas: [view.x, view.y, view.width, view.height],
      cardRelative: [rects[0]!.x - view.x, rects[0]!.y - view.y],
      cardSize: [rects[0]!.width, rects[0]!.height],
      scale,
      ids: rects.map((rect) => rect.id),
      offsets: rects.map((rect) => ({
        id: rect.id,
        x: (rect.x - firstRect.x) / scale,
        y: (rect.y - firstRect.y) / scale,
        width: rect.width / scale,
        height: rect.height / scale,
      })),
      ancestors: ancestors
        .filter((parent) => parent !== document.scrollingElement)
        .map((parent) => [
          parent === panel ? "panel" : (parent.getAttribute("data-testid") ?? parent.tagName),
          parent.scrollLeft,
          parent.scrollTop,
        ]),
      window: [window.scrollX, window.scrollY],
      selected: cards
        .filter((card) => card.getAttribute("aria-selected") === "true")
        .map((card) => card.id.slice("workflow-card:".length)),
      translates: cards.map((card) => [
        card.id.slice("workflow-card:".length),
        getComputedStyle(card).translate,
      ]),
    };
  });
}

// On macOS, headless Chromium can switch display cadence mid-fling. Use the
// same compositor clock as the isolated inertia probe for this case only.
const compactScrollTest = test.extend({
  launchOptions: async ({ launchOptions, browserName }, provide) => {
    if (process.platform !== "darwin" || browserName !== "chromium") return provide(launchOptions);
    const args = launchOptions.args ?? [];
    const features = new Set(["CDPScreenshotNewSurface", "ForceMacVSyncTimerForDebugging"]);
    for (const arg of args) {
      if (arg.startsWith("--enable-features=")) {
        for (const feature of arg.slice("--enable-features=".length).split(","))
          features.add(feature);
      }
    }
    await provide({
      ...launchOptions,
      args: [
        ...new Set([
          ...args.filter((arg) => !arg.startsWith("--enable-features=")),
          "--enable-features=" + [...features].join(","),
          "--run-all-compositor-stages-before-draw",
        ]),
      ],
    });
  },
});

async function exerciseCompactPanel(
  page: Page,
  testInfo: TestInfo,
  label: string,
  input: CompactInput,
  options: { framePacedTouch?: boolean } = {},
) {
  const framePacedTouch = options.framePacedTouch === true;
  const canvas = page.getByTestId("workflow-canvas");
  const monitor = await canvas.evaluateHandle((element) => {
    const el = element as HTMLElement;
    const ancestors: HTMLElement[] = [];
    for (let parent = el.parentElement; parent; parent = parent.parentElement)
      ancestors.push(parent);
    const panel = ancestors.find((parent) => {
      const overflow = getComputedStyle(parent).overflowY;
      return (
        ["auto", "scroll"].includes(overflow) && parent.scrollHeight > parent.clientHeight + 10
      );
    });
    if (!panel) throw new Error("The workflow panel has no scrollable ancestor");
    panel.scrollTop = 0;
    el.scrollIntoView({ block: "center", behavior: "instant" });
    const reference = el.querySelector<HTMLElement>('[id^="workflow-card:"]');
    if (!reference) throw new Error("The fitted canvas has no reference card");
    const blocked =
      '[id^="workflow-card:"], [id^="workflow-branch:"], button, [role="button"], input, textarea, select, [role="slider"]';
    const view = el.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const blockedRects = [...el.querySelectorAll<HTMLElement>(blocked)].map((node) =>
      node.getBoundingClientRect(),
    );
    let chosen: { x: number; y: number; clearance: number } | undefined;
    for (let ix = 1; ix <= 19; ix += 1)
      for (let iy = 1; iy <= 19; iy += 1) {
        const point = {
          x: view.left + (view.width * ix) / 20,
          y: view.top + (view.height * iy) / 20,
        };
        const visible =
          point.x >= Math.max(4, view.left + 4, panelRect.left + 4) &&
          point.x <= Math.min(window.innerWidth - 4, view.right - 4, panelRect.right - 4) &&
          point.y >= Math.max(4, view.top + 4, panelRect.top + 4) &&
          point.y <= Math.min(window.innerHeight - 4, view.bottom - 4, panelRect.bottom - 4);
        if (!visible) continue;
        const target = document.elementFromPoint(point.x, point.y);
        if (!target || !el.contains(target) || target.closest(blocked) || !panel.contains(target))
          continue;
        const clearance = Math.min(
          ...blockedRects.map((rect) =>
            Math.hypot(
              Math.max(rect.left - point.x, 0, point.x - rect.right),
              Math.max(rect.top - point.y, 0, point.y - rect.bottom),
            ),
          ),
        );
        if (!chosen || clearance > chosen.clearance) chosen = { ...point, clearance };
      }
    if (!chosen || chosen.clearance < 12)
      throw new Error("Gesture missed the fitted canvas background");
    chosen = { x: chosen.x, y: chosen.y, clearance: chosen.clearance };
    const x = chosen.x;
    const y = chosen.y;
    const target = document.elementFromPoint(x, y);
    let phase = "idle";
    const sample = (frameTime?: number): CompactFrame => {
      const top = panel.scrollTop;
      const left = panel.scrollLeft;
      const maxTop = panel.scrollHeight - panel.clientHeight;
      const surface = el.getBoundingClientRect();
      const cardRect = reference.getBoundingClientRect();
      const cards = [...el.querySelectorAll<HTMLElement>('[id^="workflow-card:"]')];
      return {
        phase,
        time: frameTime ?? performance.now(),
        top,
        left,
        maxTop,
        card: [cardRect.x - surface.x, cardRect.y - surface.y],
        cardSize: [cardRect.width, cardRect.height],
        canvas: [surface.x, surface.y, surface.width, surface.height],
        ancestors: ancestors.map((parent) => [
          parent === panel ? "panel" : (parent.getAttribute("data-testid") ?? parent.tagName),
          parent.scrollLeft,
          parent.scrollTop,
        ]),
        window: [window.scrollX, window.scrollY],
        selected: cards
          .filter((card) => card.getAttribute("aria-selected") === "true")
          .map((card) => card.id.slice("workflow-card:".length)),
        translates: cards.map((card) => [
          card.id.slice("workflow-card:".length),
          getComputedStyle(card).translate,
        ]),
      };
    };
    const frames = [sample()];
    let running = true;
    const tick = (timestamp: number) => {
      if (!running) return;
      requestAnimationFrame(tick);
      frames.push(sample(timestamp));
    };
    requestAnimationFrame(tick);
    return {
      x,
      y,
      hit: {
        inside: Boolean(target && el.contains(target)),
        blank: Boolean(target && el.contains(target) && !target.closest(blocked)),
        tag: target?.tagName ?? null,
      },
      start: frames[0]!,
      frames,
      read: () => sample(),
      setPhase: (value: string) => {
        phase = value;
      },
      stop: () => {
        running = false;
        return frames;
      },
      dispose: () => {
        running = false;
      },
    };
  });
  try {
    const start = await monitor.evaluate((handle) => ({
      x: handle.x,
      y: handle.y,
      hit: handle.hit,
      state: handle.start,
    }));
    expect(start.hit.inside).toBe(true);
    expect(start.hit.blank).toBe(true);
    const waitTouchStep = async () => {
      if (framePacedTouch) {
        await monitor.evaluate(
          () => new Promise<number>((resolve) => requestAnimationFrame(resolve)),
        );
        return;
      }
      await page.waitForTimeout(8);
    };
    const inputEvents: { kind: string; injected: boolean; deltaY?: number; step?: number }[] = [];
    const stepResponses: { deltaY: number; panelDelta: number }[] = [];
    let injectedDeltas: number[] = [];
    if (input === "wheel") {
      const remaining = Math.max(0, start.state.maxTop - start.state.top);
      let delta = Math.max(4, Math.min(72, Math.floor(remaining / 6)));
      while (delta >= 2 && injectedDeltas.length < 5) {
        injectedDeltas.push(delta);
        delta = Math.floor(delta / 2);
      }
      if (injectedDeltas.length === 0) injectedDeltas.push(Math.max(1, Math.min(4, remaining)));
      await monitor.evaluate((handle) => handle.setPhase("wheel-tail-input"));
      await page.mouse.move(start.x, start.y);
      for (const amount of injectedDeltas) {
        const before = await monitor.evaluate((handle) => handle.read());
        inputEvents.push({
          kind: "wheel-tail-frame",
          injected: true,
          deltaY: amount,
          step: inputEvents.length,
        });
        await page.mouse.wheel(0, amount);
        await page.waitForTimeout(24);
        const after = await monitor.evaluate((handle) => handle.read());
        stepResponses.push({ deltaY: amount, panelDelta: after.top - before.top });
      }
      await monitor.evaluate((handle) => handle.setPhase("after-wheel-input"));
    } else {
      await monitor.evaluate((handle) => handle.setPhase("touch-input"));
      inputEvents.push({ kind: "touch-start", injected: false });
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: start.x, y: start.y, id: 1 }],
        });
        for (let step = 1; step <= 8; step += 1) {
          inputEvents.push({ kind: "touch-move", injected: false, step, deltaY: -18 });
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x: start.x, y: start.y - step * 18, id: 1 }],
          });
          await waitTouchStep();
        }
        inputEvents.push({ kind: "touch-end", injected: false });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await monitor.evaluate((handle) => handle.setPhase("after-touch-release"));
      } finally {
        await cdp.detach();
      }
    }
    const frames = await monitor.evaluate(async (handle) => {
      let stable = 0;
      // The collector already reads layout and styles on every frame. A second
      // pass in the same frame can delay the next compositor sample.
      let previous = handle.frames.at(-1)!.top;
      const deadline = Date.now() + 3000;
      while (stable < 12 && Date.now() < deadline) {
        await new Promise(requestAnimationFrame);
        const top = handle.frames.at(-1)!.top;
        stable = top === previous ? stable + 1 : 0;
        previous = top;
      }
      handle.setPhase("settled");
      return handle.stop();
    });
    const inputEndPhase = input === "wheel" ? "after-wheel-input" : "after-touch-release";
    const settledTop = frames.at(-1)!.top;
    for (const frame of frames) {
      expect(frame.top).toBeGreaterThanOrEqual(-0.5);
      expect(frame.top).toBeLessThanOrEqual(start.state.maxTop + 0.5);
      expect(frame.left).toBe(start.state.left);
      expect(frame.window).toEqual(start.state.window);
      expect(Math.abs(frame.cardSize[0] - start.state.cardSize[0])).toBeLessThan(0.05);
      expect(Math.abs(frame.cardSize[1] - start.state.cardSize[1])).toBeLessThan(0.05);
      expect(
        Math.hypot(frame.card[0] - start.state.card[0], frame.card[1] - start.state.card[1]),
      ).toBeLessThan(0.05);
      expect(frame.selected).toEqual(start.state.selected);
      expect(frame.translates).toEqual(start.state.translates);
      for (let index = 0; index < start.state.ancestors.length; index += 1) {
        const baselineEntry = start.state.ancestors[index]!;
        const current = frame.ancestors[index];
        expect(current?.[0]).toBe(baselineEntry[0]);
        expect(current?.[1]).toBe(baselineEntry[1]);
        if (baselineEntry[0] !== "panel") expect(current?.[2]).toBe(baselineEntry[2]);
      }
    }
    expect(settledTop - start.state.top).toBeGreaterThan(40);
    let inertia: ReturnType<typeof validateCompactInertia<CompactFrame>>;
    try {
      inertia = validateCompactInertia(frames, input, inputEndPhase, settledTop);
    } catch (error) {
      await saveEvidence(testInfo, `r4-${label}-${input}-inertia-failure`, {
        label,
        input,
        stableFrameSampling: true,
        framePacedTouch,
        frames,
        error: error instanceof Error ? error.message : String(error),
      });
      await capture(page, testInfo, `r4-${label}-${input}-inertia-failure`);
      throw error;
    }
    const inputEndFrameIndex = inertia.inputEndFrameIndex;
    const inputEndTop = inertia.inputEndTop;
    const postFrames = inertia.postFrames;
    const postDeltas = inertia.postDeltas;
    expect(postFrames.length).toBeGreaterThanOrEqual(12);
    expect(postFrames.slice(-12).every((frame) => Math.abs(frame.top - settledTop) < 0.5)).toBe(
      true,
    );
    let decayMonotonic: boolean;
    if (input === "wheel") {
      expect(stepResponses.every((response) => response.panelDelta >= -0.5)).toBe(true);
      expect(stepResponses.some((response) => response.panelDelta > 0)).toBe(true);
      decayMonotonic = stepResponses.every(
        (response, index) =>
          index === 0 || response.panelDelta <= stepResponses[index - 1]!.panelDelta + 0.5,
      );
    } else {
      expect(postDeltas.every((delta) => delta >= -0.5)).toBe(true);
      expect(postDeltas.some((delta) => delta > 0.5)).toBe(true);
      const blockMax = inertia.blockMax!;
      decayMonotonic = blockMax.every(
        (value, index) => index === 0 || value <= blockMax[index - 1]! + 1,
      );
    }
    expect(decayMonotonic, JSON.stringify(postDeltas)).toBe(true);
    const assertions = {
      hitBlank: true,
      injectedTail: input === "wheel",
      browserObservedPostRelease: input === "touch",
      inputEndPhase,
      inputEndFrameIndex,
      inputEndTop,
      settledTop,
      panelDelta: settledTop - start.state.top,
      decayMonotonic,
      settledStable: true,
      boundaryClamped: true,
      cardRelativeToCanvasStable: true,
      cardStyleStable: true,
      ancestorsStable: true,
      outerWindowStable: true,
      selectedUnchanged: true,
      reorderTranslateUnchanged: true,
      panelScrollOnly: true,
      noGestureResidual: true,
      stableFrameSampling: true,
      framePacedTouch,
    };
    const evidence = {
      label,
      input,
      x: start.x,
      y: start.y,
      hit: start.hit,
      start: start.state,
      injectedDeltas: input === "wheel" ? injectedDeltas : null,
      inputEvents,
      stepResponses,
      inputEndFrameIndex,
      inputEndTime: inertia.inputEndTime,
      inputEndTop,
      settledTop,
      postReleaseDeltas: input === "touch" ? postDeltas : null,
      postReleaseTimeDeltas: input === "touch" ? inertia.timeDeltas : null,
      postReleaseBlockDurations: input === "touch" ? inertia.blockDurations : null,
      postReleaseBlockDisplacements: input === "touch" ? inertia.blockDisplacements : null,
      postReleaseBlockMax: input === "touch" ? inertia.blockMax : null,
      maxFrameGapMs: inertia.maxFrameGapMs,
      stableFrameSampling: true,
      framePacedTouch,
      frames,
      assertions,
    };
    await saveEvidence(testInfo, `r4-${label}-${input}-inertia`, evidence);
    await capture(page, testInfo, `r4-${label}-${input}-settled`);
    return evidence;
  } finally {
    await monitor.evaluate((handle) => handle.dispose());
    await monitor.dispose();
  }
}

async function exercisePreFitCompactInput(
  page: Page,
  testInfo: TestInfo,
  input: CompactInput,
  widePan: unknown,
  narrowBeforePositioning: CompactPanelState,
  positioning: unknown,
) {
  const canvas = page.getByTestId("workflow-canvas");
  const narrowBeforeFirstInput = await measureCompactPanelState(page);
  expect(narrowBeforeFirstInput.panelFound).toBe(true);
  expect(narrowBeforeFirstInput.scrollable).toBe(true);
  expect(narrowBeforeFirstInput.panelTop).not.toBeNull();
  expect(narrowBeforeFirstInput.panelMaxTop).not.toBeNull();
  expect(
    (narrowBeforeFirstInput.panelMaxTop ?? 0) - (narrowBeforeFirstInput.panelTop ?? 0),
  ).toBeGreaterThan(60);
  expect(
    Math.hypot(
      narrowBeforeFirstInput.cardRelative[0] - narrowBeforePositioning.cardRelative[0],
      narrowBeforeFirstInput.cardRelative[1] - narrowBeforePositioning.cardRelative[1],
    ),
  ).toBeLessThan(0.05);
  expect(
    Math.abs(narrowBeforeFirstInput.cardSize[0] - narrowBeforePositioning.cardSize[0]),
  ).toBeLessThan(0.05);
  expect(
    Math.abs(narrowBeforeFirstInput.cardSize[1] - narrowBeforePositioning.cardSize[1]),
  ).toBeLessThan(0.05);
  expect(Math.abs(narrowBeforeFirstInput.scale - narrowBeforePositioning.scale)).toBeLessThan(
    0.0001,
  );
  expect(narrowBeforeFirstInput.ids).toEqual(narrowBeforePositioning.ids);
  for (const [index, offset] of narrowBeforeFirstInput.offsets.entries()) {
    const base = narrowBeforePositioning.offsets[index]!;
    expect(offset.id).toBe(base.id);
    expect(Math.abs(offset.x - base.x)).toBeLessThan(0.05);
    expect(Math.abs(offset.y - base.y)).toBeLessThan(0.05);
    expect(Math.abs(offset.width - base.width)).toBeLessThan(0.05);
    expect(Math.abs(offset.height - base.height)).toBeLessThan(0.05);
  }
  expect(narrowBeforeFirstInput.window).toEqual(narrowBeforePositioning.window);
  expect(narrowBeforeFirstInput.selected).toEqual(narrowBeforePositioning.selected);
  expect(narrowBeforeFirstInput.translates).toEqual(narrowBeforePositioning.translates);
  for (let index = 0; index < narrowBeforeFirstInput.ancestors.length; index += 1) {
    const before = narrowBeforePositioning.ancestors[index]!;
    const after = narrowBeforeFirstInput.ancestors[index]!;
    expect(after[0]).toBe(before[0]);
    if (before[0] !== "panel") expect(after).toEqual(before);
  }
  await capture(page, testInfo, `r6-prefit-${input}-before`);
  const monitor = await canvas.evaluateHandle((element) => {
    const el = element as HTMLElement;
    const ancestors: HTMLElement[] = [];
    for (let parent = el.parentElement; parent; parent = parent.parentElement)
      ancestors.push(parent);
    const panel = ancestors.find((parent) => {
      const overflow = getComputedStyle(parent).overflowY;
      return (
        ["auto", "scroll"].includes(overflow) && parent.scrollHeight > parent.clientHeight + 10
      );
    });
    if (!panel) throw new Error("The workflow panel has no scrollable ancestor");
    const reference = el.querySelector<HTMLElement>('[id^="workflow-card:"]');
    if (!reference) throw new Error("The narrowed canvas has no reference card");
    const blocked =
      '[id^="workflow-card:"], [id^="workflow-branch:"], button, [role="button"], input, textarea, select, [role="slider"]';
    const view = el.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const blockedRects = [...el.querySelectorAll<HTMLElement>(blocked)].map((node) =>
      node.getBoundingClientRect(),
    );
    let chosen: { x: number; y: number; clearance: number } | undefined;
    for (let ix = 1; ix <= 19; ix += 1)
      for (let iy = 1; iy <= 19; iy += 1) {
        const point = {
          x: view.left + (view.width * ix) / 20,
          y: view.top + (view.height * iy) / 20,
        };
        const visible =
          point.x >= Math.max(4, view.left + 4, panelRect.left + 4) &&
          point.x <= Math.min(window.innerWidth - 4, view.right - 4, panelRect.right - 4) &&
          point.y >= Math.max(4, view.top + 4, panelRect.top + 4) &&
          point.y <= Math.min(window.innerHeight - 4, view.bottom - 4, panelRect.bottom - 4);
        if (!visible) continue;
        const target = document.elementFromPoint(point.x, point.y);
        if (!target || !el.contains(target) || target.closest(blocked) || !panel.contains(target))
          continue;
        const clearance = Math.min(
          ...blockedRects.map((rect) =>
            Math.hypot(
              Math.max(rect.left - point.x, 0, point.x - rect.right),
              Math.max(rect.top - point.y, 0, point.y - rect.bottom),
            ),
          ),
        );
        if (!chosen || clearance > chosen.clearance) chosen = { ...point, clearance };
      }
    if (!chosen || chosen.clearance < 12)
      throw new Error("The first narrow gesture missed the canvas background");
    const x = chosen.x;
    const y = chosen.y;
    const target = document.elementFromPoint(x, y);
    let phase = "idle";
    const sample = (): CompactFrame => {
      const surface = el.getBoundingClientRect();
      const cardRect = reference.getBoundingClientRect();
      const cards = [...el.querySelectorAll<HTMLElement>('[id^="workflow-card:"]')];
      return {
        phase,
        time: performance.now(),
        top: panel.scrollTop,
        left: panel.scrollLeft,
        maxTop: panel.scrollHeight - panel.clientHeight,
        card: [cardRect.x - surface.x, cardRect.y - surface.y],
        cardSize: [cardRect.width, cardRect.height],
        canvas: [surface.x, surface.y, surface.width, surface.height],
        ancestors: ancestors
          .filter((parent) => parent !== document.scrollingElement)
          .map((parent) => [
            parent === panel ? "panel" : (parent.getAttribute("data-testid") ?? parent.tagName),
            parent.scrollLeft,
            parent.scrollTop,
          ]),
        window: [window.scrollX, window.scrollY],
        selected: cards
          .filter((card) => card.getAttribute("aria-selected") === "true")
          .map((card) => card.id.slice("workflow-card:".length)),
        translates: cards.map((card) => [
          card.id.slice("workflow-card:".length),
          getComputedStyle(card).translate,
        ]),
      };
    };
    const frames = [sample()];
    let running = true;
    const tick = () => {
      if (!running) return;
      frames.push(sample());
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return {
      x,
      y,
      hit: {
        inside: Boolean(target && el.contains(target)),
        blank: Boolean(target && el.contains(target) && !target.closest(blocked)),
        tag: target?.tagName ?? null,
      },
      start: frames[0]!,
      frames,
      read: () => sample(),
      setPhase: (value: string) => {
        phase = value;
      },
      stop: () => {
        running = false;
        return frames;
      },
      dispose: () => {
        running = false;
      },
    };
  });
  try {
    const start = await monitor.evaluate((handle) => ({
      x: handle.x,
      y: handle.y,
      hit: handle.hit,
      state: handle.start,
    }));
    expect(start.hit.inside).toBe(true);
    expect(start.hit.blank).toBe(true);
    const inputEvents: { kind: string; injected: boolean; deltaY?: number; step?: number }[] = [];
    if (input === "wheel") {
      await monitor.evaluate((handle) => handle.setPhase("pre-fit-wheel-input"));
      inputEvents.push({ kind: "wheel", injected: false, deltaY: 144 });
      await page.mouse.move(start.x, start.y);
      await page.mouse.wheel(0, 144);
      await monitor.evaluate((handle) => handle.setPhase("after-pre-fit-wheel-input"));
    } else {
      await monitor.evaluate((handle) => handle.setPhase("pre-fit-touch-input"));
      inputEvents.push({ kind: "touch-start", injected: false });
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: start.x, y: start.y, id: 1 }],
        });
        for (let step = 1; step <= 8; step += 1) {
          inputEvents.push({ kind: "touch-move", injected: false, step, deltaY: -18 });
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x: start.x, y: start.y - step * 18, id: 1 }],
          });
          await page.waitForTimeout(8);
        }
        inputEvents.push({ kind: "touch-end", injected: false });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await monitor.evaluate((handle) => handle.setPhase("after-pre-fit-touch-release"));
      } finally {
        await cdp.detach();
      }
    }
    const frames = await monitor.evaluate(async (handle) => {
      let stable = 0;
      let previous = handle.read().top;
      const deadline = Date.now() + 3000;
      while (stable < 12 && Date.now() < deadline) {
        await new Promise(requestAnimationFrame);
        const top = handle.read().top;
        stable = top === previous ? stable + 1 : 0;
        previous = top;
      }
      handle.setPhase("pre-fit-settled");
      return handle.stop();
    });
    const inputEndPhase =
      input === "wheel" ? "after-pre-fit-wheel-input" : "after-pre-fit-touch-release";
    const inputEndFrameIndex = frames.findIndex((frame) => frame.phase === inputEndPhase);
    expect(inputEndFrameIndex).toBeGreaterThanOrEqual(0);
    const inputEndTop = frames[inputEndFrameIndex]!.top;
    const settledTop = frames.at(-1)!.top;
    for (const frame of frames) {
      expect(frame.top).toBeGreaterThanOrEqual(start.state.top - 0.5);
      expect(frame.top).toBeLessThanOrEqual(start.state.maxTop + 0.5);
      expect(frame.left).toBe(start.state.left);
      expect(frame.window).toEqual(start.state.window);
      expect(Math.abs(frame.cardSize[0] - start.state.cardSize[0])).toBeLessThan(0.05);
      expect(Math.abs(frame.cardSize[1] - start.state.cardSize[1])).toBeLessThan(0.05);
      expect(
        Math.hypot(frame.card[0] - start.state.card[0], frame.card[1] - start.state.card[1]),
      ).toBeLessThan(0.05);
      expect(frame.selected).toEqual(start.state.selected);
      expect(frame.translates).toEqual(start.state.translates);
      for (let index = 0; index < start.state.ancestors.length; index += 1) {
        const baselineEntry = start.state.ancestors[index]!;
        const current = frame.ancestors[index];
        expect(current?.[0]).toBe(baselineEntry[0]);
        expect(current?.[1]).toBe(baselineEntry[1]);
        if (baselineEntry[0] !== "panel") expect(current?.[2]).toBe(baselineEntry[2]);
      }
    }
    expect(settledTop - start.state.top).toBeGreaterThan(40);
    expect(frames.length).toBeGreaterThan(12);
    expect(frames.slice(-12).every((frame) => Math.abs(frame.top - settledTop) < 0.5)).toBe(true);
    expect(start.state.selected).toEqual([]);
    expect(start.state.translates.every(([, translate]) => translate === "none")).toBe(true);
    expect(start.state.maxTop - start.state.top).toBeGreaterThan(60);
    const assertions = {
      hitBlankBeforeFit: true,
      hitBlank: true,
      panelHadScrollRoom: true,
      widePanReached: true,
      noFitBeforeFirstInput: true,
      noRemountOrStateClear: true,
      cardRelativeToCanvasStable: true,
      cardStyleAndScaleStable: true,
      ancestorsStable: true,
      outerWindowStable: true,
      selectedUnchanged: true,
      reorderTranslateUnchanged: true,
      panelScrollOnly: true,
      noGestureResidual: true,
      noOldViewportOffsetDrift: true,
      inputEndPhase,
      inputEndFrameIndex,
      inputEndTop,
      settledTop,
      panelDelta: settledTop - start.state.top,
    };
    const evidence = {
      input,
      widePan,
      narrowBeforePositioning,
      positioning,
      narrowBeforeFirstInput,
      x: start.x,
      y: start.y,
      hit: start.hit,
      start: start.state,
      inputEvents,
      inputEndFrameIndex,
      inputEndTop,
      settledTop,
      frames,
      assertions,
    };
    await saveEvidence(testInfo, `r6-prefit-${input}`, evidence);
    await capture(page, testInfo, `r6-prefit-${input}-settled`);
    return evidence;
  } finally {
    await monitor.evaluate((handle) => handle.dispose());
    await monitor.dispose();
  }
}

test.describe("R8 targeted actual app acceptance", () => {
  test("targeted actual app canvas zoom anchors, control isolation and raw pan/compact frames", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await withOrchestrationPanel(page, async ({ repoPath }) => {
      await writeFile(
        path.join(repoPath, "zoom.py"),
        workflowSource({
          version: 1,
          nodes: [
            {
              kind: "user-input",
              id: "seed",
              label: "Seed step",
              question: "Seed?",
              output: "seed.txt",
            },
            {
              kind: "condition",
              id: "check",
              label: "Check answer",
              condition: { file: "seed.txt", equals: "x" },
              whenTrue: [
                {
                  kind: "user-input",
                  id: "yes",
                  label: "Yes branch",
                  question: "Yes?",
                  output: "yes.txt",
                },
              ],
              otherwise: [],
            },
          ],
        }),
      );
      await runCommand(page, "Open workflow");
      await page.getByRole("button", { name: "Workflow files" }).click();
      await page.getByRole("button", { name: "zoom.py" }).click();
      await page.getByRole("button", { name: "Expand workflow graph" }).click();
      const fit = page.getByRole("button", { name: "Fit", exact: true });
      const canvas = page.getByTestId("workflow-canvas");
      await fit.click();
      await canvas.scrollIntoViewIfNeeded();
      const box = (await canvas.boundingBox())!;
      const focus = {
        x: box.x + Math.max(40, box.width * 0.2),
        y: box.y + Math.max(70, box.height * 0.28),
      };
      const read = (point: { x: number; y: number }) =>
        canvas.evaluate((element, coords) => {
          const cards = [...element.querySelectorAll<HTMLElement>('[id^="workflow-card:"]')];
          const rects = cards.map((card) => {
            const r = card.getBoundingClientRect();
            return {
              id: card.id.slice("workflow-card:".length),
              x: r.x,
              y: r.y,
              width: r.width,
              height: r.height,
            };
          });
          const first = rects[0];
          if (!first) throw new Error("No workflow card");
          const scale = first.width / 284;
          const ancestors: { left: number; top: number }[] = [];
          for (let parent = element.parentElement; parent; parent = parent.parentElement)
            ancestors.push({ left: parent.scrollLeft, top: parent.scrollTop });
          const hit = document.elementFromPoint(coords.x, coords.y);
          const view = element.getBoundingClientRect();
          const canvasCard = rects.map((r) => ({ id: r.id, x: r.x - view.x, y: r.y - view.y }));
          return {
            scale,
            coords,
            worldPoint: { x: (coords.x - first.x) / scale, y: (coords.y - first.y) / scale },
            canvasCard,
            offsets: rects.map((r) => ({
              id: r.id,
              x: (r.x - first.x) / scale,
              y: (r.y - first.y) / scale,
              width: r.width / scale,
              height: r.height / scale,
            })),
            ids: rects.map((r) => r.id),
            ancestors,
            window: [window.scrollX, window.scrollY],
            hit: {
              inside: Boolean(hit && element.contains(hit)),
              blank: Boolean(
                hit &&
                element.contains(hit) &&
                !hit.closest('[id^="workflow-card:"], [id^="workflow-branch:"]'),
              ),
              tag: hit?.tagName ?? null,
              label: (hit as HTMLElement | null)?.getAttribute("aria-label") ?? null,
            },
          };
        }, point);

      const closeOffsets = (
        left: Awaited<ReturnType<typeof read>>["offsets"],
        right: Awaited<ReturnType<typeof read>>["offsets"],
      ) => {
        expect(left.map((item) => item.id)).toEqual(right.map((item) => item.id));
        for (const [index, item] of left.entries()) {
          const target = right[index]!;
          expect(Math.abs(item.x - target.x)).toBeLessThan(0.05);
          expect(Math.abs(item.y - target.y)).toBeLessThan(0.05);
          expect(Math.abs(item.width - target.width)).toBeLessThan(0.05);
          expect(Math.abs(item.height - target.height)).toBeLessThan(0.05);
        }
      };
      const closeCanvasCards = (
        left: Awaited<ReturnType<typeof read>>["canvasCard"],
        right: Awaited<ReturnType<typeof read>>["canvasCard"],
      ) => {
        expect(left.map((item) => item.id)).toEqual(right.map((item) => item.id));
        for (const [index, item] of left.entries()) {
          expect(Math.abs(item.x - right[index]!.x)).toBeLessThan(0.05);
          expect(Math.abs(item.y - right[index]!.y)).toBeLessThan(0.05);
        }
      };
      const cdp = await page.context().newCDPSession(page);
      const beforeWheel = await read(focus);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: focus.x,
        y: focus.y,
        deltaX: 0,
        deltaY: -160,
        modifiers: 2,
      });
      await expect.poll(async () => (await read(focus)).scale).toBeGreaterThan(beforeWheel.scale);
      const afterWheel = await read(focus);
      expect(
        Math.hypot(
          afterWheel.worldPoint.x - beforeWheel.worldPoint.x,
          afterWheel.worldPoint.y - beforeWheel.worldPoint.y,
        ),
      ).toBeLessThan(2);
      expect(afterWheel.ids).toEqual(beforeWheel.ids);
      closeOffsets(afterWheel.offsets, beforeWheel.offsets);
      expect(afterWheel.ancestors).toEqual(beforeWheel.ancestors);
      expect(afterWheel.window).toEqual(beforeWheel.window);

      await fit.click();
      const beforePinch = await read(focus);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [
          { x: focus.x - 20, y: focus.y, id: 1 },
          { x: focus.x + 20, y: focus.y, id: 2 },
        ],
      });
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [
          { x: focus.x - 28, y: focus.y, id: 1 },
          { x: focus.x + 28, y: focus.y, id: 2 },
        ],
      });
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [
          { x: focus.x - 42, y: focus.y, id: 1 },
          { x: focus.x + 42, y: focus.y, id: 2 },
        ],
      });
      await expect.poll(async () => (await read(focus)).scale).toBeGreaterThan(beforePinch.scale);
      const afterPinch = await read(focus);
      expect(
        Math.hypot(
          afterPinch.worldPoint.x - beforePinch.worldPoint.x,
          afterPinch.worldPoint.y - beforePinch.worldPoint.y,
        ),
      ).toBeLessThan(2);
      expect(afterPinch.ids).toEqual(beforePinch.ids);
      closeOffsets(afterPinch.offsets, beforePinch.offsets);
      expect(afterPinch.ancestors).toEqual(beforePinch.ancestors);
      expect(afterPinch.window).toEqual(beforePinch.window);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });

      await fit.click();
      const zoomIn = page.getByRole("button", { name: "Zoom in", exact: true });
      const zoomBox = (await zoomIn.boundingBox())!;
      const controlPoint = { x: zoomBox.x + zoomBox.width / 2, y: zoomBox.y + zoomBox.height / 2 };
      const controlHit = await page.evaluate((point) => {
        const hit = document.elementFromPoint(point.x, point.y);
        const button = hit?.closest("button");
        return {
          tag: hit?.tagName ?? null,
          label: button?.getAttribute("aria-label") ?? null,
          text: button?.textContent?.trim() ?? null,
        };
      }, controlPoint);
      expect(controlHit.label).toBe("Zoom in");
      const beforeControl = await read(focus);
      await zoomIn.click();
      const afterClick = await read(focus);
      expect(afterClick.scale).toBeGreaterThan(beforeControl.scale);
      closeOffsets(afterClick.offsets, beforeControl.offsets);
      expect(afterClick.ancestors).toEqual(beforeControl.ancestors);
      expect(afterClick.window).toEqual(beforeControl.window);
      await page.mouse.move(controlPoint.x, controlPoint.y);
      await page.mouse.down();
      await page.mouse.move(controlPoint.x + 60, controlPoint.y + 40, { steps: 6 });
      await page.mouse.up();
      const afterControl = await read(focus);
      expect(afterControl.scale).toBe(afterClick.scale);
      expect(afterControl.ids).toEqual(afterClick.ids);
      closeOffsets(afterControl.offsets, afterClick.offsets);
      closeCanvasCards(afterControl.canvasCard, afterClick.canvasCard);
      expect(
        Math.hypot(
          afterControl.worldPoint.x - afterClick.worldPoint.x,
          afterControl.worldPoint.y - afterClick.worldPoint.y,
        ),
      ).toBeLessThan(2);
      expect(afterControl.ancestors).toEqual(afterClick.ancestors);
      expect(afterControl.window).toEqual(afterClick.window);

      await fit.click();
      const blank = { x: box.x + 30, y: box.y + Math.max(60, box.height * 0.25) };
      const hit = await read(blank);
      const panFrames = await canvas.evaluateHandle((element, point) => {
        const snap = () => {
          const cards = [...element.querySelectorAll<HTMLElement>('[id^="workflow-card:"]')];
          const card = cards[0]!;
          const view = element.getBoundingClientRect();
          const rect = card.getBoundingClientRect();
          const ancestors: [number, number][] = [];
          for (let parent = element.parentElement; parent; parent = parent.parentElement)
            ancestors.push([parent.scrollLeft, parent.scrollTop]);
          return {
            card: [rect.x - view.x, rect.y - view.y],
            ancestors,
            window: [window.scrollX, window.scrollY],
            hit: (() => {
              const target = document.elementFromPoint(point.x, point.y);
              return {
                inside: Boolean(target && element.contains(target)),
                blank: Boolean(
                  target &&
                  element.contains(target) &&
                  !target.closest('[id^="workflow-card:"], [id^="workflow-branch:"]'),
                ),
                tag: target?.tagName ?? null,
              };
            })(),
          };
        };
        const frames = [snap()];
        let running = true;
        const tick = () => {
          if (!running) return;
          frames.push(snap());
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        return {
          point,
          frames,
          stop: () => {
            running = false;
            return frames;
          },
        };
      }, blank);
      await page.mouse.move(blank.x, blank.y);
      await page.mouse.wheel(0, 140);
      await page.waitForTimeout(350);
      const pan = await panFrames.evaluate((handle) => ({
        point: handle.point,
        frames: handle.stop(),
      }));
      await panFrames.dispose();
      expect(hit.hit.blank).toBe(true);
      expect(pan.frames.length).toBeGreaterThan(2);
      const first = pan.frames[0]!;
      for (const frame of pan.frames) {
        expect(frame.ancestors).toEqual(first.ancestors);
        expect(frame.window).toEqual(first.window);
      }
      const settled = pan.frames.at(-1)!;
      expect(settled.card[1]).toBeLessThan(first.card[1] - 20);
      await saveEvidence(testInfo, "r8-zoom-pan-evidence", {
        focus,
        hit: beforeWheel.hit,
        beforeWheel,
        afterWheel,
        beforePinch,
        afterPinch,
        control: {
          hit: controlHit,
          before: beforeControl,
          afterClick,
          after: afterControl,
          point: controlPoint,
        },
        pan: { blank, hit: hit.hit, frames: pan.frames },
      });
      await capture(page, testInfo, "r8-zoom-anchor");
    });
  });

  test("targeted actual app touch control tap and drag isolation", async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await withOrchestrationPanel(page, async ({ repoPath }) => {
      await writeFile(
        path.join(repoPath, "touch-control.py"),
        workflowSource({
          version: 1,
          nodes: [
            {
              kind: "user-input",
              id: "seed",
              label: "Seed step",
              question: "Seed?",
              output: "seed.txt",
            },
            {
              kind: "condition",
              id: "check",
              label: "Check answer",
              condition: { file: "seed.txt", equals: "x" },
              whenTrue: [
                {
                  kind: "user-input",
                  id: "yes",
                  label: "Yes branch",
                  question: "Yes?",
                  output: "yes.txt",
                },
              ],
              otherwise: [],
            },
          ],
        }),
      );
      await runCommand(page, "Open workflow");
      await page.getByRole("button", { name: "Workflow files" }).click();
      await page.getByRole("button", { name: "touch-control.py" }).click();
      await page.getByRole("button", { name: "Expand workflow graph" }).click();
      const fit = page.getByRole("button", { name: "Fit", exact: true });
      const canvas = page.getByTestId("workflow-canvas");
      await fit.click();
      await canvas.scrollIntoViewIfNeeded();
      const box = (await canvas.boundingBox())!;
      const focus = {
        x: box.x + Math.max(40, box.width * 0.2),
        y: box.y + Math.max(70, box.height * 0.28),
      };
      const read = (point: { x: number; y: number }) =>
        canvas.evaluate((element, coords) => {
          const cards = [...element.querySelectorAll<HTMLElement>('[id^="workflow-card:"]')];
          const rects = cards.map((card) => {
            const r = card.getBoundingClientRect();
            return {
              id: card.id.slice("workflow-card:".length),
              x: r.x,
              y: r.y,
              width: r.width,
              height: r.height,
            };
          });
          const first = rects[0];
          if (!first) throw new Error("No workflow card");
          const scale = first.width / 284;
          const ancestors: { left: number; top: number }[] = [];
          for (let parent = element.parentElement; parent; parent = parent.parentElement)
            ancestors.push({ left: parent.scrollLeft, top: parent.scrollTop });
          const view = element.getBoundingClientRect();
          const hit = document.elementFromPoint(coords.x, coords.y);
          return {
            scale,
            coords,
            worldPoint: { x: (coords.x - first.x) / scale, y: (coords.y - first.y) / scale },
            canvasCard: rects.map((r) => ({ id: r.id, x: r.x - view.x, y: r.y - view.y })),
            offsets: rects.map((r) => ({
              id: r.id,
              x: (r.x - first.x) / scale,
              y: (r.y - first.y) / scale,
              width: r.width / scale,
              height: r.height / scale,
            })),
            ids: rects.map((r) => r.id),
            ancestors,
            window: [window.scrollX, window.scrollY],
            hit: {
              inside: Boolean(hit && element.contains(hit)),
              blank: Boolean(
                hit &&
                element.contains(hit) &&
                !hit.closest('[id^="workflow-card:"], [id^="workflow-branch:"]'),
              ),
              tag: hit?.tagName ?? null,
              label: (hit as HTMLElement | null)?.getAttribute("aria-label") ?? null,
            },
          };
        }, point);
      const closeOffsets = (
        left: Awaited<ReturnType<typeof read>>["offsets"],
        right: Awaited<ReturnType<typeof read>>["offsets"],
      ) => {
        expect(left.map((item) => item.id)).toEqual(right.map((item) => item.id));
        for (const [index, item] of left.entries()) {
          const target = right[index]!;
          expect(Math.abs(item.x - target.x)).toBeLessThan(0.05);
          expect(Math.abs(item.y - target.y)).toBeLessThan(0.05);
          expect(Math.abs(item.width - target.width)).toBeLessThan(0.05);
          expect(Math.abs(item.height - target.height)).toBeLessThan(0.05);
        }
      };
      const closeCanvasCards = (
        left: Awaited<ReturnType<typeof read>>["canvasCard"],
        right: Awaited<ReturnType<typeof read>>["canvasCard"],
      ) => {
        expect(left.map((item) => item.id)).toEqual(right.map((item) => item.id));
        for (const [index, item] of left.entries()) {
          expect(Math.abs(item.x - right[index]!.x)).toBeLessThan(0.05);
          expect(Math.abs(item.y - right[index]!.y)).toBeLessThan(0.05);
        }
      };
      const zoomIn = page.getByRole("button", { name: "Zoom in", exact: true });
      const locateControl = async () => {
        const rect = (await zoomIn.boundingBox())!;
        return {
          rect,
          point: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
        };
      };
      const hitAt = (point: { x: number; y: number }) =>
        page.evaluate((coords) => {
          const hit = document.elementFromPoint(coords.x, coords.y);
          const button = hit?.closest("button");
          return {
            point: coords,
            tag: hit?.tagName ?? null,
            label: button?.getAttribute("aria-label") ?? null,
            text: button?.textContent?.trim() ?? null,
            stack: document.elementsFromPoint(coords.x, coords.y).map((item) => ({
              tag: item.tagName,
              testId: item.getAttribute("data-testid"),
              label: item.closest("button")?.getAttribute("aria-label") ?? null,
            })),
          };
        }, point);
      const waitStable = async () => {
        let previous = JSON.stringify(await read(focus));
        let stable = 0;
        for (let attempt = 0; attempt < 90 && stable < 6; attempt += 1) {
          await page.waitForTimeout(16);
          const current = JSON.stringify(await read(focus));
          stable = current === previous ? stable + 1 : 0;
          previous = current;
        }
        return JSON.parse(previous) as Awaited<ReturnType<typeof read>>;
      };
      const cdp = await page.context().newCDPSession(page);
      try {
        const beforeTap = await read(focus);
        let target = await locateControl();
        const tapHit = await hitAt(target.point);
        expect(tapHit.label).toBe("Zoom in");
        const tapPoint = target.point;
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: tapPoint.x, y: tapPoint.y, id: 1 }],
        });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await expect.poll(async () => (await read(focus)).scale).toBeGreaterThan(beforeTap.scale);
        const baseline = await waitStable();
        expect(baseline.scale).toBeGreaterThan(beforeTap.scale);
        closeOffsets(baseline.offsets, beforeTap.offsets);
        expect(baseline.ancestors).toEqual(beforeTap.ancestors);
        expect(baseline.window).toEqual(beforeTap.window);
        await capture(page, testInfo, "r10-touch-control-baseline");

        target = await locateControl();
        const dragHit = await hitAt(target.point);
        expect(dragHit.label).toBe("Zoom in");
        const end = { x: focus.x, y: focus.y };
        const endHit = await hitAt(end);
        const trajectory = [{ step: 0, x: target.point.x, y: target.point.y }];
        await page.evaluate(() => {
          const records: unknown[] = [];
          (window as unknown as { __r10TouchEvents: unknown[] }).__r10TouchEvents = records;
          for (const type of [
            "pointerdown",
            "pointermove",
            "pointerup",
            "pointercancel",
            "gotpointercapture",
            "lostpointercapture",
            "touchstart",
            "touchmove",
            "touchend",
            "touchcancel",
          ]) {
            window.addEventListener(
              type,
              (event) => {
                const pointer = event as PointerEvent;
                const touchEvent = event as TouchEvent;
                const touch = touchEvent.touches?.[0] ?? touchEvent.changedTouches?.[0];
                const element = event.target as Element | null;
                const isPointer = event.type.startsWith("pointer");
                records.push({
                  type: event.type,
                  inputType: isPointer ? (pointer.pointerType ?? null) : "touch",
                  isTrusted: event.isTrusted,
                  pointerId: isPointer ? (pointer.pointerId ?? null) : (touch?.identifier ?? null),
                  targetTag: element?.tagName ?? null,
                  targetTestId: element?.getAttribute?.("data-testid") ?? null,
                  targetLabel: element?.closest?.("button")?.getAttribute("aria-label") ?? null,
                  x: isPointer ? pointer.clientX : (touch?.clientX ?? null),
                  y: isPointer ? pointer.clientY : (touch?.clientY ?? null),
                });
              },
              true,
            );
          }
        });
        const monitor = await canvas.evaluateHandle((element, point) => {
          const snap = () => {
            const cards = [...element.querySelectorAll<HTMLElement>('[id^="workflow-card:"]')];
            const rects = cards.map((card) => {
              const rect = card.getBoundingClientRect();
              return {
                id: card.id.slice("workflow-card:".length),
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
              };
            });
            const first = rects[0];
            if (!first) throw new Error("No workflow card");
            const scale = first.width / 284;
            const ancestors: { left: number; top: number }[] = [];
            for (let parent = element.parentElement; parent; parent = parent.parentElement)
              ancestors.push({ left: parent.scrollLeft, top: parent.scrollTop });
            const view = element.getBoundingClientRect();
            return {
              scale,
              worldPoint: {
                x: (point.x - first.x) / scale,
                y: (point.y - first.y) / scale,
              },
              canvasCard: rects.map((r) => ({ id: r.id, x: r.x - view.x, y: r.y - view.y })),
              offsets: rects.map((r) => ({
                id: r.id,
                x: (r.x - first.x) / scale,
                y: (r.y - first.y) / scale,
                width: r.width / scale,
                height: r.height / scale,
              })),
              ids: rects.map((r) => r.id),
              ancestors,
              window: [window.scrollX, window.scrollY],
            };
          };
          const frames = [snap()];
          let running = true;
          const tick = () => {
            if (!running) return;
            frames.push(snap());
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
          return {
            point,
            frames,
            stop: () => {
              running = false;
              return frames;
            },
          };
        }, focus);
        await page.waitForTimeout(30);
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: target.point.x, y: target.point.y, id: 1 }],
        });
        for (let step = 1; step <= 12; step += 1) {
          const x = target.point.x + ((end.x - target.point.x) * step) / 12;
          const y = target.point.y + ((end.y - target.point.y) * step) / 12;
          trajectory.push({ step, x, y });
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x, y, id: 1 }],
          });
          await page.waitForTimeout(10);
        }
        await page.waitForTimeout(80);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        const frames = await monitor.evaluate(async ({ frames: samples, stop }) => {
          const signature = (frame: (typeof samples)[number]) =>
            JSON.stringify([
              frame.scale,
              frame.worldPoint,
              frame.canvasCard,
              frame.offsets,
              frame.ids,
              frame.ancestors,
              frame.window,
            ]);
          let previous = signature(samples.at(-1)!);
          let stable = 0;
          const deadline = Date.now() + 3000;
          while (stable < 10 && Date.now() < deadline) {
            await new Promise(requestAnimationFrame);
            const current = signature(samples.at(-1)!);
            stable = current === previous ? stable + 1 : 0;
            previous = current;
          }
          stop();
          return samples;
        });
        await monitor.dispose();
        const events = await page.evaluate(
          () => (window as unknown as { __r10TouchEvents: unknown[] }).__r10TouchEvents,
        );
        expect(frames.length).toBeGreaterThan(2);
        for (const frame of frames) {
          expect(frame.scale).toBe(baseline.scale);
          expect(frame.ids).toEqual(baseline.ids);
          closeOffsets(frame.offsets, baseline.offsets);
          closeCanvasCards(frame.canvasCard, baseline.canvasCard);
          expect(
            Math.hypot(
              frame.worldPoint.x - baseline.worldPoint.x,
              frame.worldPoint.y - baseline.worldPoint.y,
            ),
          ).toBeLessThan(0.05);
          expect(frame.ancestors).toEqual(baseline.ancestors);
          expect(frame.window).toEqual(baseline.window);
        }
        const settled = frames.at(-1)!;
        expect(settled.scale).toBe(baseline.scale);
        expect(settled.ids).toEqual(baseline.ids);
        closeOffsets(settled.offsets, baseline.offsets);
        closeCanvasCards(settled.canvasCard, baseline.canvasCard);
        expect(
          Math.hypot(
            settled.worldPoint.x - baseline.worldPoint.x,
            settled.worldPoint.y - baseline.worldPoint.y,
          ),
        ).toBeLessThan(0.05);
        expect(settled.ancestors).toEqual(baseline.ancestors);
        expect(settled.window).toEqual(baseline.window);
        const touchEvents = events as {
          type: string;
          inputType: string | null;
          isTrusted: boolean;
          targetLabel: string | null;
          x: number | null;
          y: number | null;
        }[];
        expect(
          touchEvents.some(
            (event) =>
              event.type === "pointerdown" &&
              event.inputType === "touch" &&
              event.targetLabel === "Zoom in" &&
              event.isTrusted,
          ),
        ).toBe(true);
        expect(
          touchEvents.some((event) => event.type === "pointermove" && event.inputType === "touch"),
        ).toBe(true);
        expect(
          touchEvents.some(
            (event) =>
              (event.type === "pointerup" || event.type === "touchend") &&
              event.inputType === "touch",
          ),
        ).toBe(true);
        expect(touchEvents.some((event) => event.type === "touchstart")).toBe(true);
        expect(touchEvents.some((event) => event.type === "touchmove")).toBe(true);
        expect(touchEvents.some((event) => event.type === "touchend")).toBe(true);
        const browser = page.context().browser();
        await saveEvidence(testInfo, "r10-touch-control-drag-evidence", {
          focus,
          beforeTap,
          tapPoint,
          tapHit,
          baseline,
          dragPoint: target.point,
          dragHit,
          end,
          endHit,
          trajectory,
          events: touchEvents,
          frames,
          settled,
          browserContext: {
            browser: browser?.browserType().name() ?? null,
            version: browser?.version() ?? null,
            pages: page.context().pages().length,
            isolatedFixtureContext: true,
          },
        });
        await capture(page, testInfo, "r10-touch-control-settled");
      } finally {
        await cdp.detach();
      }
    });
  });

  test("targeted actual app wide blank single-finger touch pan", async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    await withOrchestrationPanel(page, async ({ repoPath }) => {
      await writeFile(
        path.join(repoPath, "touch-pan.py"),
        workflowSource({
          version: 1,
          nodes: [
            {
              kind: "user-input",
              id: "seed",
              label: "Seed step",
              question: "Seed?",
              output: "seed.txt",
            },
            {
              kind: "condition",
              id: "check",
              label: "Check answer",
              condition: { file: "seed.txt", equals: "x" },
              whenTrue: [
                {
                  kind: "user-input",
                  id: "yes",
                  label: "Yes branch",
                  question: "Yes?",
                  output: "yes.txt",
                },
              ],
              otherwise: [],
            },
          ],
        }),
      );
      expect(page.viewportSize()).toEqual(WIDE);
      await runCommand(page, "Open workflow");
      await page.getByRole("button", { name: "Workflow files" }).click();
      await page.getByRole("button", { name: "touch-pan.py" }).click();
      await page.getByRole("button", { name: "Expand workflow graph" }).click();
      const fit = page.getByRole("button", { name: "Fit", exact: true });
      const canvas = page.getByTestId("workflow-canvas");
      await fit.click();
      await canvas.scrollIntoViewIfNeeded();
      const chosen = await canvas.evaluate((element) => {
        const describe = (hit: Element | null, point: { x: number; y: number }) => ({
          point,
          tag: hit?.tagName ?? null,
          testId: hit?.getAttribute("data-testid") ?? null,
          inside: Boolean(hit && element.contains(hit)),
          blank: Boolean(
            hit &&
            element.contains(hit) &&
            !hit.closest(
              'button, [role="button"], [id^="workflow-card:"], [id^="workflow-branch:"], [aria-label*="拖动"], [data-testid*="drag"], [role="slider"], input, textarea, select',
            ),
          ),
          card: Boolean(hit?.closest('[id^="workflow-card:"]')),
          handle: Boolean(
            hit?.closest('[aria-label*="拖动"], [data-testid*="drag"], [role="slider"]'),
          ),
          control: Boolean(hit?.closest('button, [role="button"]')),
          stack: document
            .elementsFromPoint(point.x, point.y)
            .slice(0, 5)
            .map((item) => ({
              tag: item.tagName,
              testId: item.getAttribute("data-testid"),
              card: Boolean(item.closest('[id^="workflow-card:"]')),
              label: item.closest("button")?.getAttribute("aria-label") ?? null,
            })),
        });
        const bounds = element.getBoundingClientRect();
        const deltas = [
          { x: 90, y: 0 },
          { x: 0, y: 80 },
          { x: 90, y: 60 },
          { x: -90, y: 0 },
          { x: 0, y: -80 },
        ];
        const candidates: {
          point: { x: number; y: number };
          end: { x: number; y: number };
          delta: { x: number; y: number };
          hit: ReturnType<typeof describe>;
          endHit: ReturnType<typeof describe>;
        }[] = [];
        for (const delta of deltas) {
          for (let ix = 1; ix <= 8; ix += 1) {
            for (let iy = 1; iy <= 8; iy += 1) {
              const point = {
                x: bounds.left + (bounds.width * ix) / 10,
                y: bounds.top + (bounds.height * iy) / 10,
              };
              const hit = document.elementFromPoint(point.x, point.y);
              const start = describe(hit, point);
              if (!start.blank) continue;
              const end = { x: point.x + delta.x, y: point.y + delta.y };
              if (
                end.x < bounds.left + 4 ||
                end.x > bounds.right - 4 ||
                end.y < bounds.top + 4 ||
                end.y > bounds.bottom - 4 ||
                end.x < 4 ||
                end.y < 4 ||
                end.x > window.innerWidth - 4 ||
                end.y > window.innerHeight - 4
              )
                continue;
              const endHitElement = document.elementFromPoint(end.x, end.y);
              const endHit = describe(endHitElement, end);
              if (!endHit.inside) continue;
              candidates.push({ point, end, delta, hit: start, endHit });
            }
          }
        }
        const picked = candidates.find((item) => item.endHit.blank) ?? candidates[0];
        if (!picked) throw new Error("No blank pannable touch start point found");
        return picked;
      });
      expect(chosen.hit.blank).toBe(true);
      expect(chosen.hit.card).toBe(false);
      expect(chosen.hit.handle).toBe(false);
      expect(chosen.hit.control).toBe(false);
      expect(chosen.hit.inside).toBe(true);
      expect(Math.hypot(chosen.delta.x, chosen.delta.y)).toBeGreaterThan(40);
      expect(Number.isFinite(chosen.end.x)).toBe(true);
      interface Snapshot {
        phase: string | null;
        scale: number;
        canvas: number[];
        cardViewport: number[];
        canvasCard: { id: string; x: number; y: number }[];
        offsets: { id: string; x: number; y: number; width: number; height: number }[];
        ids: string[];
        ancestors: { testId: string; left: number; top: number }[];
        window: number[];
        selected: string[];
        translates: { id: string; translate: string }[];
      }

      await canvas.evaluate((element) => {
        const snap = () => {
          const cards = [...element.querySelectorAll<HTMLElement>('[id^="workflow-card:"]')];
          const rects = cards.map((card) => {
            const r = card.getBoundingClientRect();
            return {
              id: card.id.slice("workflow-card:".length),
              x: r.x,
              y: r.y,
              width: r.width,
              height: r.height,
            };
          });
          const first = rects[0];
          if (!first) throw new Error("No workflow card");
          const scale = first.width / 284;
          const view = element.getBoundingClientRect();
          const ancestors: { testId: string; left: number; top: number }[] = [];
          for (let parent = element.parentElement; parent; parent = parent.parentElement)
            ancestors.push({
              testId: parent.getAttribute("data-testid") ?? parent.tagName,
              left: parent.scrollLeft,
              top: parent.scrollTop,
            });
          return {
            phase: (window as unknown as { __r11Phase?: string | null }).__r11Phase ?? null,
            scale,
            canvas: [view.x, view.y, view.width, view.height],
            cardViewport: [first.x, first.y, first.width, first.height],
            canvasCard: rects.map((r) => ({ id: r.id, x: r.x - view.x, y: r.y - view.y })),
            offsets: rects.map((r) => ({
              id: r.id,
              x: (r.x - first.x) / scale,
              y: (r.y - first.y) / scale,
              width: r.width / scale,
              height: r.height / scale,
            })),
            ids: rects.map((r) => r.id),
            ancestors,
            window: [window.scrollX, window.scrollY],
            selected: cards
              .filter((card) => card.getAttribute("aria-selected") === "true")
              .map((card) => card.id.slice("workflow-card:".length)),
            translates: cards.map((card) => ({
              id: card.id.slice("workflow-card:".length),
              translate: getComputedStyle(card).translate,
            })),
          };
        };
        (window as unknown as { __r11Snap: () => Snapshot }).__r11Snap = snap;
      });
      const read = async () =>
        (await page.evaluate(() =>
          (window as unknown as { __r11Snap: () => unknown }).__r11Snap(),
        )) as Snapshot;
      const closeOffsets = (
        left: Snapshot["offsets"],
        right: Snapshot["offsets"],
        tolerance: number,
      ) => {
        expect(left.map((item) => item.id)).toEqual(right.map((item) => item.id));
        for (const [index, item] of left.entries()) {
          const target = right[index]!;
          expect(Math.abs(item.x - target.x)).toBeLessThan(tolerance);
          expect(Math.abs(item.y - target.y)).toBeLessThan(tolerance);
          expect(Math.abs(item.width - target.width)).toBeLessThan(tolerance);
          expect(Math.abs(item.height - target.height)).toBeLessThan(tolerance);
        }
      };
      const closeArrays = (left: number[], right: number[]) => {
        expect(left.length).toBe(right.length);
        for (let index = 0; index < left.length; index += 1)
          expect(Math.abs(left[index]! - right[index]!)).toBeLessThan(0.05);
      };
      const assertLayoutStable = (frame: Snapshot, baseline: Snapshot) => {
        expect(frame.scale).toBe(baseline.scale);
        expect(frame.ids).toEqual(baseline.ids);
        closeOffsets(frame.offsets, baseline.offsets, 0.05);
        closeArrays(frame.canvas, baseline.canvas);
        expect(frame.ancestors).toEqual(baseline.ancestors);
        expect(frame.window).toEqual(baseline.window);
        expect(frame.selected).toEqual(baseline.selected);
        expect(frame.translates).toEqual(baseline.translates);
      };
      const cardShift = (frame: Snapshot, baseline: Snapshot) => {
        expect(frame.canvasCard.map((item) => item.id)).toEqual(
          baseline.canvasCard.map((item) => item.id),
        );
        const shift = {
          x: frame.canvasCard[0]!.x - baseline.canvasCard[0]!.x,
          y: frame.canvasCard[0]!.y - baseline.canvasCard[0]!.y,
        };
        for (const [index, item] of frame.canvasCard.entries()) {
          const base = baseline.canvasCard[index]!;
          expect(Math.abs(item.x - base.x - shift.x)).toBeLessThan(0.05);
          expect(Math.abs(item.y - base.y - shift.y)).toBeLessThan(0.05);
        }
        return shift;
      };
      const touchEvents: {
        type: string;
        inputType: string | null;
        isTrusted: boolean;
        targetTag: string | null;
        targetTestId: string | null;
        targetLabel: string | null;
        insideCanvas: boolean;
        onCard: boolean;
        onHandle: boolean;
        onControl: boolean;
        x: number | null;
        y: number | null;
      }[] = [];
      await page.evaluate(() => {
        const records: unknown[] = [];
        (window as unknown as { __r11Events: unknown[] }).__r11Events = records;
        const canvasElement = document.querySelector('[data-testid="workflow-canvas"]');
        for (const type of [
          "pointerdown",
          "pointermove",
          "pointerup",
          "pointercancel",
          "gotpointercapture",
          "lostpointercapture",
          "touchstart",
          "touchmove",
          "touchend",
          "touchcancel",
        ]) {
          window.addEventListener(
            type,
            (event) => {
              const pointer = event as PointerEvent;
              const touchEvent = event as TouchEvent;
              const touch = touchEvent.touches?.[0] ?? touchEvent.changedTouches?.[0];
              const element = event.target as Element | null;
              const isPointer = event.type.startsWith("pointer");
              records.push({
                type: event.type,
                inputType: isPointer ? (pointer.pointerType ?? null) : "touch",
                isTrusted: event.isTrusted,
                targetTag: element?.tagName ?? null,
                targetTestId: element?.getAttribute?.("data-testid") ?? null,
                targetLabel: element?.closest?.("button")?.getAttribute("aria-label") ?? null,
                insideCanvas: Boolean(
                  canvasElement && element instanceof Node && canvasElement.contains(element),
                ),
                onCard: Boolean(element?.closest?.('[id^="workflow-card:"]')),
                onHandle: Boolean(
                  element?.closest?.(
                    '[aria-label*="拖动"], [data-testid*="drag"], [role="slider"]',
                  ),
                ),
                onControl: Boolean(element?.closest?.('button, [role="button"]')),
                x: isPointer ? pointer.clientX : (touch?.clientX ?? null),
                y: isPointer ? pointer.clientY : (touch?.clientY ?? null),
              });
            },
            true,
          );
        }
        const frames: unknown[] = [];
        const win = window as unknown as {
          __r11Frames: unknown[];
          __r11Stop: () => void;
          __r11Snap: () => unknown;
          __r11Phase: string | null;
        };
        win.__r11Phase = "baseline";
        win.__r11Frames = frames;
        frames.push(win.__r11Snap());
        let running = true;
        win.__r11Stop = () => {
          running = false;
        };
        const tick = () => {
          if (!running) return;
          frames.push(win.__r11Snap());
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      await page.waitForTimeout(50);
      const baseline = await read();
      expect(baseline.phase).toBe("baseline");
      const trajectory = [{ step: 0, x: chosen.point.x, y: chosen.point.y }];
      const cdp = await page.context().newCDPSession(page);
      let mid: Snapshot | undefined;
      let released: Snapshot | undefined;
      try {
        await page.evaluate(() => {
          (window as unknown as { __r11Phase: string }).__r11Phase = "move";
        });
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: chosen.point.x, y: chosen.point.y, id: 1 }],
        });
        for (let step = 1; step <= 10; step += 1) {
          const x = chosen.point.x + (chosen.delta.x * step) / 10;
          const y = chosen.point.y + (chosen.delta.y * step) / 10;
          trajectory.push({ step, x, y });
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x, y, id: 1 }],
          });
          await page.waitForTimeout(10);
          if (step === 5) {
            await page.waitForTimeout(25);
            mid = await read();
          }
        }
        await page.waitForTimeout(50);
        const moving = await read();
        expect(moving.phase).toBe("move");
        await page.evaluate(() => {
          (window as unknown as { __r11Phase: string }).__r11Phase = "release";
        });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await page.waitForTimeout(50);
        released = await read();
        expect(released.phase).toBe("release");
        const frames = (await page.evaluate(async () => {
          const win = window as unknown as {
            __r11Frames: Snapshot[];
            __r11Stop: () => void;
          };
          const signature = (frame: Snapshot) =>
            JSON.stringify([
              frame.canvasCard,
              frame.canvas,
              frame.scale,
              frame.offsets,
              frame.ids,
              frame.ancestors,
              frame.window,
              frame.selected,
              frame.translates,
            ]);
          let previous = signature(win.__r11Frames.at(-1)!);
          let stable = 0;
          const deadline = Date.now() + 3000;
          while (stable < 10 && Date.now() < deadline) {
            await new Promise(requestAnimationFrame);
            const current = signature(win.__r11Frames.at(-1)!);
            stable = current === previous ? stable + 1 : 0;
            previous = current;
          }
          win.__r11Stop();
          return win.__r11Frames;
        })) as Snapshot[];
        const events = (await page.evaluate(
          () => (window as unknown as { __r11Events: unknown[] }).__r11Events,
        )) as typeof touchEvents;
        touchEvents.push(...events);
        expect(events.length).toBeGreaterThan(0);
        expect(mid).toBeDefined();
        expect(released).toBeDefined();
        const settled = frames.at(-1)!;
        expect(settled.phase).toBe("release");
        const moveFrames = frames.filter((frame) => frame.phase === "move");
        const releaseFrames = frames.filter((frame) => frame.phase === "release");
        expect(moveFrames.length).toBeGreaterThan(0);
        expect(releaseFrames.length).toBeGreaterThan(0);
        const deltaLength = Math.hypot(chosen.delta.x, chosen.delta.y);
        const maxProgress = 1.02;
        for (const frame of frames) {
          assertLayoutStable(frame, baseline);
          const shift = cardShift(frame, baseline);
          const progress =
            (shift.x * chosen.delta.x + shift.y * chosen.delta.y) / (deltaLength * deltaLength);
          const perpendicular =
            Math.abs(shift.x * chosen.delta.y - shift.y * chosen.delta.x) / deltaLength;
          expect(progress).toBeGreaterThanOrEqual(-0.02);
          expect(progress).toBeLessThanOrEqual(maxProgress);
          expect(perpendicular).toBeLessThan(1);
          if (frame.phase === "baseline") expect(Math.hypot(shift.x, shift.y)).toBeLessThan(0.05);
        }
        for (const phaseFrame of [baseline, mid!, moving, released!, settled]) {
          assertLayoutStable(phaseFrame, baseline);
        }
        const midShift = cardShift(mid!, baseline);
        const midProgress =
          (midShift.x * chosen.delta.x + midShift.y * chosen.delta.y) / (deltaLength * deltaLength);
        expect(midProgress).toBeGreaterThan(0.05);
        expect(midProgress).toBeLessThan(0.95);
        const movingShift = cardShift(moving, baseline);
        expect(Math.abs(movingShift.x - chosen.delta.x)).toBeLessThan(1.5);
        expect(Math.abs(movingShift.y - chosen.delta.y)).toBeLessThan(1.5);
        const releaseShift = cardShift(released!, baseline);
        expect(Math.abs(releaseShift.x - chosen.delta.x)).toBeLessThan(1.5);
        expect(Math.abs(releaseShift.y - chosen.delta.y)).toBeLessThan(1.5);
        expect(Math.hypot(releaseShift.x, releaseShift.y)).toBeGreaterThan(40);
        const settledShift = cardShift(settled, baseline);
        expect(Math.abs(settledShift.x - releaseShift.x)).toBeLessThan(0.05);
        expect(Math.abs(settledShift.y - releaseShift.y)).toBeLessThan(0.05);
        const startPointer = events.find(
          (event) => event.type === "pointerdown" && event.inputType === "touch",
        );
        expect(startPointer).toBeDefined();
        expect(startPointer?.isTrusted).toBe(true);
        expect(startPointer?.insideCanvas).toBe(true);
        expect(startPointer?.onCard).toBe(false);
        expect(startPointer?.onHandle).toBe(false);
        expect(startPointer?.onControl).toBe(false);
        expect(
          events.some((event) => event.type === "pointermove" && event.inputType === "touch"),
        ).toBe(true);
        expect(
          events.some(
            (event) =>
              (event.type === "pointerup" || event.type === "touchend") &&
              event.inputType === "touch",
          ),
        ).toBe(true);
        expect(events.some((event) => event.type === "touchstart")).toBe(true);
        expect(events.some((event) => event.type === "touchmove")).toBe(true);
        expect(events.some((event) => event.type === "touchend")).toBe(true);
        await saveEvidence(testInfo, "r11-wide-touch-pan-evidence", {
          viewport: WIDE,
          hit: chosen.hit,
          endHit: chosen.endHit,
          start: chosen.point,
          end: chosen.end,
          delta: chosen.delta,
          trajectory,
          events: touchEvents,
          baseline,
          phases: { mid: mid!, moving, release: released!, settled },
          frames,
          assertions: {
            startBlankHit: chosen.hit.blank,
            notCard: !chosen.hit.card,
            notHandle: !chosen.hit.handle,
            notControl: !chosen.hit.control,
            touchInputTypeOnly: [...new Set(events.map((event) => event.inputType))],
            pointerDownTargetInsideCanvas: startPointer?.insideCanvas,
            pointerDownTargetNotCard: !startPointer?.onCard,
            pointerDownTargetNotHandle: !startPointer?.onHandle,
            pointerDownTargetNotControl: !startPointer?.onControl,
            midProgress,
            movingShift,
            releaseShift,
            settledShift,
            displacementNonZero: Math.hypot(releaseShift.x, releaseShift.y) > 40,
            canvasViewportStable: true,
            worldLayoutOffsetsStable: true,
            topologyStable: true,
            scaleStable: true,
            windowStable: true,
            allScrollAncestorsStable: true,
            selectedUnchanged: true,
            reorderTranslateUnchanged: true,
            framesCount: frames.length,
            moveFrames: moveFrames.length,
            releaseFrames: releaseFrames.length,
          },
        });
        await capture(page, testInfo, "r11-wide-touch-pan-settled");
      } finally {
        await cdp.detach();
      }
      await capture(page, testInfo, "r11-wide-touch-pan-baseline");
    });
  });

  test("targeted actual app isolation lifecycle browser plugin and host ownership", async ({
    page,
  }, testInfo) => {
    test.setTimeout(60_000);
    const workspace = await seedWorkspace({ repoPrefix: "lifecycle-isolation-" });
    const { client, workspaceId, repoPath } = workspace;
    const plugin = "agent-orchestration";
    const prior = await client.getDaemonConfig();
    let tempBase = "";
    let repoReal = "";
    let installedId: string | null = null;
    let agentId: string | null = null;
    let pluginRpcBefore = false;
    let pluginRejectedAfter = false;
    let configRestored = false;
    let workspaceRemoved = false;
    let cleanupError: string | null = null;
    try {
      tempBase = await realpath(process.env.TMPDIR ?? tmpdir());
      repoReal = await realpath(repoPath);
      expect(repoReal.startsWith(tempBase + path.sep)).toBe(true);
      expect(repoReal.startsWith(process.cwd() + path.sep)).toBe(false);
      await client.patchDaemonConfig({ pluginsEnabled: true });
      const installed = await client.installDirectoryPlugin(
        path.resolve(__dirname, "../../../../plugins/agent-orchestration"),
      );
      installedId = installed.id;
      const agent = await client.createAgent({
        provider: "mock",
        model: "ten-sentences",
        cwd: repoPath,
        workspaceId,
      });
      agentId = agent.id;
      await page.setViewportSize(WIDE);
      await gotoAppShell(page);
      await approveClientPluginsInUi(page, [plugin]);
      await page.goto(buildAgentRoute(workspaceId, agent.id));
      await expectCommandAvailable(page, "Open orchestration");
      try {
        await client.invokePluginRpc(plugin, inspect.name, { agentId: agent.id });
        pluginRpcBefore = true;
      } catch {
        pluginRpcBefore = false;
      }
      const browser = page.context().browser();
      const url = new URL(page.url());
      expect(["localhost", "127.0.0.1"]).toContain(url.hostname);
      expect(url.port).not.toBe("6767");
      expect(page.context().pages()).toContain(page);
      await capture(page, testInfo, "c12-browser-lifecycle");
      await saveEvidence(testInfo, "c12-browser-lifecycle-pre", {
        repoReal,
        tempBase,
        workspaceId,
        plugin,
        installedId,
        agentId,
        pluginRpcBefore,
        pages: page.context().pages().length,
        browser: browser?.browserType().name() ?? null,
        version: browser?.version() ?? null,
        url: url.toString(),
        contextOpen: !page.isClosed(),
      });
    } finally {
      await client.removePlugin(plugin).catch((error) => {
        cleanupError = String(error);
      });
      if (agentId) {
        try {
          await client.invokePluginRpc(plugin, inspect.name, { agentId });
          pluginRejectedAfter = false;
        } catch {
          pluginRejectedAfter = true;
        }
      }
      await client.patchDaemonConfig({ pluginsEnabled: prior.config.pluginsEnabled ?? false });
      const after = await client.getDaemonConfig();
      configRestored =
        (after.config.pluginsEnabled ?? false) === (prior.config.pluginsEnabled ?? false);
      await workspace.cleanup();
      workspaceRemoved = !(await lstat(repoPath)
        .then(() => true)
        .catch(() => false));
      await saveEvidence(testInfo, "c12-browser-lifecycle-post", {
        pluginRemoved: pluginRejectedAfter,
        configRestored,
        workspaceRemoved,
        cleanupError,
        contextClosedBeforeFixtureTeardown: page.isClosed(),
      });
    }
    expect(pluginRpcBefore).toBe(true);
    expect(pluginRejectedAfter).toBe(true);
    expect(configRestored).toBe(true);
    expect(workspaceRemoved).toBe(true);
    expect(cleanupError).toBeNull();
  });

  test("targeted actual app isolation lifecycle local-only synthetic git target and cleanup", async ({
    page,
  }, testInfo) => {
    test.setTimeout(45_000);
    const tempBase = await realpath(process.env.TMPDIR ?? tmpdir());
    const sandbox = await mkdtemp(path.join(tmpdir(), "r12-git-lifecycle-"));
    const repo = path.join(sandbox, "repo");
    const bareRoot = path.join(sandbox, "bare");
    const bare = path.join(bareRoot, "remote.git");
    let removed = false;
    let remoteUrl = "";
    let bareRef = "";
    let commit = "";
    try {
      await mkdir(repo);
      await mkdir(bareRoot);
      execFileSync("git", ["init", "-b", "main"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Fixture"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "fixture@example.com"], { cwd: repo });
      await writeFile(path.join(repo, "base.txt"), "base");
      execFileSync("git", ["add", "base.txt"], { cwd: repo });
      execFileSync("git", ["commit", "-m", "base"], { cwd: repo });
      execFileSync("git", ["init", "--bare", bare], { cwd: repo });
      execFileSync("git", ["remote", "add", "fork", bare], { cwd: repo });
      remoteUrl = git(repo, ["remote", "get-url", "fork"]);
      const sandboxReal = await realpath(sandbox);
      const repoReal = await realpath(repo);
      const bareReal = await realpath(bare);
      expect(remoteUrl).toBe(bare);
      expect(remoteUrl).not.toMatch(/^(https?:\/\/|git@|ssh:\/\/|file:\/\/)/);
      expect(sandboxReal.startsWith(tempBase + path.sep)).toBe(true);
      expect(bareReal.startsWith(tempBase + path.sep)).toBe(true);
      expect(bareReal.startsWith(repoReal + path.sep)).toBe(false);
      commit = commitFile(repo, "r12.txt", "lifecycle");
      execFileSync("git", ["push", "fork", "HEAD:refs/heads/main"], { cwd: repo });
      bareRef = git(bare, ["ls-remote", bare, "refs/heads/main"]);
      expect(bareRef).toContain(commit);
      await saveEvidence(testInfo, "c12-git-lifecycle-pre", {
        sandboxReal,
        repoReal,
        bareReal,
        tempBase,
        remoteUrl,
        commit,
        bareRef,
        browserVersion: page.context().browser()?.version() ?? null,
      });
    } finally {
      await rm(sandbox, { recursive: true, force: true });
      removed = !(await lstat(sandbox)
        .then(() => true)
        .catch(() => false));
      await saveEvidence(testInfo, "c12-git-lifecycle-cleanup", {
        sandbox,
        removed,
        remoteUrl,
        bareRef,
      });
    }
    expect(removed).toBe(true);
  });

  async function exerciseCompactInertia(
    page: Page,
    testInfo: TestInfo,
    mode: "direct" | "from-wide",
  ) {
    let gestures = 0;
    await withOrchestrationPanel(page, async ({ repoPath }) => {
      const content = workflowSource({
        version: 1,
        nodes: [
          {
            kind: "user-input",
            id: "seed",
            label: "Seed step",
            question: "Seed?",
            output: "seed.txt",
          },
          {
            kind: "condition",
            id: "check",
            label: "Check answer",
            condition: { file: "seed.txt", equals: "x" },
            whenTrue: [
              {
                kind: "user-input",
                id: "yes",
                label: "Yes branch",
                question: "Yes?",
                output: "yes.txt",
              },
            ],
            otherwise: [],
          },
        ],
      });
      await writeFile(path.join(repoPath, `scroll-${mode}.py`), content);
      await page.setViewportSize(mode === "direct" ? { width: 390, height: 620 } : WIDE);
      await submitMessage(page, `/run-workflow scroll-${mode}.py`);
      await page.setViewportSize({ width: 390, height: 620 });
      await page.getByRole("button", { name: "Expand workflow graph" }).click();
      await page.getByRole("button", { name: "Fit", exact: true }).click();
      for (const input of ["wheel", "touch"] as const) {
        await swipeCompact(page, testInfo, `${mode}-${input}`, input);
        gestures += 1;
      }
    });
    return gestures;
  }

  test("targeted actual app direct compact inertia frames for touch and trackpad", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    const gestures = await exerciseCompactInertia(page, testInfo, "direct");
    expect(gestures).toBe(2);
  });

  test("targeted actual app from-wide compact inertia frames for touch and trackpad", async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    const gestures = await exerciseCompactInertia(page, testInfo, "from-wide");
    expect(gestures).toBe(2);
  });

  for (const [name, viewport] of [
    ["wide", WIDE],
    ["compact", COMPACT],
  ] as const) {
    test(`targeted actual app approval stale draft preservation and single consumption (${name})`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(60_000);
      await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
        const plugin = "agent-orchestration";
        const inspectRun = async () =>
          inspect.output.parse(await client.invokePluginRpc(plugin, inspect.name, { agentId }))
            .run!;
        await writeFile(
          path.join(repoPath, "approval.py"),
          workflowSource({
            version: 1,
            autoOptimize: false,
            nodes: [
              {
                kind: "approval",
                id: "gate",
                label: "Gate",
                question: "Approve with note?",
                inputs: ["material.md"],
                output: "decision.json",
                fields: [{ key: "note", label: "Note", type: "text" }],
              },
              {
                kind: "approval",
                id: "after",
                label: "After",
                question: "Continue after gate?",
                output: "next.json",
              },
            ],
          }),
        );
        await page.setViewportSize(viewport);
        await submitMessage(page, "/run-workflow approval.py");
        await page.getByRole("button", { name: "Approve and run" }).click();
        await expect.poll(async () => (await inspectRun()).sharedDirectory).toBeTruthy();
        const waitRun = await inspectRun();
        const material = path.join(waitRun.sharedDirectory!, "material.md");
        await writeFile(material, "version one");
        await page.getByRole("button", { name: "Review · Gate", exact: true }).click();
        const review = page.getByTestId("workflow-review").filter({ visible: true });
        const note = review.getByLabel("Note");
        const confirm = review.getByRole("button", { name: "Confirm", exact: true });
        await expect(note).toBeVisible();
        const run = await inspectRun();
        await note.fill("keep this draft");
        await writeFile(material, "version two");
        await confirm.click();
        await expect(review.getByRole("alert")).toContainText("changed");
        await expect(note).toHaveValue("keep this draft");
        const afterStale = await inspectRun();
        expect(afterStale.status).toBe("running");
        expect(afterStale.execution?.some((s) => s.nodeId === "after")).toBe(false);
        expect(await readFile(material, "utf8")).toBe("version two");
        await review.getByRole("button", { name: "Refresh files" }).click();
        await expect(review.getByText("version two")).toBeVisible();
        const revision = (
          (await client.invokePluginRpc(plugin, readArtifact.name, {
            agentId,
            runId: run.id,
            path: "material.md",
          })) as { revision: string }
        ).revision;
        const answerOne = JSON.stringify({
          approved: true,
          values: { note: "current request one" },
        });
        const answerTwo = JSON.stringify({
          approved: true,
          values: { note: "current request two" },
        });
        const firstRequests = await Promise.allSettled([
          client.invokePluginRpc(plugin, answerInput.name, {
            agentId,
            runId: run.id,
            node: "gate",
            answer: answerOne,
            revisions: { "material.md": revision },
          }),
          client.invokePluginRpc(plugin, answerInput.name, {
            agentId,
            runId: run.id,
            node: "gate",
            answer: answerTwo,
            revisions: { "material.md": revision },
          }),
        ]);
        await expect
          .poll(async () => {
            const current = await inspectRun();
            return current.execution?.find((s) => s.nodeId === "after")?.status;
          })
          .toBe("waiting");
        const first = (await client.invokePluginRpc(plugin, readArtifact.name, {
          agentId,
          runId: run.id,
          path: "decision.json",
        })) as { revision: string; contents: string };
        const winnerAnswer = first.contents;
        expect([answerOne, answerTwo]).toContain(winnerAnswer);
        const winningNote = JSON.parse(winnerAnswer).values.note;
        const loserAnswer = winnerAnswer === answerOne ? answerTwo : answerOne;
        const retries = await Promise.allSettled([
          client.invokePluginRpc(plugin, answerInput.name, {
            agentId,
            runId: run.id,
            node: "gate",
            answer: winnerAnswer,
            revisions: { "material.md": revision },
          }),
          client.invokePluginRpc(plugin, answerInput.name, {
            agentId,
            runId: run.id,
            node: "gate",
            answer: loserAnswer,
            revisions: { "material.md": revision },
          }),
        ]);
        expect(retries[0]?.status).toBe("fulfilled");
        expect(retries[1]?.status).toBe("rejected");
        const second = (await client.invokePluginRpc(plugin, readArtifact.name, {
          agentId,
          runId: run.id,
          path: "decision.json",
        })) as { revision: string; contents: string };
        expect(second.revision).toBe(first.revision);
        expect(second.contents).toBe(winnerAnswer);
        expect(JSON.parse(second.contents).values.note).toBe(winningNote);
        const duplicateInspect = await inspectRun();
        expect(
          duplicateInspect.execution?.filter((s) => s.kind === "approval" && s.nodeId === "after"),
        ).toHaveLength(1);
        expect(duplicateInspect.execution?.find((s) => s.nodeId === "gate")).toMatchObject({
          status: "done",
          decision: true,
          answer: winnerAnswer,
        });
        await expect(review.getByText("Approved", { exact: true })).toBeVisible();
        await saveEvidence(testInfo, `r8-approval-${name}`, {
          viewport,
          runId: run.id,
          materialRevision: revision,
          decisionRevision: first.revision,
          finalRevision: second.revision,
          winnerAnswer,
          winningNote,
          loserAnswer,
          firstRequests: firstRequests.map((item) => item.status),
          retries: retries.map((item) => item.status),
          afterCount: duplicateInspect.execution?.filter((s) => s.nodeId === "after").length,
          gate: duplicateInspect.execution?.find((s) => s.nodeId === "gate"),
          stale: { status: afterStale.status, afterPresent: false },
        });
        await capture(page, testInfo, `r8-approval-${name}`);
      });
    });
  }

  const deliveryRoutes = [
    {
      key: "local",
      selection: "仅保留本地修改",
      expectedStatus: "local-retained",
      route: "local",
    },
    {
      key: "commit",
      selection: "提交到本地分支",
      expectedStatus: "local-committed",
      route: "commit",
    },
    {
      key: "push",
      selection: "提交并推送到 fork/main",
      expectedStatus: "pushed",
      route: "push",
    },
  ] as const;

  for (const route of deliveryRoutes) {
    test(`targeted actual app delivery route ${route.key} with git refs approvals and reopen`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(90_000);
      await withOrchestrationPanel(page, async ({ repoPath, client, agentId, workspaceId }) => {
        const plugin = "agent-orchestration";
        const inspectRun = async () =>
          inspect.output.parse(await client.invokePluginRpc(plugin, inspect.name, { agentId }))
            .run!;
        const script = workflowSource({
          version: 1,
          autoOptimize: false,
          nodes: [
            {
              kind: "approval",
              id: "request",
              label: "Request",
              question: "Delivery?",
              fields: [
                {
                  key: "delivery",
                  label: "Delivery",
                  type: "choice",
                  required: true,
                  options: ["仅保留本地修改", "提交到本地分支", "提交并推送到 fork/main"],
                },
              ],
              onReject: "stop",
              output: "request.json",
            },
            {
              kind: "approval",
              id: "accept",
              label: "Accept",
              question: "Continue?",
              output: "acceptance.json",
            },
            {
              kind: "approval",
              id: "hold",
              label: "Hold",
              question: "Ready?",
              output: "hold.json",
            },
            { kind: "end", id: "end", label: "End" },
          ],
        });
        await writeFile(path.join(repoPath, "delivery.py"), script);
        await page.setViewportSize(WIDE);
        await submitMessage(page, "/run-workflow delivery.py");
        await page.getByRole("button", { name: "Approve and run" }).click();
        await expect
          .poll(
            async () => (await inspectRun()).execution?.find((s) => s.nodeId === "request")?.status,
          )
          .toBe("waiting");
        const runId = (await inspectRun()).id;
        const headBefore = git(repoPath, ["rev-parse", "HEAD"]);
        const countBefore = Number(git(repoPath, ["rev-list", "--count", "HEAD"]));
        const branch = git(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
        const bareRoot = await mkdtemp(path.join(tmpdir(), `r8-${route.key}-bare-`));
        const bare = path.join(bareRoot, "remote.git");
        const bareRef = () => git(bare, ["ls-remote", bare, "refs/heads/main"]);
        try {
          execFileSync("git", ["init", "--bare", bare], { cwd: repoPath });
          if (route.route !== "local")
            execFileSync("git", ["remote", "add", "fork", bare], { cwd: repoPath });
          const events: Record<string, unknown>[] = [];
          const answer = async (node: string, values: Record<string, unknown> = {}) => {
            await client.invokePluginRpc(plugin, answerInput.name, {
              agentId,
              runId,
              node,
              answer: JSON.stringify({ approved: true, values }),
            });
          };
          const panelText = async (
            viewport: { width: number; height: number },
            expected: string[],
            screenshot: string,
          ) => {
            await page.setViewportSize(WIDE);
            await page.goto(buildAgentRoute(workspaceId, agentId));
            await runCommand(page, "Open orchestration");
            await page.setViewportSize(viewport);
            for (const text of expected)
              await expect(page.getByText(text, { exact: false }).first()).toBeVisible();
            const text = await page.locator("body").innerText();
            await capture(page, testInfo, `${route.key}-${viewport.width}-${screenshot}`);
            return text;
          };
          await answer("request", { delivery: route.selection });
          await expect
            .poll(
              async () =>
                (await inspectRun()).execution?.find((s) => s.nodeId === "request")?.status,
            )
            .toBe("done");
          if (route.route === "push") {
            await expect
              .poll(async () => (await inspectRun()).delivery?.status)
              .toBe("pending-push-confirmation");
            const pending = await inspectRun();
            expect(bareRef()).toBe("");
            expect(git(repoPath, ["rev-parse", "HEAD"])).toBe(headBefore);
            expect(pending.execution?.filter((s) => s.nodeId === "accept")).toHaveLength(1);
            expect(pending.delivery).toMatchObject({
              route: "push",
              status: "pending-push-confirmation",
              approval: { nodeKey: "accept", status: "pending" },
              target: { remote: "fork", branch: "main" },
            });
            expect(pending.delivery?.target?.remoteRef).toBeUndefined();
            expect(pending.delivery?.operation).toBeUndefined();
            expect(pending.delivery?.receipt).toBeUndefined();
            for (const [label, viewport, expected] of [
              [
                "pending-wide",
                WIDE,
                [
                  "Delivery status",
                  "Delivery: pending-push-confirmation",
                  "Waiting for the existing push approval",
                ],
              ],
              [
                "pending-compact",
                COMPACT,
                ["Delivery status", "Delivery: pending-push-confirmation"],
              ],
            ] as const) {
              const text = await panelText(viewport, [...expected], label);
              const freshHead = git(repoPath, ["rev-parse", "HEAD"]);
              const freshBare = bareRef();
              const fresh = await inspectRun();
              expect(freshHead).toBe(headBefore);
              expect(freshBare).toBe("");
              expect(fresh.delivery).toMatchObject({
                route: "push",
                status: "pending-push-confirmation",
                approval: { nodeKey: "accept", status: "pending" },
                target: { remote: "fork", branch: "main" },
              });
              for (const expectedText of expected) expect(text).toContain(expectedText);
              events.push({
                stage: label,
                viewport,
                head: freshHead,
                bare: freshBare,
                approvalCount: fresh.execution?.filter((s) => s.nodeId === "accept").length ?? 0,
                status: fresh.delivery?.status,
                delivery: fresh.delivery,
                summary: fresh.summary,
              });
            }
          }
          await answer("accept");
          await expect
            .poll(
              async () =>
                (await inspectRun()).execution?.find((s) => s.nodeId === "accept")?.status,
            )
            .toBe("done");
          if (route.route === "push") {
            await expect
              .poll(
                async () =>
                  (await inspectRun()).execution?.find((s) => s.nodeId === "hold")?.status,
              )
              .toBe("waiting");
          }
          let headAfter = headBefore;
          if (route.route === "commit" || route.route === "push") {
            headAfter = commitFile(repoPath, `r8-${route.key}.txt`, `${route.key} change`);
            if (route.route === "push")
              execFileSync("git", ["push", "fork", "HEAD:refs/heads/main"], { cwd: repoPath });
            await writeFile(
              path.join((await inspectRun()).sharedDirectory!, "delivery.json"),
              JSON.stringify({
                completed: true,
                pushed: route.route === "push",
                commit: headAfter,
                ...(route.route === "push" ? { remote: "fork", remoteRef: headAfter } : {}),
                branch,
                range: `${headBefore}..${headAfter}`,
                receipt: `r8-${route.key}-receipt`,
              }),
            );
          }
          if (route.route === "push") {
            await expect
              .poll(
                async () =>
                  (await inspectRun()).execution?.find((s) => s.nodeId === "hold")?.status,
              )
              .toBe("waiting");
          }
          await expect
            .poll(
              async () => (await inspectRun()).execution?.find((s) => s.nodeId === "hold")?.status,
            )
            .toBe("waiting");
          await answer("hold");
          await expect.poll(async () => (await inspectRun()).status).toBe("done");
          await expect
            .poll(async () => (await inspectRun()).delivery?.status)
            .toBe(route.expectedStatus);
          const done = await inspectRun();
          const range = `${headBefore}..${headAfter}`;
          const headFinal = git(repoPath, ["rev-parse", "HEAD"]);
          const countFinal = Number(git(repoPath, ["rev-list", "--count", "HEAD"]));
          const acceptRuns = done.execution?.filter((s) => s.nodeId === "accept") ?? [];
          expect(acceptRuns).toHaveLength(1);
          if (route.route === "local") {
            expect(headFinal).toBe(headBefore);
            expect(countFinal).toBe(countBefore);
            expect(bareRef()).toBe("");
            expect(done.delivery).toMatchObject({ route: "local", status: "local-retained" });
            expect(done.delivery?.target).toBeUndefined();
            expect(done.delivery?.operation).toBeUndefined();
            expect(done.delivery?.receipt).toBeUndefined();
          } else if (route.route === "commit") {
            expect(headFinal).toBe(headAfter);
            expect(countFinal).toBe(countBefore + 1);
            expect(bareRef()).toBe("");
            expect(done.delivery).toMatchObject({
              route: "commit",
              status: "local-committed",
              target: { commit: headAfter, branch, range },
              operation: { kind: "commit", status: "confirmed", commit: headAfter },
              receipt: `r8-${route.key}-receipt`,
            });
            expect(done.delivery?.target?.remote).toBeUndefined();
            expect(done.delivery?.target?.remoteRef).toBeUndefined();
            expect(done.delivery?.operation?.remote).toBeUndefined();
            expect(done.delivery?.operation?.remoteRef).toBeUndefined();
          } else {
            expect(headFinal).toBe(headAfter);
            expect(countFinal).toBe(countBefore + 1);
            expect(bareRef()).toContain(headAfter);
            expect(acceptRuns[0]).toMatchObject({ status: "done", decision: true });
            expect(done.delivery).toMatchObject({
              route: "push",
              status: "pushed",
              approval: { nodeKey: "accept", status: "approved" },
              target: {
                remote: "fork",
                branch: "main",
                commit: headAfter,
                remoteRef: headAfter,
                range,
              },
              operation: {
                kind: "push",
                status: "confirmed",
                commit: headAfter,
                remoteRef: headAfter,
              },
              receipt: "r8-push-receipt",
            });
          }
          expect(done.summary).toContain(`Delivery: ${route.expectedStatus}`);
          events.push({
            stage: "done",
            headBefore,
            headAfter: headFinal,
            countBefore,
            countAfter: countFinal,
            branch,
            bareRefs: bareRef(),
            acceptanceRuns: acceptRuns.length,
            delivery: done.delivery,
            summary: done.summary,
          });
          for (const [label, viewport] of [
            ["done-wide", WIDE],
            ["done-compact", COMPACT],
          ] as const) {
            const text = await panelText(
              viewport,
              [`Delivery status`, `Delivery: ${route.expectedStatus}`],
              label,
            );
            const fresh = await inspectRun();
            const freshHead = git(repoPath, ["rev-parse", "HEAD"]);
            const freshBare = bareRef();
            expect(freshHead).toBe(headFinal);
            if (route.route === "push") expect(freshBare).toContain(headAfter);
            else expect(freshBare).toBe("");
            expect(fresh.delivery).toEqual(done.delivery);
            expect(fresh.summary).toBe(done.summary);
            expect(fresh.execution?.filter((s) => s.nodeId === "accept")).toHaveLength(1);
            if (route.route === "local") {
              expect(fresh.delivery?.target).toBeUndefined();
              expect(fresh.delivery?.operation).toBeUndefined();
              expect(fresh.delivery?.receipt).toBeUndefined();
              expect(text).toContain("Delivery: local-retained");
            } else {
              expect(fresh.delivery?.target).toMatchObject({
                commit: headAfter,
                range,
                branch,
              });
              expect(fresh.delivery?.receipt).toBe(`r8-${route.key}-receipt`);
              expect(text).toContain(headAfter);
              expect(text).toContain(range);
              expect(text).toContain(`r8-${route.key}-receipt`);
              if (route.route === "push") {
                expect(fresh.delivery?.target).toMatchObject({
                  remote: "fork",
                  branch: "main",
                  remoteRef: headAfter,
                });
                expect(text).toContain("fork/main");
                expect(text).toContain(headAfter);
              } else {
                expect(fresh.delivery?.target?.remote).toBeUndefined();
                expect(fresh.delivery?.target?.remoteRef).toBeUndefined();
              }
            }
            events.push({
              stage: label,
              viewport,
              head: freshHead,
              bare: freshBare,
              acceptanceRuns: fresh.execution?.filter((s) => s.nodeId === "accept").length ?? 0,
              delivery: fresh.delivery,
              summary: fresh.summary,
              panelText: text,
            });
          }
          await saveEvidence(testInfo, `r8-delivery-${route.key}`, {
            route,
            runId,
            events,
            headBefore,
            headAfter: headFinal,
            countBefore,
            countAfter: countFinal,
            branch,
            bareRefs: bareRef(),
            delivery: done.delivery,
            summary: done.summary,
            acceptanceRuns: acceptRuns.length,
          });
        } finally {
          await rm(bareRoot, { recursive: true, force: true });
        }
      });
    });
  }

  for (const input of ["touch", "trackpad"] as const) {
    test(`targeted actual app drag handle reorders node and wires for ${input}`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(120_000);
      await withOrchestrationPanel(page, async ({ repoPath }) => {
        const file = `drag-handle-${input}.py`;
        await writeFile(
          path.join(repoPath, file),
          workflowSource({
            version: 1,
            autoOptimize: false,
            nodes: [
              {
                kind: "parallel",
                id: "branches",
                label: "Branches",
                branches: [
                  [
                    {
                      kind: "user-input",
                      id: "alpha",
                      label: "Alpha",
                      question: "Alpha?",
                      output: "alpha.txt",
                    },
                    {
                      kind: "condition",
                      id: "check",
                      label: "Check answer",
                      condition: { file: "flag.txt", equals: true },
                      whenTrue: [
                        {
                          kind: "user-input",
                          id: "inner",
                          label: "Inner",
                          question: "Inner?",
                          output: "inner.txt",
                        },
                      ],
                      otherwise: [],
                    },
                  ],
                  [
                    {
                      kind: "user-input",
                      id: "delta",
                      label: "Delta",
                      question: "Delta?",
                      output: "delta.txt",
                    },
                  ],
                ],
              },
              { kind: "end", id: "end", label: "End" },
            ],
          }),
        );
        await runCommand(page, "Open workflow");
        await page.getByRole("button", { name: "Workflow files" }).click();
        await page.getByRole("button", { name: file }).click();
        await page.getByRole("button", { name: "Expand workflow graph" }).click();
        const expandAll = page.getByRole("button", { name: "Expand all branches" });
        if (await expandAll.count()) await expandAll.click();
        const canvas = page.getByTestId("workflow-canvas");
        await expect(canvas.locator('[id="workflow-card:check"]')).toBeVisible();
        await page.locator('[id="workflow-card:check"]').click();
        const handle = page.getByLabel("Drag to reorder", { exact: true });
        await expect(handle).toBeVisible();
        await handle.scrollIntoViewIfNeeded();
        const handleBox = (await handle.boundingBox())!;
        const startPoint = {
          x: handleBox.x + handleBox.width / 2,
          y: handleBox.y + handleBox.height / 2,
        };
        const hit = await page.evaluate((point) => {
          const element = document.elementFromPoint(point.x, point.y);
          return {
            tag: element?.tagName ?? null,
            label:
              element?.closest("[aria-label]")?.getAttribute("aria-label") ??
              element?.getAttribute("aria-label") ??
              null,
          };
        }, startPoint);
        expect(hit.label).toBe("Drag to reorder");

        const snapshot = () =>
          canvas.evaluate((element) => {
            const cards = [...element.querySelectorAll<HTMLElement>('[id^="workflow-card:"]')];
            const first = cards[0];
            if (!first) throw new Error("No workflow card");
            const firstRect = first.getBoundingClientRect();
            const scale = firstRect.width / 284;
            const view = element.getBoundingClientRect();
            const cardsViewport: Record<
              string,
              { x: number; y: number; width: number; height: number; translate: string }
            > = {};
            const world: Record<string, { x: number; y: number; width: number; height: number }> =
              {};
            for (const card of cards) {
              const id = card.id.slice("workflow-card:".length);
              const rect = card.getBoundingClientRect();
              cardsViewport[id] = {
                x: rect.x - view.x,
                y: rect.y - view.y,
                width: rect.width,
                height: rect.height,
                translate: getComputedStyle(card).translate,
              };
              world[id] = {
                x: (rect.x - firstRect.x) / scale,
                y: (rect.y - firstRect.y) / scale,
                width: rect.width / scale,
                height: rect.height / scale,
              };
            }
            const wires = [...element.querySelectorAll<HTMLElement>('[id^="workflow-wire:"]')]
              .map((node) => {
                const parts = node.id.slice("workflow-wire:".length).split("|");
                const key = parts.pop() ?? "";
                const rect = node.getBoundingClientRect();
                return {
                  edges: parts,
                  key,
                  left: Number((rect.left - view.x).toFixed(2)),
                  top: Number((rect.top - view.y).toFixed(2)),
                  right: Number((rect.right - view.x).toFixed(2)),
                  bottom: Number((rect.bottom - view.y).toFixed(2)),
                  width: Number(rect.width.toFixed(2)),
                  height: Number(rect.height.toFixed(2)),
                };
              })
              .sort(
                (a, b) =>
                  a.left - b.left ||
                  a.top - b.top ||
                  a.width - b.width ||
                  a.height - b.height ||
                  a.key.localeCompare(b.key) ||
                  a.edges.join("|").localeCompare(b.edges.join("|")),
              );
            const ancestors: [string, number, number][] = [];
            for (let parent = element.parentElement; parent; parent = parent.parentElement)
              ancestors.push([
                parent.getAttribute("data-testid") ?? parent.tagName,
                parent.scrollLeft,
                parent.scrollTop,
              ]);
            return {
              order: cards.map((card) => card.id.slice("workflow-card:".length)),
              viewport: [view.x, view.y, view.width, view.height],
              scale,
              cards: cardsViewport,
              world,
              wires,
              ancestors,
              window: [window.scrollX, window.scrollY],
            };
          });

        const sameNumber = (left: number, right: number, tolerance = 0.5) =>
          expect(Math.abs(left - right)).toBeLessThan(tolerance);
        type Snapshot = Awaited<ReturnType<typeof snapshot>>;
        interface CardBox {
          x: number;
          y: number;
          width: number;
          height: number;
        }
        const edgeIds = (state: Snapshot) =>
          [...new Set(state.wires.flatMap((wire) => wire.edges))].sort();
        const edgeSegments = (state: Snapshot, edgeId: string) =>
          state.wires.filter((wire) => wire.edges.includes(edgeId));
        const edgeAt = (state: Snapshot, edgeId: string, card: CardBox, side: "top" | "bottom") => {
          const centerX = card.x + card.width / 2;
          const maxWireWidth = Math.max(3, state.scale * 4);
          return edgeSegments(state, edgeId).some((wire) => {
            if (wire.width > maxWireWidth) return false;
            const wireX = wire.left + wire.width / 2;
            const edgeY = side === "top" ? card.y : card.y + card.height;
            const wireY = side === "top" ? wire.bottom : wire.top;
            return Math.abs(wireX - centerX) <= 4 && Math.abs(wireY - edgeY) <= 4;
          });
        };
        const expectEdgeAt = (
          state: Snapshot,
          edgeId: string,
          card: CardBox,
          side: "top" | "bottom",
        ) => {
          expect(edgeIds(state)).toContain(edgeId);
          expect(edgeAt(state, edgeId, card, side)).toBe(true);
        };
        const baselineEdges = [
          "node:shared-directory:out->node:branches:in",
          "node:branches:out->branch:branches:0:in",
          "node:branches:out->branch:branches:1:in",
          "branch:branches:0:out->node:alpha:in",
          "node:alpha:out->node:check:in",
          "branch:branches:1:out->node:delta:in",
          "node:check:out->branch:check:0:in",
          "node:check:out->branch:check:1:in",
          "branch:check:0:out->node:inner:in",
          "node:inner:out->merge:check:in",
          "branch:check:1:out->merge:check:in",
          "merge:check:out->merge:branches:in",
          "node:delta:out->merge:branches:in",
          "merge:branches:out->node:end:in",
        ].sort();
        const afterEdges = [
          "node:shared-directory:out->node:branches:in",
          "node:branches:out->branch:branches:0:in",
          "node:branches:out->branch:branches:1:in",
          "branch:branches:0:out->node:check:in",
          "node:check:out->branch:check:0:in",
          "node:check:out->branch:check:1:in",
          "branch:check:0:out->node:inner:in",
          "node:inner:out->merge:check:in",
          "branch:check:1:out->merge:check:in",
          "merge:check:out->node:alpha:in",
          "node:alpha:out->merge:branches:in",
          "branch:branches:1:out->node:delta:in",
          "node:delta:out->merge:branches:in",
          "merge:branches:out->node:end:in",
        ].sort();

        await page.evaluate(() => {
          const records: unknown[] = [];
          (window as unknown as { __r4DragHandleEvents: unknown[] }).__r4DragHandleEvents = records;
          for (const type of [
            "pointerdown",
            "pointermove",
            "pointerup",
            "pointercancel",
            "touchstart",
            "touchmove",
            "touchend",
            "touchcancel",
          ]) {
            window.addEventListener(
              type,
              (event) => {
                const pointer = event as PointerEvent;
                const element = event.target as Element | null;
                const isPointer = event.type.startsWith("pointer");
                records.push({
                  type: event.type,
                  inputType: isPointer ? (pointer.pointerType ?? null) : "touch",
                  isTrusted: event.isTrusted,
                  targetLabel:
                    element?.closest("[aria-label]")?.getAttribute("aria-label") ??
                    element?.getAttribute("aria-label") ??
                    null,
                  x: isPointer ? pointer.clientX : null,
                  y: isPointer ? pointer.clientY : null,
                });
              },
              true,
            );
          }
        });
        await capture(page, testInfo, `r4-drag-${input}-before`);
        const baseline = await snapshot();
        expect(baseline.wires.length).toBeGreaterThan(0);
        expect(edgeIds(baseline)).toEqual(baselineEdges);
        expectEdgeAt(
          baseline,
          "branch:branches:0:out->node:alpha:in",
          baseline.cards.alpha!,
          "top",
        );
        expectEdgeAt(baseline, "node:alpha:out->node:check:in", baseline.cards.alpha!, "bottom");
        expectEdgeAt(baseline, "node:alpha:out->node:check:in", baseline.cards.check!, "top");
        expectEdgeAt(
          baseline,
          "node:check:out->branch:check:0:in",
          baseline.cards.check!,
          "bottom",
        );
        expectEdgeAt(
          baseline,
          "node:check:out->branch:check:1:in",
          baseline.cards.check!,
          "bottom",
        );
        expectEdgeAt(baseline, "branch:check:0:out->node:inner:in", baseline.cards.inner!, "top");
        expectEdgeAt(baseline, "node:inner:out->merge:check:in", baseline.cards.inner!, "bottom");
        const deltaY = -40;
        let during: Snapshot;
        if (input === "touch") {
          const cdp = await page.context().newCDPSession(page);
          try {
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [{ x: startPoint.x, y: startPoint.y, id: 1 }],
            });
            for (let step = 1; step <= 5; step += 1) {
              await cdp.send("Input.dispatchTouchEvent", {
                type: "touchMove",
                touchPoints: [{ x: startPoint.x, y: startPoint.y + (deltaY * step) / 5, id: 1 }],
              });
              await page.waitForTimeout(12);
            }
            await expect(page.getByText("Move before Alpha", { exact: true })).toBeVisible();
            during = await snapshot();
            await capture(page, testInfo, `r4-drag-${input}-during`);
            await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          } finally {
            await cdp.detach();
          }
        } else {
          await page.mouse.move(startPoint.x, startPoint.y);
          await page.mouse.down();
          await page.mouse.move(startPoint.x, startPoint.y + deltaY, { steps: 5 });
          await expect(page.getByText("Move before Alpha", { exact: true })).toBeVisible();
          during = await snapshot();
          await capture(page, testInfo, `r4-drag-${input}-during`);
          await page.mouse.up();
        }
        await expect(page.getByText("Move before Alpha", { exact: true })).toHaveCount(0);
        await expect
          .poll(async () => {
            const state = await snapshot();
            return state.order.indexOf("check") < state.order.indexOf("alpha");
          })
          .toBe(true);
        const after = await snapshot();
        await capture(page, testInfo, `r4-drag-${input}-after`);
        const events = (await page.evaluate(
          () => (window as unknown as { __r4DragHandleEvents: unknown[] }).__r4DragHandleEvents,
        )) as {
          type: string;
          inputType: string | null;
          isTrusted: boolean;
          targetLabel: string | null;
        }[];
        const expectedPointerType = input === "touch" ? "touch" : "mouse";
        expect(
          events.some(
            (event) =>
              event.type === "pointerdown" &&
              event.inputType === expectedPointerType &&
              event.isTrusted &&
              event.targetLabel === "Drag to reorder",
          ),
        ).toBe(true);
        expect(
          events.some(
            (event) =>
              event.type === "pointermove" &&
              event.inputType === expectedPointerType &&
              event.isTrusted,
          ),
        ).toBe(true);
        expect(
          events.some(
            (event) => (event.type === "pointerup" || event.type === "touchend") && event.isTrusted,
          ),
        ).toBe(true);
        if (input === "touch") {
          expect(events.some((event) => event.type === "touchstart")).toBe(true);
          expect(events.some((event) => event.type === "touchmove")).toBe(true);
          expect(events.some((event) => event.type === "touchend")).toBe(true);
        }

        // SequenceControls is an insertion-preview handle: move shows only the drop target and
        // commits on release. The canvas card drag path is separate and already moves its card.
        expect(during.order).toEqual(baseline.order);
        expect(during.cards).toEqual(baseline.cards);
        expect(during.wires).toEqual(baseline.wires);
        expect(during.viewport).toEqual(baseline.viewport);
        expect(during.scale).toBe(baseline.scale);
        expect(during.ancestors).toEqual(baseline.ancestors);
        expect(during.window).toEqual(baseline.window);

        expect(after.order.indexOf("check")).toBeLessThan(after.order.indexOf("alpha"));
        sameNumber(after.cards.check!.x, baseline.cards.alpha!.x);
        sameNumber(after.cards.check!.y, baseline.cards.alpha!.y);
        sameNumber(after.cards.alpha!.x, baseline.cards.check!.x);
        expect(after.cards.alpha!.y).toBeGreaterThan(baseline.cards.check!.y);
        sameNumber(after.cards.delta!.x, baseline.cards.delta!.x);
        sameNumber(after.cards.delta!.y, baseline.cards.delta!.y);
        sameNumber(after.cards["shared-directory"]!.x, baseline.cards["shared-directory"]!.x);
        sameNumber(after.cards["shared-directory"]!.y, baseline.cards["shared-directory"]!.y);
        expect(after.viewport).toEqual(baseline.viewport);
        expect(after.scale).toBe(baseline.scale);
        expect(after.ancestors).toEqual(baseline.ancestors);
        expect(after.window).toEqual(baseline.window);
        expect(after.wires).not.toEqual(baseline.wires);
        expect(after.wires.length).toBe(baseline.wires.length);
        expect(edgeIds(after)).toEqual(afterEdges);
        expect(edgeIds(after)).not.toContain("node:alpha:out->node:check:in");
        expect(edgeIds(after)).toContain("merge:check:out->node:alpha:in");
        expectEdgeAt(after, "branch:branches:0:out->node:check:in", after.cards.check!, "top");
        expectEdgeAt(after, "node:check:out->branch:check:0:in", after.cards.check!, "bottom");
        expectEdgeAt(after, "node:check:out->branch:check:1:in", after.cards.check!, "bottom");
        expectEdgeAt(after, "branch:check:0:out->node:inner:in", after.cards.inner!, "top");
        expectEdgeAt(after, "node:inner:out->merge:check:in", after.cards.inner!, "bottom");
        expectEdgeAt(after, "merge:check:out->node:alpha:in", after.cards.alpha!, "top");
        expectEdgeAt(after, "node:alpha:out->merge:branches:in", after.cards.alpha!, "bottom");
        expectEdgeAt(after, "merge:branches:out->node:end:in", after.cards.end!, "top");
        const incomingCheck = edgeAt(
          after,
          "branch:branches:0:out->node:check:in",
          after.cards.check!,
          "top",
        );
        const outgoingCheck = edgeAt(
          after,
          "node:check:out->branch:check:0:in",
          after.cards.check!,
          "bottom",
        );
        expect(incomingCheck).toBe(true);
        expect(outgoingCheck).toBe(true);
        await saveEvidence(testInfo, `r4-drag-handle-${input}`, {
          input,
          file,
          inputSource:
            input === "touch"
              ? "CDP Input.dispatchTouchEvent (trusted pointerType=touch)"
              : "page.mouse only (trusted pointerType=mouse; trackpad provenance unproven, paused)",
          contract:
            "SequenceControls Drag to reorder is insertion-preview + release commit; canvas card drag is separate. Preview does not mutate model/cards/wires until release.",
          handleHit: hit,
          startPoint,
          delta: { x: 0, y: deltaY },
          edgeTopology: {
            baseline: edgeIds(baseline),
            during: edgeIds(during),
            after: edgeIds(after),
          },
          baseline,
          during,
          after,
          events,
          assertions: {
            handleHit: hit.label === "Drag to reorder",
            inputType: expectedPointerType,
            dropPreview: "Move before Alpha",
            previewOnlyDuring: true,
            targetMovedToOldAlpha: true,
            targetIncomingWireAtNewTop: incomingCheck,
            targetOutgoingWireAtNewBottom: outgoingCheck,
            alphaIncomingBoundToCheckMerge: edgeIds(after).includes(
              "merge:check:out->node:alpha:in",
            ),
            alphaMovedToOldCheck: true,
            deltaWorldStable: true,
            sharedDirectoryStable: true,
            viewportStable: true,
            scaleStable: true,
            ancestorsStable: true,
            windowStable: true,
            wireSetChanged: JSON.stringify(after.wires) !== JSON.stringify(baseline.wires),
            wireTopologyChanged:
              JSON.stringify(edgeIds(after)) !== JSON.stringify(edgeIds(baseline)),
          },
        });
      });
    });
  }

  for (const input of ["wheel", "touch"] as const) {
    test(`targeted actual app wide expanded canvas narrows across breakpoint for ${input}`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(120_000);
      await withOrchestrationPanel(page, async ({ repoPath }) => {
        const content = workflowSource({
          version: 1,
          nodes: [
            {
              kind: "user-input",
              id: "seed",
              label: "Seed step",
              question: "Seed?",
              output: "seed.txt",
            },
            {
              kind: "condition",
              id: "check",
              label: "Check answer",
              condition: { file: "seed.txt", equals: "x" },
              whenTrue: [
                {
                  kind: "user-input",
                  id: "yes",
                  label: "Yes branch",
                  question: "Yes?",
                  output: "yes.txt",
                },
              ],
              otherwise: [],
            },
          ],
        });
        await writeFile(path.join(repoPath, `breakpoint-${input}.py`), content);
        await page.setViewportSize(WIDE);
        await submitMessage(page, `/run-workflow breakpoint-${input}.py`);
        await page.getByRole("button", { name: "Expand workflow graph" }).click();
        const fit = page.getByRole("button", { name: "Fit", exact: true });
        await fit.click();
        const canvas = page.getByTestId("workflow-canvas");
        await canvas.scrollIntoViewIfNeeded();
        const wideBefore = await measureCompactPanelState(page);
        const pan = await canvas.evaluate((element) => {
          const el = element as HTMLElement;
          const blocked =
            '[id^="workflow-card:"], [id^="workflow-branch:"], button, [role="button"], input, textarea, select, [role="slider"]';
          const view = el.getBoundingClientRect();
          for (const delta of [
            { x: 0, y: -80 },
            { x: 0, y: 80 },
            { x: 60, y: -70 },
            { x: -60, y: -70 },
            { x: 60, y: 70 },
            { x: -60, y: 70 },
          ])
            for (const fy of [0.4, 0.55, 0.3, 0.7])
              for (const fx of [0.08, 0.15, 0.25, 0.4, 0.55, 0.7, 0.85]) {
                const candidate = {
                  x: view.left + view.width * fx,
                  y: view.top + view.height * fy,
                };
                const end = { x: candidate.x + delta.x, y: candidate.y + delta.y };
                if (
                  end.x < Math.max(4, view.left + 4) ||
                  end.x > Math.min(window.innerWidth - 4, view.right - 4) ||
                  end.y < Math.max(4, view.top + 4) ||
                  end.y > Math.min(window.innerHeight - 4, view.bottom - 4)
                )
                  continue;
                const target = document.elementFromPoint(candidate.x, candidate.y);
                if (!(target && el.contains(target) && !target.closest(blocked))) continue;
                const endTarget = document.elementFromPoint(end.x, end.y);
                if (!(endTarget && el.contains(endTarget) && !endTarget.closest(blocked))) continue;
                return { point: candidate, delta };
              }
          throw new Error("No wide blank canvas point found");
        });
        let touchEvents: {
          type: string;
          inputType: string | null;
          isTrusted: boolean;
          insideCanvas: boolean;
          onCard: boolean;
          onControl: boolean;
        }[] = [];
        if (input === "touch") {
          await page.evaluate(() => {
            const records: unknown[] = [];
            (window as unknown as { __breakpointTouchEvents: unknown[] }).__breakpointTouchEvents =
              records;
            const canvasElement = document.querySelector('[data-testid="workflow-canvas"]');
            for (const type of [
              "pointerdown",
              "pointermove",
              "pointerup",
              "touchstart",
              "touchmove",
              "touchend",
            ]) {
              window.addEventListener(
                type,
                (event) => {
                  const pointer = event as PointerEvent;
                  const element = event.target as Element | null;
                  const isPointer = event.type.startsWith("pointer");
                  records.push({
                    type: event.type,
                    inputType: isPointer ? (pointer.pointerType ?? null) : "touch",
                    isTrusted: event.isTrusted,
                    insideCanvas: Boolean(
                      canvasElement && element instanceof Node && canvasElement.contains(element),
                    ),
                    onCard: Boolean(element?.closest?.('[id^="workflow-card:"]')),
                    onControl: Boolean(element?.closest?.('button, [role="button"]')),
                  });
                },
                true,
              );
            }
          });
          const cdp = await page.context().newCDPSession(page);
          try {
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [{ x: pan.point.x, y: pan.point.y, id: 1 }],
            });
            for (let step = 1; step <= 10; step += 1) {
              await cdp.send("Input.dispatchTouchEvent", {
                type: "touchMove",
                touchPoints: [
                  {
                    x: pan.point.x + (pan.delta.x * step) / 10,
                    y: pan.point.y + (pan.delta.y * step) / 10,
                    id: 1,
                  },
                ],
              });
              await page.waitForTimeout(10);
            }
            await page.waitForTimeout(20);
            await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          } finally {
            await cdp.detach();
          }
          touchEvents = (await page.evaluate(
            () =>
              (window as unknown as { __breakpointTouchEvents: unknown[] }).__breakpointTouchEvents,
          )) as typeof touchEvents;
          expect(
            touchEvents.some(
              (event) =>
                event.type === "pointerdown" &&
                event.inputType === "touch" &&
                event.isTrusted &&
                event.insideCanvas &&
                !event.onCard &&
                !event.onControl,
            ),
          ).toBe(true);
          expect(touchEvents.some((event) => event.type === "touchstart")).toBe(true);
          expect(touchEvents.some((event) => event.type === "touchmove")).toBe(true);
          expect(touchEvents.some((event) => event.type === "touchend")).toBe(true);
          await expect
            .poll(async () => {
              const first = await measureCompactPanelState(page);
              await page.waitForTimeout(40);
              const second = await measureCompactPanelState(page);
              return Math.hypot(
                second.cardRelative[0] - first.cardRelative[0],
                second.cardRelative[1] - first.cardRelative[1],
              );
            })
            .toBeLessThan(0.1);
        } else {
          await page.mouse.move(pan.point.x, pan.point.y);
          await page.mouse.wheel(0, 90);
        }
        await expect
          .poll(async () => {
            const state = await measureCompactPanelState(page);
            return Math.hypot(
              state.cardRelative[0] - wideBefore.cardRelative[0],
              state.cardRelative[1] - wideBefore.cardRelative[1],
            );
          })
          .toBeGreaterThan(20);
        const wideAfterPan = await measureCompactPanelState(page);
        expect(wideAfterPan.scale).toBe(wideBefore.scale);
        expect(wideAfterPan.ids).toEqual(wideBefore.ids);
        expect(wideAfterPan.selected).toEqual(wideBefore.selected);
        expect(wideAfterPan.translates).toEqual(wideBefore.translates);
        expect(wideAfterPan.ancestors).toEqual(wideBefore.ancestors);
        expect(wideAfterPan.window).toEqual(wideBefore.window);
        expect(wideAfterPan.canvas).toEqual(wideBefore.canvas);
        for (const [index, offset] of wideAfterPan.offsets.entries()) {
          const base = wideBefore.offsets[index]!;
          expect(offset.id).toBe(base.id);
          expect(Math.abs(offset.x - base.x)).toBeLessThan(0.05);
          expect(Math.abs(offset.y - base.y)).toBeLessThan(0.05);
          expect(Math.abs(offset.width - base.width)).toBeLessThan(0.05);
          expect(Math.abs(offset.height - base.height)).toBeLessThan(0.05);
        }
        await page.setViewportSize({ width: 390, height: 620 });
        await page.waitForTimeout(150);
        const narrowBeforeFit = await measureCompactPanelState(page);
        expect(narrowBeforeFit.panelFound).toBe(true);
        expect(narrowBeforeFit.scrollable).toBe(true);
        expect(narrowBeforeFit.ids).toEqual(wideAfterPan.ids);
        expect(narrowBeforeFit.selected).toEqual(wideAfterPan.selected);
        expect(narrowBeforeFit.translates.every(([, translate]) => translate === "none")).toBe(
          true,
        );
        expect(narrowBeforeFit.window).toEqual(wideAfterPan.window);
        await capture(page, testInfo, `r4-breakpoint-${input}-before-fit`);
        await fit.click();
        await page.waitForTimeout(120);
        const compact = await exerciseCompactPanel(
          page,
          testInfo,
          `breakpoint-${input}`,
          input,
          input === "touch" ? { framePacedTouch: true } : undefined,
        );
        await saveEvidence(testInfo, `r4-breakpoint-${input}`, {
          input,
          method: input === "touch" ? "cdp-touch-single-finger" : "mouse-wheel",
          widePan: {
            point: pan.point,
            delta: pan.delta,
            before: wideBefore,
            after: wideAfterPan,
            shift: [
              wideAfterPan.cardRelative[0] - wideBefore.cardRelative[0],
              wideAfterPan.cardRelative[1] - wideBefore.cardRelative[1],
            ],
            touchEvents,
          },
          narrowBeforeFit,
          compact,
        });
      });
    });
  }

  compactScrollTest(
    "targeted actual app direct compact panel scroll control for touch and trackpad",
    async ({ page }, testInfo) => {
      test.setTimeout(120_000);
      await withOrchestrationPanel(page, async ({ repoPath }) => {
        const content = workflowSource({
          version: 1,
          nodes: [
            {
              kind: "user-input",
              id: "seed",
              label: "Seed step",
              question: "Seed?",
              output: "seed.txt",
            },
            {
              kind: "condition",
              id: "check",
              label: "Check answer",
              condition: { file: "seed.txt", equals: "x" },
              whenTrue: [
                {
                  kind: "user-input",
                  id: "yes",
                  label: "Yes branch",
                  question: "Yes?",
                  output: "yes.txt",
                },
              ],
              otherwise: [],
            },
          ],
        });
        await writeFile(path.join(repoPath, "direct-compact-control.py"), content);
        await page.setViewportSize({ width: 390, height: 620 });
        await submitMessage(page, "/run-workflow direct-compact-control.py");
        await page.getByRole("button", { name: "Expand workflow graph" }).click();
        await page.getByRole("button", { name: "Fit", exact: true }).click();
        await page.waitForTimeout(120);
        const beforeFit = await measureCompactPanelState(page);
        expect(beforeFit.panelFound).toBe(true);
        expect(beforeFit.scrollable).toBe(true);
        expect(beforeFit.selected).toEqual([]);
        expect(beforeFit.translates.every(([, translate]) => translate === "none")).toBe(true);
        await capture(page, testInfo, "r4-direct-compact-before-fit");
        const wheel = await exerciseCompactPanel(page, testInfo, "direct-compact", "wheel");
        const touch = await exerciseCompactPanel(page, testInfo, "direct-compact", "touch");
        await saveEvidence(testInfo, "r4-direct-compact-control", { beforeFit, wheel, touch });
      });
    },
  );

  for (const input of ["wheel", "touch"] as const) {
    test(`targeted actual app pre-fit compact first input for ${input}`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(120_000);
      await withOrchestrationPanel(page, async ({ repoPath }) => {
        const content = workflowSource({
          version: 1,
          nodes: [
            {
              kind: "user-input",
              id: "seed",
              label: "Seed step",
              question: "Seed?",
              output: "seed.txt",
            },
            {
              kind: "condition",
              id: "check",
              label: "Check answer",
              condition: { file: "seed.txt", equals: "x" },
              whenTrue: [
                {
                  kind: "user-input",
                  id: "yes",
                  label: "Yes branch",
                  question: "Yes?",
                  output: "yes.txt",
                },
              ],
              otherwise: [],
            },
          ],
        });
        await writeFile(path.join(repoPath, `prefit-${input}.py`), content);
        await page.setViewportSize(WIDE);
        await submitMessage(page, `/run-workflow prefit-${input}.py`);
        await page.getByRole("button", { name: "Expand workflow graph" }).click();
        const fit = page.getByRole("button", { name: "Fit", exact: true });
        await fit.click();
        const canvas = page.getByTestId("workflow-canvas");
        await canvas.scrollIntoViewIfNeeded();
        const wideBefore = await measureCompactPanelState(page);
        const point = await canvas.evaluate((element) => {
          const el = element as HTMLElement;
          const blocked =
            '[id^="workflow-card:"], [id^="workflow-branch:"], button, [role="button"], input, textarea, select, [role="slider"]';
          const view = el.getBoundingClientRect();
          for (const fy of [0.4, 0.55, 0.3, 0.7])
            for (const fx of [0.08, 0.15, 0.25, 0.4, 0.55, 0.7, 0.85]) {
              const candidate = {
                x: view.left + view.width * fx,
                y: view.top + view.height * fy,
              };
              const target = document.elementFromPoint(candidate.x, candidate.y);
              if (target && el.contains(target) && !target.closest(blocked)) return candidate;
            }
          throw new Error("No wide blank canvas point found");
        });
        const wideInputEvents: { kind: string; step?: number; deltaY?: number }[] = [];
        if (input === "wheel") {
          wideInputEvents.push({ kind: "wheel", deltaY: 90 });
          await page.mouse.move(point.x, point.y);
          await page.mouse.wheel(0, 90);
        } else {
          wideInputEvents.push({ kind: "touch-start" });
          const cdp = await page.context().newCDPSession(page);
          try {
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [{ x: point.x, y: point.y, id: 1 }],
            });
            for (let step = 1; step <= 8; step += 1) {
              wideInputEvents.push({ kind: "touch-move", step, deltaY: -12 });
              await cdp.send("Input.dispatchTouchEvent", {
                type: "touchMove",
                touchPoints: [{ x: point.x, y: point.y - step * 12, id: 1 }],
              });
              await page.waitForTimeout(8);
            }
            wideInputEvents.push({ kind: "touch-end" });
            await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          } finally {
            await cdp.detach();
          }
        }
        await expect
          .poll(async () => {
            const state = await measureCompactPanelState(page);
            return Math.hypot(
              state.cardRelative[0] - wideBefore.cardRelative[0],
              state.cardRelative[1] - wideBefore.cardRelative[1],
            );
          })
          .toBeGreaterThan(20);
        const wideAfterPan = await measureCompactPanelState(page);
        expect(wideAfterPan.scale).toBe(wideBefore.scale);
        expect(wideAfterPan.ids).toEqual(wideBefore.ids);
        expect(wideAfterPan.ancestors).toEqual(wideBefore.ancestors);
        expect(wideAfterPan.window).toEqual(wideBefore.window);
        expect(wideAfterPan.canvas).toEqual(wideBefore.canvas);
        for (const [index, offset] of wideAfterPan.offsets.entries()) {
          const base = wideBefore.offsets[index]!;
          expect(offset.id).toBe(base.id);
          expect(Math.abs(offset.x - base.x)).toBeLessThan(0.05);
          expect(Math.abs(offset.y - base.y)).toBeLessThan(0.05);
          expect(Math.abs(offset.width - base.width)).toBeLessThan(0.05);
          expect(Math.abs(offset.height - base.height)).toBeLessThan(0.05);
        }
        const widePan = {
          point,
          before: wideBefore,
          after: wideAfterPan,
          events: wideInputEvents,
          shift: [
            wideAfterPan.cardRelative[0] - wideBefore.cardRelative[0],
            wideAfterPan.cardRelative[1] - wideBefore.cardRelative[1],
          ],
        };
        await page.setViewportSize({ width: 390, height: 620 });
        await page.waitForTimeout(150);
        const narrowBeforePositioning = await measureCompactPanelState(page);
        expect(narrowBeforePositioning.panelFound).toBe(true);
        expect(narrowBeforePositioning.scrollable).toBe(true);
        expect(narrowBeforePositioning.ids).toEqual(wideAfterPan.ids);
        expect(narrowBeforePositioning.selected).toEqual(wideAfterPan.selected);
        expect(
          narrowBeforePositioning.translates.every(([, translate]) => translate === "none"),
        ).toBe(true);
        expect(narrowBeforePositioning.window).toEqual(wideAfterPan.window);
        const positioning = await canvas.evaluate((element) => {
          const el = element as HTMLElement;
          let panel: HTMLElement | undefined;
          for (let parent = el.parentElement; parent; parent = parent.parentElement) {
            const overflow = getComputedStyle(parent).overflowY;
            if (
              ["auto", "scroll"].includes(overflow) &&
              parent.scrollHeight > parent.clientHeight + 10
            ) {
              panel = parent;
              break;
            }
          }
          if (!panel) throw new Error("The compact workflow panel is not scrollable");
          const view = el.getBoundingClientRect();
          const panelRect = panel.getBoundingClientRect();
          const maxTop = panel.scrollHeight - panel.clientHeight;
          const before = panel.scrollTop;
          const desired =
            before + (view.top - panelRect.top) - (panel.clientHeight - view.height) / 2;
          const target = Math.max(0, Math.min(Math.max(0, maxTop - 100), Math.round(desired)));
          panel.scrollTop = target;
          return {
            before,
            target,
            after: panel.scrollTop,
            maxTop,
            clientHeight: panel.clientHeight,
            scrollHeight: panel.scrollHeight,
            desired,
            canvasBefore: [view.x, view.y, view.width, view.height],
            panelRectBefore: [panelRect.x, panelRect.y, panelRect.width, panelRect.height],
          };
        });
        await page.waitForTimeout(80);
        expect(positioning.after).toBe(positioning.target);
        expect(positioning.maxTop - positioning.after).toBeGreaterThan(60);
        await exercisePreFitCompactInput(
          page,
          testInfo,
          input,
          widePan,
          narrowBeforePositioning,
          positioning,
        );
      });
    });
  }
});

async function r22Runs(
  client: Awaited<ReturnType<typeof seedWorkspace>>["client"],
  agentId: string,
) {
  return listRuns.output.parse(
    await client.invokePluginRpc("agent-orchestration", listRuns.name, { agentId }),
  ).runs;
}

async function r22Inspect(
  client: Awaited<ReturnType<typeof seedWorkspace>>["client"],
  agentId: string,
  runId: string,
) {
  return inspect.output.parse(
    await client.invokePluginRpc("agent-orchestration", inspect.name, { agentId, runId }),
  ).run!;
}

function r22Tab(page: Page, workflowName: string, runId: string) {
  return page
    .getByRole("button", {
      name: new RegExp(`${workflowName} · .*${runId.slice(0, 8)}`),
    })
    .filter({ visible: true })
    .first();
}

async function r22CloseOrchestrationTab(page: Page) {
  const tab = page
    .getByTestId(/^workspace-tab-plugin_agent_.*_orchestration_/)
    .filter({ visible: true })
    .first();
  await tab.hover();
  const close = page
    .getByTestId(/^workspace-plugin-close-/)
    .filter({ visible: true })
    .first();
  await close.click();
  await expect(tab).toHaveCount(0);
}

async function r22OpenConversation(page: Page, agentId: string, routeUrl?: string) {
  const composer = () =>
    page.getByRole("textbox", { name: "Message agent..." }).filter({ visible: true }).first();
  const tab = page.getByTestId(`workspace-tab-agent_${agentId}`).filter({ visible: true }).first();
  if ((await tab.count()) > 0) {
    await tab.click();
  } else {
    const back = page
      .getByRole("button", { name: "Back", exact: true })
      .filter({ visible: true })
      .first();
    if ((await back.count()) > 0) {
      await back.click();
    } else {
      if (routeUrl) {
        await page.evaluate((url) => {
          window.history.pushState(null, "", url);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }, routeUrl);
      } else {
        await page.goBack().catch(() => undefined);
      }
      const trigger = page
        .getByTestId("workspace-tab-switcher-trigger")
        .filter({ visible: true })
        .first();
      if (
        !(await composer()
          .isVisible()
          .catch(() => false)) &&
        (await trigger.count()) > 0
      ) {
        await trigger.click();
        const option = page.getByText("Agent", { exact: true }).filter({ visible: true }).first();
        if ((await option.count()) > 0) await option.click();
      }
    }
  }
  await expect(composer()).toBeVisible({ timeout: 30_000 });
}

test("R22 same conversation keeps both runs across reopen and reconnect", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const gate = await installDaemonWebSocketGate(page);
  await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
    const plugin = "agent-orchestration";
    const bareRoot = await mkdtemp(path.join(tmpdir(), "r22-delivery-bare-"));
    const bare = path.join(bareRoot, "remote.git");
    execFileSync("git", ["init", "--bare", bare], { cwd: repoPath });
    try {
      execFileSync("git", ["remote", "remove", "fork"], { cwd: repoPath, stdio: "ignore" });
    } catch {
      // no prior fork remote
    }
    execFileSync("git", ["remote", "add", "fork", bare], { cwd: repoPath });
    try {
      await writeFile(
        path.join(repoPath, "delivery-a.py"),
        workflowSource({
          version: 1,
          autoOptimize: false,
          nodes: [
            {
              kind: "approval",
              id: "request",
              label: "Request",
              question: "Delivery?",
              fields: [
                {
                  key: "delivery",
                  label: "Delivery",
                  type: "choice",
                  required: true,
                  options: ["仅保留本地修改", "提交到本地分支", "提交并推送到 fork/main"],
                },
              ],
              onReject: "stop",
              output: "request.json",
            },
            {
              kind: "approval",
              id: "accept",
              label: "Accept",
              question: "Continue after delivery?",
              output: "acceptance.json",
            },
            { kind: "end", id: "end", label: "Delivery A" },
          ],
        }),
      );
      await submitMessage(page, "/run-workflow delivery-a.py");
      await page.getByRole("button", { name: "Approve and run", exact: true }).click();
      await expect
        .poll(
          async () =>
            (
              await r22Inspect(client, agentId, (await r22Runs(client, agentId))[0]!.runId)
            ).execution?.find((step) => step.nodeId === "request")?.status,
        )
        .toBe("waiting");
      const a = (await r22Runs(client, agentId))[0]!;
      await client.invokePluginRpc(plugin, answerInput.name, {
        agentId,
        runId: a.runId,
        node: "request",
        answer: JSON.stringify({
          approved: true,
          values: { delivery: "提交并推送到 fork/main" },
        }),
      });
      await expect
        .poll(async () => (await r22Inspect(client, agentId, a.runId)).delivery?.status)
        .toBe("pending-push-confirmation");
      await writeFile(
        path.join(repoPath, "flow-b.py"),
        workflowSource({
          version: 1,
          autoOptimize: false,
          nodes: [{ kind: "end", id: "end", label: "Flow B" }],
        }),
      );
      await r22OpenConversation(page, agentId);
      await submitMessage(page, "/run-workflow flow-b.py");
      await page.getByRole("button", { name: "Approve and run", exact: true }).click();
      await expect
        .poll(
          async () =>
            (await r22Runs(client, agentId)).find((entry) => entry.workflowName === "Flow B")
              ?.status,
        )
        .toBe("done");
      const runs = await r22Runs(client, agentId);
      const aEntry = runs.find((entry) => entry.runId === a.runId)!;
      const bEntry = runs.find((entry) => entry.workflowName === "Flow B")!;
      expect(aEntry).toMatchObject({
        workflowName: "Delivery A",
        status: "running",
        waitingForUser: true,
        pendingCount: 1,
      });
      expect(bEntry).toMatchObject({ status: "done", pendingCount: 0 });
      const tabA = r22Tab(page, "Delivery A", a.runId);
      const tabB = r22Tab(page, "Flow B", bEntry.runId);
      await expect(tabA).toBeVisible();
      await expect(tabB).toBeVisible();
      expect(aEntry.waitingStatus).toBe("approval");
      await expect(tabA).toContainText("Awaiting approval");
      await expect(tabA).toContainText("待办 1");
      await expect(tabB).toContainText("Completed");
      await tabA.click();
      await expect(page.getByText("delivery-a.py", { exact: true }).first()).toBeVisible();
      await tabB.click();
      await expect(page.getByText("flow-b.py", { exact: true }).first()).toBeVisible();
      await capture(page, testInfo, "r22-two-runs-wide");
      await r22CloseOrchestrationTab(page);
      await runCommand(page, "Open orchestration");
      await expect(r22Tab(page, "Delivery A", a.runId)).toBeVisible();
      await expect(r22Tab(page, "Flow B", bEntry.runId)).toBeVisible();
      await gate.drop();
      await gate.waitForBlockedConnection();
      gate.restore();
      await expect(r22Tab(page, "Delivery A", a.runId)).toBeVisible({ timeout: 30_000 });
      await expect(r22Tab(page, "Flow B", bEntry.runId)).toBeVisible({ timeout: 30_000 });
      const afterReconnect = await r22Runs(client, agentId);
      expect(afterReconnect.find((entry) => entry.runId === a.runId)).toMatchObject({
        status: "running",
        waitingForUser: true,
        pendingCount: 1,
      });
      expect(afterReconnect.find((entry) => entry.runId === bEntry.runId)?.status).toBe("done");
      const aAfter = await r22Inspect(client, agentId, a.runId);
      expect(aAfter.delivery?.status).toBe("pending-push-confirmation");
      expect(aAfter.execution?.find((step) => step.nodeId === "accept")).toMatchObject({
        status: "waiting",
      });
      await page.setViewportSize({ width: 390, height: 720 });
      await page.emulateMedia({ colorScheme: "dark" });
      await r22Tab(page, "Flow B", bEntry.runId).click();
      await expect(page.getByText("flow-b.py", { exact: true }).first()).toBeVisible();
      const touchBox = await r22Tab(page, "Delivery A", a.runId).boundingBox();
      expect(touchBox).toBeTruthy();
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [
            { x: touchBox!.x + touchBox!.width / 2, y: touchBox!.y + touchBox!.height / 2 },
          ],
        });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } finally {
        await cdp.detach();
      }
      await expect(page.getByText("delivery-a.py", { exact: true }).first()).toBeVisible();
      await capture(page, testInfo, "r22-two-runs-compact-dark");
      await saveEvidence(testInfo, "r22-two-runs-evidence", {
        aRunId: a.runId,
        bRunId: bEntry.runId,
        before: { a: aEntry, b: bEntry },
        afterReconnect: {
          a: afterReconnect.find((entry) => entry.runId === a.runId),
          b: afterReconnect.find((entry) => entry.runId === bEntry.runId),
        },
        aDelivery: aAfter.delivery,
        aAccept: aAfter.execution?.find((step) => step.nodeId === "accept"),
        touchBox,
        activeTabRequest: await page
          .getByText("delivery-a.py", { exact: true })
          .first()
          .textContent(),
      });
    } finally {
      await rm(bareRoot, { recursive: true, force: true });
    }
  });
});

test("R22 selected host run isolates pending actions and late updates", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
    const plugin = "agent-orchestration";
    const script = (name: string, question: string) =>
      workflowSource({
        version: 1,
        autoOptimize: false,
        nodes: [
          {
            kind: "user-input",
            id: "ask",
            label: "Same ask",
            question,
            output: "answer.txt",
          },
          { kind: "end", id: "end", label: name },
        ],
      });
    await writeFile(path.join(repoPath, "select-a.py"), script("Run A", "Question A?"));
    await submitMessage(page, "/run-workflow select-a.py");
    await page.getByRole("button", { name: "Approve and run", exact: true }).click();
    await expect.poll(async () => (await r22Runs(client, agentId))[0]?.status).toBe("running");
    const a = (await r22Runs(client, agentId))[0]!;
    await expect
      .poll(
        async () =>
          (await r22Inspect(client, agentId, a.runId)).execution?.find(
            (step) => step.nodeId === "ask",
          )?.status,
      )
      .toBe("waiting");
    const aShared = (await r22Inspect(client, agentId, a.runId)).sharedDirectory!;
    await writeFile(path.join(aShared, "a-only.txt"), "A artifact");
    await writeFile(path.join(repoPath, "select-b.py"), script("Run B", "Question B?"));
    await r22OpenConversation(page, agentId);
    await submitMessage(page, "/run-workflow select-b.py");
    await page.getByRole("button", { name: "Approve and run", exact: true }).click();
    const findB = async () =>
      (await r22Runs(client, agentId)).find((entry) => entry.workflowName === "Run B")!;
    await expect.poll(async () => (await findB()).status).toBe("running");
    const b = await findB();
    await expect
      .poll(
        async () =>
          (await r22Inspect(client, agentId, b.runId)).execution?.find(
            (step) => step.nodeId === "ask",
          )?.status,
      )
      .toBe("waiting");
    expect(a.runId).not.toBe(b.runId);
    expect(
      (await r22Runs(client, agentId)).filter((entry) => entry.waitingStatus === "input"),
    ).toHaveLength(2);
    const bShared = (await r22Inspect(client, agentId, b.runId)).sharedDirectory!;
    await writeFile(path.join(bShared, "b-only.txt"), "B artifact");
    const tabA = r22Tab(page, "Run A", a.runId);
    const tabB = r22Tab(page, "Run B", b.runId);
    await expect(tabA).toBeVisible();
    await expect(tabB).toBeVisible();
    const pendingCard = () =>
      page.getByTestId("workflow-panel-pending").filter({ visible: true }).first();
    const sharedCard = () =>
      page.getByTestId("workflow-shared-directory").filter({ visible: true }).first();
    const draftInput = () => pendingCard().getByLabel("补充输入", { exact: true }).first();
    await tabB.click();
    await expect(pendingCard().getByText("Question B?", { exact: true }).first()).toBeVisible();
    await draftInput().fill("draft B");
    await sharedCard().getByRole("button", { name: "Refresh files" }).click();
    await expect(
      sharedCard().getByRole("button", { name: "b-only.txt", exact: true }),
    ).toBeVisible();
    await tabA.click();
    await expect(pendingCard().getByText("Question A?", { exact: true }).first()).toBeVisible();
    await expect(draftInput()).toHaveValue("");
    await draftInput().fill("draft A");
    await sharedCard().getByRole("button", { name: "Refresh files" }).click();
    await expect(
      sharedCard().getByRole("button", { name: "a-only.txt", exact: true }),
    ).toBeVisible();
    await expect(sharedCard().getByRole("button", { name: "b-only.txt", exact: true })).toHaveCount(
      0,
    );
    await tabB.click();
    await expect(pendingCard().getByText("Question B?", { exact: true }).first()).toBeVisible();
    await expect(draftInput()).toHaveValue("draft B");
    await sharedCard().getByRole("button", { name: "Refresh files" }).click();
    await expect(
      sharedCard().getByRole("button", { name: "b-only.txt", exact: true }),
    ).toBeVisible();
    await expect(sharedCard().getByRole("button", { name: "a-only.txt", exact: true })).toHaveCount(
      0,
    );
    await client.invokePluginRpc(plugin, configureAutoApproval.name, {
      agentId,
      runId: a.runId,
      enabled: false,
      operations: [],
      files: [],
      environments: [],
      maxUses: 1,
    });
    await page.waitForTimeout(250);
    await expect(pendingCard().getByText("Question B?", { exact: true }).first()).toBeVisible();
    await expect(draftInput()).toHaveValue("draft B");
    await expect(
      sharedCard().getByRole("button", { name: "b-only.txt", exact: true }),
    ).toBeVisible();
    await pendingCard().getByRole("button", { name: "提交答复", exact: true }).click();
    await expect.poll(async () => (await r22Inspect(client, agentId, b.runId)).status).toBe("done");
    expect(await readFile(path.join(bShared, "answer.txt"), "utf8")).toBe("draft B");
    const aStill = await r22Inspect(client, agentId, a.runId);
    expect(aStill.status).toBe("running");
    expect(aStill.execution?.find((step) => step.nodeId === "ask")).toMatchObject({
      status: "waiting",
    });
    expect(await readFile(path.join(aShared, "a-only.txt"), "utf8")).toBe("A artifact");
    await tabA.click();
    await expect(pendingCard().getByText("Question A?", { exact: true }).first()).toBeVisible();
    await expect(draftInput()).toHaveValue("draft A");
    await expect(
      sharedCard().getByRole("button", { name: "a-only.txt", exact: true }),
    ).toBeVisible();
    await expect(sharedCard().getByRole("button", { name: "b-only.txt", exact: true })).toHaveCount(
      0,
    );
    await saveEvidence(testInfo, "r22-selected-run-evidence", {
      aRunId: a.runId,
      bRunId: b.runId,
      aQuestion: "Question A?",
      bQuestion: "Question B?",
      aDraft: "draft A",
      bDraft: "draft B",
      bAnswer: await readFile(path.join(bShared, "answer.txt"), "utf8"),
      aStatus: aStill.status,
      aAsk: aStill.execution?.find((step) => step.nodeId === "ask"),
      artifacts: {
        a: await readFile(path.join(aShared, "a-only.txt"), "utf8"),
        b: await readFile(path.join(bShared, "b-only.txt"), "utf8"),
      },
    });
    await capture(page, testInfo, "r22-selected-run-a");
    await tabB.click();
    await capture(page, testInfo, "r22-selected-run-b");
  });
});

test("R22 shared worktree warns and excludes concurrent writers", async ({ page }, testInfo) => {
  test.setTimeout(110_000);
  await withOrchestrationPanel(page, async ({ repoPath, workspaceDirectory, client, agentId }) => {
    const original = "original shared worktree content\n";
    await writeFile(path.join(repoPath, "shared-original.txt"), original);
    const writer = (name: string) =>
      workflowSource({
        version: 1,
        autoOptimize: false,
        nodes: [
          {
            kind: "create-agent",
            id: "worker",
            label: "Writer",
            access: "write",
            provider: "mock",
            model: "ten-second-stream",
          },
          {
            kind: "agent-turn",
            id: "work",
            label: "Writers",
            agent: "worker",
            prompt: "Hold the shared worktree writer lock",
          },
          { kind: "end", id: "end", label: name },
        ],
      });
    await writeFile(path.join(repoPath, "writer-a.py"), writer("Writer A"));
    await writeFile(path.join(repoPath, "writer-b.py"), writer("Writer B"));
    await submitMessage(page, "/run-workflow writer-a.py");
    await expect(page.getByRole("button", { name: "Approve and run", exact: true })).toBeVisible();
    await r22OpenConversation(page, agentId);
    await submitMessage(page, "/run-workflow writer-b.py");
    await expect(page.getByRole("button", { name: "Approve and run", exact: true })).toBeVisible();
    let runs = await r22Runs(client, agentId);
    const a = runs.find((entry) => entry.workflowName === "Writer A")!;
    const b = runs.find((entry) => entry.workflowName === "Writer B")!;
    const tabA = r22Tab(page, "Writer A", a.runId);
    const tabB = r22Tab(page, "Writer B", b.runId);
    await expect(tabA).toBeVisible();
    await expect(tabB).toBeVisible();
    const resolvedRepo = await realpath(repoPath);
    const gitRoot = (() => {
      try {
        return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: resolvedRepo })
          .toString()
          .trim();
      } catch {
        return "";
      }
    })();
    const canonicalRoot = gitRoot ? await realpath(gitRoot) : resolvedRepo;
    const writersDir = path.join(
      process.env.E2E_PASEO_HOME!,
      "plugin-settings",
      "agent-orchestration",
      "data",
      "workspace-writers",
    );
    const expectedLockName = createHash("sha256").update(canonicalRoot).digest("hex");
    const lockFile = path.join(writersDir, expectedLockName);
    const readLocks = async () => {
      try {
        const names = (await readdir(writersDir)).filter((name) => /^[a-f0-9]{64}$/.test(name));
        const entries: Array<{ name: string; owner: string }> = [];
        for (const name of names) {
          try {
            entries.push({
              name,
              owner: (await readFile(path.join(writersDir, name), "utf8")).trim(),
            });
          } catch {
            // The lock can disappear between readdir and read while releasing.
          }
        }
        return entries;
      } catch {
        return [];
      }
    };
    const readLock = async () =>
      (await readLocks())
        .map((entry) => entry.owner)
        .filter(Boolean)
        .join("\n");
    const catalogProbe = (
      client as unknown as {
        listProviderModels?: (provider: string, options?: { cwd?: string }) => Promise<unknown>;
      }
    ).listProviderModels;
    const catalog = catalogProbe
      ? await catalogProbe("mock", { cwd: repoPath }).catch((error) => ({ error: String(error) }))
      : { error: "listProviderModels unavailable" };
    const preApproval = await r22Inspect(client, agentId, a.runId);
    await tabA.click();
    await page.getByRole("button", { name: "Approve and run", exact: true }).click();
    await expect
      .poll(
        async () => {
          const [inspection, locks] = await Promise.all([
            r22Inspect(client, agentId, a.runId),
            readLocks(),
          ]);
          const owner = locks
            .map((entry) => entry.owner)
            .filter(Boolean)
            .join("|");
          if (inspection.status === "failed" || inspection.error) {
            return `FAILED status=${inspection.status} error=${inspection.error} locks=${owner}`;
          }
          if (owner.includes(`${a.runId}:work`)) return owner;
          const work = inspection.execution?.find((step) => step.nodeId === "work");
          return `status=${inspection.status} work=${work?.status ?? "missing"} error=${inspection.error ?? ""} locks=${owner}`;
        },
        { timeout: 30_000 },
      )
      .toContain(`${a.runId}:work`);
    await expect
      .poll(
        async () =>
          (await readLocks()).some(
            (entry) => entry.name === expectedLockName && entry.owner === `${a.runId}:work`,
          ),
        { timeout: 5_000 },
      )
      .toBe(true);
    const postApproval = await r22Inspect(client, agentId, a.runId);
    await tabB.click();
    await page.getByRole("button", { name: "Approve and run", exact: true }).click();
    const samples: Array<{
      at: number;
      lock: string;
      aStatus: string;
      bStatus: string;
      aWork: string;
      bWork: string;
      original: string;
    }> = [];
    let sawConflict = false;
    let lockSeenA = false;
    let lockSeenB = false;
    const started = Date.now();
    while (Date.now() - started < 80_000) {
      const [lock, aRun, bRun] = await Promise.all([
        readLock(),
        r22Inspect(client, agentId, a.runId),
        r22Inspect(client, agentId, b.runId),
      ]);
      const aWork = aRun.execution?.find((step) => step.nodeId === "work");
      const bWork = bRun.execution?.find((step) => step.nodeId === "work");
      samples.push({
        at: Date.now() - started,
        lock: lock.trim(),
        aStatus: aRun.status,
        bStatus: bRun.status,
        aWork: aWork?.status ?? "missing",
        bWork: bWork?.status ?? "missing",
        original: await readFile(path.join(repoPath, "shared-original.txt"), "utf8"),
      });
      if (lock.includes(a.runId)) lockSeenA = true;
      if (lock.includes(b.runId)) lockSeenB = true;
      if (lock.includes(a.runId) && bWork && bWork.status !== "done") {
        expect(bWork.status).not.toBe("done");
      }
      const [aRunNow, bRunNow] = [aRun, bRun];
      if (
        aRunNow.status === "running" &&
        bRunNow.status === "running" &&
        samples.at(-1)?.at !== undefined
      ) {
        // conflict indicator is rendered in the panel run rows while both are active
        const text = await page.locator("body").innerText();
        if (text.includes("写入冲突")) sawConflict = true;
      }
      if (aRun.status === "done" && bRun.status === "done") break;
      await page.waitForTimeout(150);
    }
    runs = await r22Runs(client, agentId);
    expect(runs.find((entry) => entry.runId === a.runId)?.status).toBe("done");
    expect(runs.find((entry) => entry.runId === b.runId)?.status).toBe("done");
    expect(lockSeenA).toBe(true);
    expect(lockSeenB).toBe(true);
    expect(sawConflict).toBe(true);
    expect(samples.every((sample) => sample.original === original)).toBe(true);
    const lockOwners = samples.map((sample) => sample.lock).filter(Boolean);
    for (const owner of lockOwners) {
      expect(owner === `${a.runId}:work` || owner === `${b.runId}:work`).toBe(true);
    }
    const aLockIndexes = samples.flatMap((sample, index) =>
      sample.lock.includes(a.runId) ? [index] : [],
    );
    const bLockIndexes = samples.flatMap((sample, index) =>
      sample.lock.includes(b.runId) ? [index] : [],
    );
    expect(aLockIndexes.length).toBeGreaterThan(0);
    expect(bLockIndexes.length).toBeGreaterThan(0);
    expect(Math.max(...aLockIndexes)).toBeLessThan(Math.min(...bLockIndexes));
    expect(
      samples.some((sample) => sample.lock.includes(a.runId) && sample.bWork === "queued"),
    ).toBe(true);
    await expect.poll(readLock).toBe("");
    await expect(tabA).not.toContainText("写入冲突");
    await expect(tabB).not.toContainText("写入冲突");
    await saveEvidence(testInfo, "r22-shared-worktree-evidence", {
      aRunId: a.runId,
      bRunId: b.runId,
      lockFile,
      writersDir,
      resolvedRepo,
      workspaceDirectory,
      canonicalRoot,
      catalog,
      preApprovalStatus: preApproval.status,
      postApprovalStatus: postApproval.status,
      postApprovalWork: postApproval.execution?.find((step) => step.nodeId === "work"),
      lockOwners: [...new Set(lockOwners)],
      aLockStart: Math.min(...aLockIndexes),
      aLockEnd: Math.max(...aLockIndexes),
      bLockStart: Math.min(...bLockIndexes),
      bLockEnd: Math.max(...bLockIndexes),
      sawConflict,
      originalUnchanged: samples.every((sample) => sample.original === original),
      samples,
    });
    await capture(page, testInfo, "r22-shared-worktree-done");
  });
});

async function r24TouchTap(page: Page, locator: ReturnType<Page["locator"]>) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error("R24 touch target has no box");
  const cdp = await page.context().newCDPSession(page);
  try {
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [point],
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await cdp.detach();
  }
}

async function r24TouchScroll(page: Page, locator: ReturnType<Page["locator"]>, distance: number) {
  const box = await locator.boundingBox();
  if (!box) throw new Error("R24 touch scroll target has no box");
  const cdp = await page.context().newCDPSession(page);
  try {
    const x = box.x + box.width / 2;
    const startY = Math.min(box.y + box.height - 12, box.y + box.height * 0.75);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y: startY }],
    });
    for (let step = 1; step <= 6; step += 1) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y: startY - (distance * step) / 6 }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

interface R24StoredPane {
  id: string;
  focusedTabId: string | null;
  tabIds: string[];
  tabs?: {
    tabId: string;
    target: { kind: string; agentId?: string; pluginId?: string; panelId?: string };
  }[];
}

type R24StoredNode =
  | { kind: "pane"; pane: R24StoredPane }
  | { kind: "group"; group: { children: R24StoredNode[] } };

async function r24ReadAgentTabs(page: Page, workspaceId: string, agentId: string) {
  const raw = await page.evaluate(() => localStorage.getItem("workspace-layout-state"));
  if (!raw) return null;
  const layouts: Record<string, { root: R24StoredNode; focusedPaneId: string | null }> =
    JSON.parse(raw).state.layoutByWorkspace;
  const keys = Object.keys(layouts).filter(
    (key) => key.slice(key.indexOf(":") + 1) === workspaceId,
  );
  if (keys.length !== 1) return null;
  const workspaceKey = keys[0];
  const layout = layouts[workspaceKey];
  function panes(node: R24StoredNode): R24StoredPane[] {
    return node.kind === "pane" ? [node.pane] : node.group.children.flatMap(panes);
  }
  const all = panes(layout.root);
  const tabs = all
    .flatMap((pane) => pane.tabs ?? [])
    .filter((tab) => tab.target.agentId === agentId);
  const chats = tabs.filter((tab) => tab.target.kind === "agent");
  const panels = tabs.filter(
    ({ target }) =>
      target.kind === "plugin" &&
      target.pluginId === "agent-orchestration" &&
      target.panelId === "orchestration",
  );
  return {
    workspaceKey,
    ids: all.flatMap((pane) => pane.tabIds).sort(),
    focused: all.find((pane) => pane.id === layout.focusedPaneId)?.focusedTabId,
    chat: chats.length === 1 ? chats[0].tabId : null,
    panel: panels.length === 1 ? panels[0].tabId : null,
  };
}

interface R24ChatReturn {
  input: string;
  original: string;
  focused: string;
  pointer: string;
}

async function r24RunDetailsLifecycle(
  page: Page,
  testInfo: TestInfo,
  layout: "wide" | "narrow",
  returns: R24ChatReturn[] = [],
) {
  test.setTimeout(120_000);
  let confirmation: unknown;
  const narrow = layout === "narrow";
  await page.emulateMedia({ colorScheme: "dark" });
  await withOrchestrationPanel(
    page,
    async ({ repoPath, client, agentId, workspaceId }) => {
      const script = workflowSource({
        version: 1,
        autoOptimize: false,
        nodes: [
          {
            kind: "user-input",
            id: "history",
            label: "History check",
            question: "History question?",
            output: "history.txt",
          },
          {
            kind: "parallel",
            id: "split",
            label: "Parallel review",
            branches: [
              [
                {
                  kind: "approval",
                  id: "primary",
                  label: "Primary approval",
                  question: "Approve long request?",
                  inputs: ["long.md"],
                  output: "primary.json",
                  fields: [
                    { key: "note", label: "Approval note", type: "text" },
                    {
                      key: "scope",
                      label: "Rollout scope",
                      type: "choice",
                      options: ["Pilot", "Everyone"],
                    },
                  ],
                },
              ],
              [
                {
                  kind: "user-input",
                  id: "other",
                  label: "Parallel B",
                  question: "Parallel question B?",
                  output: "other.txt",
                },
              ],
            ],
          },
        ],
      });
      await writeFile(path.join(repoPath, "r24-details.py"), script);
      if (narrow) {
        await client.invokePluginRpc("agent-orchestration", launch.name, {
          agentId,
          mode: "workflow",
          request: "r24-details",
          script,
        });
        const launched = await r22Inspect(
          client,
          agentId,
          (await r22Runs(client, agentId))[0]!.runId,
        );
        await client.invokePluginRpc("agent-orchestration", approveRpc.name, {
          agentId,
          runId: launched.id,
          digest: launched.digest,
        });
      } else {
        await submitMessage(page, "/run-workflow r24-details.py");
        await page.getByRole("button", { name: "Approve and run", exact: true }).click();
      }
      const currentRun = async () => (await r22Runs(client, agentId))[0]!;
      await expect
        .poll(async () => {
          const entry = (await r22Runs(client, agentId))[0];
          if (!entry) return "missing";
          return (await r22Inspect(client, agentId, entry.runId)).execution?.find(
            (step) => step.nodeId === "history",
          )?.status;
        })
        .toBe("waiting");
      const runId = (await currentRun()).runId;
      const shared = (await r22Inspect(client, agentId, runId)).sharedDirectory!;
      const longMaterial = Array.from(
        { length: 90 },
        (_, index) => `Long material line ${index + 1}: ${"review context ".repeat(10)}`,
      ).join("\n");
      await writeFile(path.join(shared, "long.md"), longMaterial);
      const reviewTabs = () => page.getByTestId(/^workspace-tab-plugin_.*_workflow-review_/);
      const compactTabCount = async () => {
        const label = await page
          .getByTestId("workspace-tab-switcher-trigger")
          .filter({ visible: true })
          .first()
          .getAttribute("aria-label");
        const match = label?.match(/\((\d+) open\)/);
        if (!match) throw new Error("Missing compact tab count: " + (label ?? ""));
        return Number(match[1]);
      };
      const orchestrationTab = () =>
        page
          .getByTestId(/^workspace-tab-plugin_agent_.*_orchestration_/)
          .filter({ visible: true })
          .first();
      expect(await reviewTabs().count()).toBe(0);
      if (!narrow) await r22OpenConversation(page, agentId);
      const composer = page
        .getByRole("textbox", { name: "Message agent..." })
        .filter({ visible: true })
        .first();
      await composer.fill("chat draft stays");
      const readTabs = () => r24ReadAgentTabs(page, workspaceId, agentId);
      let originalChat: Awaited<ReturnType<typeof readTabs>> = null;
      if (narrow) {
        await expect
          .poll(async () => {
            const state = await readTabs();
            return !!state?.chat && state.focused === state.chat;
          })
          .toBe(true);
        originalChat = await readTabs();
      }
      const footer = page.getByTestId("workflow-chat-footer").filter({ visible: true }).first();
      if (narrow) {
        const collapsed = footer.getByRole("button", { name: /待处理 · 1/ });
        if ((await collapsed.count()) > 0) await r24TouchTap(page, collapsed.first());
      }
      await expect(footer.getByText("History question?", { exact: true }).first()).toBeVisible();
      const footerInput = footer.getByLabel("补充输入", { exact: true }).first();
      await footerInput.fill("shared footer draft");
      if (narrow) await runCommand(page, "Open orchestration");
      else await orchestrationTab().click();
      const panelPending = () =>
        page.getByTestId("workflow-panel-pending").filter({ visible: true }).first();
      await expect(panelPending().getByLabel("补充输入", { exact: true }).first()).toHaveValue(
        "shared footer draft",
      );
      const baseTabCount = narrow ? await compactTabCount() : 0;
      const reviewButton = (title: string) =>
        page.getByRole("button", { name: `Review · ${title}`, exact: true });
      const trace = narrow
        ? await page.evaluateHandle(
            ({ agentId: historyAgentId, runId: historyRunId }) => {
              const events: unknown[] = [];
              const scheduled = new Map<number, string>();
              const request = window.requestAnimationFrame;
              const cancel = window.cancelAnimationFrame;
              const readPanes = () => {
                const raw = localStorage.getItem("workspace-layout-state");
                if (!raw) return [];
                const panes: unknown[] = [];
                const visit = (value: unknown) => {
                  if (!value || typeof value !== "object") return;
                  if (
                    "tabIds" in value &&
                    Array.isArray(value.tabIds) &&
                    value.tabIds.some(
                      (id) =>
                        String(id).includes(historyAgentId) || String(id).includes(historyRunId),
                    )
                  ) {
                    panes.push({
                      ids: value.tabIds,
                      focused: "focusedTabId" in value ? value.focusedTabId : null,
                      tabs:
                        "tabs" in value && Array.isArray(value.tabs)
                          ? value.tabs.map((tab) => ({
                              id: tab.tabId,
                              panel: tab.target?.panelId,
                              node: tab.target?.params?.node,
                              pinned: tab.pinned ?? null,
                              modified: tab.modified ?? null,
                            }))
                          : [],
                    });
                  }
                  for (const child of Object.values(value)) visit(child);
                };
                visit(JSON.parse(raw).state?.layoutByWorkspace);
                return panes;
              };
              const mark = (phase: string) =>
                events.push({
                  phase,
                  agentId: historyAgentId,
                  runId: historyRunId,
                  node: "history",
                  at: performance.now(),
                  panes: readPanes(),
                  focus: document.activeElement?.getAttribute("data-testid"),
                  tabs: Array.from(
                    document.querySelectorAll('[data-testid^="workspace-tab-"]'),
                    (el) => ({
                      id: el.getAttribute("data-testid"),
                      label: el.getAttribute("aria-label"),
                      selected: el.getAttribute("aria-selected"),
                      pinned: el.getAttribute("data-pinned"),
                    }),
                  ),
                });
              window.requestAnimationFrame = (callback) => {
                const source = Function.prototype.toString.call(callback);
                if (!/focusedAtDone|focusedTabId|\.close\(/.test(source))
                  return request.call(window, callback);
                const id = request.call(window, (time) => {
                  scheduled.delete(id);
                  mark("close-frame-start-" + id);
                  try {
                    callback(time);
                  } finally {
                    mark("close-frame-end-" + id);
                  }
                });
                scheduled.set(id, source);
                events.push({
                  phase: "close-enqueued",
                  id,
                  at: performance.now(),
                  stack: new Error().stack,
                });
                return id;
              };
              window.cancelAnimationFrame = (id) => {
                if (typeof id === "number" && scheduled.delete(id))
                  events.push({
                    phase: "close-canceled",
                    id,
                    at: performance.now(),
                    stack: new Error().stack,
                  });
                cancel.call(window, id);
              };
              const original = Storage.prototype.setItem;
              Storage.prototype.setItem = function (key, value) {
                original.call(this, key, value);
                if (key === "workspace-layout-state") {
                  events.push({
                    phase: "layout-write",
                    at: performance.now(),
                    stack: new Error().stack,
                  });
                  mark("layout-saved");
                }
              };
              mark("before-open");
              return {
                mark,
                finish: () => {
                  window.requestAnimationFrame = request;
                  window.cancelAnimationFrame = cancel;
                  Storage.prototype.setItem = original;
                  mark("end");
                  return events;
                },
              };
            },
            { agentId, runId },
          )
        : null;
      const markHistory = async (phase: string) => {
        if (trace) await trace.evaluate((log, label) => log.mark(label), phase);
      };
      const review = page.getByTestId("workflow-review").filter({ visible: true }).first();
      try {
        if (narrow) {
          await r24TouchTap(page, reviewButton("History check"));
        } else {
          await reviewButton("History check").click();
        }
        await expect(review).toBeVisible();
        await markHistory("opened");
        if (!narrow) expect(await reviewTabs().count()).toBe(1);
        await review.getByLabel("Workflow answer").fill("history tab draft");
        await review.getByRole("button", { name: "Back to workflow" }).click();
        await markHistory("returned");
        await reviewButton("History check").click();
        await expect(review.getByLabel("Workflow answer")).toHaveValue("history tab draft");
        await markHistory("reopened");
        if (!narrow) expect(await reviewTabs().count()).toBe(1);
        await review.getByRole("button", { name: "Back to workflow" }).click();
        await panelPending()
          .getByLabel("补充输入", { exact: true })
          .first()
          .fill("history submitted");
        await markHistory("before-submit");
        await panelPending().getByRole("button", { name: "提交答复", exact: true }).click();
        await markHistory("submitted");
        await expect
          .poll(
            async () =>
              (await r22Inspect(client, agentId, runId)).execution?.find(
                (step) => step.nodeId === "primary",
              )?.status,
          )
          .toBe("waiting");
        await expect
          .poll(
            async () =>
              (await r22Inspect(client, agentId, runId)).execution?.find(
                (step) => step.nodeId === "other",
              )?.status,
          )
          .toBe("waiting");
        if (narrow) {
          await trace?.evaluate((log) => {
            log.mark("confirmed");
            requestAnimationFrame(() => log.mark("confirmed-frame"));
          });
          await expect(page.getByTestId("workflow-review").filter({ visible: true })).toHaveCount(
            0,
          );
          await expect.poll(compactTabCount).toBe(baseTabCount);
        } else {
          await expect(reviewTabs()).toHaveCount(0);
        }
      } finally {
        if (trace) {
          const events = await trace.evaluate((log) => log.finish());
          await saveEvidence(testInfo, "r24-history-tabs", events);
          await trace.dispose();
        }
      }
      const openHistoryResponse = async () => {
        const completed = page
          .getByRole("button", { name: /^Completed steps/ })
          .filter({ visible: true });
        await expect(completed).toBeVisible();
        await expect(completed).toHaveAttribute("aria-expanded", /^(true|false)$/);
        if ((await completed.getAttribute("aria-expanded")) === "false") await completed.click();
        await expect(completed).toHaveAttribute("aria-expanded", "true");
        const history = page.getByTestId("workflow-step-history").filter({ visible: true });
        await expect(history).toContainText("History check");
        await history.getByRole("button", { name: "View response", exact: true }).click();
      };
      await openHistoryResponse();
      const historyTab = reviewTabs().filter({ hasText: "History check" }).first();
      const historyTabId = narrow ? undefined : await historyTab.getAttribute("data-testid");
      if (!narrow && !historyTabId) throw new Error("R24 history review tab is missing");
      const historyReview = page.getByTestId("workflow-review").filter({ visible: true }).first();
      await expect(historyReview.getByText("Answer submitted", { exact: true })).toBeVisible();
      if (!narrow) expect(await reviewTabs().count()).toBe(1);
      await historyReview.getByRole("button", { name: "Back to workflow" }).click();
      await reviewButton("Primary approval").click();
      const primaryReview = page.getByTestId("workflow-review").filter({ visible: true }).first();
      await expect(primaryReview.getByText("long.md", { exact: true }).first()).toBeVisible();
      const filesHeading = primaryReview.getByText("Review files", { exact: true }).first();
      const formHeading = primaryReview.getByText("Your decision", { exact: true }).first();
      await expect(filesHeading).toBeVisible();
      await expect(formHeading).toBeVisible();
      const [filesBox, formBox] = await Promise.all([
        filesHeading.boundingBox(),
        formHeading.boundingBox(),
      ]);
      if (!filesBox || !formBox) throw new Error("R24 review layout not measurable");
      if (narrow) expect(formBox.y).toBeGreaterThan(filesBox.y);
      else {
        expect(formBox.x).toBeGreaterThan(filesBox.x);
        expect(Math.abs(formBox.y - filesBox.y)).toBeLessThan(80);
      }
      await primaryReview.getByLabel("Approval note").fill("review temporary draft");
      if (!narrow) await expect(reviewTabs()).toHaveCount(2);
      await primaryReview.getByRole("button", { name: "Back to workflow" }).click();
      await panelPending().getByRole("button", { name: "Primary approval", exact: true }).click();
      await panelPending().getByLabel("Approval note", { exact: true }).fill("panel primary draft");
      const pilot = panelPending().getByRole("button", { name: "Pilot", exact: true });
      const expandMaterials = panelPending().getByRole("button", { name: "展开材料", exact: true });
      if (narrow) {
        await pilot.scrollIntoViewIfNeeded();
        const toggle = await expandMaterials.boundingBox();
        if (!toggle) throw new Error("Missing material toggle bounds");
        const hit = await pilot.evaluate((element, button) => {
          const rect = element.getBoundingClientRect();
          const target = document.elementFromPoint(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          );
          const chain: string[] = [];
          for (let node = target; node; node = node.parentElement) {
            chain.push(
              node.getAttribute("data-testid") ?? node.getAttribute("role") ?? node.tagName,
            );
          }
          const width =
            Math.min(rect.right, button.x + button.width) - Math.max(rect.left, button.x);
          const height =
            Math.min(rect.bottom, button.y + button.height) - Math.max(rect.top, button.y);
          return {
            inside: element.contains(target),
            rect: rect.toJSON(),
            target: target?.textContent?.slice(0, 60),
            chain,
            toggle: button,
            overlap: Math.max(0, width) * Math.max(0, height),
          };
        }, toggle);
        await saveEvidence(testInfo, "r24-pilot-hit", hit);
        expect(hit.overlap).toBe(0);
        expect(hit.inside).toBe(true);
        await r24TouchTap(page, pilot);
      } else await pilot.click();
      await expandMaterials.click();
      const materials = panelPending()
        .getByTestId("pending-materials-scroll")
        .filter({ visible: true })
        .first();
      await expect(materials.getByText("long.md", { exact: true })).toBeVisible();
      const materialBox = await materials.boundingBox();
      if (!materialBox) throw new Error("R24 materials not measurable");
      const materialScroll = async () =>
        materials.evaluate((element) => ({
          top: element.scrollTop,
          height: element.scrollHeight,
          client: element.clientHeight,
        }));
      await materials.evaluate((element) => {
        element.scrollTop = 0;
      });
      if (narrow) await r24TouchScroll(page, materials, Math.min(140, materialBox.height - 20));
      else {
        await page.mouse.move(
          materialBox.x + materialBox.width / 2,
          materialBox.y + materialBox.height / 2,
        );
        await page.mouse.wheel(0, 180);
      }
      await expect.poll(async () => (await materialScroll()).top).toBeGreaterThan(0);
      const touchScroll = await materialScroll();
      await materials.evaluate((element) => {
        element.scrollTop = 0;
      });
      await page.mouse.move(
        materialBox.x + materialBox.width / 2,
        materialBox.y + materialBox.height / 2,
      );
      await page.mouse.wheel(0, 150);
      await expect.poll(async () => (await materialScroll()).top).toBeGreaterThan(0);
      const trackpadScroll = await materialScroll();
      await reviewButton("Parallel B").click();
      const bReview = page.getByTestId("workflow-review").filter({ visible: true }).first();
      await bReview.getByLabel("Workflow answer").fill("B draft must stay");
      if (!narrow) await expect(reviewTabs()).toHaveCount(3);
      await bReview.getByRole("button", { name: "Back to workflow" }).click();
      if (!narrow) {
        await r22OpenConversation(page, agentId);
        await expect(composer).toHaveValue("chat draft stays");
        await orchestrationTab().click();
      }
      await panelPending().getByRole("button", { name: "Primary approval", exact: true }).click();
      const focusedBefore = narrow
        ? "compact-panel"
        : await page
            .locator('[data-testid^="workspace-tab-"][aria-selected="true"]')
            .filter({ visible: true })
            .first()
            .getAttribute("data-testid");
      const approve = panelPending().getByRole("button", { name: /^批准：/ });
      const before = await r22Inspect(client, agentId, runId);
      expect(before.execution?.find((step) => step.nodeId === "primary")?.status).toBe("waiting");
      if (!narrow) await expect(reviewTabs()).toHaveCount(3);
      if (narrow) await r24TouchTap(page, approve);
      else await approve.click();
      await expect
        .poll(
          async () =>
            (await r22Inspect(client, agentId, runId)).execution?.find(
              (step) => step.nodeId === "primary",
            )?.status,
        )
        .toBe("done");
      if (narrow) {
        await expect(page.getByTestId("workflow-review").filter({ visible: true })).toHaveCount(0);
      } else {
        await expect(reviewTabs()).toHaveCount(2);
      }
      const committed = await r22Inspect(client, agentId, runId);
      const recorded = await readFile(path.join(shared, "primary.json"), "utf8");
      expect(committed.execution?.find((step) => step.nodeId === "primary")?.answer).toBe(recorded);
      expect(committed.execution?.find((step) => step.nodeId === "other")?.status).toBe("waiting");
      confirmation = JSON.parse(recorded);
      const focusedAfter = narrow
        ? "compact-panel"
        : await page
            .locator('[data-testid^="workspace-tab-"][aria-selected="true"]')
            .filter({ visible: true })
            .first()
            .getAttribute("data-testid");
      expect(focusedAfter).toBe(focusedBefore);
      if (narrow) await reviewButton("Parallel B").click();
      else await reviewTabs().filter({ hasText: "Parallel B" }).first().click();
      await expect(bReview.getByLabel("Workflow answer")).toHaveValue("B draft must stay");
      await bReview.getByRole("button", { name: "Back to workflow" }).click();
      if (narrow) await openHistoryResponse();
      else await page.getByTestId(historyTabId!).click();
      await expect(historyReview.getByText("Answer submitted", { exact: true })).toBeVisible();
      if (narrow) {
        if (!originalChat?.chat) throw new Error("Missing original chat tab");
        const { workspaceKey, chat } = originalChat;
        await r24TouchTap(page, historyReview.getByRole("button", { name: "Back to workflow" }));
        const back = page
          .getByRole("button", { name: "Back", exact: true })
          .filter({ visible: true });
        await expect(back).toHaveCount(1);
        await expect
          .poll(async () => {
            const state = await readTabs();
            return !!state?.panel && state.focused === state.panel;
          })
          .toBe(true);
        const panelState = await readTabs();
        if (!panelState?.panel) throw new Error("Missing orchestration tab");
        expect(panelState).toMatchObject({ workspaceKey, chat, focused: panelState.panel });
        const count = await compactTabCount();
        for (const input of ["touch", "mouse", "trackpad-click"]) {
          // Revisit only the existing panel. Never reopen a review or submit again.
          if (input !== "touch") await runCommand(page, "Open orchestration");
          await expect(back).toHaveCount(1);
          await expect.poll(readTabs).toEqual(panelState);
          await back.scrollIntoViewIfNeeded();
          const hit = await back.evaluateHandle((element) => {
            const rect = element.getBoundingClientRect();
            const x = rect.x + rect.width / 2;
            const y = rect.y + rect.height / 2;
            const event = {
              x,
              y,
              inside: element.contains(document.elementFromPoint(x, y)),
              pointer: "",
            };
            element.addEventListener(
              "pointerdown",
              (e) => {
                if (e instanceof PointerEvent && e.isTrusted) event.pointer = e.pointerType;
              },
              { capture: true, once: true },
            );
            return event;
          });
          try {
            const point = await hit.jsonValue();
            expect(point.inside).toBe(true);
            if (input === "touch") await r24TouchTap(page, back);
            else if (input === "mouse") await back.click();
            // Chromium exposes a trackpad primary click as a mouse pointer.
            else await page.mouse.click(point.x, point.y);
            const { pointer } = await hit.jsonValue();
            expect(pointer).toBe(input === "touch" ? "touch" : "mouse");
            await expect.poll(readTabs).toEqual({ ...panelState, focused: chat });
            await expect.poll(compactTabCount).toBe(count);
            await expect(composer).toHaveValue("chat draft stays");
            const after = await readTabs();
            if (!after?.focused) throw new Error("Missing focused tab after Back");
            returns.push({ input, original: chat, focused: after.focused, pointer });
            await saveEvidence(testInfo, "r24-back-" + input, {
              agentId,
              workspaceKey,
              panelState,
              after,
              pointer,
              count,
              point,
            });
          } finally {
            await hit.dispose();
          }
        }
      } else {
        await r22OpenConversation(page, agentId);
      }
      await expect(composer).toHaveValue("chat draft stays");
      await saveEvidence(testInfo, "r24-details-lifecycle", {
        layout,
        confirmation,
        runId,
        materialStableHeight: materialBox.height,
        touchScroll,
        trackpadScroll,
        focusedBefore,
        focusedAfter,
        sharedDraft: "shared footer draft",
        chatDraft: "chat draft stays",
        bDraft: "B draft must stay",
        reviewTabCountAfterConfirm: narrow ? await compactTabCount() : await reviewTabs().count(),
      });
      await capture(page, testInfo, `r24-details-${layout}`);
    },
    narrow ? COMPACT : WIDE,
  );
  return confirmation;
}

test("R24 wide details reuse one tab and close only after confirmation", async ({
  page,
}, testInfo) => {
  const confirmation = await r24RunDetailsLifecycle(page, testInfo, "wide");
  expect(confirmation).toMatchObject({
    approved: true,
    values: { scope: "Pilot", note: "panel primary draft" },
  });
});

async function traceKeyboard(field: import("@playwright/test").Locator) {
  return field.evaluateHandle((input) => {
    const controller = new AbortController();
    const rect = (el: Element) => el.getBoundingClientRect().toJSON();
    const name = (el: EventTarget | null) =>
      el instanceof Element
        ? (el.getAttribute("data-testid") ?? el.getAttribute("aria-label") ?? el.tagName)
        : "viewport";
    const measure = (kind: string, event?: Event) => {
      const ancestors = [];
      const viewport = window.visualViewport;
      let top = viewport?.offsetTop ?? 0;
      let bottom = top + (viewport?.height ?? innerHeight);
      const box = input.getBoundingClientRect();
      const body = input.closest('[data-testid="pending-card-body-scroll"]');
      const material = body?.querySelector('[data-testid="pending-materials-scroll"]');
      for (let el = input.parentElement; el; el = el.parentElement) {
        const style = getComputedStyle(el);
        const bounds = el.getBoundingClientRect();
        if (style.overflowY !== "visible") {
          top = Math.max(top, bounds.top + el.clientTop);
          bottom = Math.min(bottom, bounds.top + el.clientTop + el.clientHeight);
        }
        ancestors.push({
          name: name(el),
          bounds: rect(el),
          scroll: el.scrollTop,
          max: el.scrollHeight - el.clientHeight,
          overflow: style.overflowY,
          top,
          bottom,
        });
      }
      const sticky =
        material && getComputedStyle(material).position === "sticky"
          ? material.getBoundingClientRect().bottom
          : top;
      return {
        at: performance.now(),
        kind,
        target: name(event?.target ?? null),
        targetsInput: event?.target === input,
        focus: name(document.activeElement),
        focused: document.activeElement === input,
        value: input instanceof HTMLInputElement ? input.value : null,
        materialScroll: material?.scrollTop,
        key: event instanceof KeyboardEvent ? event.key : null,
        modified:
          event instanceof KeyboardEvent
            ? event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || event.isComposing
            : null,
        prevented: event?.defaultPrevented ?? false,
        eventPhase: event?.eventPhase,
        selection:
          input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement
            ? [input.selectionStart, input.selectionEnd, input.selectionDirection]
            : null,
        inputType: event instanceof InputEvent ? event.inputType : null,
        stickyBounds: material?.parentElement?.parentElement
          ? rect(material.parentElement.parentElement)
          : null,
        viewport: [innerWidth, innerHeight, viewport?.width, viewport?.height, viewport?.offsetTop],
        field: rect(input),
        material: material ? rect(material) : null,
        ancestors,
        visible: Math.max(0, Math.min(bottom, box.bottom) - Math.max(top, sticky, box.top)),
      };
    };
    const samples: Array<
      | ReturnType<typeof measure>
      | { at: number; kind: string; element: string; requested?: number; stack?: string }
    > = [];
    const sample = (kind: string, event?: Event) => {
      samples.push(measure(kind, event));
    };
    // Observe script requests separately from browser-initiated scroll events.
    const restore: (() => void)[] = [];
    const property = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    for (let node = input.parentElement; node; node = node.parentElement) {
      if (getComputedStyle(node).overflowY === "visible") continue;
      const element = node;
      if (property?.set && !Object.hasOwn(element, "scrollTop")) {
        const forward = property.set;
        Object.defineProperty(element, "scrollTop", {
          ...property,
          set(value: number) {
            samples.push({
              at: performance.now(),
              kind: "script-scrollTop",
              element: name(element),
              requested: value,
              stack: new Error().stack,
            });
            sample("script-before");
            Reflect.apply(forward, element, [value]);
            sample("script-after");
          },
        });
        restore.push(() => {
          Reflect.deleteProperty(element, "scrollTop");
        });
      }
      for (const method of ["scroll", "scrollTo", "scrollBy", "scrollIntoView"] as const) {
        if (Object.hasOwn(element, method)) continue;
        const original = element[method];
        Object.defineProperty(element, method, {
          configurable: true,
          value: (...args: unknown[]) => {
            samples.push({
              at: performance.now(),
              kind: method,
              element: name(element),
              stack: new Error().stack,
            });
            sample("script-before");
            const result = Reflect.apply(original, element, args);
            sample("script-after");
            return result;
          },
        });
        restore.push(() => {
          Reflect.deleteProperty(element, method);
        });
      }
    }
    for (const event of [
      "keydown",
      "keyup",
      "beforeinput",
      "input",
      "focusin",
      "focusout",
      "scroll",
      "resize",
    ]) {
      window.addEventListener(
        event,
        (e) => {
          sample(event, e);
          queueMicrotask(() => sample(event + "-after", e));
          if (e instanceof KeyboardEvent || e instanceof InputEvent)
            requestAnimationFrame(() => {
              if (!controller.signal.aborted) sample(event + "-frame", e);
            });
        },
        { capture: true, passive: true, signal: controller.signal },
      );
      window.addEventListener(
        event,
        (e) => {
          sample(event + "-bubble", e);
          queueMicrotask(() => sample(event + "-dispatched", e));
        },
        { passive: true, signal: controller.signal },
      );
    }
    let frame = 0;
    const tick = () => {
      sample("frame");
      frame = requestAnimationFrame(tick);
    };
    tick();
    return (finish = true) => {
      if (!finish) {
        sample("restored");
        return samples;
      }
      cancelAnimationFrame(frame);
      controller.abort();
      for (const undo of restore) undo();
      return samples;
    };
  });
}

test("R24 wide touch and trackpad isolate material and form scrolling", async ({
  page,
}, testInfo) => {
  test.setTimeout(150_000);
  const viewport = { width: 1920, height: 1100 };
  await page.emulateMedia({ colorScheme: "dark" });
  const readings: unknown[] = [];
  const evidence = "r24-wide-gestures";
  let keyboardTrace: Awaited<ReturnType<typeof traceKeyboard>> | undefined;
  type Column = "material" | "form";
  interface Reading {
    material: number;
    form: number;
    background: Record<string, unknown>;
  }
  function verify(before: Reading, after: Reading, target: Column, moves: boolean) {
    for (const sample of [before, after]) {
      expect(Number.isFinite(sample.material) && Number.isFinite(sample.form)).toBe(true);
      for (const key of ["x", "y", "scale", "anchor", "chat"]) {
        expect(Number.isFinite(sample.background[key]), key).toBe(true);
      }
      expect(sample.background.scale).toBeGreaterThan(0);
    }
    expect(after.background).toEqual(before.background);
    const other = target === "material" ? "form" : "material";
    expect(after[other]).toBe(before[other]);
    if (moves) expect(after[target]).toBeGreaterThan(before[target]);
    else expect(after[target]).toBe(before[target]);
  }

  const synthetic = {
    material: 0,
    form: 0,
    background: { x: 1, y: 2, scale: 1, anchor: 30, chat: 500 },
  };
  const moved = { ...synthetic, material: 24 };
  await saveEvidence(testInfo, "r24-wide-probe", [synthetic, moved]);
  const probe = JSON.parse(await readFile(testInfo.outputPath("r24-wide-probe.json"), "utf8"));
  expect(probe).toEqual([synthetic, moved]);
  verify(probe[0], probe[1], "material", true);
  for (const bad of [
    synthetic,
    { ...moved, form: 1 },
    { ...moved, form: undefined },
    { ...moved, background: { ...moved.background, x: 4 } },
    { ...moved, background: { ...moved.background, scale: undefined } },
  ]) {
    expect(() => verify(synthetic, bad as Reading, "material", true)).toThrow();
  }

  await withOrchestrationPanel(
    page,
    async ({ client, agentId }) => {
      const plugin = "agent-orchestration";
      for (let i = 0; i < 8; i++) {
        await client.sendAgentMessage(agentId, "Gesture marker " + i + " " + "history ".repeat(30));
        await page.waitForTimeout(150);
      }
      const script = workflowSource({
        version: 1,
        autoOptimize: false,
        nodes: [
          {
            kind: "parallel",
            id: "reviews",
            label: "Reviews",
            branches: [
              [
                {
                  kind: "approval",
                  id: "primary",
                  label: "Gesture A",
                  question: "Approve A?",
                  inputs: ["long.md"],
                  output: "primary.json",
                  fields: Array.from({ length: 22 }, (_, i) => ({
                    key: "line" + i,
                    label: "Review line " + i,
                    type: "text" as const,
                  })),
                },
              ],
              [
                {
                  kind: "user-input",
                  id: "other",
                  label: "Gesture B",
                  question: "Answer B?",
                  output: "other.txt",
                },
              ],
            ],
          },
        ],
      });
      await client.invokePluginRpc(plugin, launch.name, {
        agentId,
        mode: "workflow",
        request: "wide gestures",
        script,
      });
      const runs = await r22Runs(client, agentId);
      expect(runs).toHaveLength(1);
      const { runId } = runs[0]!;
      const run = () => r22Inspect(client, agentId, runId);
      await client.invokePluginRpc(plugin, approveRpc.name, {
        agentId,
        runId,
        digest: (await run()).digest,
      });
      const waiting = async () =>
        (await run()).execution
          ?.filter((step) => step.status === "waiting")
          .map((step) => step.nodeId)
          .sort();
      await expect.poll(waiting).toEqual(["other", "primary"]);
      await writeFile(
        path.join((await run()).sharedDirectory!, "long.md"),
        Array.from({ length: 160 }, (_, i) => "Material paragraph " + i + " for review").join("\n"),
      );

      // Keep both selections mounted. Switching the active tab to read B would reset A's scroll.
      await runCommand(page, "Open orchestration");
      const { ensureExplorerSidebar, dragTabIntoExplorer } =
        await import("../support/helpers/workspace-tabs");
      const dock = await ensureExplorerSidebar(page);
      await dragTabIntoExplorer(page, "agent_" + agentId);
      await expect(dock.getByTestId("workspace-tab-agent_" + agentId)).toBeVisible();
      const footer = dock.getByTestId("workflow-chat-footer");
      const panel = page.getByTestId("workflow-panel-pending").filter({ visible: true });
      const bTab = footer.getByRole("button", { name: "Gesture B", exact: true });
      const collapsed = footer.getByRole("button", { name: /待处理 · 2/ });
      await expect(collapsed.or(bTab)).toBeVisible();
      if (await collapsed.isVisible()) await r24TouchTap(page, collapsed);
      await r24TouchTap(page, bTab);
      const b = footer.getByLabel("补充输入", { exact: true });
      await b.fill("draft B");
      const composer = dock.getByRole("textbox", { name: "Message agent..." });
      await composer.fill("chat draft");
      await panel.getByRole("button", { name: "Gesture A", exact: true }).click();
      const a = panel.getByLabel("Review line 0", { exact: true });
      await a.fill("draft A");
      const expand = panel.getByRole("button", { name: "展开材料", exact: true });
      await r24TouchTap(page, expand);
      const material = panel.getByTestId("pending-materials-scroll");
      const form = panel.getByTestId("pending-card-body-scroll");
      const text = material.getByText(/^Material paragraph 0 /);
      await expect(text).toBeVisible();
      const chat = dock.getByTestId("agent-chat-scroll");
      await chat.hover();
      await page.mouse.wheel(0, -650);
      const graphToggle = page
        .getByRole("button", { name: /^(Expand|Collapse) workflow graph$/ })
        .first();
      await expect(graphToggle).toBeVisible();
      if ((await graphToggle.getAttribute("aria-expanded")) !== "true") {
        await page.getByRole("button", { name: "Expand workflow graph", exact: true }).click();
      }
      await expect(
        page.getByRole("button", { name: "Collapse workflow graph", exact: true }),
      ).toHaveAttribute("aria-expanded", "true");
      const canvasLocator = page.getByTestId("workflow-canvas");
      await expect(canvasLocator).toBeVisible();
      await expect(canvasLocator.locator('[id^="workflow-card:"]').first()).toBeVisible();
      const canvasSignature = async () => {
        const state = await measureCompactPanelState(page);
        expect(state.panelFound).toBe(true);
        expect(state.scrollable).toBe(true);
        expect(state.scale).toBeGreaterThan(0);
        expect(state.ids.length).toBeGreaterThan(0);
        return JSON.stringify([
          state.ids,
          state.scale,
          state.cardRelative,
          state.selected,
          state.translates,
        ]);
      };
      let previousSignature = "";
      await expect
        .poll(async () => {
          const signature = await canvasSignature();
          const stable = signature === previousSignature;
          previousSignature = signature;
          return stable;
        })
        .toBe(true);
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
        const panelState = () =>
          form.evaluate((el) => {
            let sheetEl: HTMLElement | null = null;
            for (let parent = el.parentElement; parent; parent = parent.parentElement) {
              const overflow = getComputedStyle(parent).overflowY;
              if (
                ["auto", "scroll"].includes(overflow) &&
                parent.scrollHeight > parent.clientHeight + 10
              ) {
                sheetEl = parent;
                break;
              }
            }
            if (!sheetEl) throw new Error("Wide panel scroll area missing");
            const rect = sheetEl.getBoundingClientRect();
            return {
              left: rect.left,
              top: rect.top,
              right: rect.right,
              bottom: rect.bottom,
              width: rect.width,
              height: rect.height,
              scrollTop: sheetEl.scrollTop,
              scrollHeight: sheetEl.scrollHeight,
              clientHeight: sheetEl.clientHeight,
            };
          });
        const panelBefore = await panelState();
        for (let attempt = 0; attempt < 40 && panelBefore.scrollTop > 1; attempt += 1) {
          const current = await panelState();
          if (current.scrollTop <= 1) break;
          await page.mouse.move(current.left + 4, current.top + current.height / 2);
          await page.mouse.wheel(0, -Math.max(400, current.height * 0.9));
          await page.waitForTimeout(80);
        }
        await expect
          .poll(async () => {
            const current = await panelState();
            return current.scrollTop <= 1;
          })
          .toBe(true);
        const panelPositioned = await panelState();
        const position = () =>
          form.evaluate((el) => ({ form: el.scrollTop, y: el.getBoundingClientRect().y }));
        const prior = await position();
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            }),
        );
        const positioned = await position();
        const baselineMaterialBox = await material.boundingBox();
        const baselineFormBox = await form.boundingBox();
        const baselineInputBox = await a.boundingBox();
        if (!baselineMaterialBox || !baselineFormBox || !baselineInputBox) {
          throw new Error("Wide review columns not measurable after wheel positioning");
        }
        const clipToPanel = (box: { x: number; y: number; width: number; height: number }) => {
          const left = Math.max(box.x, panelPositioned.left, 0);
          const top = Math.max(box.y, panelPositioned.top, 0);
          const right = Math.min(box.x + box.width, panelPositioned.right, viewport.width);
          const bottom = Math.min(box.y + box.height, panelPositioned.bottom, viewport.height);
          return {
            left,
            top,
            right,
            bottom,
            width: Math.max(0, right - left),
            height: Math.max(0, bottom - top),
          };
        };
        const baselinePoints = {
          material: {
            x: baselineMaterialBox.x + baselineMaterialBox.width / 2,
            y: baselineMaterialBox.y + baselineMaterialBox.height * 0.7,
          },
          form: {
            x: baselineInputBox.x + baselineInputBox.width / 2,
            y: baselineFormBox.y + Math.min(140, baselineFormBox.height * 0.7),
          },
        };
        const inspectHit = (locator: typeof material, point: { x: number; y: number }) =>
          locator.evaluate((el, coordinates) => {
            const node = document.elementFromPoint(coordinates.x, coordinates.y);
            const hitPath: string[] = [];
            for (let current: Element | null = node; current && hitPath.length < 12; ) {
              hitPath.push(current.getAttribute("data-testid") ?? current.tagName.toLowerCase());
              current = current.parentElement;
            }
            return {
              inside: !!node && el.contains(node),
              material: !!node?.closest('[data-testid="pending-materials-scroll"]'),
              tag: node?.tagName,
              path: hitPath,
              remaining: el.scrollHeight - el.clientHeight - el.scrollTop,
            };
          }, point);
        const baselineHits = {
          material: await inspectHit(material, baselinePoints.material),
          form: await inspectHit(form, baselinePoints.form),
        };
        const baselineClips = {
          material: clipToPanel(baselineMaterialBox),
          form: clipToPanel(baselineFormBox),
        };
        for (const column of ["material", "form"] as const) {
          const clip = baselineClips[column];
          const point = baselinePoints[column];
          const hit = baselineHits[column];
          expect(clip.width).toBeGreaterThan(20);
          expect(clip.height).toBeGreaterThan(20);
          expect(point.x).toBeGreaterThanOrEqual(clip.left);
          expect(point.x).toBeLessThanOrEqual(clip.right);
          expect(point.y).toBeGreaterThanOrEqual(clip.top);
          expect(point.y).toBeLessThanOrEqual(clip.bottom);
          expect(hit.inside).toBe(true);
          expect(Number.isFinite(hit.remaining)).toBe(true);
          expect(hit.material).toBe(column === "material");
          expect(Number.isFinite(hit.remaining)).toBe(true);
        }
        readings.push({
          prior,
          positioned,
          panelBefore,
          panelPositioned,
          baseline: {
            baselineMaterialBox,
            baselineFormBox,
            baselineInputBox,
            points: baselinePoints,
            clips: baselineClips,
            hits: baselineHits,
            separated: baselineInputBox.x + baselineInputBox.width <= baselineMaterialBox.x,
          },
        });
        for (const locator of [a, text]) {
          const colors = await locator.evaluate((el) => {
            const luminance = (css: string) => {
              const rgb = css
                .match(/[\d.]+/g)
                ?.slice(0, 3)
                .map((value) => {
                  const v = Number(value) / 255;
                  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
                });
              if (!rgb || rgb.length !== 3) throw new Error("Missing RGB channels");
              return rgb[0]! * 0.2126 + rgb[1]! * 0.7152 + rgb[2]! * 0.0722;
            };
            let parent: Element | null = el;
            while (parent && getComputedStyle(parent).backgroundColor === "rgba(0, 0, 0, 0)")
              parent = parent.parentElement;
            if (!parent) throw new Error("Missing background color");
            const bg = luminance(getComputedStyle(parent).backgroundColor);
            const fg = luminance(getComputedStyle(el).color);
            return { bg, fg, contrast: (fg + 0.05) / (bg + 0.05) };
          });
          readings.push(colors);
          expect(colors.contrast).toBeGreaterThanOrEqual(4.5);
        }
        const marker = await chat.evaluate((root) => {
          const box = root.getBoundingClientRect();
          return [...root.querySelectorAll("*")]
            .map((node) => {
              const rect = node.getBoundingClientRect();
              return rect.top >= box.top && rect.top < box.bottom && rect.height > 0
                ? node.textContent?.trim().match(/^Gesture marker \d+ /)?.[0]
                : undefined;
            })
            .find(Boolean);
        });
        if (!marker) throw new Error("No visible chat history anchor");
        const anchor = chat.getByText(marker.trim()).first();
        const initialFocus = await page.evaluateHandle(() => document.activeElement);
        async function read() {
          const canvas = await measureCompactPanelState(page);
          const anchorBox = await anchor.boundingBox();
          if (!anchorBox) throw new Error("Lost chat anchor");
          return {
            material: await material.evaluate((el) => el.scrollTop),
            form: await form.evaluate((el) => el.scrollTop),
            background: {
              x: canvas.cardRelative[0],
              y: canvas.cardRelative[1],
              scale: canvas.scale,
              canvas: canvas.canvas,
              panel: canvas.panelTop,
              window: canvas.window,
              selected: canvas.selected,
              materialY: (await material.boundingBox())?.y,
              anchor: anchorBox.y,
              marker,
              chat: await chat.evaluate((el) => el.scrollTop),
              a: await a.inputValue(),
              b: await b.inputValue(),
              draft: await composer.inputValue(),
              focus: await initialFocus.evaluate((el) => document.activeElement === el),
            },
          };
        }
        const start = await read();
        expect(Number.isFinite(start.background.materialY)).toBe(true);
        expect(start.background).toMatchObject({
          a: "draft A",
          b: "draft B",
          draft: "chat draft",
          focus: true,
        });
        readings.push({ runId, start });
        await capture(page, testInfo, "r24-wide-dark");
        const gesture = async (
          target: Column,
          kind: "boundary" | "wheel" | "pinch" | "cancel" | "touch",
        ) => {
          const area = target === "material" ? material : form;
          const before = await read();
          const input = await a.boundingBox();
          const body = await material.boundingBox();
          if (!input || !body) throw new Error("Missing wide column");
          const formBox = await form.boundingBox();
          if (!formBox) throw new Error("Missing form scroll area");
          const point = {
            x: target === "material" ? body.x + body.width / 2 : input.x + input.width / 2,
            y:
              target === "material"
                ? body.y + body.height * 0.7
                : formBox.y + Math.min(140, formBox.height * 0.7),
          };
          const hit = await area.evaluate((el, coordinates) => {
            const node = document.elementFromPoint(coordinates.x, coordinates.y);
            return {
              inside: !!node && el.contains(node),
              material: !!node?.closest('[data-testid="pending-materials-scroll"]'),
              tag: node?.tagName,
              remaining: el.scrollHeight - el.clientHeight - el.scrollTop,
            };
          }, point);
          readings.push({ target, kind, point, hit, input, body, before });
          expect(input.x + input.width).toBeLessThanOrEqual(body.x);
          expect(hit.inside).toBe(true);
          expect(Number.isFinite(hit.remaining)).toBe(true);
          expect(hit.material).toBe(target === "material");
          expect(before.background).toEqual(start.background);
          const moves = kind !== "pinch" && kind !== "boundary";
          if (moves) expect(hit.remaining).toBeGreaterThan(40);
          if (kind === "boundary") expect(before[target]).toBe(0);
          const events = await area.evaluateHandle((el) => {
            const log: { type: string; ctrl: boolean; pixel: boolean; material: boolean }[] = [];
            const controller = new AbortController();
            for (const type of ["touchstart", "touchcancel", "touchend", "wheel"]) {
              el.addEventListener(
                type,
                (event) => {
                  if (!event.isTrusted) return;
                  log.push({
                    type,
                    ctrl: event instanceof WheelEvent && event.ctrlKey,
                    pixel: event instanceof WheelEvent && event.deltaMode === 0,
                    material: event
                      .composedPath()
                      .some(
                        (n) =>
                          n instanceof Element &&
                          n.getAttribute("data-testid") === "pending-materials-scroll",
                      ),
                  });
                },
                { capture: true, passive: true, signal: controller.signal },
              );
            }
            return { log, controller };
          });
          if (kind === "touch" || kind === "cancel") {
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [point],
            });
            for (let i = 1; i <= 6; i++) {
              await cdp.send("Input.dispatchTouchEvent", {
                type: "touchMove",
                touchPoints: [{ x: point.x, y: point.y - i * 12 }],
              });
            }
            await page.waitForTimeout(120);
            await cdp.send("Input.dispatchTouchEvent", {
              type: kind === "cancel" ? "touchCancel" : "touchEnd",
              touchPoints: [],
            });
          } else {
            for (let i = 0; i < 4; i++) {
              await cdp.send("Input.dispatchMouseEvent", {
                ...point,
                type: "mouseWheel",
                deltaX: 0,
                deltaY: kind === "boundary" ? -12 : 12,
                modifiers: kind === "pinch" ? 2 : 0,
              });
              await page.waitForTimeout(32);
            }
          }
          const log = await events.evaluate((state) => {
            state.controller.abort();
            return state.log;
          });
          await events.dispose();
          const released = await read();
          await page.waitForTimeout(350);
          const after = await read();
          readings.push({ target, kind, log, released, after });
          expect(log.map((e) => e.material)).toEqual(log.map(() => target === "material"));
          if (kind === "touch" || kind === "cancel") {
            expect(log.map((e) => e.type)).toEqual([
              "touchstart",
              kind === "cancel" ? "touchcancel" : "touchend",
            ]);
          } else {
            expect(log.length).toBeGreaterThan(1);
            for (const event of log)
              expect(event).toMatchObject({ type: "wheel", pixel: true, ctrl: kind === "pinch" });
          }
          verify(before, after, target, moves);
          if (kind === "cancel") expect(after).toEqual(released);
          expect(await waiting()).toEqual(["other", "primary"]);
        };
        for (const target of ["material", "form"] as const) {
          await gesture(target, "boundary");
          await gesture(target, "pinch");
        }
        await gesture("material", "cancel");
        await gesture("form", "touch");
        await gesture("form", "cancel");
        await gesture("material", "touch");
        await gesture("material", "wheel");
        await gesture("form", "wheel");
        const scrolled = await read();
        await r24TouchTap(page, panel.getByRole("button", { name: "收起材料", exact: true }));
        await r24TouchTap(page, expand);
        await expect(text).toBeVisible();
        await expect.poll(() => material.evaluate((el) => el.scrollTop)).toBe(scrolled.material);
        await expect(a).toHaveValue("draft A");
        await expect(b).toHaveValue("draft B");
        keyboardTrace = await traceKeyboard(a);
        await r24TouchTap(page, a);
        const keyboardBaseline = await read();
        await page.setViewportSize({ ...viewport, height: 620 });
        await expect(a).toBeFocused();
        await expect(a).toBeInViewport({ ratio: 1 });
        await a.press("End");
        await page.keyboard.type("!");
        await expect(a).toHaveValue("draft A!");
        await page.keyboard.press("Backspace");
        await page.setViewportSize(viewport);
        await expect.poll(read).toEqual(keyboardBaseline);
        const keyboard = (await keyboardTrace.evaluate((snapshot) => snapshot(false))).filter(
          (item) => "ancestors" in item,
        );
        const startEnd = keyboard.findIndex(
          (item) => item.kind === "keydown" && item.key === "End",
        );
        expect(startEnd).toBeGreaterThanOrEqual(0);
        const editing = keyboard.slice(startEnd);
        expect(editing[0].targetsInput).toBe(true);
        expect(editing[0]).toMatchObject({ modified: false, focused: true, value: "draft A" });
        const end = editing.find((item) => item.kind === "keyup" && item.key === "End");
        expect(end).toMatchObject({ focused: true, value: "draft A" });
        expect(end?.selection?.slice(0, 2)).toEqual([end?.value?.length, end?.value?.length]);
        expect(editing.filter((item) => item.kind === "input").map((item) => item.value)).toEqual([
          "draft A!",
          "draft A",
        ]);
        const positions = editing[0].ancestors.map(({ name, scroll }) => ({ name, scroll }));
        expect(positions).toContainEqual({ name: "pending-card-body-scroll", scroll: 0 });
        for (const sample of editing) {
          expect(sample.materialScroll).toBe(keyboardBaseline.material);
          expect(sample.ancestors.map(({ name, scroll }) => ({ name, scroll }))).toEqual(positions);
        }
        expect(editing.at(-1)).toMatchObject({ kind: "restored", focused: true, value: "draft A" });
        await page.setViewportSize({ ...viewport, height: 620 });
        const approve = panel.getByRole("button", { name: /^批准：/ });
        await approve.scrollIntoViewIfNeeded();
        await approve.click({ trial: true });
        await expect(approve).toBeInViewport();
        await page.setViewportSize(viewport);
        await expect(a).toHaveValue("draft A");
        await expect(b).toHaveValue("draft B");
        await expect(composer).toHaveValue("chat draft");
        await expect.poll(waiting).toEqual(["other", "primary"]);
      } finally {
        await cdp.detach();
        await saveEvidence(testInfo, evidence, readings);
        if (keyboardTrace) {
          await saveEvidence(
            testInfo,
            evidence + "-keyboard",
            await keyboardTrace.evaluate((stop) => stop()),
          );
          await keyboardTrace.dispose();
        }
        expect(JSON.parse(await readFile(testInfo.outputPath(evidence + ".json"), "utf8"))).toEqual(
          readings,
        );
      }
    },
    viewport,
  );
});

test("R24 compact touch and trackpad isolate sheet scrolling", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await page.emulateMedia({ colorScheme: "dark" });
  const readings: unknown[] = [];
  const evidence = "r24-compact-gestures";
  let keyboardTrace: Awaited<ReturnType<typeof traceKeyboard>> | undefined;
  type Region = "material" | "form";
  interface Rect {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  }
  interface ScrollBox extends Rect {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
  }
  interface CompactScrolls {
    panel: ScrollBox;
    material: ScrollBox;
    body: ScrollBox;
  }
  interface Reading {
    material: number;
    form: number;
    panel: number;
    materialY: number;
    background: {
      x: number;
      y: number;
      scale: number;
      ids: string[];
      selected: string[];
      translates: [string, string][];
      a: string;
      focus: boolean;
      window: [number, number];
    };
  }
  interface HitSample {
    exists: boolean;
    insideForm: boolean;
    insideMaterial: boolean;
    blocked: boolean;
  }
  function verify(
    before: Reading,
    after: Reading,
    target: Region,
    moves: boolean,
    options: { stableMaterialY: boolean; checkPanel: boolean },
  ) {
    for (const sample of [before, after]) {
      for (const key of ["material", "form", "panel", "materialY"] as const) {
        expect(Number.isFinite(sample[key]), key).toBe(true);
        expect(sample[key], key).toBeGreaterThanOrEqual(0);
      }
      for (const key of ["x", "y", "scale"] as const) {
        expect(Number.isFinite(sample.background[key]), key).toBe(true);
      }
      expect(sample.background.scale).toBeGreaterThan(0);
      expect(Array.isArray(sample.background.ids)).toBe(true);
      expect(Array.isArray(sample.background.selected)).toBe(true);
      expect(Array.isArray(sample.background.translates)).toBe(true);
      expect(Array.isArray(sample.background.window)).toBe(true);
      expect(typeof sample.background.a).toBe("string");
      expect(typeof sample.background.focus).toBe("boolean");
    }
    expect(after.background).toEqual(before.background);
    const other: Region = target === "material" ? "form" : "material";
    expect(after[other]).toBe(before[other]);
    if (options.checkPanel) expect(after.panel).toBe(before.panel);
    if (options.stableMaterialY) expect(after.materialY).toBe(before.materialY);
    if (moves) expect(after[target]).toBeGreaterThan(before[target]);
    else expect(after[target]).toBe(before[target]);
  }
  function verifyHit(hit: HitSample, target: Region, point: { x: number; y: number }, clip: Rect) {
    expect(clip.width).toBeGreaterThan(20);
    expect(clip.height).toBeGreaterThan(20);
    expect(point.x).toBeGreaterThanOrEqual(clip.left);
    expect(point.x).toBeLessThanOrEqual(clip.right);
    expect(point.y).toBeGreaterThanOrEqual(clip.top);
    expect(point.y).toBeLessThanOrEqual(clip.bottom);
    expect(hit.exists).toBe(true);
    expect(hit.insideForm).toBe(true);
    expect(hit.insideMaterial).toBe(target === "material");
    expect(hit.blocked).toBe(false);
  }

  const probeBase: Reading = {
    material: 0,
    form: 0,
    panel: 0,
    materialY: 320,
    background: {
      x: 12,
      y: 24,
      scale: 0.8,
      ids: ["workflow-card:split"],
      selected: [],
      translates: [],
      a: "draft A",
      focus: true,
      window: [0, 0],
    },
  };
  const probeMoved: Reading = { ...probeBase, material: 36 };
  const probeClip: Rect = { left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 };
  const probePoint = { x: 100, y: 100 };
  const probeHit: HitSample = {
    exists: true,
    insideForm: true,
    insideMaterial: true,
    blocked: false,
  };
  verify(probeBase, probeMoved, "material", true, {
    stableMaterialY: true,
    checkPanel: true,
  });
  verify(probeBase, { ...probeBase, form: 36 }, "form", true, {
    stableMaterialY: true,
    checkPanel: true,
  });
  verifyHit(probeHit, "material", probePoint, probeClip);
  await saveEvidence(testInfo, "r24-compact-probe", {
    base: probeBase,
    moved: probeMoved,
    hit: probeHit,
  });
  const probe = JSON.parse(
    await readFile(testInfo.outputPath("r24-compact-probe.json"), "utf8"),
  ) as { base: Reading; moved: Reading; hit: HitSample };
  expect(probe.base).toEqual(probeBase);
  expect(probe.moved).toEqual(probeMoved);
  expect(probe.hit).toEqual(probeHit);
  verify(probe.base, probe.moved, "material", true, {
    stableMaterialY: true,
    checkPanel: true,
  });
  verifyHit(probe.hit, "material", probePoint, probeClip);
  const invalid: Reading[] = [
    probeBase,
    { ...probeMoved, form: 1 },
    { ...probeMoved, panel: 1 },
    { ...probeMoved, materialY: probeMoved.materialY + 1 },
    { ...probeMoved, background: { ...probeBase.background, x: 13 } },
    { ...probeMoved, background: { ...probeBase.background, scale: 0.9 } },
    { ...probeMoved, background: { ...probeBase.background, a: "changed" } },
    { ...probeMoved, background: { ...probeBase.background, focus: false } },
    { ...probeMoved, material: undefined as unknown as number },
  ];
  for (const bad of invalid) {
    expect(() =>
      verify(probeBase, bad, "material", true, { stableMaterialY: true, checkPanel: true }),
    ).toThrow();
  }
  for (const badHit of [
    { ...probeHit, exists: false },
    { ...probeHit, insideForm: false },
    { ...probeHit, insideMaterial: false },
    { ...probeHit, blocked: true },
  ]) {
    expect(() => verifyHit(badHit, "material", probePoint, probeClip)).toThrow();
  }
  expect(() => verifyHit(probeHit, "form", probePoint, probeClip)).toThrow();
  expect(() => verifyHit(probeHit, "material", { x: 401, y: 100 }, probeClip)).toThrow();

  await withOrchestrationPanel(
    page,
    async ({ client, agentId }) => {
      expect(page.viewportSize()).toEqual(COMPACT);
      await expect(
        page.getByTestId("workspace-tab-switcher-trigger").filter({ visible: true }).first(),
      ).toBeVisible();
      const plugin = "agent-orchestration";
      for (let i = 0; i < 8; i++) {
        await client.sendAgentMessage(agentId, "Gesture marker " + i + " " + "history ".repeat(30));
        await page.waitForTimeout(150);
      }
      const script = workflowSource({
        version: 1,
        autoOptimize: false,
        nodes: [
          {
            kind: "parallel",
            id: "reviews",
            label: "Reviews",
            branches: [
              [
                {
                  kind: "approval",
                  id: "primary",
                  label: "Gesture A",
                  question: "Approve A?",
                  inputs: ["long.md"],
                  output: "primary.json",
                  fields: Array.from({ length: 22 }, (_, i) => ({
                    key: "line" + i,
                    label: "Review line " + i,
                    type: "text" as const,
                  })),
                },
              ],
              [
                {
                  kind: "user-input",
                  id: "other",
                  label: "Gesture B",
                  question: "Answer B?",
                  output: "other.txt",
                },
              ],
            ],
          },
        ],
      });
      await client.invokePluginRpc(plugin, launch.name, {
        agentId,
        mode: "workflow",
        request: "compact gestures",
        script,
      });
      const runs = await r22Runs(client, agentId);
      expect(runs).toHaveLength(1);
      const { runId } = runs[0]!;
      const run = () => r22Inspect(client, agentId, runId);
      await client.invokePluginRpc(plugin, approveRpc.name, {
        agentId,
        runId,
        digest: (await run()).digest,
      });
      const waiting = async () =>
        (await run()).execution
          ?.filter((step) => step.status === "waiting")
          .map((step) => step.nodeId)
          .sort();
      await expect.poll(waiting).toEqual(["other", "primary"]);
      await writeFile(
        path.join((await run()).sharedDirectory!, "long.md"),
        Array.from(
          { length: 160 },
          (_, i) => "Material paragraph " + i + " for compact review",
        ).join("\n"),
      );

      const composer = page
        .getByRole("textbox", { name: "Message agent..." })
        .filter({ visible: true })
        .first();
      await expect(composer).toBeVisible({ timeout: 30_000 });
      const footer = page.getByTestId("workflow-chat-footer").filter({ visible: true }).first();
      await expect(footer.getByRole("button", { name: /待处理 · 2/ })).toBeVisible({
        timeout: 30_000,
      });
      await composer.fill("chat draft");
      const readChatAnchor = async () => {
        const chat = page.getByTestId("agent-chat-scroll").filter({ visible: true }).first();
        await expect(chat).toBeVisible();
        const marker = await chat.evaluate((root) => {
          const box = root.getBoundingClientRect();
          return [...root.querySelectorAll("*")]
            .map((node) => {
              const rect = node.getBoundingClientRect();
              return rect.top >= box.top && rect.top < box.bottom && rect.height > 0
                ? node.textContent?.trim().match(/^Gesture marker \d+ /)?.[0]
                : undefined;
            })
            .find(Boolean);
        });
        if (!marker) throw new Error("No visible compact chat anchor");
        const anchor = chat.getByText(marker.trim()).first();
        const [anchorBox, chatBox] = await Promise.all([anchor.boundingBox(), chat.boundingBox()]);
        if (!anchorBox || !chatBox) throw new Error("Compact chat anchor not measurable");
        return {
          marker,
          scrollTop: await chat.evaluate((element) => element.scrollTop),
          offset: anchorBox.y - chatBox.y,
        };
      };
      const chat = page.getByTestId("agent-chat-scroll").filter({ visible: true }).first();
      await expect(chat).toBeVisible();
      await chat.hover();
      await page.mouse.wheel(0, -400);
      await page.waitForTimeout(250);
      const chatBaseline = await readChatAnchor();
      expect(chatBaseline.scrollTop).toBeGreaterThan(0);

      await runCommand(page, "Open orchestration");
      const pendingPanel = page
        .getByTestId("workflow-panel-pending")
        .filter({ visible: true })
        .first();
      await expect(pendingPanel).toBeVisible({ timeout: 30_000 });
      await pendingPanel.getByRole("button", { name: "Gesture B", exact: true }).click();
      await pendingPanel.getByLabel("补充输入", { exact: true }).fill("draft B");
      await pendingPanel.getByRole("button", { name: "Gesture A", exact: true }).click();
      const a = pendingPanel.getByLabel("Review line 0", { exact: true });
      await a.fill("draft A");
      await page.getByRole("button", { name: "Expand workflow graph" }).click();
      const canvasLocator = page.getByTestId("workflow-canvas");
      await expect(canvasLocator).toBeVisible();
      await expect(canvasLocator.locator('[id^="workflow-card:"]').first()).toBeVisible();
      const canvasState = await measureCompactPanelState(page);
      expect(canvasState.panelFound).toBe(true);
      expect(canvasState.scrollable).toBe(true);
      expect(canvasState.scale).toBeGreaterThan(0);
      expect(canvasState.ids.length).toBeGreaterThan(0);
      await r24TouchTap(page, pendingPanel.getByRole("button", { name: "展开材料", exact: true }));
      const material = pendingPanel.getByTestId("pending-materials-scroll");
      const form = pendingPanel.getByTestId("pending-card-body-scroll");
      const text = material.getByText(/^Material paragraph 0 /);
      await expect(text).toBeVisible();

      const viewport = COMPACT;
      const settle = async () => {
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            }),
        );
      };
      const scrollState = (): Promise<CompactScrolls> =>
        page.evaluate(() => {
          const formEl = document.querySelector<HTMLElement>(
            '[data-testid="pending-card-body-scroll"]',
          );
          const materialEl = document.querySelector<HTMLElement>(
            '[data-testid="pending-materials-scroll"]',
          );
          if (!formEl || !materialEl) throw new Error("R24 compact regions missing");
          let sheetEl: HTMLElement | null = null;
          for (let parent = formEl.parentElement; parent; parent = parent.parentElement) {
            const overflow = getComputedStyle(parent).overflowY;
            if (
              ["auto", "scroll"].includes(overflow) &&
              parent.scrollHeight > parent.clientHeight + 10
            ) {
              sheetEl = parent;
              break;
            }
          }
          if (!sheetEl) throw new Error("R24 compact panel missing");
          const box = (element: Element) => {
            const rect = element.getBoundingClientRect();
            return {
              left: rect.left,
              top: rect.top,
              right: rect.right,
              bottom: rect.bottom,
              width: rect.width,
              height: rect.height,
            };
          };
          return {
            panel: {
              ...box(sheetEl),
              scrollTop: sheetEl.scrollTop,
              scrollHeight: sheetEl.scrollHeight,
              clientHeight: sheetEl.clientHeight,
            },
            material: {
              ...box(materialEl),
              scrollTop: materialEl.scrollTop,
              scrollHeight: materialEl.scrollHeight,
              clientHeight: materialEl.clientHeight,
            },
            body: {
              ...box(formEl),
              scrollTop: formEl.scrollTop,
              scrollHeight: formEl.scrollHeight,
              clientHeight: formEl.clientHeight,
            },
          };
        });
      const panelState = () =>
        form.evaluate((el) => {
          let sheetEl: HTMLElement | null = null;
          for (let parent = el.parentElement; parent; parent = parent.parentElement) {
            const overflow = getComputedStyle(parent).overflowY;
            if (
              ["auto", "scroll"].includes(overflow) &&
              parent.scrollHeight > parent.clientHeight + 10
            ) {
              sheetEl = parent;
              break;
            }
          }
          if (!sheetEl) throw new Error("R24 compact panel missing");
          const rect = sheetEl.getBoundingClientRect();
          return {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
            scrollTop: sheetEl.scrollTop,
            scrollHeight: sheetEl.scrollHeight,
            clientHeight: sheetEl.clientHeight,
          };
        });
      const intersect = (target: Rect, panelBox: Rect): Rect => {
        const left = Math.max(target.left, panelBox.left, 0);
        const top = Math.max(target.top, panelBox.top, 0);
        const right = Math.min(target.right, panelBox.right, viewport.width);
        const bottom = Math.min(target.bottom, panelBox.bottom, viewport.height);
        return {
          left,
          top,
          right,
          bottom,
          width: Math.max(0, right - left),
          height: Math.max(0, bottom - top),
        };
      };
      const intersectRects = (first: Rect, second: Rect): Rect => {
        const left = Math.max(first.left, second.left);
        const top = Math.max(first.top, second.top);
        const right = Math.min(first.right, second.right);
        const bottom = Math.min(first.bottom, second.bottom);
        return {
          left,
          top,
          right,
          bottom,
          width: Math.max(0, right - left),
          height: Math.max(0, bottom - top),
        };
      };
      const wheelPanelToTop = async () => {
        for (let attempt = 0; attempt < 80; attempt += 1) {
          const state = await panelState();
          if (state.scrollTop <= 0) {
            await settle();
            const again = await panelState();
            if (again.scrollTop <= 0) return again;
            continue;
          }
          await page.mouse.move(state.left + 4, state.top + state.height / 2);
          await page.mouse.wheel(0, -Math.min(240, Math.max(12, Math.floor(state.scrollTop))));
          await page.waitForTimeout(50);
        }
        throw new Error("Compact panel did not scroll to top through wheel input");
      };
      const wheelPanelToVisible = async (
        targetLocator: ReturnType<Page["locator"]>,
        minimum: number,
      ) => {
        await wheelPanelToTop();
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const state = await panelState();
          const box = await targetLocator.boundingBox();
          if (!box) throw new Error("Compact target has no box while positioning");
          const visibleTop = Math.max(box.y, state.top, 0);
          const visibleBottom = Math.min(box.y + box.height, state.bottom, viewport.height);
          if (Math.max(0, visibleBottom - visibleTop) >= minimum) {
            await settle();
            const settledState = await panelState();
            const settledBox = await targetLocator.boundingBox();
            if (settledBox) {
              const settledTop = Math.max(settledBox.y, settledState.top, 0);
              const settledBottom = Math.min(
                settledBox.y + settledBox.height,
                settledState.bottom,
                viewport.height,
              );
              if (Math.max(0, settledBottom - settledTop) >= minimum) return settledState;
            }
          }
          await page.mouse.move(state.left + 4, state.top + state.height / 2);
          await page.mouse.wheel(0, Math.max(80, Math.min(280, state.height * 0.35)));
          await page.waitForTimeout(60);
        }
        throw new Error("Compact panel did not reveal target through wheel input");
      };
      const wheelPanelToPlace = async (
        targetLocator: ReturnType<Page["locator"]>,
        offset: number,
      ) => {
        await wheelPanelToTop();
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const state = await panelState();
          const box = await targetLocator.boundingBox();
          if (!box) throw new Error("Compact target has no box while placing");
          const targetTop = state.top + offset;
          if (box.y >= targetTop - 8 && box.y + box.height <= state.bottom - 8) return state;
          const delta = Math.max(20, Math.min(160, Math.abs(box.y - targetTop)));
          const direction = box.y > targetTop ? 1 : -1;
          await page.mouse.move(state.left + 4, state.top + state.height / 2);
          await page.mouse.wheel(0, direction * delta);
          await page.waitForTimeout(50);
        }
        throw new Error("Compact panel did not place target through wheel input");
      };
      const wheelMaterialToTop = async () => {
        await wheelPanelToVisible(material, 140);
        for (let attempt = 0; attempt < 160; attempt += 1) {
          const state = await scrollState();
          const top = state.material.scrollTop;
          if (top <= 0) return;
          const clip = intersect(state.material, state.panel);
          if (clip.width < 8 || clip.height < 8) {
            throw new Error("Compact material clip too small while resetting");
          }
          const point = { x: clip.left + clip.width / 2, y: clip.top + clip.height / 2 };
          await page.mouse.move(point.x, point.y);
          await page.mouse.wheel(0, -Math.min(8, Math.max(1, Math.floor(top))));
          await page.waitForTimeout(40);
        }
        throw new Error("Compact material did not return to top through wheel input");
      };
      const wheelFormToTop = async () => {
        await wheelPanelToTop();
        for (let attempt = 0; attempt < 160; attempt += 1) {
          const state = await scrollState();
          const top = state.body.scrollTop;
          if (top <= 0) return;
          const clip = intersect(state.body, state.panel);
          if (clip.width < 8 || clip.height < 8) {
            throw new Error("Compact form clip too small while resetting");
          }
          const point = { x: clip.left + clip.width / 2, y: clip.top + clip.height / 2 };
          await page.mouse.move(point.x, point.y);
          await page.mouse.wheel(0, -Math.min(8, Math.max(1, Math.floor(top))));
          await page.waitForTimeout(40);
        }
        throw new Error("Compact form did not return to top through wheel input");
      };
      const positionMaterialOffset = async (offset: number) => {
        await wheelMaterialToTop();
        for (let attempt = 0; attempt < 160; attempt += 1) {
          const state = await scrollState();
          const current = state.material.scrollTop;
          if (current >= offset) return;
          const clip = intersect(state.material, state.panel);
          const point = { x: clip.left + clip.width / 2, y: clip.top + clip.height * 0.7 };
          await page.mouse.move(point.x, point.y);
          await page.mouse.wheel(0, Math.min(8, offset - current));
          await page.waitForTimeout(40);
        }
        throw new Error("Compact material did not reach requested offset through wheel input");
      };
      const findFormPoint = () =>
        page.evaluate(() => {
          const formEl = document.querySelector<HTMLElement>(
            '[data-testid="pending-card-body-scroll"]',
          );
          const materialEl = document.querySelector<HTMLElement>(
            '[data-testid="pending-materials-scroll"]',
          );
          if (!formEl || !materialEl) throw new Error("R24 compact regions missing");
          let sheetEl: HTMLElement | null = null;
          for (let parent = formEl.parentElement; parent; parent = parent.parentElement) {
            const overflow = getComputedStyle(parent).overflowY;
            if (
              ["auto", "scroll"].includes(overflow) &&
              parent.scrollHeight > parent.clientHeight + 10
            ) {
              sheetEl = parent;
              break;
            }
          }
          if (!sheetEl) throw new Error("R24 compact panel missing");
          const pr = sheetEl.getBoundingClientRect();
          const fr = formEl.getBoundingClientRect();
          const mr = materialEl.getBoundingClientRect();
          const left = Math.max(pr.left + 8, fr.left + 8, 8);
          const right = Math.min(pr.right - 8, fr.right - 8, window.innerWidth - 8);
          const top = Math.max(pr.top + 90, fr.top + 8, 8);
          const bottom = Math.min(pr.bottom - 16, fr.bottom - 8, window.innerHeight - 16);
          const blocked = 'input, textarea, select, button, [role="button"], a';
          for (let y = top; y <= bottom; y += 12) {
            for (let x = left + 12; x <= right - 12; x += 12) {
              if (x >= mr.left - 4 && x <= mr.right + 4 && y >= mr.top - 4 && y <= mr.bottom + 4) {
                continue;
              }
              const node = document.elementFromPoint(x, y);
              if (!node || !formEl.contains(node) || materialEl.contains(node)) continue;
              if (node.closest(blocked)) continue;
              return { x, y, text: node.textContent?.trim().slice(0, 60) ?? "" };
            }
          }
          throw new Error("No visible compact form hit point");
        });

      const cdp = await page.context().newCDPSession(page);
      const initialFocus = await page.evaluateHandle(() => document.activeElement);
      try {
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
        const fieldLocators = [13, 14, 15, 16].map((index) =>
          pendingPanel.getByLabel("Review line " + index, { exact: true }),
        );
        const readGeometry = async (label: string) => {
          const state = await scrollState();
          const materialBox = await material.boundingBox();
          const formBox = await form.boundingBox();
          const inputBox = await a.boundingBox();
          const fieldBoxes = await Promise.all(
            fieldLocators.map((locator) => locator.boundingBox()),
          );
          const clipBox = (box: { x: number; y: number; width: number; height: number } | null) => {
            if (!box) return null;
            const rect: Rect = {
              left: box.x,
              top: box.y,
              right: box.x + box.width,
              bottom: box.y + box.height,
              width: box.width,
              height: box.height,
            };
            return intersect(rect, state.panel);
          };
          const materialClip = clipBox(materialBox);
          const formClip = clipBox(formBox);
          const fieldClips = fieldBoxes.map((box) => clipBox(box));
          const overlaps = fieldBoxes.map((box, index) => {
            if (!box || !materialBox) return null;
            const rect: Rect = {
              left: box.x,
              top: box.y,
              right: box.x + box.width,
              bottom: box.y + box.height,
              width: box.width,
              height: box.height,
            };
            const materialRect: Rect = {
              left: materialBox.x,
              top: materialBox.y,
              right: materialBox.x + materialBox.width,
              bottom: materialBox.y + materialBox.height,
              width: materialBox.width,
              height: materialBox.height,
            };
            const raw = intersectRects(rect, materialRect);
            const fieldClip = fieldClips[index];
            const visible =
              fieldClip && materialClip ? intersectRects(fieldClip, materialClip) : null;
            const center =
              visible && visible.width > 0 && visible.height > 0
                ? { x: visible.left + visible.width / 2, y: visible.top + visible.height / 2 }
                : null;
            return { index: 13 + index, raw, visible, center };
          });
          const occlusionPoints = overlaps
            .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry?.center))
            .map((entry) => ({ index: entry.index, x: entry.center!.x, y: entry.center!.y }));
          const occlusion = await page.evaluate((points) => {
            return points.map(({ index, x, y }) => {
              const node = document.elementFromPoint(x, y);
              const hitPath: string[] = [];
              for (let current: Element | null = node; current && hitPath.length < 10; ) {
                hitPath.push(current.getAttribute("data-testid") ?? current.tagName.toLowerCase());
                current = current.parentElement;
              }
              return {
                index,
                insideMaterial: Boolean(node?.closest('[data-testid="pending-materials-scroll"]')),
                tag: node?.tagName ?? null,
                path: hitPath,
              };
            });
          }, occlusionPoints);
          const record = {
            kind: label,
            panel: state.panel,
            material: {
              box: materialBox,
              clip: materialClip,
              scrollTop: state.material.scrollTop,
              remaining:
                state.material.scrollHeight -
                state.material.clientHeight -
                state.material.scrollTop,
            },
            form: {
              box: formBox,
              clip: formClip,
              scrollTop: state.body.scrollTop,
              remaining: state.body.scrollHeight - state.body.clientHeight - state.body.scrollTop,
            },
            inputBox,
            fields: fieldBoxes,
            fieldClips,
            overlaps,
            occlusion,
          };
          readings.push(record);
          expect(Number.isFinite(record.material.remaining)).toBe(true);
          expect(Number.isFinite(record.form.remaining)).toBe(true);
          expect(materialBox).not.toBeNull();
          expect(formBox).not.toBeNull();
          expect(inputBox).not.toBeNull();
          for (const box of fieldBoxes) expect(box).not.toBeNull();
          return record;
        };
        await wheelPanelToVisible(fieldLocators[0], 24);
        await readGeometry("geometry-fields");
        await capture(page, testInfo, "r24-compact-overlap");
        await wheelPanelToVisible(material, 140);
        const materialGeometry = await readGeometry("geometry-material");
        await capture(page, testInfo, "r24-compact-dark");
        readings.push({
          kind: "remaining",
          material: materialGeometry.material.remaining,
          form: materialGeometry.form.remaining,
          zeroFormRemaining: materialGeometry.form.remaining <= 40,
        });

        const colors = await Promise.all(
          [a, text].map((locator) =>
            locator.evaluate((element) => {
              const luminance = (css: string) => {
                const rgb = css
                  .match(/[\d.]+/g)
                  ?.slice(0, 3)
                  .map((value) => {
                    const v = Number(value) / 255;
                    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
                  });
                if (!rgb || rgb.length !== 3) throw new Error("Missing RGB channels");
                return rgb[0]! * 0.2126 + rgb[1]! * 0.7152 + rgb[2]! * 0.0722;
              };
              let parent: Element | null = element;
              while (parent && getComputedStyle(parent).backgroundColor === "rgba(0, 0, 0, 0)") {
                parent = parent.parentElement;
              }
              if (!parent) throw new Error("Missing background color");
              const bg = luminance(getComputedStyle(parent).backgroundColor);
              const fg = luminance(getComputedStyle(element).color);
              return { bg, fg, contrast: (fg + 0.05) / (bg + 0.05) };
            }),
          ),
        );
        readings.push({ kind: "contrast", colors, canvas: canvasState });
        for (const item of colors) expect(item.contrast).toBeGreaterThanOrEqual(4.5);
        const read = async (): Promise<Reading> => {
          const canvasNow = await measureCompactPanelState(page);
          const scrolls = await scrollState();
          return {
            material: scrolls.material.scrollTop,
            form: scrolls.body.scrollTop,
            panel: scrolls.panel.scrollTop,
            materialY: scrolls.material.top,
            background: {
              x: canvasNow.cardRelative[0],
              y: canvasNow.cardRelative[1],
              scale: canvasNow.scale,
              ids: canvasNow.ids,
              selected: canvasNow.selected,
              translates: canvasNow.translates,
              a: await a.inputValue(),
              focus: await initialFocus.evaluate((element) => document.activeElement === element),
              window: canvasNow.window,
            },
          };
        };
        type GestureKind = "boundary" | "wheel" | "pinch" | "cancel" | "touch";
        const locate = async (target: Region) => {
          const state = await scrollState();
          if (target === "material") {
            const clip = intersect(state.material, state.panel);
            if (clip.width < 24 || clip.height < 24) {
              throw new Error("R24 compact material clip too small");
            }
            return {
              state,
              clip,
              point: { x: clip.left + clip.width / 2, y: clip.top + clip.height * 0.7 },
            };
          }
          const point = await findFormPoint();
          const clip = intersect(state.body, state.panel);
          if (clip.width < 24 || clip.height < 24) {
            throw new Error("R24 compact form clip too small");
          }
          return { state, clip, point };
        };
        const start = await read();
        expect(start.background).toMatchObject({ a: "draft A", focus: true });
        readings.push({ kind: "baseline", runId, viewport, chat: chatBaseline, start });
        const layerPositions = async () => {
          const state = await scrollState();
          return {
            material: state.material.scrollTop,
            form: state.body.scrollTop,
            panel: state.panel.scrollTop,
            materialY: state.material.top,
            formY: state.body.top,
          };
        };
        const gesture = async (target: Region, kind: GestureKind) => {
          if (target === "material") {
            await wheelPanelToVisible(material, 140);
            if (kind === "boundary") await wheelMaterialToTop();
          } else {
            await wheelFormToTop();
          }
          await settle();
          const before = await read();
          const { point, clip, state } = await locate(target);
          const remaining =
            target === "material"
              ? state.material.scrollHeight - state.material.clientHeight - state.material.scrollTop
              : state.body.scrollHeight - state.body.clientHeight - state.body.scrollTop;
          const hit = await page.evaluate(({ x, y }) => {
            const formEl = document.querySelector<HTMLElement>(
              '[data-testid="pending-card-body-scroll"]',
            );
            const materialEl = document.querySelector<HTMLElement>(
              '[data-testid="pending-materials-scroll"]',
            );
            const node = document.elementFromPoint(x, y);
            const hitPath: string[] = [];
            for (let element: Element | null = node; element && hitPath.length < 12; ) {
              hitPath.push(element.getAttribute("data-testid") ?? element.tagName.toLowerCase());
              element = element.parentElement;
            }
            return {
              exists: Boolean(node),
              tag: node?.tagName ?? null,
              insideForm: Boolean(node && formEl?.contains(node)),
              insideMaterial: Boolean(node && materialEl?.contains(node)),
              blocked: Boolean(
                node?.closest('input, textarea, select, button, [role="button"], a'),
              ),
              path: hitPath,
            };
          }, point);
          const moves = kind !== "pinch" && kind !== "boundary";
          verifyHit(hit, target, point, clip);
          readings.push({
            target,
            kind,
            point,
            clip,
            hit,
            remaining,
            before,
            state,
          });
          if (moves) expect(remaining).toBeGreaterThan(40);
          const area = target === "material" ? material : form;
          const events = await area.evaluateHandle((element) => {
            const log: { type: string; ctrl: boolean; pixel: boolean; material: boolean }[] = [];
            const detailed: {
              type: string;
              phase: string;
              ctrlKey: boolean;
              metaKey: boolean;
              deltaX: number;
              deltaY: number;
              deltaMode: number;
              cancelable: boolean;
              defaultPrevented: boolean;
              material: boolean;
              path: string[];
            }[] = [];
            const controller = new AbortController();
            const captured = {
              log,
              detailed,
              controller,
              lastWheel: null as WheelEvent | null,
            };
            const describe = (node: EventTarget | null) =>
              node instanceof Element
                ? (node.getAttribute("data-testid") ?? node.tagName.toLowerCase())
                : String(node);
            for (const type of ["touchstart", "touchcancel", "touchend", "wheel"]) {
              element.addEventListener(
                type,
                (event) => {
                  if (!event.isTrusted) return;
                  log.push({
                    type,
                    ctrl: event instanceof WheelEvent && event.ctrlKey,
                    pixel: event instanceof WheelEvent && event.deltaMode === 0,
                    material: event
                      .composedPath()
                      .some(
                        (node) =>
                          node instanceof Element &&
                          node.getAttribute("data-testid") === "pending-materials-scroll",
                      ),
                  });
                  if (type === "wheel" && event instanceof WheelEvent) {
                    captured.lastWheel = event;
                    detailed.push({
                      type,
                      phase: "capture",
                      ctrlKey: event.ctrlKey,
                      metaKey: event.metaKey,
                      deltaX: event.deltaX,
                      deltaY: event.deltaY,
                      deltaMode: event.deltaMode,
                      cancelable: event.cancelable,
                      defaultPrevented: event.defaultPrevented,
                      material: event
                        .composedPath()
                        .some(
                          (node) =>
                            node instanceof Element &&
                            node.getAttribute("data-testid") === "pending-materials-scroll",
                        ),
                      path: event.composedPath().slice(0, 8).map(describe),
                    });
                  }
                },
                { capture: true, passive: true, signal: controller.signal },
              );
            }
            element.addEventListener(
              "wheel",
              (event) => {
                if (!event.isTrusted || !(event instanceof WheelEvent)) return;
                detailed.push({
                  type: "wheel",
                  phase: "bubble",
                  ctrlKey: event.ctrlKey,
                  metaKey: event.metaKey,
                  deltaX: event.deltaX,
                  deltaY: event.deltaY,
                  deltaMode: event.deltaMode,
                  cancelable: event.cancelable,
                  defaultPrevented: event.defaultPrevented,
                  material: event
                    .composedPath()
                    .some(
                      (node) =>
                        node instanceof Element &&
                        node.getAttribute("data-testid") === "pending-materials-scroll",
                    ),
                  path: event.composedPath().slice(0, 8).map(describe),
                });
              },
              { capture: false, passive: true, signal: controller.signal },
            );
            return captured;
          });
          let log: { type: string; ctrl: boolean; pixel: boolean; material: boolean }[];
          const wheelFrames: unknown[] = [];
          try {
            if (kind === "touch" || kind === "cancel") {
              await cdp.send("Input.dispatchTouchEvent", {
                type: "touchStart",
                touchPoints: [point],
              });
              for (let i = 1; i <= 6; i++) {
                await cdp.send("Input.dispatchTouchEvent", {
                  type: "touchMove",
                  touchPoints: [{ x: point.x, y: point.y - i * 12 }],
                });
                await page.waitForTimeout(16);
              }
              await page.waitForTimeout(120);
              await cdp.send("Input.dispatchTouchEvent", {
                type: kind === "cancel" ? "touchCancel" : "touchEnd",
                touchPoints: [],
              });
            } else {
              for (let i = 0; i < 4; i++) {
                const pre = await layerPositions();
                const detailedBefore = await events.evaluate(
                  (captured) => captured.detailed.length,
                );
                await cdp.send("Input.dispatchMouseEvent", {
                  ...point,
                  type: "mouseWheel",
                  deltaX: 0,
                  deltaY: kind === "boundary" ? -12 : 12,
                  modifiers: kind === "pinch" ? 2 : 0,
                });
                const immediate = await layerPositions();
                const processed = await events.evaluate(
                  (captured, startIndex) => ({
                    entries: captured.detailed.slice(startIndex),
                    afterDefaultPrevented: captured.lastWheel
                      ? captured.lastWheel.defaultPrevented
                      : null,
                    cancelable: captured.lastWheel ? captured.lastWheel.cancelable : null,
                  }),
                  detailedBefore,
                );
                await settle();
                const rendered = await layerPositions();
                await page.waitForTimeout(32);
                const settled = await layerPositions();
                wheelFrames.push({
                  index: i,
                  pre,
                  immediate,
                  entries: processed.entries,
                  afterDefaultPrevented: processed.afterDefaultPrevented,
                  cancelable: processed.cancelable,
                  rendered,
                  settled,
                });
              }
            }
            log = await events.evaluate((captured) => {
              captured.controller.abort();
              return captured.log;
            });
          } finally {
            await events.dispose();
          }
          const released = await read();
          await page.waitForTimeout(350);
          const after = await read();
          readings.push({
            target,
            kind,
            log,
            wheelFrames,
            released,
            after,
            panelDelta: after.panel - before.panel,
          });
          expect(log.length).toBeGreaterThan(0);
          expect(log.every((entry) => entry.material === (target === "material"))).toBe(true);
          if (kind === "touch" || kind === "cancel") {
            expect(log.map((entry) => entry.type)).toEqual([
              "touchstart",
              kind === "cancel" ? "touchcancel" : "touchend",
            ]);
          } else {
            expect(log.length).toBeGreaterThan(1);
            for (const entry of log) {
              expect(entry).toMatchObject({ type: "wheel", pixel: true, ctrl: kind === "pinch" });
            }
          }
          verify(before, after, target, moves, { stableMaterialY: true, checkPanel: true });
          if (kind === "cancel") expect(after).toEqual(released);
        };

        await gesture("material", "touch");
        await gesture("material", "wheel");
        const scrolledMaterial = await read();
        expect(scrolledMaterial.material).toBeGreaterThan(0);
        await r24TouchTap(
          page,
          pendingPanel.getByRole("button", { name: "收起材料", exact: true }),
        );
        await expect(pendingPanel.getByTestId("pending-materials-scroll")).toHaveCount(0);
        await r24TouchTap(
          page,
          pendingPanel.getByRole("button", { name: "展开材料", exact: true }),
        );
        await expect(text).toBeVisible();
        await expect
          .poll(() => material.evaluate((element) => element.scrollTop))
          .toBe(scrolledMaterial.material);
        readings.push({
          kind: "collapse-restore",
          material: scrolledMaterial.material,
          restored: await material.evaluate((element) => element.scrollTop),
        });

        await gesture("material", "cancel");
        await gesture("form", "touch");
        await gesture("form", "wheel");
        await gesture("form", "cancel");
        await gesture("form", "boundary");
        await gesture("form", "pinch");

        await wheelPanelToPlace(a, 140);
        keyboardTrace = await traceKeyboard(a);
        await r24TouchTap(page, a);
        await expect(a).toBeFocused();
        await settle();
        const keyboardBaseline = await read();
        await page.setViewportSize({ width: COMPACT.width, height: 520 });
        await expect(a).toBeFocused();
        await expect(a).toBeInViewport({ ratio: 1 });
        const keyboardPanel = (await scrollState()).panel;
        const keyboardInput = await a.boundingBox();
        if (!keyboardInput) throw new Error("Compact keyboard input not measurable");
        expect(keyboardInput.y).toBeGreaterThanOrEqual(keyboardPanel.top - 1);
        expect(keyboardInput.y + keyboardInput.height).toBeLessThanOrEqual(
          keyboardPanel.bottom + 1,
        );
        expect(keyboardInput.x).toBeGreaterThanOrEqual(keyboardPanel.left - 1);
        expect(keyboardInput.x + keyboardInput.width).toBeLessThanOrEqual(keyboardPanel.right + 1);
        await readGeometry("keyboard-before-end");
        await a.press("End");
        await page.keyboard.type("!");
        await expect(a).toHaveValue("draft A!");
        readings.push({ kind: "keyboard", height: 520, value: await a.inputValue() });
        await page.keyboard.press("Backspace");
        await expect(a).toHaveValue("draft A");
        await page.setViewportSize(COMPACT);
        await readGeometry("keyboard-restoring");
        await expect.poll(read).toEqual(keyboardBaseline);
        const restored = await keyboardTrace.evaluate((snapshot) => snapshot(false));
        const endKey = restored
          .filter((item) => "key" in item)
          .find((item) => item.kind === "keyup" && item.key === "End");
        expect(endKey).toMatchObject({ targetsInput: true, focused: true, value: "draft A" });
        expect(endKey?.selection?.slice(0, 2)).toEqual([
          endKey?.value?.length,
          endKey?.value?.length,
        ]);
        await page.setViewportSize({ width: COMPACT.width, height: 520 });
        const approve = pendingPanel.getByRole("button", { name: /^批准：/ });
        await approve.scrollIntoViewIfNeeded();
        await expect(approve).toBeInViewport();
        await approve.click({ trial: true });
        await page.setViewportSize(COMPACT);
        await expect(a).toHaveValue("draft A");
        await expect.poll(waiting).toEqual(["other", "primary"]);

        await pendingPanel.getByRole("button", { name: "Gesture B", exact: true }).click();
        await expect(pendingPanel.getByLabel("补充输入", { exact: true })).toHaveValue("draft B");
        await pendingPanel.getByRole("button", { name: "Gesture A", exact: true }).click();
        await expect(a).toHaveValue("draft A");
        await expect(text).toBeVisible();
        expect(await waiting()).toEqual(["other", "primary"]);

        const switchTriggerToChat = page
          .getByTestId("workspace-tab-switcher-trigger")
          .filter({ visible: true })
          .first();
        await expect(switchTriggerToChat).toBeVisible();
        await switchTriggerToChat.click();
        const agentOption = page.getByText("Agent", { exact: true }).filter({ visible: true });
        if ((await agentOption.count()) > 0) {
          await agentOption.last().click();
        } else {
          const otherOption = page
            .locator("[data-combobox-option-index]")
            .filter({ visible: true })
            .filter({ hasNotText: /Orchestration|workflow/i })
            .first();
          await expect(otherOption).toBeVisible();
          await otherOption.click();
        }
        await expect(composer).toBeVisible({ timeout: 30_000 });
        await expect(composer).toHaveValue("chat draft");
        await expect
          .poll(async () => {
            try {
              const current = await readChatAnchor();
              return { marker: current.marker, scrollTop: current.scrollTop };
            } catch {
              return null;
            }
          })
          .toEqual({ marker: chatBaseline.marker, scrollTop: chatBaseline.scrollTop });
        const restoredChat = await readChatAnchor();
        expect(Math.abs(restoredChat.offset - chatBaseline.offset)).toBeLessThanOrEqual(4);
        readings.push({ kind: "chat-restored", baseline: chatBaseline, restored: restoredChat });
        await capture(page, testInfo, "r24-compact-restored");

        const switchTriggerToPanel = page
          .getByTestId("workspace-tab-switcher-trigger")
          .filter({ visible: true })
          .first();
        await expect(switchTriggerToPanel).toBeVisible();
        await switchTriggerToPanel.click();
        const panelOption = page
          .getByText("Orchestration", { exact: true })
          .filter({ visible: true });
        if ((await panelOption.count()) > 0) {
          await panelOption.last().click();
        } else {
          const panelFallback = page
            .locator("[data-combobox-option-index]")
            .filter({ visible: true })
            .filter({ hasText: /Orchestration|workflow/i })
            .first();
          await expect(panelFallback).toBeVisible();
          await panelFallback.click();
        }
        await expect(pendingPanel).toBeVisible({ timeout: 30_000 });
        await pendingPanel.getByRole("button", { name: "Gesture A", exact: true }).click();
        await expect(text).toBeVisible();
        await positionMaterialOffset(24);
        await gesture("material", "pinch");
        await gesture("material", "boundary");
        await expect.poll(waiting).toEqual(["other", "primary"]);
      } finally {
        await cdp.detach();
        await initialFocus.dispose();
        await saveEvidence(testInfo, evidence, readings);
        if (keyboardTrace) {
          await saveEvidence(
            testInfo,
            evidence + "-keyboard",
            await keyboardTrace.evaluate((stop) => stop()),
          );
          await keyboardTrace.dispose();
        }
        expect(JSON.parse(await readFile(testInfo.outputPath(evidence + ".json"), "utf8"))).toEqual(
          readings,
        );
      }
    },
    COMPACT,
  );
});

test("R24 narrow details reuse one tab and close only after confirmation", async ({
  page,
}, testInfo) => {
  const returns: R24ChatReturn[] = [];
  const confirmation = await r24RunDetailsLifecycle(page, testInfo, "narrow", returns);
  expect(returns.map((entry) => entry.pointer)).toEqual(["touch", "mouse", "mouse"]);
  expect(returns.map((entry) => entry.focused)).toEqual(returns.map((entry) => entry.original));
  expect(confirmation).toMatchObject({
    approved: true,
    values: { scope: "Pilot", note: "panel primary draft" },
  });
});

function collapsedPanelRequest(panel: Locator, question: string) {
  return panel
    .getByRole("button", { name: /待处理 · 1（不抢焦点）/ })
    .filter({ hasText: question });
}

test("R24 ten inline questions interleaved with approvals preserve both drafts", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  await withOrchestrationPanel(page, async ({ repoPath, client, workspaceId }) => {
    const nodes = [];
    for (let index = 1; index <= 10; index += 1) {
      nodes.push({
        kind: "user-input" as const,
        id: `q${index}`,
        label: `Question ${index}`,
        question: `Inline question ${index}?`,
        output: `q${index}.txt`,
      });
      if ([3, 6, 9].includes(index)) {
        nodes.push({
          kind: "approval" as const,
          id: `a${index}`,
          label: `Approval ${index}`,
          question: `Approve checkpoint ${index}?`,
          output: `a${index}.json`,
        });
      }
    }
    nodes.push({ kind: "end" as const, id: "end", label: "Ten questions" });
    await writeFile(
      path.join(repoPath, "r24-ten.py"),
      workflowSource({ version: 1, autoOptimize: false, nodes }),
    );
    await writeFile(
      path.join(repoPath, "r24-b.py"),
      workflowSource({
        version: 1,
        autoOptimize: false,
        nodes: [
          {
            kind: "user-input",
            id: "bq",
            label: "Parallel B",
            question: "B question?",
            output: "b.txt",
          },
          { kind: "end", id: "end", label: "Parallel B run" },
        ],
      }),
    );
    const child = await client.createAgent({
      provider: "mock",
      model: "ten-sentences",
      cwd: repoPath,
      workspaceId,
    });
    await page.goto(buildAgentRoute(workspaceId, child.id));
    const composer = page
      .getByRole("textbox", { name: "Message agent..." })
      .filter({ visible: true })
      .first();
    await expect(composer).toBeVisible();
    await submitMessage(page, "/run-workflow r24-ten.py");
    await page.getByRole("button", { name: "Approve and run", exact: true }).click();
    await expect
      .poll(async () => {
        const entry = (await r22Runs(client, child.id))[0];
        if (!entry) return "missing";
        return (await r22Inspect(client, child.id, entry.runId)).execution?.find(
          (step) => step.nodeId === "q1",
        )?.status;
      })
      .toBe("waiting");
    const aRun = (await r22Runs(client, child.id))[0]!;
    const aShared = (await r22Inspect(client, child.id, aRun.runId)).sharedDirectory!;
    await r22OpenConversation(page, child.id);
    await submitMessage(page, "/run-workflow r24-b.py");
    await page.getByRole("button", { name: "Approve and run", exact: true }).click();
    await expect
      .poll(async () =>
        (await r22Runs(client, child.id)).some((entry) => entry.workflowName === "Parallel B run"),
      )
      .toBe(true);
    const bRun = (await r22Runs(client, child.id)).find(
      (entry) => entry.workflowName === "Parallel B run",
    )!;
    await expect
      .poll(
        async () =>
          (await r22Inspect(client, child.id, bRun.runId)).execution?.find(
            (step) => step.nodeId === "bq",
          )?.status,
      )
      .toBe("waiting");
    const orchestrationTab = () =>
      page
        .getByTestId(/^workspace-tab-plugin_agent_.*_orchestration_/)
        .filter({ visible: true })
        .first();
    const panelPending = () =>
      page.getByTestId("workflow-panel-pending").filter({ visible: true }).first();
    const runTab = (name: string, runId: string) =>
      page
        .getByRole("button", { name: new RegExp(`${name} · .*${runId.slice(0, 8)}`) })
        .filter({ visible: true })
        .first();
    await orchestrationTab().click();
    await runTab("Parallel B run", bRun.runId).click();
    await panelPending().getByLabel("补充输入", { exact: true }).fill("B draft stays");
    await runTab("Ten questions", aRun.runId).click();
    await r22OpenConversation(page, child.id);
    await composer.fill("child chat draft");
    const footer = () => page.getByTestId("workflow-chat-footer").filter({ visible: true }).first();
    await footer().getByRole("button", { name: "Question 1", exact: true }).click();
    await expect(footer().getByLabel("补充输入", { exact: true }).first()).toBeVisible();
    const reviewTabs = () => page.getByTestId(/^workspace-tab-plugin_.*_workflow-review_/);
    const inspectA = async () => r22Inspect(client, child.id, aRun.runId);
    for (let index = 1; index <= 10; index += 1) {
      await expect
        .poll(
          async () =>
            (await inspectA()).execution?.find((step) => step.nodeId === `q${index}`)?.status,
        )
        .toBe("waiting");
      const answer = `inline answer ${index}`;
      if (index % 2 === 1) {
        await r22OpenConversation(page, child.id);
        await footer()
          .getByRole("button", { name: `Question ${index}`, exact: true })
          .click();
        await footer().getByLabel("补充输入", { exact: true }).first().fill(answer);
        await footer().getByRole("button", { name: "提交答复", exact: true }).click();
      } else {
        await orchestrationTab().click();
        await runTab("Ten questions", aRun.runId).click();
        await panelPending().getByLabel("补充输入", { exact: true }).fill(answer);
        await panelPending().getByRole("button", { name: "提交答复", exact: true }).click();
      }
      await expect
        .poll(
          async () =>
            (await inspectA()).execution?.find((step) => step.nodeId === `q${index}`)?.status,
        )
        .toBe("done");
      expect(await readFile(path.join(aShared, `q${index}.txt`), "utf8")).toBe(answer);
      expect(
        (await r22Inspect(client, child.id, bRun.runId)).execution?.find(
          (step) => step.nodeId === "bq",
        )?.status,
      ).toBe("waiting");
      if ([3, 6, 9].includes(index)) {
        await expect
          .poll(
            async () =>
              (await inspectA()).execution?.find((step) => step.nodeId === `a${index}`)?.status,
          )
          .toBe("waiting");
        await orchestrationTab().click();
        await runTab("Ten questions", aRun.runId).click();
        if (index === 3) {
          await panelPending().getByRole("button", { name: "稍后处理", exact: true }).click();
          const summary = collapsedPanelRequest(panelPending(), "Approve checkpoint 3?");
          await expect(summary).toBeVisible();
          const checkpoint = (await inspectA()).execution?.find((step) => step.nodeId === "a3");
          expect(checkpoint?.status).toBe("waiting");
          expect(checkpoint?.decision).toBeUndefined();
          expect(checkpoint?.answer).toBeUndefined();
          await summary.click();
        }
        await panelPending()
          .getByRole("button", { name: /^批准：/ })
          .click();
        await expect
          .poll(
            async () =>
              (await inspectA()).execution?.find((step) => step.nodeId === `a${index}`)?.status,
          )
          .toBe("done");
      }
      expect(await reviewTabs().count()).toBe(0);
    }
    await expect.poll(async () => (await inspectA()).status).toBe("done");
    const bStill = await r22Inspect(client, child.id, bRun.runId);
    expect(bStill.status).toBe("running");
    const completed =
      (await inspectA()).execution?.filter(
        (step) => step.status === "done" && /^(?:q|a)\d+$/.test(step.nodeId),
      ) ?? [];
    expect(completed).toHaveLength(13);
    expect(new Set(completed.map((step) => step.key)).size).toBe(13);
    expect(bStill.execution?.find((step) => step.nodeId === "bq")?.status).toBe("waiting");
    await r22OpenConversation(page, child.id);
    await expect(footer().getByLabel("补充输入", { exact: true }).first()).toHaveValue(
      "B draft stays",
    );
    await expect(composer).toHaveValue("child chat draft");
    await saveEvidence(testInfo, "r24-ten-inline", {
      aRunId: aRun.runId,
      bRunId: bRun.runId,
      answers: Array.from({ length: 10 }, (_, index) => `inline answer ${index + 1}`),
      bDraft: "B draft stays",
      reviewTabs: await reviewTabs().count(),
    });
    await capture(page, testInfo, "r24-ten-inline");
  });
});

async function verifyRemoteAnswerReconciliation({ page }: { page: Page }, testInfo: TestInfo) {
  test.setTimeout(120_000);
  const gate = await installDaemonWebSocketGate(page);
  let observedAnswer = "";
  await withOrchestrationPanel(page, async ({ repoPath, client, agentId, workspaceId }) => {
    const plugin = "agent-orchestration";
    const script = workflowSource({
      version: 1,
      autoOptimize: false,
      nodes: [
        {
          kind: "parallel",
          id: "remote",
          label: "Remote review",
          branches: [
            [
              {
                kind: "user-input",
                id: "remoteA",
                label: "Remote A",
                question: "Remote question A?",
                output: "remote-a.txt",
              },
            ],
            [
              {
                kind: "user-input",
                id: "remoteB",
                label: "Remote B",
                question: "Remote question B?",
                output: "remote-b.txt",
              },
            ],
          ],
        },
      ],
    });
    await writeFile(path.join(repoPath, "r24-remote.py"), script);
    await submitMessage(page, "/run-workflow r24-remote.py");
    await page.getByRole("button", { name: "Approve and run", exact: true }).click();
    await expect
      .poll(async () => {
        const entry = (await r22Runs(client, agentId))[0];
        if (!entry) return 0;
        const run = await r22Inspect(client, agentId, entry.runId);
        return run.execution?.filter((step) => step.status === "waiting").length ?? 0;
      })
      .toBe(2);
    const runId = (await r22Runs(client, agentId))[0]!.runId;
    const shared = (await r22Inspect(client, agentId, runId)).sharedDirectory!;
    const panelPending = () =>
      page.getByTestId("workflow-panel-pending").filter({ visible: true }).first();
    await panelPending().getByRole("button", { name: "Remote A", exact: true }).click();
    await panelPending().getByLabel("补充输入", { exact: true }).fill("primary unsent draft");
    await panelPending().getByRole("button", { name: "Remote B", exact: true }).click();
    await panelPending().getByLabel("补充输入", { exact: true }).fill("keep B draft");
    await panelPending().getByRole("button", { name: "Remote A", exact: true }).click();
    await expect(panelPending().getByLabel("补充输入", { exact: true }).first()).toHaveValue(
      "primary unsent draft",
    );
    const executionId = process.env.PASEO_WORKFLOW_EXECUTION_ID!;
    const remoteContext = await page
      .context()
      .browser()!
      .newContext({
        viewport: WIDE,
        colorScheme: "dark",
        storageState: await page.context().storageState(),
      });
    const remotePage = await remoteContext.newPage();
    const receiptDir = testInfo.outputPath("remote-context");
    await mkdir(receiptDir, { recursive: true });
    const identity = {
      executionId,
      contextId: randomUUID(),
      testId: testInfo.testId,
      title: testInfo.title,
      retry: testInfo.retry,
      worker: testInfo.workerIndex,
    };
    const recordRemote = (event: "created" | "closed") =>
      writeFile(
        path.join(receiptDir, `browser-context-${event}.json`),
        JSON.stringify({ ...identity, event, at: Date.now() }),
      );
    await recordRemote("created");
    try {
      await gotoAppShell(remotePage);
      await remotePage.goto(buildAgentRoute(workspaceId, agentId));
      const remoteComposer = remotePage
        .getByRole("textbox", { name: "Message agent..." })
        .filter({ visible: true })
        .first();
      for (let attempt = 0; attempt < 120; attempt += 1) {
        if (await remoteComposer.isVisible().catch(() => false)) break;
        const approval = remotePage.getByTestId("plugin-execution-approval");
        if (await approval.isVisible().catch(() => false)) {
          await approveClientPluginsInUi(remotePage, [plugin]);
          continue;
        }
        await remotePage.waitForTimeout(250);
      }
      await expect(remoteComposer).toBeVisible({ timeout: 30_000 });
      await runCommand(remotePage, "Open orchestration");
      const remotePending = () =>
        remotePage.getByTestId("workflow-panel-pending").filter({ visible: true }).first();
      await remotePending().getByRole("button", { name: "Remote A", exact: true }).click();
      await gate.drop();
      await gate.waitForBlockedConnection();
      await remotePending().getByLabel("补充输入", { exact: true }).fill("remote confirmed answer");
      await remotePending().getByRole("button", { name: "提交答复", exact: true }).click();
      await expect
        .poll(async () => readFile(path.join(shared, "remote-a.txt"), "utf8").catch(() => ""))
        .toBe("remote confirmed answer");
      await expect
        .poll(async () =>
          (await r22Inspect(client, agentId, runId)).execution?.some(
            (step) => step.nodeId === "remoteA" && step.status === "done",
          ),
        )
        .toBe(true);
      const remoteReceiptRows = remotePending().locator('[data-testid^="pending-receipt-"]');
      await expect.poll(async () => remoteReceiptRows.count()).toBe(1);
      await expect(remotePending().getByText(/回执：已提交/, { exact: false })).toHaveCount(1);
      await expect(remotePending().getByText(/另一设备已处理/, { exact: false })).toHaveCount(0);
      const remoteReceipt = remoteReceiptRows.first();
      await remoteReceipt.getByRole("button", { name: /回执：已提交/ }).click();
      await expect(
        remoteReceipt.getByText(/remote confirmed answer/, { exact: false }),
      ).toBeVisible();
      gate.restore();
      await expect
        .poll(
          async () => {
            const reconnect = page.getByRole("button", { name: "Reconnect", exact: true });
            if (
              await reconnect
                .first()
                .isVisible()
                .catch(() => false)
            ) {
              await reconnect.first().click();
            }
            return panelPending().locator('[data-testid^="pending-receipt-"]').count();
          },
          { timeout: 30_000 },
        )
        .toBe(1);
      await expect(
        panelPending().getByText(/另一设备已处理：已提交/, { exact: false }),
      ).toHaveCount(1);
      const primaryReceipt = panelPending().locator('[data-testid^="pending-receipt-"]').first();
      await primaryReceipt.getByRole("button", { name: /另一设备已处理：已提交/ }).click();
      await expect(
        primaryReceipt.getByText(/primary unsent draft/, { exact: false }).first(),
      ).toBeVisible();
      await expect
        .poll(async () => await readFile(path.join(shared, "remote-a.txt"), "utf8"))
        .toBe("remote confirmed answer");
      observedAnswer = await readFile(path.join(shared, "remote-a.txt"), "utf8");
      expect(observedAnswer).toBe("remote confirmed answer");
      await expect(
        page.getByTestId("workflow-run-status").filter({ visible: true }).first(),
      ).toHaveText("Awaiting reply");
      expect((await r22Runs(client, agentId)).find((item) => item.runId === runId)).toMatchObject({
        waitingStatus: "input",
        pendingCount: 1,
      });
      const remoteB = await r22Inspect(client, agentId, runId);
      expect(remoteB.execution?.find((step) => step.nodeId === "remoteB")?.status).toBe("waiting");
      await saveEvidence(testInfo, "r24-remote-answer", {
        runId,
        remoteContextId: identity.contextId,
        answer: await readFile(path.join(shared, "remote-a.txt"), "utf8"),
        preservedDraft: "primary unsent draft",
        remoteB: remoteB.execution?.find((step) => step.nodeId === "remoteB"),
      });
      await capture(page, testInfo, "r24-remote-primary");
      await capture(remotePage, testInfo, "r24-remote-device");
      await client.invokePluginRpc(plugin, cancelWorkflow.name, { agentId, runId });
      for (const device of [page, remotePage]) {
        await expect(
          device.getByTestId("workflow-run-status").filter({ visible: true }).first(),
        ).toHaveText("Stopped");
      }
      await expect
        .poll(
          async () =>
            (await r22Runs(client, agentId)).find((entry) => entry.runId === runId)?.pendingCount,
        )
        .toBe(0);
    } finally {
      await remoteContext.close();
      await recordRemote("closed");
    }
  });
  return observedAnswer;
}

test("R24 remote answer reconciles on reconnect and preserves unsent draft", async ({
  page,
}, testInfo) => {
  const answer = await verifyRemoteAnswerReconciliation({ page }, testInfo);
  expect(answer).toBe("remote confirmed answer");
});

test("R24 failed submission retains draft and changed materials require fresh confirmation", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
    const script = workflowSource({
      version: 1,
      autoOptimize: false,
      nodes: [
        {
          kind: "parallel",
          id: "material-review",
          label: "Material review",
          branches: [
            [
              {
                kind: "approval",
                id: "approve",
                label: "Material approval",
                question: "Approve material?",
                inputs: ["material.md"],
                output: "decision.json",
                fields: [{ key: "note", label: "Review note", type: "text" }],
              },
            ],
            [
              {
                kind: "user-input",
                id: "bq",
                label: "B unchanged",
                question: "B still waiting?",
                output: "b.txt",
              },
            ],
          ],
        },
      ],
    });
    await writeFile(path.join(repoPath, "r24-material.py"), script);
    await submitMessage(page, "/run-workflow r24-material.py");
    await page.getByRole("button", { name: "Approve and run", exact: true }).click();
    await expect
      .poll(async () => {
        const entry = (await r22Runs(client, agentId))[0];
        if (!entry) return 0;
        const run = await r22Inspect(client, agentId, entry.runId);
        return run.execution?.filter((step) => step.status === "waiting").length ?? 0;
      })
      .toBe(2);
    const runId = (await r22Runs(client, agentId))[0]!.runId;
    const shared = (await r22Inspect(client, agentId, runId)).sharedDirectory!;
    const material = path.join(shared, "material.md");
    const decision = path.join(shared, "decision.json");
    await writeFile(material, "Material version one");
    const panelPending = () =>
      page.getByTestId("workflow-panel-pending").filter({ visible: true }).first();
    await panelPending().getByRole("button", { name: "B unchanged", exact: true }).click();
    await panelPending().getByLabel("补充输入", { exact: true }).fill("B draft unchanged");
    await panelPending().getByRole("button", { name: "Material approval", exact: true }).click();
    await panelPending().getByLabel("Review note", { exact: true }).fill("draft to retry");
    await page.getByRole("button", { name: "Review · Material approval", exact: true }).click();
    const review = page.getByTestId("workflow-review").filter({ visible: true }).first();
    await expect(review.getByText("Material version one", { exact: true })).toBeVisible();
    await review.getByLabel("Review note").fill("review draft retry");
    await mkdir(decision);
    await review.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(review.getByRole("alert")).toContainText(/regular output file|output/i);
    const afterFailure = await r22Inspect(client, agentId, runId);
    expect(afterFailure.execution?.find((step) => step.nodeId === "approve")).toMatchObject({
      status: "waiting",
    });
    expect(
      afterFailure.execution?.find((step) => step.nodeId === "approve")?.answer,
    ).toBeUndefined();
    await expect(review.getByLabel("Review note")).toHaveValue("review draft retry");
    expect((await lstat(decision)).isDirectory()).toBe(true);
    await rm(decision, { recursive: true, force: true });
    await writeFile(material, "Material version two");
    await review.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(review.getByRole("alert")).toContainText(/changed/i);
    expect(
      (await r22Inspect(client, agentId, runId)).execution?.find(
        (step) => step.nodeId === "approve",
      )?.status,
    ).toBe("waiting");
    await expect(lstat(decision)).rejects.toThrow();
    await review.getByRole("button", { name: "Refresh files" }).click();
    await expect(review.getByText("Material version two", { exact: true })).toBeVisible();
    await expect(review.getByLabel("Review note")).toHaveValue("review draft retry");
    await review.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect
      .poll(
        async () =>
          (await r22Inspect(client, agentId, runId)).execution?.find(
            (step) => step.nodeId === "approve",
          )?.status,
      )
      .toBe("done");
    const decisionText = await readFile(decision, "utf8");
    expect(JSON.parse(decisionText)).toMatchObject({
      approved: true,
      values: { note: "review draft retry" },
    });
    const bStill = await r22Inspect(client, agentId, runId);
    expect(bStill.execution?.find((step) => step.nodeId === "bq")?.status).toBe("waiting");
    await page
      .getByTestId(/^workspace-tab-plugin_agent_.*_orchestration_/)
      .filter({ visible: true })
      .first()
      .click();
    await expect(panelPending().getByLabel("补充输入", { exact: true }).first()).toHaveValue(
      "B draft unchanged",
    );
    await saveEvidence(testInfo, "r24-failed-material", {
      runId,
      decision: JSON.parse(decisionText),
      bDraft: "B draft unchanged",
    });
    await capture(page, testInfo, "r24-failed-material");
  });
});

test("R24 pending update preserves chat selection and keyboard access", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await page.emulateMedia({ colorScheme: "dark" });
  await withOrchestrationPanel(
    page,
    async ({ client, agentId }) => {
      const plugin = "agent-orchestration";
      const composer = page
        .getByRole("textbox", { name: "Message agent..." })
        .filter({ visible: true })
        .first();
      await expect(composer).toBeVisible();
      await composer.fill("hello SELECTION world");
      await composer.focus();
      await composer.evaluate((element) => {
        const input = element as HTMLTextAreaElement;
        input.setSelectionRange(6, 15);
      });
      const initial = await composer.evaluate((element) => {
        const input = element as HTMLTextAreaElement;
        const active = document.activeElement as HTMLTextAreaElement | null;
        return {
          focused: active === input,
          start: input.selectionStart,
          end: input.selectionEnd,
          value: input.value,
          label: active?.getAttribute("aria-label") ?? null,
          scrollY: window.scrollY,
          canvas:
            document.querySelector<HTMLElement>('[data-testid="workflow-canvas"]')?.style
              .transform ?? null,
        };
      });
      const script = workflowSource({
        version: 1,
        autoOptimize: false,
        nodes: [
          {
            kind: "parallel",
            id: "arrivals",
            label: "Arrivals",
            branches: [
              [
                {
                  kind: "approval",
                  id: "approve",
                  label: "Approval check",
                  question: "Approve this synthetic request?",
                  output: "approve.json",
                },
              ],
              [
                {
                  kind: "user-input",
                  id: "answer",
                  label: "Answer check",
                  question: "Type the answer?",
                  output: "answer.txt",
                },
              ],
            ],
          },
        ],
      });
      await client.invokePluginRpc(plugin, launch.name, {
        agentId,
        mode: "workflow",
        request: "pending-arrival",
        script,
      });
      const pendingRun = async () =>
        r22Inspect(client, agentId, (await r22Runs(client, agentId))[0]!.runId);
      const launched = await pendingRun();
      await client.invokePluginRpc(plugin, approveRpc.name, {
        agentId,
        runId: launched.id,
        digest: launched.digest,
      });
      await expect
        .poll(async () => {
          const run = await pendingRun();
          return run.execution?.filter((step) => step.status === "waiting").length ?? 0;
        })
        .toBe(2);
      const footer = page.getByTestId("workflow-chat-footer").filter({ visible: true }).first();
      const collapsed = footer.getByRole("button", { name: /待处理 · 2/ });
      await expect(collapsed).toBeVisible();
      const afterArrival = await composer.evaluate((element) => {
        const input = element as HTMLTextAreaElement;
        const active = document.activeElement as HTMLTextAreaElement | null;
        return {
          focused: active === input,
          start: input.selectionStart,
          end: input.selectionEnd,
          value: input.value,
          label: active?.getAttribute("aria-label") ?? null,
          scrollY: window.scrollY,
          canvas:
            document.querySelector<HTMLElement>('[data-testid="workflow-canvas"]')?.style
              .transform ?? null,
        };
      });
      expect(afterArrival).toEqual(initial);
      await page.keyboard.type("X");
      await expect(composer).toHaveValue("hello X world");
      await r24TouchTap(page, collapsed);
      const answerTab = footer.getByRole("button", { name: "Answer check", exact: true });
      if ((await answerTab.count()) > 0) await r24TouchTap(page, answerTab.first());
      const answerInputBox = footer.getByLabel("补充输入", { exact: true }).first();
      await expect(answerInputBox).toBeVisible();
      await r24TouchTap(page, answerInputBox);
      await page.setViewportSize({ width: COMPACT.width, height: 520 });
      await page.keyboard.type("keyboard answer");
      await expect(answerInputBox).toHaveValue("keyboard answer");
      const submit = footer.getByRole("button", { name: "提交答复", exact: true });
      await submit.scrollIntoViewIfNeeded();
      const submitBox = await submit.boundingBox();
      expect(submitBox).not.toBeNull();
      expect((submitBox?.y ?? 999) + (submitBox?.height ?? 0)).toBeLessThanOrEqual(520);
      await r24TouchTap(page, submit);
      const shared = (await pendingRun()).sharedDirectory!;
      await expect
        .poll(async () => readFile(path.join(shared, "answer.txt"), "utf8").catch(() => ""))
        .toBe("keyboard answer");
      await page.setViewportSize(COMPACT);
      const submitted = footer.getByText("回执：已提交 · 人工处理", { exact: false }).first();
      const collapsedAfterAnswer = footer
        .getByRole("button", { name: /^待处理 · 1（不抢焦点）/ })
        .filter({ hasText: "Approve this synthetic request?" });
      await expect(
        submitted.or(collapsedAfterAnswer).filter({ visible: true }).first(),
      ).toBeVisible();
      const answeredRun = await r22Inspect(client, agentId, launched.id);
      const answerStep = answeredRun.execution?.find((step) => step.nodeId === "answer");
      await saveEvidence(testInfo, "r24-answer-receipt", {
        agentId,
        runId: answeredRun.id,
        node: answerStep?.key,
        answer: answerStep?.answer,
        status: answerStep?.status,
        submitted: await submitted.isVisible(),
        collapsed: await collapsedAfterAnswer.isVisible(),
      });
      if (!(await submitted.isVisible())) await r24TouchTap(page, collapsedAfterAnswer);
      await expect(
        footer.getByText("回执：已提交 · 人工处理", { exact: false }).first(),
      ).toBeVisible();
      await expect(
        footer.getByText("回执：已提交 · 人工处理").filter({ visible: true }),
      ).toHaveCount(1);
      expect(answeredRun.id).toBe(launched.id);
      expect(answerStep).toMatchObject({ status: "done", answer: "keyboard answer" });
      const approvalTab = footer.getByRole("button", { name: "Approval check", exact: true });
      if ((await approvalTab.count()) > 0) await r24TouchTap(page, approvalTab.first());
      await expect(footer.getByText(/对象：Approve this synthetic request/)).toBeVisible();
      const beforeKeys = await pendingRun();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
      const stillWaiting = await pendingRun();
      expect(stillWaiting.id).toBe(beforeKeys.id);
      expect(stillWaiting.execution?.find((step) => step.nodeId === "approve")?.status).toBe(
        "waiting",
      );
      await r24TouchTap(page, footer.getByRole("button", { name: "稍后处理", exact: true }));
      await expect(footer.getByRole("button", { name: /待处理 · 1/ })).toBeVisible();
      expect(
        (await pendingRun()).execution?.find((step) => step.nodeId === "approve")?.status,
      ).toBe("waiting");
      await r24TouchTap(page, footer.getByRole("button", { name: /待处理 · 1/ }));
      const approveButton = footer.getByRole("button", { name: /^批准：/ });
      await r24TouchTap(page, approveButton);
      await expect
        .poll(
          async () =>
            (await pendingRun()).execution?.find((step) => step.nodeId === "approve")?.status,
        )
        .toBe("done");
      const decision = JSON.parse(await readFile(path.join(shared, "approve.json"), "utf8")) as {
        approved: boolean;
      };
      expect(decision.approved).toBe(true);
      expect(await composer.inputValue()).toBe("hello X world");
      await saveEvidence(testInfo, "r24-pending-selection", {
        runId: launched.id,
        viewport: COMPACT,
        initialSelection: [initial.start, initial.end],
        initialValue: initial.value,
        afterValue: await composer.inputValue(),
        answer: await readFile(path.join(shared, "answer.txt"), "utf8"),
        approval: decision,
        keyboardViewport: { width: COMPACT.width, height: 520 },
        submitBox,
      });
      await capture(page, testInfo, "r24-pending-selection");
    },
    COMPACT,
  );
});

test("R24 reading history keeps the visible message and canvas stable", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await page.emulateMedia({ colorScheme: "dark" });
  await withOrchestrationPanel(page, async ({ client, agentId }) => {
    const plugin = "agent-orchestration";
    for (let index = 1; index <= 8; index += 1) {
      await client.sendAgentMessage(
        agentId,
        `History marker ${index}: ${"long conversation content ".repeat(30)}`,
      );
      await page.waitForTimeout(150);
    }
    const chat = page
      .getByRole("textbox", { name: "Message agent..." })
      .filter({ visible: true })
      .first();
    await expect(chat).toBeVisible();
    const chatScroll = page.locator('[data-testid="agent-chat-scroll"]:visible').first();
    await expect(chatScroll).toBeVisible();
    await chatScroll.hover();
    await page.mouse.wheel(0, 6000);
    await page.waitForTimeout(300);
    await page.mouse.wheel(0, -900);
    await page.waitForTimeout(500);
    const anchor = await chatScroll.evaluate((element) => {
      const root = element.getBoundingClientRect();
      const first = [...element.querySelectorAll("*")]
        .filter((node) => /^History marker \d+:/.test(node.textContent?.trim() ?? ""))
        .map((node) => node as HTMLElement)
        .find((node) => {
          const rect = node.getBoundingClientRect();
          return rect.top >= root.top && rect.bottom <= root.bottom && rect.height > 0;
        });
      const input = document.querySelector<HTMLTextAreaElement>('[aria-label="Message agent..."]');
      input?.focus();
      input?.setSelectionRange(2, 5);
      const rect = first?.getBoundingClientRect();
      return {
        text: first?.textContent?.slice(0, 24) ?? null,
        offset: rect ? rect.top - root.top : null,
        focused: document.activeElement === input,
        selection: input ? [input.selectionStart, input.selectionEnd] : null,
        rootTop: root.top,
        windowScroll: window.scrollY,
        canvas:
          document.querySelector<HTMLElement>('[data-testid="workflow-canvas"]')?.style.transform ??
          null,
      };
    });
    expect(anchor.text).not.toBeNull();
    const script = workflowSource({
      version: 1,
      autoOptimize: false,
      nodes: [
        {
          kind: "parallel",
          id: "reading",
          label: "Reading review",
          branches: [
            [
              {
                kind: "approval",
                id: "approve",
                label: "Reading approval",
                question: "Read the history request?",
                inputs: ["long.md"],
                output: "reading.json",
                fields: [{ key: "note", label: "Reading note", type: "text" }],
              },
            ],
            [
              {
                kind: "user-input",
                id: "bq",
                label: "Reading B",
                question: "Independent B?",
                output: "b.txt",
              },
            ],
          ],
        },
      ],
    });
    await client.invokePluginRpc(plugin, launch.name, {
      agentId,
      mode: "workflow",
      request: "reading-history",
      script,
    });
    const run = async () => r22Inspect(client, agentId, (await r22Runs(client, agentId))[0]!.runId);
    const launched = await run();
    await client.invokePluginRpc(plugin, approveRpc.name, {
      agentId,
      runId: launched.id,
      digest: launched.digest,
    });
    await expect
      .poll(
        async () =>
          (await run()).execution?.filter((step) => step.status === "waiting").length ?? 0,
      )
      .toBe(2);
    const shared = (await run()).sharedDirectory!;
    await writeFile(
      path.join(shared, "long.md"),
      Array.from({ length: 120 }, (_, i) => `Long reading material ${i + 1}`).join("\n"),
    );
    const footer = page.getByTestId("workflow-chat-footer").filter({ visible: true }).first();
    await expect(
      footer.getByRole("button", { name: "Reading approval", exact: true }).first(),
    ).toBeVisible();
    const after = await chatScroll.evaluate((element, anchorText) => {
      const root = element.getBoundingClientRect();
      const marker = [...element.querySelectorAll("*")].find(
        (node) => node.textContent?.trim().slice(0, anchorText.length) === anchorText,
      ) as HTMLElement | undefined;
      const rect = marker?.getBoundingClientRect();
      const input = document.querySelector<HTMLTextAreaElement>('[aria-label="Message agent..."]');
      return {
        offset: rect ? rect.top - root.top : null,
        rootTop: root.top,
        focused: document.activeElement === input,
        selection: input ? [input.selectionStart, input.selectionEnd] : null,
        canvas:
          document.querySelector<HTMLElement>('[data-testid="workflow-canvas"]')?.style.transform ??
          null,
      };
    }, anchor.text!);
    expect(Math.abs((after.offset ?? 9999) - (anchor.offset ?? 0))).toBeLessThan(80);
    expect(after.rootTop).toBe(anchor.rootTop);
    expect(after.focused).toBe(anchor.focused);
    expect(after.selection).toEqual(anchor.selection);
    expect(after.canvas).toBe(anchor.canvas);
    const reviewTabs = page.getByTestId(/^workspace-tab-plugin_.*_workflow-review_/);
    expect(await reviewTabs.count()).toBe(0);
    await footer.getByRole("button", { name: "Reading approval", exact: true }).click();
    const expand = footer.getByRole("button", { name: "展开材料", exact: true });
    if ((await expand.count()) > 0) await expand.click();
    const materials = footer
      .getByTestId("pending-materials-scroll")
      .filter({ visible: true })
      .first();
    await expect(materials.getByText("long.md", { exact: true })).toBeVisible();
    const box = await materials.boundingBox();
    if (!box) throw new Error("No materials box");
    const beforeScroll = await materials.evaluate((element) => element.scrollTop);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 140);
    await expect
      .poll(async () => materials.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(beforeScroll);
    await saveEvidence(testInfo, "r24-reading-history", {
      runId: launched.id,
      anchor,
      after,
      materialScroll: await materials.evaluate((element) => element.scrollTop),
      reviewTabs: await reviewTabs.count(),
    });
    await capture(page, testInfo, "r24-reading-history");
  });
});

test("R27.1-U3 dark parallel approvals take priority over replies across runs", async ({
  page,
}, testInfo) => {
  test.setTimeout(120000);
  await page.emulateMedia({ colorScheme: "dark" });
  await withOrchestrationPanel(page, async ({ repoPath, client, agentId }) => {
    const ask = {
      kind: "user-input",
      id: "ask",
      label: "Question",
      question: "Reply?",
      output: "reply.txt",
    } as const;
    const sign = {
      kind: "approval",
      id: "sign",
      label: "Approval",
      question: "Accept?",
      output: "signed.json",
    } as const;
    for (const name of ["Mixed", "Reply"]) {
      const script = workflowSource({
        version: 1,
        autoOptimize: false,
        nodes: [
          name === "Mixed"
            ? { kind: "parallel", id: "both", label: "Both", branches: [[ask], [sign]] }
            : ask,
          { kind: "end", id: "end", label: name },
        ],
      });
      await writeFile(path.join(repoPath, name + ".py"), script);
      if (name === "Reply") await r22OpenConversation(page, agentId);
      await submitMessage(page, "/run-workflow " + name + ".py");
      await expect(
        page.getByTestId("workflow-run-status").filter({ visible: true }).first(),
      ).toHaveText("Awaiting approval");
      await page.getByRole("button", { name: "Approve and run", exact: true }).click();
      await expect
        .poll(
          async () =>
            (await r22Runs(client, agentId)).find((item) => item.workflowName === name)
              ?.pendingCount,
        )
        .toBe(name === "Mixed" ? 2 : 1);
    }
    const runs = await r22Runs(client, agentId);
    const mixed = runs.find((item) => item.workflowName === "Mixed")!;
    const reply = runs.find((item) => item.workflowName === "Reply")!;
    expect(mixed.waitingStatus).toBe("approval");
    expect(reply.waitingStatus).toBe("input");
    const tab = page
      .getByTestId(/^workspace-tab-plugin_agent_.*_orchestration_/)
      .filter({ visible: true })
      .first();
    for (const [entry, status, label] of [
      [mixed, "Awaiting approval", "Workflow awaiting approval"],
      [reply, "Awaiting reply", "Awaiting reply"],
    ] as const) {
      const item = r22Tab(page, entry.workflowName, entry.runId);
      await expect(item).toContainText(status);
      await item.click();
      await expect(
        page.getByTestId("workflow-run-status").filter({ visible: true }).first(),
      ).toHaveText(status);
      await expect(tab).toContainText(label);
      await expect(
        page
          .getByText("Workflow awaiting approval", { exact: true })
          .filter({ visible: true })
          .first(),
      ).toBeVisible();
      await capture(page, testInfo, "r27-" + entry.workflowName);
    }
  });
});

async function checkR27Surfaces(
  page: Page,
  workspaceId: string,
  entry: { workflowName: string; runId: string },
  status: string,
  badge: string | null,
) {
  const row = r22Tab(page, entry.workflowName, entry.runId);
  await expect(row).toContainText(status);
  const heading = page.getByTestId("workflow-run-status").filter({ visible: true });
  await expect(heading).toHaveText(status);
  const tab = page
    .getByTestId(/^workspace-tab-plugin_agent_.*_orchestration_/)
    .filter({ visible: true })
    .first();
  const workspace = page
    .locator('[data-testid^="sidebar-workspace-row-"][data-testid$=":' + workspaceId + '"]')
    .filter({ visible: true })
    .first();
  await expect(workspace).toBeVisible();
  let title: string | null = null;
  if (status === "Awaiting approval") title = "Workflow awaiting approval";
  if (status === "Awaiting reply") title = status;
  if (title) await expect(tab).toContainText(title);
  else await expect(tab).not.toContainText(/Awaiting reply|Workflow awaiting approval/);
  if (badge) await expect(workspace).toContainText(badge);
  else await expect(workspace).not.toContainText(/Awaiting reply|Workflow awaiting approval/);
  return {
    id: entry.runId,
    heading: await heading.innerText(),
    row: await row.innerText(),
    tab: await tab.innerText(),
    badge: await workspace.innerText(),
  };
}

test("R27 actual delivery approval and push presets across four surfaces", async ({
  page,
}, testInfo) => {
  test.setTimeout(120000);
  await page.emulateMedia({ colorScheme: "dark" });
  await withOrchestrationPanel(page, async ({ client, agentId, workspaceId, repoPath }) => {
    const ask = {
      kind: "user-input",
      id: "ask",
      label: "Question",
      question: "Reply?",
      output: "reply.txt",
    } as const;
    const states: unknown[] = [];
    const preset = "提交并推送到 fork/main";
    const script = workflowSource({
      version: 1,
      autoOptimize: false,
      nodes: [
        {
          kind: "approval",
          id: "request",
          label: "Request",
          question: "Delivery?",
          fields: [
            {
              key: "delivery",
              label: "Delivery",
              type: "choice",
              required: true,
              options: ["仅保留本地修改", preset],
            },
          ],
          output: "request.json",
        },
        ask,
        {
          kind: "approval",
          id: "accept",
          label: "Accept",
          question: "Confirm delivery?",
          output: "acceptance.json",
          onReject: "stop",
        },
        { kind: "end", id: "end", label: "Delivery" },
      ],
    });
    const companion = workflowSource({
      version: 1,
      autoOptimize: false,
      nodes: [ask, { kind: "end", id: "end", label: "Companion" }],
    });
    for (const [name, source] of [
      ["Companion", companion],
      ["Delivery", script],
    ] as const) {
      if (name === "Delivery") await r22OpenConversation(page, agentId);
      await writeFile(path.join(repoPath, name + ".py"), source);
      await submitMessage(page, "/run-workflow " + name + ".py");
      await page.getByRole("button", { name: "Approve and run", exact: true }).click();
      await expect
        .poll(
          async () =>
            (await r22Runs(client, agentId)).find((item) => item.workflowName === name)
              ?.pendingCount,
        )
        .toBe(1);
    }
    const runs = await r22Runs(client, agentId);
    const selected = runs.find((item) => item.workflowName === "Delivery")!;
    const other = runs.find((item) => item.workflowName === "Companion")!;
    const { runId } = selected;
    const answer = (node: string, response: string) =>
      client.invokePluginRpc("agent-orchestration", answerInput.name, {
        agentId,
        runId,
        node,
        answer: response,
      });
    const inspectCurrent = () => r22Inspect(client, agentId, runId);
    try {
      states.push(
        await checkR27Surfaces(
          page,
          workspaceId,
          selected,
          "Awaiting approval",
          "Workflow awaiting approval",
        ),
      );
      await answer("request", JSON.stringify({ approved: true, values: { delivery: preset } }));
      await expect
        .poll(async () => (await inspectCurrent()).delivery?.status)
        .toBe("pending-push-confirmation");
      await expect
        .poll(
          async () => (await inspectCurrent()).execution?.find((s) => s.nodeId === "ask")?.status,
        )
        .toBe("waiting");
      states.push(
        await checkR27Surfaces(page, workspaceId, selected, "Awaiting reply", "Awaiting reply"),
      );
      await capture(page, testInfo, "r27-preset");
      await answer("ask", "synthetic reply");
      await expect
        .poll(
          async () =>
            (await inspectCurrent()).execution?.find((s) => s.nodeId === "accept")?.status,
        )
        .toBe("waiting");
      states.push(
        await checkR27Surfaces(
          page,
          workspaceId,
          selected,
          "Awaiting approval",
          "Workflow awaiting approval",
        ),
      );
      await capture(page, testInfo, "r27-delivery-confirmation");
      await answer(
        "accept",
        JSON.stringify({ approved: false, values: {}, comment: "No delivery" }),
      );
      await expect
        .poll(
          async () =>
            (await r22Runs(client, agentId)).find((r) => r.runId === runId)?.waitingStatus,
        )
        .toBeUndefined();
      expect((await inspectCurrent()).delivery?.operation).toBeUndefined();
      await r22Tab(page, other.workflowName, other.runId).click();
      states.push(
        await checkR27Surfaces(page, workspaceId, other, "Awaiting reply", "Awaiting reply"),
      );
      await expect(r22Tab(page, selected.workflowName, runId)).not.toContainText(
        "Awaiting approval",
      );
      await capture(page, testInfo, "r27-cleared");
    } finally {
      await saveEvidence(testInfo, "r27-delivery", states);
    }
  });
});

test("R27 cancellation while disconnected clears only confirmed indicators", async ({
  page,
}, testInfo) => {
  test.setTimeout(120000);
  const gate = await installDaemonWebSocketGate(page);
  await page.emulateMedia({ colorScheme: "dark" });
  await withOrchestrationPanel(page, async ({ client, agentId, workspaceId, repoPath }) => {
    const plugin = "agent-orchestration";
    const ask = {
      kind: "user-input",
      id: "ask",
      label: "Question",
      question: "Reply?",
      output: "reply.txt",
    } as const;
    const sign = {
      kind: "approval",
      id: "sign",
      label: "Approval",
      question: "Approve?",
      output: "sign.json",
    } as const;
    for (const name of ["Mixed", "Reply"]) {
      if (name === "Reply") await r22OpenConversation(page, agentId);
      const script = workflowSource({
        version: 1,
        autoOptimize: false,
        nodes: [
          name === "Mixed"
            ? { kind: "parallel", id: "parallel", label: "Review", branches: [[ask], [sign]] }
            : ask,
          { kind: "end", id: "end", label: name },
        ],
      });
      await writeFile(path.join(repoPath, name + ".py"), script);
      await submitMessage(page, "/run-workflow " + name + ".py");
      await page.getByRole("button", { name: "Approve and run", exact: true }).click();
      await expect
        .poll(
          async () =>
            (await r22Runs(client, agentId)).find((r) => r.workflowName === name)?.pendingCount,
        )
        .toBe(name === "Mixed" ? 2 : 1);
    }
    const runs = await r22Runs(client, agentId);
    const mixed = runs.find((r) => r.workflowName === "Mixed")!;
    const reply = runs.find((r) => r.workflowName === "Reply")!;
    const states: unknown[] = [];
    const pending = page.getByTestId("workflow-panel-pending").filter({ visible: true }).first();
    const draft = pending.getByLabel("补充输入", { exact: true }).first();
    await draft.fill("preserve reply");
    await pending.getByRole("button", { name: "稍后处理", exact: true }).click();
    await expect(r22Tab(page, "Reply", reply.runId)).toContainText("待办 1");
    await expect(r22Tab(page, "Mixed", mixed.runId)).toContainText("待办 2");
    await r22Tab(page, "Mixed", mixed.runId).click();
    states.push(
      await checkR27Surfaces(
        page,
        workspaceId,
        mixed,
        "Awaiting approval",
        "Workflow awaiting approval",
      ),
    );
    await r22Tab(page, "Reply", reply.runId).click();
    states.push(
      await checkR27Surfaces(
        page,
        workspaceId,
        reply,
        "Awaiting reply",
        "Workflow awaiting approval",
      ),
    );
    const executionId = process.env.PASEO_WORKFLOW_EXECUTION_ID!;
    const remoteContext = await page
      .context()
      .browser()!
      .newContext({
        viewport: WIDE,
        colorScheme: "dark",
        storageState: await page.context().storageState(),
      });

    const receiptDir = testInfo.outputPath("remote-context");
    await mkdir(receiptDir, { recursive: true });
    const identity = {
      executionId,
      contextId: randomUUID(),
      testId: testInfo.testId,
      title: testInfo.title,
      retry: testInfo.retry,
      worker: testInfo.workerIndex,
    };
    const recordRemote = (event: "created" | "closed") =>
      writeFile(
        path.join(receiptDir, `browser-context-${event}.json`),
        JSON.stringify({ ...identity, event, at: Date.now() }),
        { flag: "wx", flush: true },
      );
    try {
      await recordRemote("created");
      const remotePage = await remoteContext.newPage();
      await gotoAppShell(remotePage);
      await remotePage.goto(buildAgentRoute(workspaceId, agentId));
      const remoteComposer = remotePage
        .getByRole("textbox", { name: "Message agent..." })
        .filter({ visible: true })
        .first();
      for (let attempt = 0; attempt < 120; attempt += 1) {
        if (await remoteComposer.isVisible().catch(() => false)) break;
        const approval = remotePage.getByTestId("plugin-execution-approval");
        if (await approval.isVisible().catch(() => false)) {
          await approveClientPluginsInUi(remotePage, [plugin]);
          continue;
        }
        await remotePage.waitForTimeout(250);
      }
      await expect(remoteComposer).toBeVisible({ timeout: 30_000 });
      await runCommand(remotePage, "Open orchestration");

      await r22Tab(remotePage, "Mixed", mixed.runId).click();
      states.push(
        await checkR27Surfaces(
          remotePage,
          workspaceId,
          mixed,
          "Awaiting approval",
          "Workflow awaiting approval",
        ),
      );
      await gate.drop();
      await gate.waitForBlockedConnection();
      const remotePending = remotePage
        .getByTestId("workflow-panel-pending")
        .filter({ visible: true })
        .first();
      await remotePending.getByRole("button", { name: "Question", exact: true }).click();
      await remotePending.getByLabel("补充输入", { exact: true }).first().fill("remote answer");
      await remotePending.getByRole("button", { name: "提交答复", exact: true }).click();
      const count = async (runId: string) =>
        (await r22Runs(client, agentId)).find((r) => r.runId === runId)?.pendingCount;
      await expect.poll(() => count(mixed.runId)).toBe(1);
      await expect(r22Tab(remotePage, "Mixed", mixed.runId)).toContainText("待办 1");
      states.push(
        await checkR27Surfaces(
          remotePage,
          workspaceId,
          mixed,
          "Awaiting approval",
          "Workflow awaiting approval",
        ),
      );
      await client.invokePluginRpc(plugin, cancelWorkflow.name, { agentId, runId: mixed.runId });
      await expect.poll(() => count(mixed.runId)).toBe(0);
      await expect(
        remotePage.getByTestId("workflow-run-status").filter({ visible: true }),
      ).toHaveText("Stopped");
      gate.restore();
      await expect(r22Tab(page, "Mixed", mixed.runId)).toContainText("Stopped", { timeout: 30000 });
      states.push(
        await checkR27Surfaces(page, workspaceId, reply, "Awaiting reply", "Awaiting reply"),
      );
      const summary = collapsedPanelRequest(pending, "Reply?");
      await expect(summary).toBeVisible();
      await expect(draft).toBeHidden();
      await summary.click();
      await expect(draft).toHaveValue("preserve reply");
      await expect(r22Tab(page, "Reply", reply.runId)).toContainText("待办 1");
      await expect(r22Tab(page, "Mixed", mixed.runId)).not.toContainText("待办");
      await capture(page, testInfo, "r27-reconnected");
      gate.holdNextServerMessage("plugin.rpc.event");
      await client.invokePluginRpc(plugin, cancelWorkflow.name, { agentId, runId: reply.runId });
      await gate.waitForHeldServerMessage("plugin.rpc.event");
      await expect.poll(() => count(reply.runId)).toBe(0);
      await r22Tab(page, "Mixed", mixed.runId).click();
      await r22Tab(page, "Reply", reply.runId).click();
      await expect(page.getByTestId("workflow-run-status").filter({ visible: true })).toHaveText(
        "Stopped",
      );
      gate.releaseHeldServerMessage("plugin.rpc.event");
      states.push(await checkR27Surfaces(page, workspaceId, reply, "Stopped", null));
      await capture(page, testInfo, "r27-stopped");
    } finally {
      gate.restore();
      await remoteContext.close();
      await recordRemote("closed");
      await saveEvidence(testInfo, "r27-reconnect", states);
    }
  });
});
