// Run from the repository root. The caller archives the JSON and removes only its own temporary root.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const executionId = process.env.PASEO_WORKFLOW_EXECUTION_ID;
const flags = new Set(process.argv.slice(2));
const report = { executionId, startedAt: Date.now(), events: [], passed: false };
const record = (event) => report.events.push({ event, at: Date.now() });

function prepare() {
  assert(executionId?.trim(), "Missing PASEO_WORKFLOW_EXECUTION_ID");
  for (const flag of flags)
    assert(["--install", "--mac-vsync", "--inertia"].includes(flag), "Unknown flag");
  if (flags.has("--mac-vsync")) assert.equal(process.platform, "darwin");
  const dir = process.env.PASEO_BROWSER_ROOT;
  assert(
    dir && isAbsolute(dir) && realpathSync(dir) === dir,
    "Expected a real absolute PASEO_BROWSER_ROOT",
  );
  const root = realpathSync(process.cwd());
  assert(
    dir !== root &&
      !dir.startsWith(root + sep) &&
      !root.startsWith(dir + sep) &&
      dir !== resolve(dir, ".."),
    "Use an isolated directory outside the checkout",
  );
  for (let parent = dir; parent !== resolve(parent, ".."); parent = resolve(parent, "..")) {
    assert(!existsSync(join(parent, ".git")), "Browser root is inside a checkout");
  }
  if (flags.has("--install"))
    assert.equal(readdirSync(dir).length, 0, "Expected a fresh browser root");
  const require = createRequire(join(root, "package.json"));
  const lock = require("./package-lock.json").packages;
  for (const name of ["playwright", "playwright-core"]) {
    assert.equal(
      require(name + "/package.json").version,
      lock["node_modules/" + name].version,
      "Playwright lock mismatch",
    );
  }
  const browsers = join(dir, "browsers");
  const tmp = join(dir, "probe-tmp");
  const home = join(dir, "probe-home");
  const args = flags.has("--mac-vsync")
    ? [
        "--enable-features=CDPScreenshotNewSurface,ForceMacVSyncTimerForDebugging",
        "--run-all-compositor-stages-before-draw",
      ]
    : [];
  Object.assign(report, {
    root: dir,
    browsers,
    playwright: require("playwright/package.json").version,
    channel: "chromium",
    args,
  });
  writeFileSync(join(dir, "probe-registration.json"), JSON.stringify(report), { flag: "wx" });
  mkdirSync(tmp);
  mkdirSync(home);
  Object.assign(process.env, {
    HOME: home,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    PLAYWRIGHT_BROWSERS_PATH: browsers,
  });
  if (flags.has("--install")) {
    // A fresh cache keeps Playwright's garbage collector away from user-installed browsers.
    mkdirSync(browsers);
    for (const key of Object.keys(process.env))
      if (key.startsWith("PLAYWRIGHT_") && key.endsWith("_DOWNLOAD_HOST")) delete process.env[key];
    const result = spawnSync(
      process.execPath,
      [join(root, "node_modules/playwright/cli.js"), "install", "--no-shell", "chromium"],
      { stdio: ["ignore", 2, 2], timeout: 300000 },
    );
    report.install = { exitCode: result.status, signal: result.signal };
    if (result.error) throw result.error;
    assert.equal(result.status, 0, "Isolated Chromium installation failed");
  }
  assert.equal(realpathSync(browsers), browsers);
  const { chromium } = require("playwright");
  const exe = realpathSync(chromium.executablePath());
  assert(exe.startsWith(browsers + sep), "Browser outside isolated cache");
  report.executable = exe;
  report.sha256 = createHash("sha256").update(readFileSync(exe)).digest("hex");
  return chromium;
}

async function checkInertia(page, context) {
  const { validateCompactInertia } = await import(
    pathToFileURL(resolve("packages/app/e2e/support/helpers/compact-inertia.ts"))
  );
  const session = await context.newCDPSession(page);
  await page.evaluate(async () => {
    const panel = document.getElementById("panel");
    window.samples = [];
    window.phase = "touch";
    const tick = (time) => {
      if (window.phase === "done") return;
      requestAnimationFrame(tick);
      window.samples.push({
        time,
        phase: window.phase,
        top: panel.scrollTop,
        windowTop: window.scrollY,
      });
    };
    requestAnimationFrame(tick);
    await new Promise(requestAnimationFrame);
  });
  const touch = (type, step) =>
    session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ id: 1, x: 190, y: 410 - step * 18 }],
    });
  await touch("touchStart", 0);
  for (let i = 1; i <= 8; i++) {
    await touch("touchMove", i);
    await page.evaluate(() => new Promise(requestAnimationFrame));
  }
  await touch("touchEnd", 0);
  report.frames = await page.evaluate(async () => {
    window.phase = "after-touch-release";
    for (let i = 0; i < 90; i++) await new Promise(requestAnimationFrame);
    window.phase = "done";
    return window.samples;
  });
  const frames = report.frames;
  assert(
    frames.every((f, i) => f.windowTop === 0 && (!i || f.time > frames[i - 1].time)),
    "Invalid native frames",
  );
  const end = frames.at(-1).top;
  const out = validateCompactInertia(frames, "touch", "after-touch-release", end);
  report.blockMax = out.blockMax;
  report.maxFrameGapMs = out.maxFrameGapMs;
  assert(
    out.postFrames.length >= 90 && end > 40 && out.maxFrameGapMs < 25,
    "Incomplete frame sequence",
  );
}

async function probe() {
  const chromium = prepare();
  const browser = await chromium.launch({
    channel: report.channel,
    args: report.args,
    timeout: 30000,
  });
  try {
    report.browser = browser.version();
    const context = await browser.newContext({
      viewport: { width: 390, height: 620 },
      hasTouch: true,
      isMobile: true,
      offline: true,
    });
    report.contextId = randomUUID();
    record("context-created");
    try {
      const page = await context.newPage();
      await page.setContent(
        '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}#panel{height:560px;overflow:auto}#body{height:3500px;background:linear-gradient(white,blue)}</style><div id="panel"><div id="body"></div></div>',
      );
      await page.waitForFunction(() => document.getElementById("panel").scrollHeight > 3000, null, {
        timeout: 5000,
      });
      if (flags.has("--inertia")) {
        let timer;
        try {
          await Promise.race([
            checkInertia(page, context),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("Native frame probe timed out")), 15000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
    } finally {
      await context.close();
      record("context-closed");
    }
    assert(browser.isConnected(), "Browser disconnected");
  } finally {
    await browser.close();
    record("browser-closed");
  }
}
try {
  await probe();
  report.passed = true;
} catch (error) {
  report.error = String(error);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  report.endedAt = Date.now();
  console.log(JSON.stringify(report));
}
