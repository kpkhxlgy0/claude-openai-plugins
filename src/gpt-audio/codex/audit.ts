import type { ErrorCode } from "../errors.ts";
import {
  isAgentActivity,
  isRecord,
  readResultContent,
  readSoundCall,
  readTaskId,
  type CodexEvent,
  type SoundCallEvent,
  type SoundCallKind,
} from "./events.ts";

export interface ExpectedGeneration {
  readonly description: string;
  readonly seconds: number;
  readonly seed: number;
}

export interface WavReceipt {
  readonly downloadUrl: string;
  readonly sizeBytes: number;
}

export type CodexExit =
  | { readonly kind: "exited"; readonly code: number | null }
  | { readonly kind: "timeout" }
  | { readonly kind: "output_limit" };

export interface CodexRunFacts {
  readonly events: readonly CodexEvent[];
  readonly exit: CodexExit;
  /** Output lines that isDamagedEventLine recognized. */
  readonly damagedLines: number;
}

export interface AuditReport {
  /** Null when not a single event was read. */
  readonly generationCalls: number | null;
  readonly taskId: string | null;
  readonly recoverable: boolean;
  /** Null means the run passed the audit. */
  readonly failure: ErrorCode | null;
  /** Always present when the run passed the audit, null otherwise. */
  readonly receipt: WavReceipt | null;
}

/** One Sound call: all events that carry the same item id, or one without any. */
interface SoundCall {
  readonly hasId: boolean;
  /**
   * The arguments of every event that states them, so that a change between two
   * events shows.
   */
  readonly arguments: readonly unknown[];
  readonly status: SoundCallEvent["status"];
  readonly result: unknown;
}

/** In the order the calls first appeared. */
type SoundCalls = Readonly<Record<SoundCallKind, readonly SoundCall[]>>;

/** The first violation, or the receipt of a run without one. */
type Verdict = ErrorCode | WavReceipt;

function summarizeCall(events: readonly SoundCallEvent[]): SoundCall {
  const completed = events.filter((event) => event.phase === "completed").at(-1);
  return {
    hasId: events.every((event) => event.itemId !== null),
    arguments: events
      .map((event) => event.arguments)
      .filter((args) => args !== undefined),
    // A call without a completed event is still running, whatever it says.
    status: completed?.status ?? "in_progress",
    result: (completed ?? events.at(-1))?.result,
  };
}

function collectSoundCalls(events: readonly CodexEvent[]): SoundCalls {
  const byItemId: Record<SoundCallKind, Map<string | symbol, SoundCallEvent[]>> = {
    generate: new Map(),
    get_result: new Map(),
    other: new Map(),
  };
  for (const event of events) {
    const call = readSoundCall(event);
    if (call === undefined) continue;
    const calls = byItemId[call.kind];
    // Nothing ties events without an id together: each one is a call of its own.
    const key = call.itemId ?? Symbol("no id");
    const seen = calls.get(key);
    if (seen === undefined) calls.set(key, [call]);
    else seen.push(call);
  }
  return {
    generate: [...byItemId.generate.values()].map(summarizeCall),
    get_result: [...byItemId.get_result.values()].map(summarizeCall),
    other: [...byItemId.other.values()].map(summarizeCall),
  };
}

function hasCallWithoutId(calls: SoundCalls): boolean {
  return Object.values(calls).some((group) => group.some((call) => !call.hasId));
}

/** An event may leave its arguments out, but at least one has to state them. */
function argumentsSatisfy(
  call: SoundCall,
  accepts: (args: unknown) => boolean,
): boolean {
  return call.arguments.length > 0 && call.arguments.every(accepts);
}

function countGenerations(facts: CodexRunFacts, calls: SoundCalls): number | null {
  return facts.events.length === 0 ? null : calls.generate.length;
}

function hasExactKeys(
  value: unknown,
  keys: readonly string[],
): value is Readonly<Record<string, unknown>> {
  return (
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

export function generationArgumentsMatch(
  actual: unknown,
  expected: ExpectedGeneration,
): boolean {
  if (!hasExactKeys(actual, ["caption", "seconds", "seed"])) return false;
  const { caption, seconds, seed } = actual;
  return (
    hasExactKeys(caption, ["description"]) &&
    caption["description"] === expected.description &&
    seconds === expected.seconds &&
    seed === expected.seed
  );
}

function readWavLinks(result: unknown): ReadonlyArray<Readonly<Record<string, unknown>>> {
  return readResultContent(result).filter(
    ({ type, mimeType }) => type === "resource_link" && mimeType === "audio/wav",
  );
}

function readReceipt(result: unknown): WavReceipt | null {
  const [link, ...others] = readWavLinks(result);
  if (link === undefined || others.length > 0) return null;
  const { size, _meta: meta } = link;
  const downloadUrl = isRecord(meta) ? meta["openai/downloadUrl"] : undefined;
  if (typeof downloadUrl !== "string" || downloadUrl === "") return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return null;
  return { downloadUrl, sizeBytes: size };
}

/** The checks both audits start with: how the run ended and who took part. */
function findRunFailure({ events, exit, damagedLines }: CodexRunFacts): ErrorCode | null {
  if (exit.kind === "timeout") return "TIMEOUT";
  if (
    exit.kind === "output_limit" ||
    exit.code !== 0 ||
    damagedLines > 0 ||
    events.some((event) => event.type === "turn.failed") ||
    !events.some((event) => event.type === "turn.completed")
  ) {
    return "CODEX_FAILED";
  }
  return events.some(isAgentActivity) ? "UNEXPECTED_AGENT_ACTIVITY" : null;
}

function asksForTask(call: SoundCall, taskId: string): boolean {
  return argumentsSatisfy(
    call,
    (args) => isRecord(args) && args["task_id"] === taskId,
  );
}

function asksForTaskOnly(call: SoundCall, taskId: string): boolean {
  return argumentsSatisfy(
    call,
    (args) => hasExactKeys(args, ["task_id"]) && args["task_id"] === taskId,
  );
}

function toReport(
  facts: Pick<AuditReport, "generationCalls" | "taskId" | "recoverable">,
  verdict: Verdict,
): AuditReport {
  return typeof verdict === "string"
    ? { ...facts, failure: verdict, receipt: null }
    : { ...facts, failure: null, receipt: verdict };
}

/**
 * Judges a run that was asked for exactly one generation. The verdict is the
 * first violation in a fixed order; the call count, the task id and whether the
 * audio can be fetched again are reported whatever the verdict is.
 */
export function auditGeneration(
  facts: CodexRunFacts,
  expected: ExpectedGeneration,
): AuditReport {
  const calls = collectSoundCalls(facts.events);
  // With several calls there is no telling which one the request was.
  const generation = calls.generate.length === 1 ? calls.generate[0] : undefined;
  const taskId = readTaskId(generation?.result);
  const argumentsMatch =
    generation !== undefined &&
    argumentsSatisfy(generation, (args) => generationArgumentsMatch(args, expected));
  const callWithoutId = hasCallWithoutId(calls);

  const judge = (): Verdict => {
    const runFailure = findRunFailure(facts);
    if (runFailure !== null) return runFailure;
    if (generation === undefined) {
      return calls.generate.length === 0
        ? "SOUND_TOOL_NOT_CALLED"
        : "GENERATION_COUNT_MISMATCH";
    }
    if (!argumentsMatch) return "REQUEST_MISMATCH";
    if (generation.status !== "completed") return "GENERATION_FAILED";
    if (
      callWithoutId ||
      calls.other.length > 0 ||
      calls.get_result.some((call) => taskId === null || !asksForTask(call, taskId))
    ) {
      return "UNEXPECTED_SOUND_CALL";
    }
    if (taskId === null) return "OUTPUT_MISSING";
    // A queued generation has no WAV yet; a later result call brings it.
    const result =
      readWavLinks(generation.result).length > 0
        ? generation.result
        : calls.get_result.filter((call) => call.status === "completed").at(-1)?.result;
    return readReceipt(result) ?? "OUTPUT_MISSING";
  };

  return toReport(
    {
      generationCalls: countGenerations(facts, calls),
      taskId,
      recoverable:
        argumentsMatch &&
        taskId !== null &&
        !callWithoutId &&
        !facts.events.some(isAgentActivity),
    },
    judge(),
  );
}

/**
 * Judges a run that was asked only to fetch the result of `taskId`. The task
 * stays recorded as fetchable, so the report is always recoverable.
 */
export function auditFetch(facts: CodexRunFacts, taskId: string): AuditReport {
  const calls = collectSoundCalls(facts.events);

  const judge = (): Verdict => {
    const runFailure = findRunFailure(facts);
    if (runFailure !== null) return runFailure;
    if (calls.generate.length > 0) return "GENERATION_COUNT_MISMATCH";
    if (
      hasCallWithoutId(calls) ||
      calls.other.length > 0 ||
      calls.get_result.some((call) => !asksForTaskOnly(call, taskId))
    ) {
      return "UNEXPECTED_SOUND_CALL";
    }
    const last = calls.get_result.at(-1);
    if (last === undefined) return "SOUND_TOOL_NOT_CALLED";
    if (last.status !== "completed") return "GENERATION_FAILED";
    return readReceipt(last.result) ?? "OUTPUT_MISSING";
  };

  return toReport(
    { generationCalls: countGenerations(facts, calls), taskId, recoverable: true },
    judge(),
  );
}
