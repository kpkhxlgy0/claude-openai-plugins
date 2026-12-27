import assert from "node:assert/strict";
import childProcess, {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { getEventListeners, once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { CodexRunFacts } from "../../src/gpt-audio/codex/audit.ts";
import type { CodexEvent } from "../../src/gpt-audio/codex/events.ts";
import type { CodexCommand } from "../../src/gpt-audio/codex/locate.ts";
import {
  childEnvironment,
  codexExecArguments,
  END_WAIT_MS,
  killProcessTree,
  MAX_LINE_BYTES,
  MAX_TOTAL_BYTES,
  runCodexExec,
  runCodexQuick,
  type CodexExecOptions,
  type CodexExecResult,
} from "../../src/gpt-audio/codex/run.ts";
import { ERROR_MESSAGES } from "../../src/gpt-audio/errors.ts";
import {
  prepareFakeCodex,
  type FakeCodexPlan,
  type FakeCodexRecord,
} from "./helpers/fake-codex.ts";

const onWindows = process.platform === "win32";
// Some tests replace the exported function, which also changes the import.
const spawnForReal = spawn;

const PROMPT = [
  'Say "hello" & goodbye',
  "%PATH% ^ !PATH! | more > nul",
  "描述：远处的风声",
  "",
].join("\n");

const EVENTS: readonly CodexEvent[] = [
  { type: "thread.started", thread_id: "thread" },
  { type: "item.completed", item: { id: "item_0", type: "agent_message" } },
  { type: "turn.completed" },
];
const EVENT_LINES = EVENTS.map((event) => JSON.stringify(event));

/** Prints the events, then stays alive together with a process of its own. */
const HANGING = {
  lines: EVENT_LINES,
  hangAfterLines: true,
  spawnGrandchild: true,
};

const NOT_STARTED = {
  name: "AppError",
  code: "CODEX_FAILED",
  message: `CODEX_FAILED: ${ERROR_MESSAGES.CODEX_FAILED}`,
};

const CMD_REFUSAL = {
  name: "AppError",
  code: "CONFIG_INVALID",
  message:
    "CONFIG_INVALID: Codex cannot be started through its .cmd launcher from this location; set codex_path to codex.exe",
};

// What a run returns can be audited as it is.
const toRunFacts: (result: CodexExecResult) => CodexRunFacts = (result) => result;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function killIfAlive(pid: unknown): void {
  if (typeof pid === "number" && isAlive(pid)) process.kill(pid, "SIGKILL");
}

async function assertSoon(
  condition: () => boolean,
  message: string,
  limitMs = 5_000,
): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!condition()) {
    assert.ok(performance.now() < deadline, message);
    await delay(20);
  }
}

function assertGone(pid: number): Promise<void> {
  return assertSoon(() => !isAlive(pid), "a process is still running");
}

interface FakeRun {
  readonly directory: string;
  readonly command: CodexCommand;
  readonly env: NodeJS.ProcessEnv;
  readRecord(): Promise<FakeCodexRecord>;
  /** Runs the fake with the test's prompt and a time limit it does not reach. */
  exec(overrides?: Partial<CodexExecOptions>): Promise<CodexExecResult>;
  assertNeverStarted(): Promise<void>;
  /** Fails if the fake is running at this moment: a run waits for its end. */
  assertEnded(): Promise<void>;
  /**
   * Fails unless the fake and the process that it started are gone soon. Not at
   * once: Windows ends a process some time after it was told to, and a run can
   * only wait for the process that it started itself.
   */
  assertTreeGone(): Promise<void>;
}

async function withFakeCodex(
  exec: NonNullable<FakeCodexPlan["exec"]>,
  run: (fake: FakeRun) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "gpt-audio-test-"));
  try {
    const { command, env, readRecord } = await prepareFakeCodex(directory, {
      exec,
    });
    try {
      await run({
        directory,
        command,
        env,
        readRecord,
        exec: (overrides = {}) =>
          runCodexExec({
            command,
            workDir: directory,
            lastMessagePath: path.join(directory, "last-message.txt"),
            prompt: PROMPT,
            timeoutMs: 30_000,
            env,
            ...overrides,
          }),
        assertNeverStarted: () =>
          assert.rejects(readRecord(), { code: "ENOENT" }),
        assertEnded: async () => {
          const { pid } = await readRecord();
          assert.ok(!isAlive(pid), "the run did not wait for the fake to end");
        },
        assertTreeGone: async () => {
          const { pid, grandchildPid } = await readRecord();
          assert.ok(grandchildPid !== null, "the fake started no process");
          await assertGone(pid);
          await assertGone(grandchildPid);
        },
      });
    } catch (error) {
      const record = await readRecord().catch(() => undefined);
      killIfAlive(record?.pid);
      killIfAlive(record?.grandchildPid);
      throw error;
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10 });
  }
}

test("codexExecArguments is the fixed argument list", () => {
  assert.deepEqual(codexExecArguments("W", "L"), [
    "exec",
    "--ephemeral",
    "--skip-git-repo-check",
    "--no-subagents",
    "--sandbox",
    "read-only",
    "--color",
    "never",
    "--json",
    "-c",
    "project_root_markers=[]",
    "-c",
    "project_doc_max_bytes=0",
    "-C",
    "W",
    "-o",
    "L",
    "-",
  ]);
});

test("childEnvironment drops CODEX_API_KEY in any case and changes nothing else", () => {
  const env = { CODEX_API_KEY: "x", codex_api_key: "y", PATH: "p" };
  assert.deepEqual(childEnvironment(env), { PATH: "p" });
  assert.equal(env.CODEX_API_KEY, "x");
});

test("a run sends the prompt on stdin and returns the events in order", async () => {
  const exec = {
    lines: EVENT_LINES,
    lineDelayMs: 5,
    lastMessage: "Done.",
    stderr: "noise on stderr\n".repeat(20_000),
  };
  await withFakeCodex(exec, async (fake) => {
    const seen: CodexEvent[] = [];
    const { signal } = new AbortController();
    const result = await fake.exec({
      signal,
      onEvent: (event) => seen.push(event),
      env: { ...fake.env, CODEX_API_KEY: "x" },
    });

    assert.deepEqual(toRunFacts(result), {
      events: EVENTS,
      exit: { kind: "exited", code: 0 },
      damagedLines: 0,
    });
    assert.deepEqual(seen, EVENTS);
    assert.equal(getEventListeners(signal, "abort").length, 0);

    const record = await fake.readRecord();
    assert.deepEqual(
      record.argv,
      codexExecArguments(
        fake.directory,
        path.join(fake.directory, "last-message.txt"),
      ),
    );
    assert.equal(record.stdin, PROMPT);
    for (const line of PROMPT.split("\n").filter((text) => text !== "")) {
      assert.ok(!record.argv.some((argument) => argument.includes(line)), line);
    }
    assert.equal(record.hadCodexApiKey, false);
    assert.equal(
      await readFile(path.join(fake.directory, "last-message.txt"), "utf8"),
      "Done.",
    );
  });
});

test("an exit code other than 0 is returned with the events", async () => {
  await withFakeCodex({ lines: EVENT_LINES, exitCode: 3 }, async (fake) => {
    const result = await fake.exec();
    assert.deepEqual(result.exit, { kind: "exited", code: 3 });
    assert.deepEqual(result.events, EVENTS);
  });
});

test("lines without an event are left out", async () => {
  const [first = "", ...others] = EVENT_LINES;
  const exec = { lines: [first, "not JSON", "", ...others] };
  await withFakeCodex(exec, async (fake) => {
    const result = await fake.exec();
    assert.deepEqual(result.events, EVENTS);
    assert.equal(result.damagedLines, 0);
  });
});

test("damaged event lines are counted, other lines without an event are not", async () => {
  const exec = { lines: ['{"type":"item.comp', "not JSON", ...EVENT_LINES] };
  await withFakeCodex(exec, async (fake) => {
    const result = await fake.exec();
    assert.deepEqual(result.events, EVENTS);
    assert.equal(result.damagedLines, 1);
  });
});

test("output that ends without a newline is read like a line", async () => {
  const last: CodexEvent = { type: "turn.failed" };
  const whole = { lines: EVENT_LINES, unterminated: JSON.stringify(last) };
  await withFakeCodex(whole, async (fake) => {
    const seen: CodexEvent[] = [];
    const result = await fake.exec({ onEvent: (event) => seen.push(event) });
    assert.deepEqual(result.events, [...EVENTS, last]);
    assert.deepEqual(seen, result.events);
    assert.equal(result.damagedLines, 0);
  });

  const cut = { lines: EVENT_LINES, unterminated: '{"type":"turn.fai' };
  await withFakeCodex(cut, async (fake) => {
    const result = await fake.exec();
    assert.deepEqual(result.events, EVENTS);
    assert.equal(result.damagedLines, 1);
  });
});

test("a long line of multi-byte characters arrives intact", async () => {
  // Three bytes each, so chunk boundaries fall inside characters.
  const event: CodexEvent = { type: "error", message: "声".repeat(200_000) };
  await withFakeCodex({ lines: [JSON.stringify(event)] }, async (fake) => {
    assert.deepEqual((await fake.exec()).events, [event]);
  });
});

test("an onEvent that throws does not disturb the run", async () => {
  await withFakeCodex({ lines: EVENT_LINES }, async (fake) => {
    let calls = 0;
    const result = await fake.exec({
      onEvent: () => {
        calls += 1;
        throw new Error("listener failed");
      },
    });
    assert.equal(calls, EVENTS.length);
    assert.deepEqual(result.events, EVENTS);
    assert.deepEqual(result.exit, { kind: "exited", code: 0 });
  });
});

test("a Codex that exits without reading the prompt is no error", async () => {
  await withFakeCodex({}, async (fake) => {
    const result = await fake.exec({
      command: {
        file: process.execPath,
        prefixArgs: ["-e", "process.exit(3)"],
        viaCmd: false,
      },
      prompt: "x".repeat(8 * 1024 * 1024),
    });
    assert.deepEqual(result.exit, { kind: "exited", code: 3 });
  });
});

test("the time limit stops the whole process tree and keeps the events", async () => {
  await withFakeCodex(HANGING, async (fake) => {
    const result = await fake.exec({ timeoutMs: 1_000 });
    await fake.assertEnded();
    assert.deepEqual(result.exit, { kind: "timeout" });
    assert.deepEqual(result.events, EVENTS);
    await fake.assertTreeGone();
  });
});

test("cancelling stops the whole process tree and rejects with the reason", async () => {
  await withFakeCodex(HANGING, async (fake) => {
    const controller = new AbortController();
    const reason = new Error("stop");
    await assert.rejects(
      fake.exec({
        signal: controller.signal,
        onEvent: () => controller.abort(reason),
      }),
      (error) => error === reason,
    );
    await fake.assertEnded();
    await fake.assertTreeGone();
  });
});

test("a process that Codex leaves behind does not hold up the run", async () => {
  // It inherits stdout, so the output of the run does not end with Codex.
  const script = `
    const left = require("node:child_process").spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60_000)"],
      { stdio: ["ignore", "inherit", "ignore"], detached: true, windowsHide: true },
    );
    left.unref();
    console.log(JSON.stringify({ type: "left", pid: left.pid }));
  `;
  await withFakeCodex({}, async (fake) => {
    let pid: unknown;
    try {
      const result = await fake.exec({
        command: {
          file: process.execPath,
          prefixArgs: ["-e", script],
          viaCmd: false,
        },
        // Reached while the output is still open, after Codex has exited.
        timeoutMs: 2_000,
        onEvent: (event) => {
          pid = event["pid"];
        },
      });
      assert.deepEqual(result.exit, { kind: "exited", code: 0 });
      assert.equal(result.events.length, 1);
      assert.ok(typeof pid === "number" && isAlive(pid));
    } finally {
      killIfAlive(pid);
    }
  });
});

test("a run that is cancelled beforehand starts nothing", async () => {
  await withFakeCodex({ lines: EVENT_LINES }, async (fake) => {
    const reason = new Error("stop");
    await assert.rejects(
      fake.exec({ signal: AbortSignal.abort(reason) }),
      (error) => error === reason,
    );
    await fake.assertNeverStarted();
  });
});

test("the output limits default to 8 MiB a line and 64 MiB in all", () => {
  assert.equal(MAX_LINE_BYTES, 8 * 1024 * 1024);
  assert.equal(MAX_TOTAL_BYTES, 64 * 1024 * 1024);
});

test("a line over the limit stops the whole process tree", async () => {
  const exec = {
    ...HANGING,
    lines: [...EVENT_LINES, JSON.stringify({ type: "x".repeat(2_000) })],
  };
  await withFakeCodex(exec, async (fake) => {
    const result = await fake.exec({
      limits: { maxLineBytes: 1_000, maxTotalBytes: 1_000_000 },
    });
    assert.deepEqual(result, {
      events: EVENTS,
      exit: { kind: "output_limit" },
      damagedLines: 1,
    });
    await fake.assertTreeGone();
  });
});

test("a line as long as the limit is still read", async () => {
  await withFakeCodex({ lines: EVENT_LINES }, async (fake) => {
    const longest = Math.max(...EVENT_LINES.map((line) => line.length));
    const total = EVENT_LINES.join("\n").length + 1;
    const result = await fake.exec({
      limits: { maxLineBytes: longest, maxTotalBytes: total },
    });
    assert.deepEqual(result.exit, { kind: "exited", code: 0 });
    assert.deepEqual(result.events, EVENTS);
  });
});

test("output over the total limit stops the whole process tree", async () => {
  const [event] = EVENTS;
  const [line = ""] = EVENT_LINES;
  const exec = { ...HANGING, lines: Array<string>(200).fill(line) };
  await withFakeCodex(exec, async (fake) => {
    const result = await fake.exec({
      limits: { maxLineBytes: 1_000, maxTotalBytes: 2_000 },
    });
    const whole = Math.floor(2_000 / (line.length + 1));
    assert.deepEqual(result, {
      events: Array(whole).fill(event),
      exit: { kind: "output_limit" },
      damagedLines: 1,
    });
    await fake.assertTreeGone();
  });
});

test("a run rejects when Codex cannot be started", async () => {
  await withFakeCodex({}, async (fake) => {
    const missing = path.join(fake.directory, "missing", "codex.exe");
    const command = { file: missing, prefixArgs: [], viaCmd: false };
    const { signal } = new AbortController();
    await assert.rejects(fake.exec({ command, signal }), NOT_STARTED);
    assert.equal(getEventListeners(signal, "abort").length, 0);

    if (onWindows) {
      // Node throws these two instead of emitting an error event.
      for (const name of ["empty.exe", "codex.cmd"]) {
        const file = path.join(fake.directory, name);
        await writeFile(file, "");
        await assert.rejects(
          fake.exec({ command: { ...command, file } }),
          NOT_STARTED,
          name,
        );
      }
    }
  });
});

test("runCodexQuick returns what a command printed", async () => {
  await withFakeCodex({}, async ({ command, env }) => {
    const result = await runCodexQuick(command, ["unknown"], env, 30_000);
    assert.deepEqual(result, {
      exitCode: 64,
      stdout: "",
      stderr: "fake-codex: unexpected arguments\n",
      timedOut: false,
    });
  });
});

test("runCodexQuick does not run in this process's working directory", async () => {
  const command = {
    file: process.execPath,
    prefixArgs: ["-p", "process.cwd()"],
    viaCmd: false,
  };
  const { stdout } = await runCodexQuick(command, [], process.env, 30_000);
  assert.notEqual(stdout.trim(), "");
  assert.notEqual(stdout.trim(), process.cwd());
});

test("runCodexQuick stops a command at the time limit", async () => {
  const command = {
    file: process.execPath,
    prefixArgs: ["-e", "setTimeout(() => {}, 60_000)"],
    viaCmd: false,
  };
  const result = await runCodexQuick(command, [], process.env, 300);
  assert.deepEqual(result, {
    exitCode: null,
    stdout: "",
    stderr: "",
    timedOut: true,
  });
});

test("killProcessTree kills a process with its children", async () => {
  await withFakeCodex(HANGING, async (fake) => {
    const child = spawn(
      fake.command.file,
      [...fake.command.prefixArgs, "exec"],
      {
        env: fake.env,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        detached: !onWindows,
      },
    );
    try {
      const exited = once(child, "exit");
      child.stdin.end();
      await once(child.stdout, "data");
      const { pid } = child;
      assert.ok(pid !== undefined);
      await killProcessTree(pid);
      await exited;
      await fake.assertTreeGone();
    } finally {
      child.kill("SIGKILL");
    }
  });
});

test("killProcessTree does not throw when there is no such process", async () => {
  // Out of reach of both systems, unlike the pid of a process that has ended.
  await killProcessTree(0x7ffffff0);
});

test("killProcessTree does nothing for a pid that names no single process", async () => {
  const spawned = mock.method(childProcess, "spawn", () => assert.fail());
  const killed = mock.method(process, "kill", () => assert.fail());
  syncBuiltinESMExports();
  try {
    for (const platform of ["win32", "linux"] as const) {
      // Outside Windows, 1 would become -1: every process there is.
      for (const pid of [0, 1, -1, -500, 1.5, Number.NaN, Infinity]) {
        await killProcessTree(pid, platform);
      }
    }
    assert.equal(spawned.mock.callCount(), 0);
    assert.equal(killed.mock.callCount(), 0);
  } finally {
    spawned.mock.restore();
    killed.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a location that cmd.exe could misread is refused before anything starts", async () => {
  await withFakeCodex({ lines: EVENT_LINES }, async (fake) => {
    const { directory } = fake;
    const command = { ...fake.command, viaCmd: true };
    for (const name of [
      "100%",
      "%PATH%",
      'a"b',
      "a\nb",
      "a\rb",
      "a\tb",
      "a\u0000b",
      "a\u0085b",
      "a\\",
    ]) {
      const unsafe = `${directory}${path.sep}${name}`;
      for (const overrides of [
        { command, workDir: unsafe },
        { command, lastMessagePath: unsafe },
        { command: { ...command, file: unsafe } },
        { command: { ...command, prefixArgs: [unsafe] } },
      ]) {
        await assert.rejects(
          fake.exec(overrides),
          CMD_REFUSAL,
          JSON.stringify(name),
        );
      }
    }
    await assert.rejects(
      runCodexQuick(command, ["%PATH%"], fake.env, 30_000),
      CMD_REFUSAL,
    );
    await fake.assertNeverStarted();
  });
});

// cmd.exe reads a batch file in the console code page, so the launcher itself
// must stay ASCII; the paths it is started with need not.
const launcherSkipReason = !onWindows
  ? "only Windows starts Codex through a .cmd launcher"
  : /^[\x20-\x7e]+$/.test(process.execPath) && !process.execPath.includes("%")
    ? false
    : "the path of this Node cannot be written into a .cmd file";

/** Puts a copy of the fake behind a launcher like the one that npm installs. */
async function placeLauncher(fake: FakeRun): Promise<CodexCommand> {
  const directory = path.join(fake.directory, "启动 器 & ^(x) !PATH!");
  await mkdir(directory);
  const [script = ""] = fake.command.prefixArgs;
  await copyFile(script, path.join(directory, "fake-codex.mjs"));
  const file = path.join(directory, "codex.cmd");
  await writeFile(
    file,
    `@echo off\r\n"${process.execPath}" "%~dp0fake-codex.mjs" %*\r\n`,
  );
  return { file, prefixArgs: [], viaCmd: true };
}

test("a .cmd launcher passes the arguments and the prompt on unchanged", { skip: launcherSkipReason }, async () => {
  await withFakeCodex({ lines: EVENT_LINES, exitCode: 3 }, async (fake) => {
    const command = await placeLauncher(fake);
    const workDir = path.join(fake.directory, "工作 & ^(work) !PATH!");
    await mkdir(workDir);
    const lastMessagePath = path.join(workDir, "last & message.txt");
    const result = await fake.exec({ command, workDir, lastMessagePath });
    assert.deepEqual(result, {
      events: EVENTS,
      exit: { kind: "exited", code: 3 },
      damagedLines: 0,
    });
    const record = await fake.readRecord();
    assert.deepEqual(record.argv, codexExecArguments(workDir, lastMessagePath));
    assert.equal(record.stdin, PROMPT);
  });
});

test("the time limit also stops what a .cmd launcher started", { skip: launcherSkipReason }, async () => {
  await withFakeCodex(HANGING, async (fake) => {
    const command = await placeLauncher(fake);
    const result = await fake.exec({ command, timeoutMs: 1_000 });
    assert.deepEqual(result.exit, { kind: "timeout" });
    assert.deepEqual(result.events, EVENTS);
    await fake.assertTreeGone();
  });
});

/** Waits for the file that its first argument names, then runs the rest. */
const HELD_COMMAND = `
  const [gate, file, ...args] = process.argv.slice(1);
  const timer = setInterval(() => {
    if (!require("node:fs").existsSync(gate)) return;
    clearInterval(timer);
    const { status } = require("node:child_process").spawnSync(file, args);
    process.exitCode = status;
  }, 20);
  setTimeout(() => process.exit(99), 60_000).unref();
`;

interface ReplacedTaskkill {
  readonly process: ChildProcess;
  /** The process whose tree it is to kill. */
  readonly rootPid: number;
  /** On the clock of performance.now(). */
  readonly startedAt: number;
}

/**
 * While `run` runs, every taskkill is replaced by this script. It receives
 * `scriptArguments`, followed by the taskkill command and its arguments.
 */
async function withTaskkillReplaced(
  script: string,
  scriptArguments: readonly string[],
  run: (started: readonly ReplacedTaskkill[]) => Promise<void>,
): Promise<void> {
  const started: ReplacedTaskkill[] = [];
  const mocked = mock.method(
    childProcess,
    "spawn",
    (file: string, args: readonly string[], options: SpawnOptions) => {
      if (path.basename(file).toLowerCase() !== "taskkill.exe") {
        return spawnForReal(file, args, options);
      }
      const startedAt = performance.now();
      const replacement = spawnForReal(
        process.execPath,
        ["-e", script, ...scriptArguments, file, ...args],
        options,
      );
      started.push({ process: replacement, rootPid: Number(args[1]), startedAt });
      return replacement;
    },
  );
  syncBuiltinESMExports();
  try {
    await run(started);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
    for (const replacement of started) replacement.process.kill("SIGKILL");
  }
}

const taskkillSkipReason = onWindows
  ? false
  : "only Windows needs a command to kill a process tree";

/** Prints the events, then stays alive alone. */
const HANGING_ALONE = { lines: EVENT_LINES, hangAfterLines: true };

test("a run waits for a stopped process for 5 seconds unless told otherwise", () => {
  // The server allows itself 10 seconds to shut down.
  assert.equal(END_WAIT_MS, 5_000);
});

test("a run does not wait longer than its limit for a kill that does not end", { skip: taskkillSkipReason }, async () => {
  await withFakeCodex(HANGING_ALONE, async (fake) => {
    const neverOpened = path.join(fake.directory, "gate");
    await withTaskkillReplaced(HELD_COMMAND, [neverOpened], async (started) => {
      const endWaitMs = 500;
      const result = await fake.exec({ timeoutMs: 1_000, endWaitMs });
      const returnedAt = performance.now();
      const [taskkill, ...others] = started;
      assert.ok(taskkill !== undefined && others.length === 0);
      assert.deepEqual(result.exit, { kind: "timeout" });
      assert.deepEqual(result.events, EVENTS);

      assert.equal(taskkill.process.exitCode, null, "the kill has ended");
      const waited = returnedAt - taskkill.startedAt;
      // Timers count whole milliseconds, so one may seem to fire early.
      assert.ok(waited >= endWaitMs - 5, `returned after ${waited} ms`);
      assert.ok(waited < END_WAIT_MS - 1_000, `returned after ${waited} ms`);

      const { pid } = await fake.readRecord();
      assert.ok(isAlive(pid), "the root was killed before the kill had ended");
      killIfAlive(pid);
      await assertGone(pid);
    });
  });
});

test("a kill command that fails still leaves no Codex behind", { skip: taskkillSkipReason }, async () => {
  await withFakeCodex(HANGING_ALONE, async (fake) => {
    await withTaskkillReplaced("process.exitCode = 1", [], async (started) => {
      const result = await fake.exec({ timeoutMs: 1_000 });
      await fake.assertEnded();
      const [taskkill, ...others] = started;
      assert.ok(taskkill !== undefined && others.length === 0);
      assert.equal(taskkill.process.exitCode, 1);
      assert.deepEqual(result.exit, { kind: "timeout" });
      assert.deepEqual(result.events, EVENTS);
    });
  });
});

test("without a system directory, no kill command is searched for", { skip: taskkillSkipReason }, async () => {
  await withFakeCodex(HANGING_ALONE, async (fake) => {
    const systemRoot = process.env["SystemRoot"];
    assert.ok(systemRoot !== undefined);
    // Windows does not distinguish the case of these names, so none is left.
    delete process.env["SystemRoot"];
    try {
      await withTaskkillReplaced("process.exitCode = 1", [], async (started) => {
        const result = await fake.exec({ timeoutMs: 1_000 });
        await fake.assertEnded();
        assert.equal(started.length, 0);
        assert.deepEqual(result.exit, { kind: "timeout" });
        assert.deepEqual(result.events, EVENTS);
      });
    } finally {
      process.env["SystemRoot"] = systemRoot;
    }
  });
});

test("a tree kill that takes long goes on after the run has returned", { skip: launcherSkipReason }, async () => {
  await withFakeCodex(HANGING, async (fake) => {
    // Behind a launcher, killing only the root would leave Codex running, and
    // without the root taskkill could not find it any more.
    const command = await placeLauncher(fake);
    const gate = path.join(fake.directory, "gate");
    await withTaskkillReplaced(HELD_COMMAND, [gate], async (started) => {
      const result = await fake.exec({ command, timeoutMs: 1_000 });
      const returnedAt = performance.now();
      const [taskkill, ...others] = started;
      assert.ok(taskkill !== undefined && others.length === 0);

      // The run has returned although the tree kill has not got anywhere yet.
      assert.ok(returnedAt - taskkill.startedAt >= END_WAIT_MS - 5);
      assert.deepEqual(result.exit, { kind: "timeout" });
      assert.deepEqual(result.events, EVENTS);
      assert.ok(isAlive(taskkill.rootPid), "the root was killed on its own");
      // Only what keeps this process from ending is listed here.
      const active = process.getActiveResourcesInfo();
      for (const resource of ["ProcessWrap", "Timeout"]) {
        assert.ok(!active.includes(resource), `${resource} is still active`);
      }

      await writeFile(gate, "");
      await assertSoon(
        () => taskkill.process.exitCode !== null || taskkill.process.killed,
        "taskkill did not end",
        // It is the real one, which is slow on a busy machine.
        30_000,
      );
      assert.equal(taskkill.process.exitCode, 0, "taskkill was cut short");
      await assertGone(taskkill.rootPid);
      await fake.assertTreeGone();
    });
  });
});

test("the command processor is the one that ComSpec names, whatever its case", { skip: launcherSkipReason }, async () => {
  await withFakeCodex({ lines: EVENT_LINES }, async (fake) => {
    const command = await placeLauncher(fake);
    const env = Object.fromEntries(
      Object.entries(fake.env).filter(
        ([name]) => name.toUpperCase() !== "COMSPEC",
      ),
    );
    const missing = path.join(fake.directory, "missing.exe");
    await assert.rejects(
      fake.exec({ command, env: { ...env, COMSPEC: missing } }),
      NOT_STARTED,
    );
    await fake.assertNeverStarted();
  });
});
