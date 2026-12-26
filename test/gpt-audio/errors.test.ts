import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError,
  audioError,
  ERROR_CODES,
  ERROR_MESSAGES,
  toErrorResult,
  type ErrorCode,
} from "../../src/gpt-audio/errors.ts";
import {
  AppError as SharedAppError,
  type SharedErrorCode,
} from "../../src/shared/errors.ts";

const SHARED_CODES: readonly SharedErrorCode[] = [
  "INVALID_INPUT",
  "CONFIG_INVALID",
  "WORKSPACE_ROOT_REQUIRED",
  "PATH_OUTSIDE_WORKSPACE",
  "OUTPUT_EXISTS",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
];

const PLUGIN_CODES: readonly Exclude<ErrorCode, SharedErrorCode>[] = [
  "CODEX_NOT_FOUND",
  "CODEX_LOGIN_REQUIRED",
  "CODEX_FAILED",
  "TIMEOUT",
  "SOUND_TOOL_NOT_CALLED",
  "GENERATION_FAILED",
  "GENERATION_COUNT_MISMATCH",
  "REQUEST_MISMATCH",
  "UNEXPECTED_SOUND_CALL",
  "UNEXPECTED_AGENT_ACTIVITY",
  "OUTPUT_MISSING",
  "DOWNLOAD_FAILED",
  "INVALID_AUDIO",
  "TASK_NOT_RECOVERABLE",
];

test("ERROR_CODES lists the shared and plugin codes once each", () => {
  assert.equal(ERROR_CODES.length, 21);
  assert.equal(new Set(ERROR_CODES).size, 21);
  for (const code of [...SHARED_CODES, ...PLUGIN_CODES]) {
    assert.ok((ERROR_CODES as readonly string[]).includes(code), code);
  }
});

test("audioError builds the shared AppError with the fixed message", () => {
  const error = audioError("DOWNLOAD_FAILED");
  assert.ok(error instanceof SharedAppError);
  assert.equal(error.code, "DOWNLOAD_FAILED");
  assert.equal(
    error.message,
    `DOWNLOAD_FAILED: ${ERROR_MESSAGES.DOWNLOAD_FAILED}`,
  );
  assert.equal(error.cause, undefined);
  assert.deepEqual(toErrorResult(error), {
    isError: true,
    code: "DOWNLOAD_FAILED",
    message: error.message,
  });
});

test("the gpt-audio AppError is the shared class", () => {
  assert.equal(AppError, SharedAppError);
});

test("fixed messages hold no link, path or number", () => {
  const messages = Object.entries(ERROR_MESSAGES);
  assert.equal(messages.length, 14);
  for (const [code, message] of messages) {
    assert.notEqual(message.trim(), "", code);
    assert.doesNotMatch(message, /https?:|[\\/]|\d/, code);
  }
});
