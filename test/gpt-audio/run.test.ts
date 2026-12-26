import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { getEventListeners, once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { CodexRunFacts } from "../../src/gpt-audio/codex/audit.ts";
import type { CodexEvent } from "../../src/gpt-audio/codex/events.ts";
import type { CodexCommand } from "../../src/gpt-audio/codex/locate.ts";
import {
  childEnvironment,
  codexExecArguments,
  killProcessTree,
  MAX_LINE_BYTES,
  MAX_TOTAL_BYTES,
  runCodexExec,
  runCodexQuick,
  type CodexExecOptions,
  type CodexExecResult,
} from "../../src/gpt-audio/codex/run.ts";
import {
  prepareFakeCodex,
  type FakeCodexPlan,
  type FakeCodexRecord,
} from "./helpers/fake-codex.ts";

const onWindows = process.platform === "win32";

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

async function assertGone(pid: number): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (isAlive(pid)) {
    assert.ok(performance.now() < deadline, "a process is still running");
    await delay(20);
  }
}

interface FakeRun {
  readonly directory: string;
  readonly command: CodexCommand;
  readonly env: NodeJS.ProcessEnv;
  readRecord(): Promise<FakeCodexRecord>;
  /** Runs the fake with the test's prompt and a time limit it does not reach. */
  exec(overrides?: Partial<CodexExecOptions>): Promise<CodexExecResult>;
  assertNeverStarted(): Promise<void>;
  /** Fails unless the fake and the process that it started are gone soon. */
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
      unparsedLines: 0,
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
  });
});

test("an exit code other than 0 is returned with the events", async () => {
  await withFakeCodex({ lines: EVENT_LINES, exitCode: 3 }, async (fake) => {
    const result = await fake.exec();
    assert.deepEqual(result.exit, { kind: "exited", code: 3 });
    assert.deepEqual(result.events, EVENTS);
  });
});

test("lines without an event are only counted", async () => {
  const [first = "", ...others] = EVENT_LINES;
  const exec = { lines: [first, "not JSON", "", ...others] };
  await withFakeCodex(exec, async (fake) => {
    const result = await fake.exec();
    assert.deepEqual(result.events, EVENTS);
    assert.equal(result.unparsedLines, 1);
    assert.equal(result.damagedLines, 0);
  });
});

test("damaged event lines are counted twice: as unparsed and as damaged", async () => {
  const exec = { lines: ['{"type":"item.comp', "not JSON", ...EVENT_LINES] };
  await withFakeCodex(exec, async (fake) => {
    const result = await fake.exec();
    assert.deepEqual(result.events, EVENTS);
    assert.equal(result.unparsedLines, 2);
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
    assert.equal(result.unparsedLines, 0);
  });

  const cut = { lines: EVENT_LINES, unterminated: '{"type":"turn.fai' };
  await withFakeCodex(cut, async (fake) => {
    const result = await fake.exec();
    assert.deepEqual(result.events, EVENTS);
    assert.equal(result.unparsedLines, 1);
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
    const result = await fake.exec({ timeoutMs: 300 });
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
      unparsedLines: 1,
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
      unparsedLines: 1,
      damagedLines: 1,
    });
    await fake.assertTreeGone();
  });
});

test("a Codex that cannot be started ends the run without an exit code", async () => {
  await withFakeCodex({}, async (fake) => {
    const missing = path.join(fake.directory, "missing", "codex.exe");
    const expected = {
      events: [],
      exit: { kind: "exited", code: null },
      unparsedLines: 0,
      damagedLines: 0,
    };
    const command = { file: missing, prefixArgs: [], viaCmd: false };
    assert.deepEqual(await fake.exec({ command }), expected);

    if (onWindows) {
      // Node throws these two instead of emitting an error event.
      for (const name of ["empty.exe", "codex.cmd"]) {
        const file = path.join(fake.directory, name);
        await writeFile(file, "");
        assert.deepEqual(
          await fake.exec({ command: { ...command, file } }),
          expected,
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

test("killProcessTree kills a process with its children and never throws", async () => {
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
      await killProcessTree(pid);
    } finally {
      child.kill("SIGKILL");
    }
  });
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
      unparsedLines: 0,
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

test("the command processor is the one that ComSpec names, whatever its case", { skip: launcherSkipReason }, async () => {
  await withFakeCodex({ lines: EVENT_LINES }, async (fake) => {
    const command = await placeLauncher(fake);
    const env = Object.fromEntries(
      Object.entries(fake.env).filter(
        ([name]) => name.toUpperCase() !== "COMSPEC",
      ),
    );
    const missing = path.join(fake.directory, "missing.exe");
    const { exit } = await fake.exec({
      command,
      env: { ...env, COMSPEC: missing },
    });
    assert.deepEqual(exit, { kind: "exited", code: null });
    await fake.assertNeverStarted();
  });
});
