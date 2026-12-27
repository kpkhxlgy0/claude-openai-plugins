import { randomBytes } from "node:crypto";
import {
  appendFile,
  mkdir,
  open,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AppError, ERROR_CODES, type ErrorCode } from "../errors.ts";
import { TASK_ID_PATTERN } from "../limits.ts";

export type RunTool = "generate_audio" | "fetch_audio_result";
export type RunOutcome = "ok" | "cancelled" | "unknown" | ErrorCode;

export interface RunSummary {
  /** ISO time. */
  started_at: string;
  tool: RunTool;
  /** "unknown" for a run whose end was never recorded. */
  outcome: RunOutcome;
  /** Null if it is not known. */
  generation_calls: number | null;
  task_id: string | null;
  recoverable: boolean;
}

export interface RunStart {
  tool: RunTool;
  seconds?: number;
  seed?: number;
  descriptionSha256?: string;
  taskId?: string;
}

/** What the event audit says about a run so far. */
export interface GenerationSnapshotEntry {
  readonly generationCalls: number;
  readonly argumentsMatch: boolean;
  readonly taskId: string | null;
  readonly recoverable: boolean;
}

export interface RunEnd {
  outcome: Exclude<RunOutcome, "unknown">;
  generationCalls: number | null;
  taskId: string | null;
  recoverable: boolean;
  published: boolean;
  sizeBytes?: number;
  sha256?: string;
}

export interface RunJournalOptions {
  /** How many runs a compaction keeps. */
  maxRuns?: number;
  now?: () => Date;
  randomId?: () => string;
}

const FILE_NAME = "runs.jsonl";
const DEFAULT_MAX_RUNS = 200;
const MAX_RECENT = 50;
const MAX_READ_BYTES = 4 * 1024 * 1024;
const LINE_FEED = 0x0a;

const timeSchema = z.iso.datetime({ precision: 3 });
const taskIdSchema = z.string().regex(TASK_ID_PATTERN);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const countSchema = z.int().min(0);

const startSchema = z.object({
  v: z.literal(1),
  t: z.literal("start"),
  run: z.string(),
  at: timeSchema,
  tool: z.enum(["generate_audio", "fetch_audio_result"]),
  seconds: z.number().positive().exactOptional(),
  seed: countSchema.exactOptional(),
  description_sha256: sha256Schema.exactOptional(),
  task_id: taskIdSchema.exactOptional(),
});

const generationSchema = z.object({
  v: z.literal(1),
  t: z.literal("generation"),
  run: z.string(),
  at: timeSchema,
  calls: countSchema,
  arguments_match: z.boolean(),
  task_id: taskIdSchema.nullable(),
  recoverable: z.boolean(),
});

const endSchema = z.object({
  v: z.literal(1),
  t: z.literal("end"),
  run: z.string(),
  at: timeSchema,
  outcome: z.enum(["ok", "cancelled", ...ERROR_CODES]),
  generation_calls: countSchema.nullable(),
  task_id: taskIdSchema.nullable(),
  recoverable: z.boolean(),
  published: z.boolean(),
  size_bytes: countSchema.exactOptional(),
  sha256: sha256Schema.exactOptional(),
});

const recordSchema = z.discriminatedUnion("t", [
  startSchema,
  generationSchema,
  endSchema,
]);

type StartRecord = z.infer<typeof startSchema>;
type GenerationRecord = z.infer<typeof generationSchema>;
type EndRecord = z.infer<typeof endSchema>;
type RunRecord = z.infer<typeof recordSchema>;

/** Everything the file says about one run. */
interface Run {
  readonly start: StartRecord;
  /** The last one; those before it are history. */
  generation?: GenerationRecord;
  end?: EndRecord;
  /** Its records as they stand in the file. */
  readonly lines: string[];
}

function parseRecord(line: string): RunRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  return recordSchema.safeParse(value).data;
}

/** Oldest first. Skips whatever is not a usable record of a run with a start. */
function parseRuns(lines: readonly string[]): Run[] {
  const records = lines.flatMap((line) => {
    const record = parseRecord(line);
    return record === undefined ? [] : [{ line, record }];
  });
  const runs = new Map<string, Run>();
  for (const { record } of records) {
    if (record.t === "start" && !runs.has(record.run)) {
      runs.set(record.run, { start: record, lines: [] });
    }
  }
  for (const { line, record } of records) {
    const run = runs.get(record.run);
    if (run === undefined) continue;
    run.lines.push(line);
    if (record.t === "generation") run.generation = record;
    if (record.t === "end") run.end = record;
  }
  return [...runs.values()];
}

/** The task of a run without an end, and whether its audio can be fetched. */
function readOpenTask({
  start,
  generation,
}: Run): Pick<RunSummary, "task_id" | "recoverable"> {
  if (start.tool === "fetch_audio_result") {
    // It was started for a task that can be fetched, and being interrupted does
    // not change that, whatever Codex did in the meantime.
    const taskId = start.task_id ?? null;
    return { task_id: taskId, recoverable: taskId !== null };
  }
  return {
    task_id: generation?.task_id ?? null,
    recoverable: generation?.recoverable ?? false,
  };
}

function summarize(run: Run): RunSummary {
  const { start, generation, end } = run;
  const { task_id, recoverable } = end ?? readOpenTask(run);
  return {
    started_at: start.at,
    tool: start.tool,
    outcome: end?.outcome ?? "unknown",
    // Without either record, nobody knows how far the run got.
    generation_calls: end ? end.generation_calls : (generation?.calls ?? null),
    task_id,
    recoverable,
  };
}

/**
 * Whether the audit found this task to be the one generation that was asked for.
 * A published run passed the audit, whatever its end says about fetching it again.
 */
function isFetchable({ start, generation, end }: Run, taskId: string): boolean {
  if (start.tool !== "generate_audio") return false;
  // The result of the call said the same as the end, so the end is enough: the last
  // snapshot may be missing.
  if (
    end?.task_id === taskId &&
    end.generation_calls === 1 &&
    (end.outcome === "ok" || end.recoverable)
  ) {
    return true;
  }
  return (
    generation !== undefined &&
    generation.calls === 1 &&
    generation.arguments_match &&
    generation.recoverable &&
    generation.task_id === taskId &&
    (end === undefined ||
      ((end.task_id === null || end.task_id === taskId) &&
        end.generation_calls === 1 &&
        (end.outcome === "ok" || end.recoverable)))
  );
}

interface JournalText {
  readonly lines: readonly string[];
  /** Where the file ended when it was read. */
  readonly size: number;
}

/** The lines of a file; of one that is too large, the whole lines at its end. */
async function readLines(file: string): Promise<JournalText> {
  const handle = await open(file, "r");
  try {
    const stats = await handle.stat();
    // Windows also opens a directory, and calls it empty.
    if (!stats.isFile()) throw new Error("Not a file");
    const { size } = stats;
    const offset = Math.max(0, size - MAX_READ_BYTES);
    const buffer = Buffer.alloc(size - offset);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        offset + length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const lines = buffer.toString("utf8", 0, length).split("\n");
    return {
      lines: offset === 0 ? lines : lines.slice(1),
      size: offset + length,
    };
  } finally {
    await handle.close();
  }
}

/** Whether the last write to a file was cut short. */
async function endsWithinLine(file: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    if (size === 0) return false;
    const last = await handle.read(Buffer.alloc(1), 0, 1, size - 1);
    return last.bytesRead === 1 && last.buffer[0] !== LINE_FEED;
  } finally {
    await handle.close();
  }
}

/**
 * What is known about past runs, one JSON record per line, written while a run is
 * in progress: when it is interrupted, this is all that is left of it. Never holds
 * the description, a path, a link or account data.
 *
 * Methods that cannot write or read reject with a fixed CONFIG_INVALID error. Those
 * that read skip whatever is not usable, and find nothing if there is no file yet.
 */
export class RunJournal {
  readonly #directory: string | undefined;
  readonly #maxRuns: number;
  readonly #now: () => Date;
  readonly #randomId: () => string;
  /** Settles, always successfully, when the last write so far is done. */
  #lastWrite: Promise<void> = Promise.resolve();

  constructor(directory: string | undefined, options: RunJournalOptions = {}) {
    this.#directory = directory;
    this.#maxRuns = options.maxRuns ?? DEFAULT_MAX_RUNS;
    this.#now = options.now ?? (() => new Date());
    this.#randomId = options.randomId ?? (() => randomBytes(8).toString("hex"));
  }

  /** Tries to write, without adding anything. */
  assertWritable(): Promise<void> {
    return this.#enqueue(async (directory) => {
      const file = path.join(directory, FILE_NAME);
      await mkdir(directory, { recursive: true });
      await appendFile(file, "");
      // Windows also opens a directory for appending, until something is written.
      if (!(await stat(file)).isFile()) throw new Error("Not a file");
    });
  }

  /** Records that a run begins and returns the id for its other records. */
  async start(entry: RunStart): Promise<string> {
    const { tool, seconds, seed, descriptionSha256, taskId } = entry;
    const run = this.#randomId();
    const record: StartRecord = {
      v: 1,
      t: "start",
      run,
      at: this.#now().toISOString(),
      tool,
      ...(seconds === undefined ? {} : { seconds }),
      ...(seed === undefined ? {} : { seed }),
      ...(descriptionSha256 === undefined
        ? {}
        : { description_sha256: descriptionSha256 }),
      ...(taskId === undefined ? {} : { task_id: taskId }),
    };
    await this.#enqueue(async (directory) => {
      await this.#append(directory, record);
      await this.#compact(directory);
    });
    return run;
  }

  /** Records what the audit says by now. The last snapshot of a run is the truth. */
  generationSnapshot(
    runId: string,
    snapshot: GenerationSnapshotEntry,
  ): Promise<void> {
    const record: GenerationRecord = {
      v: 1,
      t: "generation",
      run: runId,
      at: this.#now().toISOString(),
      calls: snapshot.generationCalls,
      arguments_match: snapshot.argumentsMatch,
      task_id: snapshot.taskId,
      recoverable: snapshot.recoverable,
    };
    return this.#enqueue((directory) => this.#append(directory, record));
  }

  end(runId: string, info: RunEnd): Promise<void> {
    const { sizeBytes, sha256 } = info;
    const record: EndRecord = {
      v: 1,
      t: "end",
      run: runId,
      at: this.#now().toISOString(),
      outcome: info.outcome,
      generation_calls: info.generationCalls,
      task_id: info.taskId,
      recoverable: info.recoverable,
      published: info.published,
      ...(sizeBytes === undefined ? {} : { size_bytes: sizeBytes }),
      ...(sha256 === undefined ? {} : { sha256 }),
    };
    return this.#enqueue((directory) => this.#append(directory, record));
  }

  /**
   * The newest runs first; `limit` counts as 1 to 50. No run is shown as recoverable
   * once any run has saved its sound: there is nothing left to be fetched for it.
   */
  async recent(limit: number): Promise<RunSummary[]> {
    const count = Math.min(Math.max(limit, 1), MAX_RECENT);
    const { lines } = await this.#read();
    const runs = parseRuns(lines);
    const saved = new Set(
      runs.flatMap(({ end }) => (end?.outcome === "ok" ? [end.task_id] : [])),
    );
    return runs
      .reverse()
      .slice(0, count)
      .map(summarize)
      .map((run) =>
        run.task_id !== null && saved.has(run.task_id)
          ? { ...run, recoverable: false }
          : run,
      );
  }

  /** What was requested in the run whose one generation is this task. */
  async findFetchable(
    taskId: string,
  ): Promise<{ seconds: number; seed: number } | undefined> {
    const { lines } = await this.#read();
    for (const run of parseRuns(lines)) {
      const { seconds, seed } = run.start;
      if (seconds === undefined || seed === undefined) continue;
      if (isFetchable(run, taskId)) return { seconds, seed };
    }
    return undefined;
  }

  /**
   * Runs the writes of this process one after the other, in the order of the calls,
   * since callers do not wait for each one. Errors lose their text: it has paths.
   */
  #enqueue(write: (directory: string) => Promise<void>): Promise<void> {
    const result = this.#lastWrite.then(async () => {
      try {
        if (this.#directory === undefined) throw new Error("No directory");
        await write(this.#directory);
      } catch {
        throw new AppError(
          "CONFIG_INVALID",
          "The plugin data directory is not writable",
        );
      }
    });
    this.#lastWrite = result.catch(() => {});
    return result;
  }

  /** One call per record, so that lines of several processes do not mix. */
  async #append(directory: string, record: RunRecord): Promise<void> {
    const file = path.join(directory, FILE_NAME);
    await mkdir(directory, { recursive: true });
    // An unfinished last line would swallow this record. If nobody can tell, an
    // empty line does no harm.
    const unfinished = await endsWithinLine(file).catch(
      (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
    );
    await appendFile(file, `${unfinished ? "\n" : ""}${JSON.stringify(record)}\n`);
  }

  /**
   * Only a file that does not exist counts as empty: with any other error, there may
   * be paid runs on record. Errors lose their text: it has paths.
   */
  async #read(): Promise<JournalText> {
    try {
      if (this.#directory === undefined) throw new Error("No directory");
      return await readLines(path.join(this.#directory, FILE_NAME));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { lines: [], size: 0 };
      }
      throw new AppError("CONFIG_INVALID", "The run journal could not be read");
    }
  }

  /**
   * Drops all but the newest runs once there are more than twice as many. What
   * another process appends between the last check and the rename is lost.
   */
  async #compact(directory: string): Promise<void> {
    const text = await this.#read().catch(() => undefined);
    // The run is on record already, which is what matters to the caller.
    if (text === undefined) return;
    const { lines, size } = text;
    const runs = parseRuns(lines);
    if (runs.length <= this.#maxRuns * 2) return;
    const kept = runs.slice(-this.#maxRuns).flatMap((run) => run.lines);
    const file = path.join(directory, FILE_NAME);
    const suffix = randomBytes(8).toString("hex");
    const temporary = path.join(directory, `.runs-${suffix}.tmp`);
    try {
      await writeFile(temporary, `${kept.join("\n")}\n`, { flag: "wx" });
      if ((await stat(file)).size !== size) throw new Error("The file changed");
      await rename(temporary, file);
    } catch {
      // The file is only larger than it has to be; the next start tries again.
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
}
