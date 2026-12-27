import { CODEX_QUICK_TIMEOUT_MS } from "../limits.ts";
import type { CodexCommand } from "./locate.ts";
import { runCodexQuick, type QuickResult } from "./run.ts";

export type LoginMethod = "chatgpt" | "api_key" | "none" | "unknown";

export interface CodexInspection {
  /** Null when `codex --version` did not run to a successful end. */
  readonly version: string | null;
  readonly loginMethod: LoginMethod;
}

const MAX_VERSION_LENGTH = 32;

/** Null as well when the version is too long to be one. */
export function parseCodexVersion(output: string): string | null {
  const version = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(output)?.[1];
  return version !== undefined && version.length <= MAX_VERSION_LENGTH ? version : null;
}

/** Codex prints its login status on stderr; both streams are searched. */
export function parseLoginStatus(result: QuickResult): LoginMethod {
  if (result.timedOut) return "unknown";
  const text = `${result.stdout}\n${result.stderr}`;
  if (result.exitCode === 0) {
    if (text.includes("Logged in using ChatGPT")) return "chatgpt";
    if (text.includes("API key")) return "api_key";
  }
  return text.includes("Not logged in") ? "none" : "unknown";
}

/**
 * Asks Codex for its version and how it is signed in. Only these two facts leave
 * this function: what `codex login status` prints may hold part of an API key.
 */
export async function inspectCodex(
  command: CodexCommand,
  env: NodeJS.ProcessEnv,
  timeoutMs: number = CODEX_QUICK_TIMEOUT_MS,
): Promise<CodexInspection> {
  const [version, login] = await Promise.all([
    runCodexQuick(command, ["--version"], env, timeoutMs),
    runCodexQuick(command, ["login", "status"], env, timeoutMs),
  ]);
  return {
    // A launcher that fails may print the version of something else, like Node.
    version: version.exitCode === 0 ? parseCodexVersion(version.stdout) : null,
    loginMethod: parseLoginStatus(login),
  };
}
