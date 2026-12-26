import type { LoginMethod } from "../codex/inspect.ts";
import { DEFAULT_RELATIVE_OUTPUT_DIR, TESTED_CODEX_VERSION } from "../limits.ts";
import type { RunSummary } from "../runs/journal.ts";
import type { CodexGateway, ToolContext } from "./types.ts";

const RECENT_RUNS = 5;

export interface StatusOutput {
  codex_found: boolean;
  codex_version: string | null;
  tested_codex_version: string;
  login_method: LoginMethod;
  codex_path_configured: boolean;
  /** The names of the settings that were given but are ignored. */
  invalid_settings: string[];
  workspace_roots: string[];
  default_relative_output_dir: string;
  /** The newest first. */
  recent_runs: RunSummary[];
  server_version: string;
}

type CodexStatus = Pick<
  StatusOutput,
  "codex_found" | "codex_version" | "login_method"
>;

async function readCodex(codex: CodexGateway): Promise<CodexStatus> {
  let found = false;
  try {
    const command = await codex.locate();
    found = true;
    const { version, loginMethod } = await codex.inspect(command);
    return {
      codex_found: true,
      codex_version: version,
      login_method: loginMethod,
    };
  } catch {
    return { codex_found: found, codex_version: null, login_method: "unknown" };
  }
}

/** Empty if it cannot be read. */
async function readList<T>(read: () => T[] | Promise<T[]>): Promise<T[]> {
  try {
    return await read();
  } catch {
    return [];
  }
}

/**
 * The setup and the last runs. This is what is left to ask after an interrupted
 * call, so it does not wait for a running one, writes nothing and never rejects:
 * what cannot be found out is reported as unknown.
 */
export async function getStatus(context: ToolContext): Promise<StatusOutput> {
  const { codex, config, journal, roots, serverVersion } = context;
  const [codexStatus, workspaceRoots, recentRuns] = await Promise.all([
    readCodex(codex),
    readList(() => roots.list().map((root) => root.displayPath)),
    readList(() => journal.recent(RECENT_RUNS)),
  ]);
  return {
    ...codexStatus,
    tested_codex_version: TESTED_CODEX_VERSION,
    codex_path_configured: config.codexPath !== undefined,
    invalid_settings: [...config.invalid],
    workspace_roots: workspaceRoots,
    default_relative_output_dir: DEFAULT_RELATIVE_OUTPUT_DIR,
    recent_runs: recentRuns,
    server_version: serverVersion,
  };
}
