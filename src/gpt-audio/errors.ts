import {
  AppError as SharedAppError,
  toErrorResult as sharedToErrorResult,
  type ErrorResult as SharedErrorResult,
  type SharedErrorCode,
} from "../shared/errors.ts";

export type ErrorCode =
  | SharedErrorCode
  | "CODEX_NOT_FOUND"
  | "CODEX_LOGIN_REQUIRED"
  | "CODEX_FAILED"
  | "TIMEOUT"
  | "SOUND_TOOL_NOT_CALLED"
  | "GENERATION_FAILED"
  | "GENERATION_COUNT_MISMATCH"
  | "REQUEST_MISMATCH"
  | "UNEXPECTED_SOUND_CALL"
  | "UNEXPECTED_AGENT_ACTIVITY"
  | "OUTPUT_MISSING"
  | "DOWNLOAD_FAILED"
  | "INVALID_AUDIO"
  | "TASK_NOT_RECOVERABLE";

type AudioErrorCode = Exclude<ErrorCode, SharedErrorCode>;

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

/**
 * One fixed sentence per plugin code. Messages reach the client as they are, so
 * they never hold a path, a link, a number or anything Codex said.
 */
export const ERROR_MESSAGES: Readonly<Record<AudioErrorCode, string>> = {
  CODEX_NOT_FOUND:
    "The Codex CLI was not found; install it, or check the codex_path option",
  CODEX_LOGIN_REQUIRED: "Codex must be signed in with a ChatGPT account",
  CODEX_FAILED: "Codex did not complete the run",
  TIMEOUT: "Codex did not finish within the time limit and was stopped",
  SOUND_TOOL_NOT_CALLED:
    "Codex finished without making the requested Sound tool call",
  GENERATION_FAILED: "The Sound tool call did not complete successfully",
  GENERATION_COUNT_MISMATCH:
    "Codex made a generation call that was not requested or could not be counted, so no audio was published",
  REQUEST_MISMATCH:
    "The generation call did not match the request exactly, so no audio was published",
  UNEXPECTED_SOUND_CALL:
    "Codex made a Sound tool call that was not requested, so no audio was published",
  UNEXPECTED_AGENT_ACTIVITY:
    "Codex used other agents, so its generation calls could not be counted and no audio was published",
  OUTPUT_MISSING: "The Sound tool result did not include the expected audio file",
  DOWNLOAD_FAILED: "The generated audio could not be downloaded",
  INVALID_AUDIO: "The downloaded file is not a supported WAV file",
  TASK_NOT_RECOVERABLE:
    "This task is not recorded as one whose audio can be fetched again",
};

// A record rather than a list, so a code added to the shared type and missing
// here fails to compile.
const SHARED_CODES: Readonly<Record<SharedErrorCode, true>> = {
  INVALID_INPUT: true,
  CONFIG_INVALID: true,
  WORKSPACE_ROOT_REQUIRED: true,
  PATH_OUTSIDE_WORKSPACE: true,
  OUTPUT_EXISTS: true,
  RATE_LIMITED: true,
  INTERNAL_ERROR: true,
};

/** Every code. Log and output schemas take their codes from here. */
export const ERROR_CODES: readonly ErrorCode[] = [
  ...(Object.keys(SHARED_CODES) as SharedErrorCode[]),
  ...(Object.keys(ERROR_MESSAGES) as AudioErrorCode[]),
];

export function audioError(code: AudioErrorCode): AppError {
  return new AppError(code, ERROR_MESSAGES[code]);
}
