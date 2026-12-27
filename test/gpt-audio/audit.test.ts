import assert from "node:assert/strict";
import test from "node:test";
import {
  auditFetch,
  auditGeneration,
  generationArgumentsMatch,
  snapshotGeneration,
  TURN_FAILURE_BEGINNINGS,
  type AuditReport,
  type CodexExit,
  type CodexRunFacts,
  type ExpectedGeneration,
} from "../../src/gpt-audio/codex/audit.ts";
import {
  isAgentActivity,
  parseEventLine,
  readSoundCall,
  type CodexEvent,
} from "../../src/gpt-audio/codex/events.ts";
import type { ErrorCode } from "../../src/gpt-audio/errors.ts";
import {
  envelope,
  FIXTURE_HOST,
  FIXTURE_TASK_ID,
  loadFixtureLines,
  soundCall,
} from "./helpers/codex-events.ts";

const GENERATE = "sound.generate_audio";
const GET_RESULT = "sound.get_audio_result";
const EXTEND = "sound.extend_audio";
const OTHER_TASK_ID = `audiogen_${"1".repeat(32)}`;
const FIXTURE_WAV_BYTES = 192_044;

// What the recorded generation was asked for.
const EXPECTED: ExpectedGeneration = {
  description:
    "A single soft wooden click, like a small wooden block tapped once, dry and close, with no reverb tail.",
  seconds: 1,
  seed: 20261226,
};
const ARGUMENTS = {
  caption: { description: EXPECTED.description },
  seconds: EXPECTED.seconds,
  seed: EXPECTED.seed,
};

const EXIT_OK: CodexExit = { kind: "exited", code: 0 };

const AGENT_LINE = JSON.stringify({
  type: "item.completed",
  item: { id: "item_agent", type: "collab_tool_call", status: "completed" },
});

type CallOptions = Omit<Parameters<typeof soundCall>[0], "tool" | "phase" | "id"> & {
  id?: string;
};

/** The started and completed lines of one call. */
function call(tool: string, options: CallOptions = {}): string[] {
  const { id = "item_1", ...rest } = options;
  const { status: _status, ...started } = rest;
  return [
    soundCall({ id, tool, phase: "started", ...started }),
    soundCall({ id, tool, phase: "completed", ...rest }),
  ];
}

function generation(options: CallOptions = {}): string[] {
  return call(GENERATE, { arguments: ARGUMENTS, ...options });
}

function resultCall(options: CallOptions = {}): string[] {
  return call(GET_RESULT, {
    id: "item_2",
    arguments: { task_id: FIXTURE_TASK_ID },
    ...options,
  });
}

function wavAt(name: string, size = 1000): { size: number; url: string } {
  return { size, url: "https://" + FIXTURE_HOST + "/" + name };
}

function parseAll(lines: readonly string[]): CodexEvent[] {
  return lines.map((line) => {
    const event = parseEventLine(line);
    assert.ok(event !== undefined, `not an event: ${line}`);
    return event;
  });
}

/** The fewest generation calls a stream can stand for, counted without order. */
function leastGenerationCalls(events: readonly CodexEvent[]): number {
  const uses = new Map<string, { started: number; completed: number }>();
  let withoutId = 0;
  for (const event of events) {
    const call = readSoundCall(event);
    if (call?.kind !== "generate") continue;
    if (call.itemId === null) {
      withoutId += 1;
      continue;
    }
    const seen = uses.get(call.itemId) ?? { started: 0, completed: 0 };
    if (call.phase !== "updated") seen[call.phase] += 1;
    uses.set(call.itemId, seen);
  }
  return [...uses.values()].reduce(
    (sum, { started, completed }) => sum + Math.max(1, started, completed),
    withoutId,
  );
}

/** Whether a generation may have run without an event that is recognized as one. */
function mayHideGeneration(events: readonly CodexEvent[]): boolean {
  return events.some((event) => {
    const tool = event.item?.["tool"];
    const namesGeneration = typeof tool === "string" && tool.includes("generate_audio");
    const kind = readSoundCall(event)?.kind;
    return (
      isAgentActivity(event) ||
      kind === "other" ||
      (namesGeneration && kind !== "generate")
    );
  });
}

/**
 * Holds for every stream and every part of it that a caller may have seen so
 * far: the snapshot says what the audit says, however the run ended. Only a count
 * of 0 that is not certain is null in the report.
 */
function assertSnapshotAgrees(
  events: readonly CodexEvent[],
  expected: ExpectedGeneration = EXPECTED,
): void {
  const endings: Array<[CodexExit, number]> = [
    [EXIT_OK, 0],
    [EXIT_OK, 1],
    [{ kind: "exited", code: 1 }, 0],
    [{ kind: "timeout" }, 0],
    [{ kind: "output_limit" }, 0],
  ];
  for (let end = 0; end <= events.length; end += 1) {
    const seen = events.slice(0, end);
    const snapshot = snapshotGeneration(seen, expected);
    for (const [exit, damagedLines] of endings) {
      const report = auditGeneration({ events: seen, exit, damagedLines }, expected);
      const uncertain =
        end === 0 ||
        damagedLines > 0 ||
        exit.kind === "output_limit" ||
        mayHideGeneration(seen);
      const { generationCalls } = snapshot;
      assert.deepEqual(
        [report.generationCalls, report.taskId, report.recoverable],
        [
          generationCalls === 0 && uncertain ? null : generationCalls,
          snapshot.taskId,
          snapshot.recoverable,
        ],
        `after ${end} events`,
      );
    }
    assert.ok(snapshot.generationCalls >= leastGenerationCalls(seen), "under-count");
    assert.deepEqual(snapshotGeneration(seen), {
      ...snapshot,
      argumentsMatch: false,
      recoverable: false,
    });
  }
}

function auditRun(
  lines: readonly string[],
  exit: CodexExit = EXIT_OK,
  expected: ExpectedGeneration = EXPECTED,
): AuditReport {
  const events = parseAll(lines);
  assertSnapshotAgrees(events, expected);
  return auditGeneration({ events, exit, damagedLines: 0 }, expected);
}

function auditFetchRun(
  lines: readonly string[],
  exit: CodexExit = EXIT_OK,
  taskId = FIXTURE_TASK_ID,
): AuditReport {
  const events = parseAll(lines);
  assertSnapshotAgrees(events);
  const report = auditFetch({ events, exit, damagedLines: 0 }, taskId);
  assert.equal(report.generationCalls ?? 0, snapshotGeneration(events).generationCalls);
  return report;
}

function assertFailed(
  report: AuditReport,
  failure: ErrorCode,
  generationCalls: number | null,
  label = `expected ${failure}`,
): void {
  assert.equal(report.failure, failure, label);
  assert.equal(report.generationCalls, generationCalls, label);
  assert.equal(report.receipt, null, label);
}

/** A call line whose item lacks one key. */
function without(line: string, key: "id" | "arguments"): string {
  const event = JSON.parse(line);
  delete event.item[key];
  return JSON.stringify(event);
}

/** The same item under an event type that neither starts nor completes it. */
function asUpdate(line: string): string {
  return JSON.stringify({ ...JSON.parse(line), type: "item.updated" });
}

/** A completed call line whose result content is replaced. */
function withContent(line: string, edit: (content: unknown[]) => unknown): string {
  const event = JSON.parse(line);
  event.item.result.content = edit(event.item.result.content);
  return JSON.stringify(event);
}

test("generationArgumentsMatch needs the three exact values and nothing else", () => {
  assert.equal(generationArgumentsMatch(ARGUMENTS, EXPECTED), true);
  const { seed: _seed, ...withoutSeed } = ARGUMENTS;
  const mismatches: unknown[] = [
    undefined,
    null,
    "arguments",
    [],
    {},
    withoutSeed,
    { ...ARGUMENTS, genres: [] },
    { ...ARGUMENTS, genres: undefined },
    { ...withoutSeed, genres: [] },
    { ...ARGUMENTS, seconds: "1" },
    { ...ARGUMENTS, seconds: 1.1 },
    { ...ARGUMENTS, seed: "20261226" },
    { ...ARGUMENTS, seed: 20261227 },
    { ...ARGUMENTS, caption: EXPECTED.description },
    { ...ARGUMENTS, caption: null },
    { ...ARGUMENTS, caption: {} },
    { ...ARGUMENTS, caption: { description: `${EXPECTED.description} ` } },
    { ...ARGUMENTS, caption: { ...ARGUMENTS.caption, lyrics: "" } },
  ];
  for (const actual of mismatches) {
    assert.equal(
      generationArgumentsMatch(actual, EXPECTED),
      false,
      JSON.stringify(actual),
    );
  }
});

test("auditGeneration passes the recorded run", () => {
  const report = auditRun(loadFixtureLines("generate"));
  assert.equal(report.failure, null);
  assert.equal(report.generationCalls, 1);
  assert.equal(report.taskId, FIXTURE_TASK_ID);
  assert.equal(report.recoverable, true);
  assert.equal(report.receipt?.sizeBytes, FIXTURE_WAV_BYTES);
  assert.equal(new URL(report.receipt.downloadUrl).hostname, FIXTURE_HOST);
});

/** The same item with other fields. */
function withItem(line: string, changes: Record<string, unknown>): string {
  const event = JSON.parse(line);
  return JSON.stringify({ ...event, item: { ...event.item, ...changes } });
}

test("a second generation is counted whatever the type of its item", () => {
  const second = generation({ id: "item_2", taskId: OTHER_TASK_ID });
  for (const type of ["app_tool_call", "tool_call", null]) {
    const lines = second.map((line) => withItem(line, { type }));
    const label = `type ${type}`;
    const report = auditRun([...loadFixtureLines("generate"), ...lines]);
    assertFailed(report, "GENERATION_COUNT_MISMATCH", 2, label);
    assert.equal(report.recoverable, false, label);
    const fetched = auditFetchRun([...loadFixtureLines("fetch"), ...lines]);
    assertFailed(fetched, "GENERATION_COUNT_MISMATCH", 1, label);
  }
});

/** The same lines with the tool names as the instruction sheets spell them. */
function underscored(lines: readonly string[]): string[] {
  return lines.map((line) => line.replace('"tool":"sound.', '"tool":"sound_'));
}

test("both audits judge a run with underscores in its tool names like the recorded one", () => {
  const generated = loadFixtureLines("generate");
  const fetched = loadFixtureLines("fetch");
  assert.notDeepEqual(underscored(generated), generated);
  assert.notDeepEqual(underscored(fetched), fetched);

  const generation = auditRun(underscored(generated));
  assert.equal(generation.failure, null);
  assert.deepEqual(generation, auditRun(generated));
  const fetch = auditFetchRun(underscored(fetched));
  assert.equal(fetch.failure, null);
  assert.deepEqual(fetch, auditFetchRun(fetched));
});

test("a generation call in each spelling counts as two", () => {
  const second = underscored(generation({ id: "item_2", taskId: OTHER_TASK_ID }));
  for (const [label, lines] of [
    ["another id", second],
    ["the same id", underscored(generation())],
  ] as const) {
    const report = auditRun(envelope([...generation(), ...lines]));
    assertFailed(report, "GENERATION_COUNT_MISMATCH", 2, label);
    assert.equal(report.recoverable, false, label);
  }
  assertFailed(auditFetchRun(envelope(second)), "GENERATION_COUNT_MISMATCH", 1);
});

test("auditGeneration reports a timeout and an output limit", () => {
  const lines = envelope(generation());
  assertFailed(auditRun(lines, { kind: "timeout" }), "TIMEOUT", 1);
  assertFailed(auditRun(lines, { kind: "output_limit" }), "CODEX_FAILED", 1);
});

test("auditGeneration needs exit code 0", () => {
  const lines = envelope(generation());
  for (const code of [3, 1, -1, null]) {
    const report = auditRun(lines, { kind: "exited", code });
    assertFailed(report, "CODEX_FAILED", 1, `exit code ${code}`);
  }
});

test("auditGeneration needs a completed turn and no failed one", () => {
  assertFailed(auditRun(envelope(generation(), { failed: true })), "CODEX_FAILED", 1);
  assertFailed(
    auditRun(envelope(generation(), { completed: false })),
    "CODEX_FAILED",
    1,
  );
});

test("auditGeneration rejects a run that used other agents", () => {
  for (const type of ["collab_tool_call", "sub_agent_activity"]) {
    for (const phase of ["started", "completed"]) {
      const line = JSON.stringify({ type: `item.${phase}`, item: { id: "item_9", type } });
      const report = auditRun(envelope([...generation(), line]));
      assertFailed(report, "UNEXPECTED_AGENT_ACTIVITY", 1, `${type} ${phase}`);
      assert.equal(report.recoverable, false);
      assert.equal(report.taskId, FIXTURE_TASK_ID);
    }
  }
});

test("auditGeneration needs a generation call", () => {
  const report = auditRun(envelope([]));
  assertFailed(report, "SOUND_TOOL_NOT_CALLED", 0);
  assert.equal(report.taskId, null);
  assert.equal(report.recoverable, false);
});

test("auditGeneration rejects a second generation call", () => {
  const second = generation({ id: "item_2", taskId: OTHER_TASK_ID });
  const report = auditRun(envelope([...generation(), ...second]));
  assertFailed(report, "GENERATION_COUNT_MISMATCH", 2);
  assert.equal(report.recoverable, false);
  assert.equal(report.taskId, null);
});

test("auditGeneration counts a second call that failed or never finished", () => {
  const failed = generation({ id: "item_2", status: "failed" });
  assertFailed(
    auditRun(envelope([...generation(), ...failed])),
    "GENERATION_COUNT_MISMATCH",
    2,
  );
  const [startedOnly = ""] = generation({ id: "item_2" });
  assertFailed(
    auditRun(envelope([...generation(), startedOnly])),
    "GENERATION_COUNT_MISMATCH",
    2,
  );
});

test("auditGeneration counts a call once however its events arrive", () => {
  const [, completedOnly = ""] = generation();
  assert.equal(auditRun(envelope([completedOnly])).failure, null);

  const [started = "", completed = ""] = generation();
  const updated = started.replace('"item.started"', '"item.updated"');
  const report = auditRun(envelope([started, updated, completed]));
  assert.equal(report.failure, null);
  assert.equal(report.generationCalls, 1);
});

test("auditGeneration counts a call under an event type it does not know", () => {
  const [second = ""] = generation({ id: "item_2" });
  const line = second.replace('"item.started"', '"item.failed"');
  const report = auditRun(envelope([...generation(), line]));
  assertFailed(report, "GENERATION_COUNT_MISMATCH", 2);
  assert.equal(report.recoverable, false);

  // Under the id of the first call it is one more event of that call.
  const [same = ""] = generation();
  const sameCall = same.replace('"item.started"', '"item.failed"');
  assert.equal(auditRun(envelope([...generation(), sameCall])).generationCalls, 1);
});

test("both audits count a reused item id once for each use", () => {
  const [started = "", completed = ""] = generation();
  const [startedAgain = "", completedAgain = ""] = generation({ taskId: OTHER_TASK_ID });
  const reused: Array<[string, string[], number]> = [
    ["two whole calls", [started, completed, startedAgain, completedAgain], 2],
    ["two starts, one end", [started, startedAgain, completed], 2],
    ["one start, two ends", [started, completed, completedAgain], 2],
    ["three ends", [completed, completedAgain, completed], 3],
    ["started again after its end", [started, completed, startedAgain], 2],
    ["a start after an end alone", [completed, startedAgain], 2],
    // The first end closes the open use, so the second one is a use of its own.
    ["two overlapping calls", [started, startedAgain, completed, completedAgain], 3],
    // An update opens a use, and a start always begins a new one.
    ["an update before the start", [asUpdate(started), started, completed], 2],
  ];
  for (const [label, lines, generationCalls] of reused) {
    const report = auditRun(envelope(lines));
    assertFailed(report, "GENERATION_COUNT_MISMATCH", generationCalls, label);
    assert.equal(report.recoverable, false, label);
    assert.equal(report.taskId, null, label);

    const fetched = auditFetchRun([...loadFixtureLines("fetch"), ...lines]);
    assertFailed(fetched, "GENERATION_COUNT_MISMATCH", generationCalls, label);
  }
});

test("an item id that names several task ids counts once for each of them", () => {
  const [started = "", completed = ""] = generation();
  const [, otherCompleted = ""] = generation({ taskId: OTHER_TASK_ID });
  const third = generation({ taskId: `audiogen_${"2".repeat(32)}` }).map(asUpdate);
  const otherText = { type: "text", text: `Task ID: ${OTHER_TASK_ID}` };
  const both = withContent(completed, (content) => [...content, otherText]);
  const runs: Array<[string, string[], number]> = [
    ["update, then end", [started, asUpdate(otherCompleted), completed], 2],
    ["end, then update", [started, completed, asUpdate(otherCompleted)], 2],
    [
      "three task ids",
      [started, asUpdate(otherCompleted), ...third, completed],
      3,
    ],
    ["both in the end", [started, both], 2],
    ["both in an update", [started, asUpdate(both), completed], 2],
  ];
  for (const [label, lines, generationCalls] of runs) {
    const report = auditRun(envelope(lines));
    assertFailed(report, "GENERATION_COUNT_MISMATCH", generationCalls, label);
    assert.equal(report.taskId, null, label);
    assert.equal(report.recoverable, false, label);
  }
});

test("an item id shared with another sound tool does not hide a generation", () => {
  const id = "item_9";
  const [, generated = ""] = generation({ id });
  for (const [label, lines] of [
    ["result call", resultCall({ id })],
    ["other tool", call(EXTEND, { id })],
  ] as const) {
    const [started = ""] = lines;
    const report = auditRun(envelope([...generation(), started, generated]));
    assertFailed(report, "GENERATION_COUNT_MISMATCH", 2, label);
    const fetched = auditFetchRun(envelope([started, generated]));
    assertFailed(fetched, "GENERATION_COUNT_MISMATCH", 1, label);
  }
});

test("any number of other events leaves a call counted once", () => {
  const lines = loadFixtureLines("generate");
  const start = lines.findIndex((line) => line.includes(GENERATE));
  const [started = "", completed = ""] = lines.slice(start);
  for (const [label, update] of [
    ["without a task id", asUpdate(started)],
    ["with the same task id", asUpdate(completed)],
  ] as const) {
    const report = auditRun([
      ...lines.slice(0, start + 1),
      update,
      update,
      ...lines.slice(start + 1, start + 2),
      update,
      ...lines.slice(start + 2),
    ]);
    assert.equal(report.failure, null, label);
    assert.equal(report.generationCalls, 1, label);
    assert.equal(report.recoverable, true, label);
  }
});

test("a reused item id of a result call for the task is allowed", () => {
  const twice = [...resultCall({ wav: null }), ...resultCall({ wav: wavAt("a.wav", 7) })];
  assert.equal(auditFetchRun(envelope(twice)).receipt?.sizeBytes, 7);
  const lines = [...generation({ wav: null }), ...twice];
  assert.equal(auditRun(envelope(lines)).receipt?.sizeBytes, 7);
});

test("a result call is as finished as the last use of its item id", () => {
  const first = resultCall({ id: "item_3" });
  const second = resultCall({ id: "item_4", wav: null });
  const [startedAgain = ""] = first;
  const lines = [...first, ...second, startedAgain];
  // The last result call has not completed: that is its row in the fetch table.
  assertFailed(auditFetchRun(envelope(lines)), "GENERATION_FAILED", 0);
  assertFailed(
    auditFetchRun(envelope([...first, startedAgain])),
    "GENERATION_FAILED",
    0,
    "a single id",
  );
  // For a generation, only completed result calls can bring the missing WAV.
  const generated = [...generation({ wav: null }), ...lines];
  assertFailed(auditRun(envelope(generated)), "OUTPUT_MISSING", 1);

  const finished = auditFetchRun(envelope([...first, ...second, ...first]));
  assert.equal(finished.failure, null);
});

test("a generation call without an id never passes auditGeneration", () => {
  const [started = "", completed = ""] = generation().map((line) => without(line, "id"));
  const lone = auditRun(envelope([completed]));
  assertFailed(lone, "UNEXPECTED_SOUND_CALL", 1, "alone");
  assert.equal(lone.recoverable, false);
  assert.equal(lone.taskId, FIXTURE_TASK_ID);

  // Nothing ties events without an id together, so each one is its own call.
  const runs: Array<[string, string[], number]> = [
    ["two events", [started, completed], 2],
    ["next to a normal call", [...generation(), completed], 2],
    ["two events next to a normal call", [...generation(), started, completed], 3],
  ];
  for (const [label, lines, generationCalls] of runs) {
    const report = auditRun(envelope(lines));
    assertFailed(report, "GENERATION_COUNT_MISMATCH", generationCalls, label);
    assert.equal(report.recoverable, false, label);
  }
});

test("another sound call without an id never passes auditGeneration", () => {
  for (const [label, lines] of [
    ["other tool", call(EXTEND)],
    ["result call for the same task", resultCall()],
  ] as const) {
    const [, completed = ""] = lines;
    const report = auditRun(envelope([...generation(), without(completed, "id")]));
    assertFailed(report, "UNEXPECTED_SOUND_CALL", 1, label);
    assert.equal(report.recoverable, false, label);
    assert.equal(report.taskId, FIXTURE_TASK_ID, label);
  }
});

test("auditGeneration needs the exact arguments", () => {
  const variants: Record<string, unknown> = {
    "one letter of the description": {
      ...ARGUMENTS,
      caption: { description: EXPECTED.description.replace("soft", "Soft") },
    },
    "an extra genres entry": { ...ARGUMENTS, genres: ["ambient"] },
    "seconds as text": { ...ARGUMENTS, seconds: "1" },
  };
  for (const [label, callArguments] of Object.entries(variants)) {
    const report = auditRun(envelope(generation({ arguments: callArguments })));
    assertFailed(report, "REQUEST_MISMATCH", 1, label);
    assert.equal(report.recoverable, false, label);
    assert.equal(report.taskId, FIXTURE_TASK_ID, label);
  }
});

test("auditGeneration rejects arguments that changed between two events", () => {
  const changed = { arguments: { ...ARGUMENTS, seed: EXPECTED.seed + 1 } };
  const [started = "", completed = ""] = generation();
  const [changedStarted = "", changedCompleted = ""] = generation(changed);
  for (const lines of [
    [changedStarted, completed],
    [started, changedCompleted],
  ]) {
    const report = auditRun(envelope(lines));
    assertFailed(report, "REQUEST_MISMATCH", 1);
    assert.equal(report.recoverable, false);
  }
});

test("auditGeneration skips an event that does not state its arguments", () => {
  const [started = "", completed = ""] = generation();
  for (const lines of [
    [started, without(completed, "arguments")],
    [without(started, "arguments"), completed],
  ]) {
    const report = auditRun(envelope(lines));
    assert.equal(report.failure, null);
    assert.equal(report.recoverable, true);
  }

  const [, completedNull = ""] = generation({ arguments: null });
  const mismatches: Array<[string, string[]]> = [
    ["completed null", [started, completedNull]],
    ["none at all", [started, completed].map((line) => without(line, "arguments"))],
  ];
  for (const [label, lines] of mismatches) {
    const report = auditRun(envelope(lines));
    assertFailed(report, "REQUEST_MISMATCH", 1, label);
    assert.equal(report.recoverable, false, label);
  }
});

test("both audits skip a result call event that does not state its arguments", () => {
  const [started = "", completed = ""] = resultCall();
  const [, completedNull = ""] = resultCall({ arguments: null });
  const runs: Array<[string, string[], ErrorCode | null]> = [
    ["completed without", [started, without(completed, "arguments")], null],
    ["started without", [without(started, "arguments"), completed], null],
    ["completed null", [started, completedNull], "UNEXPECTED_SOUND_CALL"],
    [
      "none at all",
      [started, completed].map((line) => without(line, "arguments")),
      "UNEXPECTED_SOUND_CALL",
    ],
  ];
  for (const [label, lines, failure] of runs) {
    assert.equal(auditFetchRun(envelope(lines)).failure, failure, `fetch: ${label}`);
    const generated = auditRun(envelope([...generation(), ...lines]));
    assert.equal(generated.failure, failure, `generate: ${label}`);
  }
});

test("auditGeneration needs the generation call to complete", () => {
  for (const status of ["failed", "in_progress", "cancelled"]) {
    assertFailed(
      auditRun(envelope(generation({ status }))),
      "GENERATION_FAILED",
      1,
      status,
    );
  }
  const [started = ""] = generation();
  assertFailed(auditRun(envelope([started])), "GENERATION_FAILED", 1, "started only");
});

test("auditGeneration rejects other sound calls", () => {
  const extend = call(EXTEND, { id: "item_2" });
  assertFailed(
    auditRun(envelope([...generation(), ...extend])),
    "UNEXPECTED_SOUND_CALL",
    1,
  );
  const [startedOnly = ""] = extend;
  assertFailed(
    auditRun(envelope([startedOnly, ...generation()])),
    "UNEXPECTED_SOUND_CALL",
    1,
  );
});

test("auditGeneration rejects a result call for another task", () => {
  for (const callArguments of [
    { task_id: OTHER_TASK_ID },
    { task_id: null },
    {},
    null,
    FIXTURE_TASK_ID,
  ]) {
    const lines = [...generation(), ...resultCall({ arguments: callArguments })];
    assertFailed(
      auditRun(envelope(lines)),
      "UNEXPECTED_SOUND_CALL",
      1,
      JSON.stringify(callArguments),
    );
  }

  // One wrong call is enough, wherever it stands among right ones.
  const wrong = resultCall({ id: "item_3", arguments: { task_id: OTHER_TASK_ID } });
  const lines = [...generation(), ...wrong, ...resultCall({ id: "item_4" })];
  assertFailed(auditRun(envelope(lines)), "UNEXPECTED_SOUND_CALL", 1);
});

test("auditGeneration rejects any result call while the task id is unknown", () => {
  const lines = [...generation({ taskId: null }), ...resultCall()];
  assertFailed(auditRun(envelope(lines)), "UNEXPECTED_SOUND_CALL", 1);
});

test("auditGeneration allows extra arguments on a result call for its task", () => {
  const lines = [
    ...generation(),
    ...resultCall({ arguments: { task_id: FIXTURE_TASK_ID, wait: true } }),
  ];
  assert.equal(auditRun(envelope(lines)).failure, null);
});

test("auditGeneration needs exactly one WAV in the result", () => {
  const none = auditRun(envelope(generation({ wav: null })));
  assertFailed(none, "OUTPUT_MISSING", 1);
  assert.equal(none.taskId, FIXTURE_TASK_ID);
  assert.equal(none.recoverable, true);

  const [started = "", completed = ""] = generation();
  const twice = withContent(completed, (content) => [content[0], ...content]);
  assertFailed(auditRun(envelope([started, twice])), "OUTPUT_MISSING", 1);

  // A later result does not settle which of the two was the right one.
  assertFailed(
    auditRun(envelope([started, twice, ...resultCall()])),
    "OUTPUT_MISSING",
    1,
  );
});

test("auditGeneration needs a usable size and link on the WAV", () => {
  const badWavs = [
    wavAt("a.wav", 0),
    wavAt("a.wav", -1),
    wavAt("a.wav", 1.5),
    wavAt("a.wav", Number.MAX_SAFE_INTEGER + 1),
    { size: 1000, url: "" },
  ];
  for (const wav of badWavs) {
    const report = auditRun(envelope(generation({ wav })));
    assertFailed(report, "OUTPUT_MISSING", 1, JSON.stringify(wav));
    assert.equal(report.recoverable, true);
  }

  const [started = "", completed = ""] = generation();
  const link = { type: "resource_link", mimeType: "audio/wav", size: 1000 };
  const text = { type: "text", text: `Task ID: ${FIXTURE_TASK_ID}` };
  for (const item of [
    link,
    { ...link, _meta: null },
    { ...link, _meta: {} },
    { ...link, _meta: { "openai/downloadUrl": 1 } },
    { ...link, size: "1000", _meta: { "openai/downloadUrl": wavAt("a.wav").url } },
    { ...link, mimeType: "audio/mpeg", _meta: { "openai/downloadUrl": wavAt("a").url } },
    { ...link, type: "resource", _meta: { "openai/downloadUrl": wavAt("a.wav").url } },
  ]) {
    const line = withContent(completed, () => [item, text]);
    assertFailed(
      auditRun(envelope([started, line])),
      "OUTPUT_MISSING",
      1,
      JSON.stringify(item),
    );
  }
});

test("auditGeneration needs the task id text", () => {
  const report = auditRun(envelope(generation({ taskId: null })));
  assertFailed(report, "OUTPUT_MISSING", 1);
  assert.equal(report.taskId, null);
  assert.equal(report.recoverable, false);
});

test("auditGeneration takes the WAV of a later result call for the same task", () => {
  const wav = wavAt("later.wav", 4321);
  const report = auditRun(
    envelope([...generation({ wav: null }), ...resultCall({ wav })]),
  );
  assert.deepEqual(report, {
    generationCalls: 1,
    taskId: FIXTURE_TASK_ID,
    recoverable: true,
    failure: null,
    receipt: { downloadUrl: wav.url, sizeBytes: wav.size },
    otherToolActivity: false,
    detail: null,
  });
});

test("auditGeneration takes the last completed result call, not a failed one", () => {
  const lines = [
    ...generation({ wav: null }),
    ...resultCall({ id: "item_2", wav: wavAt("first.wav", 1) }),
    ...resultCall({ id: "item_3", wav: wavAt("second.wav", 2) }),
    ...resultCall({ id: "item_4", status: "failed" }),
  ];
  const report = auditRun(envelope(lines));
  assert.equal(report.failure, null);
  assert.equal(report.receipt?.sizeBytes, 2);

  const lastIsEmpty = [...lines, ...resultCall({ id: "item_5", wav: null })];
  assertFailed(auditRun(envelope(lastIsEmpty)), "OUTPUT_MISSING", 1);
});

test("auditGeneration reads the task id of a queued generation", () => {
  const wav = wavAt("later.wav", 4321);
  const queued = generation({ queued: true });
  const polled = resultCall({ id: "item_2", queued: true });
  const finished = resultCall({ id: "item_3", wav });
  assert.deepEqual(auditRun(envelope([...queued, ...polled, ...finished])), {
    generationCalls: 1,
    taskId: FIXTURE_TASK_ID,
    recoverable: true,
    failure: null,
    receipt: { downloadUrl: wav.url, sizeBytes: wav.size },
    otherToolActivity: false,
    detail: null,
  });

  const unfinished = auditRun(envelope([...queued, ...polled]));
  assertFailed(unfinished, "OUTPUT_MISSING", 1);
  assert.equal(unfinished.recoverable, true);
  assert.equal(unfinished.taskId, FIXTURE_TASK_ID);
});

/** Result calls for the wanted task, by the task that the result itself names. */
function resultsByNamedTask(): Array<[string, string[], ErrorCode | null]> {
  const [started = "", completed = ""] = resultCall();
  const otherText = { type: "text", text: `Task ID: ${OTHER_TASK_ID}` };
  return [
    ["another task", resultCall({ taskId: OTHER_TASK_ID }), "OUTPUT_MISSING"],
    [
      "the wanted task and another one",
      [started, withContent(completed, (content) => [...content, otherText])],
      "OUTPUT_MISSING",
    ],
    ["the wanted task", [started, completed], null],
    ["no task", resultCall({ taskId: null }), null],
  ];
}

test("auditGeneration refuses a later result that names another task", () => {
  for (const [label, lines, failure] of resultsByNamedTask()) {
    const report = auditRun(envelope([...generation({ queued: true }), ...lines]));
    assert.equal(report.failure, failure, label);
    assert.equal(report.receipt === null, failure !== null, label);
    assert.equal(report.generationCalls, 1, label);
    assert.equal(report.taskId, FIXTURE_TASK_ID, label);
    assert.equal(report.recoverable, true, label);
  }
});

test("auditFetch refuses a result that names another task", () => {
  for (const [label, lines, failure] of resultsByNamedTask()) {
    const report = auditFetchRun(envelope(lines));
    assert.equal(report.failure, failure, label);
    assert.equal(report.receipt === null, failure !== null, label);
    assert.equal(report.generationCalls, 0, label);
    assert.equal(report.taskId, FIXTURE_TASK_ID, label);
    assert.equal(report.recoverable, true, label);
  }
});

test("auditGeneration prefers the WAV of the generation call itself", () => {
  const lines = [
    ...generation({ wav: wavAt("own.wav", 10) }),
    ...resultCall({ wav: wavAt("later.wav", 20) }),
  ];
  assert.equal(auditRun(envelope(lines)).receipt?.sizeBytes, 10);
});

test("recoverable follows the generation call, not the verdict", () => {
  const timeout: CodexExit = { kind: "timeout" };
  const finished = envelope(generation(), { completed: false });
  const done = auditRun(finished, timeout);
  assertFailed(done, "TIMEOUT", 1);
  assert.equal(done.recoverable, true);
  assert.equal(done.taskId, FIXTURE_TASK_ID);

  const [started = ""] = generation();
  const running = auditRun(envelope([started], { completed: false }), timeout);
  assertFailed(running, "TIMEOUT", 1);
  assert.equal(running.recoverable, false);
  assert.equal(running.taskId, null);

  const extended = auditRun(
    envelope([...generation(), ...call(EXTEND, { id: "item_2" })]),
  );
  assert.equal(extended.failure, "UNEXPECTED_SOUND_CALL");
  assert.equal(extended.recoverable, true);
});

test("a run without a single event has an unknown number of generation calls", () => {
  const exit: CodexExit = { kind: "exited", code: 1 };
  const report = auditRun([], exit);
  assertFailed(report, "CODEX_FAILED", null);
  assert.equal(report.taskId, null);
  assert.equal(report.recoverable, false);
  assertFailed(auditRun([]), "CODEX_FAILED", null, "exit code 0");
  assertFailed(auditRun([], { kind: "timeout" }), "TIMEOUT", null);
  assertFailed(auditFetchRun([], exit), "CODEX_FAILED", null, "fetch");

  const [threadStarted = ""] = envelope([]);
  assertFailed(auditRun([threadStarted], exit), "CODEX_FAILED", 0, "one event");
});

/** One event that names the generation tool in a way that is not counted. */
const TRACE_LINES: readonly string[] = [
  { type: "mcp_tool_call", server: "sound", tool: "generate_audio" },
  { type: "mcp_tool_call", server: "node_repl", tool: "sound.generate_audio" },
  { type: "mcp_tool_call", server: "codex_apps", tool: "audio.generate_audio" },
  // Sound calls, but not of the tool that is asked for.
  { type: "mcp_tool_call", server: "codex_apps", tool: "sound.generate_audio_v2" },
  { type: "mcp_tool_call", server: "codex_apps", tool: "sound_generate_audio_v2" },
  { type: "tool_call", tool: "mcp__codex_apps__sound__generate_audio" },
  { tool: "sound_generate_audio" },
].map((item) =>
  JSON.stringify({ type: "item.completed", item: { id: "item_trace", ...item } }),
);

/** Runs whose events do not show every generation call that may have been made. */
const UNCOUNTABLE_RUNS: ReadonlyArray<{
  readonly label: string;
  readonly lines?: readonly string[];
  readonly exit?: CodexExit;
  readonly damagedLines?: number;
  readonly failure: ErrorCode;
}> = [
  {
    label: "another agent",
    lines: [AGENT_LINE],
    failure: "UNEXPECTED_AGENT_ACTIVITY",
  },
  { label: "a damaged line", damagedLines: 1, failure: "CODEX_FAILED" },
  {
    label: "the output limit",
    exit: { kind: "output_limit" },
    failure: "CODEX_FAILED",
  },
  ...TRACE_LINES.map((line) => ({
    label: line,
    lines: [line],
    failure: "GENERATION_COUNT_MISMATCH" as const,
  })),
];

/** Every ending of such a run, in a stream that holds `lines` as well. */
function uncountableRuns(
  lines: readonly string[],
): Array<{ label: string; facts: CodexRunFacts; failure: ErrorCode }> {
  return UNCOUNTABLE_RUNS.map(
    ({ label, lines: others = [], exit = EXIT_OK, damagedLines = 0, failure }) => ({
      label,
      facts: { events: parseAll(envelope([...others, ...lines])), exit, damagedLines },
      failure,
    }),
  );
}

test("auditGeneration does not report 0 calls when one may have gone unseen", () => {
  for (const { label, facts, failure } of uncountableRuns([])) {
    const report = auditGeneration(facts, EXPECTED);
    assertFailed(report, failure, null, label);
    assert.equal(report.taskId, null, label);
    assert.equal(report.recoverable, false, label);
    // The snapshot goes on counting what it recognizes.
    assert.equal(snapshotGeneration(facts.events).generationCalls, 0, label);
  }
  for (const { label, facts, failure } of uncountableRuns(generation())) {
    const report = auditGeneration(facts, EXPECTED);
    assertFailed(report, failure, 1, label);
    assert.equal(report.taskId, FIXTURE_TASK_ID, label);
    assert.equal(
      report.recoverable,
      snapshotGeneration(facts.events, EXPECTED).recoverable,
      label,
    );
  }
});

test("auditFetch does not report 0 calls when one may have gone unseen", () => {
  // With and without a result call that is just as requested.
  for (const lines of [[], resultCall()]) {
    for (const { label, facts, failure } of uncountableRuns(lines)) {
      const report = auditFetch(facts, FIXTURE_TASK_ID);
      assertFailed(report, failure, null, label);
      assert.equal(report.taskId, FIXTURE_TASK_ID, label);
      assert.equal(report.recoverable, true, label);
    }
  }
  for (const { label, facts, failure } of uncountableRuns(generation())) {
    assertFailed(auditFetch(facts, FIXTURE_TASK_ID), failure, 1, label);
  }
});

test("neither audit reports 0 calls after a call of another Sound tool", () => {
  const timeout: CodexExit = { kind: "timeout" };
  for (const tool of [EXTEND, "sound_extend_audio", "sound.generateAudio"]) {
    const other = call(tool, { id: "item_5" });
    // Whether it has finished or only begun.
    for (const lines of [other, other.slice(0, 1)]) {
      assertFailed(auditRun(envelope(lines)), "SOUND_TOOL_NOT_CALLED", null, tool);
      assertFailed(auditRun(envelope(lines), timeout), "TIMEOUT", null, tool);
      const next = envelope([...generation(), ...lines]);
      assertFailed(auditRun(next), "UNEXPECTED_SOUND_CALL", 1, tool);

      for (const fetched of [lines, [...resultCall(), ...lines]]) {
        const run = envelope(fetched);
        assertFailed(auditFetchRun(run), "UNEXPECTED_SOUND_CALL", null, tool);
        assertFailed(auditFetchRun(run, timeout), "TIMEOUT", null, tool);
      }
      assertFailed(auditFetchRun(next), "GENERATION_COUNT_MISMATCH", 1, tool);
    }
  }
  // A result call is a Sound call, too, but one that is known to generate nothing.
  assertFailed(auditRun(envelope(resultCall())), "SOUND_TOOL_NOT_CALLED", 0);
});

test("the trace of an uncounted generation ranks right after a run that failed", () => {
  const [trace = ""] = TRACE_LINES;
  const wrong = generation({ arguments: { ...ARGUMENTS, seed: 1 }, status: "failed" });
  const extend = call(EXTEND, { id: "item_3" });
  const lines = [trace, ...wrong, ...extend];
  assertFailed(auditRun(envelope(lines)), "GENERATION_COUNT_MISMATCH", 1);
  assertFailed(auditRun(envelope(lines), { kind: "timeout" }), "TIMEOUT", 1);
  assertFailed(
    auditRun(envelope([...lines, AGENT_LINE])),
    "UNEXPECTED_AGENT_ACTIVITY",
    1,
  );

  const good = auditRun(envelope([...generation(), trace]));
  assertFailed(good, "GENERATION_COUNT_MISMATCH", 1, "next to the requested call");
  assert.equal(good.recoverable, true);

  const fetched = [trace, ...resultCall({ status: "failed" }), ...extend];
  assertFailed(auditFetchRun(envelope(fetched)), "GENERATION_COUNT_MISMATCH", null);
  assertFailed(
    auditFetchRun(envelope([...fetched, AGENT_LINE])),
    "UNEXPECTED_AGENT_ACTIVITY",
    null,
  );
});

test("a stream that was read completely and shows no call counts 0", () => {
  const cut = envelope([], { completed: false });
  const runs: Array<[string, string[], CodexExit, ErrorCode]> = [
    ["a clean run", envelope([]), EXIT_OK, "SOUND_TOOL_NOT_CALLED"],
    ["a timeout", cut, { kind: "timeout" }, "TIMEOUT"],
    ["an exit code", cut, { kind: "exited", code: 1 }, "CODEX_FAILED"],
    ["a failed turn", envelope([], { failed: true }), EXIT_OK, "CODEX_FAILED"],
  ];
  for (const [label, lines, exit, failure] of runs) {
    assertFailed(auditRun(lines, exit), failure, 0, `generate: ${label}`);
    assertFailed(auditFetchRun(lines, exit), failure, 0, `fetch: ${label}`);
  }
});

test("auditGeneration reports the first violation in the fixed order", () => {
  const exitThree: CodexExit = { kind: "exited", code: 3 };
  const wrongArguments = { ...ARGUMENTS, seed: 1 };
  const extend = call(EXTEND, { id: "item_other" });
  const bad = generation({ arguments: wrongArguments, status: "failed" });
  const badTwice = [...bad, ...generation({ id: "item_2", arguments: wrongArguments })];
  // Every step repairs only what the step before it reported.
  const steps: Array<[ErrorCode, number, string[], CodexExit]> = [
    ["TIMEOUT", 2, [AGENT_LINE, ...badTwice, ...extend], { kind: "timeout" }],
    ["CODEX_FAILED", 2, [AGENT_LINE, ...badTwice, ...extend], exitThree],
    ["UNEXPECTED_AGENT_ACTIVITY", 2, [AGENT_LINE, ...badTwice, ...extend], EXIT_OK],
    ["GENERATION_COUNT_MISMATCH", 2, [...badTwice, ...extend], EXIT_OK],
    ["REQUEST_MISMATCH", 1, [...bad, ...extend], EXIT_OK],
    ["GENERATION_FAILED", 1, [...generation({ status: "failed" }), ...extend], EXIT_OK],
    ["UNEXPECTED_SOUND_CALL", 1, [...generation({ wav: null }), ...extend], EXIT_OK],
    ["OUTPUT_MISSING", 1, generation({ wav: null }), EXIT_OK],
  ];
  for (const [failure, generationCalls, lines, exit] of steps) {
    assertFailed(auditRun(envelope(lines), exit), failure, generationCalls, failure);
  }
  assertFailed(auditRun(envelope(extend)), "SOUND_TOOL_NOT_CALLED", null);
});

test("both audits report that Codex used other tools, without failing the run", () => {
  const generated = loadFixtureLines("generate");
  const fetched = loadFixtureLines("fetch");
  assert.equal(auditRun(generated).otherToolActivity, false);
  assert.equal(auditFetchRun(fetched).otherToolActivity, false);

  for (const item of [
    { type: "command_execution", command: "ls", status: "completed" },
    { type: "file_change", changes: [], status: "completed" },
    { type: "web_search", query: "x" },
    { type: "mcp_tool_call", server: "files", tool: "read", status: "completed" },
    { type: "mcp_tool_call", server: "codex_apps", tool: "drive.search" },
    { type: "tool_call", tool: "image_generation", status: "completed" },
    { type: "something_new" },
  ]) {
    const label = JSON.stringify(item);
    const line = JSON.stringify({ type: "item.completed", item: { id: "x", ...item } });
    // Before the last event, which is the end of the turn.
    const insert = (lines: string[]): string[] => [
      ...lines.slice(0, -1),
      line,
      ...lines.slice(-1),
    ];
    assert.deepEqual(
      auditRun(insert(generated)),
      { ...auditRun(generated), otherToolActivity: true },
      label,
    );
    assert.deepEqual(
      auditFetchRun(insert(fetched)),
      { ...auditFetchRun(fetched), otherToolActivity: true },
      label,
    );
  }

  // Whatever else is wrong with the run.
  const command = JSON.stringify({
    type: "item.started",
    item: { type: "command_execution" },
  });
  const timeout: CodexExit = { kind: "timeout" };
  assert.equal(auditRun(envelope([command]), timeout).otherToolActivity, true);
  assert.equal(auditFetchRun(envelope([command]), timeout).otherToolActivity, true);
});

/** The lines of a call whose end is replaced by a failure like this one. */
function failedCall(
  [started = "", completed = ""]: string[],
  failure: { error?: unknown; result?: unknown },
): string[] {
  const fields = { error: null, result: null, ...failure, status: "failed" };
  return [started, withItem(completed, fields)];
}

const CALL_FAILURE = "The Sound tool refused this request";
const CONTENT_FAILURE = {
  content: [
    { type: "text", text: "First line" },
    { type: "resource_link", text: "not a text entry" },
    { type: "text", text: 7 },
    { type: "text", text: "Second line" },
  ],
};
const TURN_FAILURE = "Selected model is at capacity.";

function turnFailed(error: unknown): string {
  return JSON.stringify({ type: "turn.failed", error });
}

test("both audits report what the failed call says, if it is the requested one", () => {
  const cases: Array<[label: string, failure: object, detail: string | null]> = [
    ["an error", { error: { message: CALL_FAILURE } }, CALL_FAILURE],
    [
      "an error and a content",
      { error: { message: CALL_FAILURE }, result: CONTENT_FAILURE },
      CALL_FAILURE,
    ],
    ["a content", { result: CONTENT_FAILURE }, "First line\nSecond line"],
    [
      "an error without a text",
      { error: { message: 7 }, result: CONTENT_FAILURE },
      "First line\nSecond line",
    ],
    ["nothing", {}, null],
    ["an error that is only a text", { error: CALL_FAILURE }, null],
  ];
  for (const [label, failure, detail] of cases) {
    const generated = auditRun(envelope(failedCall(generation(), failure)));
    assertFailed(generated, "GENERATION_FAILED", 1, label);
    assert.equal(generated.detail, detail, label);
    const fetched = auditFetchRun(envelope(failedCall(resultCall(), failure)));
    assertFailed(fetched, "GENERATION_FAILED", 0, label);
    assert.equal(fetched.detail, detail, label);
  }
});

test("a failed call that was not requested like this is not quoted", () => {
  const failure = { error: { message: CALL_FAILURE } };
  const wrongSeed = { arguments: { ...ARGUMENTS, seed: 1 } };
  const changed = generation(wrongSeed);
  const [started = ""] = generation();
  const second = generation({ id: "item_2", taskId: OTHER_TASK_ID });
  const noArguments = generation().map((line) => without(line, "arguments"));
  for (const [label, lines] of [
    ["other arguments", failedCall(changed, failure)],
    ["arguments that changed", failedCall([started, changed[1] ?? ""], failure)],
    ["no arguments", failedCall(noArguments, failure)],
    ["one of two generations", [...failedCall(generation(), failure), ...second]],
    ["another Sound tool", failedCall(call(EXTEND), failure)],
    ["a call that did not fail", [started, withItem(generation()[1] ?? "", failure)]],
  ] as const) {
    assert.equal(auditRun(envelope(lines)).detail, null, label);
  }

  const extra = { task_id: FIXTURE_TASK_ID, note: "x" };
  for (const [label, lines] of [
    ["another task", failedCall(resultCall({ arguments: { task_id: OTHER_TASK_ID } }), failure)],
    ["more arguments", failedCall(resultCall({ arguments: extra }), failure)],
    ["not the last call", [...failedCall(resultCall(), failure), ...resultCall({ id: "item_3" })]],
    ["a generation", failedCall(generation(), failure)],
  ] as const) {
    assert.equal(auditFetchRun(envelope(lines)).detail, null, label);
  }
});

test("without a text of the call, both audits report why the turn failed", () => {
  const other = turnFailed({ message: "a later one" });
  const failure = { error: { message: CALL_FAILURE } };
  const wrong = generation({ arguments: { ...ARGUMENTS, seed: 1 } });
  const cases: Array<[label: string, lines: string[], detail: string | null]> = [
    ["no call", [turnFailed({ message: TURN_FAILURE }), other], TURN_FAILURE],
    [
      "a call that is not quoted",
      [...failedCall(wrong, failure), turnFailed({ message: TURN_FAILURE })],
      TURN_FAILURE,
    ],
    [
      "a failed call without a text",
      [
        ...failedCall(generation(), {}),
        ...failedCall(resultCall(), {}),
        turnFailed({ message: TURN_FAILURE }),
      ],
      TURN_FAILURE,
    ],
    ["no message", [turnFailed({ code: 1 }), other], null],
    ["a message that is not a text", [turnFailed({ message: 7 })], null],
    ["no error", [turnFailed(null)], null],
  ];
  for (const [label, lines, detail] of cases) {
    assert.equal(auditRun(envelope(lines)).detail, detail, label);
    assert.equal(auditFetchRun(envelope(lines)).detail, detail, label);
  }

  // The call that failed says more than the turn that ended because of it.
  const both = turnFailed({ message: TURN_FAILURE });
  const generated = envelope([...failedCall(generation(), failure), both]);
  assert.equal(auditRun(generated).detail, CALL_FAILURE);
  const fetched = envelope([...failedCall(resultCall(), failure), both]);
  assert.equal(auditFetchRun(fetched).detail, CALL_FAILURE);
});

/** How both audits explain a turn that failed with this message. */
function explainTurn(message: string): string | null {
  const lines = envelope([turnFailed({ message })], { completed: false });
  const { detail } = auditRun(lines);
  assert.equal(auditFetchRun(lines).detail, detail, message);
  return detail;
}

// The words of Codex CLI 0.180.0, and what is reported of them.
const USAGE_LIMIT = "You\u2019ve hit your usage limit";
const KNOWN_TURN_FAILURES: ReadonlyArray<[beginning: string, detail: string]> = [
  [USAGE_LIMIT, USAGE_LIMIT],
  ["Your workspace is out of credits.", "Your workspace is out of credits."],
  ["You hit your spend cap set ", "You hit your spend cap set"],
  [
    "Quota exceeded. Check your plan and billing details.",
    "Quota exceeded. Check your plan and billing details.",
  ],
  [
    "To use Codex with your ChatGPT plan, upgrade to Plus: ",
    "To use Codex with your ChatGPT plan, upgrade to Plus",
  ],
  ["Selected model is at capacity.", "Selected model is at capacity."],
  [
    "Policy-restricted capacity is unavailable.",
    "Policy-restricted capacity is unavailable.",
  ],
  ["Flex capacity unavailable.", "Flex capacity unavailable."],
  [
    "We\u2019re currently experiencing high demand",
    "We\u2019re currently experiencing high demand",
  ],
  [
    "Codex ran out of room in the model's context window.",
    "Codex ran out of room in the model's context window.",
  ],
  ["exceeded retry limit, last status: ", "exceeded retry limit"],
];

test("a known failure of the turn is reported in the plugin's own words", () => {
  assert.deepEqual(
    TURN_FAILURE_BEGINNINGS,
    KNOWN_TURN_FAILURES.map(([beginning]) => beginning),
  );
  for (const [beginning, detail] of KNOWN_TURN_FAILURES) {
    for (const rest of ["", "MARKER", " MARKER\norg-MARKER, request id: MARKER"]) {
      assert.equal(explainTurn(`${beginning}${rest}`), detail, beginning);
    }
  }
});

test("of the rest of a known failure, only a time or a status is reported", () => {
  const cases: Array<[message: string, detail: string]> = [
    [
      `${USAGE_LIMIT}. Upgrade to Pro or try again at 3:05 PM.`,
      `${USAGE_LIMIT} (try again at 3:05 PM)`,
    ],
    [
      `${USAGE_LIMIT}. Try again at Dec 28th, 2026 3:05 PM.`,
      `${USAGE_LIMIT} (try again at Dec 28th, 2026 3:05 PM)`,
    ],
    [
      "You hit your spend cap set by MARKER. Try again at 11:59 AM. MARKER",
      "You hit your spend cap set (try again at 11:59 AM)",
    ],
    [`${USAGE_LIMIT}. Try again at MARKER 3:05 PM.`, USAGE_LIMIT],
    [`${USAGE_LIMIT}. Try again at 3:05 PM MARKER.`, USAGE_LIMIT],
    [`${USAGE_LIMIT}. Try again later.`, USAGE_LIMIT],
    [
      "exceeded retry limit, last status: 429, request id: abc",
      "exceeded retry limit, last status: 429",
    ],
    [
      "exceeded retry limit, last status: 429 Too Many Requests",
      "exceeded retry limit, last status: 429",
    ],
    ["exceeded retry limit, last status: 4290", "exceeded retry limit"],
    ["exceeded retry limit, last status: MARKER 429", "exceeded retry limit"],
  ];
  for (const [message, detail] of cases) {
    assert.equal(explainTurn(message), detail, message);
  }
});

test("any other failure of the turn is not reported", () => {
  for (const message of [
    // Holds the id of an account.
    "rate limit exceeded: Rate limit reached for organization org-abc",
    "stream disconnected before completion: MARKER",
    "unexpected status 400 Bad Request: MARKER",
    "Incomplete response returned, reason: MARKER",
    "turn failed",
    "The disk is full",
    "",
    ...KNOWN_TURN_FAILURES.flatMap(([beginning]) => [
      `Error: ${beginning}`,
      ` ${beginning}`,
      `\n${beginning}`,
      beginning.slice(0, -2),
    ]),
    // A straight apostrophe where the CLI writes a curly one, and the reverse.
    "You've hit your usage limit",
    "We're currently experiencing high demand",
    "Codex ran out of room in the model\u2019s context window.",
    "you\u2019ve hit your usage limit",
  ]) {
    assert.equal(explainTurn(message), null, JSON.stringify(message));
  }
});

test("what the model of Codex wrote is never reported", () => {
  const secret = "text of a private file";
  const written = [
    { type: "agent_message", text: secret, phase: "final_answer" },
    { type: "reasoning", text: secret },
    { type: "error", message: secret },
    { type: "command_execution", aggregated_output: secret, status: "failed" },
  ].map((item) => JSON.stringify({ type: "item.completed", item: { id: "x", ...item } }));
  for (const lines of [
    envelope(written),
    envelope(written, { completed: false }),
    envelope([...written, ...generation(), ...resultCall()]),
  ]) {
    assert.equal(auditRun(lines).detail, null);
    assert.equal(auditFetchRun(lines).detail, null);
  }
  for (const name of ["generate", "fetch"] as const) {
    assert.equal(auditRun(loadFixtureLines(name)).detail, null, name);
    assert.equal(auditFetchRun(loadFixtureLines(name)).detail, null, name);
  }
});

test("a damaged event line fails both audits", () => {
  const generated = {
    events: parseAll(loadFixtureLines("generate")),
    exit: EXIT_OK,
    damagedLines: 1,
  };
  const report = auditGeneration(generated, EXPECTED);
  assertFailed(report, "CODEX_FAILED", 1);
  assert.equal(report.recoverable, true);
  assert.equal(report.taskId, FIXTURE_TASK_ID);

  const fetched = {
    events: parseAll(loadFixtureLines("fetch")),
    exit: EXIT_OK,
    damagedLines: 1,
  };
  const fetchReport = auditFetch(fetched, FIXTURE_TASK_ID);
  assertFailed(fetchReport, "CODEX_FAILED", null);
  assert.equal(fetchReport.recoverable, true);
  assert.equal(fetchReport.taskId, FIXTURE_TASK_ID);

  // It ranks with the other CODEX_FAILED causes: after a timeout, before agents.
  const exit: CodexExit = { kind: "timeout" };
  assert.equal(auditGeneration({ ...generated, exit }, EXPECTED).failure, "TIMEOUT");
  assert.equal(auditFetch({ ...fetched, exit }, FIXTURE_TASK_ID).failure, "TIMEOUT");
  const events = parseAll(envelope([AGENT_LINE, ...generation()]));
  assert.equal(
    auditGeneration({ ...generated, events }, EXPECTED).failure,
    "CODEX_FAILED",
  );
});

const ANY_EVENT_TYPE = ["item.started", "item.completed", "item.unheard_of", "surprise"];

function underAnyEventType(items: readonly unknown[]): string[] {
  return items.flatMap((item) =>
    ANY_EVENT_TYPE.map((type) => JSON.stringify({ type, item })),
  );
}

test("the audits ignore malformed items that are not sound calls", () => {
  const malformed = underAnyEventType([
    null,
    1,
    "item",
    [],
    {},
    { type: "mcp_tool_call" },
    { type: "mcp_tool_call", server: "codex_apps", tool: 1, id: "item_7" },
  ]);

  const generated = auditRun([...malformed, ...loadFixtureLines("generate")]);
  assert.equal(generated.failure, null);
  assert.equal(generated.generationCalls, 1);
  assert.equal(
    auditFetchRun([...malformed, ...loadFixtureLines("fetch")]).failure,
    null,
  );
});

test("the audits count every generation event that has no usable id", () => {
  const item = { type: "mcp_tool_call", server: "codex_apps", tool: GENERATE };
  const lines = underAnyEventType([item, { ...item, id: 7 }, { ...item, id: "" }]);
  assert.equal(lines.length, 12);

  const generated = auditRun([...lines, ...loadFixtureLines("generate")]);
  assertFailed(generated, "GENERATION_COUNT_MISMATCH", 13);
  assert.equal(generated.recoverable, false);

  const fetched = auditFetchRun([...lines, ...loadFixtureLines("fetch")]);
  assertFailed(fetched, "GENERATION_COUNT_MISMATCH", 12);
  assert.equal(fetched.recoverable, true);
});

test("auditGeneration tolerates a result of any shape", () => {
  const [started = "", completed = ""] = generation();
  for (const content of [null, 1, "content", {}, [], [null, 1, "text", []]]) {
    const line = withContent(completed, () => content);
    assertFailed(auditRun(envelope([started, line])), "OUTPUT_MISSING", 1);
  }
});

test("auditFetch passes the recorded run", () => {
  const report = auditFetchRun(loadFixtureLines("fetch"));
  assert.equal(report.failure, null);
  assert.equal(report.generationCalls, 0);
  assert.equal(report.taskId, FIXTURE_TASK_ID);
  assert.equal(report.recoverable, true);
  assert.equal(report.receipt?.sizeBytes, FIXTURE_WAV_BYTES);
});

test("auditFetch needs a clean run", () => {
  const lines = envelope(resultCall());
  assertFailed(auditFetchRun(lines, { kind: "timeout" }), "TIMEOUT", 0);
  assertFailed(auditFetchRun(lines, { kind: "output_limit" }), "CODEX_FAILED", null);
  assertFailed(
    auditFetchRun(lines, { kind: "exited", code: 3 }),
    "CODEX_FAILED",
    0,
  );
  assertFailed(
    auditFetchRun(envelope(resultCall(), { failed: true })),
    "CODEX_FAILED",
    0,
  );
  assertFailed(
    auditFetchRun(envelope(resultCall(), { completed: false })),
    "CODEX_FAILED",
    0,
  );
  assertFailed(
    auditFetchRun(envelope([AGENT_LINE, ...resultCall()])),
    "UNEXPECTED_AGENT_ACTIVITY",
    null,
  );
});

test("auditFetch rejects any generation call", () => {
  const report = auditFetchRun([
    ...loadFixtureLines("fetch"),
    ...generation({ id: "item_generated" }),
  ]);
  assertFailed(report, "GENERATION_COUNT_MISMATCH", 1);
  assert.equal(report.taskId, FIXTURE_TASK_ID);
  assert.equal(report.recoverable, true);
});

test("a sound call without an id never passes auditFetch", () => {
  const withoutId = ([, completed = ""]: string[]): string => without(completed, "id");
  const fixture = loadFixtureLines("fetch");
  const runs: Array<[string, string[], ErrorCode, number | null]> = [
    [
      "generation",
      [...fixture, withoutId(generation())],
      "GENERATION_COUNT_MISMATCH",
      1,
    ],
    ["other tool", [...fixture, withoutId(call(EXTEND))], "UNEXPECTED_SOUND_CALL", null],
    ["second result", [...fixture, withoutId(resultCall())], "UNEXPECTED_SOUND_CALL", 0],
    ["only result", envelope([withoutId(resultCall())]), "UNEXPECTED_SOUND_CALL", 0],
  ];
  for (const [label, lines, failure, generationCalls] of runs) {
    const report = auditFetchRun(lines);
    assertFailed(report, failure, generationCalls, label);
    assert.equal(report.recoverable, true, label);
  }
});

test("auditFetch needs exactly the requested task id as arguments", () => {
  for (const callArguments of [
    { task_id: OTHER_TASK_ID },
    { task_id: FIXTURE_TASK_ID, wait: true },
    {},
    null,
  ]) {
    assertFailed(
      auditFetchRun(envelope(resultCall({ arguments: callArguments }))),
      "UNEXPECTED_SOUND_CALL",
      0,
      JSON.stringify(callArguments),
    );
  }

  const wrong = resultCall({ id: "item_1", arguments: { task_id: OTHER_TASK_ID } });
  assertFailed(
    auditFetchRun(envelope([...wrong, ...resultCall()])),
    "UNEXPECTED_SOUND_CALL",
    0,
    "a wrong call before a right one",
  );
  assertFailed(
    auditFetchRun(envelope([...resultCall(), ...call(EXTEND, { id: "item_3" })])),
    "UNEXPECTED_SOUND_CALL",
    null,
    "another sound tool",
  );
});

test("auditFetch judges the last result call", () => {
  assertFailed(auditFetchRun(envelope([])), "SOUND_TOOL_NOT_CALLED", 0);

  const failed = resultCall({ id: "item_3", status: "failed" });
  assertFailed(
    auditFetchRun(envelope([...resultCall(), ...failed])),
    "GENERATION_FAILED",
    0,
  );
  assert.equal(auditFetchRun(envelope([...failed, ...resultCall()])).failure, null);

  const [startedOnly = ""] = resultCall({ id: "item_3" });
  assertFailed(
    auditFetchRun(envelope([...resultCall(), startedOnly])),
    "GENERATION_FAILED",
    0,
  );

  const empty = resultCall({ id: "item_3", wav: null });
  const report = auditFetchRun(envelope([...resultCall(), ...empty]));
  assertFailed(report, "OUTPUT_MISSING", 0);
  assert.equal(report.recoverable, true);
});

test("auditFetch reports the first violation in the fixed order", () => {
  const extend = call(EXTEND, { id: "item_other" });
  const failed = resultCall({ status: "failed" });
  const everything = [AGENT_LINE, ...generation(), ...extend, ...failed];
  const steps: Array<[ErrorCode, number | null, string[], CodexExit]> = [
    ["TIMEOUT", 1, everything, { kind: "timeout" }],
    ["CODEX_FAILED", 1, everything, { kind: "exited", code: 3 }],
    ["UNEXPECTED_AGENT_ACTIVITY", 1, everything, EXIT_OK],
    ["GENERATION_COUNT_MISMATCH", 1, everything.slice(1), EXIT_OK],
    ["UNEXPECTED_SOUND_CALL", null, [...extend, ...failed], EXIT_OK],
    ["GENERATION_FAILED", 0, failed, EXIT_OK],
    ["OUTPUT_MISSING", 0, resultCall({ wav: null }), EXIT_OK],
  ];
  for (const [failure, generationCalls, lines, exit] of steps) {
    assertFailed(
      auditFetchRun(envelope(lines), exit),
      failure,
      generationCalls,
      failure,
    );
  }
  assertFailed(auditFetchRun(envelope(extend)), "UNEXPECTED_SOUND_CALL", null);
});

test("snapshotGeneration follows the recorded run as its events arrive", () => {
  const events = parseAll(loadFixtureLines("generate"));
  const started = events.findIndex(({ item }) => item?.["tool"] === GENERATE);
  assert.equal(started, 15);
  const nothing = {
    generationCalls: 0,
    argumentsMatch: false,
    taskId: null,
    recoverable: false,
  };
  const running = { ...nothing, generationCalls: 1, argumentsMatch: true };
  const finished = { ...running, taskId: FIXTURE_TASK_ID, recoverable: true };
  for (let end = 0; end <= events.length; end += 1) {
    const wanted: ReturnType<typeof snapshotGeneration> =
      end <= started ? nothing : end === started + 1 ? running : finished;
    assert.deepEqual(
      snapshotGeneration(events.slice(0, end), EXPECTED),
      wanted,
      `after ${end} events`,
    );
  }
  assert.deepEqual(snapshotGeneration(events), {
    ...finished,
    argumentsMatch: false,
    recoverable: false,
  });
});

test("snapshotGeneration sees no generation in the recorded fetch", () => {
  const events = parseAll(loadFixtureLines("fetch"));
  assert.deepEqual(snapshotGeneration(events, EXPECTED), {
    generationCalls: 0,
    argumentsMatch: false,
    taskId: null,
    recoverable: false,
  });
});

test("snapshotGeneration calls a run recoverable only when the audit would", () => {
  const second = generation({ id: "item_2", taskId: OTHER_TASK_ID });
  const [, completed = ""] = generation();
  const wrong = generation({ arguments: { ...ARGUMENTS, seed: 1 } });
  const one = { generationCalls: 1, taskId: FIXTURE_TASK_ID, recoverable: false };
  const runs: Array<[string, string[], ReturnType<typeof snapshotGeneration>]> = [
    [
      "two calls",
      [...generation(), ...second],
      { generationCalls: 2, argumentsMatch: false, taskId: null, recoverable: false },
    ],
    ["a call without an id", [without(completed, "id")], { ...one, argumentsMatch: true }],
    [
      "a result call without an id",
      [...generation(), ...resultCall().map((line) => without(line, "id"))],
      { ...one, argumentsMatch: true },
    ],
    ["another agent", [...generation(), AGENT_LINE], { ...one, argumentsMatch: true }],
    ["other arguments", wrong, { ...one, argumentsMatch: false }],
  ];
  for (const [label, lines, expected] of runs) {
    const events = parseAll(envelope(lines));
    assert.deepEqual(snapshotGeneration(events, EXPECTED), expected, label);
  }
});

test("snapshotGeneration judges the arguments stated so far", () => {
  const verdicts = (lines: readonly string[]): boolean[] =>
    lines.map((_line, index) => {
      const events = parseAll(lines.slice(0, index + 1));
      return snapshotGeneration(events, EXPECTED).argumentsMatch;
    });
  const [started = "", completed = ""] = generation();
  const [, changed = ""] = generation({ arguments: { ...ARGUMENTS, seed: 1 } });
  assert.deepEqual(verdicts([started, completed]), [true, true]);
  assert.deepEqual(verdicts([started, changed]), [true, false]);
  // Nothing stated yet is not a match, and a later event may still state them.
  assert.deepEqual(verdicts([without(started, "arguments"), completed]), [false, true]);
});

test("a snapshot stops being recoverable once a second use appears", () => {
  const [started = "", completed = ""] = generation();
  const [otherStarted = ""] = generation({ id: "item_2" });
  for (const [label, line] of [
    ["the same id", started],
    ["another id", otherStarted],
    ["no id", without(started, "id")],
  ] as const) {
    const before = parseAll([started, completed]);
    assert.equal(snapshotGeneration(before, EXPECTED).recoverable, true, label);
    assert.deepEqual(
      snapshotGeneration([...before, ...parseAll([line])], EXPECTED),
      { generationCalls: 2, argumentsMatch: false, taskId: null, recoverable: false },
      label,
    );
  }
});

test("snapshotGeneration counts a generation that a fetch run made", () => {
  const lines = [...loadFixtureLines("fetch"), ...generation({ id: "item_made" })];
  assert.deepEqual(snapshotGeneration(parseAll(lines)), {
    generationCalls: 1,
    argumentsMatch: false,
    taskId: FIXTURE_TASK_ID,
    recoverable: false,
  });
});
