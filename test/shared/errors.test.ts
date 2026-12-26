import assert from "node:assert/strict";
import test from "node:test";

import { AppError, toErrorResult } from "../../src/shared/errors.ts";

test("AppError carries the code in its message and name", () => {
  const error = new AppError("OUTPUT_EXISTS", "already there");
  assert.equal(error.code, "OUTPUT_EXISTS");
  assert.equal(error.message, "OUTPUT_EXISTS: already there");
  assert.equal(error.name, "AppError");
});

test("toErrorResult keeps an AppError and hides anything else", () => {
  assert.deepEqual(toErrorResult(new AppError("RATE_LIMITED", "busy")), {
    isError: true,
    code: "RATE_LIMITED",
    message: "RATE_LIMITED: busy",
  });
  assert.deepEqual(toErrorResult(new Error("secret detail")), {
    isError: true,
    code: "INTERNAL_ERROR",
    message: "INTERNAL_ERROR: An unexpected error occurred",
  });
});

test("the gpt-image AppError is the shared class", async () => {
  const image = await import("../../src/gpt-image/errors.ts");
  assert.ok(new image.AppError("CONFIG_MISSING", "x") instanceof AppError);
  // Last: strict equality narrows image.AppError to the shared constructor type.
  assert.equal(image.AppError, AppError);
});

// Never called: `npm run typecheck` proves that a plain `new AppError(code, …)`
// accepts the shared codes only. An explicit type argument or an annotated type
// naming another code still compiles.
function pluginCodesFailTypeChecking(): void {
  new AppError("INVALID_INPUT", "a shared code");
  // @ts-expect-error CONFIG_MISSING belongs to gpt-image, not to shared code.
  new AppError("CONFIG_MISSING", "a plugin code");
}
