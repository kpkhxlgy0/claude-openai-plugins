export type SharedErrorCode =
  | "INVALID_INPUT"
  | "CONFIG_INVALID"
  | "WORKSPACE_ROOT_REQUIRED"
  | "PATH_OUTSIDE_WORKSPACE"
  | "OUTPUT_EXISTS"
  | "RATE_LIMITED"
  | "INTERNAL_ERROR";

// Code is never inferred from the argument, so a plain `new AppError(code, …)`
// accepts the shared codes only. That catches slips but is no guarantee: an
// explicit type argument or an annotated type naming another code still compiles.
// A plugin binds Code to its own table in its errors.ts.
export class AppError<Code extends string = SharedErrorCode> extends Error {
  readonly code: Code;

  constructor(code: NoInfer<Code>, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options);
    this.code = code;
    this.name = "AppError";
  }
}

export interface ErrorResult<Code extends string = SharedErrorCode> {
  isError: true;
  code: Code | "INTERNAL_ERROR";
  message: string;
}

export function toErrorResult<Code extends string = SharedErrorCode>(
  error: unknown,
): ErrorResult<Code> {
  if (error instanceof AppError) {
    // Not checked against Code: callers get whatever code the thrown error carries.
    return {
      isError: true,
      code: error.code,
      message: error.message,
    };
  }

  return {
    isError: true,
    code: "INTERNAL_ERROR",
    message: "INTERNAL_ERROR: An unexpected error occurred",
  };
}
