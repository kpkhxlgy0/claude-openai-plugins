import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkspacePaths } from "../shared/files/workspace-paths.ts";
import type { WorkspaceRootRegistry } from "../shared/files/workspace-roots.ts";
import { Semaphore } from "../shared/semaphore.ts";
import { inspectCodex } from "./codex/inspect.ts";
import { locateCodex } from "./codex/locate.ts";
import { childEnvironment, runCodexExec } from "./codex/run.ts";
import type { RuntimeConfig } from "./config/environment.ts";
import { downloadWav } from "./download/download.ts";
import { probeOutput, publishAudio } from "./files/audio-output.ts";
import { CODEX_TIMEOUT_MS, MAX_PENDING_REQUESTS } from "./limits.ts";
import { RunJournal } from "./runs/journal.ts";
import type { ToolContext } from "./tools/types.ts";

const HEARTBEAT_MS = 30_000;
const CODEX_LIMIT_MS = 20_000;

/**
 * The context of the real server. It holds the gate that lets one Codex run at a
 * time, so a process must not create a second one.
 */
export function createProcessToolContext(options: {
  config: RuntimeConfig;
  roots: WorkspaceRootRegistry;
  serverVersion: string;
}): ToolContext {
  const { config, roots, serverVersion } = options;
  const { codexPath, pluginDataRoot } = config;
  return {
    config,
    roots,
    paths: new WorkspacePaths(roots),
    gate: new Semaphore(
      1,
      MAX_PENDING_REQUESTS,
      "Too many audio requests are already queued",
    ),
    journal: new RunJournal(pluginDataRoot),
    codex: {
      locate: () =>
        locateCodex({
          ...(codexPath === undefined ? {} : { configuredPath: codexPath }),
          env: process.env,
          platform: process.platform,
        }),
      inspect: (command) =>
        inspectCodex(command, childEnvironment(process.env)),
      exec: (execOptions) =>
        runCodexExec({ ...execOptions, env: childEnvironment(process.env) }),
    },
    download: downloadWav,
    publish: publishAudio,
    probeOutput,
    serverVersion,
    codexTimeoutMs: CODEX_TIMEOUT_MS,
    codexLimitMs: CODEX_LIMIT_MS,
    heartbeatMs: HEARTBEAT_MS,
    now: () => new Date(),
    randomBytes,
    // Not randomInt, whose range has to be smaller than 2^48.
    randomSeed: () => randomBytes(6).readUIntBE(0, 6),
    makeTempDir: () => mkdtemp(path.join(os.tmpdir(), "gpt-audio-")),
  };
}
