// Read one execution from stdin. This validates the browser lifecycle only.
// Host cleanup, version eligibility and the test assertions remain separate checks.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

function check({ registration, exit, events }) {
  const { executionId, version, testName } = registration;
  for (const field of ["runId", "node", "executionId", "version", "root", "testName"]) {
    assert.ok(typeof registration[field] === "string" && registration[field].trim(), field);
    assert.equal(exit[field], registration[field], "Mismatched exit " + field);
  }
  assert.equal(exit.exitCode, 0, "Missing or unsuccessful child exit");
  assert.equal(exit.signal, null, "Child terminated by signal or signal missing");
  assert.ok(Number.isSafeInteger(exit.startedAt) && Number.isSafeInteger(exit.endedAt));
  assert.ok(Array.isArray(events) && events.length > 0, "No context events");
  assert.ok(
    Number.isSafeInteger(registration.contextCount) && registration.contextCount > 0,
    "Missing expected context count",
  );
  const contexts = new Map();
  for (const item of events) {
    assert.equal(item.executionId, executionId, "Wrong execution");
    assert.equal(item.title, testName, "Wrong case");
    assert.equal(item.retry, 0, "Unexpected retry");
    assert.ok(
      Number.isSafeInteger(item.at) && item.at >= exit.startedAt && item.at <= exit.endedAt,
      "Event outside child lifetime",
    );
    assert.ok(typeof item.contextId === "string" && item.contextId.trim(), "Missing context ID");
    assert.ok(typeof item.testId === "string" && item.testId.trim(), "Missing test ID");
    assert.ok(Number.isSafeInteger(item.worker) && item.worker >= 0, "Missing worker");
    assert.equal(item.testId, events[0].testId, "Wrong test");
    assert.equal(item.worker, events[0].worker, "Wrong worker");
    const opened = contexts.get(item.contextId);
    if (item.event === "created") {
      assert.equal(opened, undefined, "Duplicate context");
      contexts.set(item.contextId, item);
    } else {
      assert.equal(item.event, "closed", "Expected completed close");
      assert.ok(opened && item.at >= opened.at, "Missing creation or duplicate close");
      contexts.set(item.contextId, null);
    }
  }
  assert.ok(
    [...contexts.values()].every((item) => item === null),
    "Context not closed",
  );
  assert.equal(contexts.size, registration.contextCount, "Wrong context count");
  return { executionId, version, contextIds: [...contexts.keys()] };
}

try {
  console.log(JSON.stringify(check(JSON.parse(readFileSync(0, "utf8")))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
