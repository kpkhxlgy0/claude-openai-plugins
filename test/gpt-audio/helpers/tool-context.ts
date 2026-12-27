import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { WavReceipt } from "../../../src/gpt-audio/codex/audit.ts";
import { runCodexExec } from "../../../src/gpt-audio/codex/run.ts";
import {
  probeOutput,
  publishAudio,
} from "../../../src/gpt-audio/files/audio-output.ts";
import { TESTED_CODEX_VERSION } from "../../../src/gpt-audio/limits.ts";
import { RunJournal } from "../../../src/gpt-audio/runs/journal.ts";
import type {
  CodexGateway,
  ToolContext,
} from "../../../src/gpt-audio/tools/types.ts";
import { WorkspacePaths } from "../../../src/shared/files/workspace-paths.ts";
import { WorkspaceRootRegistry } from "../../../src/shared/files/workspace-roots.ts";
import { Semaphore } from "../../../src/shared/semaphore.ts";
import { envelope, soundCall } from "./codex-events.ts";
import {
  prepareFakeCodex,
  type FakeCodex,
  type FakeCodexPlan,
  type FakeCodexRecord,
} from "./fake-codex.ts";
import { makeWav } from "./wav-fixtures.ts";

/** The request that the events below answer. */
export const REQUEST = {
  description: "A single soft wooden click, dry and close.",
  seconds: 1,
  seed: 20_261_227,
};

/** Windows takes each of these for free, but no program can save a file there. */
export const UNUSABLE_ON_WINDOWS = [
  "sounds/what?.wav",
  "cl*ick.wav",
  "cl<ick.wav",
  "cl>ick.wav",
  "cl|ick.wav",
  'cl"ick.wav',
  "sounds./click.wav",
  "sounds /click.wav",
  `${"a".repeat(296)}.wav`,
  `${"a".repeat(300)}/click.wav`,
];

/** One event of the generation call that REQUEST asks for, unless told otherwise. */
export function generationEvent(
  phase: "started" | "completed",
  overrides: Partial<Parameters<typeof soundCall>[0]> = {},
): string {
  return soundCall({
    id: "item_1",
    tool: "sound.generate_audio",
    phase,
    arguments: {
      caption: { description: REQUEST.description },
      seconds: REQUEST.seconds,
      seed: REQUEST.seed,
    },
    ...overrides,
  });
}

/** All events of a run with that one call. */
export function generationRun(
  overrides: Partial<Parameters<typeof soundCall>[0]> = {},
): string[] {
  return envelope([
    generationEvent("started", overrides),
    generationEvent("completed", overrides),
  ]);
}

/** Polls, so that no test depends on how long something takes. */
export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  message: string,
): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!(await condition())) {
    assert.ok(performance.now() < deadline, message);
    await delay(10);
  }
}

export type ToolContextOverrides = Omit<Partial<ToolContext>, "codex"> & {
  readonly codex?: Partial<CodexGateway>;
  /** What the fake Codex does; if not given, exactly what REQUEST asks for. */
  readonly plan?: FakeCodexPlan;
};

export interface TestToolContext {
  readonly context: ToolContext;
  /** The one approved root, canonical like the absolute paths in results. */
  readonly workspace: string;
  /** Where the private directories of the runs are created. */
  readonly tempRoot: string;
  readonly fakeCodex: FakeCodex;
  /** The receipts of all downloads so far, whichever downloader is used. */
  readonly downloads: readonly WavReceipt[];
  /** Changes what the fake does from its next start on, and forgets the record. */
  setPlan(plan: FakeCodexPlan): Promise<void>;
  /** What the last `exec` run received; rejects with ENOENT if there was none. */
  readRecord(): Promise<FakeCodexRecord>;
  /** Fails if there was an `exec` run since the last setPlan. */
  assertCodexNotStarted(): Promise<void>;
  /** The whole file; empty if there is none. */
  readJournal(): Promise<string>;
  /** Stops every Codex that is still running and removes all directories. */
  dispose(): Promise<void>;
}

/** Everything is real except Codex and the download. */
export async function makeToolContext(
  overrides: ToolContextOverrides = {},
): Promise<TestToolContext> {
  const {
    plan = { exec: { lines: generationRun() } },
    codex = {},
    download = async () => makeWav({ frames: 48_000 }),
    ...others
  } = overrides;

  const base = await realpath(
    await mkdtemp(path.join(tmpdir(), "gpt-audio-test-")),
  );
  const workspace = path.join(base, "workspace");
  const pluginDataRoot = path.join(base, "data");
  const fakeDirectory = path.join(base, "fake");
  const tempRoot = path.join(base, "temp");
  for (const directory of [workspace, pluginDataRoot, fakeDirectory, tempRoot]) {
    await mkdir(directory);
  }

  const recordTo = path.join(fakeDirectory, "record.json");
  const fakeCodex = await prepareFakeCodex(fakeDirectory, { ...plan, recordTo });
  const planFile = fakeCodex.env["FAKE_CODEX_PLAN"];
  assert.ok(planFile !== undefined);

  const stopAll = new AbortController();
  const running = new Set<Promise<unknown>>();
  const exec: CodexGateway["exec"] = async (options) => {
    // Follows the caller's signal, and stops with the test as well.
    const controller = new AbortController();
    for (const signal of [options.signal, stopAll.signal]) {
      const stop = (): void => controller.abort(signal?.reason);
      if (signal?.aborted) stop();
      signal?.addEventListener("abort", stop, { once: true });
    }
    const run = runCodexExec({
      ...options,
      signal: controller.signal,
      env: fakeCodex.env,
    });
    running.add(run);
    try {
      return await run;
    } finally {
      running.delete(run);
    }
  };

  const roots = new WorkspaceRootRegistry();
  await roots.replace([workspace]);
  const downloads: WavReceipt[] = [];

  const context: ToolContext = {
    config: { workspaceRoot: workspace, pluginDataRoot, invalid: [] },
    roots,
    paths: new WorkspacePaths(roots),
    gate: new Semaphore(1, 8, "Too many audio requests are already queued"),
    journal: new RunJournal(pluginDataRoot),
    publish: publishAudio,
    probeOutput,
    serverVersion: "0.0.0-test",
    codexTimeoutMs: 5_000,
    heartbeatMs: 60_000,
    codexLimitMs: 20_000,
    now: () => new Date(),
    randomBytes,
    randomSeed: () => REQUEST.seed,
    makeTempDir: () => mkdtemp(path.join(tempRoot, "run-")),
    ...others,
    codex: {
      locate: async () => fakeCodex.command,
      inspect: async () => ({
        version: TESTED_CODEX_VERSION,
        loginMethod: "chatgpt",
      }),
      exec,
      ...codex,
    },
    download: (receipt, signal) => {
      downloads.push(receipt);
      return download(receipt, signal);
    },
  };

  return {
    context,
    workspace,
    tempRoot,
    fakeCodex,
    downloads,
    setPlan: async (next) => {
      await rm(recordTo, { force: true });
      await writeFile(planFile, JSON.stringify({ ...next, recordTo }));
    },
    readRecord: fakeCodex.readRecord,
    assertCodexNotStarted: () =>
      assert.rejects(fakeCodex.readRecord(), { code: "ENOENT" }),
    readJournal: async () => {
      try {
        return await readFile(path.join(pluginDataRoot, "runs.jsonl"), "utf8");
      } catch {
        return "";
      }
    },
    dispose: async () => {
      stopAll.abort(new Error("The test is over"));
      await Promise.allSettled(running);
      // Calls that a failed test left behind end now, and would create their
      // files again. This one gets its turn after them, unless it is refused.
      await context.gate.runExclusive(() => undefined).catch(() => undefined);
      await rm(base, { recursive: true, force: true, maxRetries: 10 });
    },
  };
}

export async function withToolContext(
  overrides: ToolContextOverrides,
  run: (tools: TestToolContext) => Promise<void>,
): Promise<void> {
  const tools = await makeToolContext(overrides);
  try {
    await run(tools);
  } finally {
    await tools.dispose();
  }
}
