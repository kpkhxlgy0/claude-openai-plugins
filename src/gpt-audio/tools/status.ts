import type { WorkspaceRootRegistry } from "../../shared/files/workspace-roots.ts";
import type { LoginMethod } from "../codex/inspect.ts";
import { DEFAULT_RELATIVE_OUTPUT_DIR, TESTED_CODEX_VERSION } from "../limits.ts";
import type { RunJournal, RunSummary } from "../runs/journal.ts";
import type { CodexGateway, ToolContext } from "./types.ts";

const RECENT_RUNS = 5;

/**
 * For finding and inspecting Codex. The lookup has no limit of its own, and a PATH
 * entry on a drive that does not answer can take very long.
 */
const CODEX_LIMIT_MS = 20_000;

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
  /** False if there may be runs that `recent_runs` does not show. */
  journal_readable: boolean;
  /** The newest first. */
  recent_runs: RunSummary[];
  server_version: string;
}

type CodexStatus = Pick<
  StatusOutput,
  "codex_found" | "codex_version" | "login_method"
>;

type JournalStatus = Pick<StatusOutput, "journal_readable" | "recent_runs">;

function unknownCodex(found: boolean): CodexStatus {
  return { codex_found: found, codex_version: null, login_method: "unknown" };
}

/** Never rejects, so that it can be abandoned once `expired` is aborted. */
async function findCodex(
  codex: CodexGateway,
  expired: AbortSignal,
): Promise<CodexStatus> {
  let found = false;
  try {
    const command = await codex.locate();
    found = true;
    // Nobody waits for the answer any more, so Codex need not be started for it.
    expired.throwIfAborted();
    const { version, loginMethod } = await codex.inspect(command);
    return {
      codex_found: true,
      codex_version: version,
      login_method: loginMethod,
    };
  } catch {
    return unknownCodex(found);
  }
}

async function readCodex(
  codex: CodexGateway,
  limitMs: number,
): Promise<CodexStatus> {
  const expiry = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<CodexStatus>((resolve) => {
    timer = setTimeout(() => {
      expiry.abort();
      resolve(unknownCodex(false));
    }, limitMs);
  });
  try {
    return await Promise.race([findCodex(codex, expiry.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function readJournal(journal: RunJournal): Promise<JournalStatus> {
  try {
    const recentRuns = await journal.recent(RECENT_RUNS);
    return { journal_readable: true, recent_runs: recentRuns };
  } catch {
    return { journal_readable: false, recent_runs: [] };
  }
}

function readRoots(roots: WorkspaceRootRegistry): string[] {
  try {
    return roots.list().map((root) => root.displayPath);
  } catch {
    return [];
  }
}

/**
 * The setup and the last runs. This is what is left to ask after an interrupted
 * call, so it does not wait for a running one, writes nothing and never rejects.
 * What cannot be found out is reported as unknown; runs that cannot be read are not
 * passed off as none.
 */
export async function getStatus(
  context: ToolContext,
  options: { readonly codexLimitMs?: number } = {},
): Promise<StatusOutput> {
  const { codex, config, journal, roots, serverVersion } = context;
  const { codexLimitMs = CODEX_LIMIT_MS } = options;
  const [codexStatus, journalStatus] = await Promise.all([
    readCodex(codex, codexLimitMs),
    readJournal(journal),
  ]);
  return {
    ...codexStatus,
    tested_codex_version: TESTED_CODEX_VERSION,
    codex_path_configured: config.codexPath !== undefined,
    invalid_settings: [...config.invalid],
    workspace_roots: readRoots(roots),
    default_relative_output_dir: DEFAULT_RELATIVE_OUTPUT_DIR,
    ...journalStatus,
    server_version: serverVersion,
  };
}
