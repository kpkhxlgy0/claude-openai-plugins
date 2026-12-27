import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  prepareFakeCodex,
  type FakeCodexPlan,
  type FakeCodexRecord,
} from "./fake-codex.ts";

const PROJECT_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const FAKE_CODEX = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));

/** How soon a killed process has to be gone. */
const GONE_LIMIT_MS = 5_000;
/** Far more than a server needs to answer or to stop. */
const LIMIT_MS = 30_000;

/**
 * Loaded by the server's process before anything else. Windows ends a process that
 * is sent a signal without asking it, so the process has to emit its signals
 * itself. Like a real one, a signal that nothing handles ends the process. Errors
 * that nothing handles have to come from the process itself, too.
 */
const RELAY = `data:text/javascript,${encodeURIComponent(`
  process.on("message", (message) => {
    if (typeof message === "object") {
      const { kind, text } = message;
      const error = new Error(text, { cause: new Error(text) });
      if (kind === "throw") throw error;
      void Promise.reject(error);
      return;
    }
    const name = message;
    const deliver = () => process.emit(name, name) || process.exit(99);
    deliver();
    setImmediate(deliver);
  });
  process.channel.unref();
`)}`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** Fails unless the fake and the process it started are gone soon. */
export async function assertTreeGone({
  pid,
  grandchildPid,
}: FakeCodexRecord): Promise<void> {
  assert.ok(grandchildPid !== null, "the fake started no process");
  const deadline = performance.now() + GONE_LIMIT_MS;
  while (isAlive(pid) || isAlive(grandchildPid)) {
    assert.ok(performance.now() < deadline, "a process is still running");
    await delay(20);
  }
}

/**
 * A program that starts the fake. The paths come from the environment and from
 * its own location, so that any character is allowed in them.
 */
async function placeLauncher(directory: string): Promise<string> {
  await copyFile(FAKE_CODEX, path.join(directory, "fake-codex.mjs"));
  if (process.platform === "win32") {
    const file = path.join(directory, "codex.cmd");
    await writeFile(
      file,
      '@echo off\r\n"%FAKE_CODEX_NODE%" "%~dp0fake-codex.mjs" %*\r\n',
    );
    return file;
  }
  const file = path.join(directory, "codex");
  await writeFile(
    file,
    '#!/bin/sh\nexec "$FAKE_CODEX_NODE" "${0%/*}/fake-codex.mjs" "$@"\n',
  );
  await chmod(file, 0o755);
  return file;
}

export interface ServerEnd {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface ServerProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly workspace: string;
  /** The system's directory for temporary files, as the server sees it. */
  readonly tempRoot: string;
  /** The lines on standard output so far. */
  readonly output: readonly string[];
  /** Everything on standard error so far. */
  readLog(): string;
  /** Resolves with the result; rejects if there is none, for example at the end. */
  request(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  notify(method: string): void;
  /** As if the server had received this signal twice in a row. */
  signal(name: "SIGINT" | "SIGTERM" | "SIGHUP"): void;
  /** As if an error with this text had escaped from the code of the server. */
  crash(kind: "throw" | "reject", text: string): void;
  readRecord(): Promise<FakeCodexRecord>;
  readJournal(): Promise<Array<Record<string, unknown>>>;
  /** Resolves when the server has ended by itself. */
  waitForEnd(): Promise<ServerEnd>;
}

/** Resolves or rejects like `promise`, but does not wait for it forever. */
async function withinLimit<T>(
  promise: Promise<T>,
  message: () => string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message())), LIMIT_MS);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ServerProcessOptions {
  /**
   * Closes the reading end of standard error before the server can have written
   * anything, so that every write to its log fails.
   */
  readonly closeLog?: boolean;
}

/**
 * Starts the real entry point in a process of its own, which knows no other Codex
 * than the fake. The plan must not let a run get to its download, which is real.
 */
export async function withServerProcess(
  exec: NonNullable<FakeCodexPlan["exec"]>,
  settings: NodeJS.ProcessEnv,
  run: (server: ServerProcess) => Promise<void>,
  options: ServerProcessOptions = {},
): Promise<void> {
  const base = await realpath(
    await mkdtemp(path.join(tmpdir(), "gpt-audio-test-")),
  );
  try {
    await runServerProcess(base, exec, settings, run, options);
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 10 });
  }
}

async function runServerProcess(
  base: string,
  exec: NonNullable<FakeCodexPlan["exec"]>,
  settings: NodeJS.ProcessEnv,
  run: (server: ServerProcess) => Promise<void>,
  { closeLog = false }: ServerProcessOptions,
): Promise<void> {
  const workspace = path.join(base, "workspace");
  const data = path.join(base, "data");
  const tempRoot = path.join(base, "temp");
  for (const directory of [workspace, data, tempRoot]) await mkdir(directory);
  const launcher = await placeLauncher(base);
  const fake = await prepareFakeCodex(base, {
    version: { stdout: "codex-cli 0.180.0\n" },
    login: { stderr: "Logged in using ChatGPT\n" },
    exec,
  });

  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--import", RELAY, "src/gpt-audio/index.ts"],
    {
      cwd: PROJECT_ROOT,
      env: {
        SystemRoot: process.env["SystemRoot"],
        ComSpec: process.env["ComSpec"],
        // Given because Windows would fill in the real one.
        PATH: tempRoot,
        TEMP: tempRoot,
        TMP: tempRoot,
        TMPDIR: tempRoot,
        CODEX_API_KEY: "unused",
        FAKE_CODEX_NODE: process.execPath,
        FAKE_CODEX_PLAN: fake.env["FAKE_CODEX_PLAN"],
        GPT_AUDIO_CODEX_PATH: launcher,
        GPT_AUDIO_WORKSPACE_ROOT: workspace,
        GPT_AUDIO_PLUGIN_DATA: data,
        ...settings,
      },
      stdio: ["pipe", "pipe", "pipe", "ipc"],
      windowsHide: true,
    },
  ) as ChildProcessWithoutNullStreams;
  const ended = new Promise<ServerEnd>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  // Tests close these pipes on purpose.
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    stream.on("error", () => undefined);
  }

  let log = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => (log += chunk));
  if (closeLog) child.stderr.destroy();

  const output: string[] = [];
  const waiting = new Map<unknown, (result: Record<string, unknown>) => void>();
  let rest = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      output.push(line);
      try {
        const { id, result } = JSON.parse(line);
        waiting.get(id)?.(result);
      } catch {
        // Tests look for such a line in the output.
      }
    }
  });

  const send = (message: Record<string, unknown>): void => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  let lastId = 0;

  try {
    await run({
      child,
      workspace,
      tempRoot,
      output,
      readLog: () => log,
      request: (method, params = {}) => {
        const id = (lastId += 1);
        const answer = new Promise<Record<string, unknown>>((resolve) => {
          waiting.set(id, resolve);
        });
        const noAnswer = ended.then(() => {
          throw new Error(`The server ended without an answer:\n${log}`);
        });
        send({ id, method, params });
        return withinLimit(
          Promise.race([answer, noAnswer]),
          () => `The server does not answer:\n${log}`,
        );
      },
      notify: (method) => send({ method }),
      signal: (name) => void child.send(name),
      crash: (kind, text) => void child.send({ kind, text }),
      readRecord: fake.readRecord,
      readJournal: async () =>
        (await readFile(path.join(data, "runs.jsonl"), "utf8"))
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      waitForEnd: () =>
        withinLimit(ended, () => `The server is still running:\n${log}`),
    });
  } finally {
    child.kill("SIGKILL");
    await ended;
    const record = await fake.readRecord().catch(() => undefined);
    for (const pid of [record?.pid, record?.grandchildPid]) {
      if (typeof pid === "number" && isAlive(pid)) process.kill(pid, "SIGKILL");
    }
  }
}
