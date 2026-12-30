#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

const IDENTITY_FIELDS = ["runId", "node", "executionId", "version", "root", "testName"];

function usage() {
  console.error(
    "Usage:\n" +
      "  workflow-browser-receipt.mjs run --registration <file> --output <dir> --archive <dir> --log <file> --checker <file> -- <command...>\n" +
      "  workflow-browser-receipt.mjs check --checker <file> --input <file> --log <file>",
  );
  process.exit(2);
}

function parseArgs(argv) {
  const command = argv[0];
  const options = {};
  let index = 1;
  while (index < argv.length) {
    const token = argv[index];
    if (token === "--") {
      index += 1;
      break;
    }
    if (!token.startsWith("--")) usage();
    const key = token.slice(2);
    const value = argv[index + 1];
    if (value === undefined) usage();
    options[key] = value;
    index += 2;
  }
  return { command, options, child: argv.slice(index) };
}

function validateRegistration(registration) {
  for (const field of IDENTITY_FIELDS) {
    if (typeof registration[field] !== "string" || !registration[field].trim()) {
      throw new Error(`Missing registration field: ${field}`);
    }
  }
  if (!Number.isSafeInteger(registration.contextCount) || registration.contextCount < 1) {
    throw new Error("Invalid registration.contextCount");
  }
}

async function walkFiles(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    if (entry.name === "attachments") continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walkFiles(full)));
    else if (
      entry.isFile() &&
      (entry.name === "browser-context-created.json" ||
        entry.name === "browser-context-closed.json")
    ) {
      files.push(full);
    }
  }
  return files.sort();
}

async function collectEvents(outputDirectory, archiveDirectory) {
  const files = await walkFiles(outputDirectory);
  const eventsDirectory = path.join(archiveDirectory, "events");
  await mkdir(eventsDirectory, { recursive: true });
  const parsedEvents = [];
  for (const file of files) {
    parsedEvents.push({ file, event: JSON.parse(await readFile(file, "utf8")) });
  }
  parsedEvents.sort((left, right) => {
    const byTime = left.event.at - right.event.at;
    if (byTime !== 0) return byTime;
    if (left.event.event === right.event.event) return 0;
    return left.event.event === "created" ? -1 : 1;
  });
  const events = [];
  const copied = [];
  for (const [index, item] of parsedEvents.entries()) {
    const copiedPath = path.join(
      eventsDirectory,
      `${String(index).padStart(2, "0")}-${path.basename(item.file)}`,
    );
    await copyFile(item.file, copiedPath);
    copied.push({ original: item.file, archived: copiedPath });
    events.push(item.event);
  }
  return { events, copied };
}

function runChecker(checkerPath, input, logPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [checkerPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", async (exitCode, signal) => {
      const text = Buffer.concat(chunks).toString("utf8");
      await writeFile(logPath, text);
      resolve({ exitCode: exitCode ?? 1, signal, output: text.trim() });
    });
    child.stdin.end(JSON.stringify(input));
  });
}

async function run(options, childCommand) {
  if (childCommand.length === 0) usage();
  const registration = JSON.parse(await readFile(options.registration, "utf8"));
  validateRegistration(registration);
  if (!options.output || !options.archive || !options.log || !options.checker) usage();
  await mkdir(options.archive, { recursive: true });
  const registrationPath = path.join(options.archive, "registration.json");
  await writeFile(registrationPath, `${JSON.stringify(registration, null, 2)}\n`, { flag: "wx" });
  const readBack = JSON.parse(await readFile(registrationPath, "utf8"));
  validateRegistration(readBack);
  for (const field of [...IDENTITY_FIELDS, "contextCount"]) {
    if (readBack[field] !== registration[field]) {
      throw new Error(`Registration read-back mismatch: ${field}`);
    }
  }
  await mkdir(path.dirname(options.log), { recursive: true });
  const log = createWriteStream(options.log, { flags: "wx" });
  const startedAt = Date.now();
  const child = spawn(childCommand[0], childCommand.slice(1), {
    env: {
      ...process.env,
      PASEO_WORKFLOW_EXECUTION_ID: registration.executionId,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  const exit = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (exitCode, signal) => resolve({ exitCode, signal }));
  });
  const endedAt = Date.now();
  await new Promise((resolve) => log.end(resolve));
  const identity = Object.fromEntries(IDENTITY_FIELDS.map((field) => [field, registration[field]]));
  const exitRecord = {
    ...identity,
    contextCount: registration.contextCount,
    exitCode: exit.exitCode,
    signal: exit.signal,
    startedAt,
    endedAt,
  };
  await writeFile(
    path.join(options.archive, "exit.json"),
    `${JSON.stringify(exitRecord, null, 2)}\n`,
    { flag: "wx" },
  );
  const { events, copied } = await collectEvents(options.output, options.archive);
  const checkerInput = { registration, exit: exitRecord, events };
  const inputPath = path.join(options.archive, "checker-input.json");
  await writeFile(inputPath, `${JSON.stringify(checkerInput, null, 2)}\n`);
  const checker = await runChecker(
    options.checker,
    checkerInput,
    path.join(options.archive, "checker.log"),
  );
  await writeFile(path.join(options.archive, "checker.exit"), `${checker.exitCode}\n`);
  const summary = {
    executionId: registration.executionId,
    testName: registration.testName,
    commandExitCode: exit.exitCode,
    commandSignal: exit.signal,
    startedAt,
    endedAt,
    contextCount: events.filter((item) => item.event === "created").length,
    closedCount: events.filter((item) => item.event === "closed").length,
    eventFiles: copied,
    checkerExitCode: checker.exitCode,
    checkerOutput: checker.output,
    registration: registrationPath,
    exit: path.join(options.archive, "exit.json"),
    checkerInput: inputPath,
  };
  await writeFile(
    path.join(options.archive, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    { flag: "wx" },
  );
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (exit.exitCode === 0 && checker.exitCode !== 0) process.exitCode = 2;
  else if (exit.exitCode !== null) process.exitCode = exit.exitCode;
  else process.exitCode = 1;
}

async function check(options) {
  if (!options.checker || !options.input || !options.log) usage();
  const input = JSON.parse(await readFile(options.input, "utf8"));
  await mkdir(path.dirname(options.log), { recursive: true });
  const result = await runChecker(options.checker, input, options.log);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.exitCode;
}

const parsed = parseArgs(process.argv.slice(2));
try {
  if (parsed.command === "run") await run(parsed.options, parsed.child);
  else if (parsed.command === "check") await check(parsed.options);
  else usage();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
