import { createHash } from "node:crypto";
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
const browser = await chromium.launch(
  existsSync(chromium.executablePath()) ? {} : { channel: "chrome" },
);
const results = {
  mode: "simulation",
  buildId,
  browser: browser.version(),
  checks: [],
  screenshots: [],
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
    const view = await box(canvas);
    const before = await box(source);
    const scroll = await page.evaluate(() => window.scrollY);
    const x = view.x + 36;
    const y = before.cy;
    await point("touchStart", x, y);
    await point("touchMove", x, y - 24);
    await point("touchMove", x, y - 58);
    await point("touchEnd");
    await settle();
    const panned = await box(source);
    assert.ok(panned.y < before.y - 40);
    assert.equal(await page.evaluate(() => window.scrollY), scroll);
    record("background-pan", { dy: panned.y - before.y });

    const dispatch = (type, span) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: span
          ? [
              { x: panned.cx - span, y: panned.cy, id: 1 },
              { x: panned.cx + span, y: panned.cy, id: 2 },
            ]
          : [],
      });
    const startSpan = panned.width / 2 + 20;
    await dispatch("touchStart", startSpan);
    await dispatch("touchMove", startSpan * 1.15);
    await dispatch("touchMove", startSpan * 1.25);
    await dispatch("touchEnd");
    await settle();
    const zoomed = await box(source);
    const drift = Math.hypot(zoomed.cx - panned.cx, zoomed.cy - panned.cy);
    assert.ok(zoomed.width > panned.width * 1.2);
    assert.ok(drift < 2, "touch pinch anchor drift: " + drift);
    assert.equal(await page.evaluate(() => window.scrollY), scroll);
    await unchanged();
    record("pinch", { scale: zoomed.width / panned.width, drift });
    await page.setViewportSize(viewport);
    await settle();
  }
  async function checkCompactScroll(entry) {
    await page.setViewportSize({ width: 390, height: 620 });
    await settle();
    await click(button("适应画布"));
    for (const input of ["wheel", "touch"]) {
      const monitor = await canvas.evaluateHandle((el) => {
        el.scrollIntoView({ block: "center", behavior: "instant" });
        const reference = el.querySelector('[id="workflow-card:request"]');
        const ancestors = [];
        for (let parent = el.parentElement; parent; parent = parent.parentElement)
          if (parent !== document.scrollingElement) ancestors.push(parent);
        const view = el.getBoundingClientRect();
        const x = view.left + 24;
        const y = view.bottom - 32;
        const target = document.elementFromPoint(x, y);
        if (!el.contains(target) || target?.closest('[id^="workflow-card:"]'))
          throw new Error("Gesture missed the fitted canvas background");
        const sample = () => {
          const surface = el.getBoundingClientRect();
          const cardRect = reference.getBoundingClientRect();
          return {
            top: window.scrollY,
            left: window.scrollX,
            card: [cardRect.x - surface.x, cardRect.y - surface.y],
            ancestors: ancestors.map((parent) => [parent.scrollLeft, parent.scrollTop]),
          };
        };
        const snapshots = [sample()];
        let frame = requestAnimationFrame(function recordFrame() {
          snapshots.push(sample());
          frame = requestAnimationFrame(recordFrame);
        });
        return { x, y, snapshots, stop: () => cancelAnimationFrame(frame) };
      });
      try {
        const start = await monitor.evaluate(({ x, y, snapshots }) => ({
          x,
          y,
          state: snapshots[0],
        }));
        const { x, y } = start;
        if (input === "wheel") {
          await page.mouse.move(x, y);
          await page.mouse.wheel(0, 144);
        } else {
          await point("touchStart", x, y);
          for (let i = 1; i <= 8; i++) await point("touchMove", x, y - i * 18);
          await point("touchEnd");
        }
        await page.waitForFunction((initial) => window.scrollY > initial + 40, start.state.top);
        const frames = await monitor.evaluate(async ({ snapshots, stop }) => {
          let stable = 0;
          let previous = snapshots.at(-1).top;
          while (stable < 12) {
            await new Promise(requestAnimationFrame);
            const top = snapshots.at(-1).top;
            stable = top === previous ? stable + 1 : 0;
            previous = top;
          }
          stop();
          return snapshots;
        });
        for (const frame of frames) {
          assert.ok(frame.top >= start.state.top);
          assert.equal(frame.left, start.state.left);
          assert.deepEqual(frame.ancestors, start.state.ancestors);
          assert.ok(
            Math.hypot(frame.card[0] - start.state.card[0], frame.card[1] - start.state.card[1]) <
              0.01,
          );
        }
        record("compact-" + input, {
          ...start,
          dy: frames.at(-1).top - start.state.top,
          entry,
          frames,
        });
      } finally {
        await monitor.evaluate(({ stop }) => stop());
        await monitor.dispose();
      }
    }
    await shot(entry + "-compact-scroll");
    await page.setViewportSize(viewport);
    await settle();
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
    if (touch) await checkCompactScroll("direct");
    await click(page.getByRole("button", { name: /^展开核对工作树/ }));
    await card("baseline").waitFor();
    assert.equal(await card("ready").count(), 1);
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
        "logic",
        "compat",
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
    assert.deepEqual(errors, []);
  } catch (error) {
    await shot("failure");
    console.error(device, errors, error);
    throw error;
  } finally {
    await page.close();
  }
}
try {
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
} finally {
  await browser.close();
  await writeFile(path.join(dir, "result.json"), JSON.stringify(results, null, 2));
}
