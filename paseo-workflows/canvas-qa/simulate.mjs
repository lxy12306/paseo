import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const root = process.cwd();
const output = process.env.CANVAS_QA_OUTPUT ?? path.join(root, ".dev", "canvas-qa");
await mkdir(output, { recursive: true });
const dir = await mkdtemp(path.join(output, "run-"));
console.log(dir);
const script = await readFile(
  "paseo-workflows/paseo-code-change-gpt-last/paseo-code-change-gpt.py",
  "utf8",
);
// Use the checkout's editor and gesture handlers without connecting to a live host.
const bundle = await build({
  entryPoints: [path.join(import.meta.dirname, "fixture.jsx")],
  bundle: true,
  write: false,
  jsx: "automatic",
  minify: true,
  alias: { "react-native": "react-native-web" },
  plugins: [
    {
      name: "offline-library",
      setup(builder) {
        builder.onResolve({ filter: /^@getpaseo\/plugin\/client\/ui$/ }, () => ({
          path: "ui",
          namespace: "offline",
        }));
        builder.onLoad({ filter: /^ui$/, namespace: "offline" }, () => ({
          resolveDir: root,
          contents: `export {TextInput} from "react-native-web";
            import {createElement} from "react";
            import {icons} from "lucide-react";
            export function Icon({name,...props}){return createElement(icons[name],props)}`,
        }));
        builder.onResolve({ filter: /^\.\/workflow-library\.js$/ }, () => ({
          path: "library",
          namespace: "offline",
        }));
        builder.onLoad({ filter: /.*/, namespace: "offline" }, () => ({
          contents: "export function WorkflowLibrary(){return null}",
        }));
      },
    },
  ],
});
const code = bundle.outputFiles[0].text;
const buildId = createHash("sha256")
  .update(code)
  .update(script)
  .update(await readFile(import.meta.filename))
  .digest("hex");
const defaultBrowser = existsSync(chromium.executablePath()) ? {} : { channel: "chrome" };
const browser = await chromium.launch(
  process.env.CANVAS_QA_MAC_VSYNC === "1"
    ? {
        args: [
          "--enable-features=CDPScreenshotNewSurface,ForceMacVSyncTimerForDebugging",
          "--run-all-compositor-stages-before-draw",
        ],
      }
    : defaultBrowser,
);
const results = {
  mode: "simulation",
  buildId,
  browser: browser.version(),
  executionId: process.env.PASEO_WORKFLOW_EXECUTION_ID ?? null,
  checks: [],
  screenshots: [],
  contextEvents: [],
  passed: false,
};
async function simulate(touch) {
  const device = touch ? "touchscreen" : "trackpad";
  const viewport = { width: touch ? 390 : 1150, height: 844 };
  const page = await browser.newPage({ viewport, isMobile: touch, hasTouch: touch });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(4000);
  const cdp = await page.context().newCDPSession(page);
  async function loadWorkflow(workflowScript) {
    await page.setContent(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#14161b;color:white;font:14px system-ui}header{display:flex;align-items:center;gap:8px;padding:8px}button{padding:6px}</style><div id="root"></div>',
    );
    await page.evaluate(
      (input) => {
        Object.assign(window, {
          workflowSource: input.script,
          buildId: input.buildId,
          saved: [],
          savedSources: [],
        });
      },
      { script: workflowScript, buildId: buildId.slice(0, 12) },
    );
    await page.addScriptTag({ content: code });
  }
  await loadWorkflow(script);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const canvas = page.getByTestId("workflow-canvas");
  const card = (id) => page.locator('[id="workflow-card:' + id + '"]');
  const source = card("request");
  const apply = button("应用更改");
  const settle = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  const click = async (target) => {
    if (touch) await target.tap();
    else await target.click();
    await settle();
  };
  const shot = async (name) => {
    const filename = device + "-" + name + ".png";
    await page.screenshot({ path: path.join(dir, filename) });
    results.screenshots.push(filename);
  };
  const record = (name, details = {}) => {
    results.checks.push({ device, name, ...details });
    console.log(device, name, details);
  };
  const box = async (target) => {
    const b = await target.boundingBox();
    assert.ok(b);
    return { ...b, cx: b.x + b.width / 2, cy: b.y + b.height / 2 };
  };
  const order = () =>
    canvas
      .locator('[id^="workflow-card:"]')
      .evaluateAll((els) => els.slice(0, 6).map((el) => el.id.split(":")[1]));
  const visibleOrder = () =>
    canvas
      .locator('[id^="workflow-card:"]')
      .evaluateAll((els) => els.map((el) => el.id.split(":")[1]));
  const startOrder = ["shared-directory", "request", "scout", "preflight", "lead", "plan"];
  const unchanged = async () => {
    assert.deepEqual(await order(), startOrder);
    assert.equal(await apply.isDisabled(), true);
    assert.equal(await source.evaluate((el) => getComputedStyle(el).translate), "none");
  };
  const point = (type, x, y) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: x === undefined ? [] : [{ x, y, id: 1 }],
    });
  async function drag(to, fromCard = source) {
    const from = await box(fromCard);
    if (touch) await point("touchStart", from.cx, from.cy);
    else {
      await page.mouse.move(from.cx, from.cy);
      await page.mouse.down();
    }
    for (let i = 1; i <= 10; i++) {
      const x = from.cx + ((to.cx - from.cx) * i) / 10,
        y = from.cy + ((to.cy - from.cy) * i) / 10;
      if (touch) await point("touchMove", x, y);
      else await page.mouse.move(x, y);
    }
    await settle();
  }
  async function release(cancel = false) {
    if (touch) await point(cancel ? "touchCancel" : "touchEnd");
    else {
      if (cancel) await page.keyboard.press("Escape");
      await page.mouse.up();
    }
    await settle();
  }
  const grabbed = async () =>
    assert.equal(await source.evaluate((el) => getComputedStyle(el).pointerEvents), "none");
  async function checkWideTouch() {
    await page.setViewportSize({ width: 1150, height: 844 });
    await settle();
    const read = (coords) =>
      canvas.evaluate(
        (element, input) => {
          const cards = [...element.querySelectorAll('[id^="workflow-card:"]')];
          const rects = cards.map((cardElement) => {
            const rect = cardElement.getBoundingClientRect();
            return {
              id: cardElement.id.slice("workflow-card:".length),
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
            };
          });
          const first = rects[0];
          if (!first) throw new Error("No workflow card");
          const scale = first.width / 284;
          const view = element.getBoundingClientRect();
          const ancestors = [];
          for (let parent = element.parentElement; parent; parent = parent.parentElement)
            ancestors.push({
              id: parent.getAttribute("data-testid") ?? parent.tagName,
              left: parent.scrollLeft,
              top: parent.scrollTop,
            });
          const hit = document.elementFromPoint(input.point.x, input.point.y);
          const blocked =
            '[id^="workflow-card:"], [id^="workflow-branch:"], button, [role="button"], input, textarea, select, [role="slider"]';
          return {
            point: input.point,
            scale,
            canvas: [view.x, view.y, view.width, view.height],
            canvasCard: rects.map((rect) => ({
              id: rect.id,
              x: rect.x - view.x,
              y: rect.y - view.y,
            })),
            offsets: rects.map((rect) => ({
              id: rect.id,
              x: (rect.x - first.x) / scale,
              y: (rect.y - first.y) / scale,
              width: rect.width / scale,
              height: rect.height / scale,
            })),
            worldPoint: {
              x: (input.point.x - first.x) / scale,
              y: (input.point.y - first.y) / scale,
            },
            ids: rects.map((rect) => rect.id),
            ancestors,
            window: [window.scrollX, window.scrollY],
            selected: cards
              .filter((cardElement) => cardElement.getAttribute("aria-selected") === "true")
              .map((cardElement) => cardElement.id.slice("workflow-card:".length)),
            translates: cards.map((cardElement) => ({
              id: cardElement.id.slice("workflow-card:".length),
              translate: getComputedStyle(cardElement).translate,
            })),
            hit: {
              inside: Boolean(hit && element.contains(hit)),
              blank: Boolean(hit && element.contains(hit) && !hit.closest(blocked)),
              tag: hit?.tagName ?? null,
              label: hit?.closest?.("button")?.getAttribute("aria-label") ?? null,
            },
          };
        },
        { point: coords },
      );
    const closeOffsets = (left, right) => {
      assert.deepEqual(
        left.map((item) => item.id),
        right.map((item) => item.id),
      );
      for (const [index, item] of left.entries()) {
        const target = right[index];
        assert.ok(Math.abs(item.x - target.x) < 0.05);
        assert.ok(Math.abs(item.y - target.y) < 0.05);
        assert.ok(Math.abs(item.width - target.width) < 0.05);
        assert.ok(Math.abs(item.height - target.height) < 0.05);
      }
    };
    const assertLayoutStable = (frame, baseline) => {
      assert.equal(frame.scale, baseline.scale);
      assert.deepEqual(frame.ids, baseline.ids);
      closeOffsets(frame.offsets, baseline.offsets);
      for (const [index, value] of baseline.canvas.entries())
        assert.ok(Math.abs(frame.canvas[index] - value) < 0.05);
      assert.deepEqual(frame.ancestors, baseline.ancestors);
      assert.deepEqual(frame.window, baseline.window);
      assert.deepEqual(frame.selected, baseline.selected);
      assert.deepEqual(frame.translates, baseline.translates);
    };
    const cardShift = (frame, baseline) => {
      assert.deepEqual(
        frame.canvasCard.map((item) => item.id),
        baseline.canvasCard.map((item) => item.id),
      );
      const shift = {
        x: frame.canvasCard[0].x - baseline.canvasCard[0].x,
        y: frame.canvasCard[0].y - baseline.canvasCard[0].y,
      };
      for (const [index, item] of frame.canvasCard.entries()) {
        const base = baseline.canvasCard[index];
        assert.ok(Math.abs(item.x - base.x - shift.x) < 0.05);
        assert.ok(Math.abs(item.y - base.y - shift.y) < 0.05);
      }
      return shift;
    };
    const chosen = await canvas.evaluate((element) => {
      const blocked =
        '[id^="workflow-card:"], [id^="workflow-branch:"], button, [role="button"], input, textarea, select, [role="slider"]';
      const describe = (coords) => {
        const hit = document.elementFromPoint(coords.x, coords.y);
        return {
          point: coords,
          tag: hit?.tagName ?? null,
          inside: Boolean(hit && element.contains(hit)),
          blank: Boolean(hit && element.contains(hit) && !hit.closest(blocked)),
          card: Boolean(hit?.closest('[id^="workflow-card:"]')),
          control: Boolean(hit?.closest('button, [role="button"]')),
        };
      };
      const view = element.getBoundingClientRect();
      for (const fy of [0.75, 0.65, 0.55, 0.4, 0.3, 0.2, 0.85])
        for (const fx of [0.12, 0.2, 0.3, 0.5, 0.7, 0.8, 0.88]) {
          const candidate = {
            x: view.left + view.width * fx,
            y: view.top + view.height * fy,
          };
          if (
            candidate.x < 4 ||
            candidate.y < 4 ||
            candidate.x > window.innerWidth - 4 ||
            candidate.y > window.innerHeight - 4
          )
            continue;
          const start = describe(candidate);
          if (!start.blank) continue;
          const delta = { x: 0, y: -58 };
          const end = { x: candidate.x + delta.x, y: candidate.y + delta.y };
          if (end.y < Math.max(4, view.top + 4) || end.y > view.bottom - 4 || end.y < 4) continue;
          const endHit = describe(end);
          if (!endHit.inside) continue;
          return { point: candidate, delta, end, hit: start, endHit };
        }
      throw new Error("No blank wide touch start point found");
    });
    assert.equal(chosen.hit.blank, true);
    assert.equal(chosen.hit.card, false);
    assert.equal(chosen.hit.control, false);
    const baseline = await read(chosen.point);
    await point("touchStart", chosen.point.x, chosen.point.y);
    for (let step = 1; step <= 10; step += 1) {
      await point(
        "touchMove",
        chosen.point.x + (chosen.delta.x * step) / 10,
        chosen.point.y + (chosen.delta.y * step) / 10,
      );
    }
    await point("touchEnd");
    await settle();
    const panned = await read(chosen.end);
    const panShift = cardShift(panned, baseline);
    assert.ok(Math.abs(panShift.x - chosen.delta.x) < 2.5);
    assert.ok(Math.abs(panShift.y - chosen.delta.y) < 2.5);
    assert.ok(panShift.y < -40);
    assertLayoutStable(panned, baseline);
    assert.equal(panned.hit.inside, true);
    record("background-pan", {
      hit: chosen.hit,
      endHit: chosen.endHit,
      endHitAfterPan: panned.hit,
      delta: chosen.delta,
      shift: panShift,
      dy: panShift.y,
      assertions: {
        hitBlank: chosen.hit.blank,
        endInsideCanvas: panned.hit.inside,
        cardRelativeShift: panShift,
        canvasStable: true,
        worldLayoutOffsetsStable: true,
        topologyStable: true,
        scaleStable: true,
        ancestorsStable: true,
        windowStable: true,
        selectedUnchanged: true,
        translateUnchanged: true,
      },
    });

    const sourceBox = await box(source);
    const pinchPoint = { x: sourceBox.cx, y: sourceBox.cy };
    const pinchBefore = await read(pinchPoint);
    const dispatch = (type, span) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: span
          ? [
              { x: pinchPoint.x - span, y: pinchPoint.y, id: 1 },
              { x: pinchPoint.x + span, y: pinchPoint.y, id: 2 },
            ]
          : [],
      });
    const startSpan = sourceBox.width / 2 + 20;
    await dispatch("touchStart", startSpan);
    await dispatch("touchMove", startSpan * 1.15);
    await dispatch("touchMove", startSpan * 1.25);
    await dispatch("touchEnd");
    await settle();
    const pinchAfter = await read(pinchPoint);
    const zoomed = await box(source);
    const drift = Math.hypot(zoomed.cx - sourceBox.cx, zoomed.cy - sourceBox.cy);
    const worldDrift = Math.hypot(
      pinchAfter.worldPoint.x - pinchBefore.worldPoint.x,
      pinchAfter.worldPoint.y - pinchBefore.worldPoint.y,
    );
    assert.ok(zoomed.width > sourceBox.width * 1.2);
    assert.ok(drift < 2, "touch pinch anchor drift: " + drift);
    assert.ok(worldDrift < 2, "touch pinch world anchor drift: " + worldDrift);
    assert.ok(pinchAfter.scale > pinchBefore.scale);
    closeOffsets(pinchAfter.offsets, pinchBefore.offsets);
    for (const [index, value] of baseline.canvas.entries())
      assert.ok(Math.abs(pinchAfter.canvas[index] - value) < 0.05);
    assert.deepEqual(pinchAfter.ancestors, baseline.ancestors);
    assert.deepEqual(pinchAfter.window, baseline.window);
    assert.deepEqual(pinchAfter.selected, baseline.selected);
    assert.deepEqual(pinchAfter.translates, baseline.translates);
    await unchanged();
    record("pinch", {
      scale: zoomed.width / sourceBox.width,
      drift,
      worldDrift,
      assertions: {
        anchorHeld: drift < 2 && worldDrift < 2,
        relativeLayoutStable: true,
        canvasStable: true,
        ancestorsStable: true,
        windowStable: true,
      },
    });

    const zoomIn = button("放大");
    await zoomIn.scrollIntoViewIfNeeded();
    await settle();
    const zoomControl = await box(zoomIn);
    const controlPoint = { x: zoomControl.cx, y: zoomControl.cy };
    const controlHit = await page.evaluate((coords) => {
      const hit = document.elementFromPoint(coords.x, coords.y);
      return {
        tag: hit?.tagName ?? null,
        label: hit?.closest("button")?.getAttribute("aria-label") ?? null,
      };
    }, controlPoint);
    assert.equal(controlHit.label, "放大");
    const beforeControl = await read(chosen.point);
    await point("touchStart", controlPoint.x, controlPoint.y);
    await point("touchEnd");
    await settle();
    const afterTap = await read(chosen.point);
    assert.ok(afterTap.scale > beforeControl.scale);
    closeOffsets(afterTap.offsets, beforeControl.offsets);
    for (const [index, value] of beforeControl.canvas.entries())
      assert.ok(Math.abs(afterTap.canvas[index] - value) < 0.05);
    assert.deepEqual(afterTap.ancestors, beforeControl.ancestors);
    assert.deepEqual(afterTap.window, beforeControl.window);
    record("control-tap", {
      hit: controlHit,
      scaleBefore: beforeControl.scale,
      scaleAfter: afterTap.scale,
      assertions: {
        controlResponded: afterTap.scale > beforeControl.scale,
        canvasViewportStable: true,
        relativeLayoutStable: true,
        ancestorsStable: true,
        windowStable: true,
      },
    });
    const dragEnd = {
      x: controlPoint.x,
      y: Math.max(8, controlPoint.y - 60),
    };
    await point("touchStart", controlPoint.x, controlPoint.y);
    for (let step = 1; step <= 8; step += 1) {
      await point(
        "touchMove",
        controlPoint.x + ((dragEnd.x - controlPoint.x) * step) / 8,
        controlPoint.y + ((dragEnd.y - controlPoint.y) * step) / 8,
      );
    }
    await point("touchEnd");
    await settle();
    const afterDrag = await read(chosen.point);
    assert.equal(afterDrag.scale, afterTap.scale);
    assert.deepEqual(afterDrag.ids, afterTap.ids);
    closeOffsets(afterDrag.offsets, afterTap.offsets);
    cardShift(afterDrag, afterTap);
    for (const [index, value] of afterTap.canvas.entries())
      assert.ok(Math.abs(afterDrag.canvas[index] - value) < 0.05);
    assert.deepEqual(afterDrag.ancestors, afterTap.ancestors);
    assert.deepEqual(afterDrag.window, afterTap.window);
    record("control-drag", {
      from: controlPoint,
      to: dragEnd,
      hit: controlHit,
      assertions: {
        canvasUnmoved: true,
        scaleUnchanged: afterDrag.scale === afterTap.scale,
        relativeLayoutStable: true,
        ancestorsStable: true,
        windowStable: true,
      },
    });
    await page.setViewportSize(viewport);
    await settle();
  }
  async function compactMonitor(el) {
    const panel = el.closest('[data-testid="workflow-panel"]');
    if (!panel) throw new Error("The compact workflow panel is missing");
    panel.scrollTop = 0;
    el.scrollIntoView({ block: "center", behavior: "instant" });
    const reference = el.querySelector('[id="workflow-card:request"]');
    if (!reference) throw new Error("The fitted canvas has no request card");
    const ancestors = [];
    for (let parent = el.parentElement; parent; parent = parent.parentElement)
      if (parent !== document.scrollingElement) ancestors.push(parent);
    const view = el.getBoundingClientRect();
    const x = view.left + 24;
    const y = view.bottom - 32;
    const target = document.elementFromPoint(x, y);
    const blocked =
      '[id^="workflow-card:"], [id^="workflow-branch:"], button, [role="button"], input, textarea, select, [role="slider"]';
    if (!el.contains(target) || target?.closest(blocked))
      throw new Error("Gesture missed the fitted canvas background");
    let phase = "idle";
    const sample = () => {
      const surface = el.getBoundingClientRect();
      const cardRect = reference.getBoundingClientRect();
      return {
        phase,
        time: performance.now(),
        top: panel.scrollTop,
        left: panel.scrollLeft,
        maxTop: panel.scrollHeight - panel.clientHeight,
        window: [window.scrollX, window.scrollY],
        canvas: [surface.x, surface.y, surface.width, surface.height],
        card: [cardRect.x - surface.x, cardRect.y - surface.y],
        cardSize: [cardRect.width, cardRect.height],
        ancestors: ancestors.map((parent) => [
          parent === panel ? "panel" : (parent.getAttribute("data-testid") ?? parent.tagName),
          parent.scrollLeft,
          parent.scrollTop,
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
      },
      start: frames[0],
      frames,
      read: () => sample(),
      setPhase: (value) => {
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
  }
  const assertCompactFrameStable = (frame, start) => {
    assert.ok(frame.top >= -0.5 && frame.top <= start.maxTop + 0.5);
    assert.equal(frame.left, start.left);
    assert.deepEqual(frame.window, start.window);
    assert.ok(Math.abs(frame.cardSize[0] - start.cardSize[0]) < 0.05);
    assert.ok(Math.abs(frame.cardSize[1] - start.cardSize[1]) < 0.05);
    assert.ok(Math.hypot(frame.card[0] - start.card[0], frame.card[1] - start.card[1]) < 0.01);
    for (let index = 0; index < start.ancestors.length; index += 1) {
      const baseline = start.ancestors[index];
      const current = frame.ancestors[index];
      assert.equal(current[0], baseline[0]);
      assert.equal(current[1], baseline[1]);
      if (baseline[0] !== "panel") assert.equal(current[2], baseline[2]);
    }
  };
  async function settleCompactMonitor(monitor) {
    return await monitor.evaluate(async (handle) => {
      let stable = 0;
      let previous = handle.read().top;
      const deadline = Date.now() + 3000;
      while (stable < 12 && Date.now() < deadline) {
        await new Promise(requestAnimationFrame);
        const top = handle.read().top;
        stable = top === previous ? stable + 1 : 0;
        previous = top;
      }
      return handle;
    });
  }
  async function checkCompactInertia(entry) {
    for (const input of ["wheel", "touch"]) {
      const monitor = await canvas.evaluateHandle(compactMonitor);
      try {
        const start = await monitor.evaluate((handle) => ({
          x: handle.x,
          y: handle.y,
          hit: handle.hit,
          state: handle.start,
        }));
        assert.equal(start.hit.inside, true);
        assert.equal(start.hit.blank, true);
        const inputEvents = [];
        const stepResponses = [];
        let injectedDeltas = [];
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
            await settle();
            const after = await monitor.evaluate((handle) => handle.read());
            stepResponses.push({
              deltaY: amount,
              panelDelta: after.top - before.top,
              topBefore: before.top,
              topAfter: after.top,
            });
          }
          await monitor.evaluate((handle) => handle.setPhase("after-wheel-input"));
        } else {
          await monitor.evaluate((handle) => handle.setPhase("touch-input"));
          inputEvents.push({ kind: "touch-start", injected: false, x: start.x, y: start.y });
          await point("touchStart", start.x, start.y);
          for (let i = 1; i <= 8; i += 1) {
            inputEvents.push({
              kind: "touch-move",
              injected: false,
              step: i,
              dy: -18,
            });
            await point("touchMove", start.x, start.y - i * 18);
            await page.evaluate(() => new Promise(requestAnimationFrame));
          }
          // Mark release on the browser event, not before the CDP round trip.
          await monitor.evaluate((handle) => {
            window.addEventListener("touchend", () => handle.setPhase("after-touch-release"), {
              once: true,
              capture: true,
            });
          });
          inputEvents.push({ kind: "touch-end", injected: false });
          await point("touchEnd");
        }
        await settleCompactMonitor(monitor);
        const frames = await monitor.evaluate((handle) => {
          handle.setPhase("settled");
          return handle.stop();
        });
        const inputEndPhase = input === "wheel" ? "after-wheel-input" : "after-touch-release";
        const inputEndFrameIndex = frames.findIndex((frame) => frame.phase === inputEndPhase);
        assert.ok(inputEndFrameIndex >= 0, "Missing browser input end");
        const inputEndTop = frames[inputEndFrameIndex].top;
        const settledTop = frames.at(-1).top;
        for (const frame of frames) assertCompactFrameStable(frame, start.state);
        const panelDelta = settledTop - start.state.top;
        assert.ok(panelDelta > 40, "Compact inertia input did not scroll only the panel");
        const postFrames = frames.slice(Math.max(0, inputEndFrameIndex));
        const postDeltas = postFrames
          .slice(1)
          .map((frame, index) => frame.top - postFrames[index].top);
        const tailStable =
          postFrames.length >= 12 &&
          postFrames.slice(-12).every((frame) => Math.abs(frame.top - settledTop) < 0.5);
        assert.ok(tailStable, "Compact panel did not settle after input end");
        let decayMonotonic;
        if (input === "wheel") {
          assert.ok(stepResponses.length > 0);
          assert.ok(stepResponses.every((response) => response.panelDelta >= -0.5));
          assert.ok(stepResponses.some((response) => response.panelDelta > 0));
          decayMonotonic = stepResponses.every(
            (response, index) =>
              index === 0 || response.panelDelta <= stepResponses[index - 1].panelDelta + 0.5,
          );
        } else {
          assert.ok(postDeltas.every((delta) => delta >= -0.5));
          assert.ok(postDeltas.some((delta) => delta > 0.5));
          const blockMax = [];
          for (let index = 0; index < postDeltas.length; index += 4)
            blockMax.push(Math.max(...postDeltas.slice(index, index + 4), 0));
          decayMonotonic = blockMax.every(
            (value, index) => index === 0 || value <= blockMax[index - 1] + 1,
          );
        }
        if (!decayMonotonic) {
          record("compact-inertia-failure", {
            entry,
            input,
            inputEvents,
            stepResponses,
            frames,
            postDeltas,
          });
        }
        assert.ok(decayMonotonic, "Compact inertia response did not decay or stop");
        const assertions = {
          hitBlank: true,
          injectedTail: input === "wheel",
          browserObservedPostRelease: input === "touch",
          inputEndPhase,
          inputEndFrameIndex,
          inputEndTop,
          settledTop,
          panelDelta,
          decayMonotonic,
          settledStable: tailStable,
          boundaryClamped:
            frames.every((frame) => frame.top >= -0.5) &&
            frames.every((frame) => frame.top <= start.state.maxTop + 0.5),
          cardRelativeToCanvasStable: true,
          cardStyleStable: true,
          ancestorsStable: true,
          outerWindowStable: true,
          panelScrollOnly: true,
          noGestureResidual: true,
        };
        record(`compact-${input}-inertia`, {
          entry,
          input,
          x: start.x,
          y: start.y,
          hit: start.hit,
          start: { x: start.x, y: start.y, state: start.state },
          maxTop: start.state.maxTop,
          injectedDeltas: input === "wheel" ? injectedDeltas : null,
          inputEvents,
          stepResponses,
          inputEndFrameIndex,
          inputEndTop,
          settledTop,
          postReleaseDeltas: input === "touch" ? postDeltas : null,
          frames,
          assertions,
        });
      } finally {
        await monitor.evaluate((handle) => handle.dispose());
        await monitor.dispose();
      }
    }
    await shot(entry + "-compact-inertia");
  }
  async function checkCompactScroll(entry) {
    await page.setViewportSize({ width: 390, height: 620 });
    await settle();
    await click(button("适应画布"));
    for (const input of ["wheel", "touch"]) {
      const monitor = await canvas.evaluateHandle(compactMonitor);
      try {
        const start = await monitor.evaluate((handle) => ({
          x: handle.x,
          y: handle.y,
          hit: handle.hit,
          state: handle.start,
        }));
        const { x, y } = start;
        assert.equal(start.hit.inside, true);
        assert.equal(start.hit.blank, true);
        if (input === "wheel") {
          await page.mouse.move(x, y);
          await page.mouse.wheel(0, 144);
        } else {
          await point("touchStart", x, y);
          for (let i = 1; i <= 8; i++) await point("touchMove", x, y - i * 18);
          await point("touchEnd");
        }
        await page.waitForFunction((initial) => {
          const panel = document.querySelector('[data-testid="workflow-panel"]');
          return panel && panel.scrollTop > initial + 40;
        }, start.state.top);
        await settleCompactMonitor(monitor);
        const frames = await monitor.evaluate((handle) => handle.stop());
        for (const frame of frames) assertCompactFrameStable(frame, start.state);
        const settled = frames.at(-1);
        assert.ok(settled.top > start.state.top + 40);
        record("compact-" + input, {
          ...start,
          dy: settled.top - start.state.top,
          entry,
          frames,
        });
      } finally {
        await monitor.evaluate((handle) => handle.dispose());
        await monitor.dispose();
      }
    }
    await shot(entry + "-compact-scroll");
    await checkCompactInertia(entry);
    await page.setViewportSize(viewport);
    await settle();
  }
  async function checkCompactFirstInput() {
    const readState = () =>
      canvas.evaluate((el) => {
        const panel = el.closest('[data-testid="workflow-panel"]');
        const cards = [...el.querySelectorAll('[id^="workflow-card:"]')];
        const first = cards[0];
        if (!first) throw new Error("No workflow card");
        const view = el.getBoundingClientRect();
        const firstRect = first.getBoundingClientRect();
        const scale = firstRect.width / 284;
        const rects = cards.map((cardElement) => {
          const rect = cardElement.getBoundingClientRect();
          return {
            id: cardElement.id.slice("workflow-card:".length),
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          };
        });
        const ancestors = [];
        for (let parent = el.parentElement; parent; parent = parent.parentElement)
          if (parent !== document.scrollingElement)
            ancestors.push([
              parent === panel ? "panel" : (parent.getAttribute("data-testid") ?? parent.tagName),
              parent.scrollLeft,
              parent.scrollTop,
            ]);
        return {
          panelFound: Boolean(panel),
          scrollable: Boolean(panel && panel.scrollHeight > panel.clientHeight + 10),
          panelTop: panel ? panel.scrollTop : null,
          panelMaxTop: panel ? panel.scrollHeight - panel.clientHeight : null,
          canvas: [view.x, view.y, view.width, view.height],
          cardRelative: [rects[0].x - view.x, rects[0].y - view.y],
          cardSize: [rects[0].width, rects[0].height],
          scale,
          ids: rects.map((rect) => rect.id),
          offsets: rects.map((rect) => ({
            id: rect.id,
            x: (rect.x - firstRect.x) / scale,
            y: (rect.y - firstRect.y) / scale,
            width: rect.width / scale,
            height: rect.height / scale,
          })),
          window: [window.scrollX, window.scrollY],
          ancestors,
          selected: cards
            .filter((cardElement) => cardElement.getAttribute("aria-selected") === "true")
            .map((cardElement) => cardElement.id.slice("workflow-card:".length)),
          translates: cards.map((cardElement) => [
            cardElement.id.slice("workflow-card:".length),
            getComputedStyle(cardElement).translate,
          ]),
        };
      });
    const assertOffsetsEqual = (actual, expected) => {
      assert.equal(actual.length, expected.length);
      for (const [index, offset] of actual.entries()) {
        const base = expected[index];
        assert.equal(offset.id, base.id);
        assert.ok(Math.abs(offset.x - base.x) < 0.05);
        assert.ok(Math.abs(offset.y - base.y) < 0.05);
        assert.ok(Math.abs(offset.width - base.width) < 0.05);
        assert.ok(Math.abs(offset.height - base.height) < 0.05);
      }
    };
    const assertAncestorsWithoutPanel = (actual, expected) => {
      for (let index = 0; index < expected.length; index += 1) {
        const base = expected[index];
        const current = actual[index];
        assert.ok(current);
        assert.equal(current[0], base[0]);
        if (base[0] !== "panel") assert.deepEqual(current, base);
      }
    };
    const compactPreFitMonitor = (el) => {
      const panel = el.closest('[data-testid="workflow-panel"]');
      if (!panel) throw new Error("The compact workflow panel is missing");
      const reference = el.querySelector('[id="workflow-card:request"]');
      if (!reference) throw new Error("The narrowed canvas has no request card");
      const ancestors = [];
      for (let parent = el.parentElement; parent; parent = parent.parentElement)
        if (parent !== document.scrollingElement) ancestors.push(parent);
      const blocked =
        '[id^="workflow-card:"], [id^="workflow-branch:"], button, [role="button"], input, textarea, select, [role="slider"]';
      const choosePoint = () => {
        const view = el.getBoundingClientRect();
        const panelRect = panel.getBoundingClientRect();
        const blockedRects = [...el.querySelectorAll(blocked)].map((node) =>
          node.getBoundingClientRect(),
        );
        let chosen;
        for (let ix = 1; ix <= 19; ix += 1)
          for (let iy = 1; iy <= 19; iy += 1) {
            const candidate = {
              x: view.left + (view.width * ix) / 20,
              y: view.top + (view.height * iy) / 20,
            };
            const visible =
              candidate.x >= Math.max(4, view.left + 4, panelRect.left + 4) &&
              candidate.x <= Math.min(window.innerWidth - 4, view.right - 4, panelRect.right - 4) &&
              candidate.y >= Math.max(4, view.top + 4, panelRect.top + 4) &&
              candidate.y <=
                Math.min(window.innerHeight - 4, view.bottom - 4, panelRect.bottom - 4);
            if (!visible) continue;
            const target = document.elementFromPoint(candidate.x, candidate.y);
            if (
              !target ||
              !el.contains(target) ||
              target.closest(blocked) ||
              !panel.contains(target)
            )
              continue;
            const clearance = Math.min(
              ...blockedRects.map((rect) =>
                Math.hypot(
                  Math.max(rect.left - candidate.x, 0, candidate.x - rect.right),
                  Math.max(rect.top - candidate.y, 0, candidate.y - rect.bottom),
                ),
              ),
            );
            if (!chosen || clearance > chosen.clearance) chosen = { ...candidate, clearance };
          }
        if (!chosen || chosen.clearance < 12)
          throw new Error("The first narrow gesture missed the canvas background");
        return chosen;
      };
      const { x, y } = choosePoint();
      const target = document.elementFromPoint(x, y);
      const cards = [...el.querySelectorAll('[id^="workflow-card:"]')];
      let phase = "idle";
      const sample = () => {
        const surface = el.getBoundingClientRect();
        const cardRect = reference.getBoundingClientRect();
        return {
          phase,
          time: performance.now(),
          top: panel.scrollTop,
          left: panel.scrollLeft,
          maxTop: panel.scrollHeight - panel.clientHeight,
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
            .filter((cardElement) => cardElement.getAttribute("aria-selected") === "true")
            .map((cardElement) => cardElement.id.slice("workflow-card:".length)),
          translates: cards.map((cardElement) => [
            cardElement.id.slice("workflow-card:".length),
            getComputedStyle(cardElement).translate,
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
        },
        start: frames[0],
        frames,
        read: () => sample(),
        setPhase: (value) => {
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
    };
    for (const input of ["wheel", "touch"]) {
      await page.goto("about:blank");
      await page.setViewportSize({ width: 1150, height: 844 });
      await loadWorkflow(script);
      await button("展开工作流图").waitFor();
      await click(button("展开工作流图"));
      await source.waitFor();
      await settle();
      const wideBefore = await readState();
      const widePoint = await canvas.evaluate((el) => {
        const blocked =
          '[id^="workflow-card:"], [id^="workflow-branch:"], button, [role="button"], input, textarea, select, [role="slider"]';
        const view = el.getBoundingClientRect();
        for (const fy of [0.3, 0.4, 0.2, 0.1, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85])
          for (const fx of [
            0.12, 0.2, 0.3, 0.5, 0.7, 0.8, 0.88, 0.08, 0.15, 0.25, 0.4, 0.55, 0.85,
          ]) {
            const candidate = {
              x: view.left + view.width * fx,
              y: view.top + view.height * fy,
            };
            if (
              candidate.x < 4 ||
              candidate.x > window.innerWidth - 4 ||
              candidate.y < 4 ||
              candidate.y > window.innerHeight - 4
            )
              continue;
            const target = document.elementFromPoint(candidate.x, candidate.y);
            if (target && el.contains(target) && !target.closest(blocked)) return candidate;
          }
        throw new Error("No wide blank canvas point found");
      });
      const wideInputEvents = [];
      if (input === "wheel") {
        wideInputEvents.push({ kind: "wheel", deltaY: 90 });
        await page.mouse.move(widePoint.x, widePoint.y);
        await page.mouse.wheel(0, 90);
      } else {
        wideInputEvents.push({ kind: "touch-start" });
        await point("touchStart", widePoint.x, widePoint.y);
        for (let step = 1; step <= 8; step += 1) {
          wideInputEvents.push({ kind: "touch-move", step, deltaY: -12 });
          await point("touchMove", widePoint.x, widePoint.y - step * 12);
          await settle();
        }
        wideInputEvents.push({ kind: "touch-end" });
        await point("touchEnd");
      }
      let wideAfterPan;
      const wideDeadline = Date.now() + 3000;
      do {
        await settle();
        wideAfterPan = await readState();
        if (
          Math.hypot(
            wideAfterPan.cardRelative[0] - wideBefore.cardRelative[0],
            wideAfterPan.cardRelative[1] - wideBefore.cardRelative[1],
          ) > 20
        )
          break;
        await page.waitForTimeout(30);
      } while (Date.now() < wideDeadline);
      const wideShift = [
        wideAfterPan.cardRelative[0] - wideBefore.cardRelative[0],
        wideAfterPan.cardRelative[1] - wideBefore.cardRelative[1],
      ];
      assert.ok(Math.hypot(...wideShift) > 20, "Wide pan offset was not established");
      assert.equal(wideAfterPan.scale, wideBefore.scale);
      assert.deepEqual(wideAfterPan.ids, wideBefore.ids);
      assert.deepEqual(wideAfterPan.ancestors, wideBefore.ancestors);
      assert.deepEqual(wideAfterPan.window, wideBefore.window);
      assert.deepEqual(wideAfterPan.canvas, wideBefore.canvas);
      assert.deepEqual(wideAfterPan.selected, []);
      assert.ok(wideAfterPan.translates.every(([, translate]) => translate === "none"));
      assertOffsetsEqual(wideAfterPan.offsets, wideBefore.offsets);
      const widePan = {
        point: widePoint,
        before: wideBefore,
        after: wideAfterPan,
        events: wideInputEvents,
        shift: wideShift,
      };
      await page.setViewportSize({ width: 390, height: 620 });
      await page.waitForTimeout(150);
      await settle();
      const narrowBeforePositioning = await readState();
      assert.equal(narrowBeforePositioning.panelFound, true);
      assert.equal(narrowBeforePositioning.scrollable, true);
      assert.deepEqual(narrowBeforePositioning.ids, wideAfterPan.ids);
      assert.deepEqual(narrowBeforePositioning.selected, wideAfterPan.selected);
      assert.ok(narrowBeforePositioning.translates.every(([, translate]) => translate === "none"));
      assert.deepEqual(narrowBeforePositioning.window, wideAfterPan.window);
      const positioning = await canvas.evaluate((el) => {
        const panel = el.closest('[data-testid="workflow-panel"]');
        if (!panel) throw new Error("The compact workflow panel is missing");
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
      await settle();
      const narrowBeforeFirstInput = await readState();
      assert.equal(positioning.after, positioning.target);
      assert.ok(positioning.maxTop - positioning.after > 60);
      assert.ok(
        narrowBeforeFirstInput.panelTop !== null &&
          Math.abs(narrowBeforeFirstInput.panelTop - positioning.after) < 0.5,
      );
      assert.ok(
        Math.hypot(
          narrowBeforeFirstInput.cardRelative[0] - narrowBeforePositioning.cardRelative[0],
          narrowBeforeFirstInput.cardRelative[1] - narrowBeforePositioning.cardRelative[1],
        ) < 0.05,
      );
      assert.ok(
        Math.abs(narrowBeforeFirstInput.cardSize[0] - narrowBeforePositioning.cardSize[0]) < 0.05,
      );
      assert.ok(
        Math.abs(narrowBeforeFirstInput.cardSize[1] - narrowBeforePositioning.cardSize[1]) < 0.05,
      );
      assert.ok(Math.abs(narrowBeforeFirstInput.scale - narrowBeforePositioning.scale) < 0.0001);
      assert.deepEqual(narrowBeforeFirstInput.ids, narrowBeforePositioning.ids);
      assertOffsetsEqual(narrowBeforeFirstInput.offsets, narrowBeforePositioning.offsets);
      assert.deepEqual(narrowBeforeFirstInput.window, narrowBeforePositioning.window);
      assert.deepEqual(narrowBeforeFirstInput.selected, narrowBeforePositioning.selected);
      assert.deepEqual(narrowBeforeFirstInput.translates, narrowBeforePositioning.translates);
      assertAncestorsWithoutPanel(
        narrowBeforeFirstInput.ancestors,
        narrowBeforePositioning.ancestors,
      );
      await shot(input + "-pre-fit-before");
      const monitor = await canvas.evaluateHandle(compactPreFitMonitor);
      try {
        const start = await monitor.evaluate((handle) => ({
          x: handle.x,
          y: handle.y,
          hit: handle.hit,
          state: handle.start,
        }));
        assert.equal(start.hit.inside, true);
        assert.equal(start.hit.blank, true);
        assert.ok(start.state.maxTop - start.state.top > 60);
        const inputEvents = [];
        if (input === "wheel") {
          await monitor.evaluate((handle) => handle.setPhase("pre-fit-wheel-input"));
          inputEvents.push({ kind: "wheel", injected: false, deltaY: 144 });
          await page.mouse.move(start.x, start.y);
          await page.mouse.wheel(0, 144);
          await monitor.evaluate((handle) => handle.setPhase("after-pre-fit-wheel-input"));
        } else {
          await monitor.evaluate((handle) => handle.setPhase("pre-fit-touch-input"));
          inputEvents.push({ kind: "touch-start", injected: false });
          await point("touchStart", start.x, start.y);
          for (let step = 1; step <= 8; step += 1) {
            inputEvents.push({ kind: "touch-move", injected: false, step, deltaY: -18 });
            await point("touchMove", start.x, start.y - step * 18);
            await settle();
          }
          await monitor.evaluate((handle) => handle.setPhase("after-pre-fit-touch-release"));
          inputEvents.push({ kind: "touch-end", injected: false });
          await point("touchEnd");
        }
        await page.waitForFunction((initial) => {
          const panel = document.querySelector('[data-testid="workflow-panel"]');
          return panel && panel.scrollTop > initial + 40;
        }, start.state.top);
        await settleCompactMonitor(monitor);
        const frames = await monitor.evaluate((handle) => {
          handle.setPhase("pre-fit-settled");
          return handle.stop();
        });
        const inputEndPhase =
          input === "wheel" ? "after-pre-fit-wheel-input" : "after-pre-fit-touch-release";
        const inputEndFrameIndex = frames.findIndex((frame) => frame.phase === inputEndPhase);
        const inputEndTop = frames[Math.max(0, inputEndFrameIndex)].top;
        const settledTop = frames.at(-1).top;
        for (const frame of frames) {
          assertCompactFrameStable(frame, start.state);
          assert.ok(frame.top >= start.state.top - 0.5);
          assert.deepEqual(frame.selected, start.state.selected);
          assert.deepEqual(frame.translates, start.state.translates);
        }
        assert.ok(settledTop - start.state.top > 40);
        assert.ok(frames.length > 12);
        assert.ok(frames.slice(-12).every((frame) => Math.abs(frame.top - settledTop) < 0.5));
        assert.deepEqual(start.state.selected, []);
        assert.ok(start.state.translates.every(([, translate]) => translate === "none"));
        assert.ok(start.state.maxTop - start.state.top > 60);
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
        record("compact-" + input + "-pre-fit", {
          entry: "from-wide",
          input,
          preparation: {
            wideFit: false,
            initialWindow: wideBefore.window,
            reason:
              "Avoid Playwright tap Fit auto-scrolling the outer document before the measured first narrow gesture",
          },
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
        });
        await shot(input + "-pre-fit-settled");
      } finally {
        await monitor.evaluate((handle) => handle.dispose());
        await monitor.dispose();
      }
      await page.setViewportSize(viewport);
      await settle();
    }
  }
  async function branchDrag(kind) {
    await page.goto("about:blank");
    await page.setViewportSize(viewport);
    const ask = (id, inputs) => ({
      kind: "user-input",
      id,
      label: id,
      question: id,
      output: id + ".json",
      inputs,
    });
    const siblings = [ask("move"), ask("neighbor"), ask("dependent", ["move.json"])];
    const other = [ask("other")];
    const predicate = { file: "decision.json", equals: true };
    const container = { kind, id: "container", label: "Container" };
    if (kind === "parallel") container.branches = [siblings, other];
    if (kind === "condition")
      Object.assign(container, { condition: predicate, whenTrue: siblings, otherwise: other });
    if (kind === "loop")
      Object.assign(container, {
        maxIterations: 2,
        until: predicate,
        body: siblings,
        onLimit: other,
      });
    const prefix = 'await workflow(r"""\n';
    const suffix = '\n""")';
    await loadWorkflow(prefix + JSON.stringify({ version: 1, nodes: [container] }) + suffix);
    await click(button("展开工作流图"));
    await click(button("展开全部分支"));
    const moving = card("move");
    const neighbor = card("neighbor");
    const external = card("other");
    await moving.waitFor();
    await moving.scrollIntoViewIfNeeded();
    await canvas.evaluate((el) => {
      window.dragEvidence = [];
      for (const type of [
        "pointerdown",
        "gotpointercapture",
        "lostpointercapture",
        "pointercancel",
        "pointerup",
      ]) {
        el.addEventListener(
          type,
          (event) => {
            window.dragEvidence.push({
              type,
              target:
                event.target === el
                  ? "workflow-canvas"
                  : event.target.closest?.('[id^="workflow-card:"]')?.id,
              pointer: event.pointerId,
              input: event.pointerType,
              trusted: event.isTrusted,
            });
          },
          true,
        );
      }
    });
    const branchOrder = () =>
      canvas
        .locator('[id^="workflow-card:"]')
        .evaluateAll((cards) =>
          cards
            .map(({ id }) => id.split(":")[1])
            .filter((id) => ["move", "neighbor", "dependent", "other"].includes(id)),
        );
    const initial = ["move", "neighbor", "dependent", "other"];
    const saves = () => page.evaluate(() => window.savedSources);
    for (const action of ["invalid", "cancel", "capture-loss", "legal"]) {
      const from = await box(moving);
      const target = await box(card(action === "invalid" ? "dependent" : "neighbor"));
      const otherBefore = await box(external);
      const neighborBefore = await box(neighbor);
      if (action === "legal") await shot(kind + "-before");
      await drag(target, moving);
      assert.equal(await moving.evaluate((el) => getComputedStyle(el).pointerEvents), "none");
      assert.ok(Math.abs((await box(moving)).cy - target.cy) < 3);
      assert.deepEqual(await box(neighbor), neighborBefore);
      assert.deepEqual(await box(external), otherBefore);
      const pointer = await canvas.evaluate((el) => {
        const capture = window.dragEvidence.findLast(
          (event) => event.type === "gotpointercapture" && event.target === "workflow-canvas",
        );
        if (!capture || !el.hasPointerCapture(capture.pointer))
          throw new Error("The canvas did not hold pointer capture");
        return capture.pointer;
      });
      if (action === "legal") await shot(kind + "-insertion");
      if (action === "capture-loss") {
        await canvas.evaluate((el, id) => el.releasePointerCapture(id), pointer);
        if (touch) await point("touchMove", target.cx, target.cy + 1);
        else await page.mouse.move(target.cx, target.cy + 1);
      }
      if (action === "cancel") {
        if (touch) await point("touchCancel");
        else {
          // Chromium DevTools has no mouse cancel command.
          await canvas.evaluate(
            (el, id) =>
              el.dispatchEvent(
                new PointerEvent("pointercancel", {
                  bubbles: true,
                  pointerId: id,
                  pointerType: "mouse",
                  isPrimary: true,
                }),
              ),
            pointer,
          );
          await page.mouse.up();
        }
        await settle();
      } else await release();
      assert.equal(await moving.evaluate((el) => getComputedStyle(el).translate), "none");
      const legal = action === "legal";
      const expected = legal ? ["neighbor", "move", "dependent", "other"] : initial;
      assert.deepEqual(await branchOrder(), expected);
      assert.deepEqual(await saves(), []);
      assert.equal(await apply.isEnabled(), legal);
      if (legal) {
        await shot(kind + "-released");
        await click(apply);
        const saved = await saves();
        assert.equal(saved.length, 1);
        const [branchRoot] = JSON.parse(
          saved[0].slice(saved[0].indexOf(prefix) + prefix.length, saved[0].lastIndexOf(suffix)),
        ).nodes;
        const lists =
          branchRoot.branches ??
          (kind === "condition"
            ? [branchRoot.whenTrue, branchRoot.otherwise]
            : [branchRoot.body, branchRoot.onLimit]);
        assert.deepEqual(
          lists.flat().map(({ id }) => id),
          expected,
        );
      }
      const events = await page.evaluate(() => window.dragEvidence.splice(0));
      assert.ok(
        events.some(
          (event) =>
            event.type === "pointerdown" && event.target === "workflow-card:move" && event.trusted,
        ),
      );
      if (action === "capture-loss") {
        const lost = events.findIndex(
          (event) =>
            event.type === "lostpointercapture" &&
            event.target === "workflow-canvas" &&
            event.pointer === pointer,
        );
        const released = events.findIndex(
          (event) => event.type === "pointerup" && event.pointer === pointer,
        );
        assert.ok(lost >= 0 && released > lost);
      }
      if (action === "cancel")
        assert.ok(
          events.some(
            (event) =>
              event.type === "pointercancel" && event.input === (touch ? "touch" : "mouse"),
          ),
        );
      record(kind + "-" + action, {
        from,
        target,
        pointer,
        events,
        order: expected,
        saves: (await saves()).length,
      });
    }
  }
  try {
    await button("展开工作流图").waitFor();
    assert.equal(await canvas.count(), 0);
    await shot("collapsed");
    await click(button("展开工作流图"));
    await source.waitFor();
    await unchanged();
    await checkCompactScroll("direct");
    await click(page.getByRole("button", { name: /^展开核对工作树/ }));
    await card("baseline").waitFor();
    // V5's protected anti-idle preflight loop has two visible children:
    // baseline and the folded preflight_ready condition. The loop's sequential
    // children render before the next top-level lead node. Assert the complete
    // expanded order, hierarchy, uniqueness and folding semantics.
    assert.deepEqual(await visibleOrder(), [
      "shared-directory",
      "request",
      "scout",
      "preflight",
      "baseline",
      "preflight_ready",
      "lead",
      "plan",
      "engineer",
      "tester",
      "evidence",
      "cycle",
      "finish",
    ]);
    assert.equal(await card("preflight").count(), 1);
    assert.equal(await card("baseline").count(), 1);
    assert.equal(await card("preflight_ready").count(), 1);
    assert.equal(await card("wait_preflight").count(), 0);
    assert.equal(
      await page.getByRole("button", { name: "展开预检是否完成", exact: true }).count(),
      1,
    );
    assert.equal(await card("lead").count(), 1);
    await click(button("展开全部分支"));
    await shot("branches");
    await click(button("收起全部分支"));
    await unchanged();
    await click(button("收起工作流图"));
    assert.equal(await canvas.count(), 0);
    await click(button("展开工作流图"));
    await source.waitFor();
    await unchanged();
    record("fold-graph-and-branches");
    await click(source);
    await page.getByLabel("拖动调整顺序").waitFor();
    await unchanged();
    record("select");
    await shot("before");
    const origin = await box(source);
    const landing = await box(card("scout"));
    await drag(landing);
    await grabbed();
    const dragged = await box(source);
    const sibling = await box(card("scout"));
    assert.ok(Math.abs(dragged.cy - landing.cy) < 3);
    assert.ok(Math.abs(sibling.cy - landing.cy) < 3);
    record("drag-position", {
      sourceDy: dragged.cy - origin.cy,
      siblingDy: sibling.cy - landing.cy,
    });
    await shot("insertion");
    await release();
    assert.deepEqual(await order(), [
      "shared-directory",
      "scout",
      "request",
      "preflight",
      "lead",
      "plan",
    ]);
    assert.equal(await apply.isEnabled(), true);
    await shot("released");
    await click(apply);
    assert.deepEqual(await page.evaluate(() => window.saved), [
      [
        "scout",
        "request",
        "preflight",
        "lead",
        "plan",
        "engineer",
        "tester",
        "evidence",
        "cycle",
        "finish",
      ],
    ]);
    record("reorder");
    await click(button("重置"));
    await click(button("展开工作流图"));
    await source.waitFor();
    await drag(await box(card("preflight")));
    await grabbed();
    await release();
    await unchanged();
    record("invalid-drop");
    await drag(await box(card("scout")));
    await grabbed();
    await release(true);
    await unchanged();
    record("cancel");
    // Scroll the outer editor enough to bring the bottom edge of the canvas into view.
    await canvas.evaluate((el) => el.scrollIntoView({ block: "end", behavior: "instant" }));
    await settle();
    const view = await box(canvas);
    const before = await box(source);
    const stationary = card("shared-directory");
    const beforePan = await box(stationary);
    assert.ok(before.cy > 0 && view.y + view.height <= viewport.height + 1);
    await drag({ cx: before.cx, cy: view.y + view.height - 4 });
    await grabbed();
    await page.waitForFunction((offset) => {
      const node = document.getElementById("workflow-card:shared-directory");
      return (
        node.getBoundingClientRect().top -
          node.closest('[data-testid="workflow-canvas"]').getBoundingClientRect().top <
        offset - 16
      );
    }, beforePan.y - view.y);
    const afterPan = await box(stationary);
    await shot("edge");
    await release(true);
    await unchanged();
    record("edge-pan", { dy: afterPan.y - beforePan.y });
    await click(button("重置"));
    await click(button("展开工作流图"));
    if (touch) await checkWideTouch();
    else {
      const original = await box(source);
      const originalView = await box(canvas);
      await page.mouse.move(original.cx, original.cy);
      await page.mouse.wheel(0, 65);
      await page.waitForFunction((offset) => {
        const node = document.getElementById("workflow-card:request");
        const surface = node.closest('[data-testid="workflow-canvas"]');
        return node.getBoundingClientRect().top - surface.getBoundingClientRect().top < offset - 50;
      }, original.y - originalView.y);
      const moved = await box(source);
      assert.ok(
        Math.abs((await box(canvas)).y - originalView.y) < 1,
        "outer page moved during pan",
      );
      record("two-finger-pan", { dy: Math.round(moved.y - original.y) });
      // Chromium exposes trackpad pinch as a control-modified wheel event.
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: moved.cx,
        y: moved.cy,
        deltaX: 0,
        deltaY: -90,
        modifiers: 2,
      });
      await page.waitForFunction(
        (w) =>
          document.getElementById("workflow-card:request").getBoundingClientRect().width > w + 10,
        moved.width,
      );
      await settle();
      const zoomed = await box(source);
      const zoomView = await box(canvas);
      const drift = Math.hypot(zoomed.cx - moved.cx, zoomed.cy - moved.cy);
      assert.ok(drift < 2, "pinch anchor drift: " + drift);
      await shot("zoom");
      record("pinch", { scale: zoomed.width / moved.width, drift });
      await click(button("适应画布"));
      await click(button("返回阅读视图"));
      const restored = await box(source),
        nextView = await box(canvas);
      assert.ok(Math.abs(restored.width - zoomed.width) < 1);
      assert.ok(Math.abs(restored.y - nextView.y - (zoomed.y - zoomView.y)) < 1);
      record("restore");
    }
    await page.setViewportSize({ width: 1150, height: 844 });
    await settle();
    await checkCompactScroll("from-wide");
    await click(button("运行态"));
    await click(button("展开工作流图"));
    await source.waitFor();
    await drag(await box(card("scout")));
    assert.equal(await source.evaluate((el) => getComputedStyle(el).translate), "none");
    await release();
    assert.deepEqual(await order(), startOrder);
    assert.equal(await apply.count(), 0);
    await shot("readonly");
    record("read-only");
    for (const kind of ["parallel", "condition", "loop"]) await branchDrag(kind);
    await checkCompactFirstInput();
    assert.deepEqual(errors, []);
  } catch (error) {
    await shot("failure");
    console.error(device, errors, error);
    throw error;
  } finally {
    await page.close();
  }
}

async function simulateMultiCardTrackpad(focusMode = "card") {
  const device = focusMode === "blank" ? "trackpad-multi-card-blank" : "trackpad-multi-card";
  const executionId =
    process.env.PASEO_WORKFLOW_EXECUTION_ID ?? "simulate-multi-card-" + Date.now();
  results.executionId = executionId;
  const testTitle =
    focusMode === "blank" ? "simulate multi-card blank focus" : "simulate multi-card card center";
  const context = await browser.newContext({
    viewport: { width: 1150, height: 844 },
    isMobile: false,
    hasTouch: false,
  });
  const contextId = randomUUID();
  results.contextEvents.push({
    executionId,
    contextId,
    testId: "multi-card-" + focusMode,
    title: testTitle,
    worker: 0,
    retry: 0,
    event: "created",
    at: Date.now(),
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(4000);
  const canvas = page.getByTestId("workflow-canvas");
  const settle = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  const shot = async (name) => {
    const filename = device + "-" + name + ".png";
    await page.screenshot({ path: path.join(dir, filename) });
    results.screenshots.push(filename);
  };
  const record = (name, details = {}) => {
    results.checks.push({ device, name, ...details });
    console.log(device, name, details);
  };
  const read = (coords) =>
    canvas.evaluate(
      (element, input) => {
        const cards = [...element.querySelectorAll('[id^="workflow-card:"]')];
        const rects = cards.map((cardElement) => {
          const rect = cardElement.getBoundingClientRect();
          return {
            id: cardElement.id.slice("workflow-card:".length),
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          };
        });
        const first = rects[0];
        if (!first) throw new Error("No workflow card");
        const scale = first.width / 284;
        const view = element.getBoundingClientRect();
        const ancestors = [];
        for (let parent = element.parentElement; parent; parent = parent.parentElement)
          ancestors.push({
            id: parent.getAttribute("data-testid") ?? parent.tagName,
            left: parent.scrollLeft,
            top: parent.scrollTop,
          });
        const hit = document.elementFromPoint(input.point.x, input.point.y);
        const blocked =
          '[id^="workflow-card:"], [id^="workflow-branch:"], button, [role="button"], input, textarea, select, [role="slider"]';
        return {
          point: input.point,
          scale,
          canvas: [view.x, view.y, view.width, view.height],
          canvasCard: rects.map((rect) => ({
            id: rect.id,
            x: rect.x - view.x,
            y: rect.y - view.y,
            width: rect.width,
            height: rect.height,
          })),
          offsets: rects.map((rect) => ({
            id: rect.id,
            x: (rect.x - first.x) / scale,
            y: (rect.y - first.y) / scale,
            width: rect.width / scale,
            height: rect.height / scale,
          })),
          worldPoint: {
            x: (input.point.x - first.x) / scale,
            y: (input.point.y - first.y) / scale,
          },
          ids: rects.map((rect) => rect.id),
          ancestors,
          window: [window.scrollX, window.scrollY],
          selected: cards
            .filter((cardElement) => cardElement.getAttribute("aria-selected") === "true")
            .map((cardElement) => cardElement.id.slice("workflow-card:".length)),
          translates: cards.map((cardElement) => ({
            id: cardElement.id.slice("workflow-card:".length),
            translate: getComputedStyle(cardElement).translate,
          })),
          hit: {
            inside: Boolean(hit && element.contains(hit)),
            blank: Boolean(hit && element.contains(hit) && !hit.closest(blocked)),
            card: Boolean(hit && hit.closest('[id^="workflow-card:"]')),
            tag: hit?.tagName ?? null,
            label: hit?.closest?.("button")?.getAttribute("aria-label") ?? null,
          },
        };
      },
      { point: coords },
    );
  const assertStableLayout = (frame, baseline) => {
    assert.equal(frame.scale, baseline.scale);
    assert.deepEqual(frame.ids, baseline.ids);
    assert.ok(frame.offsets.length > 2, "multi-card snapshot must include multiple nodes");
    for (const [index, item] of frame.offsets.entries()) {
      const target = baseline.offsets[index];
      assert.equal(item.id, target.id);
      assert.ok(Math.abs(item.x - target.x) < 0.05, "card world x changed: " + item.id);
      assert.ok(Math.abs(item.y - target.y) < 0.05, "card world y changed: " + item.id);
      assert.ok(Math.abs(item.width - target.width) < 0.05, "card world width changed: " + item.id);
      assert.ok(
        Math.abs(item.height - target.height) < 0.05,
        "card world height changed: " + item.id,
      );
    }
    for (const [index, value] of baseline.canvas.entries())
      assert.ok(Math.abs(frame.canvas[index] - value) < 0.05, "canvas viewport moved");
    assert.deepEqual(frame.ancestors, baseline.ancestors);
    assert.deepEqual(frame.window, baseline.window);
    assert.deepEqual(frame.selected, baseline.selected);
    assert.deepEqual(frame.translates, baseline.translates);
  };
  try {
    await page.setContent(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#14161b;color:white;font:14px system-ui}header{display:flex;align-items:center;gap:8px;padding:8px}button{padding:6px}</style><div id="root"></div>',
    );
    await page.evaluate(
      (input) => {
        Object.assign(window, {
          workflowSource: input.script,
          buildId: input.buildId,
          saved: [],
          savedSources: [],
        });
      },
      { script, buildId: buildId.slice(0, 12) },
    );
    await page.addScriptTag({ content: code });
    const expand = page.getByRole("button", { name: "展开工作流图", exact: true });
    await expand.waitFor();
    await expand.click();
    await canvas.waitFor();
    await page.locator('[id^="workflow-card:"]').first().waitFor();
    await settle();
    await shot("before");
    let panPoint;
    if (focusMode === "blank") {
      panPoint = await canvas.evaluate((element) => {
        const blocked =
          '[id^="workflow-card:"], [id^="workflow-branch:"], button, [role="button"], input, textarea, select, [role="slider"]';
        const view = element.getBoundingClientRect();
        const candidates = [];
        for (const fy of [0.5, 0.35, 0.65, 0.25, 0.75, 0.15, 0.85])
          for (const fx of [0.12, 0.08, 0.2, 0.3, 0.7, 0.8, 0.88, 0.92]) {
            const candidate = {
              x: view.left + view.width * fx,
              y: view.top + view.height * fy,
            };
            if (
              candidate.x < 24 ||
              candidate.x > window.innerWidth - 24 ||
              candidate.y < 24 ||
              candidate.y > window.innerHeight - 24
            )
              continue;
            const target = document.elementFromPoint(candidate.x, candidate.y);
            if (target && element.contains(target) && !target.closest(blocked))
              candidates.push({ candidate, direct: target === element });
          }
        const chosen = candidates.find((item) => item.direct) ?? candidates[0];
        if (!chosen) throw new Error("No blank canvas point for multi-card pan focus");
        return chosen.candidate;
      });
    } else {
      const panBox = await page.locator('[id="workflow-card:request"]').boundingBox();
      assert.ok(panBox, "No request card for multi-card pan focus");
      panPoint = { x: panBox.x + panBox.width / 2, y: panBox.y + panBox.height / 2 };
    }
    const panBaseline = await read(panPoint);
    assert.equal(panBaseline.hit.inside, true);
    if (focusMode === "blank") {
      assert.equal(panBaseline.hit.blank, true);
      assert.equal(panBaseline.hit.card, false);
      assert.equal(panBaseline.hit.label, null);
    } else {
      assert.equal(panBaseline.hit.card, true);
    }
    await page.mouse.move(panPoint.x, panPoint.y);
    await page.mouse.wheel(0, 65);
    await page.waitForFunction(
      (offset) => {
        const node = document.getElementById("workflow-card:request");
        if (!node) return false;
        const surface = node.closest('[data-testid="workflow-canvas"]');
        if (!surface) return false;
        return node.getBoundingClientRect().top - surface.getBoundingClientRect().top < offset - 20;
      },
      panBaseline.canvasCard.find((item) => item.id === "request")?.y ??
        panBaseline.canvasCard[0].y,
    );
    await settle();
    const panAfter = await read(panPoint);
    assertStableLayout(panAfter, panBaseline);
    const panShift = {
      x: panAfter.canvasCard[0].x - panBaseline.canvasCard[0].x,
      y: panAfter.canvasCard[0].y - panBaseline.canvasCard[0].y,
    };
    assert.ok(
      Math.hypot(panShift.x, panShift.y) > 20,
      "two-finger pan did not move viewport content: " + JSON.stringify(panShift),
    );
    for (const [index, item] of panAfter.canvasCard.entries()) {
      const base = panBaseline.canvasCard[index];
      assert.equal(item.id, base.id);
      assert.ok(
        Math.abs(item.x - base.x - panShift.x) < 0.05,
        "node did not pan uniformly: " + item.id,
      );
      assert.ok(
        Math.abs(item.y - base.y - panShift.y) < 0.05,
        "node did not pan uniformly: " + item.id,
      );
    }
    await shot("after-pan");
    record("multi-card-two-finger-pan", {
      focus: focusMode,
      point: panPoint,
      hit: panBaseline.hit,
      cardCount: panBaseline.ids.length,
      ids: panBaseline.ids,
      scale: panAfter.scale,
      panShift,
      offsets: panAfter.offsets,
      ancestors: panAfter.ancestors,
      window: panAfter.window,
      assertions: {
        hit: panBaseline.hit,
        viewportOnly: true,
        worldLayoutStable: true,
        orderStable: true,
        relativeLayoutStable: true,
        scaleStable: true,
        canvasStable: true,
        ancestorsStable: true,
        outerWindowStable: true,
        selectedUnchanged: true,
        translateUnchanged: true,
        uniformMultiCardShift: true,
      },
    });
    if (focusMode === "blank") {
      assert.deepEqual(errors, []);
      results.trackpad = { passed: true, focus: focusMode };
      results.passed = true;
      return;
    }

    const focusBox = await page.locator('[id="workflow-card:request"]').boundingBox();
    assert.ok(focusBox, "No request card for pinch focus");
    const focus = { x: focusBox.x + focusBox.width / 2, y: focusBox.y + focusBox.height / 2 };
    const pinchBaseline = await read(focus);
    assert.equal(pinchBaseline.hit.inside, true);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: focus.x,
      y: focus.y,
      deltaX: 0,
      deltaY: -90,
      modifiers: 2,
    });
    await page.waitForFunction(
      (width) =>
        document.getElementById("workflow-card:request")?.getBoundingClientRect().width >
        width + 10,
      focusBox.width,
    );
    await settle();
    const pinchAfter = await read(focus);
    assert.ok(pinchAfter.scale > pinchBaseline.scale, "pinch did not change scale");
    const drift = Math.hypot(
      pinchAfter.worldPoint.x - pinchBaseline.worldPoint.x,
      pinchAfter.worldPoint.y - pinchBaseline.worldPoint.y,
    );
    assert.ok(drift < 2, "multi-card pinch focus world drift: " + drift);
    assertStableLayout({ ...pinchAfter, scale: pinchBaseline.scale }, pinchBaseline);
    await shot("after-pinch");
    record("multi-card-pinch", {
      hit: pinchBaseline.hit,
      cardCount: pinchBaseline.ids.length,
      ids: pinchBaseline.ids,
      scaleBefore: pinchBaseline.scale,
      scaleAfter: pinchAfter.scale,
      drift,
      offsets: pinchAfter.offsets,
      worldPoint: pinchAfter.worldPoint,
      ancestors: pinchAfter.ancestors,
      window: pinchAfter.window,
      assertions: {
        hitRecorded: pinchBaseline.hit.inside,
        scaleChanged: pinchAfter.scale > pinchBaseline.scale,
        focusWorldPointStable: drift < 2,
        worldLayoutStable: true,
        orderStable: true,
        relativeLayoutStable: true,
        canvasStable: true,
        ancestorsStable: true,
        outerWindowStable: true,
        selectedUnchanged: true,
        translateUnchanged: true,
      },
    });
    assert.deepEqual(errors, []);
    results.trackpad = { passed: true };
    results.passed = true;
  } catch (error) {
    results.trackpad = { passed: false, error: error.message };
    results.passed = false;
    process.exitCode = 1;
    await shot("failure");
    throw error;
  } finally {
    await page.close();
    await context.close();
    results.contextEvents.push({
      executionId,
      contextId,
      testId: "multi-card-" + focusMode,
      title: testTitle,
      worker: 0,
      retry: 0,
      event: "closed",
      at: Date.now(),
    });
  }
}
const only = process.env.CANVAS_QA_ONLY?.trim();
try {
  if (only === "multi-card-blank") {
    results.scope = "multi-card-blank";
    await simulateMultiCardTrackpad("blank");
  } else if (only === "multi-card-trackpad") {
    results.scope = "multi-card-trackpad";
    await simulateMultiCardTrackpad("card");
  } else if (only) {
    throw new Error("Unknown CANVAS_QA_ONLY filter: " + only);
  } else {
    for (const touch of [true, false]) {
      const device = touch ? "touchscreen" : "trackpad";
      try {
        await simulate(touch);
        results[device] = { passed: true };
      } catch (error) {
        results[device] = { passed: false, error: error.message };
        process.exitCode = 1;
      }
    }
    results.passed = results.touchscreen.passed && results.trackpad.passed;
  }
} finally {
  await browser.close();
  await writeFile(path.join(dir, "result.json"), JSON.stringify(results, null, 2));
}
