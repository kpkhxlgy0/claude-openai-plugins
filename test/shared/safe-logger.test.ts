import assert from "node:assert/strict";
import test from "node:test";
import {
  createAllowlistLogger,
  type SafeLogSchema,
} from "../../src/shared/safe-logger.ts";

type TestEvent = "opened" | "closed";
type TestPhase = "start" | "stop";
type TestCode = "BROKEN" | "BUSY";

// `counts` comes before `strings` on purpose: the order of the output is fixed
// by the logger, not by how a schema happens to be written.
const SCHEMA: SafeLogSchema<TestEvent, TestPhase, TestCode> = {
  events: new Set<TestEvent>(["opened", "closed"]),
  phases: new Set<TestPhase>(["start", "stop"]),
  codes: new Set<TestCode>(["BROKEN", "BUSY"]),
  counts: { itemCount: "item_count", byteCount: "byte_count" },
  strings: {
    traceId: { key: "trace_id", sanitize: digitsOnly },
    batchId: { key: "batch_id", sanitize: digitsOnly },
  },
};

function digitsOnly(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9]+$/.test(value)
    ? value
    : undefined;
}

function createRecorder() {
  const lines: string[] = [];
  const logger = createAllowlistLogger(SCHEMA, (line) => {
    lines.push(line);
  });
  return { lines, logger };
}

test("a listed event is written as one JSON line with a fixed key order", () => {
  const { lines, logger } = createRecorder();
  logger.log("opened", {
    byteCount: 2048,
    itemCount: 0,
    batchId: "22",
    traceId: "11",
    phase: "start",
    code: "BUSY",
  });
  logger.log("closed");
  assert.deepEqual(lines, [
    '{"event":"opened","code":"BUSY","phase":"start","trace_id":"11","batch_id":"22","item_count":0,"byte_count":2048}\n',
    '{"event":"closed"}\n',
  ]);
});

test("an event outside the allowlist writes nothing", () => {
  const { lines, logger } = createRecorder();
  for (const event of ["leaked", "OPENED", "", "toString", undefined, 1]) {
    logger.log(event as TestEvent, { phase: "start", itemCount: 1 });
  }
  assert.deepEqual(lines, []);
});

test("a code or phase outside the allowlist is dropped and the line is still written", () => {
  const { lines, logger } = createRecorder();
  logger.log("opened", { code: "LEAKED" as TestCode, phase: "stop" });
  logger.log("opened", { code: "BROKEN", phase: "leaked" as TestPhase });
  logger.log("opened", {
    code: 7 as unknown as TestCode,
    phase: null as unknown as TestPhase,
  });
  assert.deepEqual(lines, [
    '{"event":"opened","phase":"stop"}\n',
    '{"event":"opened","code":"BROKEN"}\n',
    '{"event":"opened"}\n',
  ]);
});

test("a count is written only when it is a non-negative safe integer", () => {
  for (const value of [
    -1,
    1.5,
    "3",
    Number.MAX_SAFE_INTEGER + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    null,
    undefined,
  ]) {
    const { lines, logger } = createRecorder();
    logger.log("opened", { itemCount: value, byteCount: 5 });
    assert.deepEqual(
      lines,
      ['{"event":"opened","byte_count":5}\n'],
      String(value),
    );
  }

  const { lines, logger } = createRecorder();
  logger.log("opened", { itemCount: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(lines, [
    '{"event":"opened","item_count":9007199254740991}\n',
  ]);
});

test("a string is dropped when its sanitizer returns undefined", () => {
  const { lines, logger } = createRecorder();
  logger.log("opened", { traceId: "not digits", batchId: "22" });
  logger.log("opened", { traceId: 11, batchId: undefined });
  assert.deepEqual(lines, [
    '{"event":"opened","batch_id":"22"}\n',
    '{"event":"opened"}\n',
  ]);
});

test("a string is dropped when its sanitizer throws and the line is still written", () => {
  const lines: string[] = [];
  const logger = createAllowlistLogger(
    {
      ...SCHEMA,
      strings: {
        // Compiles, but throws for an absent field: sanitizers get undefined then.
        label: { key: "label", sanitize: (value: string) => value.trim() },
        batchId: { key: "batch_id", sanitize: digitsOnly },
      },
    },
    (line) => {
      lines.push(line);
    },
  );
  logger.log("opened", { phase: "start", batchId: "22", itemCount: 1 });
  logger.log("opened", { label: " ok " });
  assert.deepEqual(lines, [
    '{"event":"opened","phase":"start","batch_id":"22","item_count":1}\n',
    '{"event":"opened","label":"ok"}\n',
  ]);
});

test("a field the schema does not list is never written", () => {
  const { lines, logger } = createRecorder();
  logger.log("opened", {
    path: "x",
    event: "closed",
    trace_id: "11",
    item_count: 1,
    itemCount: 2,
  });
  assert.deepEqual(lines, ['{"event":"opened","item_count":2}\n']);
});

test("a schema without counts and strings writes neither", () => {
  const lines: string[] = [];
  const logger = createAllowlistLogger(
    { events: SCHEMA.events, phases: SCHEMA.phases, codes: SCHEMA.codes },
    (line) => {
      lines.push(line);
    },
  );
  logger.log("opened", { phase: "start", itemCount: 1, traceId: "11" });
  assert.deepEqual(lines, ['{"event":"opened","phase":"start"}\n']);
});

test("a writer that throws does not make log throw", () => {
  let calls = 0;
  const logger = createAllowlistLogger(SCHEMA, () => {
    calls += 1;
    throw new Error("writer failed");
  });
  assert.doesNotThrow(() => logger.log("opened"));
  assert.equal(calls, 1);
});

test("lines go to stderr when no writer is given", (context) => {
  const lines: unknown[] = [];
  context.mock.method(process.stderr, "write", (line: unknown) => {
    lines.push(line);
    return true;
  });
  createAllowlistLogger(SCHEMA).log("opened", { phase: "start" });
  context.mock.restoreAll();
  assert.deepEqual(lines, ['{"event":"opened","phase":"start"}\n']);
});
