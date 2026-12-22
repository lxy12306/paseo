import { readFileSync, realpathSync } from "node:fs";

// Check the runner's case-level results, including parameterized siblings that
// Vitest still lists as skipped when a name filter selects only part of a group.
const groups = [
  "legacy staged removal stays actionable",
  "legacy manual removal binds",
  "resumes a staged edit removal",
  "cleanup preserves staged files",
  "restoring a running end uses",
  "end cleanup failure is visible",
];
const argument = process.argv[2];
if (argument === "--filter") {
  console.log(groups.join("|"));
} else {
  if (!argument) throw new Error("Expected a Vitest JSON report or --filter");
  const report = JSON.parse(readFileSync(argument, "utf8"));
  const file = realpathSync("plugins/agent-orchestration/server/workflow.test.ts");
  const suites = report.testResults.filter((suite) => realpathSync(suite.name) === file);
  if (suites.length !== 1)
    throw new Error("Expected one workflow.test.ts result from this checkout");
  const cases = suites[0].assertionResults.filter((test) =>
    groups.some((group) => test.title.startsWith(group)),
  );
  const missing = groups.filter((group) => !cases.some((test) => test.title.startsWith(group)));
  for (const kind of ["absent", "empty", "mismatch", "zero-birthtime mismatch"]) {
    const title = `legacy staged removal stays actionable with ${kind} journal`;
    if (!cases.some((test) => test.title === title)) missing.push(title);
  }
  for (const phase of ["staged", "pending"]) {
    const title = `legacy staged removal stays actionable when a later ${phase} target has a mismatched identity`;
    if (!cases.some((test) => test.title === title)) missing.push(title);
  }
  const incomplete = cases.filter((test) => test.status !== "passed").map((test) => test.title);
  const passed =
    report.success === true &&
    suites[0].status === "passed" &&
    !missing.length &&
    !incomplete.length;
  console.log(JSON.stringify({ passed, matched: cases.length, missing, incomplete }));
  if (!passed) process.exitCode = 1;
}
