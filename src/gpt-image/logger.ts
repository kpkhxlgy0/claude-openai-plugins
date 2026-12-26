import {
  createAllowlistLogger,
  type SafeLogWriter,
} from "../shared/safe-logger.ts";
import type { ErrorCode } from "./errors.ts";
import { sanitizeRequestId } from "./openai/map-error.ts";

export type SafeLogEvent =
  | "server_start"
  | "server_ready"
  | "server_error"
  | "server_close"
  | "tool_error"
  | "roots_sync"
  | "roots_unavailable";

export type SafeLogPhase =
  | "startup"
  | "initialization"
  | "tool"
  | "roots"
  | "transport"
  | "shutdown";

export interface SafeLogFields {
  readonly code?: ErrorCode;
  readonly phase?: SafeLogPhase;
  readonly requestId?: string;
  readonly rootCount?: number;
  readonly toolCount?: number;
}

export interface SafeLogger {
  log(event: SafeLogEvent, fields?: SafeLogFields): void;
}

export type { SafeLogWriter };

const EVENTS = new Set<SafeLogEvent>([
  "server_start",
  "server_ready",
  "server_error",
  "server_close",
  "tool_error",
  "roots_sync",
  "roots_unavailable",
]);

const PHASES = new Set<SafeLogPhase>([
  "startup",
  "initialization",
  "tool",
  "roots",
  "transport",
  "shutdown",
]);

const ERROR_CODES = new Set<ErrorCode>([
  "CONFIG_MISSING",
  "CONFIG_INVALID",
  "INVALID_INPUT",
  "WORKSPACE_ROOT_REQUIRED",
  "PATH_OUTSIDE_WORKSPACE",
  "INPUT_FILE_INVALID",
  "OUTPUT_EXISTS",
  "AUTHENTICATION_FAILED",
  "MODERATION_BLOCKED",
  "RATE_LIMITED",
  "PROVIDER_FAILURE",
  "INVALID_PROVIDER_RESPONSE",
  "INTERNAL_ERROR",
]);

export function createSafeLogger(write?: SafeLogWriter): SafeLogger {
  return createAllowlistLogger(
    {
      events: EVENTS,
      phases: PHASES,
      codes: ERROR_CODES,
      strings: {
        requestId: { key: "request_id", sanitize: sanitizeRequestId },
      },
      counts: { rootCount: "root_count", toolCount: "tool_count" },
    },
    write,
  );
}
