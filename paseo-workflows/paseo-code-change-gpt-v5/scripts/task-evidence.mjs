// Run from the bound workspace. Read source as data, never import the test suite.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import {
  lstatSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const require = createRequire(import.meta.url);

function text(value) {
  assert.ok(typeof value === "string" && value.trim(), "Expected a nonempty string");
  return value;
}

function workspaceFile(file) {
  const root = realpathSync(process.cwd());
  assert.ok(!path.isAbsolute(text(file)) && !file.split(/[\\/]/).includes(".."));
  const absolute = realpathSync(path.resolve(root, file));
  assert.ok(absolute.startsWith(root + path.sep) && statSync(absolute).isFile());
  return readFileSync(absolute);
}

// Only plain top-level callbacks can be isolated. Keep hooks, shared helpers,
// parameterized registrations and every other statement in the fingerprint.
function indexTests(file, source, proof) {
  const whole = { body: source, shared: "", isolated: false };
  if (!/\.[cm]?[jt]sx?$/.test(file)) return () => whole;
  let ts;
  try {
    ts = require("typescript");
  } catch (error) {
    if (error.code !== "MODULE_NOT_FOUND" || proof) throw error;
    return () => whole;
  }
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  assert.equal(tree.parseDiagnostics.length, 0, "Invalid test source");
  const shared = [];
  const byName = new Map();
  function isTest(call) {
    return (
      ts.isCallExpression(call) &&
      ts.isIdentifier(call.expression) &&
      ["it", "test"].includes(call.expression.text) &&
      call.arguments.length >= 2 &&
      ts.isStringLiteralLike(call.arguments[0]) &&
      (ts.isArrowFunction(call.arguments.at(-1)) || ts.isFunctionExpression(call.arguments.at(-1)))
    );
  }
  function collect(node) {
    if (isTest(node)) {
      const name = node.arguments[0].text;
      byName.set(name, byName.has(name) ? null : node);
    }
    ts.forEachChild(node, collect);
  }
  collect(tree);
  for (const statement of tree.statements) {
    if (
      ts.isExpressionStatement(statement) &&
      isTest(statement.expression) &&
      statement.expression.arguments.length === 2
    )
      continue;
    shared.push(statement.getFullText(tree));
  }
  function assertions(target) {
    const calls = [];
    function visit(node) {
      if (ts.isCallExpression(node) && /^(?:expect|assert)(?:\.|\()/.test(node.getText(tree))) {
        calls.push(node.getText(tree));
        return;
      }
      ts.forEachChild(node, visit);
    }
    visit(target.arguments.at(-1).body);
    return calls.length ? hash(JSON.stringify(calls)) : undefined;
  }
  return (task) => {
    const target = byName.get(task.testName);
    assert.notEqual(target, null, "Ambiguous test name");
    if (proof) {
      assert.ok(target, "Missing named test declaration");
      const snippet = text(proof.snippet).trim().replace(/;$/, "");
      function hasAssertion(node) {
        if (
          (ts.isCallExpression(node) || ts.isAwaitExpression(node)) &&
          node.getText(tree) === snippet
        )
          return true;
        return ts.forEachChild(node, hasAssertion);
      }
      assert.ok(hasAssertion(target.arguments.at(-1).body), "Missing executable assertion");
    }
    if (
      !target ||
      !ts.isExpressionStatement(target.parent) ||
      target.parent.parent !== tree ||
      target.arguments.length !== 2
    )
      return whole;
    return {
      body: target.parent.getText(tree),
      shared,
      isolated: task.independent === true,
      assertions: assertions(target),
    };
  };
}

function localHelpers(ts, tree) {
  const helpers = new Map();
  for (const fn of tree.statements) {
    if (!ts.isFunctionDeclaration(fn) || !fn.name || !fn.body || fn.modifiers?.length) continue;
    if (helpers.has(fn.name.text)) return null;
    helpers.set(fn.name.text, { body: fn.body, refs: new Set() });
  }
  return helpers;
}

// Only direct test registrations in the module or a literal describe callback
// can be siblings. A similarly named call in an arbitrary helper stays in scope.
function isRegistration(ts, call) {
  if (!ts.isExpressionStatement(call.parent) || !ts.isIdentifier(call.expression)) return false;
  let scope = call.parent.parent;
  while (ts.isBlock(scope)) {
    const fn = scope.parent;
    if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return false;
    const suite = fn.parent;
    if (
      !ts.isCallExpression(suite) ||
      !ts.isIdentifier(suite.expression) ||
      suite.expression.text !== "describe" ||
      suite.arguments.length !== 2 ||
      !ts.isStringLiteralLike(suite.arguments[0]) ||
      suite.arguments[1] !== fn ||
      !ts.isExpressionStatement(suite.parent)
    )
      return false;
    scope = suite.parent.parent;
  }
  return ts.isSourceFile(scope);
}

// Opt-in for source-based, isolated single-test runs. Keep all module initialization,
// hook code, exports, signatures, registration and non-code inputs in the comparison.
// An identifier reference counts as an edge even when passed as a callback.
function staticProjection(file, raw, selected) {
  if (!/\.[cm]?[jt]sx?$/.test(file) || /\.d\.[cm]?ts$/.test(file)) return hash(raw);
  const ts = require("typescript");
  const source = raw.toString("utf8");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  if (tree.parseDiagnostics.length || !ts.isExternalModule(tree)) return hash(raw);
  const helpers = localHelpers(ts, tree);
  if (!helpers) return hash(raw);
  const roots = new Set();
  const ignored = new Set();
  const names = new Set();
  let dynamic = false;
  let matched = 0;
  function register(call) {
    if (!isRegistration(ts, call)) return;
    if (!["it", "test"].includes(call.expression.text) || call.arguments.length !== 2) return;
    const [name, fn] = call.arguments;
    if (!ts.isStringLiteralLike(name) || !ts.isArrowFunction(fn)) return;
    if (names.has(name.text)) dynamic = true;
    names.add(name.text);
    if (name.text === selected) matched++;
    else ignored.add(fn.body);
  }
  const bodies = new Map([...helpers.values()].map((h) => [h.body, h.refs]));
  function visit(node, refs) {
    if (ts.isIdentifier(node)) {
      if (["eval", "Function", "require"].includes(node.text)) dynamic = true;
      if (
        helpers.has(node.text) &&
        !(ts.isFunctionDeclaration(node.parent) && node === node.parent.name)
      )
        refs.add(node.text);
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) dynamic = true;
      if (selected && refs === roots) register(node);
    }
    if (ignored.has(node)) return;
    const next = bodies.get(node) ?? refs;
    ts.forEachChild(node, (child) => visit(child, next));
  }
  visit(tree, roots);
  if (dynamic || (selected && matched !== 1)) return hash(raw);
  for (const name of roots) for (const ref of helpers.get(name)?.refs ?? []) roots.add(ref);
  for (const [name, fn] of helpers) if (!roots.has(name)) ignored.add(fn.body);
  const parts = [];
  let start = 0;
  for (const body of [...ignored].sort((a, b) => a.pos - b.pos)) {
    parts.push(source.slice(start, body.getStart(tree)));
    start = body.end;
  }
  parts.push(source.slice(start));
  return hash(JSON.stringify(parts));
}

function executionProfile(task, inputs, fingerprint, cache) {
  const { caseId, file, testName, fixture, assertion, environment } = task;
  cache.modules ??= new Map();
  const raw = workspaceFile(file);
  assert.equal(hash(raw), cache.files.get(file).fileHash, "Test changed during analysis");
  const body = staticProjection(file, raw, testName);
  const dependencies = inputs.map(([name, sha]) => {
    if (name === file) return [name, body];
    if (!cache.modules.has(name)) {
      const bytes = workspaceFile(name);
      assert.equal(hash(bytes), sha, "Dependency changed during analysis");
      cache.modules.set(name, staticProjection(name, bytes));
    }
    return [name, cache.modules.get(name)];
  });
  const digest = hash(
    JSON.stringify([
      "isolated-js-v1",
      caseId,
      file,
      testName,
      text(fixture),
      text(assertion),
      environment,
      body,
      dependencies,
    ]),
  );
  return { fingerprint, digest };
}

function equivalentPass(previous, current) {
  return (
    current.profile !== undefined &&
    previous?.profile?.digest === current.profile.digest &&
    (!previous.basis || previous.basis.contract === current.basis.contract) &&
    previous.profile.fingerprint === previous.fingerprint &&
    previous.matched === true &&
    previous.exitCode === 0 &&
    completePass(previous)
  );
}

// A verifier may explain a non-behavioral dependency change even when the
// old runner did not capture a static profile. This proposes review only.
function reviewDigest(task, previous, current, cache) {
  if (task.requireExecution === true) return;
  if (equivalentPass(previous, current)) return current.profile.digest;
  const review = task.impactReview;
  if (
    !normalized(review?.evidence) ||
    !Array.isArray(review.changes) ||
    !review.changes.length ||
    !previous?.basis ||
    previous.profile ||
    !closedSuccess(previous) ||
    !completePass(previous) ||
    review.changes.some((change) => !change || change.file === task.file) ||
    !matchesVersion(task, review, previous.basis, current.basis, cache)
  )
    return;
  return hash(
    JSON.stringify([previous.fingerprint, current.fingerprint, review.changes, review.evidence]),
  );
}

function completePass(previous) {
  return (
    previous?.closed === true &&
    (!previous.basis ||
      (previous.basis.fingerprint === previous.fingerprint &&
        previous.matched === true &&
        previous.exitCode === 0)) &&
    previous.matched !== false &&
    previous.passed === true &&
    (previous.exitCode === undefined || previous.exitCode === 0) &&
    previous.complete === true &&
    previous.isolation === true &&
    typeof previous.executionId === "string" &&
    previous.executionId.trim().length > 0
  );
}

// Limit caches to one synchronous inventory. A later verification must read
// fresh bytes, even when it has the same target names and workspace HEAD.
export function snapshot(
  task,
  proof,
  previous,
  cache = { dependencies: new Map(), files: new Map() },
) {
  const dependencyHashes = cache.dependencies;
  const { caseId, file, testName, dependencies, environment } = task;
  for (const field of [caseId, file, testName, environment]) text(field);
  assert.ok(Array.isArray(dependencies) && dependencies.length > 0, "Missing dependency list");
  const inputs = [...new Set(dependencies.map(text))].sort().map((name) => {
    if (!dependencyHashes.has(name)) dependencyHashes.set(name, hash(workspaceFile(name)));
    return [name, dependencyHashes.get(name)];
  });
  if (!cache.files.has(file)) {
    const raw = workspaceFile(file);
    cache.files.set(file, {
      fileHash: hash(raw),
      find: indexTests(file, raw.toString("utf8"), proof),
    });
  }
  const { fileHash, find } = cache.files.get(file);
  const { body, shared, isolated, assertions } = find(task);
  const caseHash = hash(body);
  const sourceHash = isolated ? hash(JSON.stringify([caseHash, shared])) : fileHash;
  const fingerprint = hash(
    JSON.stringify([caseId, file, testName, environment, inputs, isolated, sourceHash]),
  );
  if (proof) {
    for (const key of ["caseId", "file", "testName"]) assert.equal(proof[key], task[key], key);
    assert.match(text(proof.before), /^(?:missing|[a-f0-9]{64})$/);
    assert.notEqual(proof.before, caseHash, "Assigned test did not change");
    assert.equal(proof.after, caseHash, "Stale test evidence");
    assert.ok(
      body.includes(testName) || body.includes(JSON.stringify(testName).slice(1, -1)),
      "Missing test",
    );
    assert.ok(body.includes(text(proof.snippet)), "Missing assertion in assigned test");
  }
  // This is evidence eligibility, never permission to run a test or approve a step.
  const profile =
    task.analysis === "isolated-js"
      ? executionProfile(task, inputs, fingerprint, cache)
      : undefined;
  const basis = {
    contract: hash(
      JSON.stringify([
        caseId,
        file,
        testName,
        task.assertion,
        task.fixture,
        task.grant,
        environment,
        isolated,
        task.analysis,
      ]),
    ),
    assertions,
    fileHash,
    inputs: hash(JSON.stringify(inputs)),
    fingerprint,
  };
  const reusable =
    (!previous?.basis || previous.basis.contract === basis.contract) &&
    previous?.fingerprint === fingerprint &&
    completePass(previous) &&
    (!profile || !previous.profile || previous.profile.digest === profile.digest);
  return {
    profile,
    basis,
    fileHash,
    caseHash,
    fingerprint,
    isolated,
    verified: Boolean(proof),
    reuseExecutionId: reusable ? previous.executionId : null,
  };
}

// History is chronological. Never fall back to a past success after a newer
// failure, or let an unresolved execution become runnable on a new build.
function impact(tasks, history, retired = []) {
  assert.ok(Array.isArray(history) && Array.isArray(tasks));
  const seen = new Set();
  const cache = { dependencies: new Map(), files: new Map() };
  const byCase = Map.groupBy(history, (item) => item.caseId);
  return tasks.map((task) => {
    const caseId = text(task.caseId);
    assert.ok(!seen.has(caseId), "Duplicate target");
    seen.add(caseId);
    const records = byCase.get(caseId) ?? [];
    const previous = records.at(-1);

    try {
      const current = snapshot(task, null, previous, cache);
      const audit = auditOnly(records, retired, current);
      if (!audit) return { caseId, action: "hold", reason: "unresolved" };
      if (current.reuseExecutionId)
        return { caseId, action: "reuse", auditOnly: audit, ...current };
      if (
        records.some(
          (item) =>
            !/^[a-f0-9]{64}$/.test(item.fingerprint) || item.fingerprint === current.fingerprint,
        )
      )
        return { caseId, action: "hold", reason: "check-receipt", ...current };
      const equivalence = reviewDigest(task, previous, current, cache.dependencies);
      if (equivalence)
        return {
          caseId,
          action: "reuse",
          ...current,
          reuseExecutionId: previous.executionId,
          sourceFingerprint: previous.fingerprint,
          equivalence,
        };
      return { caseId, action: "verify", ...current };
    } catch (error) {
      return { caseId, action: "hold", reason: error.message };
    }
  });
}

const normalized = (s) => (typeof s === "string" ? s.trim().replace(/\s+/g, " ") : "");

// A separate, successful execution may cover the same assertion. It cannot
// close the old process, supply its missing receipt or grant another execution.
function auditOnly(records, retired, current) {
  const pending = records.filter((r) => r.closed !== true);
  if (!pending.length) return [];
  const replacement = current.reuseExecutionId;
  if (!replacement || records.at(-1)?.closed !== true) return null;
  const executionIds = records.map((r) => normalized(r.executionId));
  if (executionIds.includes("") || new Set(executionIds).size !== records.length) return null;
  const ids = [];
  for (const item of pending) {
    const matches = retired.filter(
      (r) => r.caseId === item.caseId && r.executionId === item.executionId,
    );
    const review = matches[0];
    if (
      matches.length !== 1 ||
      review.replacementId !== replacement ||
      review.riskCleared !== true ||
      review.limitsSatisfied !== true ||
      !normalized(review.evidence)
    )
      return null;
    ids.push(item.executionId);
  }
  return ids;
}

// The investigator supplies a short, checkable excerpt. Read the actual file
// rather than trusting a path or a model's assertion that it has changed.
function validateSources(sources) {
  if (!Array.isArray(sources) || !sources.length) return false;
  try {
    return sources.every(({ file, sha256, excerpt }) => {
      const raw = workspaceFile(file);
      return hash(raw) === sha256 && raw.toString("utf8").includes(text(excerpt));
    });
  } catch {
    return false;
  }
}

function investigateTask(task, finding, history, attempts) {
  const { caseId, match } = task;
  if (match?.authorized !== true) return "decision";
  if (
    typeof match.untried !== "boolean" ||
    match.safe !== true ||
    history.some((h) => h.caseId === caseId && h.outcome !== "audit" && h.closed !== true)
  )
    return "external";
  if (finding?.category === "requirement") return "decision";
  if (finding?.category === "external") return "external";
  const previous = attempts.filter((a) => a.caseId === caseId);
  const method = finding?.method;
  if (
    !["contract", "callers", "trace", "comparison"].includes(method) ||
    !validateSources(finding.sources)
  )
    return previous.length ? "evidence" : "investigate";
  const evidence = [...new Set(finding.sources.map((s) => s.sha256))].sort().join(",");
  const duplicate = previous.some((a) => a.method === method && a.evidence === evidence);
  if (duplicate) return "evidence";
  attempts.push({ caseId, method, evidence });
  if (
    !["product", "test", "environment"].includes(finding.category) ||
    !normalized(finding.cause) ||
    !normalized(finding.steps)
  )
    return previous.length ? "evidence" : "investigate";
  const steps = normalized(finding.steps);
  if (
    history.some(
      (h) => h.caseId === caseId && h.outcome !== "audit" && normalized(h.steps) === steps,
    )
  )
    return "evidence";
  return {
    ...task,
    match: { ...match, untried: true },
    steps,
    decision: {
      category: finding.category,
      cause: finding.cause,
      steps,
      evidence: finding.sources.map((s) => s.file + "@" + s.sha256).join(", "),
    },
    sources: finding.sources,
  };
}

// Never grant scope, decide acceptance or treat a promised fix as a receipt.
// Independent tasks may advance while their peers remain parked.
function recover({ tasks, history, findings, attempts, blocked = false, request }) {
  assert.ok([tasks, history, findings, attempts].every(Array.isArray));
  assert.equal(typeof blocked, "boolean");
  const ids = new Set(tasks.map((t) => text(t.caseId)));
  assert.equal(ids.size, tasks.length, "Duplicate target");
  const byId = new Map(findings.map((f) => [text(f.caseId), f]));
  assert.equal(byId.size, findings.length, "Duplicate finding");
  for (const id of byId.keys()) assert.ok(ids.has(id), "Unexpected finding");
  const deferred = [];
  const candidates = [];
  const nextAttempts = attempts.slice();
  for (const task of tasks) {
    const resolved = blocked
      ? "external"
      : investigateTask(task, byId.get(task.caseId), history, nextAttempts);
    if (typeof resolved === "string") deferred.push({ caseId: task.caseId, reason: resolved });
    else candidates.push(resolved);
  }
  const result = select(candidates, history, true, request);
  deferred.push(...result.deferred);
  // A child parked behind a prerequisite has not tried its proposed plan yet.
  const parked = new Set(result.deferred.map((t) => t.caseId));
  const ready = result.nextBatch !== null;
  const state = ready
    ? "repair"
    : (["investigate", "decision", "external"].find((k) => deferred.some((d) => d.reason === k)) ??
      "evidence");
  return {
    ready,
    passed: false,
    done: !ready,
    state,
    decisions:
      state === "decision"
        ? deferred.filter((d) => d.reason === "decision").map((d) => d.caseId)
        : [],
    stop: !ready && state !== "investigate",
    batch: result.nextBatch,
    deferred,
    attempts: nextAttempts.filter((item, i) => i < attempts.length || !parked.has(item.caseId)),
  };
}

function unboundCases(receipts, history) {
  const executionIds = Map.groupBy(receipts, (r) => normalized(r.executionId));
  const unbound = new Set(
    receipts
      .filter(
        (r) =>
          !normalized(r.executionId) ||
          executionIds.get(normalized(r.executionId)).length !== 1 ||
          !normalized(r.runId) ||
          !Number.isSafeInteger(r.round) ||
          r.round < 1,
      )
      .map((r) => r.caseId),
  );
  // A partial ledger cannot turn an already registered execution into a new case.
  for (const entry of history) {
    if (entry.outcome === "audit" || entry.executionId === undefined) continue;
    const matches = executionIds.get(normalized(entry.executionId));
    if (
      matches?.length !== 1 ||
      matches[0].caseId !== entry.caseId ||
      matches[0].round !== entry.round ||
      matches[0].runId !== entry.runId
    )
      unbound.add(entry.caseId);
  }
  return unbound;
}

// Only new, approved requests with a recorded first pass can use this policy.
// A stricter limit in either field still wins over the selected option.
function versionPolicy(request) {
  const values = request?.values;
  return (
    request?.approved === true &&
    !!normalized(values?.change) &&
    (values.recheck === undefined || values.recheck === "按修复版本定向复验")
  );
}

function allowsSupplement(request) {
  if (!versionPolicy(request)) return false;
  const { change, acceptance, limits, fixture } = request.values;
  return !/(?:禁止|不得|不允许)(?:追加|复验|重跑|补验)|每(?:个)?(?:用)?例每轮(?:最多|仅|只能|至多)?[一1]次|每轮每(?:个)?(?:用)?例(?:最多|仅|只能|至多)?[一1]次|同(?:一)?(?:实际)?(?:输入)?指纹(?:最多|仅|只能|至多)?[一1]次/.test(
    [change, acceptance, limits, fixture].join("。").replace(/\s/g, ""),
  );
}

function closedSuccess(prior) {
  return (
    prior?.closed === true &&
    prior.isolation === true &&
    prior.matched === true &&
    prior.exitCode === 0 &&
    prior.passed === true
  );
}

// An old successful process can lack usable assertion evidence. A replacement
// needs a known exit and cleanup, and cannot itself open another attempt.
function evidenceReplacement(input, task, result, records) {
  const gap = task.evidenceGap;
  if (
    !gap ||
    !normalized(gap.executionId) ||
    gap.limitsSatisfied !== true ||
    !normalized(gap.reason) ||
    !allowsSupplement(input.request) ||
    task.match.untried !== true ||
    !result.fingerprint ||
    (result.action === "hold" && result.reason !== "check-receipt")
  )
    return;
  const prior = records.at(-1);
  if (
    !closedSuccess(prior) ||
    prior.runId === input.runId ||
    prior.executionId !== gap.executionId ||
    input.confirmedReuse?.some(
      (r) => r.caseId === task.caseId && r.executionId === prior.executionId,
    ) ||
    prior.evidenceFor ||
    (result.action === "hold" && prior.fingerprint !== result.fingerprint) ||
    records.some((r) => r.closed !== true || !/^[a-f0-9]{64}$/.test(r.fingerprint)) ||
    records.some((r) => r !== prior && r.fingerprint === result.fingerprint)
  )
    return;
  return prior.executionId;
}

function approvedRecheck({ mode, request, rechecks }) {
  if (
    !["queue", "reconcile", "sweep", "delegate", "preflight"].includes(mode) ||
    request?.approved !== true ||
    /每(?:个)?(?:用)?例每轮(?:最多|仅|只能|至多)?[一1]次|每轮每(?:个)?(?:用)?例(?:最多|仅|只能|至多)?[一1]次|(?:禁止|不得|不允许)(?:追加|复验|重跑)/.test(
      [
        request.values?.change,
        request.values?.acceptance,
        request.values?.limits,
        request.values?.fixture,
      ]
        .join("。")
        .replace(/\s/g, ""),
    ) ||
    (!versionPolicy(request) && request.values?.recheck !== "修复后允许一次定向复验") ||
    !Array.isArray(rechecks)
  )
    return false;
  return true;
}

function isReproduction(prior) {
  return (
    prior.phase === "reproduction" &&
    prior.exitCode === 1 &&
    prior.passed === false &&
    prior.closed === true &&
    prior.complete === true &&
    prior.isolation === true &&
    prior.matched === true
  );
}

// A pass is a checkpoint within the same round. Check every earlier registration
// before admitting an affected case under its original approval.
function afterRepair(input, task, result, cache) {
  if (!approvedRecheck(input)) return false;
  const { runId, round, history, receipts, rechecks } = input;
  const current = result.fingerprint;
  const same = (r) => r.caseId === task.caseId && r.runId === runId && r.round === round;
  const rows = receipts.filter(same);
  const prior = rows.at(-1);
  const matches = rechecks.filter((r) => r.caseId === task.caseId);
  const fix = matches[0];
  if (
    !prior ||
    matches.length !== 1 ||
    fix.executionId !== prior.executionId ||
    fix.limitsSatisfied !== true ||
    !Array.isArray(fix.changes) ||
    !fix.changes.length ||
    receipts.findLast((r) => r.caseId === task.caseId) !== prior
  )
    return false;
  if (versionPolicy(input.request)) {
    const pass = input.pass;
    if (
      !Number.isSafeInteger(pass) ||
      pass < 2 ||
      rows.length >= pass ||
      !rows.every(
        (r, i) =>
          Number.isInteger(r.pass) &&
          r.pass > (rows[i - 1]?.pass ?? 0) &&
          r.pass < pass &&
          !r.regressionCycle &&
          r.closed === true &&
          r.complete === true &&
          r.isolation === true &&
          r.matched === true &&
          r.basis?.fingerprint === r.fingerprint &&
          ((r.passed === true && r.exitCode === 0) || (r.passed === false && r.exitCode === 1)),
      ) ||
      history.some(
        (r) =>
          same(r) &&
          !["audit", "omitted"].includes(r.outcome) &&
          (r.closed !== true ||
            !rows.some((row) => row.executionId === r.executionId && row.pass === r.pass)),
      )
    )
      return false;
    return (
      fix.assertionsReviewed === true && matchesVersion(task, fix, prior.basis, result.basis, cache)
    );
  }
  if (
    rows.length !== 1 ||
    !isReproduction(prior) ||
    history.some(
      (r) =>
        same(r) &&
        !["audit", "omitted"].includes(r.outcome) &&
        (r.executionId !== prior.executionId || r.closed !== true),
    )
  )
    return false;
  return matchesRepair(task, fix, prior, current);
}

// Rebuild the registered input set with only the reviewed edits rolled back.
// File edits additionally require the same executable assertions and a fixture review.
function matchesVersion(task, fix, prior, current, cache) {
  if (prior.contract !== current.contract || prior.fingerprint === current.fingerprint)
    return false;
  const changes = new Map();
  const deps = [...new Set(task.dependencies)].sort();
  for (const { file, before, after } of fix.changes) {
    if (
      changes.has(file) ||
      !/^[a-f0-9]{64}$/.test(before) ||
      before === after ||
      (file !== task.file && !deps.includes(file))
    )
      return false;
    if (!cache.has(file)) cache.set(file, hash(workspaceFile(file)));
    if (cache.get(file) !== after) return false;
    changes.set(file, before);
  }
  // Whole-file registrations (nested, generated or helper-driven cases) may lack
  // a static digest. The caller already checked the explicit assertion review.
  // Keep any known digest binding, including when a previously seen assertion disappears.
  if (
    changes.has(task.file) &&
    prior.assertions !== undefined &&
    prior.assertions !== current.assertions
  )
    return false;
  if ((changes.get(task.file) ?? current.fileHash) !== prior.fileHash) return false;
  const inputs = deps.map((file) => {
    if (!cache.has(file)) cache.set(file, hash(workspaceFile(file)));
    return [file, cache.get(file)];
  });
  return (
    hash(JSON.stringify(inputs)) === current.inputs &&
    hash(JSON.stringify(inputs.map(([file, sha]) => [file, changes.get(file) ?? sha]))) ===
      prior.inputs
  );
}

function matchesRepair(task, fix, prior, current) {
  const dependencies = new Map();
  for (const { file, before, after } of fix.changes) {
    if (
      !task.dependencies.includes(file) ||
      file === task.file ||
      dependencies.has(file) ||
      !/^[a-f0-9]{64}$/.test(before) ||
      before === after ||
      hash(workspaceFile(file)) !== after
    )
      return false;
    dependencies.set(file, before);
  }
  return (
    snapshot(task, null, null, { dependencies, files: new Map() }).fingerprint ===
      prior.fingerprint && snapshot(task).fingerprint === current
  );
}

function candidateHold(task, unbound) {
  if (task.match?.authorized !== true) return "authorized";
  if (task.match.safe !== true) return "safe";
  if (missingFields(task).length) return "incomplete";
  if (unbound.has(task.caseId)) return "missing-binding";
  if (task.sources !== undefined && !validateSources(task.sources)) return "stale-sources";
}

// Raw receipts and the dispatch history serve different purposes. A successful
// process needs an independent receipt review before it leaves the coverage list.
function needsDriver(task) {
  return task.file.startsWith("-") || !/\.test\.[cm]?[jt]sx?$/.test(task.file);
}

function verificationCandidates(input) {
  const { tasks, history, receipts, retired, runId, round, mode, regressionCycle } = input;
  text(runId);
  assert.ok(Number.isSafeInteger(round) && round > 0);
  const held = [];
  const reuse = [];
  const eligible = [];
  if (!Array.isArray(receipts)) {
    return {
      eligible,
      reuse,
      held: tasks.map(({ caseId }) => ({ caseId, reason: "missing-ledger" })),
    };
  }
  const attempted = new Set(
    [...receipts, ...history]
      .filter(
        (row) =>
          row.runId === runId &&
          (mode === "regression" ? row.regressionCycle === regressionCycle : row.round === round) &&
          row.outcome !== "audit" &&
          row.outcome !== "omitted",
      )
      .map((row) => row.caseId),
  );
  const unbound = unboundCases(receipts, history);
  const byCase = Map.groupBy(receipts, (r) => r.caseId);
  const inputs = [];
  for (const task of tasks) {
    const reason = candidateHold(task, unbound);
    if (reason) held.push({ caseId: task.caseId, reason });
    else inputs.push(task);
  }
  const results =
    input.mode === "reconcile"
      ? inputs.map((t) => input.inventory.get(t.caseId))
      : impact(inputs, receipts, retired);
  const cache = new Map();
  for (const [index, result] of results.entries()) {
    const { caseId, fingerprint, action } = result;
    const task = inputs[index];
    const evidenceFor = evidenceReplacement(input, task, result, byCase.get(caseId) ?? []);
    if (action === "hold" && !evidenceFor) held.push({ caseId, reason: result.reason });
    else if (task.fingerprint !== undefined && task.fingerprint !== fingerprint)
      held.push({ caseId, reason: "drift" });
    else if (action === "reuse" && !evidenceFor)
      reuse.push({
        caseId,
        executionId: result.reuseExecutionId,
        fingerprint,
        sourceFingerprint: result.sourceFingerprint,
        equivalence: result.equivalence,
      });
    else if (attempted.has(caseId) && !afterRepair(input, task, result, cache))
      held.push({ caseId, reason: "already-attempted" });
    else
      eligible.push({
        ...task,
        fingerprint,
        evidenceFor,
        profile: result.profile,
        basis: versionPolicy(input.request) ? result.basis : undefined,
      });
  }
  if (input.adapterCases === undefined) return { eligible, reuse, held };
  assert.ok(Array.isArray(input.adapterCases));
  const supported = new Set(input.adapterCases.map(text));
  const runnable = eligible.filter((task) => {
    if (!needsDriver(task) || supported.has(task.caseId)) return true;
    held.push({ caseId: task.caseId, reason: "adapter" });
    return false;
  });
  return { eligible: runnable, reuse, held };
}

function verificationQueue(input) {
  if (input.blocked !== undefined) assert.equal(typeof input.blocked, "boolean");
  assert.equal(
    new Set(input.tasks.map((task) => text(task.caseId))).size,
    input.tasks.length,
    "Duplicate assignment",
  );
  assert.ok(
    input.tasks.every((t) => t.kind === "verify" && t.caseId !== "BASE"),
    "Expected verification targets",
  );
  if (input.blocked === true)
    return {
      execute: [],
      reuse: [],
      held: input.tasks.map(({ caseId }) => ({ caseId, reason: "blocked" })),
    };
  const { eligible, reuse, held } = verificationCandidates(input);
  const { ready } = satisfiedPrerequisites(input, reuse, eligible);
  const selected = select(ready, input.history, true, input.request);
  // A previous test being scheduled is not evidence that its dependent may run.
  const execute = [];
  for (const task of selected.nextBatch?.tasks ?? []) {
    if (task.dependsOn.length) held.push({ caseId: task.caseId, reason: "prerequisite" });
    else execute.push(task);
  }
  return { execute, reuse, held: [...held, ...selected.deferred] };
}

// Inventory drift separately from the safety decision. A stale passing receipt
// warrants a fresh impact check, never automatic permission or a permanent veto.
function reconcileInventory(input) {
  const { tasks, receipts, retired } = input;
  const rows =
    !Array.isArray(receipts) || input.blocked
      ? []
      : impact(
          tasks.filter((t) => t.match?.authorized === true),
          receipts,
          retired,
        );
  const inventory = new Map(rows.map((row) => [row.caseId, row]));
  const { execute, reuse, held } = verificationQueue({ ...input, inventory });
  const last = new Map((receipts ?? []).map((r) => [r.caseId, r]));
  const changed = [];
  for (const row of rows) {
    const previous = last.get(row.caseId);
    if (row.action === "verify" && completePass(previous)) changed.push(row.caseId);
  }
  return {
    changed,
    exact: reuse.filter((r) => !r.equivalence).map((r) => r.caseId),
    equivalent: reuse.filter((r) => r.equivalence),
    execute: execute.map((t) => t.caseId),
    held,
  };
}

function confirms(rows, item) {
  if (rows.length !== 1) return false;
  const [row] = rows;
  if (row.executionId !== item.executionId || row.fingerprint !== item.fingerprint) return false;
  if (!item.equivalence) return true;
  return (
    row.equivalenceReviewed === true &&
    row.equivalence === item.equivalence &&
    row.sourceFingerprint === item.sourceFingerprint
  );
}

// A queued prerequisite has not passed. Only a reviewed receipt with its own
// prerequisites satisfied may be removed from a downstream work order.
function satisfiedPrerequisites(input, reuse, eligible) {
  const byId = new Map(input.tasks.map((t) => [t.caseId, t]));
  const confirmations = Map.groupBy(input.confirmedReuse ?? [], (r) => r.caseId);
  const checked = reuse
    .filter((item) => confirms(confirmations.get(item.caseId) ?? [], item))
    .map((item) => byId.get(item.caseId));
  const resolved = new Set();
  orderReady(checked, resolved);
  const ready = eligible.map((t) => ({
    ...t,
    dependsOn: (t.dependsOn ?? []).filter((id) => !resolved.has(id)),
  }));
  return { ready, resolved };
}

function partitionSweep(input, byId, held) {
  const review = [];
  const confirmed = new Map();
  const execute = [];
  if (input.blocked === true) {
    for (const { caseId } of input.tasks) held.push({ caseId, reason: "blocked" });
  } else {
    assert.ok(input.blocked === undefined || input.blocked === false);
    const candidates = verificationCandidates(input);
    held.push(...candidates.held);
    const confirmations = Map.groupBy(input.confirmedReuse ?? [], (r) => r.caseId);
    const checked = [];
    for (const item of candidates.reuse) {
      const rows = confirmations.get(item.caseId) ?? [];
      if (confirms(rows, item)) checked.push(byId.get(item.caseId));
      else review.push(item);
    }
    const proofs = new Map(candidates.reuse.map((r) => [r.caseId, r]));
    for (const { caseId } of orderReady(checked, new Set()))
      confirmed.set(caseId, proofs.get(caseId));
    for (const { caseId } of checked) held.push({ caseId, reason: "prerequisite" });
    const independent = [];
    for (const task of candidates.eligible) {
      if ((task.dependsOn ?? []).some((id) => !confirmed.has(id)))
        held.push({ caseId: task.caseId, reason: "prerequisite" });
      else independent.push({ ...task, dependsOn: [] });
    }
    const selected = select(independent, input.history, true, input.request);
    for (const { caseId, fingerprint, profile, basis, evidenceFor } of selected.nextBatch?.tasks ??
      [])
      execute.push({ caseId, fingerprint, profile, basis, evidenceFor });
    held.push(...selected.deferred);
  }
  return { review, confirmed, execute };
}

// The plan names the entire inventory separately from the current work order.
// Only independently checked receipts may unlock a dependent or close a case.
function sweep(input) {
  const { required, tasks, pending } = input;
  assert.ok(Array.isArray(required) && Array.isArray(tasks));
  assert.ok(Number.isSafeInteger(input.pass) && input.pass > 0);
  const ids = new Set(required.map(text));
  assert.equal(ids.size, required.length, "Duplicate inventory ID");
  assert.ok(!ids.has("BASE") && (ids.size || normalized(input.notApplicable)), "Missing inventory");
  const byId = new Map(tasks.map((t) => [text(t.caseId), t]));
  assert.equal(byId.size, tasks.length, "Duplicate verification target");
  assert.ok(
    tasks.every((t) => ids.has(t.caseId) && t.kind === "verify"),
    "Unexpected verification target",
  );
  const held = required
    .filter((id) => !byId.has(id))
    .map((caseId) => ({ caseId, reason: "missing-target" }));
  const missing = held.length;
  const { review, confirmed, execute } = partitionSweep(input, byId, held);
  const total = ids.size;
  assert.equal(total, confirmed.size + held.length + review.length + execute.length);
  const result = { total, confirmed: confirmed.size, execute, review, held };
  if (input.blocked || execute.length || review.length || missing) {
    result.next = nextAction(result, input.blocked);
    return result;
  }
  const digest = hash(
    JSON.stringify([
      text(input.runId),
      input.round,
      input.pass,
      required.map((id) => {
        const t = byId.get(id);
        return [id, t.file, t.testName, t.assertion, t.grant, t.dependsOn];
      }),
      [...confirmed.values()],
      held,
      input.notApplicable,
    ]),
  );
  result.digest = digest;
  if (!held.length) result.proof = digest;
  if (pending !== undefined) {
    const plan = verificationPlan(input);
    const groups = Map.groupBy(plan.repair.tasks, ({ decision: d }) =>
      JSON.stringify([d.category, normalized(d.cause)]),
    );
    plan.repair.groups = Array.from(groups.values(), (items) => ({
      caseIds: items.map((t) => t.caseId),
    }));
    plan.repair.sweepDigest = digest;
    const accounted = new Set([
      ...plan.repair.tasks.map((t) => t.caseId),
      ...(plan.dispatch.nextBatch?.tasks ?? []).map((t) => t.caseId),
      ...plan.dispatch.deferred.map((t) => t.caseId),
    ]);
    for (const item of held) if (!accounted.has(item.caseId)) plan.dispatch.deferred.push(item);
    // Keep the executable order in one place. The dispatch index grants no authority.
    const stored = new Set(
      [...(plan.batch?.tasks ?? []), ...plan.repair.tasks].map((t) => t.caseId),
    );
    plan.pending = pending.filter((t) => !stored.has(t.caseId));
    const next = plan.dispatch.nextBatch;
    if (next)
      plan.dispatch.nextBatch = {
        match: next.match,
        caseIds: next.tasks.map((t) => t.caseId),
        digest: hash(JSON.stringify(next.tasks)),
      };
    compactPlan(input, plan);
    result.plan = plan;
    if (pending.length) delete result.proof;
  }
  result.next = nextAction(result, input.blocked);
  return result;
}

// An outer plan must not give an already attempted test a fresh round.
// Only new implementation work may leave the verifier as a work order.
function verificationPlan(input) {
  const { pending, history, runId, round, pass } = input;
  assert.equal(
    new Set(pending.map((t) => text(t.caseId))).size,
    pending.length,
    "Duplicate assignment",
  );
  const internal = pending.filter((t) => t.kind === "verify" || t.kind === "repair");
  const owned = new Set(internal.map((t) => t.caseId));
  const plan = planBatch({ ...input, tasks: pending.filter((t) => !owned.has(t.caseId)) });
  const selected = select(internal, history, true, input.request);
  plan.repair = repair({ tasks: selected.nextBatch?.tasks ?? [], history, runId, round, pass });
  plan.dispatch.deferred.push(...selected.deferred);
  const fixing = new Set(plan.repair.tasks.map((t) => t.caseId));
  for (const { caseId } of selected.nextBatch?.tasks ?? []) {
    if (!fixing.has(caseId))
      plan.dispatch.deferred.push({ caseId, reason: "verification-pending" });
  }
  if (plan.repair.ready) {
    plan.prepared = false;
    plan.batch = null;
    plan.dispatch.nextBatch = null;
  }
  return plan;
}

function nextAction(result, blocked) {
  if (blocked) return "blocked";
  if (result.execute.length) return "execute";
  if (result.review.length) return "review";
  if (result.plan?.repair.ready) return "repair";
  return result.proof ? "complete" : "blocked";
}

function compactPlan(input, plan) {
  if (input.handoff?.archive) {
    const refs = new Map();
    plan.pending = packTasks(input, plan.pending, refs);
    if (Buffer.byteLength(JSON.stringify(plan.pending)) > 48 * 1024) {
      const directory = auditRoot(input.handoff.archive.directory);
      const { runId } = input;
      const body = JSON.stringify({
        runId,
        root: realpathSync(process.cwd()),
        pending: plan.pending,
      });
      const sha256 = hash(body);
      try {
        writeFileSync(path.join(directory, sha256 + ".json"), body, {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      const saved = readSegment(directory, sha256, runId);
      assert.equal(saved.pending.length, plan.pending.length);
      plan.pendingSource = { directory, sha256, count: plan.pending.length };
      delete plan.pending;
    }
    plan.repair.tasks = packTasks(input, plan.repair.tasks, refs);
    if (plan.batch) plan.batch.tasks = packTasks(input, plan.batch.tasks, refs);
  }
}

// This index narrows reading. It never establishes coverage or grants a write.
function focus({ files, previous = {}, tasks, open = [] }) {
  for (const manifest of [files, previous]) {
    assert.ok(manifest && typeof manifest === "object" && !Array.isArray(manifest));
    for (const [file, digest] of Object.entries(manifest)) {
      text(file);
      assert.ok(digest === "deleted" || /^[a-f0-9]{64}$/.test(text(digest)));
    }
  }
  const paths = [...new Set([...Object.keys(files), ...Object.keys(previous)])]
    .filter((file) => files[file] !== previous[file])
    .sort();
  const changed = new Set(paths);
  const cases = new Set(open.map(text));
  for (const t of tasks) {
    if (
      changed.has(t.file) ||
      !Array.isArray(t.dependencies) ||
      !t.dependencies.length ||
      t.dependencies.some((file) => changed.has(file))
    )
      cases.add(text(t.caseId));
  }
  return { paths, cases: [...cases].sort() };
}

// Keep the sealed inputs intact. A different order must not change the
// confirmation traversal or make a valid receipt look like a new attempt.
function planOrder(required, planRequired = required) {
  assert.ok(Array.isArray(required) && Array.isArray(planRequired));
  const ids = new Set(required.map(text));
  assert.equal(ids.size, required.length, "Duplicate inventory ID");
  assert.ok(
    planRequired.length === ids.size &&
      new Set(planRequired).size === ids.size &&
      planRequired.every((id) => ids.has(id)),
    "Plan inventory drift",
  );
  return planRequired;
}

function alignInventory(input) {
  const { tasks } = input;
  const planRequired = planOrder(input.required, input.planRequired);
  const ids = new Set(planRequired);
  assert.ok(Array.isArray(tasks));
  const byId = new Map(tasks.map((t) => [text(t.caseId), t]));
  assert.equal(byId.size, tasks.length, "Duplicate verification target");
  assert.ok(
    tasks.every((t) => ids.has(t.caseId)),
    "Unexpected verification target",
  );
  return {
    ...input,
    required: planRequired,
    tasks: planRequired.filter((id) => byId.has(id)).map((id) => byId.get(id)),
  };
}

// An ID may be required by several sources, but has one task and one receipt.
function regression(input) {
  const { required, added = [], adjacent = [], version, regressionCycle } = input;
  const accepted = planOrder(input.accepted, input.planRequired);
  assert.match(text(version), /^[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(regressionCycle) && regressionCycle > 0);
  const sources = new Map();
  for (const [source, ids] of Object.entries({ accepted, required, added, adjacent })) {
    assert.ok(Array.isArray(ids));
    assert.equal(new Set(ids.map(text)).size, ids.length, "Duplicate regression inventory ID");
    for (const id of ids) {
      if (!sources.has(id)) sources.set(id, []);
      sources.get(id).push(source);
    }
  }
  const result = sweep(
    alignInventory({
      ...input,
      pass: regressionCycle,
      required: [...sources.keys()],
      planRequired: undefined,
      pending: undefined,
    }),
  );
  if (input.added !== undefined || input.adjacent !== undefined)
    result.sources = Object.fromEntries(sources);
  if (result.proof)
    result.proof = hash(JSON.stringify(["regression", version, regressionCycle, result.proof]));
  return result;
}

// A continuation must account for the original executions before extending the packet.
function continuation(directory, ticket, initial) {
  const summary = path.join(directory, "continuation-summary.json");
  if (!lstatSync(summary, { throwIfNoEntry: false })) return;
  assert.equal(realpathSync(summary), summary);
  const result = JSON.parse(readFileSync(summary, "utf8"));
  const file = path.join(directory, "continuation-coverage.json");
  assert.equal(realpathSync(file), file);
  assert.equal(result.coverage.path, file);
  const bytes = readFileSync(file);
  assert.equal(hash(bytes), result.coverage.sha256);
  const final = JSON.parse(bytes);
  for (const record of [result, final]) {
    assert.equal(record.packet, ticket.sha256);
    assert.equal(record.workerId, initial.workerId);
  }
  if (result.remaining !== 0 || result.counts.unresolved !== 0) return;
  for (const [i, row] of initial.cases.entries()) {
    if (
      final.cases[i]?.executionId !== row.executionId ||
      final.cases[i]?.caseId !== row.caseId ||
      final.cases[i]?.fingerprint !== row.fingerprint
    )
      return;
  }
  return final;
}

function batchCursor(dir, input) {
  const slots = readdirSync(dir).filter((name) => /^batch-\d+\.ticket$/.test(name));
  const next = path.join(dir, "batch-" + (slots.length + 1) + ".ticket");
  const ticket = slots.length + 1;
  if (!slots.length) return { next, ticket };
  const last = JSON.parse(
    readFileSync(path.join(dir, "batch-" + slots.length + ".ticket"), "utf8"),
  );
  assert.equal(last.runId, input.runId);
  const prior = { action: "reconcile", path: last.path, sha256: last.sha256 };
  assert.match(last.sha256, /^[a-f0-9]{64}$/);
  const directory = path.join(dir, "results-" + last.sha256);
  const summary = path.join(directory, "summary.json");
  if (!lstatSync(summary, { throwIfNoEntry: false })) return { prior };
  const done = JSON.parse(readFileSync(summary, "utf8"));
  const raw = readFileSync(path.join(directory, "coverage.json"));
  assert.equal(hash(raw), done.sha256);
  const coverage = JSON.parse(raw);
  assert.equal(coverage.packet, last.sha256);
  assert.equal(done.packet, last.sha256);
  assert.equal(path.dirname(last.path), dir);
  assert.match(path.basename(last.path), /^delegate-[a-f0-9]{64}\.json$/);
  const rawPacket = readFileSync(last.path);
  assert.equal(hash(rawPacket), last.sha256);
  const packet = JSON.parse(rawPacket);
  assert.equal(packet.runId, input.runId);
  const final =
    done.action === "complete"
      ? coverage
      : done.action === "reconcile" && continuation(directory, last, coverage);
  if (
    !final ||
    final.cases.length !== packet.execute.length ||
    new Set(final.cases.map((r) => r.executionId)).size !== final.cases.length
  )
    return { prior };
  const owner = JSON.parse(readFileSync(path.join(dir, "batch-owner.json"), "utf8"));
  assert.equal(owner.runId, input.runId);
  assert.equal(owner.root, realpathSync(process.cwd()));
  assert.equal(owner.workerId, coverage.workerId);
  const receipts = new Map(
    (input.auditReceipts ?? input.receipts).map((row) => [row.executionId, row]),
  );
  for (const [index, row] of final.cases.entries()) {
    const expected = packet.execute[index];
    const saved = receipts.get(row.executionId);
    if (
      !saved ||
      row.caseId !== expected.caseId ||
      row.fingerprint !== expected.fingerprint ||
      row.closed !== true ||
      row.runId !== input.runId ||
      ![
        "caseId",
        "runId",
        "round",
        "pass",
        "node",
        "fingerprint",
        "closed",
        "matched",
        "complete",
        "isolation",
        "exitCode",
        "passed",
      ].every((field) => saved[field] === row[field])
    )
      return { prior };
  }
  return { next, ticket, workerId: text(owner.workerId) };
}

function packetCases(tasks, execute, review) {
  const selected = new Set([...execute, ...review].map((row) => row.caseId));
  const dependencySets = [];
  const indices = new Map();
  const cases = [];
  for (const t of tasks) {
    if (!selected.has(t.caseId)) continue;
    const key = JSON.stringify(t.dependencies);
    if (!indices.has(key)) {
      indices.set(key, dependencySets.length);
      dependencySets.push(t.dependencies);
    }
    cases.push({
      caseId: t.caseId,
      file: t.file,
      testName: t.testName,
      fixture: t.fixture,
      assertion: t.assertion,
      grant: t.grant,
      dependencySet: indices.get(key),
      environment: t.environment,
      dependsOn: t.dependsOn,
      independent: t.independent,
      analysis: t.analysis,
      requireExecution: t.requireExecution,
    });
  }
  return { cases, dependencySets };
}

function attachAttemptCounts(execute, receipts) {
  const past = Map.groupBy(receipts, (row) => row.caseId);
  for (const row of execute) row.priorAttempts = past.get(row.caseId)?.length ?? 0;
}

function preview(input, result) {
  const { runId, round, pass, version, node, required, tasks, receipts = [] } = input;
  const { total, confirmed, execute, review, held } = result;
  const missing = held.filter((t) => t.reason === "missing-target").map((t) => t.caseId);
  const previous = new Map(receipts.map((r) => [r.caseId, r]));
  const reviewHolds = held
    .filter(
      (t) =>
        ["safe", "untried"].includes(t.reason) &&
        !input.unresolved?.has(t.caseId) &&
        completePass(previous.get(t.caseId)),
    )
    .map((t) => t.caseId);
  const ready = new Set(execute.map((t) => t.caseId));
  for (const item of held) if (item.reason === "adapter") ready.add(item.caseId);
  const needsAdapter = tasks
    .filter((t) => ready.has(t.caseId) && needsDriver(t))
    .map((t) => t.caseId);
  const digest = hash(
    JSON.stringify([
      runId,
      round,
      pass,
      version,
      node,
      required,
      input.confirmedReuse,
      input.adapterCases,
      confirmed,
      execute,
      review,
      held,
      tasks.map((t) => [t.caseId, t.grant, t.fixture, t.assertion, t.dependsOn]),
      input.request,
    ]),
  );
  return {
    total,
    confirmed,
    execute: execute.map((t) => t.caseId),
    review: review.map((t) => t.caseId),
    held,
    missing,
    reviewHolds,
    needsAdapter,
    digest,
  };
}

// Preflight is read-only: no compact, ticket, process, or proof of acceptance.
function preflight(input) {
  return preview(input, sweep({ ...input, pending: undefined }));
}

function checkPreflight(input, result) {
  if (input.request?.approved === true || input.preflightDigest !== undefined) {
    const check = preview(input, result);
    if (
      input.preflightDigest !== check.digest ||
      check.missing.length ||
      (check.needsAdapter.length && !Array.isArray(input.adapterCases))
    )
      return { action: "preflight", ...check };
  }
}

// Reserve each checkpoint once. A worker may have started before a disconnect.
function delegate(input) {
  const { runId, node, round, pass, version, handoff, required, tasks } = input;
  assert.ok([round, pass].every((value) => Number.isSafeInteger(value) && value > 0));
  const scope = "cycle:" + round + "/";
  assert.equal(node, scope + "verify");
  assert.match(text(version), /^[a-f0-9]{64}$/);
  assert.ok(handoff?.archive, "Publish the audit cursor before delegation");
  const dir = auditRoot(text(handoff.archive.directory));
  const nodeKey = hash(JSON.stringify([text(runId), node, pass]));
  const filename = path.join(dir, "delegate-" + nodeKey + ".json");
  const reconcile = { action: "reconcile", path: filename };
  if (lstatSync(filename, { throwIfNoEntry: false })) return reconcile;
  if (input.blocked === true) return { action: "blocked" };
  const cursor = batchCursor(dir, input);
  if (cursor.prior) return cursor.prior;
  const local = input.authorized !== true || input.available !== true;
  if (local && cursor.workerId && cursor.workerId !== "local")
    return { action: "reconcile", workerId: cursor.workerId };
  if (local && input.localBatch !== true) return { action: "local" };
  const workerId = cursor.workerId ?? (local ? "local" : undefined);
  const result = sweep({ ...input, pending: undefined });
  const { total, execute, review, held, confirmed } = result;
  const changed = checkPreflight(input, result);
  if (changed) return changed;
  assert.equal(required.length, tasks.length, "Incomplete delegation");
  if (!execute.length) return { action: "local" };
  const { cases, dependencySets } = packetCases(tasks, execute, review);
  attachAttemptCounts(execute, input.auditReceipts ?? input.receipts);
  const body = JSON.stringify({
    ticket: cursor.ticket,
    workerId,
    runId,
    node,
    round,
    pass,
    version,
    root: realpathSync(process.cwd()),
    required,
    dependencySets,
    cases,
    execute,
    review,
    held,
    confirmed,
  });
  const sha256 = hash(body);
  try {
    writeFileSync(cursor.next, JSON.stringify({ runId, path: filename, sha256 }), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    writeFileSync(filename, body, { flag: "wx", mode: 0o600, flush: true });
  } catch (error) {
    if (error.code === "EEXIST") return reconcile;
    throw error;
  }
  assert.equal(hash(readFileSync(filename)), sha256, "Delegation record changed");
  let action = workerId ? "resume" : "delegate";
  if (workerId === "local") action = "local-batch";
  return {
    action,
    workerId,
    runId,
    node,
    version,
    preferredModel: "gpt-6.2-sol",
    reasoningEffort: "medium",
    path: filename,
    sha256,
    total,
    execute: execute.length,
    review: review.length,
  };
}

function dispatchPending(input) {
  const { tasks, history, round, confirmedReuse = [] } = input;
  const targets = tasks.filter((task) => task.kind === "verify" && task.caseId !== "BASE");
  if (!targets.length) return select(tasks, history, true);
  const { eligible, reuse, held } = verificationCandidates({
    ...input,
    tasks: targets,
    round: round + 1,
  });
  const { ready: unlocked, resolved } = satisfiedPrerequisites(input, reuse, eligible);
  const byCase = Map.groupBy(confirmedReuse, (r) => r.caseId);
  for (const item of reuse) {
    if (!resolved.has(item.caseId))
      held.push({
        caseId: item.caseId,
        reason: confirms(byCase.get(item.caseId) ?? [], item) ? "prerequisite" : "review-reuse",
      });
  }
  const ready = new Map(unlocked.map((t) => [t.caseId, t]));
  const dispatch = select(
    tasks.flatMap((task) =>
      task.kind === "verify" && task.caseId !== "BASE" ? (ready.get(task.caseId) ?? []) : task,
    ),
    history,
    true,
    input.request,
  );
  dispatch.deferred.unshift(...held);
  return dispatch;
}

function planBatch(input) {
  const { tasks, history, runId, round, pass, blocked = false } = input;
  assert.equal(typeof blocked, "boolean");
  assert.equal(
    new Set(tasks.map((task) => text(task.caseId))).size,
    tasks.length,
    "Duplicate assignment",
  );
  const dispatch = blocked
    ? { nextBatch: null, deferred: [{ reason: "blocked" }] }
    : dispatchPending(input);
  const local = repair({ tasks: dispatch.nextBatch?.tasks ?? [], history, runId, round, pass });
  const batch = local.ready ? null : dispatch.nextBatch;
  if (
    batch?.tasks.every(
      (t) => t.kind === "verify" && t.caseId !== "BASE" && !t.dependsOn.length && t.fingerprint,
    )
  ) {
    batch.direct = { verificationOnly: true, independent: true };
  }
  return { dispatch, repair: local, batch, prepared: batch !== null };
}

function completeDecision(decision) {
  return (
    ["product", "test", "environment", "requirement", "unknown"].includes(decision?.category) &&
    ["cause", "evidence", "steps"].every((key) => normalized(decision[key]))
  );
}

// Compare individual inputs, not their tuple: recombining two old fixes and
// receipts must not manufacture progress. Audits cannot consume a fresh action.
function stallReason(task, history, failures, request) {
  if (failures >= 2 && !completeDecision(task.decision)) return "decision";
  // A missing observation can be the reason to run a test. It cannot authorize a fix.
  if (task.decision?.category === "requirement") return "blocked";
  if (
    task.decision?.category === "unknown" &&
    !(isolatedVerification(task) && completeDecision(task.decision) && allowsSupplement(request))
  )
    return "blocked";
  const attempts = history.filter((h) => h.caseId === task.caseId && h.outcome !== "audit");
  if (attempts.some((h) => h.closed === false)) return "unresolved";
  if (!failures) return;
  const steps = normalized(task.decision?.steps ?? task.steps);
  if (steps && !attempts.some((h) => normalized(h.steps) === steps)) return;
  if (hasNewReceipt(task, history)) return;
  if (
    /^[a-f0-9]{64}$/.test(task.fingerprint) &&
    attempts.some((h) => h.fingerprint) &&
    !attempts.some((h) => h.fingerprint === task.fingerprint)
  )
    return;
  return "unchanged";
}

// Only confirmed failures from the current checkpoint may enter a correction.
function repair({ tasks, history, runId, round, pass }) {
  text(runId);
  assert.ok([round, pass].every((n) => Number.isSafeInteger(n) && n > 0));
  assert.ok(Array.isArray(tasks) && Array.isArray(history));
  const eligible = tasks.filter((task) => {
    if (task.kind !== "repair" || !completeDecision(task.decision)) return false;
    const last = history.findLast((h) => h.caseId === task.caseId && h.outcome !== "audit");
    return (
      last?.runId === runId &&
      last.round === round &&
      last.pass === pass &&
      last.outcome === "failed" &&
      last.closed === true
    );
  });
  const selected = select(eligible, history, true).nextBatch?.tasks ?? [];
  return { runId, round, pass, ready: selected.length > 0, tasks: selected };
}

function route(caseId, history) {
  text(caseId);
  assert.ok(Array.isArray(history));
  const seen = new Map();
  let failures = 0;
  for (const item of history) {
    if (item.caseId !== caseId || item.outcome === "audit") continue;
    assert.ok(Number.isSafeInteger(item.round) && item.round > 0);
    const pass = item.pass ?? 1;
    assert.ok(Number.isSafeInteger(pass) && pass > 0);
    const key = JSON.stringify([text(item.runId), item.round, pass]);
    assert.ok(["failed", "omitted", "passed"].includes(item.outcome));
    if (seen.has(key)) {
      assert.equal(seen.get(key), item.outcome, "Conflicting outcomes for the same round");
      continue;
    }
    seen.set(key, item.outcome);
    failures = item.outcome === "passed" ? 0 : failures + 1;
  }
  return {
    caseId,
    failures,
    route: ["normal", "repair", "replan", "takeover"][failures] ?? "defer",
  };
}

function missingFields(task) {
  const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
  const required = ["file", "testName", "fixture", "assertion", "grant"];
  if (task.kind === "repair") required.push("evidence");
  if (task.kind === "test") required.push("environment");
  const fields = required.filter((key) => !nonempty(task[key]));
  if (
    task.kind === "test" &&
    (!Array.isArray(task.dependencies) ||
      !task.dependencies.length ||
      !task.dependencies.every(nonempty))
  )
    fields.push("dependencies");
  if (
    task.dependsOn !== undefined &&
    (!Array.isArray(task.dependsOn) || !task.dependsOn.every(nonempty))
  )
    fields.push("dependsOn");
  return fields;
}

function hasNewReceipt(task, history) {
  const receipt = typeof task.newEvidence === "string" ? task.newEvidence.trim() : "";
  return (
    receipt.length > 0 &&
    !history.some(
      (item) =>
        item.caseId === task.caseId &&
        item.outcome !== "audit" &&
        typeof item.newEvidence === "string" &&
        item.newEvidence.trim() === receipt,
    )
  );
}

// The caller checks the actual grants, dependencies and workspace. Sorting the
// eligible set must not turn an old failure into a fresh execution allowance.
function select(tasks, history, report, request) {
  assert.ok(Array.isArray(tasks) && Array.isArray(history));
  const seen = new Set();
  const priority = ["repair", "implement", "verify", "test"];
  const pending = [];
  const deferred = [];
  for (const task of tasks) {
    const { caseId, kind, match } = task;
    assert.ok(!seen.has(text(caseId)), "Duplicate assignment");
    seen.add(caseId);
    const reason = ["authorized", "safe", "untried"].find((field) => match?.[field] !== true);
    if (reason) {
      deferred.push({ caseId, reason });
      continue;
    }
    assert.ok(priority.includes(kind), "Unknown task kind");
    const fields = missingFields(task);
    if (fields.length) {
      deferred.push({ caseId, reason: "incomplete", fields });
      continue;
    }
    if (task.sources !== undefined && !validateSources(task.sources)) {
      deferred.push({ caseId, reason: "stale-sources" });
      continue;
    }
    const next = route(caseId, history);
    // A verified technical diagnosis can change the approach even when
    // another execution would only repeat the same error.
    if (
      next.route === "defer" &&
      !hasNewReceipt(task, history) &&
      !(completeDecision(task.decision) && task.sources && validateSources(task.sources))
    ) {
      deferred.push({ caseId, reason: "defer" });
      continue;
    }
    const stalled = stallReason(task, history, next.failures, request);
    if (stalled) {
      deferred.push({ caseId, reason: stalled });
      continue;
    }
    pending.push({
      ...task,
      dependsOn: task.dependsOn ?? [],
      route: next.route === "defer" ? "takeover" : next.route,
    });
  }
  // A prerequisite outside this batch or in a cycle blocks its dependents only.
  pending.sort((a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind));
  const selected = orderReady(pending, new Set());
  for (const { caseId } of pending) deferred.push({ caseId, reason: "prerequisite" });
  const nextBatch = selected.length
    ? {
        match: { authorized: true, safe: true, untried: true },
        tasks: selected,
        takeover: selected.some((task) => task.route === "takeover"),
        hasTests: selected.some((task) => task.kind === "test" && task.intent !== "coverage"),
      }
    : null;
  if (report === true) return { nextBatch, deferred };
  if (!nextBatch) {
    assert.ok(!deferred.some((item) => item.reason === "incomplete"), "Incomplete assignment");
    return null;
  }
  return { ...nextBatch, deferred };
}

// Leave cycles and missing prerequisites in the queue. Resolve facts before
// writes: a promised edit cannot count as evidence for a preexisting fact.
function orderReady(pending, resolved) {
  const selected = [];
  while (pending.length) {
    const index = pending.findIndex((task) =>
      (task.dependsOn ?? []).every((id) => resolved.has(id)),
    );
    if (index < 0) break;
    const [task] = pending.splice(index, 1);
    selected.push(task);
    resolved.add(task.caseId);
  }
  return selected;
}

function allowedTask(task) {
  return ["authorized", "safe", "untried"].every((key) => task.match?.[key] === true);
}

function canInvestigate(task, order, writes, facts) {
  if (
    order?.action !== "investigate" ||
    order.file !== task.file ||
    !Array.isArray(order.readFiles) ||
    !order.readFiles.includes(task.file) ||
    !allowedTask(task) ||
    missingFields(task).length
  )
    return false;
  const readSet = [
    ...order.readFiles,
    ...(Array.isArray(task.dependencies) ? task.dependencies : []),
  ];
  return (
    (task.dependsOn ?? []).every((id) => facts.has(id)) &&
    readSet.every(
      (name) =>
        typeof name === "string" &&
        name.trim() &&
        !path.isAbsolute(name) &&
        !name.split(/[\\/]/).includes("..") &&
        !writes.has(path.resolve(name).toLowerCase()),
    )
  );
}

// A batch can contain ordinary edits, evidence checks and escalations. Partition
// only the confirmed steps; no task or order can grant access on its own.
function executable(task, order) {
  if (!order || task.file !== order.file || missingFields(task).length) return false;
  if (!allowedTask(task)) return false;
  if (!["normal", "repair", "implement", "test", "verify"].includes(task.route)) return false;
  const fields =
    task.kind === "verify" && order.action === "verify"
      ? ["file", "grant", "verification"]
      : ["file", "grant", "finding", "evidence", "steps", "verification"];
  return fields.every((key) => typeof order[key] === "string" && order[key].trim().length > 0);
}

function classifyOrders(tasks, byId, blocked, result) {
  const facts = new Set();
  const confirmed = [];
  const edits = [];
  for (const task of tasks) {
    const { caseId, kind } = task;
    const order = byId.get(caseId);
    if (blocked || !executable(task, order)) continue;
    if (kind === "verify") {
      if (
        caseId === "BASE" &&
        task.file === "request.json" &&
        order.action === "preflight" &&
        !task.dependsOn?.length
      ) {
        result.preflight.push(order);
        facts.add(caseId);
      } else if (["verify", "verified", "execute"].includes(order.action)) {
        result.verify.push(caseId);
        if (order.action === "verified") confirmed.push(task);
      }
    } else if (["repair", "implement", "test"].includes(kind) && order.action === "execute") {
      edits.push(task);
    }
  }
  orderReady(confirmed, facts);
  return { facts, edits };
}

// Only a conditional coverage gap can be resolved by an existing test.
// Re-read it at dispatch and delivery. A stale order cannot waive a write.
function resolveCoverage(tasks, orders = []) {
  const groups = Map.groupBy(orders, (order) => order.caseId);
  return tasks.map((task) => {
    if (task.kind !== "test" || task.intent !== "coverage" || missingFields(task).length)
      return task;
    const matches = groups.get(task.caseId);
    const order = matches?.[0];
    if (
      matches?.length !== 1 ||
      order.action !== "verify" ||
      !normalized(order.verification) ||
      !["file", "testName", "fixture", "grant", "assertion"].every(
        (key) => order[key] === task[key],
      )
    )
      return task;
    try {
      const raw = workspaceFile(task.file);
      if (!/\.[cm]?[jt]sx?$/.test(task.file) || hash(raw) !== order.existing?.sha256) return task;
      const snippet = text(order.existing.snippet);
      if (
        snippet !== task.assertion ||
        !/^(?:await\s+)?(?:expect\s*\([\s\S]+\)\s*\.|assert(?:\.\w+)?\s*\()/.test(snippet)
      )
        return task;
      indexTests(task.file, raw.toString("utf8"), { snippet })(task);
      return { ...task, kind: "verify" };
    } catch {
      return task;
    }
  });
}

function applySelectedRoute(task, next) {
  // An old plan cannot downgrade an escalation. An inventory from before
  // dispatch can omit the route for a verification-only task.
  if (
    next === "takeover" ||
    next === "replan" ||
    (task.kind === "verify" && task.route === undefined)
  )
    return { ...task, route: next };
  return task;
}

function split({ tasks, orders, head, round, blocked = false, history = [], request }) {
  text(head);
  assert.ok(Number.isSafeInteger(round) && round > 0 && typeof blocked === "boolean");
  assert.ok(Array.isArray(tasks) && tasks.length && Array.isArray(orders));
  const ids = new Set(tasks.map((t) => text(t.caseId)));
  assert.equal(ids.size, tasks.length, "Duplicate assignment");
  const byId = new Map(orders.map((o) => [text(o.caseId), o]));
  assert.equal(byId.size, orders.length, "Duplicate order");
  for (const id of byId.keys()) assert.ok(ids.has(id), "Unassigned order");
  // Recheck dispatch against the actual plan before giving either agent work.
  const guarded = select(
    tasks.map((task) => {
      const steps = byId.get(task.caseId)?.steps;
      if (!normalized(steps)) return task;
      return task.decision
        ? { ...task, decision: { ...task.decision, steps } }
        : { ...task, steps };
    }),
    history,
    true,
    request,
  );
  const routes = new Map(guarded.nextBatch?.tasks.map((t) => [t.caseId, t.route]));
  const eligible = [];
  for (const task of tasks) {
    const next = routes.get(task.caseId);
    if (next) eligible.push(applySelectedRoute(task, next));
  }
  const result = {
    deferred: guarded.deferred,
    round,
    head,
    ready: false,
    merge: false,
    parallel: false,
    orders: [],
    preflight: [],
    astra: [],
    verify: [],
    research: [],
  };
  const { facts, edits } = classifyOrders(eligible, byId, blocked, result);
  const resolved = new Set(facts);
  for (const task of orderReady(edits, resolved)) {
    const { caseId, file, action, evidence, finding, steps, grant, verification } = byId.get(
      task.caseId,
    );
    result.orders.push({
      caseId,
      file,
      action,
      evidence,
      finding,
      steps,
      grant,
      verification,
      task,
    });
  }
  const writes = new Set(result.orders.map((o) => path.resolve(o.file).toLowerCase()));
  result.ready = result.orders.length > 0;
  for (const task of eligible) {
    const id = task.caseId;
    if (resolved.has(id) || result.verify.includes(id)) continue;
    result.astra.push(id);
    if (result.ready && canInvestigate(task, byId.get(id), writes, facts)) result.research.push(id);
  }
  result.merge = result.ready && result.astra.length > 0;
  result.parallel = result.research.length > 0;
  return result;
}

function checkChange(task, proof) {
  assert.ok(proof, "Missing proof");
  if (task.kind === "test") {
    snapshot(task, proof);
    return;
  }
  assert.ok(["repair", "implement"].includes(task.kind), "Unknown task kind");
  assert.equal(proof.file, task.file);
  assert.match(text(proof.before), /^(?:missing|[a-f0-9]{64})$/);
  assert.equal(proof.after, hash(workspaceFile(task.file)), "Stale change evidence");
  assert.notEqual(proof.before, proof.after, "Assigned file did not change");
}

function checkBatch(tasks, proofs, exitCodes) {
  assert.ok(Array.isArray(tasks) && tasks.length && Array.isArray(proofs));
  const byCase = new Map();
  for (const proof of proofs) {
    const id = text(proof.caseId);
    byCase.set(id, byCase.has(id) ? null : proof);
  }
  const caseIds = tasks.map((task) => text(task.caseId));
  assert.equal(new Set(caseIds).size, tasks.length, "Duplicate assignment");
  const issues = [];
  const provenCaseIds = [];
  for (const task of tasks) {
    if (task.kind === "verify") continue;
    const proof = byCase.get(task.caseId);
    byCase.delete(task.caseId);
    try {
      assert.notEqual(proof, null, "Duplicate proof");
      checkChange(task, proof);
      provenCaseIds.push(task.caseId);
    } catch (error) {
      issues.push({ caseId: task.caseId, reason: error.message });
    }
  }
  for (const caseId of byCase.keys()) issues.push({ caseId, reason: "Unexpected proof" });
  // Readiness routes the initial correction. Acceptance still checks the
  // underlying receipts, version and tests, including verification-only batches.
  const verified = issues.length === 0;
  const staticClear =
    (exitCodes === undefined && tasks.every((task) => task.kind === "verify")) ||
    ["typecheck", "lint", "diff"].every((key) => exitCodes?.[key] === 0);
  return {
    verified,
    caseIds,
    provenCaseIds,
    issues,
    readiness: { proofsComplete: verified, staticClear },
  };
}

// Publish one complete artifact. A previous readiness value, including a
// nested checkBatch report, cannot override the current files or exit codes.
function delivery(tasks, changes) {
  const report = checkBatch(tasks, changes.proofs, changes.exitCodes);
  const { readiness, issues } = report;
  if (!readiness.proofsComplete || !readiness.staticClear) {
    console.error(JSON.stringify({ issues, exitCodes: changes.exitCodes ?? null }));
    process.exitCode = 1;
  }
  // The workflow checks the first test proof before routing a mixed batch.
  const tests = new Set(tasks.filter((task) => task.kind === "test").map((task) => task.caseId));
  const proofs = changes.proofs.toSorted(
    (a, b) => Number(tests.has(b.caseId)) - Number(tests.has(a.caseId)),
  );
  return { ...changes, proofs, readiness };
}

// The shared artifact is a cursor, not an append-only transcript. Audit segments and delegation
// records are written only to a private directory outside the checkout.
const columns = ["entries", "taskHistory", "receipts", "investigations"];
const blankAudit = () => Object.fromEntries(columns.map((k) => [k, []]));
export function auditRoot(directory) {
  const base = realpathSync(tmpdir());
  const root = realpathSync(process.cwd());
  assert.ok(base !== root && !base.startsWith(root + path.sep), "Archive inside checkout");
  if (directory === undefined) return mkdtempSync(path.join(base, "paseo-v5-audit-"));
  assert.ok(
    path.dirname(directory) === base &&
      /^paseo-v5-audit-[a-zA-Z0-9]{6}$/.test(path.basename(directory)),
  );
  assert.equal(realpathSync(directory), directory);
  const info = lstatSync(directory);
  assert.ok(info.isDirectory());
  if (process.getuid) assert.ok(info.uid === process.getuid() && !(info.mode & 0o077));
  return directory;
}
function readSegment(directory, sha256, runId) {
  assert.match(text(sha256), /^[a-f0-9]{64}$/);
  const filename = path.join(directory, sha256 + ".json");
  const info = lstatSync(filename);
  assert.ok(info.isFile() && info.nlink === 1);
  const bytes = readFileSync(filename);
  assert.equal(hash(bytes), sha256, "Archive digest mismatch");
  const record = JSON.parse(bytes.toString("utf8"));
  assert.equal(record.runId, runId, "Wrong archive owner");
  assert.equal(record.root, realpathSync(process.cwd()), "Wrong archive workspace");
  return record;
}
function auditKey(column, row) {
  if (column === "receipts") return text(row.executionId);
  if (column === "taskHistory" && row.outcome !== "audit")
    return JSON.stringify([text(row.runId), row.round, row.pass ?? 1, text(row.caseId)]);
  return hash(JSON.stringify(row));
}
function appendAudit(data, seen, delta) {
  assert.ok(delta && typeof delta === "object" && !Array.isArray(delta));
  const added = blankAudit();
  for (const [k, rows] of Object.entries(delta)) {
    assert.ok(columns.includes(k) && Array.isArray(rows), "Invalid history column");
    for (const row of rows) {
      assert.ok(row && typeof row === "object" && !Array.isArray(row));
      const key = auditKey(k, row);
      if (seen[k].has(key)) {
        assert.deepEqual(seen[k].get(key), row, "Conflicting audit entry");
        continue;
      }
      seen[k].set(key, row);
      added[k].push(row);
      data[k].push(row);
    }
  }
  return added;
}
// Explicit migration only. A summary may add restrictions, never evidence.
// In particular, do not open any path named by carryForward.
function legacyHolds(legacy, previous) {
  const { runId, initial, archive, pending, carryForward: summary, ...rest } = legacy;
  assert.deepEqual(rest, {});
  assert.equal(initial, true);
  assert.equal(archive, null);
  assert.deepEqual(pending, {});
  assert.equal(summary.binding.runId, text(runId));
  assert.equal(summary.binding.root, realpathSync(process.cwd()));
  assert.ok(previous, "Legacy summary requires the original sealed archive");
  assert.equal(summary.chain, previous.sha256);
  if (summary.binding.old !== undefined) {
    assert.equal(path.basename(text(summary.binding.old)), "shared");
    assert.equal(
      path.basename(path.dirname(summary.binding.old)),
      previous.runId,
      "Legacy archive owner mismatch",
    );
  }
  const fields = new Set([
    "binding",
    "chain",
    "unresolved",
    "neverResend",
    "source",
    "segments",
    "cumulativeIds",
    "priorUnique",
    "includedEntry",
    "status",
    ...columns,
  ]);
  assert.ok(
    Object.keys(summary).every((k) => fields.has(k)),
    "Unknown legacy fields",
  );
  for (const key of columns) {
    if (key === "investigations" && (summary[key] === undefined || summary[key] === "待查"))
      continue;
    assert.equal(summary[key], previous.handoff.counts[key], "Legacy counts disagree");
  }
  assert.ok(Array.isArray(summary.unresolved) && Array.isArray(summary.neverResend));
  const holds = new Set([...summary.unresolved, ...summary.neverResend].map(text));
  return {
    entries: Array.from(holds, (caseId) => ({
      caseId,
      status: "unresolved",
      sourceRunId: runId,
      neverResend: summary.neverResend.includes(caseId),
    })),
  };
}

// Preflight is read-only. Pin the last verified cursor without copying the
// ledger into the prompt. The first compact creates an independent archive.
function initialize({ mode, runId, previous, legacy, ...extra }) {
  assert.equal(mode, "initialize");
  assert.deepEqual(Object.keys(extra), [], "Unexpected initialization fields");
  const handoff = { runId: text(runId), initial: true, archive: null };
  if (previous !== null) {
    assert.ok(previous, "Explicit previous cursor or null required");
    handoff.previous = previous;
  }
  if (legacy !== undefined) handoff.pending = legacyHolds(legacy, previous);
  openAudit({ runId, handoff });
  return handoff;
}

function readPrevious(runId, previous) {
  const { runId: owner, sha256, handoff, ...extra } = previous;
  assert.deepEqual(Object.keys(extra), [], "Unknown previous cursor fields");
  assert.notEqual(text(owner), runId, "Cannot resume this run as its own predecessor");
  assert.match(text(sha256), /^[a-f0-9]{64}$/);
  assert.equal(handoff.archive?.sha256, sha256, "Previous archive digest mismatch");
  // Only a sealed archive may be adopted. Never reset counters on a broken link.
  if ("pending" in handoff) assert.deepEqual(handoff.pending, {}, "Unsealed previous history");
  const { data } = openAudit({ runId: owner, handoff });
  // A cancellation can land between ticket creation and archival of the exits.
  // Keep that packet on hold across runs, without stopping unrelated cases.
  const dir = handoff.archive.directory;
  const { prior } = batchCursor(dir, { runId: owner, receipts: data.receipts });
  if (prior) {
    assert.equal(path.dirname(prior.path), dir);
    assert.match(path.basename(prior.path), /^delegate-[a-f0-9]{64}\.json$/);
    const raw = readFileSync(prior.path);
    assert.equal(hash(raw), prior.sha256);
    const packet = JSON.parse(raw);
    assert.equal(packet.runId, owner);
    assert.equal(packet.root, realpathSync(process.cwd()));
    for (const row of packet.execute)
      data.entries.push({
        caseId: text(row.caseId),
        status: "unresolved",
        sourceRunId: owner,
        packet: prior.sha256,
      });
  }
  // Pin the audit frontier on import, never move it when another run resumes.
  // New independent receipts after this point stay reusable on later handoffs.
  const latest = new Map(data.receipts.map((row) => [row.caseId, row.executionId]));
  for (const row of data.entries) {
    if (isHold(row) && !("auditThrough" in row)) {
      row.sourceRunId ??= owner;
      row.auditThrough = latest.get(row.caseId) ?? null;
    }
  }
  return data;
}

function openAudit({ runId, handoff, delta = {} }) {
  assert.equal(handoff.runId, text(runId), "Wrong handoff owner");
  const keys =
    handoff.archive === null
      ? ["runId", "archive", "initial", "pending", "previous"]
      : ["runId", "archive", "counts", "unresolved", "pending"];
  assert.ok(
    Object.keys(handoff).every((key) => keys.includes(key)),
    "Unarchived handoff fields",
  );
  const data = blankAudit();
  const seen = Object.fromEntries(columns.map((k) => [k, new Map()]));
  const chain = [];
  if (handoff.archive === null) {
    assert.equal(handoff.initial, true, "Missing archive");
    if ("previous" in handoff) appendAudit(data, seen, readPrevious(runId, handoff.previous));
  } else {
    const directory = auditRoot(text(handoff.archive.directory));
    let digest = text(handoff.archive.sha256);
    const visited = new Set();
    while (digest !== null) {
      assert.ok(!visited.has(digest), "Archive loop");
      visited.add(digest);
      const segment = readSegment(directory, digest, runId);
      chain.push(segment.delta);
      digest = segment.previous;
    }
    for (const chunk of chain.toReversed()) appendAudit(data, seen, chunk);
    assert.deepEqual(handoff.counts, auditCounts(data), "Incomplete audit");
    assert.deepEqual(handoff.unresolved, unresolvedCases(data), "Inconsistent unresolved list");
  }
  const added = appendAudit(data, seen, handoff.pending ?? {});
  const more = appendAudit(data, seen, delta);
  for (const k of columns) added[k] = added[k].concat(more[k]);
  return { data, added: handoff.archive === null ? data : added };
}
function auditCounts(data) {
  return Object.fromEntries(columns.map((k) => [k, data[k].length]));
}
function compact(input) {
  const { data, added } = openAudit(input);
  const { handoff, runId } = input;
  let archive = handoff.archive;
  if (!archive || columns.some((k) => added[k].length)) {
    const directory = auditRoot(archive?.directory);
    const content = JSON.stringify({
      runId,
      root: realpathSync(process.cwd()),
      previous: archive?.sha256 ?? null,
      delta: added,
    });
    const sha256 = hash(content);
    try {
      writeFileSync(path.join(directory, sha256 + ".json"), content, {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    // A failed or interrupted publication may leave a segment. Reuse it only
    // after verifying its bytes and identity. Never unlink the old cursor.
    assert.deepEqual(readSegment(directory, sha256, runId).delta, added);
    archive = { directory, sha256 };
  }
  return { runId, archive, counts: auditCounts(data), unresolved: unresolvedCases(data) };
}
function isHold(row) {
  return row.status === "unresolved" || row.unresolved === true || row.neverResend === true;
}
function unresolvedCases(data) {
  const unresolved = new Set();
  for (const r of data.receipts) if (r.closed !== true) unresolved.add(text(r.caseId));
  for (const r of data.entries) if (isHold(r)) unresolved.add(text(r.caseId));
  for (const r of data.taskHistory)
    if (r.closed === false && r.outcome !== "audit") unresolved.add(text(r.caseId));
  return [...unresolved];
}
function lookup(input) {
  const { data } = openAudit(input);
  const caseId = text(input.caseId);
  const matches = (r) => r.caseId === caseId;
  const receipts = data.receipts.filter(matches);
  if (input.executionId !== undefined) {
    const receipt = receipts.find((r) => r.executionId === text(input.executionId));
    assert.ok(receipt, "Missing execution for this case");
    return receipt;
  }
  const recent = data.taskHistory.filter((r) => matches(r) && r.outcome !== "audit").slice(-2);
  return {
    ...route(caseId, data.taskHistory),
    attempts: receipts.length,
    unresolved: receipts.filter((r) => r.closed !== true).map((r) => r.executionId),
    latest: receipts.at(-1)?.executionId ?? null,
    recent: recent.map(({ runId, round, pass, outcome, steps }) => ({
      runId,
      round,
      pass,
      outcome,
      steps: normalized(steps).slice(0, 160),
    })),
  };
}
// Load the immutable ledger inside the helper. Never ask an Agent to copy a
// filtered view back into a routing or retry decision.
// Keep long dependency lists out of prompts without losing a single path.
// Only the audit writer stores them. Readers verify ownership and content.
function packTasks(input, tasks, refs = new Map()) {
  const directory = auditRoot(text(input.handoff.archive.directory));
  const runId = text(input.runId);
  return tasks.map((task) => {
    const { dependencies, ...rest } = task;
    if (!Array.isArray(dependencies) || JSON.stringify(dependencies).length < 1024) return task;
    const bytes = JSON.stringify({ runId, root: realpathSync(process.cwd()), dependencies });
    const sha256 = hash(bytes);
    if (!refs.has(sha256)) {
      try {
        writeFileSync(path.join(directory, sha256 + ".json"), bytes, {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      assert.deepEqual(readSegment(directory, sha256, runId).dependencies, dependencies);
      refs.set(sha256, { directory, sha256 });
    }
    return { ...rest, dependencyRef: refs.get(sha256) };
  });
}

function expandInputs(input) {
  if (input.pendingSource !== undefined) {
    assert.equal(input.mode, "expand");
    assert.ok(!input.tasks && !input.pending && !input.task, "Conflicting pending sources");
    const { directory, sha256, count } = input.pendingSource;
    assert.equal(directory, input.handoff.archive.directory);
    const saved = readSegment(auditRoot(directory), sha256, input.runId);
    assert.ok(Array.isArray(saved.pending) && saved.pending.length === count);
    input.tasks = saved.pending;
  }
  const cache = new Map();
  function expand(task) {
    if (!("dependencyRef" in task)) return task;
    const { dependencyRef, ...rest } = task;
    assert.ok(!("dependencies" in rest), "Conflicting dependencies");
    const directory = auditRoot(text(dependencyRef.directory));
    if (input.handoff) assert.equal(directory, input.handoff.archive.directory);
    const sha256 = text(dependencyRef.sha256);
    const key = directory + ":" + sha256;
    if (!cache.has(key)) {
      const { dependencies } = readSegment(directory, sha256, text(input.runId));
      assert.ok(Array.isArray(dependencies) && dependencies.length);
      cache.set(key, dependencies.map(text));
    }
    return { ...rest, dependencies: cache.get(key) };
  }
  if (input.task) input.task = expand(input.task);
  if (input.tasks) input.tasks = input.tasks.map(expand);
  if (input.pending) input.pending = input.pending.map(expand);
  if (
    ["sweep", "preflight", "resume", "delegate"].includes(input.mode) ||
    (input.mode === "reconcile" && input.required !== undefined)
  )
    return alignInventory(input);
  return input;
}

// Resume uses the full, independently checked scope. Never infer permission
// from an old dispatch or from the existence of a passing report.
function resume(input) {
  const { handoff, prior, request, tasks, required, unresolved } = input;
  assert.equal(request?.approved, true, "Current approval required");
  assert.equal(text(prior.runId), handoff.previous?.runId, "Wrong previous inventory");
  const ids = new Set(required.map(text));
  assert.equal(ids.size, required.length);
  function index(rows, expected) {
    const map = new Map(rows.map((t) => [text(t.caseId), t]));
    assert.ok(
      rows.length === expected.size &&
        map.size === expected.size &&
        [...expected].every((id) => map.has(id)),
      "Inconsistent resume inventory",
    );
    return map;
  }
  index(tasks, ids);
  // Require an explicit delta: a missing predecessor cannot masquerade as a
  // fresh case, and new cases inherit no previous grant or receipt.
  const { added = [] } = input;
  assert.ok(Array.isArray(added) && Array.isArray(prior.required));
  const previous = new Set(prior.required.map(text));
  assert.equal(previous.size, prior.required.length, "Duplicate prior ID");
  assert.deepEqual(
    [...prior.required, ...added.map(text)].sort(),
    [...ids].sort(),
    "Prior inventory drift",
  );
  const original = index(prior.tasks, previous);
  index(prior.cases, previous);
  const restored = [];
  const merged = tasks.map((current) => {
    const id = current.caseId;
    const old = original.get(id);
    assert.equal(current.kind, "verify");
    if (!old) return current;
    for (const key of ["kind", "file", "testName", "assertion", "dependsOn"])
      assert.deepEqual(current[key], old[key], "Resume target changed: " + id + " " + key);
    const task = Object.assign({}, current, {
      dependencies: [...new Set([...current.dependencies, ...old.dependencies])],
    });
    if (!unresolved.has(id)) {
      if (allowedTask(old)) return task;
      if (allowsSupplement(request) && isolatedVerification(current)) {
        restored.push(id);
        return task;
      }
    }
    task.match = Object.assign({}, task.match, { safe: false });
    return task;
  });
  return { required, tasks: merged, restored };
}

// match.safe is the verifier's current assessment of an independent, synthetic
// fixture with no shared effects. This view never changes the audit ledger.
function isolatedVerification(task) {
  return (
    task.kind === "verify" &&
    allowedTask(task) &&
    Boolean(normalized(task.environment)) &&
    !missingFields(task).length
  );
}

function verificationView(input, data) {
  const { runId, request, tasks } = input;
  if (!allowsSupplement(request) || !Array.isArray(tasks)) return data;
  const eligible = new Set(tasks.filter(isolatedVerification).map((t) => t.caseId));
  if (!eligible.size) return data;
  const cutoff = new Map();
  const positions = new Map();
  function hold(row, index) {
    if (!eligible.has(row.caseId)) return;
    if ((row.runId ?? row.sourceRunId) === runId || index === undefined) {
      eligible.delete(row.caseId);
      return;
    }
    cutoff.set(row.caseId, Math.max(cutoff.get(row.caseId) ?? -1, index));
  }
  for (const [index, row] of data.receipts.entries()) {
    positions.set(row.executionId, index);
    if (!row.closed) hold(row, index);
  }
  for (const row of data.entries) {
    if (isHold(row)) hold(row, row.auditThrough === null ? -1 : positions.get(row.auditThrough));
  }
  for (const row of data.taskHistory) {
    if (row.outcome !== "audit" && row.closed === false)
      hold(row, positions.get(row.executionId) ?? -1);
  }
  const independent = (row) => eligible.has(row.caseId) && cutoff.has(row.caseId);
  if (!cutoff.size) return data;
  return {
    ...data,
    entries: data.entries.filter((r) => !independent(r) || !isHold(r)),
    receipts: data.receipts.filter((r, i) => !independent(r) || i > cutoff.get(r.caseId)),
    taskHistory: data.taskHistory.filter((r) => !independent(r) || r.runId === runId),
  };
}

function withAudit(input) {
  if (input.handoff === undefined) return input;
  for (const key of ["history", "attempts", "receipts"])
    assert.ok(!(key in input), "Use delta, not a second ledger");
  const { data: ledger } = openAudit(input);
  const data = verificationView(input, ledger);
  input.auditReceipts = ledger.receipts;
  // Never dispatch an operation whose outcome is unknown just because the
  // concise view omitted its details. Receipt reuse has its own audit checks.
  if (
    [
      "recover",
      "resume",
      "preflight",
      "select",
      "split",
      "repair",
      "planBatch",
      "queue",
      "reconcile",
      "sweep",
      "delegate",
      "regression",
    ].includes(input.mode)
  ) {
    const unresolved = new Set(unresolvedCases(data));
    input.unresolved = unresolved;
    const explicitHolds = new Set(data.entries.filter(isHold).map((r) => r.caseId));
    const pending = new Set(data.receipts.filter((r) => r.closed !== true).map((r) => r.caseId));
    const protect = (task) => {
      if (!unresolved.has(task.caseId)) return task;
      // impact() can still match an independently reviewed replacement.
      if (
        task.kind === "verify" &&
        [
          "planBatch",
          "queue",
          "reconcile",
          "sweep",
          "delegate",
          "regression",
          "preflight",
        ].includes(input.mode) &&
        !explicitHolds.has(task.caseId) &&
        pending.has(task.caseId)
      )
        return task;
      return Object.assign({}, task, { match: Object.assign({}, task.match, { safe: false }) });
    };
    input.tasks = input.tasks.map(protect);
    if (input.mode === "sweep" && input.pending !== undefined)
      input.pending = input.pending.map(protect);
  }
  return {
    ...input,
    history: input.mode === "impact" ? data.receipts : data.taskHistory,
    receipts: data.receipts,
    attempts: data.investigations,
  };
}

const commands = new Map(
  Object.entries({
    expand: (input) => ({ tasks: input.tasks }),
    pack: (input) => ({ tasks: packTasks(input, input.tasks) }),
    initialize,
    resume,
    compact,
    lookup,
    focus,
    regression,
    preflight,
    delegate,
    sweep,
    planBatch,
    repair,
    reconcile: reconcileInventory,
    queue: verificationQueue,
    impact: (input) => impact(input.tasks, input.history, input.retired),
    select: (input) => select(input.tasks, input.history, input.report, input.request),
    delivery: (input) => delivery(input.tasks, input.changes),
    route: (input) => route(input.caseId, input.history),
  }),
);

function main() {
  try {
    const raw = JSON.parse(readFileSync(0, "utf8"));
    const input = ["initialize", "compact", "lookup"].includes(raw.mode)
      ? raw
      : withAudit(expandInputs({ ...raw }));
    if (
      versionPolicy(input.request) &&
      ["queue", "sweep", "delegate", "reconcile", "regression", "impact", "preflight"].includes(
        input.mode,
      )
    ) {
      input.tasks = input.tasks.map((task) =>
        task.independent === true &&
        task.analysis === undefined &&
        /\.test\.[cm]?[jt]sx?$/.test(task.file)
          ? { ...task, analysis: "isolated-js" }
          : task,
      );
    }
    if (["split", "delivery", "checkBatch"].includes(input.mode))
      input.tasks = resolveCoverage(input.tasks, input.orders);
    const command = commands.get(input.mode);
    if (command) console.log(JSON.stringify(command(input)));
    else if (input.mode === "recover") {
      const result = recover(input);
      if (input.handoff) result.attempts = result.attempts.slice(input.attempts.length);
      console.log(JSON.stringify(result));
    } else if (input.mode === "split") {
      const result = split(input);
      const refs = new Map(raw.tasks.map((t) => [t.caseId, t.dependencyRef]));
      for (const { caseId, task } of result.orders) {
        if (refs.has(caseId) && refs.get(caseId)) {
          task.dependencyRef = refs.get(caseId);
          delete task.dependencies;
        }
      }
      console.log(JSON.stringify(result));
    } else if (input.mode === "checkBatch") {
      const result = checkBatch(input.tasks, input.proofs, input.exitCodes);
      console.log(JSON.stringify(result));
      if (!result.verified) process.exitCode = 1;
    } else {
      assert.ok(input.mode === "snapshot" || input.mode === "check");
      if (input.mode === "check") assert.ok(input.proof, "Missing proof");
      console.log(
        JSON.stringify(snapshot(input.task, input.mode === "check" && input.proof, input.previous)),
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
if (
  process.argv[1] &&
  process.argv[1] !== "-" &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main();
