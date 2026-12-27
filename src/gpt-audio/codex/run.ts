import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import path from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { AppError, audioError } from "../errors.ts";
import type { CodexExit } from "./audit.ts";
import {
  isDamagedEventLine,
  parseEventLine,
  type CodexEvent,
} from "./events.ts";
import { readSystemVariable, type CodexCommand } from "./locate.ts";

export const MAX_LINE_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

/** Of each stream of a quick command; what comes after it is dropped. */
const MAX_QUICK_OUTPUT_BYTES = 64 * 1024;

/**
 * How long to wait for a killed process to end, and for the output of a process
 * that has ended to do so: a process it left behind may keep the pipe open.
 */
export const END_WAIT_MS = 5_000;

/**
 * How long taskkill may work. It has to look up the whole tree first, which can
 * take a while on a busy machine, and stopping it halfway leaves processes behind.
 */
const TASKKILL_LIMIT_MS = 60_000;

export interface CodexExecOptions {
  readonly command: CodexCommand;
  readonly workDir: string;
  readonly lastMessagePath: string;
  readonly prompt: string;
  readonly timeoutMs: number;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  /** Called for each event as it arrives. What it throws is ignored. */
  readonly onEvent?: (event: CodexEvent) => void;
  /** MAX_LINE_BYTES and MAX_TOTAL_BYTES if not given. */
  readonly limits?: OutputLimits;
  /** END_WAIT_MS if not given. */
  readonly endWaitMs?: number;
}

interface OutputLimits {
  readonly maxLineBytes: number;
  readonly maxTotalBytes: number;
}

export interface CodexExecResult {
  readonly events: CodexEvent[];
  /** Code null: a signal ended Codex. */
  readonly exit: CodexExit;
  /** The lines that isDamagedEventLine recognized. */
  readonly damagedLines: number;
}

export interface QuickResult {
  /** Null when the command could not be started or did not end by itself. */
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/**
 * According to its documentation, Codex otherwise follows the AGENTS.md files from
 * the nearest parent directory that is a repository down to its working directory.
 * These could be anyone's instructions.
 */
const IGNORE_PROJECT_DOCS = [
  "-c",
  "project_root_markers=[]",
  "-c",
  "project_doc_max_bytes=0",
] as const;

export function codexExecArguments(
  workDir: string,
  lastMessagePath: string,
): string[] {
  return [
    "exec",
    "--ephemeral",
    "--skip-git-repo-check",
    "--no-subagents",
    "--sandbox",
    "read-only",
    "--color",
    "never",
    "--json",
    ...IGNORE_PROJECT_DOCS,
    "-C",
    workDir,
    "-o",
    lastMessagePath,
    "-",
  ];
}

/**
 * A copy without CODEX_API_KEY, so that Codex uses the login that
 * `codex login status` reports.
 */
export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => name.toUpperCase() !== "CODEX_API_KEY",
    ),
  );
}

/**
 * Within double quotes, cmd.exe still expands %NAME%, and a quote or a line break
 * would end the quoted text. A backslash at the end would escape the closing
 * quote for the program that finally reads the arguments.
 */
const UNSAFE_FOR_CMD = /["%\p{Cc}]|\\$/u;

interface SpawnCall {
  readonly file: string;
  readonly args: readonly string[];
  /** Whether `args` are already quoted. */
  readonly verbatim: boolean;
}

function toSpawnCall(
  command: CodexCommand,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): SpawnCall {
  const codexArgs = [...command.prefixArgs, ...args];
  if (!command.viaCmd) {
    return { file: command.file, args: codexArgs, verbatim: false };
  }
  const words = [command.file, ...codexArgs];
  if (words.some((word) => UNSAFE_FOR_CMD.test(word))) {
    throw new AppError(
      "CONFIG_INVALID",
      "Codex cannot be started through its .cmd launcher from this location; set codex_path to codex.exe",
    );
  }
  const line = words.map((word) => `"${word}"`).join(" ");
  return {
    file: readSystemVariable(env, "ComSpec") ?? "cmd.exe",
    // No AutoRun commands, no !NAME! expansion, and only the outermost pair of
    // quotes removed from the line.
    args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
    verbatim: true,
  };
}

/** Undefined when the process could not be started. */
function startCodex(
  command: CodexCommand,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams | undefined {
  const call = toSpawnCall(command, args, env);
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(call.file, call.args, {
      cwd,
      env: childEnvironment(env),
      windowsHide: true,
      windowsVerbatimArguments: call.verbatim,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, which startTreeKill relies on.
      detached: process.platform !== "win32",
    });
  } catch {
    // Some failures to start are thrown, the others are emitted as errors.
    return undefined;
  }
  const ignoreError = (): void => undefined;
  child.on("error", ignoreError);
  if (child.pid === undefined) return undefined;
  // Codex may exit before it has read its input; that is not an error here.
  child.stdin.on("error", ignoreError);
  child.stdout.on("error", ignoreError);
  child.stderr.on("error", ignoreError);
  return child;
}

interface TreeKill {
  /** Resolves when the kill has ended, or has run into its limit. */
  readonly done: Promise<void>;
  /** Lets this process end even if the kill is still at work. */
  release(): void;
}

const FINISHED_KILL: TreeKill = {
  done: Promise.resolve(),
  release: () => undefined,
};

function startTreeKill(pid: number, platform: NodeJS.Platform): TreeKill {
  // To process.kill, 0 and -1 mean this process's own group and every process.
  if (!Number.isSafeInteger(pid) || pid <= 1) return FINISHED_KILL;
  if (platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone, or not a group.
    }
    return FINISHED_KILL;
  }
  const systemRoot = readSystemVariable(process.env, "SystemRoot");
  // Windows looks for a bare name in the working directory first, which is the
  // user's project.
  if (systemRoot === undefined) return FINISHED_KILL;
  const taskkill = path.join(systemRoot, "System32", "taskkill.exe");
  let killer: ChildProcess;
  try {
    killer = spawn(taskkill, ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      shell: false,
      stdio: "ignore",
    });
  } catch {
    return FINISHED_KILL;
  }
  const done = new Promise<void>((resolve) => {
    const limit = setTimeout(() => {
      killer.kill("SIGKILL");
      resolve();
    }, TASKKILL_LIMIT_MS);
    limit.unref();
    const finish = (): void => {
      clearTimeout(limit);
      resolve();
    };
    killer.on("error", finish);
    killer.on("close", finish);
  });
  return { done, release: () => killer.unref() };
}

/**
 * Kills a process and everything it started, as far as the system can tell. The
 * process must still be running, and outside Windows it must lead a process
 * group. Never throws: a process may end before it is killed.
 */
export async function killProcessTree(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  await startTreeKill(pid, platform).done;
}

function isRunning(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/** Resolves with the exit code once the process and its output have ended. */
function waitForEnd(
  child: ChildProcessWithoutNullStreams,
  endWaitMs: number,
): Promise<number | null> {
  return new Promise((resolve) => {
    let outputWait: NodeJS.Timeout | undefined;
    child.once("exit", (code) => {
      outputWait = setTimeout(resolve, endWaitMs, code);
    });
    child.once("close", (code) => {
      clearTimeout(outputWait);
      resolve(code);
    });
  });
}

/**
 * Kills the process tree and waits for its end, but not longer than `endWaitMs`.
 * A kill that takes longer goes on by itself.
 */
async function stopTree(
  child: ChildProcessWithoutNullStreams,
  ended: Promise<unknown>,
  endWaitMs: number,
): Promise<void> {
  const treeKill =
    // After its exit, the pid may already belong to another process.
    child.pid !== undefined && isRunning(child)
      ? startTreeKill(child.pid, process.platform)
      : FINISHED_KILL;
  const stopped = (async () => {
    await treeKill.done;
    // The last resort, and never earlier: once the root is gone, taskkill cannot
    // find what the root started. Does nothing to a process that has ended.
    child.kill("SIGKILL");
    await ended;
  })();
  await Promise.race([stopped, delay(endWaitMs, undefined, { ref: false })]);
  treeKill.release();
}

type EarlyStop = { readonly kind: "aborted" } | { readonly kind: "output_limit" };

/**
 * Waits until the process ends, its time is up or `earlyStop` resolves. In the
 * last two cases it returns after stopTree. Nothing more is read from the process
 * afterwards. Must be called in the same tick as startCodex.
 */
async function supervise(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
  earlyStop?: Promise<EarlyStop>,
  endWaitMs: number = END_WAIT_MS,
): Promise<CodexExit | EarlyStop> {
  const ended = waitForEnd(child, endWaitMs);
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<CodexExit>((resolve) => {
    timer = setTimeout(() => {
      // A process that has ended by itself is only waiting for its output.
      if (isRunning(child)) resolve({ kind: "timeout" });
    }, timeoutMs);
  });
  const ending = await Promise.race([
    ended.then((code): CodexExit => ({ kind: "exited", code })),
    timeUp,
    ...(earlyStop === undefined ? [] : [earlyStop]),
  ]);
  clearTimeout(timer);
  if (ending.kind !== "exited") await stopTree(child, ended, endWaitMs);

  // Lets go of a process or a pipe that outlived all of the above.
  child.stdin.destroy();
  child.stdout.destroy();
  child.stderr.destroy();
  child.unref();
  return ending;
}

/** Splits the event stream into lines and keeps the events. */
class EventReader {
  readonly events: CodexEvent[] = [];
  damagedLines = 0;
  readonly #limits: OutputLimits;
  readonly #onEvent: ((event: CodexEvent) => void) | undefined;
  #line: Buffer[] = [];
  #lineBytes = 0;
  #totalBytes = 0;
  #overLimit = false;

  constructor(
    limits: OutputLimits,
    onEvent: ((event: CodexEvent) => void) | undefined,
  ) {
    this.#limits = limits;
    this.#onEvent = onEvent;
  }

  /**
   * False once the output has exceeded a limit. It is cut at the limit, so what
   * is kept does not depend on how the output was split into chunks.
   */
  push(chunk: Buffer): boolean {
    if (this.#overLimit) return false;
    const room = this.#limits.maxTotalBytes - this.#totalBytes;
    this.#totalBytes += chunk.length;
    let rest = chunk.subarray(0, room);
    for (;;) {
      const newline = rest.indexOf("\n");
      const piece = newline < 0 ? rest : rest.subarray(0, newline);
      const lineRoom = this.#limits.maxLineBytes - this.#lineBytes;
      this.#line.push(piece.subarray(0, lineRoom));
      if (piece.length > lineRoom) {
        this.#overLimit = true;
        return false;
      }
      this.#lineBytes += piece.length;
      if (newline < 0) break;
      this.endLine();
      rest = rest.subarray(newline + 1);
    }
    this.#overLimit = chunk.length > room;
    return !this.#overLimit;
  }

  /** Reads what has arrived since the last newline as a line of its own. */
  endLine(): void {
    // Decoded as a whole, so no character is cut at the edge of a chunk.
    const line = Buffer.concat(this.#line).toString("utf8");
    this.#line = [];
    this.#lineBytes = 0;
    if (line.trim() === "") return;
    const event = parseEventLine(line);
    if (event === undefined) {
      if (isDamagedEventLine(line)) this.damagedLines += 1;
      return;
    }
    this.events.push(event);
    try {
      this.#onEvent?.(event);
    } catch {
      // A failing listener must not cost the run its events.
    }
  }
}

/**
 * Runs `codex exec` once and returns what it reported, however the run ended.
 * Rejects with the signal's reason when cancelled, and with an AppError only when
 * Codex was not started. A run that is stopped returns once the kill command, the
 * root process and the output of the root have ended, or after `endWaitMs` while
 * the kill goes on. What the root started may take a little longer to end.
 */
export async function runCodexExec(
  options: CodexExecOptions,
): Promise<CodexExecResult> {
  const { command, workDir, lastMessagePath, signal } = options;
  signal?.throwIfAborted();

  const reader = new EventReader(
    options.limits ?? {
      maxLineBytes: MAX_LINE_BYTES,
      maxTotalBytes: MAX_TOTAL_BYTES,
    },
    options.onEvent,
  );
  const toResult = (exit: CodexExit): CodexExecResult => ({
    events: reader.events,
    exit,
    damagedLines: reader.damagedLines,
  });

  const child = startCodex(
    command,
    codexExecArguments(workDir, lastMessagePath),
    workDir,
    options.env,
  );
  if (child === undefined) throw audioError("CODEX_FAILED");

  let onAbort = (): void => undefined;
  const earlyStop = new Promise<EarlyStop>((resolve) => {
    onAbort = () => resolve({ kind: "aborted" });
    child.stdout.on("data", (chunk: Buffer) => {
      if (!reader.push(chunk)) resolve({ kind: "output_limit" });
    });
  });
  signal?.addEventListener("abort", onAbort, { once: true });
  child.stderr.resume();
  child.stdin.end(options.prompt);

  const ending = await supervise(
    child,
    options.timeoutMs,
    earlyStop,
    options.endWaitMs,
  );
  signal?.removeEventListener("abort", onAbort);
  reader.endLine();
  if (ending.kind === "aborted") throw signal?.reason;
  return toResult(ending);
}

function collectText(stream: Readable): () => string {
  const chunks: Buffer[] = [];
  let bytes = 0;
  stream.on("data", (chunk: Buffer) => {
    if (bytes >= MAX_QUICK_OUTPUT_BYTES) return;
    chunks.push(chunk);
    bytes += chunk.length;
  });
  return () => Buffer.concat(chunks).toString("utf8");
}

/**
 * Runs a Codex command that only prints something. Its output may hold part of a
 * key: callers must not pass it on.
 */
export async function runCodexQuick(
  command: CodexCommand,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<QuickResult> {
  // Not this process's working directory, which may be a project: cmd.exe looks
  // there first for the programs that a launcher names.
  const child = startCodex(command, args, path.dirname(command.file), env);
  if (child === undefined) {
    return { exitCode: null, stdout: "", stderr: "", timedOut: false };
  }
  const stdout = collectText(child.stdout);
  const stderr = collectText(child.stderr);
  child.stdin.end();
  const ending = await supervise(child, timeoutMs);
  return {
    exitCode: ending.kind === "exited" ? ending.code : null,
    stdout: stdout(),
    stderr: stderr(),
    timedOut: ending.kind === "timeout",
  };
}
