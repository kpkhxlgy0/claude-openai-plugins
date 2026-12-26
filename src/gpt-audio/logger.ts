import {
  createAllowlistLogger,
  type SafeLogWriter,
} from "../shared/safe-logger.ts";
import { ERROR_CODES, type ErrorCode } from "./errors.ts";

const EVENTS = [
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

const PHASES = [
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

export type LogEvent = (typeof EVENTS)[number];

/** No field holds free text: a log line cannot give away a path or a prompt. */
export interface LogFields {
  readonly code?: ErrorCode;
  readonly phase?: (typeof PHASES)[number];
  readonly rootCount?: number;
  readonly toolCount?: number;
  readonly generationCalls?: number;
}

export type SafeLogger = ReturnType<typeof createSafeLogger>;

/** Writes to standard error if `write` is not given. */
export function createSafeLogger(write?: SafeLogWriter): {
  log(event: LogEvent, fields?: LogFields): void;
} {
  return createAllowlistLogger(
    {
      events: new Set(EVENTS),
      phases: new Set(PHASES),
      codes: new Set(ERROR_CODES),
      counts: {
        rootCount: "root_count",
        toolCount: "tool_count",
        generationCalls: "generation_calls",
      },
    },
    write,
  );
}
