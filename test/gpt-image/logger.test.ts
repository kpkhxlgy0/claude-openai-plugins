import assert from "node:assert/strict";
import test from "node:test";
import { createSafeLogger } from "../../src/gpt-image/logger.ts";

test("a log line carries every image field under its fixed key and in a fixed order", () => {
  const lines: string[] = [];
  createSafeLogger((line) => lines.push(line)).log("tool_error", {
    toolCount: 3,
    rootCount: 2,
    requestId: "req_123",
    phase: "tool",
    code: "PROVIDER_FAILURE",
  });
  assert.deepEqual(lines, [
    '{"event":"tool_error","code":"PROVIDER_FAILURE","phase":"tool","request_id":"req_123","root_count":2,"tool_count":3}\n',
  ]);
});

test("a request ID the sanitizer rejects is omitted and the rest of the line stays", () => {
  const lines: string[] = [];
  createSafeLogger((line) => lines.push(line)).log("tool_error", {
    code: "PROVIDER_FAILURE",
    phase: "tool",
    requestId: "req 123\nsecret",
    rootCount: 2,
    toolCount: 3,
  });
  assert.deepEqual(lines, [
    '{"event":"tool_error","code":"PROVIDER_FAILURE","phase":"tool","root_count":2,"tool_count":3}\n',
  ]);
});
