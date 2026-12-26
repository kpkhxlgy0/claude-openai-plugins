import {
  AppError as SharedAppError,
  toErrorResult as sharedToErrorResult,
  type ErrorResult as SharedErrorResult,
  type SharedErrorCode,
} from "../shared/errors.ts";

export type ErrorCode =
  | SharedErrorCode
  | "CONFIG_MISSING"
  | "INPUT_FILE_INVALID"
  | "AUTHENTICATION_FAILED"
  | "MODERATION_BLOCKED"
  | "PROVIDER_FAILURE"
  | "INVALID_PROVIDER_RESPONSE";

export type AppError = SharedAppError<ErrorCode>;

// The shared class itself, not a subclass: `instanceof` has to recognize the
// errors shared code throws. The constructor type narrows `code` to ErrorCode.
export const AppError: new (
  code: ErrorCode,
  message: string,
  options?: ErrorOptions,
) => AppError = SharedAppError;

export type ErrorResult = SharedErrorResult<ErrorCode>;

export const toErrorResult: (error: unknown) => ErrorResult =
  sharedToErrorResult<ErrorCode>;
