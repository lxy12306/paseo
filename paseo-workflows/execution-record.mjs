/* eslint-disable complexity, max-depth -- Ledger validation mirrors nested report/context evidence. */
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  return (
    "{" +
    Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + stable(value[key]))
      .join(",") +
    "}"
  );
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function atomicJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + ".tmp-" + randomUUID();
  const text = JSON.stringify(value, null, 2) + "\n";
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, file);
  const readback = readFileSync(file, "utf8");
  if (readback !== text) throw new Error("Ledger readback mismatch: " + file);
  return JSON.parse(readback);
}

function loadLedger(file) {
  if (!existsSync(file)) throw new Error("Missing ledger: " + file);
  const ledger = JSON.parse(readFileSync(file, "utf8"));
  if (ledger.format !== 1 || !Array.isArray(ledger.executions)) throw new Error("Invalid ledger");
  return ledger;
}

function saveLedger(file, ledger) {
  ledger.updatedAt = Date.now();
  return atomicJson(file, ledger);
}

function assertOutsideCheckout(root, cwd) {
  const realRoot = realpathSync(root);
  if (realRoot !== path.resolve(root))
    throw new Error("Execution root must be a real directory path");
  const stat = lstatSync(realRoot);
  if (!stat.isDirectory()) throw new Error("Execution root must be a directory");
  const realCwd = realpathSync(cwd);
  const rel = path.relative(realCwd, realRoot);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)))
    throw new Error("Execution root must be outside the checkout");
  let current = realRoot;
  for (;;) {
    if (existsSync(path.join(current, ".git")))
      throw new Error("Execution root must not be inside a Git checkout");
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function canonicalParams(value) {
  const parsed = typeof value === "string" ? JSON.parse(value) : (value ?? {});
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Params must be an object");
  return { value: parsed, key: stable(parsed) };
}

function sameExecutionFields(left, right) {
  for (const field of [
    "runId",
    "node",
    "cycleType",
    "cycle",
    "kind",
    "target",
    "executionId",
    "version",
    "head",
    "root",
    "archive",
    "cwd",
    "command",
    "expectedHits",
    "expectedContexts",
  ]) {
    if (left?.[field] !== right?.[field]) return false;
  }
  return stable(left?.params) === stable(right?.params);
}

function assertArtifactPath(file, entry, label) {
  if (!file) throw new Error("Missing " + label);
  const resolved = path.resolve(file);
  if (!existsSync(resolved) || !lstatSync(resolved).isFile())
    throw new Error("Missing " + label + ": " + file);
  const archive = path.resolve(entry.archive);
  const root = path.resolve(entry.root);
  const relArchive = path.relative(archive, resolved);
  const relRoot = path.relative(root, resolved);
  const inArchive =
    relArchive !== "" && !relArchive.startsWith("..") && !path.isAbsolute(relArchive);
  const inRoot = relRoot !== "" && !relRoot.startsWith("..") && !path.isAbsolute(relRoot);
  if (!inArchive && !inRoot)
    throw new Error("Cross-attempt artifact outside execution root/archive: " + label + " " + file);
  return resolved;
}

function usedArtifactHash(ledger, kind, hash, executionId) {
  for (const entry of ledger.executions) {
    if (entry.executionId === executionId) continue;
    let value = null;
    if (kind === "report") value = entry.report?.sha256 ?? null;
    else if (kind === "exit") value = entry.exit?.sha256 ?? null;
    if (value === hash) return entry.executionId;
    for (const context of entry.contexts ?? []) {
      if (
        kind === "context" &&
        (context.created?.sha256 === hash || context.closed?.sha256 === hash)
      )
        return entry.executionId;
    }
  }
  return undefined;
}

function collectVitestHits(report, target) {
  const hits = [];
  for (const suite of report.testResults ?? []) {
    for (const assertion of suite.assertionResults ?? []) {
      if (assertion.fullName === target || assertion.title === target)
        hits.push({ name: assertion.fullName ?? assertion.title, status: assertion.status });
    }
  }
  return hits;
}

function collectPlaywrightHits(report, target) {
  const hits = [];
  const walk = (suites) => {
    for (const suite of suites ?? []) {
      for (const spec of suite.specs ?? []) {
        if (spec.title !== target) continue;
        for (const test of spec.tests ?? []) {
          for (const result of test.results ?? [])
            hits.push({ name: target, status: result.status === "passed" ? "passed" : "failed" });
        }
      }
      walk(suite.suites);
    }
  };
  walk(report.suites);
  return hits;
}

function readReport(file, entry) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const hits =
    entry.kind === "browser"
      ? collectPlaywrightHits(raw, entry.target)
      : collectVitestHits(raw, entry.target);
  if (hits.length !== entry.expectedHits)
    throw new Error(
      `Report hit mismatch for ${entry.executionId}: expected ${entry.expectedHits}, got ${hits.length}`,
    );
  return { raw, hits };
}

function readContexts(files, entry, startedAt, endedAt) {
  if (entry.kind !== "browser") {
    if (files.length) throw new Error("Unit execution must not record browser contexts");
    return [];
  }
  if (!Array.isArray(files) || files.length === 0)
    throw new Error("Missing browser context events");
  const contexts = new Map();
  const seenIds = new Set();
  let testId;
  let worker;
  for (const file of files) {
    const resolved = assertArtifactPath(file, entry, "context event");
    const event = JSON.parse(readFileSync(resolved, "utf8"));
    if (event.executionId !== entry.executionId) throw new Error("Wrong context executionId");
    if (event.title !== entry.target) throw new Error("Wrong context title");
    if (event.retry !== 0) throw new Error("Unexpected context retry");
    if (!Number.isSafeInteger(event.at) || event.at < startedAt || event.at > endedAt)
      throw new Error("Context event outside execution lifetime");
    if (typeof event.contextId !== "string" || !event.contextId.trim())
      throw new Error("Missing contextId");
    if (typeof event.testId !== "string" || !event.testId.trim()) throw new Error("Missing testId");
    if (!Number.isSafeInteger(event.worker) || event.worker < 0) throw new Error("Missing worker");
    testId ??= event.testId;
    worker ??= event.worker;
    if (event.testId !== testId || event.worker !== worker)
      throw new Error("Mixed context test identity");
    const hash = sha256(resolved);
    if (seenIds.has(hash)) throw new Error("Duplicate context event file");
    seenIds.add(hash);
    const current = contexts.get(event.contextId) ?? {};
    if (event.event === "created") {
      if (current.created) throw new Error("Duplicate context created");
      current.created = { path: resolved, sha256: hash, at: event.at };
    } else if (event.event === "closed") {
      if (!current.created || current.closed)
        throw new Error("Missing creation or duplicate close");
      if (event.at < current.created.at) throw new Error("Context closed before created");
      current.closed = { path: resolved, sha256: hash, at: event.at };
    } else throw new Error("Invalid context event");
    contexts.set(event.contextId, current);
  }
  if (contexts.size !== entry.expectedContexts)
    throw new Error(
      `Wrong context count: expected ${entry.expectedContexts}, got ${contexts.size}`,
    );
  const result = [];
  for (const [contextId, value] of contexts) {
    if (!value.created || !value.closed) throw new Error("Context not closed: " + contextId);
    result.push({ contextId, ...value });
  }
  return result;
}

export function initLedger({ ledger, source }) {
  if (existsSync(ledger)) return loadLedger(ledger);
  const prior = { source: path.resolve(source), sha256: sha256(source), importedAt: Date.now() };
  return saveLedger(ledger, {
    format: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    prior,
    executions: [],
  });
}

export function registerExecution(spec) {
  const ledger = loadLedger(spec.ledger);
  const root = path.resolve(spec.root);
  const cwd = path.resolve(spec.cwd);
  assertOutsideCheckout(root, cwd);
  const archive = path.resolve(spec.archive);
  const { value: params, key: paramsKey } = canonicalParams(spec.params);
  if (!spec.executionId?.trim()) throw new Error("Missing executionId");
  if (!spec.target?.trim()) throw new Error("Missing target");
  if (!spec.version?.trim()) throw new Error("Missing version");
  if (!spec.head?.trim()) throw new Error("Missing head");
  if (ledger.executions.some((entry) => entry.executionId === spec.executionId))
    throw new Error("Duplicate executionId: " + spec.executionId);
  if (ledger.executions.some((entry) => path.resolve(entry.root) === root))
    throw new Error("Execution root already registered: " + root);
  const duplicate = ledger.executions.find(
    (entry) =>
      entry.status !== "aborted-before-start" &&
      entry.cycleType === spec.cycleType &&
      String(entry.cycle) === String(spec.cycle) &&
      entry.target === spec.target &&
      entry.paramsKey === paramsKey,
  );
  if (duplicate)
    throw new Error(
      `Duplicate target in ${spec.cycleType}:${spec.cycle}: ${spec.target} already registered as ${duplicate.executionId} (${duplicate.version})`,
    );
  const expectedHits = Number(spec.expectedHits ?? 1);
  const expectedContexts = Number(spec.expectedContexts ?? (spec.kind === "browser" ? 1 : 0));
  if (!Number.isSafeInteger(expectedHits) || expectedHits < 1)
    throw new Error("Invalid expectedHits");
  if (!Number.isSafeInteger(expectedContexts) || expectedContexts < 0)
    throw new Error("Invalid expectedContexts");
  const registeredAt = Date.now();
  const registration = {
    runId: spec.runId,
    node: spec.node,
    cycleType: spec.cycleType,
    cycle: String(spec.cycle),
    kind: spec.kind,
    target: spec.target,
    params,
    executionId: spec.executionId,
    version: spec.version,
    head: spec.head,
    root,
    archive,
    cwd,
    command: spec.command,
    args: Array.isArray(spec.args) ? spec.args : [],
    env: spec.env && typeof spec.env === "object" ? spec.env : {},
    expectedHits,
    expectedContexts,
    registeredAt,
  };
  const registrationFile = path.join(root, "registration.json");
  atomicJson(registrationFile, registration);
  const entry = {
    ...registration,
    paramsKey,
    status: "registered",
    started: false,
    startedAt: null,
    endedAt: null,
    exitCode: null,
    signal: null,
    registrationFile,
    registrationSha256: sha256(registrationFile),
    hits: [],
    report: null,
    exit: null,
    cleanup: null,
    contexts: [],
    completedAt: null,
  };
  ledger.executions.push(entry);
  saveLedger(spec.ledger, ledger);
  const readback = loadLedger(spec.ledger).executions.find(
    (item) => item.executionId === spec.executionId,
  );
  if (!sameExecutionFields(readback, registration)) throw new Error("Registration readback failed");
  return { executionId: entry.executionId, ledger: spec.ledger, entry: readback };
}

export function abortExecution({ ledger: ledgerFile, executionId, reason }) {
  const ledger = loadLedger(ledgerFile);
  const entry = ledger.executions.find((item) => item.executionId === executionId);
  if (!entry) throw new Error("Missing registration: " + executionId);
  if (entry.status !== "registered")
    throw new Error("Only a registered, unstarted execution can be aborted");
  entry.status = "aborted-before-start";
  entry.started = false;
  entry.abortReason = reason || "confirmed not started";
  entry.completedAt = Date.now();
  saveLedger(ledgerFile, ledger);
  return { executionId, status: entry.status };
}

export function completeExecution(spec) {
  const ledger = loadLedger(spec.ledger);
  const entry = ledger.executions.find((item) => item.executionId === spec.executionId);
  if (!entry) throw new Error("Missing registration: " + spec.executionId);
  if (entry.status !== "registered")
    throw new Error("Execution already completed or aborted: " + spec.executionId);
  if (existsSync(entry.root))
    throw new Error("Execution root still exists before cleanup: " + entry.root);
  const archivedRegistration = path.join(entry.archive, "registration.json");
  if (!existsSync(archivedRegistration)) throw new Error("Missing archived registration");
  const registrationReadback = JSON.parse(readFileSync(archivedRegistration, "utf8"));
  if (
    !sameExecutionFields(registrationReadback, entry) ||
    sha256(archivedRegistration) !== entry.registrationSha256
  )
    throw new Error("Archived registration mismatch");
  const exitCodeFile = assertArtifactPath(spec.exitCodeFile, entry, "exit file");
  const exitText = readFileSync(exitCodeFile, "utf8").trim();
  if (!/^\d+$/.test(exitText)) throw new Error("Invalid or missing exit code file");
  const exitCode = Number(exitText);
  const signal = spec.signal ?? null;
  const startedAt = Number(spec.startedAt);
  const endedAt = Number(spec.endedAt);
  if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(endedAt) || endedAt < startedAt)
    throw new Error("Missing or invalid execution timing");
  const reportFile = assertArtifactPath(spec.report, entry, "raw report");
  const reportHash = sha256(reportFile);
  if (usedArtifactHash(ledger, "report", reportHash, entry.executionId))
    throw new Error("Cross-attempt artifact reuse: report");
  const { raw: reportRaw, hits } = readReport(reportFile, entry);
  const passed = hits.every((hit) => hit.status === "passed");
  if ((exitCode === 0) !== passed) throw new Error("Exit code and report result disagree");
  if (entry.kind === "browser" && (reportRaw.stats?.unexpected ?? 0) !== (passed ? 0 : 1))
    throw new Error("Browser report unexpected count disagrees with target result");
  const cleanupFile = assertArtifactPath(spec.cleanup, entry, "cleanup receipt");
  const cleanup = JSON.parse(readFileSync(cleanupFile, "utf8"));
  if (cleanup.executionId !== entry.executionId)
    throw new Error("Cleanup belongs to another execution");
  if (path.resolve(cleanup.root) !== path.resolve(entry.root))
    throw new Error("Cleanup root does not match registration");
  if (cleanup.removed !== true || cleanup.existsAfter !== false)
    throw new Error("Cleanup receipt does not confirm removal");
  if (
    Array.isArray(cleanup.portsOpened) &&
    cleanup.portsOpened.length > 0 &&
    cleanup.portsReleased !== true
  )
    throw new Error("Cleanup receipt does not confirm port release");
  const contextFiles = spec.contexts ?? [];
  const contexts = readContexts(contextFiles, entry, startedAt, endedAt);
  for (const context of contexts) {
    for (const event of [context.created, context.closed]) {
      if (usedArtifactHash(ledger, "context", event.sha256, entry.executionId))
        throw new Error("Cross-attempt artifact reuse: context");
    }
  }
  entry.started = true;
  entry.startedAt = startedAt;
  entry.endedAt = endedAt;
  entry.exitCode = exitCode;
  entry.signal = signal;
  entry.status = passed ? "passed" : "failed";
  entry.hits = hits;
  entry.report = { path: reportFile, sha256: reportHash };
  entry.exit = {
    path: exitCodeFile,
    sha256: sha256(exitCodeFile),
    exitCode,
    signal,
    startedAt,
    endedAt,
  };
  entry.cleanup = {
    path: cleanupFile,
    sha256: sha256(cleanupFile),
    root: path.resolve(cleanup.root),
    removed: cleanup.removed,
    existsAfter: cleanup.existsAfter,
  };
  entry.contexts = contexts;
  entry.completedAt = Date.now();
  saveLedger(spec.ledger, ledger);
  const readback = loadLedger(spec.ledger).executions.find(
    (item) => item.executionId === entry.executionId,
  );
  if (!readback || readback.status !== entry.status || readback.report?.sha256 !== reportHash)
    throw new Error("Completion readback failed");
  return {
    executionId: entry.executionId,
    status: entry.status,
    exitCode,
    hits,
    contexts: contexts.length,
  };
}

export function verifyLedger({ ledger: ledgerFile, requireCompleted = false }) {
  const ledger = loadLedger(ledgerFile);
  const ids = new Set();
  const roots = new Set();
  const reports = new Set();
  const contexts = new Set();
  for (const entry of ledger.executions) {
    if (ids.has(entry.executionId)) throw new Error("Duplicate execution ID in ledger");
    ids.add(entry.executionId);
    if (roots.has(path.resolve(entry.root))) throw new Error("Reused execution root in ledger");
    roots.add(path.resolve(entry.root));
    if (entry.status === "registered") {
      if (requireCompleted)
        throw new Error("Uncompleted registered execution: " + entry.executionId);
      continue;
    }
    if (entry.status === "aborted-before-start") {
      if (entry.started !== false) throw new Error("Aborted execution marked started");
      continue;
    }
    if (!["passed", "failed"].includes(entry.status)) throw new Error("Invalid execution status");
    for (const key of ["report", "exit", "cleanup"]) {
      const artifact = entry[key];
      if (!artifact?.path || typeof artifact.sha256 !== "string")
        throw new Error("Missing " + key + " artifact for " + entry.executionId);
      const resolved = assertArtifactPath(artifact.path, entry, key + " artifact");
      if (sha256(resolved) !== artifact.sha256)
        throw new Error("Artifact hash mismatch for " + entry.executionId + ": " + key);
    }
    const cleanup = JSON.parse(readFileSync(entry.cleanup.path, "utf8"));
    if (
      cleanup.executionId !== entry.executionId ||
      path.resolve(cleanup.root) !== path.resolve(entry.root) ||
      cleanup.removed !== true ||
      cleanup.existsAfter !== false
    )
      throw new Error("Cleanup receipt mismatch for " + entry.executionId);
    if (
      Array.isArray(cleanup.portsOpened) &&
      cleanup.portsOpened.length > 0 &&
      cleanup.portsReleased !== true
    )
      throw new Error("Cleanup port release mismatch for " + entry.executionId);
    if (
      !entry.exit ||
      !Number.isSafeInteger(entry.exit.startedAt) ||
      !Number.isSafeInteger(entry.exit.endedAt)
    )
      throw new Error("Missing exit timing for " + entry.executionId);
    if (reports.has(entry.report.sha256)) throw new Error("Cross-attempt artifact reuse: report");
    reports.add(entry.report.sha256);
    if (entry.kind === "browser") {
      if (!entry.contexts || entry.contexts.length !== entry.expectedContexts)
        throw new Error("Missing contexts for " + entry.executionId);
      for (const context of entry.contexts) {
        if (!context.created?.path || !context.closed?.path)
          throw new Error("Incomplete context pair for " + entry.executionId);
        for (const event of [context.created, context.closed]) {
          if (!event.path || !existsSync(event.path))
            throw new Error("Missing context event for " + entry.executionId);
          if (sha256(event.path) !== event.sha256)
            throw new Error("Context event hash mismatch for " + entry.executionId);
          if (contexts.has(event.sha256)) throw new Error("Cross-attempt artifact reuse: context");
          contexts.add(event.sha256);
        }
      }
    }
  }
  return {
    ok: true,
    ledger: ledgeFileSafe(ledgerFile),
    entries: ledger.executions.length,
    passed: ledger.executions.filter((entry) => entry.status === "passed").length,
    failed: ledger.executions.filter((entry) => entry.status === "failed").length,
  };
}

function ledgeFileSafe(file) {
  return path.resolve(file);
}

function makeFixture(
  base,
  name,
  { kind = "unit", cycle = "4", target = "target " + name, expectedHits = 1 } = {},
) {
  const root = path.join(base, name + "-root");
  const archive = path.join(base, name + "-archive");
  mkdirSync(root, { recursive: true });
  mkdirSync(archive, { recursive: true });
  return {
    kind,
    cycle,
    target,
    expectedHits,
    root,
    archive,
    executionId: "exec-" + name,
    version: "v-" + name,
  };
}

function writeUnitFixture(fixture, { exitCode = 0, target = fixture.target, reportTarget } = {}) {
  const reportPath = path.join(fixture.root, "report.json");
  writeFileSync(
    reportPath,
    JSON.stringify({
      success: exitCode === 0,
      testResults: [
        {
          name: "fixture.test.ts",
          assertionResults: [
            {
              fullName: reportTarget ?? target,
              title: reportTarget ?? target,
              status: exitCode === 0 ? "passed" : "failed",
            },
          ],
        },
      ],
    }),
  );
  const exitPath = path.join(fixture.root, "exit.txt");
  writeFileSync(exitPath, String(exitCode) + "\n");
  return { reportPath, exitPath };
}

export function selftest({ base } = {}) {
  const root = mkdtempSync(path.join(base ?? os.tmpdir(), "paseo-exec-record-selftest-"));
  const results = {};
  const expectReject = (name, fn, pattern) => {
    try {
      fn();
      throw new Error("expected rejection: " + name);
    } catch (error) {
      if (String(error.message).startsWith("expected rejection")) throw error;
      if (pattern && !pattern.test(error.message))
        throw new Error(`wrong rejection for ${name}: ${error.message}`, { cause: error });
      results[name] = { rejected: true, message: error.message };
    }
  };
  try {
    const ledgerFile = path.join(root, "ledger.json");
    const source = path.join(root, "prior.json");
    writeFileSync(source, JSON.stringify({ receiptAttempts: [] }));
    initLedger({ ledger: ledgerFile, source });
    const ledgerReadback = JSON.parse(readFileSync(ledgerFile, "utf8"));
    if (ledgerReadback.format !== 1 || ledgerReadback.executions.length !== 0)
      throw new Error("Ledger init readback failed");
    results.writeReadback = { ok: true };

    const cwd = process.cwd();
    const register = (fixture, overrides = {}, targetLedger = ledgerFile) => {
      const targetRoot = overrides.root ?? fixture.root;
      const targetArchive = overrides.archive ?? fixture.archive;
      mkdirSync(targetRoot, { recursive: true });
      mkdirSync(targetArchive, { recursive: true });
      return registerExecution({
        ledger: targetLedger,
        runId: "selftest-run",
        node: "cycle:4/implement",
        cycleType: "round",
        cycle: fixture.cycle,
        kind: fixture.kind,
        target: fixture.target,
        params: overrides.params ?? {},
        executionId: overrides.executionId ?? fixture.executionId,
        version: overrides.version ?? fixture.version,
        head: "head-selftest",
        root: targetRoot,
        archive: targetArchive,
        cwd,
        command: overrides.command ?? "node fixture",
        args: ["--fixture"],
        env: { TMPDIR: root },
        expectedHits: fixture.expectedHits,
        expectedContexts: fixture.kind === "browser" ? 1 : 0,
      });
    };
    const archiveAndRemove = (fixture, files) => {
      for (const file of files) {
        const dest = path.join(fixture.archive, path.basename(file));
        writeFileSync(dest, readFileSync(file));
      }
      writeFileSync(
        path.join(fixture.archive, "registration.json"),
        readFileSync(path.join(fixture.root, "registration.json")),
      );
      rmSync(fixture.root, { recursive: true, force: true });
    };
    const cleanupFor = (fixture, extra = {}) => {
      const file = path.join(fixture.archive, "cleanup.json");
      writeFileSync(
        file,
        JSON.stringify({
          executionId: fixture.executionId,
          root: fixture.root,
          removed: true,
          existsAfter: false,
          portsOpened: [],
          portsReleased: true,
          ...extra,
        }),
      );
      return file;
    };

    const valid = makeFixture(root, "valid");
    register(valid);
    const dup = makeFixture(root, "dup");
    expectReject(
      "duplicateIdVersion",
      () =>
        register(valid, {
          executionId: "exec-dup-id",
          version: "v-other",
          root: dup.root,
          archive: dup.archive,
        }),
      /Duplicate target/,
    );
    const files = writeUnitFixture(valid);
    archiveAndRemove(valid, [files.reportPath, files.exitPath]);
    const cleanup = cleanupFor(valid);
    const completed = completeExecution({
      ledger: ledgerFile,
      executionId: valid.executionId,
      exitCodeFile: path.join(valid.archive, "exit.txt"),
      signal: null,
      startedAt: 1000,
      endedAt: 2000,
      report: path.join(valid.archive, "report.json"),
      cleanup,
      contexts: [],
    });
    if (completed.status !== "passed") throw new Error("Valid completion did not pass");
    const ledgerAfter = JSON.parse(readFileSync(ledgerFile, "utf8"));
    const entryAfter = ledgerAfter.executions.find(
      (entry) => entry.executionId === valid.executionId,
    );
    if (
      entryAfter.status !== "passed" ||
      entryAfter.hits.length !== 1 ||
      entryAfter.exit.exitCode !== 0
    )
      throw new Error("Completion readback failed");
    results.validCompletion = { ok: true, hits: entryAfter.hits.length };

    const tamper = (name, mutate, pattern) => {
      const tamperLedger = path.join(root, "ledger-" + name + ".json");
      initLedger({ ledger: tamperLedger, source });
      const fixture = makeFixture(root, "tamper-" + name);
      register(fixture, {}, tamperLedger);
      const fixtureFiles = writeUnitFixture(fixture);
      archiveAndRemove(fixture, [fixtureFiles.reportPath, fixtureFiles.exitPath]);
      const cleanupFile = cleanupFor(fixture);
      completeExecution({
        ledger: tamperLedger,
        executionId: fixture.executionId,
        exitCodeFile: path.join(fixture.archive, "exit.txt"),
        report: path.join(fixture.archive, "report.json"),
        cleanup: cleanupFile,
        startedAt: 1000,
        endedAt: 2000,
        contexts: [],
      });
      mutate(fixture, cleanupFile, tamperLedger);
      expectReject(
        name,
        () => verifyLedger({ ledger: tamperLedger, requireCompleted: true }),
        pattern,
      );
    };
    tamper(
      "tamperedReport",
      (fixture) => {
        const file = path.join(fixture.archive, "report.json");
        writeFileSync(file, readFileSync(file, "utf8") + "\n");
      },
      /Artifact hash mismatch for .*: report$/,
    );
    tamper(
      "tamperedExit",
      (fixture) => writeFileSync(path.join(fixture.archive, "exit.txt"), "0\n\n"),
      /Artifact hash mismatch for .*: exit$/,
    );
    tamper(
      "tamperedCleanup",
      (_fixture, cleanupFile) =>
        writeFileSync(cleanupFile, readFileSync(cleanupFile, "utf8") + "\n"),
      /Artifact hash mismatch for .*: cleanup$/,
    );
    tamper(
      "tamperedReportPath",
      (fixture, _cleanupFile, tamperLedger) => {
        const outside = path.join(root, "outside-report.json");
        writeFileSync(outside, readFileSync(path.join(fixture.archive, "report.json")));
        const ledger = JSON.parse(readFileSync(tamperLedger, "utf8"));
        ledger.executions[0].report.path = outside;
        writeFileSync(tamperLedger, JSON.stringify(ledger, null, 2) + "\n");
      },
      /Cross-attempt artifact outside execution root\/archive/,
    );

    const missingRegFixture = makeFixture(root, "missing-reg");
    expectReject(
      "missingRegistration",
      () =>
        completeExecution({
          ledger: ledgerFile,
          executionId: missingRegFixture.executionId,
          exitCodeFile: path.join(root, "missing"),
          report: path.join(root, "missing"),
          cleanup: path.join(root, "missing"),
          startedAt: 1,
          endedAt: 2,
        }),
      /Missing registration/,
    );

    const missingExit = makeFixture(root, "missing-exit");
    register(missingExit);
    const missingExitFiles = writeUnitFixture(missingExit);
    archiveAndRemove(missingExit, [missingExitFiles.reportPath]);
    expectReject(
      "missingExit",
      () =>
        completeExecution({
          ledger: ledgerFile,
          executionId: missingExit.executionId,
          exitCodeFile: path.join(missingExit.archive, "exit.txt"),
          report: path.join(missingExit.archive, "report.json"),
          cleanup: cleanupFor(missingExit),
          startedAt: 1000,
          endedAt: 2000,
        }),
      /Missing exit file/,
    );

    const missingCleanup = makeFixture(root, "missing-cleanup");
    register(missingCleanup);
    const missingCleanupFiles = writeUnitFixture(missingCleanup);
    archiveAndRemove(missingCleanup, [
      missingCleanupFiles.reportPath,
      missingCleanupFiles.exitPath,
    ]);
    expectReject(
      "missingCleanup",
      () =>
        completeExecution({
          ledger: ledgerFile,
          executionId: missingCleanup.executionId,
          exitCodeFile: path.join(missingCleanup.archive, "exit.txt"),
          report: path.join(missingCleanup.archive, "report.json"),
          cleanup: path.join(missingCleanup.archive, "cleanup.json"),
          startedAt: 1000,
          endedAt: 2000,
        }),
      /Missing cleanup receipt/,
    );

    const badCleanup = makeFixture(root, "bad-cleanup");
    register(badCleanup);
    const badCleanupFiles = writeUnitFixture(badCleanup);
    archiveAndRemove(badCleanup, [badCleanupFiles.reportPath, badCleanupFiles.exitPath]);
    expectReject(
      "cleanupStillPresent",
      () =>
        completeExecution({
          ledger: ledgerFile,
          executionId: badCleanup.executionId,
          exitCodeFile: path.join(badCleanup.archive, "exit.txt"),
          report: path.join(badCleanup.archive, "report.json"),
          cleanup: cleanupFor(badCleanup, { existsAfter: true, removed: false }),
          startedAt: 1000,
          endedAt: 2000,
        }),
      /does not confirm removal/,
    );

    const cross = makeFixture(root, "cross-splice");
    register(cross);
    const crossFiles = writeUnitFixture(cross);
    for (const file of [crossFiles.reportPath, crossFiles.exitPath]) {
      writeFileSync(path.join(cross.archive, path.basename(file)), readFileSync(file));
    }
    writeFileSync(
      path.join(cross.archive, "registration.json"),
      readFileSync(path.join(cross.root, "registration.json")),
    );
    rmSync(cross.root, { recursive: true, force: true });
    expectReject(
      "crossSpliceOutsideArchive",
      () =>
        completeExecution({
          ledger: ledgerFile,
          executionId: cross.executionId,
          exitCodeFile: path.join(valid.archive, "exit.txt"),
          report: path.join(valid.archive, "report.json"),
          cleanup: cleanupFor(cross),
          startedAt: 1000,
          endedAt: 2000,
        }),
      /Cross-attempt artifact/,
    );
    rmSync(cross.root, { recursive: true, force: true });
    writeFileSync(
      path.join(cross.archive, "exit.txt"),
      readFileSync(path.join(valid.archive, "exit.txt")),
    );
    expectReject(
      "crossSpliceReusedReport",
      () =>
        completeExecution({
          ledger: ledgerFile,
          executionId: cross.executionId,
          exitCodeFile: path.join(cross.archive, "exit.txt"),
          report: path.join(valid.archive, "report.json"),
          cleanup: cleanupFor(cross),
          startedAt: 1000,
          endedAt: 2000,
        }),
      /Cross-attempt artifact/,
    );

    const reused = makeFixture(root, "reused", { cycle: "5", target: valid.target });
    register(reused);
    writeFileSync(
      path.join(reused.archive, "registration.json"),
      readFileSync(path.join(reused.root, "registration.json")),
    );
    writeFileSync(
      path.join(reused.archive, "report.json"),
      readFileSync(path.join(valid.archive, "report.json")),
    );
    writeFileSync(
      path.join(reused.archive, "exit.txt"),
      readFileSync(path.join(valid.archive, "exit.txt")),
    );
    rmSync(reused.root, { recursive: true, force: true });
    expectReject(
      "crossSpliceReusedHash",
      () =>
        completeExecution({
          ledger: ledgerFile,
          executionId: reused.executionId,
          exitCodeFile: path.join(reused.archive, "exit.txt"),
          report: path.join(reused.archive, "report.json"),
          cleanup: cleanupFor(reused),
          startedAt: 1000,
          endedAt: 2000,
        }),
      /Cross-attempt artifact reuse: report/,
    );

    const browser = makeFixture(root, "browser", { kind: "browser", target: "browser target" });
    register(browser);
    const browserReport = path.join(browser.root, "playwright.json");
    writeFileSync(
      browserReport,
      JSON.stringify({
        stats: { expected: 1, unexpected: 0 },
        suites: [
          {
            specs: [{ title: browser.target, tests: [{ results: [{ status: "passed" }] }] }],
            suites: [],
          },
        ],
      }),
    );
    const browserExit = path.join(browser.root, "exit.txt");
    writeFileSync(browserExit, "0\n");
    const event = (contextId, eventType, at, overrides = {}) =>
      JSON.stringify({
        executionId: browser.executionId,
        contextId,
        testId: "test-1",
        title: browser.target,
        retry: 0,
        worker: 0,
        event: eventType,
        at,
        ...overrides,
      });
    const made = path.join(browser.root, "ctx-created.json");
    const mclosed = path.join(browser.root, "ctx-closed.json");
    writeFileSync(made, event("ctx-1", "created", 1200));
    writeFileSync(mclosed, event("ctx-1", "closed", 1800));
    archiveAndRemove(browser, [browserReport, browserExit, made, mclosed]);
    expectReject(
      "missingContexts",
      () =>
        completeExecution({
          ledger: ledgerFile,
          executionId: browser.executionId,
          exitCodeFile: path.join(browser.archive, "exit.txt"),
          report: path.join(browser.archive, "playwright.json"),
          cleanup: cleanupFor(browser),
          startedAt: 1000,
          endedAt: 2000,
          contexts: [],
        }),
      /Missing browser context events/,
    );
    const wrongContext = path.join(browser.archive, "ctx-wrong.json");
    writeFileSync(wrongContext, event("ctx-1", "created", 1200, { executionId: "other-exec" }));
    expectReject(
      "wrongContextExecution",
      () =>
        completeExecution({
          ledger: ledgerFile,
          executionId: browser.executionId,
          exitCodeFile: path.join(browser.archive, "exit.txt"),
          report: path.join(browser.archive, "playwright.json"),
          cleanup: cleanupFor(browser),
          startedAt: 1000,
          endedAt: 2000,
          contexts: [wrongContext, path.join(browser.archive, "ctx-closed.json")],
        }),
      /Wrong context executionId/,
    );
    expectReject(
      "unclosedContext",
      () =>
        completeExecution({
          ledger: ledgerFile,
          executionId: browser.executionId,
          exitCodeFile: path.join(browser.archive, "exit.txt"),
          report: path.join(browser.archive, "playwright.json"),
          cleanup: cleanupFor(browser),
          startedAt: 1000,
          endedAt: 2000,
          contexts: [path.join(browser.archive, "ctx-created.json")],
        }),
      /Context not closed/,
    );
    const browserDone = completeExecution({
      ledger: ledgerFile,
      executionId: browser.executionId,
      exitCodeFile: path.join(browser.archive, "exit.txt"),
      report: path.join(browser.archive, "playwright.json"),
      cleanup: cleanupFor(browser),
      startedAt: 1000,
      endedAt: 2000,
      contexts: [
        path.join(browser.archive, "ctx-created.json"),
        path.join(browser.archive, "ctx-closed.json"),
      ],
    });
    if (browserDone.status !== "passed" || browserDone.contexts !== 1)
      throw new Error("Valid browser completion failed");
    results.browserValid = { ok: true, contexts: browserDone.contexts };

    const aborted = makeFixture(root, "aborted");
    register(aborted);
    abortExecution({
      ledger: ledgerFile,
      executionId: aborted.executionId,
      reason: "confirmed not started",
    });
    const retried = register(aborted, {
      executionId: "exec-aborted-retry",
      root: path.join(root, "aborted-retry-root"),
      archive: path.join(root, "aborted-retry-archive"),
    });
    results.abortUnstarted = { ok: true, retried: retried.executionId };

    const summary = verifyLedger({ ledger: ledgerFile, requireCompleted: false });
    results.verifyLedger = summary;
    return { ok: true, root, results };
  } catch (error) {
    return { ok: false, root, results, error: String(error?.stack ?? error) };
  }
}

function parseCli(argv) {
  const [command, ...rest] = argv;
  const options = { contexts: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (!arg.startsWith("--")) throw new Error("Unexpected argument: " + arg);
    const key = arg.slice(2);
    const value = rest[index + 1];
    if (value === undefined) throw new Error("Missing value for " + arg);
    index += 1;
    if (key === "context") options.contexts.push(value);
    else if (key === "params" || key === "args" || key === "env") {
      try {
        options[key] = JSON.parse(value);
      } catch {
        throw new Error("Invalid JSON for --" + key);
      }
    } else options[key] = value;
  }
  return { command, options };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const { command, options } = parseCli(process.argv.slice(2));
    let result;
    if (command === "init") result = initLedger({ ledger: options.ledger, source: options.source });
    else if (command === "register")
      result = registerExecution({
        ledger: options.ledger,
        runId: options.run,
        node: options.node,
        cycleType: options["cycle-type"],
        cycle: options.cycle,
        kind: options.kind,
        target: options.target,
        params: options.params ?? {},
        executionId: options["execution-id"],
        version: options.version,
        head: options.head,
        root: options.root,
        archive: options.archive,
        cwd: options.cwd ?? process.cwd(),
        command: options.command,
        args: options.args ?? [],
        env: options.env ?? {},
        expectedHits: options["expected-hits"],
        expectedContexts: options["expected-contexts"],
      });
    else if (command === "abort")
      result = abortExecution({
        ledger: options.ledger,
        executionId: options["execution-id"],
        reason: options.reason,
      });
    else if (command === "complete")
      result = completeExecution({
        ledger: options.ledger,
        executionId: options["execution-id"],
        exitCodeFile: options["exit-file"],
        signal: options.signal === "null" || options.signal === undefined ? null : options.signal,
        startedAt: options["started-at"],
        endedAt: options["ended-at"],
        report: options.report,
        cleanup: options.cleanup,
        contexts: options.contexts ?? [],
      });
    else if (command === "verify")
      result = verifyLedger({
        ledger: options.ledger,
        requireCompleted: options["require-completed"] === "true",
      });
    else if (command === "selftest") result = selftest({ base: options.base ?? os.tmpdir() });
    else throw new Error("Unknown command: " + command);
    console.log(JSON.stringify(result, null, 2));
    if (result?.ok === false) process.exitCode = 1;
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exitCode = 1;
  }
}
