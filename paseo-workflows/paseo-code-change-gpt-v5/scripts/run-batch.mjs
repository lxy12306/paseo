// One controller invocation per full ready set. Packet contents are data, never shell commands.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditRoot, snapshot } from "./task-evidence.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");
const exists = (file) => lstatSync(file, { throwIfNoEntry: false }) !== undefined;
function bytes(file) {
  const info = lstatSync(file);
  assert.ok(info.isFile() && info.nlink === 1 && realpathSync(file) === file, "Unexpected file");
  return readFileSync(file);
}
const read = (file) => JSON.parse(bytes(file));
function save(file, data) {
  const body = JSON.stringify(data);
  writeFileSync(file, body, { flag: "wx", mode: 0o600, flush: true });
  assert.equal(hash(bytes(file)), hash(body));
  return { path: file, sha256: hash(body) };
}

function open(input) {
  const { path: filename, sha256, workerId, runId, node, version } = input;
  const dir = auditRoot(path.dirname(filename));
  assert.match(path.basename(filename), /^delegate-[a-f0-9]{64}\.json$/);
  const raw = bytes(filename);
  assert.equal(hash(raw), sha256, "Packet digest mismatch");
  const packet = JSON.parse(raw);
  assert.equal(packet.root, realpathSync(process.cwd()));
  assert.equal(packet.runId, runId);
  assert.equal(packet.node, node);
  assert.equal(packet.version, version);
  assert.equal(node, "cycle:" + packet.round + "/verify");
  assert.ok(typeof workerId === "string" && workerId.trim());
  assert.equal(packet.workerId ?? workerId, workerId);
  assert.equal(workerId === "local", packet.workerId === "local");
  assert.deepEqual(read(path.join(dir, "batch-" + packet.ticket + ".ticket")), {
    runId,
    path: filename,
    sha256,
  });
  const owner = path.join(dir, "batch-owner.json");
  const identity = { runId, root: packet.root, workerId };
  if (input.mode === "bind" && !exists(owner)) {
    assert.equal(packet.ticket, 1);
    save(owner, identity);
  }
  assert.deepEqual(read(owner), identity, "Another worker owns this run");
  return { packet, dir: path.join(dir, "results-" + sha256) };
}

function vitest(task, record) {
  assert.ok(
    !task.file.startsWith("-") && /\.test\.[cm]?[jt]sx?$/.test(task.file),
    "Needs fixture adapter",
  );
  const pattern = "^" + task.testName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
  const report = path.join(record, "report.json");
  return {
    args: [
      "node_modules/vitest/vitest.mjs",
      "run",
      task.file,
      "-t",
      pattern,
      "--maxWorkers=1",
      "--retry=0",
      "--bail=1",
      "--no-cache",
      "--reporter=json",
      "--outputFile=" + report,
    ],
    collect(exit) {
      const data = read(report);
      assert.equal(data.testResults.length, 1);
      const [suite] = data.testResults;
      assert.equal(realpathSync(suite.name), realpathSync(task.file));
      const hits = suite.assertionResults.filter(
        (x) => !["pending", "todo", "skipped"].includes(x.status),
      );
      assert.equal(hits.length, 1);
      assert.equal(hits[0].fullName, task.testName);
      const passed = exit.exitCode === 0;
      assert.equal(data.success, passed);
      assert.equal(hits[0].status, passed ? "passed" : "failed");
      assert.equal(data.numPassedTests, passed ? 1 : 0);
      assert.equal(data.numFailedTests, passed ? 0 : 1);
      return {
        matched: true,
        passed,
        clean: true,
        report: { path: report, sha256: hash(bytes(report)) },
      };
    },
  };
}

function alive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

// Keep exit evidence independent of report parsing, even on cancellation.
async function launch(args, env, record, registration, signal) {
  const stdout = openSync(path.join(record, "stdout.log"), "wx");
  const stderr = openSync(path.join(record, "stderr.log"), "wx");
  const startedAt = Date.now();
  let child;
  try {
    child = spawn(process.execPath, args, {
      env,
      detached: true,
      stdio: ["ignore", stdout, stderr],
    });
  } finally {
    closeSync(stdout);
    closeSync(stderr);
  }
  const outcome = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (exitCode, reason) => resolve({ exitCode, signal: reason }));
  });
  const stop = () => {
    if (child.pid && alive(child.pid)) process.kill(-child.pid, "SIGTERM");
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (child.pid) save(path.join(record, "process.json"), { pid: child.pid, startedAt });
    const status = await outcome;
    const exit = { ...registration, pid: child.pid, startedAt, endedAt: Date.now(), ...status };
    const ref = save(path.join(record, "exit.json"), exit);
    return { exit, ref };
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function inputs(task, row) {
  const current = snapshot(task);
  assert.equal(current.fingerprint, row.fingerprint, "Input drift: " + task.caseId);
  if (row.basis) assert.deepEqual(JSON.parse(JSON.stringify(current.basis)), row.basis);
  if (row.profile) assert.deepEqual(current.profile, row.profile);
}

// Shared by acceptance and standalone regression adapters. A scratch folder
// next to the record breaks the adapter's per-execution cleanup boundary.
function privateDirectory(dir) {
  assert.ok(
    path.isAbsolute(dir) && realpathSync(dir) === dir,
    "Expected a real absolute directory",
  );
  const stat = lstatSync(dir);
  assert.ok(stat.isDirectory() && !(stat.mode & 0o077), "Expected an exclusive directory");
  if (process.getuid) assert.equal(stat.uid, process.getuid());
}

function checkRecord(record) {
  privateDirectory(record);
  for (let dir = record; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    assert.ok(
      dir !== realpathSync(process.cwd()) && !exists(path.join(dir, ".git")),
      "Record inside checkout",
    );
  }
}

export function checkCaseEnvironment(record, env) {
  checkRecord(record);
  const home = path.dirname(env.HOME);
  assert.equal(path.dirname(home), record, "Work root must be directly under the execution record");
  assert.match(path.basename(home), /^work-[a-zA-Z0-9]{6}$/);
  privateDirectory(home);
  const dirs = [env.HOME, env.TMPDIR, env.PASEO_HOME, env.E2E_PASEO_HOME];
  assert.equal(new Set(dirs).size, dirs.length, "Shared fixture directories");
  for (const dir of dirs) {
    assert.equal(path.dirname(dir), home, "Mixed fixture roots");
    privateDirectory(dir);
    assert.equal(readdirSync(dir).length, 0, "Occupied fixture directory");
  }
  return home;
}

export function createCaseEnvironment(record, executionId) {
  assert.ok(typeof executionId === "string" && executionId.trim());
  checkRecord(record);
  assert.equal(readdirSync(record).length, 0, "Existing execution record");
  const home = mkdtempSync(path.join(record, "work-"));
  const env = {
    PATH: path.dirname(process.execPath) + path.delimiter + "/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: "en_US.UTF-8",
    CI: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    EXPO_OFFLINE: "1",
    EXPO_NO_TELEMETRY: "1",
    npm_config_offline: "true",
    PASEO_WORKFLOW_EXECUTION_ID: executionId,
  };
  for (const [key, name] of Object.entries({
    HOME: "home",
    TMPDIR: "tmp",
    PASEO_HOME: "daemon",
    E2E_PASEO_HOME: "e2e",
    XDG_CACHE_HOME: "cache",
    XDG_CONFIG_HOME: "config",
  })) {
    env[key] = path.join(home, name);
    mkdirSync(env[key], { mode: 0o700 });
  }
  env.TMP = env.TEMP = env.TMPDIR;
  checkCaseEnvironment(record, env);
  return { home, env };
}

async function runCase(context, task, row, adapter) {
  const { packet, dir, signal, workerId } = context;
  const { runId, node, round, pass, version, root } = packet;
  inputs(task, row);
  const executionId = randomUUID();
  const record = path.join(dir, executionId);
  mkdirSync(record, { mode: 0o700 });
  const { home, env } = createCaseEnvironment(record, executionId);
  const identity = {
    ...row,
    runId,
    node,
    round,
    pass,
    version,
    root,
    executionId,
    workerId,
    file: task.file,
    testName: task.testName,
  };
  const spec = adapter?.({ task, record, env, identity }) ?? vitest(task, record);
  const registration = save(path.join(record, "registration.json"), {
    ...identity,
    isolatedRoot: home,
    args: spec.args,
    registeredAt: Date.now(),
  });
  signal.throwIfAborted();
  const { exit, ref } = await launch(spec.args, env, record, identity, signal);
  const closed = !alive(exit.pid);
  let evidence = {},
    problem,
    collecting = false;
  try {
    assert.ok(closed && !exit.signal && [0, 1].includes(exit.exitCode), "Unexpected child exit");
    inputs(task, row);
    collecting = true;
    evidence = await spec.collect(exit);
    collecting = false;
    assert.ok(evidence.matched === true && evidence.passed === (exit.exitCode === 0));
    assert.equal(hash(bytes(evidence.report.path)), evidence.report.sha256);
  } catch (error) {
    problem = error.message;
  }
  const clean = closed && evidence.clean === true && !problem;
  if (clean) {
    assert.equal(realpathSync(home), home);
    rmSync(home, { recursive: true });
  }
  const cleanup = save(path.join(record, "cleanup.json"), {
    executionId,
    processGroupExited: closed,
    removed: !exists(home),
    at: Date.now(),
  });
  let status = "unresolved";
  if (clean) status = evidence.passed ? "passed" : "failed";
  const result = {
    ...exit,
    status,
    // A parser exception leaves the original report for reconciliation.
    // No later test shares this case's temporary root or process group.
    collectorFailed: collecting,
    passed: status === "passed",
    matched: evidence.matched === true,
    closed: clean,
    isolation: clean,
    complete: clean,
    registration,
    exit: ref,
    cleanup,
    report: evidence.report,
    problem,
  };
  save(path.join(record, "result.json"), result);
  return result;
}

// Browser and plugin harnesses supply trusted adapter code from the approved
// fixture. Never import an entrypoint or command named by a packet.
export async function runBatch(input, adapter) {
  const { packet, dir } = open(input);
  const { workerId, sha256 } = input;
  if (input.mode === "bind") return { action: "bound", workerId };
  assert.ok(["run", "status"].includes(input.mode));
  const summary = path.join(dir, "summary.json");
  const coverage = path.join(dir, "coverage.json");
  if (exists(dir)) {
    assert.equal(realpathSync(dir), dir);
    if (!exists(summary)) return { action: "reconcile", dir, workerId };
    const done = read(summary);
    assert.equal(done.sha256, hash(bytes(coverage)));
    assert.equal(done.packet, sha256);
    return done;
  }
  if (input.mode === "status") return { action: "not-started", workerId };
  const tasks = new Map(
    packet.cases.map((t) => [
      t.caseId,
      { ...t, dependencies: packet.dependencySets[t.dependencySet] },
    ]),
  );
  assert.equal(new Set(packet.execute.map((r) => r.caseId)).size, packet.execute.length);
  for (const row of packet.execute) {
    const task = tasks.get(row.caseId);
    inputs(task, row);
    if (!adapter) vitest(task, dir);
  }
  mkdirSync(dir, { mode: 0o700 });
  const cases = [];
  const counts = { passed: 0, failed: 0, unresolved: 0 };
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGTERM", cancel);
  process.once("SIGINT", cancel);
  try {
    for (const row of packet.execute) {
      if (controller.signal.aborted) break;
      const item = await runCase(
        { packet, dir, workerId, signal: controller.signal },
        tasks.get(row.caseId),
        row,
        adapter,
      );
      cases.push(item);
      counts[item.status]++;
      if (!item.closed && !item.collectorFailed) break;
    }
  } finally {
    process.off("SIGTERM", cancel);
    process.off("SIGINT", cancel);
  }
  const ref = save(coverage, { packet: sha256, workerId, cases, counts });
  const action =
    cases.length === packet.execute.length && !counts.unresolved ? "complete" : "reconcile";
  const result = {
    action,
    workerId,
    packet: sha256,
    coverage,
    sha256: ref.sha256,
    counts,
    remaining: packet.execute.length - cases.length,
  };
  save(summary, result);
  return result;
}
if (
  process.argv[1] &&
  process.argv[1] !== "-" &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    console.log(JSON.stringify(await runBatch(JSON.parse(readFileSync(0, "utf8")))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
