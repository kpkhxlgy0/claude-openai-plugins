// Stands in for the Codex CLI: plays the plan in the JSON file that the
// environment variable FAKE_CODEX_PLAN names. fake-codex.ts describes the plan.
import { spawn } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

// Nothing started here outlives a failed test by more than this.
const MAX_LIFE_MS = 60_000;

const argv = process.argv.slice(2);
const plan = JSON.parse(readFileSync(process.env.FAKE_CODEX_PLAN, "utf8"));

async function playProbe({
  stdout = "",
  stderr = "",
  exitCode = 0,
  hangMs = 0,
} = {}) {
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  if (hangMs > 0) await delay(Math.min(hangMs, MAX_LIFE_MS));
  process.exitCode = exitCode;
}

function startGrandchild() {
  const grandchild = spawn(
    process.execPath,
    ["-e", `setTimeout(() => {}, ${MAX_LIFE_MS})`],
    {
      // An inherited stdout would keep the pipe to the test open.
      stdio: "ignore",
      windowsHide: true,
      // On Windows, Node's children die with it unless they are detached, and
      // then killing this process alone would look like killing the whole tree.
      // Elsewhere, detaching would take the grandchild out of the process group.
      detached: process.platform === "win32",
    },
  );
  grandchild.unref();
  return grandchild.pid;
}

function writeRecord(record) {
  if (plan.recordTo === undefined) return;
  // Renamed into place, so that a reader never sees half a record.
  const partial = `${plan.recordTo}.partial`;
  writeFileSync(partial, JSON.stringify(record));
  renameSync(partial, plan.recordTo);
}

async function playExec({
  lines = [],
  lineDelayMs = 0,
  unterminated = "",
  exitCode = 0,
  hangAfterLines = false,
  spawnGrandchild = false,
  lastMessage,
  stderr = "",
} = {}) {
  const stdin = await text(process.stdin);
  writeRecord({
    argv,
    stdin,
    hadCodexApiKey: Object.keys(process.env).some(
      (name) => name.toUpperCase() === "CODEX_API_KEY",
    ),
    pid: process.pid,
    grandchildPid: spawnGrandchild ? startGrandchild() : null,
  });

  process.stderr.write(stderr);
  for (const [index, line] of lines.entries()) {
    if (index > 0 && lineDelayMs > 0) await delay(lineDelayMs);
    process.stdout.write(`${line}\n`);
  }
  process.stdout.write(unterminated);
  if (lastMessage !== undefined) {
    writeFileSync(argv[argv.indexOf("-o") + 1], lastMessage);
  }
  if (hangAfterLines) await delay(MAX_LIFE_MS);
  process.exitCode = exitCode;
}

if (argv[0] === "--version") {
  await playProbe(plan.version);
} else if (argv[0] === "login" && argv[1] === "status") {
  await playProbe(plan.login);
} else if (argv[0] === "exec") {
  await playExec(plan.exec);
} else {
  process.stderr.write("fake-codex: unexpected arguments\n");
  process.exitCode = 64;
}
