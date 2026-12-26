import assert from "node:assert/strict";
import test from "node:test";
import { ERROR_CODES } from "../../src/gpt-audio/errors.ts";
import { createSafeLogger } from "../../src/gpt-audio/logger.ts";

type Log = ReturnType<typeof createSafeLogger>["log"];

/** What `write` logs, line by line. */
function linesOf(write: (log: Log) => void): string[] {
  const lines: string[] = [];
  write(createSafeLogger((line) => lines.push(line)).log);
  return lines;
}

test("a log line carries every field under its fixed key and in a fixed order", () => {
  const lines = linesOf((log) => {
    log("tool_error", {
      generationCalls: 1,
      toolCount: 3,
      rootCount: 2,
      phase: "tool",
      code: "GENERATION_COUNT_MISMATCH",
    });
  });
  assert.deepEqual(lines, [
    '{"event":"tool_error","code":"GENERATION_COUNT_MISMATCH","phase":"tool","root_count":2,"tool_count":3,"generation_calls":1}\n',
  ]);
});

test("every event, phase and code of the server can be logged", () => {
  const events = [
    "server_start",
    "server_ready",
    "server_error",
    "server_close",
    "tool_error",
    "roots_sync",
    "roots_unavailable",
    "codex_start",
    "codex_exit",
    "generation_seen",
    "download_done",
    "publish_done",
  ] as const;
  const phases = [
    "startup",
    "initialization",
    "tool",
    "roots",
    "transport",
    "shutdown",
    "codex",
    "download",
    "publish",
  ] as const;
  const lines = linesOf((log) => {
    for (const event of events) log(event);
    for (const phase of phases) log("server_error", { phase });
    for (const code of ERROR_CODES) log("server_error", { code });
  });
  assert.deepEqual(lines, [
    ...events.map((event) => `{"event":"${event}"}\n`),
    ...phases.map((phase) => `{"event":"server_error","phase":"${phase}"}\n`),
    ...ERROR_CODES.map((code) => `{"event":"server_error","code":"${code}"}\n`),
  ]);
});

test("whatever is not on the list is dropped", () => {
  const secret = "SECRET";
  const lines = linesOf((log) => {
    log(secret as never);
    log("tool_error", { code: secret, phase: secret } as never);
    log("tool_error", {
      description: secret,
      path: secret,
      requestId: secret,
      rootCount: secret,
      phase: "tool",
    } as never);
  });
  assert.deepEqual(lines, [
    '{"event":"tool_error"}\n',
    '{"event":"tool_error","phase":"tool"}\n',
  ]);
});

test("a count that is not a non-negative integer is not written", () => {
  const lines = linesOf((log) => {
    for (const generationCalls of [-1, 1.5, NaN, 0]) {
      log("generation_seen", { generationCalls });
    }
  });
  assert.deepEqual(lines, [
    '{"event":"generation_seen"}\n',
    '{"event":"generation_seen"}\n',
    '{"event":"generation_seen"}\n',
    '{"event":"generation_seen","generation_calls":0}\n',
  ]);
});
