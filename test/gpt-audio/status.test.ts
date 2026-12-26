import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test, { mock } from "node:test";
import { inspectCodex } from "../../src/gpt-audio/codex/inspect.ts";
import { loadEnvironment } from "../../src/gpt-audio/config/environment.ts";
import { AppError, audioError } from "../../src/gpt-audio/errors.ts";
import { fetchAudioResult } from "../../src/gpt-audio/tools/fetch.ts";
import { generateAudio } from "../../src/gpt-audio/tools/generate.ts";
import {
  getStatus,
  type StatusOutput,
} from "../../src/gpt-audio/tools/status.ts";
import type { ToolContext } from "../../src/gpt-audio/tools/types.ts";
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
    recent_runs: [],
    server_version: "0.0.0-test",
  };
}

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
  const noCodex = {
    codex_found: false,
    codex_version: null,
    login_method: "unknown",
  } as const;
  const noInspection = { ...noCodex, codex_found: true };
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
      expected: noCodex,
    },
    {
      name: "a lookup that fails",
      sabotage: ({ codex }) => void mock.method(codex, "locate", fail),
      expected: noCodex,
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
      expected: { recent_runs: [] },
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
      expected: { ...noCodex, recent_runs: [], workspace_roots: [] },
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
      generation_calls: 0,
      task_id: FIXTURE_TASK_ID,
      recoverable: true,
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
