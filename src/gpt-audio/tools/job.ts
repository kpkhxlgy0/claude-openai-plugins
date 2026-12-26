import { lstat, mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PublishedFile } from "../../shared/files/atomic-publish.ts";
import type { ResolvedOutputPath } from "../../shared/files/workspace-paths.ts";
import {
  snapshotGeneration,
  type AuditReport,
  type CodexRunFacts,
  type ExpectedGeneration,
  type GenerationSnapshot,
} from "../codex/audit.ts";
import { readSoundCall, type CodexEvent } from "../codex/events.ts";
import type { CodexCommand } from "../codex/locate.ts";
import type { CodexExecResult } from "../codex/run.ts";
import {
  AppError,
  audioError,
  ERROR_MESSAGES,
  toErrorResult,
  type ErrorCode,
} from "../errors.ts";
import {
  assertWavOutput,
  inspectAudio,
  makeDefaultOutputPath,
  type InspectedAudio,
} from "../files/audio-output.ts";
import type { RunEnd, RunStart, RunTool } from "../runs/journal.ts";
import {
  buildFailureOutput,
  buildSuccessOutput,
  type AudioToolOutput,
} from "./result.ts";
import type { JobEvent, ToolCall, ToolContext } from "./types.ts";

const MAX_LAST_MESSAGE_BYTES = 64 * 1024;

export interface JobPlan {
  readonly tool: RunTool;
  readonly prompt: string;
  readonly journalStart: RunStart;
  /** What Codex is asked to generate; generate_audio only. */
  readonly expectedGeneration?: ExpectedGeneration;
  /** The task whose result is fetched; fetch_audio_result only. */
  readonly fetchTaskId?: string;
  readonly audit: (facts: CodexRunFacts) => AuditReport;
  readonly requestedSeconds: number;
  readonly seed: number;
  /** A new file in the default directory if not given. */
  readonly outputPath?: string;
  readonly workspaceRoot?: string;
}

type ProgressMessage =
  | "Starting Codex"
  | "Still waiting for Codex"
  | "Sound generation requested"
  | "Sound generation finished"
  | "Downloading audio"
  | "Saving audio";

/**
 * What is known about the generation. Every result and every record takes it from
 * the same place, because a paid sound can only be fetched if they agree.
 */
type Knowledge = Pick<
  AuditReport,
  "generationCalls" | "taskId" | "recoverable"
>;

interface Delivery {
  readonly published: PublishedFile<InspectedAudio>;
  readonly taskId: string;
  readonly generationCalls: number;
}

function isAudioErrorCode(
  code: ErrorCode,
): code is keyof typeof ERROR_MESSAGES {
  return Object.hasOwn(ERROR_MESSAGES, code);
}

/** Runs a callback that only informs: its errors must not cost a paid run. */
function notify(callback: () => void): void {
  try {
    callback();
  } catch {
    // Nothing depends on it.
  }
}

/**
 * Refuses a file where the path needs a directory. On Windows, resolveOutput takes
 * such a path for one that does not exist yet, and only publishing would fail:
 * after the generation has been paid for.
 */
async function assertParentIsUsable({
  root,
  parentPath,
}: ResolvedOutputPath): Promise<void> {
  let directory = root.canonicalPath;
  const segments = path.relative(root.canonicalPath, parentPath).split(path.sep);
  for (const segment of segments) {
    directory = path.join(directory, segment);
    const state = await lstat(directory).then(
      (stats) => (stats.isDirectory() ? "directory" : "unusable"),
      (error: NodeJS.ErrnoException) =>
        error.code === "ENOENT" ? "missing" : "unusable",
    );
    // Publishing creates what is missing.
    if (state === "missing") return;
    if (state === "unusable") {
      throw new AppError(
        "PATH_OUTSIDE_WORKSPACE",
        "Output parent contains an unsafe path component",
      );
    }
  }
}

/** The beginning of the file; null if it cannot be read. */
async function readLastMessage(file: string): Promise<string | null> {
  try {
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(MAX_LAST_MESSAGE_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.toString("utf8", 0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** False if it is still there: a killed process may hold on to it for a while. */
async function removeDirectory(directory: string): Promise<boolean> {
  try {
    await rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
    return true;
  } catch {
    return false;
  }
}

/** One tool call, from the checks before Codex starts to the published file. */
class Job {
  readonly #plan: JobPlan;
  readonly #context: ToolContext;
  readonly #call: ToolCall;
  readonly #outputPath: string;
  #known: Knowledge;
  /** Only of a run that failed. */
  #codexMessage: string | null = null;

  constructor(plan: JobPlan, context: ToolContext, call: ToolCall) {
    this.#plan = plan;
    this.#context = context;
    this.#call = call;
    this.#outputPath =
      plan.outputPath ??
      makeDefaultOutputPath(context.now(), context.randomBytes);
    this.#known = {
      generationCalls: 0,
      taskId: plan.fetchTaskId ?? null,
      recoverable: plan.fetchTaskId !== undefined,
    };
  }

  async run(): Promise<AudioToolOutput> {
    const { gate, journal } = this.#context;
    const { signal } = this.#call;
    try {
      await this.#resolveOutput();
      await journal.assertWritable();
      return await gate.runExclusive(() => this.#takeTurn(), signal);
    } catch (error) {
      signal?.throwIfAborted();
      return buildFailureOutput({
        error,
        ...this.#known,
        codexMessage: this.#codexMessage,
      });
    }
  }

  #progress(message: ProgressMessage): void {
    notify(() => this.#call.progress?.(message));
  }

  #observe(event: JobEvent): void {
    notify(() => this.#context.observe?.(event));
  }

  /** The target, as long as nothing is there and a file could be. */
  async #resolveOutput(): Promise<ResolvedOutputPath> {
    const output = await this.#context.paths.resolveOutput(
      this.#outputPath,
      this.#plan.workspaceRoot,
    );
    assertWavOutput(output);
    await assertParentIsUsable(output);
    return output;
  }

  /** What only one job at a time may do. */
  async #takeTurn(): Promise<AudioToolOutput> {
    const { codex, makeTempDir } = this.#context;
    // Once more: this job may have waited for a long time.
    const output = await this.#resolveOutput();
    const command = await codex.locate();
    const { version, loginMethod } = await codex.inspect(command);
    if (loginMethod !== "chatgpt") throw audioError("CODEX_LOGIN_REQUIRED");
    // From here on, a cancelled call would leave a record.
    this.#call.signal?.throwIfAborted();

    const directory = await makeTempDir();
    let delivery: Delivery;
    try {
      delivery = await this.#runOnRecord(command, directory, output);
    } catch (error) {
      await removeDirectory(directory);
      throw error;
    }
    const { published, taskId, generationCalls } = delivery;
    const removed = await removeDirectory(directory);
    return buildSuccessOutput({
      // The publisher may have given the same warning; once is enough.
      published: removed
        ? published
        : { ...published, warnings: ["TEMP_CLEANUP_PENDING"] },
      requestedSeconds: this.#plan.requestedSeconds,
      seed: this.#plan.seed,
      taskId,
      generationCalls,
      codexVersion: version,
    });
  }

  /** Puts the start and the end of the run on record, however it ends. */
  async #runOnRecord(
    command: CodexCommand,
    directory: string,
    output: ResolvedOutputPath,
  ): Promise<Delivery> {
    const { journal } = this.#context;
    const workDir = path.join(directory, "work");
    const lastMessagePath = path.join(directory, "last-message.txt");
    await mkdir(workDir);
    const runId = await journal.start(this.#plan.journalStart);
    const recordEnd = async (
      info: Omit<RunEnd, keyof Knowledge>,
    ): Promise<void> => {
      try {
        await journal.end(runId, { ...this.#known, ...info });
      } catch {
        // The run ended the way it did, on record or not.
      }
    };

    let delivery: Delivery;
    try {
      const result = await this.#runCodex(runId, {
        command,
        workDir,
        lastMessagePath,
      });
      delivery = await this.#deliver(result, output);
    } catch (error) {
      await recordEnd({
        outcome: this.#call.signal?.aborted
          ? "cancelled"
          : toErrorResult(error).code,
        published: false,
      });
      this.#codexMessage = await readLastMessage(lastMessagePath);
      throw error;
    }
    const { sizeBytes, info } = delivery.published;
    await recordEnd({
      outcome: "ok",
      published: true,
      sizeBytes,
      sha256: info.sha256,
    });
    return delivery;
  }

  /** Runs Codex once and keeps track of the generation while it does. */
  async #runCodex(
    runId: string,
    files: {
      readonly command: CodexCommand;
      readonly workDir: string;
      readonly lastMessagePath: string;
    },
  ): Promise<CodexExecResult> {
    const { codex, codexTimeoutMs, heartbeatMs, journal } = this.#context;
    const { prompt } = this.#plan;
    const { signal } = this.#call;

    const writes: Promise<void>[] = [];
    let unwritten: GenerationSnapshot | undefined;
    // Never rejects: nobody waits for it while Codex runs, and an unhandled
    // rejection would end this process in the middle of a paid run.
    const write = async (snapshot: GenerationSnapshot): Promise<void> => {
      try {
        await journal.generationSnapshot(runId, snapshot);
        unwritten = undefined;
      } catch {
        unwritten = snapshot;
      }
    };

    const onEvent = this.#followEvents((snapshot) => {
      writes.push(write(snapshot));
    });
    this.#observe({ kind: "codex_start" });
    this.#progress("Starting Codex");
    const heartbeat = setInterval(
      () => this.#progress("Still waiting for Codex"),
      heartbeatMs,
    );
    try {
      return await codex.exec({
        ...files,
        prompt,
        timeoutMs: codexTimeoutMs,
        onEvent,
        ...(signal === undefined ? {} : { signal }),
      });
    } finally {
      clearInterval(heartbeat);
      this.#observe({ kind: "codex_exit" });
      await Promise.all(writes);
      // The last snapshot decides whether the sound can be fetched later on, so
      // it is worth a second attempt.
      if (unwritten !== undefined) await write(unwritten);
    }
  }

  /**
   * Returns a listener that updates what is known with each event and passes on
   * every change of the snapshot.
   */
  #followEvents(
    onChange: (snapshot: GenerationSnapshot) => void,
  ): (event: CodexEvent) => void {
    const { expectedGeneration, fetchTaskId } = this.#plan;
    const events: CodexEvent[] = [];
    let last = snapshotGeneration(events, expectedGeneration);
    let requested = false;
    let finished = false;

    return (event) => {
      events.push(event);
      const snapshot = snapshotGeneration(events, expectedGeneration);
      const { generationCalls, taskId, recoverable } = snapshot;
      this.#known =
        fetchTaskId === undefined
          ? { generationCalls, taskId, recoverable }
          : { generationCalls, taskId: fetchTaskId, recoverable: true };
      if (!isDeepStrictEqual(snapshot, last)) onChange(snapshot);
      if (generationCalls > last.generationCalls) {
        this.#observe({ kind: "generation_seen", generationCalls });
      }
      last = snapshot;

      const soundCall = readSoundCall(event);
      if (soundCall?.kind !== "generate") return;
      if (!requested) this.#progress("Sound generation requested");
      requested = true;
      if (soundCall.phase !== "completed") return;
      if (!finished) this.#progress("Sound generation finished");
      finished = true;
    };
  }

  /** Publishes the sound of a finished run, if the run passes the audit. */
  async #deliver(
    result: CodexExecResult,
    output: ResolvedOutputPath,
  ): Promise<Delivery> {
    const { download, publish } = this.#context;
    const { signal } = this.#call;
    const report = this.#plan.audit(result);
    const { generationCalls, taskId, recoverable, failure, receipt } = report;
    this.#known = { generationCalls, taskId, recoverable };
    if (failure !== null && isAudioErrorCode(failure)) {
      throw audioError(failure);
    }
    if (
      failure !== null ||
      receipt === null ||
      taskId === null ||
      generationCalls === null
    ) {
      throw new Error("The audit report contradicts itself");
    }

    this.#progress("Downloading audio");
    const bytes = await download(receipt, signal);
    this.#observe({ kind: "download_done" });
    const audio = inspectAudio(bytes);

    this.#progress("Saving audio");
    const target = await this.#resolveOutput();
    if (
      target.root.canonicalPath !== output.root.canonicalPath ||
      target.absolutePath !== output.absolutePath
    ) {
      throw new AppError(
        "PATH_OUTSIDE_WORKSPACE",
        "Output path changed while the request was running",
      );
    }
    // A download may finish although the caller has cancelled.
    signal?.throwIfAborted();
    const published = await publish({
      output: target,
      audio,
      ...(signal === undefined ? {} : { signal }),
    });
    this.#observe({ kind: "publish_done" });
    return { published, taskId, generationCalls };
  }
}

/**
 * Starts Codex at most once and publishes at most one file. Rejects only when
 * cancelled, with the signal's reason; every other failure is a result.
 */
export async function runJob(
  plan: JobPlan,
  context: ToolContext,
  call: ToolCall = {},
): Promise<AudioToolOutput> {
  return new Job(plan, context, call).run();
}
