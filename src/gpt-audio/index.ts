import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WorkspaceRootRegistry } from "../shared/files/workspace-roots.ts";
import { loadEnvironment } from "./config/environment.ts";
import { toErrorResult } from "./errors.ts";
import { createSafeLogger } from "./logger.ts";
import { createProcessToolContext } from "./process-context.ts";
import { createAudioServer, RunningCalls } from "./server.ts";

const SERVER_VERSION = "0.1.0";

/** Enough to kill the process tree of a Codex run and to record how it ended. */
const SHUTDOWN_LIMIT_MS = 10_000;

/** SIGHUP is sent when the terminal is closed. */
const END_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const logger = createSafeLogger();

/** Node itself would print the error, and its message or its cause may hold paths. */
function onUncaughtError(): void {
  logger.log("server_error", { code: "INTERNAL_ERROR" });
  process.exit(1);
}

async function main(): Promise<void> {
  // Before anything is logged: unhandled, a failed write would end this process.
  process.stderr.on("error", () => {
    // Nobody reads the log, which is no reason to stop.
  });
  process.on("uncaughtException", onUncaughtError);
  process.on("unhandledRejection", onUncaughtError);

  const config = loadEnvironment(process.env);
  for (const _setting of config.invalid) {
    logger.log("server_error", { phase: "startup", code: "CONFIG_INVALID" });
  }

  const roots = new WorkspaceRootRegistry();
  let environmentRoot: string | undefined;
  if (config.workspaceRoot !== undefined) {
    try {
      await roots.replace([config.workspaceRoot]);
      environmentRoot = roots.list()[0]?.canonicalPath;
    } catch (error) {
      logger.log("server_error", {
        phase: "startup",
        code: toErrorResult(error).code,
      });
    }
  }

  const runningCalls = new RunningCalls();
  const server = createAudioServer({
    context: createProcessToolContext({
      config,
      roots,
      serverVersion: SERVER_VERSION,
    }),
    logger,
    ...(environmentRoot === undefined ? {} : { environmentRoot }),
    runningCalls,
  });
  const transport = new StdioServerTransport();

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (exitCode: number): Promise<void> => {
    if (exitCode !== 0 || process.exitCode === undefined) {
      process.exitCode = exitCode;
    }
    shutdownPromise ??= (async () => {
      try {
        await server.close();
      } catch (error) {
        logger.log("server_error", {
          phase: "shutdown",
          code: toErrorResult(error).code,
        });
      }
      // Until then, signals stay handled: a client that ends its servers first
      // closes their input and sends a signal soon after.
      await runningCalls.settled(SHUTDOWN_LIMIT_MS);
      for (const signal of END_SIGNALS) process.off(signal, onEnd);
    })();
    return shutdownPromise;
  };
  function onEnd(): void {
    void shutdown(0);
  }
  const logTransportError = (): void => {
    logger.log("server_error", { phase: "transport", code: "INTERNAL_ERROR" });
  };

  for (const signal of END_SIGNALS) process.on(signal, onEnd);
  process.stdin.once("end", onEnd);
  // Called for a message that cannot be read, too, which must not end a paid run.
  transport.onerror = logTransportError;
  process.stdin.on("error", () => void shutdown(1));
  // The transport does not handle errors of its output. Unhandled, such an error
  // would end this process at once, and Codex would go on without it.
  process.stdout.on("error", () => {
    logTransportError();
    void shutdown(1);
  });
  transport.onclose = () => {
    logger.log("server_close", { phase: "shutdown" });
  };

  try {
    await server.connect(transport);
    logger.log("server_ready", {
      phase: "initialization",
      rootCount: roots.list().length,
    });
  } catch (error) {
    logger.log("server_error", {
      phase: "startup",
      code: toErrorResult(error).code,
    });
    await shutdown(1);
  }
}

void main().catch((error: unknown) => {
  logger.log("server_error", {
    phase: "startup",
    code: toErrorResult(error).code,
  });
  process.exitCode = 1;
});
