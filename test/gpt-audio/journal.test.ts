import assert from "node:assert/strict";
import {
  appendFile,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { inspect } from "node:util";
import type { GenerationSnapshot } from "../../src/gpt-audio/codex/audit.ts";
import { AppError } from "../../src/gpt-audio/errors.ts";
import {
  RunJournal,
  type RunEnd,
  type RunStart,
} from "../../src/gpt-audio/runs/journal.ts";
import { systemError, withFsMethod } from "./helpers/fs-methods.ts";

const FILE_NAME = "runs.jsonl";
const MAX_READ_BYTES = 4 * 1024 * 1024;

const TASK_ID = "audiogen_0123456789abcdef";
const OTHER_TASK_ID = "audiogen_fedcba9876543210";
const DESCRIPTION_SHA256 = "a".repeat(64);
const AUDIO_SHA256 = "b".repeat(64);

const GENERATE: RunStart = {
  tool: "generate_audio",
  seconds: 2.5,
  seed: 42,
  descriptionSha256: DESCRIPTION_SHA256,
};

/** One generation call, as requested, whose audio can be fetched again. */
const FETCHABLE: GenerationSnapshot = {
  generationCalls: 1,
  argumentsMatch: true,
  taskId: TASK_ID,
  recoverable: true,
};

const TWO_CALLS: GenerationSnapshot = {
  generationCalls: 2,
  argumentsMatch: false,
  taskId: null,
  recoverable: false,
};

const PUBLISHED: RunEnd = {
  outcome: "ok",
  generationCalls: 1,
  taskId: TASK_ID,
  recoverable: false,
  published: true,
  sizeBytes: 240_044,
  sha256: AUDIO_SHA256,
};

const DOWNLOAD_FAILED: RunEnd = {
  outcome: "DOWNLOAD_FAILED",
  generationCalls: 1,
  taskId: TASK_ID,
  recoverable: true,
  published: false,
};

/** The time of the n-th record, counted from 1. */
function timeOf(record: number): string {
  return new Date(Date.UTC(2026, 11, 27, 8, 0, record)).toISOString();
}

/** Run ids run-1, run-2, … and one second from one record to the next. */
function makeJournal(
  directory: string,
  options: { maxRuns?: number } = {},
): RunJournal {
  let runs = 0;
  let records = 0;
  return new RunJournal(directory, {
    ...options,
    now: () => new Date(timeOf(++records)),
    randomId: () => `run-${++runs}`,
  });
}

async function withTempDirectory(
  run: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "gpt-audio-test-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

function readJournal(directory: string): Promise<string> {
  return readFile(path.join(directory, FILE_NAME), "utf8");
}

async function readRecords(
  directory: string,
): Promise<Array<Record<string, unknown>>> {
  const text = await readJournal(directory);
  assert.ok(text.endsWith("\n"));
  return text
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function toLines(...records: readonly object[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

function startRecord(run: string, changes: object = {}): object {
  return {
    v: 1,
    t: "start",
    run,
    at: timeOf(1),
    tool: "generate_audio",
    seconds: 2.5,
    seed: 42,
    ...changes,
  };
}

function generationRecord(run: string, changes: object = {}): object {
  return {
    v: 1,
    t: "generation",
    run,
    at: timeOf(2),
    calls: 1,
    arguments_match: true,
    task_id: TASK_ID,
    recoverable: true,
    ...changes,
  };
}

function endRecord(run: string, changes: object = {}): object {
  return {
    v: 1,
    t: "end",
    run,
    at: timeOf(3),
    outcome: "DOWNLOAD_FAILED",
    generation_calls: 1,
    task_id: TASK_ID,
    recoverable: true,
    published: false,
    ...changes,
  };
}

/** Fails unless the error is this fixed one and shows nothing of `directory`. */
function isConfigInvalid(
  sentence: string,
  directory?: string,
): (error: unknown) => true {
  return (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, "CONFIG_INVALID");
    assert.equal(error.message, `CONFIG_INVALID: ${sentence}`);
    assert.equal(error.cause, undefined);
    if (directory !== undefined) {
      const { stack: _, ...shown } = Object.getOwnPropertyDescriptors(error);
      const printed = inspect(shown, { showHidden: true, depth: null });
      assert.ok(!printed.includes(path.basename(directory)));
    }
    return true;
  };
}

function isNotWritable(directory?: string): (error: unknown) => true {
  return isConfigInvalid("The plugin data directory is not writable", directory);
}

function isNotReadable(directory?: string): (error: unknown) => true {
  return isConfigInvalid("The run journal could not be read", directory);
}

test("a finished run is stored as three records and summarized", async () => {
  await withTempDirectory(async (directory) => {
    const journal = makeJournal(directory);
    const run = await journal.start(GENERATE);
    assert.equal(run, "run-1");
    await journal.generationSnapshot(run, FETCHABLE);
    await journal.end(run, PUBLISHED);

    assert.deepEqual(await readRecords(directory), [
      {
        v: 1,
        t: "start",
        run,
        at: timeOf(1),
        tool: "generate_audio",
        seconds: 2.5,
        seed: 42,
        description_sha256: DESCRIPTION_SHA256,
      },
      {
        v: 1,
        t: "generation",
        run,
        at: timeOf(2),
        calls: 1,
        arguments_match: true,
        task_id: TASK_ID,
        recoverable: true,
      },
      {
        v: 1,
        t: "end",
        run,
        at: timeOf(3),
        outcome: "ok",
        generation_calls: 1,
        task_id: TASK_ID,
        recoverable: false,
        published: true,
        size_bytes: 240_044,
        sha256: AUDIO_SHA256,
      },
    ]);
    assert.deepEqual(await journal.recent(5), [
      {
        started_at: timeOf(1),
        tool: "generate_audio",
        outcome: "ok",
        generation_calls: 1,
        task_id: TASK_ID,
        recoverable: false,
      },
    ]);
  });
});

test("a fetch run records its task id and leaves out what it has no value for", async () => {
  await withTempDirectory(async (directory) => {
    const journal = makeJournal(directory);
    const run = await journal.start({
      tool: "fetch_audio_result",
      taskId: TASK_ID,
    });
    await journal.end(run, {
      outcome: "CODEX_FAILED",
      generationCalls: null,
      taskId: TASK_ID,
      recoverable: true,
      published: false,
    });

    assert.deepEqual(await readRecords(directory), [
      {
        v: 1,
        t: "start",
        run,
        at: timeOf(1),
        tool: "fetch_audio_result",
        task_id: TASK_ID,
      },
      {
        v: 1,
        t: "end",
        run,
        at: timeOf(2),
        outcome: "CODEX_FAILED",
        generation_calls: null,
        task_id: TASK_ID,
        recoverable: true,
        published: false,
      },
    ]);
    assert.deepEqual(await journal.recent(5), [
      {
        started_at: timeOf(1),
        tool: "fetch_audio_result",
        outcome: "CODEX_FAILED",
        generation_calls: null,
        task_id: TASK_ID,
        recoverable: true,
      },
    ]);
  });
});

test("nothing but the listed fields reaches the file", async () => {
  await withTempDirectory(async (directory) => {
    // Callers may hand over objects that carry more than the journal asks for.
    const extra = {
      description: "a door closes softly",
      outputPath: path.join(directory, "sounds", "door.wav"),
      downloadUrl: "https://" + "files.example" + "/door.wav",
      codexMessage: "Signed in as someone",
    };
    const journal = makeJournal(directory);
    const start = { ...GENERATE, ...extra };
    const snapshot = { ...FETCHABLE, ...extra };
    const end = { ...PUBLISHED, ...extra };
    const run = await journal.start(start);
    await journal.generationSnapshot(run, snapshot);
    await journal.end(run, end);

    const text = await readJournal(directory);
    for (const secret of ["door", "sounds", "https", "Signed in"]) {
      assert.ok(!text.includes(secret), `the journal contains ${secret}`);
    }
    assert.ok(!text.includes(path.basename(directory)));
  });
});

test("an interrupted run shows its last snapshot and stays fetchable", async () => {
  await withTempDirectory(async (directory) => {
    const journal = makeJournal(directory);
    const run = await journal.start(GENERATE);
    await journal.generationSnapshot(run, FETCHABLE);

    // A new service process reads what the interrupted one left behind.
    const later = makeJournal(directory);
    assert.deepEqual(await later.recent(5), [
      {
        started_at: timeOf(1),
        tool: "generate_audio",
        outcome: "unknown",
        generation_calls: 1,
        task_id: TASK_ID,
        recoverable: true,
      },
    ]);
    assert.deepEqual(await later.findFetchable(TASK_ID), {
      seconds: 2.5,
      seed: 42,
    });
    assert.equal(await later.findFetchable(OTHER_TASK_ID), undefined);
  });
});

test("of an interrupted run without a snapshot, the calls are unknown", async () => {
  await withTempDirectory(async (directory) => {
    const journal = makeJournal(directory);
    await journal.start(GENERATE);
    assert.deepEqual(await journal.recent(5), [
      {
        started_at: timeOf(1),
        tool: "generate_audio",
        outcome: "unknown",
        generation_calls: null,
        task_id: null,
        recoverable: false,
      },
    ]);
  });
});

test("an interrupted fetch still names its task as fetchable", async (t) => {
  const FETCH: RunStart = { tool: "fetch_audio_result", taskId: TASK_ID };
  const cases: Array<{
    name: string;
    start: RunStart;
    snapshot?: GenerationSnapshot;
    calls: number | null;
    taskId: string | null;
  }> = [
    { name: "without a snapshot", start: FETCH, calls: null, taskId: TASK_ID },
    {
      name: "with an unrequested generation",
      start: FETCH,
      snapshot: {
        ...FETCHABLE,
        argumentsMatch: false,
        taskId: OTHER_TASK_ID,
        recoverable: false,
      },
      calls: 1,
      taskId: TASK_ID,
    },
    {
      name: "without a task id on record",
      start: { tool: "fetch_audio_result" },
      snapshot: FETCHABLE,
      calls: 1,
      taskId: null,
    },
  ];
  for (const { name, start, snapshot, calls, taskId } of cases) {
    await t.test(name, async () => {
      await withTempDirectory(async (directory) => {
        const journal = makeJournal(directory);
        const run = await journal.start(start);
        if (snapshot !== undefined) {
          await journal.generationSnapshot(run, snapshot);
        }
        assert.deepEqual(await journal.recent(5), [
          {
            started_at: timeOf(1),
            tool: "fetch_audio_result",
            outcome: "unknown",
            generation_calls: calls,
            task_id: taskId,
            recoverable: taskId !== null,
          },
        ]);
        assert.equal(await journal.findFetchable(TASK_ID), undefined);
        assert.equal(await journal.findFetchable(OTHER_TASK_ID), undefined);
      });
    });
  }
});

test("the last snapshot of a run replaces the earlier ones", async () => {
  await withTempDirectory(async (directory) => {
    const journal = makeJournal(directory);
    const run = await journal.start(GENERATE);
    const states: Array<[GenerationSnapshot, boolean]> = [
      [{ ...FETCHABLE, taskId: null, recoverable: false }, false],
      [FETCHABLE, true],
      [TWO_CALLS, false],
    ];
    for (const [snapshot, fetchable] of states) {
      await journal.generationSnapshot(run, snapshot);
      const [summary, ...others] = await journal.recent(5);
      assert.deepEqual(others, []);
      assert.equal(summary?.outcome, "unknown");
      assert.equal(summary.generation_calls, snapshot.generationCalls);
      assert.equal(summary.task_id, snapshot.taskId);
      assert.equal(summary.recoverable, snapshot.recoverable);
      assert.deepEqual(
        await journal.findFetchable(TASK_ID),
        fetchable ? { seconds: 2.5, seed: 42 } : undefined,
      );
    }
  });
});

test("a run that was published or ended recoverable can be fetched", async (t) => {
  const ends: Array<[string, RunEnd]> = [
    ["published", PUBLISHED],
    ["download failed", DOWNLOAD_FAILED],
    ["cancelled", { ...DOWNLOAD_FAILED, outcome: "cancelled" }],
    ["timeout", { ...DOWNLOAD_FAILED, outcome: "TIMEOUT" }],
    [
      "one correct generation next to an unrequested call",
      { ...DOWNLOAD_FAILED, outcome: "UNEXPECTED_SOUND_CALL" },
    ],
    ["end without a task id", { ...DOWNLOAD_FAILED, taskId: null }],
  ];
  for (const [name, end] of ends) {
    await t.test(name, async () => {
      await withTempDirectory(async (directory) => {
        const journal = makeJournal(directory);
        const run = await journal.start(GENERATE);
        await journal.generationSnapshot(run, FETCHABLE);
        await journal.end(run, end);
        assert.deepEqual(await journal.findFetchable(TASK_ID), {
          seconds: 2.5,
          seed: 42,
        });
      });
    });
  }
});

test("an end alone shows that a run can be fetched", async (t) => {
  const paid = { seconds: 2.5, seed: 42 };
  const cases: Array<{
    name: string;
    start?: RunStart;
    snapshot?: GenerationSnapshot;
    end: RunEnd;
    expected: typeof paid | undefined;
  }> = [
    { name: "published", end: PUBLISHED, expected: paid },
    { name: "recoverable", end: DOWNLOAD_FAILED, expected: paid },
    {
      name: "cancelled",
      end: { ...DOWNLOAD_FAILED, outcome: "cancelled" },
      expected: paid,
    },
    {
      name: "with a snapshot from before the task was known",
      snapshot: { ...FETCHABLE, taskId: null, recoverable: false },
      end: DOWNLOAD_FAILED,
      expected: paid,
    },
    {
      name: "with a snapshot of another task",
      snapshot: { ...FETCHABLE, taskId: OTHER_TASK_ID },
      end: DOWNLOAD_FAILED,
      expected: paid,
    },
    {
      name: "another task",
      end: { ...DOWNLOAD_FAILED, taskId: OTHER_TASK_ID },
      expected: undefined,
    },
    {
      name: "no task",
      end: { ...DOWNLOAD_FAILED, taskId: null },
      expected: undefined,
    },
    {
      name: "two calls",
      end: { ...DOWNLOAD_FAILED, generationCalls: 2 },
      expected: undefined,
    },
    {
      name: "an unknown number of calls",
      end: { ...DOWNLOAD_FAILED, generationCalls: null },
      expected: undefined,
    },
    {
      name: "not recoverable",
      end: { ...DOWNLOAD_FAILED, recoverable: false },
      expected: undefined,
    },
    {
      name: "a fetch",
      start: { ...GENERATE, tool: "fetch_audio_result" },
      end: PUBLISHED,
      expected: undefined,
    },
    {
      name: "a start without a seed",
      start: { tool: "generate_audio", seconds: 2.5 },
      end: PUBLISHED,
      expected: undefined,
    },
  ];
  for (const { name, start = GENERATE, snapshot, end, expected } of cases) {
    await t.test(name, async () => {
      await withTempDirectory(async (directory) => {
        const journal = makeJournal(directory);
        const run = await journal.start(start);
        if (snapshot !== undefined) {
          await journal.generationSnapshot(run, snapshot);
        }
        await journal.end(run, end);
        assert.deepEqual(await journal.findFetchable(TASK_ID), expected);
      });
    });
  }
});

test("a run that does not meet every condition cannot be fetched", async (t) => {
  interface Case {
    readonly start?: RunStart;
    /** Null for a run without any snapshot. */
    readonly snapshot?: GenerationSnapshot | null;
    readonly end?: RunEnd;
  }
  const cases: Record<string, Case> = {
    "no snapshot": { snapshot: null },
    "two calls": { snapshot: TWO_CALLS },
    "two calls with everything else in place": {
      snapshot: { ...FETCHABLE, generationCalls: 2 },
    },
    "arguments that differ": {
      snapshot: { ...FETCHABLE, argumentsMatch: false },
    },
    "a snapshot that is not recoverable": {
      snapshot: { ...FETCHABLE, recoverable: false },
    },
    "a snapshot with another task": {
      snapshot: { ...FETCHABLE, taskId: OTHER_TASK_ID },
    },
    "an end with another task": {
      end: { ...DOWNLOAD_FAILED, taskId: OTHER_TASK_ID },
    },
    "an end with two calls": { end: { ...DOWNLOAD_FAILED, generationCalls: 2 } },
    "an end without a count": {
      end: { ...DOWNLOAD_FAILED, generationCalls: null },
    },
    "a fetch run": { start: { ...GENERATE, tool: "fetch_audio_result" } },
    "a start without seconds": { start: { tool: "generate_audio", seed: 42 } },
    "a start without a seed": { start: { tool: "generate_audio", seconds: 2.5 } },
  };
  for (const outcome of [
    "DOWNLOAD_FAILED",
    "TIMEOUT",
    "cancelled",
    "GENERATION_COUNT_MISMATCH",
    "REQUEST_MISMATCH",
    "UNEXPECTED_AGENT_ACTIVITY",
    "UNEXPECTED_SOUND_CALL",
  ] as const) {
    cases[`${outcome}, not recoverable`] = {
      end: { ...DOWNLOAD_FAILED, outcome, recoverable: false },
    };
  }
  for (const [name, { start, snapshot, end }] of Object.entries(cases)) {
    await t.test(name, async () => {
      await withTempDirectory(async (directory) => {
        const journal = makeJournal(directory);
        const run = await journal.start(start ?? GENERATE);
        if (snapshot !== null) {
          await journal.generationSnapshot(run, snapshot ?? FETCHABLE);
        }
        if (end !== undefined) await journal.end(run, end);
        assert.equal((await journal.recent(5)).length, 1);
        assert.equal(await journal.findFetchable(TASK_ID), undefined);
      });
    });
  }
});

test("a sound that has been saved is not shown as one still to be fetched", async () => {
  await withTempDirectory(async (directory) => {
    const journal = makeJournal(directory);
    const record = async (start: RunStart, end?: RunEnd): Promise<void> => {
      const run = await journal.start(start);
      if (end !== undefined) await journal.end(run, end);
    };
    const show = async (limit: number): Promise<unknown[]> =>
      (await journal.recent(limit)).map(({ outcome, task_id, recoverable }) => [
        outcome,
        task_id,
        recoverable,
      ]);
    const fetch: RunStart = { tool: "fetch_audio_result", taskId: TASK_ID };
    const failedFetch: RunEnd = { ...DOWNLOAD_FAILED, generationCalls: 0 };

    await record(GENERATE, DOWNLOAD_FAILED);
    await record(GENERATE, { ...DOWNLOAD_FAILED, taskId: OTHER_TASK_ID });
    await record(fetch, failedFetch);
    // As long as nothing is saved, everything can be fetched.
    assert.deepEqual(await show(5), [
      ["DOWNLOAD_FAILED", TASK_ID, true],
      ["DOWNLOAD_FAILED", OTHER_TASK_ID, true],
      ["DOWNLOAD_FAILED", TASK_ID, true],
    ]);

    await record(fetch, { ...PUBLISHED, generationCalls: 0 });
    await record(fetch, failedFetch);
    // Interrupted.
    await record(fetch);
    const text = await readJournal(directory);
    assert.deepEqual(await show(6), [
      ["unknown", TASK_ID, false],
      ["DOWNLOAD_FAILED", TASK_ID, false],
      ["ok", TASK_ID, false],
      ["DOWNLOAD_FAILED", TASK_ID, false],
      ["DOWNLOAD_FAILED", OTHER_TASK_ID, true],
      ["DOWNLOAD_FAILED", TASK_ID, false],
    ]);
    // The run that saved it counts even if it is not among those shown.
    assert.deepEqual(await show(2), [
      ["unknown", TASK_ID, false],
      ["DOWNLOAD_FAILED", TASK_ID, false],
    ]);

    // Only the summary changes: the sound can still be saved to another file.
    assert.equal(await readJournal(directory), text);
    assert.deepEqual(await journal.findFetchable(TASK_ID), {
      seconds: 2.5,
      seed: 42,
    });
  });
});

test("recent returns the newest runs first and at most 50 of them", async () => {
  await withTempDirectory(async (directory) => {
    const journal = makeJournal(directory);
    for (let count = 0; count < 55; count += 1) await journal.start(GENERATE);
    const startTimes = async (limit: number): Promise<string[]> =>
      (await journal.recent(limit)).map((summary) => summary.started_at);

    assert.deepEqual(await startTimes(3), [timeOf(55), timeOf(54), timeOf(53)]);
    assert.deepEqual(await startTimes(0), [timeOf(55)]);
    assert.deepEqual(await startTimes(-2), [timeOf(55)]);
    assert.equal((await startTimes(1000)).length, 50);
  });
});

test("the order of runs follows their start records", async () => {
  await withTempDirectory(async (directory) => {
    const journal = makeJournal(directory);
    const first = await journal.start(GENERATE);
    const second = await journal.start({ tool: "fetch_audio_result" });
    await journal.end(second, { ...PUBLISHED, generationCalls: 0 });
    await journal.end(first, PUBLISHED);
    assert.deepEqual(
      (await journal.recent(5)).map((summary) => summary.tool),
      ["fetch_audio_result", "generate_audio"],
    );
  });
});

test("a repeated start record does not change the run or its place", async () => {
  await withTempDirectory(async (directory) => {
    await writeFile(
      path.join(directory, FILE_NAME),
      toLines(
        startRecord("run-1", { at: timeOf(1) }),
        startRecord("run-2", { at: timeOf(2) }),
        startRecord("run-1", { at: timeOf(3) }),
      ),
    );
    assert.deepEqual(
      (await makeJournal(directory).recent(5)).map(
        (summary) => summary.started_at,
      ),
      [timeOf(2), timeOf(1)],
    );
  });
});

test("lines that are not usable records are skipped", async (t) => {
  const run = "run-1";
  const lines: Record<string, string> = {
    "broken JSON": '{"v":1,"t":"end","run":"run-1"',
    "not an object": "null",
    "an array": "[1]",
    "another version": JSON.stringify({ ...endRecord(run), v: 2 }),
    "an unknown kind": JSON.stringify({ ...endRecord(run), t: "stop" }),
    "a run that is not a string": JSON.stringify(startRecord(run, { run: 7 })),
    "a start without a time": JSON.stringify(startRecord("x", { at: undefined })),
    "a start whose time is not a time": JSON.stringify(
      startRecord("x", { at: "yesterday" }),
    ),
    "a start with an impossible time": JSON.stringify(
      startRecord("x", { at: "2026-13-41T08:00:00.000Z" }),
    ),
    "an unknown tool": JSON.stringify(startRecord("x", { tool: "get_status" })),
    "seconds as a string": JSON.stringify(startRecord("x", { seconds: "2.5" })),
    "seconds that are not finite": JSON.stringify(startRecord("x")).replace(
      "2.5",
      "1e999",
    ),
    "a seed that is not an integer": JSON.stringify(startRecord("x", { seed: 1.5 })),
    "a negative seed": JSON.stringify(startRecord("x", { seed: -1 })),
    "a description digest that is none": JSON.stringify(
      startRecord("x", { description_sha256: "a door closes softly" }),
    ),
    "a start with a malformed task id": JSON.stringify(
      startRecord("x", { task_id: "audiogen_x" }),
    ),
    "calls that are not an integer": JSON.stringify(
      generationRecord(run, { calls: 1.5 }),
    ),
    "negative calls": JSON.stringify(generationRecord(run, { calls: -1 })),
    "a match that is not a boolean": JSON.stringify(
      generationRecord(run, { arguments_match: "true" }),
    ),
    "a snapshot with a malformed task id": JSON.stringify(
      generationRecord(run, { task_id: `${TASK_ID}\n` }),
    ),
    "a snapshot without a task id": JSON.stringify(
      generationRecord(run, { task_id: undefined }),
    ),
    "a snapshot without recoverable": JSON.stringify(
      generationRecord(run, { recoverable: undefined }),
    ),
    "an unknown outcome": JSON.stringify(endRecord(run, { outcome: "fine" })),
    "the outcome that is never written": JSON.stringify(
      endRecord(run, { outcome: "unknown" }),
    ),
    "a count as a string": JSON.stringify(
      endRecord(run, { generation_calls: "1" }),
    ),
    "an end with a malformed task id": JSON.stringify(
      endRecord(run, { task_id: 5 }),
    ),
    "published as a number": JSON.stringify(endRecord(run, { published: 0 })),
    "a size that is not an integer": JSON.stringify(
      endRecord(run, { size_bytes: 0.5 }),
    ),
    "an audio digest that is none": JSON.stringify(
      endRecord(run, { sha256: "B".repeat(64) }),
    ),
    "a run without a start": JSON.stringify(endRecord("run-2")),
  };
  const snapshot = generationRecord(run, { calls: 3, task_id: null });
  for (const [name, line] of Object.entries(lines)) {
    await t.test(name, async () => {
      await withTempDirectory(async (directory) => {
        await writeFile(
          path.join(directory, FILE_NAME),
          `${line}\n\n${toLines(startRecord(run), snapshot)}${line}\n`,
        );
        assert.deepEqual(await makeJournal(directory).recent(5), [
          {
            started_at: timeOf(1),
            tool: "generate_audio",
            outcome: "unknown",
            generation_calls: 3,
            task_id: null,
            recoverable: true,
          },
        ]);
      });
    });
  }
});

test("a file saved with Windows line ends is still read", async () => {
  await withTempDirectory(async (directory) => {
    const text = toLines(startRecord("run-1"), generationRecord("run-1"));
    await writeFile(
      path.join(directory, FILE_NAME),
      text.replaceAll("\n", "\r\n"),
    );
    const journal = makeJournal(directory);
    assert.equal((await journal.recent(5)).length, 1);
    assert.deepEqual(await journal.findFetchable(TASK_ID), {
      seconds: 2.5,
      seed: 42,
    });
  });
});

test("a record after an unfinished last line is not lost", async (t) => {
  const fragment = '{"v":1,"t":"gener';
  const writes: Array<{
    name: string;
    write: (journal: RunJournal) => Promise<unknown>;
    expected: Array<{ outcome: string; generation_calls: number | null }>;
  }> = [
    {
      name: "start",
      write: (journal) => journal.start({ tool: "fetch_audio_result" }),
      expected: [
        { outcome: "unknown", generation_calls: null },
        { outcome: "unknown", generation_calls: null },
      ],
    },
    {
      name: "generationSnapshot",
      write: (journal) => journal.generationSnapshot("before", TWO_CALLS),
      expected: [{ outcome: "unknown", generation_calls: 2 }],
    },
    {
      name: "end",
      write: (journal) => journal.end("before", DOWNLOAD_FAILED),
      expected: [{ outcome: "DOWNLOAD_FAILED", generation_calls: 1 }],
    },
  ];
  for (const { name, write, expected } of writes) {
    await t.test(name, async () => {
      await withTempDirectory(async (directory) => {
        const before = `${toLines(startRecord("before"))}${fragment}`;
        await writeFile(path.join(directory, FILE_NAME), before);
        const journal = makeJournal(directory);
        await write(journal);

        const added = (await readJournal(directory)).slice(before.length);
        assert.match(added, /^\n\{[^\n]+\}\n$/);
        assert.deepEqual(
          (await journal.recent(5)).map(({ outcome, generation_calls }) => ({
            outcome,
            generation_calls,
          })),
          expected,
        );
      });
    });
  }
});

test("a record is not lost if nobody can tell how the file ends", async () => {
  await withTempDirectory(async (directory) => {
    const fragment = `${toLines(startRecord("before"))}{"v":1,"t":"gener`;
    await writeFile(path.join(directory, FILE_NAME), fragment);
    const journal = makeJournal(directory);
    await withFsMethod(
      "open",
      () => () => Promise.reject(systemError("EACCES")),
      () => journal.end("before", DOWNLOAD_FAILED),
    );
    const added = (await readJournal(directory)).slice(fragment.length);
    assert.match(added, /^\n\{[^\n]+\}\n$/);
    assert.equal((await journal.recent(1))[0]?.outcome, "DOWNLOAD_FAILED");
  });
});

test("a torn snapshot does not hide the end that takes the task back", async () => {
  await withTempDirectory(async (directory) => {
    const journal = makeJournal(directory);
    const run = await journal.start(GENERATE);
    await journal.generationSnapshot(run, FETCHABLE);
    const torn = toLines(
      generationRecord(run, { calls: 2, task_id: null, recoverable: false }),
    );
    await appendFile(path.join(directory, FILE_NAME), torn.slice(0, 40));
    await journal.end(run, {
      outcome: "GENERATION_COUNT_MISMATCH",
      generationCalls: 2,
      taskId: null,
      recoverable: false,
      published: false,
    });
    assert.deepEqual(await journal.recent(5), [
      {
        started_at: timeOf(1),
        tool: "generate_audio",
        outcome: "GENERATION_COUNT_MISMATCH",
        generation_calls: 2,
        task_id: null,
        recoverable: false,
      },
    ]);
    assert.equal(await journal.findFetchable(TASK_ID), undefined);
  });
});

test("an endless last line does not swallow the next run", async () => {
  await withTempDirectory(async (directory) => {
    await writeFile(
      path.join(directory, FILE_NAME),
      "x".repeat(MAX_READ_BYTES + 1),
    );
    const journal = makeJournal(directory);
    await journal.start(GENERATE);
    assert.equal((await journal.recent(5)).length, 1);
  });
});

test("only the last 4 MiB of a larger file are read", async () => {
  await withTempDirectory(async (directory) => {
    // The cut falls behind the "x": what is left of that line looks complete.
    const cut = toLines(startRecord("cut", { at: timeOf(10) }));
    const kept = toLines(startRecord("kept", { at: timeOf(20) }));
    const filler = "x".repeat(MAX_READ_BYTES - cut.length - kept.length - 1);
    await writeFile(
      path.join(directory, FILE_NAME),
      `${toLines(startRecord("old"))}x${cut}${filler}\n${kept}`,
    );
    const journal = makeJournal(directory);
    assert.deepEqual(
      (await journal.recent(5)).map((summary) => summary.started_at),
      [timeOf(20)],
    );
    // One byte less in front of the limit, and nothing is cut off.
    await writeFile(
      path.join(directory, FILE_NAME),
      `${cut}${filler}\n${kept}`,
    );
    assert.deepEqual(
      (await journal.recent(5)).map((summary) => summary.started_at),
      [timeOf(20), timeOf(10)],
    );
  });
});

test("the file is compacted once it holds more than twice the runs to keep", async () => {
  await withTempDirectory(async (directory) => {
    await writeFile(
      path.join(directory, FILE_NAME),
      `not a record\n${toLines(endRecord("no-start"))}`,
    );
    const journal = makeJournal(directory, { maxRuns: 3 });
    const finishRun = async (): Promise<void> => {
      const run = await journal.start(GENERATE);
      await journal.generationSnapshot(run, FETCHABLE);
      await journal.end(run, DOWNLOAD_FAILED);
    };
    const startedRuns = async (): Promise<unknown[]> =>
      (await readRecords(directory))
        .filter((record) => record["t"] === "start")
        .map((record) => record["run"]);

    for (let count = 0; count < 6; count += 1) await finishRun();
    assert.equal((await journal.recent(10)).length, 6);
    assert.ok((await readJournal(directory)).startsWith("not a record\n"));

    const seventh = await journal.start(GENERATE);
    assert.deepEqual(await startedRuns(), ["run-5", "run-6", "run-7"]);
    assert.deepEqual(
      (await readRecords(directory)).map(({ run, t }) => `${run} ${t}`),
      [
        "run-5 start",
        "run-5 generation",
        "run-5 end",
        "run-6 start",
        "run-6 generation",
        "run-6 end",
        "run-7 start",
      ],
    );
    await journal.end(seventh, { ...DOWNLOAD_FAILED, outcome: "cancelled" });
    assert.deepEqual(
      (await journal.recent(10)).map((summary) => summary.outcome),
      ["cancelled", "DOWNLOAD_FAILED", "DOWNLOAD_FAILED"],
    );
    assert.deepEqual(await readdir(directory), [FILE_NAME]);
  });
});

test("a compaction that fails does not fail the start of a run", async (t) => {
  const cases = [
    ["writeFile", 1],
    ["rename", 1],
    // Before that, the start looks for an unfinished last line.
    ["open", 2],
  ] as const;
  for (const [name, calls] of cases) {
    await t.test(name, async (t: TestContext) => {
      await withTempDirectory(async (directory) => {
        const journal = makeJournal(directory, { maxRuns: 1 });
        await journal.start(GENERATE);
        await journal.start(GENERATE);

        const mocked = t.mock.method(fsPromises, name, async () => {
          throw new Error("refused");
        });
        syncBuiltinESMExports();
        try {
          assert.equal(await journal.start(GENERATE), "run-3");
        } finally {
          mocked.mock.restore();
          syncBuiltinESMExports();
        }
        assert.equal(mocked.mock.callCount(), calls);
        assert.equal((await journal.recent(10)).length, 3);
        assert.deepEqual(await readdir(directory), [FILE_NAME]);

        // The next start tries again.
        await journal.start(GENERATE);
        assert.equal((await journal.recent(10)).length, 1);
      });
    });
  }
});

test("a compaction is skipped if another process appends meanwhile", async (t) => {
  await withTempDirectory(async (directory) => {
    const journal = makeJournal(directory, { maxRuns: 1 });
    await journal.start(GENERATE);
    await journal.start(GENERATE);

    const foreign = toLines(startRecord("foreign", { at: timeOf(30) }));
    const write = fsPromises.writeFile;
    const mocked = t.mock.method(
      fsPromises,
      "writeFile",
      async (...args: Parameters<typeof write>) => {
        await write(...args);
        await appendFile(path.join(directory, FILE_NAME), foreign);
      },
    );
    syncBuiltinESMExports();
    try {
      assert.equal(await journal.start(GENERATE), "run-3");
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(mocked.mock.callCount(), 1);
    assert.deepEqual(
      (await readRecords(directory)).map((record) => record["run"]),
      ["run-1", "run-2", "run-3", "foreign"],
    );
    assert.deepEqual(await readdir(directory), [FILE_NAME]);

    // The next start tries again.
    await journal.start(GENERATE);
    assert.deepEqual(
      (await readRecords(directory)).map((record) => record["run"]),
      ["run-4"],
    );
  });
});

test("writes that are not awaited are stored in the order of the calls", async () => {
  await withTempDirectory(async (directory) => {
    const journal = makeJournal(directory);
    const run = await journal.start(GENERATE);
    const counts = Array.from({ length: 100 }, (_, index) => index);
    await Promise.all([
      ...counts.map((generationCalls) =>
        journal.generationSnapshot(run, { ...TWO_CALLS, generationCalls }),
      ),
      journal.end(run, PUBLISHED),
    ]);
    const records = await readRecords(directory);
    assert.deepEqual(
      records.slice(1, -1).map((record) => record["calls"]),
      counts,
    );
    assert.equal(records.at(-1)?.["t"], "end");
  });
});

test("two journals can append to the same file", async () => {
  await withTempDirectory(async (directory) => {
    const useJournal = async (): Promise<void> => {
      const journal = new RunJournal(directory);
      for (let count = 0; count < 10; count += 1) {
        const run = await journal.start(GENERATE);
        await journal.generationSnapshot(run, FETCHABLE);
        await journal.end(run, PUBLISHED);
      }
    };
    await Promise.all([useJournal(), useJournal()]);
    assert.equal((await readRecords(directory)).length, 60);
    const runs = await new RunJournal(directory).recent(50);
    assert.equal(runs.length, 20);
    assert.ok(runs.every((summary) => summary.outcome === "ok"));
  });
});

test("run ids are random unless given", async () => {
  await withTempDirectory(async (directory) => {
    const journal = new RunJournal(directory);
    const first = await journal.start(GENERATE);
    const second = await journal.start(GENERATE);
    assert.match(first, /^[0-9a-f]{16}$/);
    assert.match(second, /^[0-9a-f]{16}$/);
    assert.notEqual(first, second);
  });
});

test("assertWritable creates the directory and an empty file, nothing else", async () => {
  await withTempDirectory(async (parent) => {
    const directory = path.join(parent, "plugin", "data");
    const journal = makeJournal(directory);
    await journal.assertWritable();
    assert.deepEqual(await readdir(directory), [FILE_NAME]);
    assert.equal(await readJournal(directory), "");

    await journal.start(GENERATE);
    assert.equal((await readRecords(directory)).length, 1);
    await appendFile(path.join(directory, FILE_NAME), '{"v":1');
    const before = await readJournal(directory);
    await journal.assertWritable();
    assert.equal(await readJournal(directory), before);
    assert.deepEqual(await readdir(directory), [FILE_NAME]);
  });
});

test("start creates the directory if needed", async () => {
  await withTempDirectory(async (parent) => {
    const journal = makeJournal(path.join(parent, "plugin", "data"));
    await journal.start(GENERATE);
    assert.equal((await journal.recent(5)).length, 1);
  });
});

test("without a directory nothing can be written or read", async () => {
  const journal = new RunJournal(undefined);
  await assert.rejects(journal.assertWritable(), isNotWritable());
  await assert.rejects(journal.start(GENERATE), isNotWritable());
  await assert.rejects(journal.recent(5), isNotReadable());
  await assert.rejects(journal.findFetchable(TASK_ID), isNotReadable());
});

test("a place that cannot be written to is reported without its path", async () => {
  await withTempDirectory(async (parent) => {
    const file = path.join(parent, "a-file");
    await writeFile(file, "");
    const occupied = path.join(parent, "occupied");
    await fsPromises.mkdir(path.join(occupied, FILE_NAME), { recursive: true });
    for (const directory of [file, path.join(file, "below"), occupied]) {
      const journal = makeJournal(directory);
      const refused = isNotWritable(parent);
      await assert.rejects(journal.assertWritable(), refused);
      await assert.rejects(journal.start(GENERATE), refused);
      await assert.rejects(journal.generationSnapshot("run-1", FETCHABLE), refused);
      await assert.rejects(journal.end("run-1", PUBLISHED), refused);
    }
  });
});

test("a file that cannot be read is reported without its path", async (t) => {
  await t.test("a directory in its place", async () => {
    await withTempDirectory(async (directory) => {
      await fsPromises.mkdir(path.join(directory, FILE_NAME));
      const journal = makeJournal(directory);
      const refused = isNotReadable(directory);
      await assert.rejects(journal.recent(5), refused);
      await assert.rejects(journal.findFetchable(TASK_ID), refused);
    });
  });
  await t.test("an error while opening it", async (t: TestContext) => {
    await withTempDirectory(async (directory) => {
      const journal = makeJournal(directory);
      const run = await journal.start(GENERATE);
      await journal.generationSnapshot(run, FETCHABLE);

      const mocked = t.mock.method(fsPromises, "open", async () => {
        const error = new Error(`EACCES: open '${directory}'`);
        throw Object.assign(error, { code: "EACCES", path: directory });
      });
      syncBuiltinESMExports();
      try {
        const refused = isNotReadable(directory);
        await assert.rejects(journal.recent(5), refused);
        await assert.rejects(journal.findFetchable(TASK_ID), refused);
      } finally {
        mocked.mock.restore();
        syncBuiltinESMExports();
      }
      assert.ok((await journal.findFetchable(TASK_ID)) !== undefined);
    });
  });
});

test("a failed write does not keep later ones from being stored", async () => {
  await withTempDirectory(async (parent) => {
    const directory = path.join(parent, "data");
    await writeFile(directory, "");
    const journal = makeJournal(directory);
    await assert.rejects(journal.start(GENERATE), isNotWritable(parent));
    await rm(directory);
    await journal.start(GENERATE);
    assert.equal((await journal.recent(5)).length, 1);
  });
});

test("a missing file holds no runs", async () => {
  await withTempDirectory(async (directory) => {
    const journal = makeJournal(directory);
    assert.deepEqual(await journal.recent(5), []);
    assert.equal(await journal.findFetchable(TASK_ID), undefined);
    assert.deepEqual(await readdir(directory), []);
  });
});
