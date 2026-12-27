import type { ErrorCode } from "../errors.ts";
import {
  isAgentActivity,
  isOtherToolActivity,
  isRecord,
  isUncountedGeneration,
  readResultContent,
  readResultTexts,
  readSoundCall,
  readTaskId,
  readTaskIds,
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

const RETRY_LIMIT = "exceeded retry limit, last status: ";
const RETRY_LIMIT_STATUS = /^exceeded retry limit, last status: (\d{3})\b/;
const RESET_TIME =
  /[Tt]ry again at ((?:[A-Z][a-z]{2} \d{1,2}(?:st|nd|rd|th), \d{4} )?\d{1,2}:\d{2} [AP]M)\./;

/**
 * How the messages of a failed turn begin that the Codex CLI words itself and that
 * help the user. Copied character by character from Codex CLI 0.180.0, with its
 * curly and straight apostrophes. A version that words one of them differently
 * only loses the reason.
 */
export const TURN_FAILURE_BEGINNINGS: readonly string[] = [
  "You\u2019ve hit your usage limit",
  "Your workspace is out of credits.",
  "You hit your spend cap set ",
  "Quota exceeded. Check your plan and billing details.",
  "To use Codex with your ChatGPT plan, upgrade to Plus: ",
  "Selected model is at capacity.",
  "Policy-restricted capacity is unavailable.",
  "Flex capacity unavailable.",
  "We\u2019re currently experiencing high demand",
  "Codex ran out of room in the model's context window.",
  RETRY_LIMIT,
];

export interface AuditReport {
  /** Null when it is not known: when a 0 could hide a call that was made. */
  readonly generationCalls: number | null;
  readonly taskId: string | null;
  readonly recoverable: boolean;
  /** Null means the run passed the audit. */
  readonly failure: ErrorCode | null;
  /** Always present when the run passed the audit, null otherwise. */
  readonly receipt: WavReceipt | null;
  /** Whether Codex did anything besides; this does not fail the audit. */
  readonly otherToolActivity: boolean;
  /**
   * Why the Sound call or the turn failed: as the Sound tool put it, or what is
   * known of the Codex CLI's reason. Never what the model of Codex wrote: a
   * description could make it repeat private files. Not cleaned: it may hold links.
   */
  readonly detail: string | null;
}

export interface GenerationSnapshot {
  /** 0 when no generation call has appeared. */
  readonly generationCalls: number;
  /** True only when there is exactly one generation call and it is the expected one. */
  readonly argumentsMatch: boolean;
  readonly taskId: string | null;
  readonly recoverable: boolean;
}

/** All events that carry the same item id, or a single event without any. */
interface EventGroup {
  readonly kind: SoundCallKind;
  readonly events: SoundCallEvent[];
  /** How many calls the order of the events shows. */
  uses: number;
  /** Whether the last of these calls is still running. */
  open: boolean;
}

/** What the events of one group say together. */
interface SoundCall {
  readonly kind: SoundCallKind;
  readonly hasId: boolean;
  readonly uses: number;
  /** Every task id that any of the events names. */
  readonly taskIds: ReadonlySet<string>;
  /**
   * The arguments of every event that states them, so that a change between two
   * events shows.
   */
  readonly arguments: readonly unknown[];
  /** Of the last use; "in_progress" while that has not completed. */
  readonly status: SoundCallEvent["status"];
  readonly result: unknown;
  readonly error: unknown;
}

/** One entry per group, ordered by when the last use of each began. */
type SoundCalls = Readonly<Record<SoundCallKind, readonly SoundCall[]>>;

/** The first violation, or the receipt of a run without one. */
type Verdict = ErrorCode | WavReceipt;

/**
 * Adds the next event of a group and tells whether a new use of the id begins
 * with it. A start always begins one, even while another is open. An end closes
 * the open use, or is a use of its own when none is open. Any other event
 * belongs to the use before it.
 */
function addEvent(group: EventGroup, event: SoundCallEvent): boolean {
  group.events.push(event);
  if (event.phase === "completed" && group.open) {
    group.open = false;
    return false;
  }
  if (event.phase === "updated" && group.uses > 0) return false;
  group.uses += 1;
  group.open = event.phase !== "completed";
  return true;
}

function summarizeGroup({ kind, events, uses, open }: EventGroup): SoundCall {
  const completed = events.filter((event) => event.phase === "completed").at(-1);
  const last = completed ?? events.at(-1);
  return {
    kind,
    hasId: events.every((event) => event.itemId !== null),
    uses,
    taskIds: new Set(events.flatMap((event) => [...readTaskIds(event.result)])),
    arguments: events
      .map((event) => event.arguments)
      .filter((args) => args !== undefined),
    // A use without a completed event is still running, whatever it says.
    status: open ? "in_progress" : (completed?.status ?? "in_progress"),
    result: last?.result,
    error: last?.error,
  };
}

/** The one place that decides which events belong to the same call. */
function collectSoundCalls(events: readonly CodexEvent[]): SoundCalls {
  const groups = new Map<string | symbol, EventGroup>();
  for (const event of events) {
    const call = readSoundCall(event);
    if (call === undefined) continue;
    // Nothing ties events without an id together: each one is a call of its own.
    const key = call.itemId === null ? Symbol("no id") : `${call.kind} ${call.itemId}`;
    const group = groups.get(key) ?? { kind: call.kind, events: [], uses: 0, open: false };
    if (addEvent(group, call)) {
      // Moves the group to the end of the map.
      groups.delete(key);
      groups.set(key, group);
    }
  }
  const calls = [...groups.values()].map(summarizeGroup);
  return {
    generate: calls.filter((call) => call.kind === "generate"),
    get_result: calls.filter((call) => call.kind === "get_result"),
    other: calls.filter((call) => call.kind === "other"),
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

/** One generation has one task id, so a group stands for no fewer than it names. */
function countGenerations(calls: SoundCalls): number {
  return calls.generate.reduce(
    (count, { uses, taskIds }) => count + Math.max(uses, taskIds.size),
    0,
  );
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

function asksForGeneration(call: SoundCall, expected: ExpectedGeneration): boolean {
  return argumentsSatisfy(call, (args) => generationArgumentsMatch(args, expected));
}

/**
 * What `auditGeneration` would report for these events, without the verdict:
 * the same count, the same task id and the same `recoverable`. Only a count of 0
 * may be null in the report. Without `expected`, no call is a match and nothing
 * is recoverable.
 */
export function snapshotGeneration(
  events: readonly CodexEvent[],
  expected?: ExpectedGeneration,
): GenerationSnapshot {
  const calls = collectSoundCalls(events);
  const generationCalls = countGenerations(calls);
  // With several calls there is no telling which one the request was.
  const generation = generationCalls === 1 ? calls.generate[0] : undefined;
  const taskId = readTaskId(generation?.result);
  const argumentsMatch =
    generation !== undefined &&
    expected !== undefined &&
    asksForGeneration(generation, expected);
  return {
    generationCalls,
    argumentsMatch,
    taskId,
    recoverable:
      argumentsMatch &&
      taskId !== null &&
      !hasCallWithoutId(calls) &&
      !events.some(isAgentActivity),
  };
}

function readWavLinks(result: unknown): ReadonlyArray<Readonly<Record<string, unknown>>> {
  return readResultContent(result).filter(
    ({ type, mimeType }) => type === "resource_link" && mimeType === "audio/wav",
  );
}

/** Null as well when the result names a task other than `taskId`. */
function readReceipt(result: unknown, taskId: string): WavReceipt | null {
  if ([...readTaskIds(result)].some((named) => named !== taskId)) return null;
  const [link, ...others] = readWavLinks(result);
  if (link === undefined || others.length > 0) return null;
  const { size, _meta: meta } = link;
  const downloadUrl = isRecord(meta) ? meta["openai/downloadUrl"] : undefined;
  if (typeof downloadUrl !== "string" || downloadUrl === "") return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return null;
  return { downloadUrl, sizeBytes: size };
}

/**
 * The checks both audits start with: how the run ended, who took part and whether
 * there may have been a generation that is not counted.
 */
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
  if (events.some(isAgentActivity)) return "UNEXPECTED_AGENT_ACTIVITY";
  return events.some(isUncountedGeneration) ? "GENERATION_COUNT_MISMATCH" : null;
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

/**
 * The number of recognized calls, but null in place of a 0 that is not certain.
 * With such a gap, any other number is the least that was made.
 */
function reportCount(
  { events, exit, damagedLines }: CodexRunFacts,
  { generationCalls }: GenerationSnapshot,
): number | null {
  if (generationCalls > 0) return generationCalls;
  const mayHaveMissedOne =
    events.length === 0 ||
    exit.kind === "output_limit" ||
    damagedLines > 0 ||
    events.some(isAgentActivity) ||
    events.some(isUncountedGeneration) ||
    // It may cost as much, or be a generation under a new name.
    events.some((event) => readSoundCall(event)?.kind === "other");
  return mayHaveMissedOne ? null : 0;
}

/** The text the Sound tool gave for a failed call; empty if there is none. */
function readCallFailure({ error, result }: SoundCall): string {
  const message = isRecord(error) ? error["message"] : undefined;
  return typeof message === "string" ? message : readResultTexts(result).join("\n");
}

/**
 * Why the turn failed, if the Codex CLI gave a reason that is known; otherwise
 * empty. The answer is worded here: the CLI passes on what a server said, too, and
 * that may name the account.
 */
function readTurnFailure(events: readonly CodexEvent[]): string {
  const error = events.find((event) => event.type === "turn.failed")?.["error"];
  const message = isRecord(error) ? error["message"] : undefined;
  if (typeof message !== "string") return "";
  const beginning = TURN_FAILURE_BEGINNINGS.find((known) => message.startsWith(known));
  if (beginning === undefined) return "";
  if (beginning === RETRY_LIMIT) {
    const status = RETRY_LIMIT_STATUS.exec(message)?.[1];
    return status === undefined ? "exceeded retry limit" : `${RETRY_LIMIT}${status}`;
  }
  const reason = beginning.replace(/:?\s*$/, "");
  const time = RESET_TIME.exec(message)?.[1];
  return time === undefined ? reason : `${reason} (try again at ${time})`;
}

/**
 * `requested` is the call the run was started for, and only if its arguments are
 * the requested ones: the answer to any other call could repeat what the model of
 * Codex put into it.
 */
function readDetail(
  events: readonly CodexEvent[],
  requested: SoundCall | undefined,
): string | null {
  const callFailure =
    requested?.status === "failed" ? readCallFailure(requested) : "";
  return callFailure || readTurnFailure(events) || null;
}

function toReport(
  facts: Omit<AuditReport, "failure" | "receipt">,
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
  const snapshot = snapshotGeneration(facts.events, expected);
  const { generationCalls, argumentsMatch, taskId, recoverable } = snapshot;
  const calls = collectSoundCalls(facts.events);
  const [generation] = calls.generate;

  const judge = (): Verdict => {
    const runFailure = findRunFailure(facts);
    if (runFailure !== null) return runFailure;
    if (generation === undefined) return "SOUND_TOOL_NOT_CALLED";
    if (generationCalls !== 1) return "GENERATION_COUNT_MISMATCH";
    if (!argumentsMatch) return "REQUEST_MISMATCH";
    if (generation.status !== "completed") return "GENERATION_FAILED";
    if (
      hasCallWithoutId(calls) ||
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
    return readReceipt(result, taskId) ?? "OUTPUT_MISSING";
  };

  return toReport(
    {
      generationCalls: reportCount(facts, snapshot),
      taskId,
      recoverable,
      otherToolActivity: facts.events.some(isOtherToolActivity),
      // A match means that there is only this one generation.
      detail: readDetail(facts.events, argumentsMatch ? generation : undefined),
    },
    judge(),
  );
}

/**
 * Judges a run that was asked only to fetch the result of `taskId`. The task
 * stays recorded as fetchable, so the report is always recoverable.
 */
export function auditFetch(facts: CodexRunFacts, taskId: string): AuditReport {
  const snapshot = snapshotGeneration(facts.events);
  const calls = collectSoundCalls(facts.events);
  const last = calls.get_result.at(-1);

  const judge = (): Verdict => {
    const runFailure = findRunFailure(facts);
    if (runFailure !== null) return runFailure;
    if (snapshot.generationCalls > 0) return "GENERATION_COUNT_MISMATCH";
    if (
      hasCallWithoutId(calls) ||
      calls.other.length > 0 ||
      calls.get_result.some((call) => !asksForTaskOnly(call, taskId))
    ) {
      return "UNEXPECTED_SOUND_CALL";
    }
    if (last === undefined) return "SOUND_TOOL_NOT_CALLED";
    if (last.status !== "completed") return "GENERATION_FAILED";
    return readReceipt(last.result, taskId) ?? "OUTPUT_MISSING";
  };

  const requested =
    last !== undefined && asksForTaskOnly(last, taskId) ? last : undefined;
  return toReport(
    {
      generationCalls: reportCount(facts, snapshot),
      taskId,
      recoverable: true,
      otherToolActivity: facts.events.some(isOtherToolActivity),
      detail: readDetail(facts.events, requested),
    },
    judge(),
  );
}
