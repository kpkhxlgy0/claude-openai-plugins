import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { AppError, audioError } from "../errors.ts";

export interface CodexCommand {
  /** The absolute path of the file to start. */
  readonly file: string;
  /** Placed before the actual arguments. */
  readonly prefixArgs: readonly string[];
  /** True for a Windows .cmd or .bat launcher, which only cmd.exe can start. */
  readonly viaCmd: boolean;
}

export interface LocateOptions {
  readonly configuredPath?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}

/** In the order they are tried within one directory. */
const WINDOWS_FILE_NAMES = ["codex.exe", "codex.cmd", "codex.bat"];

/**
 * The value of a system variable, whatever the case of its name: a copy of
 * `process.env` is case-sensitive, and Git Bash hands down PATH and COMSPEC where
 * Windows has Path and ComSpec. Undefined when it is missing or empty.
 */
export function readSystemVariable(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  // Of several spellings, the first one in this order is also the one that Node
  // hands to a child process on Windows.
  const key = Object.keys(env)
    .sort()
    .find((candidate) => candidate.toUpperCase() === name.toUpperCase());
  return (key === undefined ? undefined : env[key]) || undefined;
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Undefined for a file type that Windows cannot start as Codex. */
function toCommand(file: string, onWindows: boolean): CodexCommand | undefined {
  const extension = path.extname(file).toLowerCase();
  if (!onWindows || extension === ".exe") {
    return { file, prefixArgs: [], viaCmd: false };
  }
  if (extension === ".cmd" || extension === ".bat") {
    return { file, prefixArgs: [], viaCmd: true };
  }
  return undefined;
}

async function useConfiguredPath(
  configuredPath: string,
  onWindows: boolean,
): Promise<CodexCommand> {
  if (!path.isAbsolute(configuredPath)) {
    throw new AppError("CONFIG_INVALID", "codex_path must be an absolute path");
  }
  // Resolved because \tools\codex.exe counts as absolute, while its drive would
  // depend on the directory it is started from.
  const file = path.resolve(configuredPath);
  if (!(await isFile(file))) throw audioError("CODEX_NOT_FOUND");
  const command = toCommand(file, onWindows);
  if (command === undefined) {
    throw new AppError(
      "CONFIG_INVALID",
      "codex_path must point to an .exe or .cmd file",
    );
  }
  return command;
}

async function searchPath(
  env: NodeJS.ProcessEnv,
  onWindows: boolean,
): Promise<CodexCommand> {
  const directories = (readSystemVariable(env, "PATH") ?? "")
    .split(path.delimiter)
    // An empty or relative entry stands for a place below the working directory,
    // which may be a project with a planted codex in it.
    .filter((directory) => path.isAbsolute(directory));
  for (const directory of directories) {
    for (const name of onWindows ? WINDOWS_FILE_NAMES : ["codex"]) {
      const file = path.resolve(directory, name);
      const command = toCommand(file, onWindows);
      if (command === undefined || !(await isFile(file))) continue;
      if (onWindows || (await isExecutable(file))) return command;
    }
  }
  throw audioError("CODEX_NOT_FOUND");
}

/** Finds the Codex CLI: the configured path if there is one, else on the PATH. */
export async function locateCodex(options: LocateOptions): Promise<CodexCommand> {
  const { configuredPath, env, platform } = options;
  const onWindows = platform === "win32";
  return configuredPath === undefined
    ? searchPath(env, onWindows)
    : useConfiguredPath(configuredPath, onWindows);
}
