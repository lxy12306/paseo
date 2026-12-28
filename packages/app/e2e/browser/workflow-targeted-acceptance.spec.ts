/* eslint-disable max-nested-callbacks, complexity -- Target fixture nests workflow, panel, and evidence helpers. */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page, TestInfo } from "@playwright/test";
import { expect, test as appTest } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { openCommandCenter } from "../support/helpers/command-center";
import { submitMessage } from "../support/helpers/composer";
import { buildAgentRoute } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { validateCompactInertia } from "../support/helpers/compact-inertia";
import { workflowSource } from "../../../../plugins/agent-orchestration/shared/workflow-definition";
import {
  answerInput,
  inspect,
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
  const panel = await openCommandCenter(page);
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
) {
  const workspace = await seedWorkspace({ repoPrefix: "targeted-acceptance-" });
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
    await page.setViewportSize(WIDE);
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, [plugin]);
    await page.goto(buildAgentRoute(workspaceId, agent.id));
    await expectCommandAvailable(page, "Open orchestration");
    await check({ ...workspace, agentId: agent.id });
  } finally {
    await client.removePlugin(plugin).catch(() => undefined);
    await client.patchDaemonConfig({ pluginsEnabled: prior.config.pluginsEnabled ?? false });
    await workspace.cleanup();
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
        getComputedStyle(parent).overflowY === "auto" &&
        parent.scrollHeight > parent.clientHeight + 10,
    );
    if (!panel) throw new Error("The workflow panel has no scrollable ancestor");
    const card = element.querySelector<HTMLElement>('[id^="workflow-card:"]');
    if (!card) throw new Error("The fitted canvas has no reference card");
    const box = element.getBoundingClientRect();
    const x = box.left + 24;
    const y = box.bottom - 32;
    const target = document.elementFromPoint(x, y);
    if (
      !element.contains(target) ||
      target?.closest('[id^="workflow-card:"], [id^="workflow-branch:"]')
    )
      throw new Error("Gesture missed the fitted canvas background");
    let phase = "idle";
    const read = () => {
      const viewRect = element.getBoundingClientRect();
      const rect = card.getBoundingClientRect();
      return {
        phase,
        time: performance.now(),
        top: panel.scrollTop,
        card: [rect.x - viewRect.x, rect.y - viewRect.y],
        ancestors: ancestors.map((parent) => [
          parent === panel ? "panel" : (parent.getAttribute("data-testid") ?? parent.tagName),
          parent.scrollLeft,
          parent.scrollTop,
        ]),
        window: [window.scrollX, window.scrollY],
        hit: {
          inside: Boolean(target && element.contains(target)),
          blank: Boolean(
            target &&
            element.contains(target) &&
            !target.closest('[id^="workflow-card:"], [id^="workflow-branch:"]'),
          ),
          tag: target?.tagName ?? null,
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
  for (const frame of frames) {
    expect(
      Math.hypot(frame.card[0]! - start.initial.card[0]!, frame.card[1]! - start.initial.card[1]!),
    ).toBeLessThan(0.05);
    expect(frame.window).toEqual(start.initial.window);
    for (let index = 0; index < frame.ancestors.length; index += 1) {
      if (frame.ancestors[index]![0] === "panel") continue;
      expect(frame.ancestors[index]).toEqual(start.initial.ancestors[index]);
    }
    expect(frame.top).toBeGreaterThanOrEqual(start.initial.top);
  }
  const settled = frames.at(-1)!;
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

async function exerciseCompactPanel(
  page: Page,
  testInfo: TestInfo,
  label: string,
  input: CompactInput,
  options: { stableFrameSampling?: boolean } = {},
) {
  const stableSampling = options.stableFrameSampling === true;
  const canvas = page.getByTestId("workflow-canvas");
  const monitor = await canvas.evaluateHandle((element, useStableSampling) => {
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
    const stableAncestorNodes = useStableSampling ? ancestors : [];
    const stableAncestorLabels = useStableSampling
      ? ancestors.map((parent) =>
          parent === panel ? "panel" : (parent.getAttribute("data-testid") ?? parent.tagName),
        )
      : [];
    const stableCards = useStableSampling
      ? [...el.querySelectorAll<HTMLElement>('[id^="workflow-card:"]')]
      : [];
    const sample = (frameTime?: number): CompactFrame => {
      if (useStableSampling) {
        const top = panel.scrollTop;
        const left = panel.scrollLeft;
        const maxTop = panel.scrollHeight - panel.clientHeight;
        const surface = el.getBoundingClientRect();
        const cardRect = reference.getBoundingClientRect();
        return {
          phase,
          time: frameTime ?? performance.now(),
          top,
          left,
          maxTop,
          card: [cardRect.x - surface.x, cardRect.y - surface.y],
          cardSize: [cardRect.width, cardRect.height],
          canvas: [surface.x, surface.y, surface.width, surface.height],
          ancestors: stableAncestorNodes.map((parent, index) => [
            stableAncestorLabels[index]!,
            parent.scrollLeft,
            parent.scrollTop,
          ]),
          window: [window.scrollX, window.scrollY],
          selected: stableCards
            .filter((card) => card.getAttribute("aria-selected") === "true")
            .map((card) => card.id.slice("workflow-card:".length)),
          translates: stableCards.map((card) => [
            card.id.slice("workflow-card:".length),
            getComputedStyle(card).translate,
          ]),
        };
      }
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
    const tick = (timestamp?: number) => {
      if (!running) return;
      if (useStableSampling) {
        requestAnimationFrame(tick);
        frames.push(sample(timestamp));
        return;
      }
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
  }, stableSampling);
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
      if (stableSampling) {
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
    const frames = await monitor.evaluate(async (handle, useStableSampling) => {
      let stable = 0;
      let previous = useStableSampling ? (handle.frames.at(-1)?.top ?? 0) : handle.read().top;
      const deadline = Date.now() + 3000;
      while (stable < 12 && Date.now() < deadline) {
        await new Promise(requestAnimationFrame);
        const top = useStableSampling ? (handle.frames.at(-1)?.top ?? previous) : handle.read().top;
        stable = top === previous ? stable + 1 : 0;
        previous = top;
      }
      handle.setPhase("settled");
      return handle.stop();
    }, stableSampling);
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
        stableFrameSampling: stableSampling,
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
      stableFrameSampling: stableSampling,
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
      stableFrameSampling: stableSampling,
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

  for (const mode of ["direct", "from-wide"] as const) {
    test(`targeted actual app ${mode} compact inertia frames for touch and trackpad`, async ({
      page,
    }, testInfo) => {
      test.setTimeout(90_000);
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
        for (const input of ["wheel", "touch"] as const)
          await swipeCompact(page, testInfo, `${mode}-${input}`, input);
      });
    });
  }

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
          input === "touch" ? { stableFrameSampling: true } : undefined,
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

  test("targeted actual app direct compact panel scroll control for touch and trackpad", async ({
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
  });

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
