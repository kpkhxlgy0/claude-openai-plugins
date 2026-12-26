import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { CodexCommand } from "../../../src/gpt-audio/codex/locate.ts";

const FAKE_CODEX = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));

/** What a short command (`--version`, `login status`) prints before it ends. */
export interface FakeProbePlan {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  /** How long it stays alive after printing. */
  hangMs?: number;
}

export interface FakeCodexPlan {
  version?: FakeProbePlan;
  login?: FakeProbePlan;
  exec?: {
    /** Printed to stdout one by one, each with a newline. */
    lines?: string[];
    lineDelayMs?: number;
    /** Printed to stdout after the lines, without a newline. */
    unterminated?: string;
    exitCode?: number;
    /** Stays alive after printing. */
    hangAfterLines?: boolean;
    /** Starts a process of its own that does not end, and records its pid. */
    spawnGrandchild?: boolean;
    /** Written to the file that `-o` names. */
    lastMessage?: string;
    stderr?: string;
  };
  /** Where an `exec` run records what it received. A new file if not given. */
  recordTo?: string;
}

/** What an `exec` run received. */
export interface FakeCodexRecord {
  argv: string[];
  stdin: string;
  hadCodexApiKey: boolean;
  /** Of the fake itself. */
  pid: number;
  grandchildPid: number | null;
}

export interface FakeCodex {
  readonly command: CodexCommand;
  /** This process's environment plus the variable that names the plan. */
  readonly env: NodeJS.ProcessEnv;
  /** Rejects with ENOENT while no `exec` run has read its standard input. */
  readRecord(): Promise<FakeCodexRecord>;
}

/** Writes the plan into `directory`, which may hold the files of several fakes. */
export async function prepareFakeCodex(
  directory: string,
  plan: FakeCodexPlan,
): Promise<FakeCodex> {
  const id = randomUUID();
  const planFile = path.join(directory, `fake-codex-plan-${id}.json`);
  const recordTo =
    plan.recordTo ?? path.join(directory, `fake-codex-record-${id}.json`);
  await writeFile(planFile, JSON.stringify({ ...plan, recordTo }));

  return {
    command: {
      file: process.execPath,
      prefixArgs: [FAKE_CODEX],
      viaCmd: false,
    },
    env: { ...process.env, FAKE_CODEX_PLAN: planFile },
    readRecord: async () =>
      JSON.parse(await readFile(recordTo, "utf8")) as FakeCodexRecord,
  };
}
