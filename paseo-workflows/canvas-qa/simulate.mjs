import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const root = process.cwd();
const output = path.join(root, ".dev", "canvas-qa");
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
  alias: { "react-native": "react-native-web", "@getpaseo/plugin/client/ui": "react-native-web" },
  plugins: [
    {
      name: "offline-library",
      setup(builder) {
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
  await page.setContent(
    '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#14161b;color:white;font:14px system-ui}header{display:flex;align-items:center;gap:8px;padding:8px}button{padding:6px}</style><div id="root"></div>',
  );
  await page.evaluate(
    (input) => {
      Object.assign(window, { workflowSource: input.script, buildId: input.buildId, saved: [] });
    },
    { script, buildId: buildId.slice(0, 12) },
  );
  await page.addScriptTag({ content: code });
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
  const startOrder = ["shared-directory", "request", "scout", "preflight", "baseline", "ready"];
  const unchanged = async () => {
    assert.deepEqual(await order(), startOrder);
    assert.equal(await apply.isDisabled(), true);
    assert.equal(await source.evaluate((el) => getComputedStyle(el).opacity), "1");
  };
  const point = (type, x, y) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: x === undefined ? [] : [{ x, y, id: 1 }],
    });
  async function drag(to) {
    const from = await box(source);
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
    assert.equal(await source.evaluate((el) => getComputedStyle(el).opacity), "0.55");
  async function checkCompactScroll() {
    await page.setViewportSize({ width: 390, height: 620 });
    await settle();
    await click(button("适应画布"));
    for (const input of ["wheel", "touch"]) {
      const start = await canvas.evaluate((el) => {
        el.scrollIntoView({ block: "center", behavior: "instant" });
        const rect = el.getBoundingClientRect();
        const x = rect.left + 24;
        const y = rect.bottom - 32;
        const target = document.elementFromPoint(x, y);
        if (!el.contains(target) || target?.closest('[id^="workflow-card:"]'))
          throw new Error("Gesture missed the fitted canvas background");
        return { x, y, top: window.scrollY, touchAction: getComputedStyle(el).touchAction };
      });
      const { x, y, top } = start;
      if (input === "wheel") {
        await page.mouse.move(x, y);
        await page.mouse.wheel(0, 144);
      } else {
        await point("touchStart", x, y);
        for (let i = 1; i <= 8; i++) await point("touchMove", x, y - i * 18);
        await point("touchEnd");
      }
      await page.waitForFunction((initial) => window.scrollY > initial + 40, top);
      const dy = (await page.evaluate(() => window.scrollY)) - top;
      record("compact-" + input, { ...start, dy, fromWide: !touch });
    }
    await shot("compact-scroll");
    await page.setViewportSize(viewport);
    await settle();
  }
  try {
    await source.waitFor();
    await click(source);
    await page.getByLabel("拖动调整顺序").waitFor();
    await unchanged();
    record("select");
    await shot("before");
    await drag(await box(card("scout")));
    await grabbed();
    await shot("insertion");
    await release();
    assert.deepEqual(await order(), [
      "shared-directory",
      "scout",
      "request",
      "preflight",
      "baseline",
      "ready",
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
    assert.ok(before.cy > 0 && view.y + view.height <= viewport.height + 1);
    await drag({ cx: before.cx, cy: view.y + view.height - 4 });
    await grabbed();
    await page.waitForFunction((offset) => {
      const node = document.getElementById("workflow-card:request");
      return (
        node.getBoundingClientRect().top -
          node.closest('[data-testid="workflow-canvas"]').getBoundingClientRect().top <
        offset - 16
      );
    }, before.y - view.y);
    await shot("edge");
    await release(true);
    await unchanged();
    record("edge-pan");
    await click(button("重置"));
    if (!touch) {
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
    await checkCompactScroll();
    await click(button("运行态"));
    await source.waitFor();
    await drag(await box(card("scout")));
    assert.equal(await source.evaluate((el) => getComputedStyle(el).opacity), "1");
    await release();
    assert.deepEqual(await order(), startOrder);
    assert.equal(await apply.count(), 0);
    await shot("readonly");
    record("read-only");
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
