import type { WorkspacePaths } from "../../shared/files/workspace-paths.ts";
import type { WorkspaceRootRegistry } from "../../shared/files/workspace-roots.ts";
import type { Semaphore } from "../../shared/semaphore.ts";
import type { CodexInspection } from "../codex/inspect.ts";
import type { CodexCommand } from "../codex/locate.ts";
import type { CodexExecOptions, CodexExecResult } from "../codex/run.ts";
import type { RuntimeConfig } from "../config/environment.ts";
import type { Downloader } from "../download/download.ts";
import type { AudioPublisher, OutputProbe } from "../files/audio-output.ts";
import type { RunJournal } from "../runs/journal.ts";

/** Everything the tools do with the Codex CLI. */
export interface CodexGateway {
  locate(): Promise<CodexCommand>;
  inspect(command: CodexCommand): Promise<CodexInspection>;
  /**
   * Rejects with the signal's reason when cancelled, and otherwise with an AppError
   * only if Codex was refused or could not be started.
   */
  exec(options: Omit<CodexExecOptions, "env">): Promise<CodexExecResult>;
}

/** A step of a job. Holds nothing but counts, so that it can be logged. */
export type JobEvent =
  | { readonly kind: "codex_start" }
  | { readonly kind: "codex_exit" }
  | { readonly kind: "generation_seen"; readonly generationCalls: number }
  | { readonly kind: "download_done" }
  | { readonly kind: "publish_done" };

export interface ToolContext {
  readonly config: RuntimeConfig;
  readonly roots: WorkspaceRootRegistry;
  readonly paths: WorkspacePaths;
  /** Lets one Codex run at a time. */
  readonly gate: Semaphore;
  readonly journal: RunJournal;
  readonly codex: CodexGateway;
  readonly download: Downloader;
  readonly publish: AudioPublisher;
  /** Links files in the same way as `publish`. */
  readonly probeOutput: OutputProbe;
  readonly serverVersion: string;
  readonly codexTimeoutMs: number;
  /**
   * For finding Codex, for trying out the output location, and in the status for
   * inspecting Codex, too. The first two have no limit of their own, and a drive that
   * does not answer can take very long.
   */
  readonly codexLimitMs: number;
  /** How often progress is reported while a call waits or Codex runs. */
  readonly heartbeatMs: number;
  readonly now: () => Date;
  readonly randomBytes: (size: number) => Buffer;
  /** An integer from 0 to 2^48 - 1. */
  readonly randomSeed: () => number;
  /** Creates a private directory outside the workspace. */
  readonly makeTempDir: () => Promise<string>;
  /** What it throws is ignored. */
  readonly observe?: (event: JobEvent) => void;
}

/** What belongs to a single call of a tool. */
export interface ToolCall {
  readonly signal?: AbortSignal;
  /** Receives fixed sentences without any data. What it throws is ignored. */
  readonly progress?: (message: string) => void;
}
