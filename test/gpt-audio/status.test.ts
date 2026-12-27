import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test, { mock } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { inspectCodex } from "../../src/gpt-audio/codex/inspect.ts";
import type { CodexCommand } from "../../src/gpt-audio/codex/locate.ts";
import { loadEnvironment } from "../../src/gpt-audio/config/environment.ts";
import { AppError, audioError } from "../../src/gpt-audio/errors.ts";
import { RunJournal } from "../../src/gpt-audio/runs/journal.ts";
import { fetchAudioResult } from "../../src/gpt-audio/tools/fetch.ts";
import { generateAudio } from "../../src/gpt-audio/tools/generate.ts";
import {
  getStatus,
  type StatusOutput,
} from "../../src/gpt-audio/tools/status.ts";
import type {
  CodexGateway,
  ToolContext,
} from "../../src/gpt-audio/tools/types.ts";
import {
  envelope,
  FIXTURE_TASK_ID,
  loadFixtureLines,
} from "./helpers/codex-events.ts";
import type { FakeCodexPlan } from "./helpers/fake-codex.ts";
import {
  generationEvent,
  REQUEST,
  waitFor,
  withToolContext,
  type TestToolContext,
} from "./helpers/tool-context.ts";

/** The status when all is well and nothing has been run yet. */
function healthyStatus({ workspace }: TestToolContext): StatusOutput {
  return {
    codex_found: true,
    codex_version: "0.180.0",
    tested_codex_version: "0.180.0",
    login_method: "chatgpt",
    codex_path_configured: false,
    invalid_settings: [],
    workspace_roots: [workspace],
    default_relative_output_dir: ".claude/generated-audio/gpt-audio",
    journal_readable: true,
    recent_runs: [],
    server_version: "0.0.0-test",
  };
}

const NO_CODEX = {
  codex_found: false,
  codex_version: null,
  login_method: "unknown",
} as const;
const NO_JOURNAL = { journal_readable: false, recent_runs: [] };

/** The status with the real inspection, which asks the fake Codex. */
function getInspectedStatus({
  context,
  fakeCodex,
}: TestToolContext): Promise<StatusOutput> {
  return getStatus({
    ...context,
    codex: {
      ...context.codex,
      inspect: (command) => inspectCodex(command, fakeCodex.env),
    },
  });
}

test("the status shows the setup and starts no run", async () => {
  const plan: FakeCodexPlan = {
    version: { stdout: "codex-cli 0.180.0\n" },
    login: { stderr: "Logged in using ChatGPT\n" },
  };
  await withToolContext({ plan }, async (tools) => {
    assert.deepEqual(await getInspectedStatus(tools), healthyStatus(tools));
    await tools.assertCodexNotStarted();
    assert.equal(tools.downloads.length, 0);
    assert.equal(await tools.readJournal(), "");
  });
});

test("what login status prints does not get into the status", async () => {
  const fragment = "KEY-FRAGMENT-7f3a";
  const plan: FakeCodexPlan = {
    version: { stdout: "codex-cli 0.181.0\n" },
    login: {
      stdout: `${fragment}\n`,
      stderr: `Logged in using an API key - ${fragment}\n`,
    },
  };
  await withToolContext({ plan }, async (tools) => {
    const status = await getInspectedStatus(tools);
    assert.deepEqual(status, {
      ...healthyStatus(tools),
      codex_version: "0.181.0",
      login_method: "api_key",
    });
    assert.ok(!JSON.stringify(status).includes(fragment));
  });
});

test("whatever cannot be read is unknown, and the rest is still there", async (t) => {
  const fail = (): never => {
    throw new Error("unforeseen");
  };
  const noInspection = { ...NO_CODEX, codex_found: true };
  const cases: {
    name: string;
    sabotage: (context: ToolContext) => void;
    expected: Partial<StatusOutput>;
  }[] = [
    {
      name: "no Codex",
      sabotage: ({ codex }) => {
        mock.method(codex, "locate", () =>
          Promise.reject(audioError("CODEX_NOT_FOUND")),
        );
      },
      expected: NO_CODEX,
    },
    {
      name: "a lookup that fails",
      sabotage: ({ codex }) => void mock.method(codex, "locate", fail),
      expected: NO_CODEX,
    },
    {
      name: "a launcher that cannot be used",
      sabotage: ({ codex }) => {
        mock.method(codex, "inspect", () =>
          Promise.reject(new AppError("CONFIG_INVALID", "unsafe")),
        );
      },
      expected: noInspection,
    },
    {
      name: "an inspection that fails",
      sabotage: ({ codex }) => void mock.method(codex, "inspect", fail),
      expected: noInspection,
    },
    {
      name: "no journal",
      sabotage: ({ journal }) => {
        mock.method(journal, "recent", () =>
          Promise.reject(new Error("unreadable")),
        );
      },
      expected: NO_JOURNAL,
    },
    {
      name: "no roots",
      sabotage: ({ roots }) => void mock.method(roots, "list", fail),
      expected: { workspace_roots: [] },
    },
    {
      name: "nothing at all",
      sabotage: ({ codex, journal, roots }) => {
        mock.method(codex, "locate", fail);
        mock.method(journal, "recent", fail);
        mock.method(roots, "list", fail);
      },
      expected: { ...NO_CODEX, ...NO_JOURNAL, workspace_roots: [] },
    },
  ];
  for (const { name, sabotage, expected } of cases) {
    await t.test(name, async () => {
      await withToolContext({}, async (tools) => {
        const { context } = tools;
        await context.journal.start({ tool: "generate_audio" });
        const recent_runs = await context.journal.recent(5);
        assert.equal(recent_runs.length, 1);
        sabotage(context);
        assert.deepEqual(await getStatus(context), {
          ...healthyStatus(tools),
          recent_runs,
          ...expected,
        });
      });
    });
  }
});

test("a journal that cannot be read is told from one without runs", async (t) => {
  await t.test("a directory in place of the file", async () => {
    await withToolContext({}, async (tools) => {
      const { pluginDataRoot } = tools.context.config;
      assert.ok(pluginDataRoot !== undefined);
      await mkdir(path.join(pluginDataRoot, "runs.jsonl"));
      assert.deepEqual(await getStatus(tools.context), {
        ...healthyStatus(tools),
        ...NO_JOURNAL,
      });
    });
  });
  await t.test("no data directory", async () => {
    const journal = new RunJournal(undefined);
    await withToolContext({ journal }, async (tools) => {
      assert.deepEqual(await getStatus(tools.context), {
        ...healthyStatus(tools),
        ...NO_JOURNAL,
      });
    });
  });
});

test("a Codex that does not answer does not hold up the rest", async (t) => {
  const never = new Promise<never>(() => undefined);
  let failLate = (): void => undefined;
  const late = new Promise<never>((_resolve, reject) => {
    failLate = () => reject(new Error("too late"));
  });
  const cases: [name: string, codex: Partial<CodexGateway>][] = [
    ["the lookup never ends", { locate: () => never }],
    ["the inspection never ends", { inspect: () => never }],
    ["the lookup fails after the limit", { locate: () => late }],
  ];
  const unhandled: unknown[] = [];
  const listener = (reason: unknown): void => void unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    for (const [name, codex] of cases) {
      await t.test(name, async () => {
        await withToolContext({ codex }, async (tools) => {
          const { context } = tools;
          await context.journal.start({ tool: "generate_audio" });
          const recent_runs = await context.journal.recent(5);
          const startedAt = performance.now();
          assert.deepEqual(await getStatus(context, { codexLimitMs: 50 }), {
            ...healthyStatus(tools),
            ...NO_CODEX,
            recent_runs,
          });
          // Far below the limit that applies without the option.
          assert.ok(performance.now() - startedAt < 10_000);
        });
      });
    }
    failLate();
    await nextTurn();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", listener);
  }
});

test("a lookup that ends after the limit does not start Codex any more", async () => {
  let find = (_command: CodexCommand): void => undefined;
  const locate = () =>
    new Promise<CodexCommand>((resolve) => {
      find = resolve;
    });
  await withToolContext({ codex: { locate } }, async ({ context, fakeCodex }) => {
    const { mock: inspections } = mock.method(context.codex, "inspect");
    await getStatus(context, { codexLimitMs: 50 });
    find(fakeCodex.command);
    await nextTurn();
    assert.equal(inspections.callCount(), 0);
  });
});

test("the status leaves no timer behind", async (t) => {
  const countTimers = (): number =>
    process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  const locate = () => Promise.reject(audioError("CODEX_NOT_FOUND"));
  for (const [name, codex] of [
    ["Codex answers", {}],
    ["no Codex", { locate }],
  ] as const) {
    await t.test(name, async () => {
      await withToolContext({ codex }, async ({ context }) => {
        const before = countTimers();
        await getStatus(context);
        assert.equal(countTimers(), before);
      });
    });
  }
});

test("Codex is looked up and inspected once", async () => {
  await withToolContext({}, async ({ context, fakeCodex }) => {
    const { mock: lookups } = mock.method(context.codex, "locate");
    const { mock: inspections } = mock.method(context.codex, "inspect");
    await getStatus(context);
    assert.equal(lookups.callCount(), 1);
    assert.deepEqual(
      inspections.calls.map((call) => call.arguments),
      [[fakeCodex.command]],
    );
  });
});

test("settings that are ignored are named without their values", async () => {
  const config = loadEnvironment({
    GPT_AUDIO_CODEX_PATH: "relative-codex",
    GPT_AUDIO_WORKSPACE_ROOT: "relative-root",
    GPT_AUDIO_PLUGIN_DATA: "relative-data",
  });
  await withToolContext({ config }, async (tools) => {
    const status = await getStatus(tools.context);
    assert.deepEqual(status, {
      ...healthyStatus(tools),
      codex_path_configured: true,
      invalid_settings: ["GPT_AUDIO_WORKSPACE_ROOT", "GPT_AUDIO_PLUGIN_DATA"],
    });
    assert.ok(!JSON.stringify(status).includes("relative-"));
  });
});

test("workspace roots are shown as they were given", async () => {
  await withToolContext({}, async ({ context, workspace }) => {
    const other = path.join(path.dirname(workspace), "other");
    await mkdir(other);
    // The canonical paths have no separator at the end.
    const given = [other + path.sep, workspace + path.sep];
    await context.roots.replace(given);
    assert.deepEqual((await getStatus(context)).workspace_roots, given);
  });
});

test("a generation shows up while it runs and after it is cancelled", async () => {
  const lines = envelope(
    [generationEvent("started"), generationEvent("completed")],
    { completed: false },
  );
  const overrides = {
    plan: { exec: { lines, hangAfterLines: true } },
    codexTimeoutMs: 30_000,
  };
  await withToolContext(overrides, async (tools) => {
    const { context } = tools;
    const controller = new AbortController();
    const reason = new Error("stop");
    const running = assert.rejects(
      generateAudio(REQUEST, context, { signal: controller.signal }),
      (error) => error === reason,
    );
    await waitFor(
      async () => (await context.journal.recent(1))[0]?.recoverable === true,
      "the generation is not on record",
    );

    const readLatest = async (): Promise<unknown> => {
      const before = await tools.readJournal();
      const { recent_runs } = await getStatus(context);
      assert.equal(await tools.readJournal(), before);
      assert.equal(recent_runs.length, 1);
      const { started_at, ...latest } = recent_runs[0]!;
      return latest;
    };
    const generation = {
      tool: "generate_audio",
      generation_calls: 1,
      task_id: FIXTURE_TASK_ID,
      recoverable: true,
    };
    // Had it waited for its turn, the run would have ended first.
    assert.deepEqual(await readLatest(), { ...generation, outcome: "unknown" });
    controller.abort(reason);
    await running;
    assert.deepEqual(await readLatest(), {
      ...generation,
      outcome: "cancelled",
    });
  });
});

test("an interrupted fetch still names its task", async () => {
  await withToolContext({}, async ({ context, setPlan }) => {
    await generateAudio(REQUEST, context);
    await setPlan({ exec: { lines: loadFixtureLines("fetch") } });
    // All that an interruption leaves on record is what came before the end.
    mock.method(context.journal, "end", () =>
      Promise.reject(new Error("interrupted")),
    );
    await fetchAudioResult({ task_id: FIXTURE_TASK_ID }, context);

    const { recent_runs } = await getStatus(context);
    assert.equal(recent_runs.length, 2);
    const { started_at, ...latest } = recent_runs[0]!;
    assert.deepEqual(latest, {
      tool: "fetch_audio_result",
      outcome: "unknown",
      generation_calls: null,
      task_id: FIXTURE_TASK_ID,
      // The generation saved the sound already.
      recoverable: false,
    });
  });
});

test("the status shows the five newest runs, newest first", async () => {
  await withToolContext({}, async ({ context }) => {
    const taskIds = Array.from(
      { length: 7 },
      (_, index) => `audiogen_${String(index).repeat(32)}`,
    );
    for (const taskId of taskIds) {
      await context.journal.start({ tool: "fetch_audio_result", taskId });
    }
    const { recent_runs } = await getStatus(context);
    assert.deepEqual(
      recent_runs.map((run) => run.task_id),
      taskIds.reverse().slice(0, 5),
    );
  });
});
