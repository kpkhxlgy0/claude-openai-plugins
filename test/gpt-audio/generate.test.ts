import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test, { mock, type TestContext } from "node:test";
import {
  setImmediate as nextTurn,
  setTimeout as delay,
} from "node:timers/promises";
import { auditFetch } from "../../src/gpt-audio/codex/audit.ts";
import type { LoginMethod } from "../../src/gpt-audio/codex/inspect.ts";
import { buildGenerationPrompt } from "../../src/gpt-audio/codex/prompts.ts";
import { AppError, audioError } from "../../src/gpt-audio/errors.ts";
import { publishAudio } from "../../src/gpt-audio/files/audio-output.ts";
import { RunJournal } from "../../src/gpt-audio/runs/journal.ts";
import type { GenerateAudioInput } from "../../src/gpt-audio/schemas.ts";
import { generateAudio } from "../../src/gpt-audio/tools/generate.ts";
import { runJob, type JobPlan } from "../../src/gpt-audio/tools/job.ts";
import type {
  AudioFailureOutput,
  AudioSuccessOutput,
  AudioToolOutput,
} from "../../src/gpt-audio/tools/result.ts";
import type { JobEvent, ToolCall } from "../../src/gpt-audio/tools/types.ts";
import {
  envelope,
  FIXTURE_HOST,
  FIXTURE_TASK_ID,
  soundCall,
} from "./helpers/codex-events.ts";
import type { FakeCodexPlan } from "./helpers/fake-codex.ts";
import {
  generationEvent,
  generationRun,
  REQUEST,
  waitFor,
  withToolContext,
  type TestToolContext,
  type ToolContextOverrides,
} from "./helpers/tool-context.ts";
import { makeWav } from "./helpers/wav-fixtures.ts";

const OUTPUT_PATH = "sounds/click.wav";
/** For runs that a test stops itself: no time limit gets in its way. */
const PATIENT = { codexTimeoutMs: 30_000 };

type Knowledge = Pick<
  AudioFailureOutput,
  "generation_calls" | "task_id" | "recoverable"
>;

const NOTHING: Knowledge = {
  generation_calls: 0,
  task_id: null,
  recoverable: false,
};
/** One generation as requested, whose audio can be fetched. */
const PAID: Knowledge = {
  generation_calls: 1,
  task_id: FIXTURE_TASK_ID,
  recoverable: true,
};
/** The generation call has begun, and more is not known. */
const BEGUN: Knowledge = {
  generation_calls: 1,
  task_id: null,
  recoverable: false,
};

function generate(
  tools: TestToolContext,
  input: Partial<GenerateAudioInput> = {},
  call?: ToolCall,
): Promise<AudioToolOutput> {
  return generateAudio(
    { ...REQUEST, output_path: OUTPUT_PATH, ...input },
    tools.context,
    call,
  );
}

function assertSuccess(
  output: AudioToolOutput,
): asserts output is AudioSuccessOutput {
  assert.ok(!("isError" in output), JSON.stringify(output));
}

function assertFailure(
  output: AudioToolOutput,
  code: AudioFailureOutput["code"],
  knowledge: Knowledge,
): asserts output is AudioFailureOutput {
  assert.ok("isError" in output, "the call did not fail");
  const { generation_calls, task_id, recoverable } = output;
  assert.deepEqual(
    { code: output.code, generation_calls, task_id, recoverable },
    { code, ...knowledge },
  );
}

/** The last run on record ended like this. */
async function assertRecorded(
  { context }: TestToolContext,
  outcome: string,
  knowledge: Knowledge,
): Promise<void> {
  const [last] = await context.journal.recent(1);
  assert.ok(last !== undefined, "no run is on record");
  const { started_at, tool, ...rest } = last;
  assert.deepEqual(rest, { outcome, ...knowledge });
}

async function assertFetchable({ context }: TestToolContext): Promise<void> {
  assert.deepEqual(await context.journal.findFetchable(FIXTURE_TASK_ID), {
    seconds: REQUEST.seconds,
    seed: REQUEST.seed,
  });
}

/** The end of every run: nothing in the workspace, no private directory. */
async function assertNothingLeft(tools: TestToolContext): Promise<void> {
  assert.deepEqual(await readdir(tools.workspace), []);
  assert.deepEqual(await readdir(tools.tempRoot), []);
}

/** Aborts as soon as the call reports this progress. */
function abortAt(message: string): {
  readonly reason: Error;
  readonly call: ToolCall;
} {
  const controller = new AbortController();
  const reason = new Error("stop");
  return {
    reason,
    call: {
      signal: controller.signal,
      progress: (reported) => {
        if (reported === message) controller.abort(reason);
      },
    },
  };
}

test("a generation is published, reported and recorded", async () => {
  const overrides: ToolContextOverrides = {
    plan: { exec: { lines: generationRun(), lastMessage: "All done." } },
    now: () => new Date("2026-12-27T03:15:02.999Z"),
    randomBytes: (size) => Buffer.alloc(size, 0xab),
  };
  await withToolContext(overrides, async (tools) => {
    const progress: string[] = [];
    const output = await generateAudio(REQUEST, tools.context, {
      progress: (message) => progress.push(message),
    });

    const bytes = makeWav({ frames: 48_000 });
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const relativePath =
      ".claude/generated-audio/gpt-audio/20261227-031502-abababab.wav";
    const absolutePath = path.join(tools.workspace, relativePath);
    assert.deepEqual(output, {
      relative_path: relativePath,
      absolute_path: absolutePath,
      format: "wav",
      size_bytes: bytes.length,
      sha256,
      sample_rate_hz: 48_000,
      bits_per_sample: 16,
      channels: 2,
      duration_seconds: 1,
      requested_seconds: 1,
      peak_dbfs: 0,
      seed: REQUEST.seed,
      task_id: FIXTURE_TASK_ID,
      generation_calls: 1,
      codex_version: "0.180.0",
      warnings: [],
    });
    assert.ok((await readFile(absolutePath)).equals(bytes));
    assert.deepEqual(await readdir(path.dirname(absolutePath)), [
      path.basename(absolutePath),
    ]);

    assert.equal(
      (await tools.readRecord()).stdin,
      buildGenerationPrompt(REQUEST),
    );
    assert.deepEqual(progress, [
      "Starting Codex",
      "Sound generation requested",
      "Sound generation finished",
      "Downloading audio",
      "Saving audio",
    ]);
    assert.deepEqual(
      tools.downloads.map(({ sizeBytes }) => sizeBytes),
      [bytes.length],
    );
    assert.deepEqual(await readdir(tools.tempRoot), []);

    await assertRecorded(tools, "ok", PAID);
    const records = (await tools.readJournal())
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(
      records.map((record) => record["t"]),
      ["start", "generation", "generation", "end"],
    );
    const { run, at: startedAt, ...start } = records[0] ?? {};
    assert.deepEqual(start, {
      v: 1,
      t: "start",
      tool: "generate_audio",
      seconds: REQUEST.seconds,
      seed: REQUEST.seed,
      description_sha256: createHash("sha256")
        .update(REQUEST.description, "utf8")
        .digest("hex"),
    });
    const { at: endedAt, ...end } = records.at(-1) ?? {};
    assert.deepEqual(end, {
      v: 1,
      t: "end",
      run,
      outcome: "ok",
      ...PAID,
      published: true,
      size_bytes: bytes.length,
      sha256,
    });
  });
});

test("without a seed, a random one is requested, reported and recorded", async () => {
  const seed = 7_654_321;
  const overrides: ToolContextOverrides = {
    plan: {
      exec: {
        lines: generationRun({
          arguments: {
            caption: { description: REQUEST.description },
            seconds: REQUEST.seconds,
            seed,
          },
        }),
      },
    },
    randomSeed: () => seed,
  };
  await withToolContext(overrides, async (tools) => {
    const { description, seconds } = REQUEST;
    const output = await generateAudio({ description, seconds }, tools.context);
    assertSuccess(output);
    assert.equal(output.seed, seed);
    assert.equal(
      (await tools.readRecord()).stdin,
      buildGenerationPrompt({ description, seconds, seed }),
    );
    assert.deepEqual(
      await tools.context.journal.findFetchable(FIXTURE_TASK_ID),
      { seconds, seed },
    );
  });
});

test("a target that cannot be used is refused before Codex starts", async (t) => {
  const cases: {
    name: string;
    output_path: string;
    code: AudioFailureOutput["code"];
  }[] = [
    { name: "it exists", output_path: "taken.wav", code: "OUTPUT_EXISTS" },
    { name: "no .wav", output_path: "click.mp3", code: "INVALID_INPUT" },
    {
      name: "outside the root",
      output_path: "../click.wav",
      code: "PATH_OUTSIDE_WORKSPACE",
    },
    {
      // Windows takes such a path for one that does not exist yet.
      name: "below a file",
      output_path: "taken.wav/deep/click.wav",
      code: "PATH_OUTSIDE_WORKSPACE",
    },
  ];
  for (const { name, output_path, code } of cases) {
    await t.test(name, async () => {
      await withToolContext({}, async (tools) => {
        await writeFile(path.join(tools.workspace, "taken.wav"), "mine");
        assertFailure(await generate(tools, { output_path }), code, NOTHING);
        await tools.assertCodexNotStarted();
        assert.equal(await tools.readJournal(), "");
        assert.deepEqual(await readdir(tools.workspace), ["taken.wav"]);
      });
    });
  }
});

test("a Codex that cannot be used is reported without starting a run", async (t) => {
  const loginCases = (["api_key", "none", "unknown"] as LoginMethod[]).map(
    (loginMethod) => ({
      name: `login ${loginMethod}`,
      codex: { inspect: async () => ({ version: "0.180.0", loginMethod }) },
      code: "CODEX_LOGIN_REQUIRED" as const,
    }),
  );
  const cases = [
    ...loginCases,
    {
      name: "not found",
      codex: { locate: () => Promise.reject(audioError("CODEX_NOT_FOUND")) },
      code: "CODEX_NOT_FOUND" as const,
    },
    {
      name: "unsafe launcher",
      codex: {
        inspect: () => Promise.reject(new AppError("CONFIG_INVALID", "unsafe")),
      },
      code: "CONFIG_INVALID" as const,
    },
  ];
  for (const { name, codex, code } of cases) {
    await t.test(name, async () => {
      await withToolContext({ codex }, async (tools) => {
        assertFailure(await generate(tools), code, NOTHING);
        await tools.assertCodexNotStarted();
        assert.equal(await tools.readJournal(), "");
        await assertNothingLeft(tools);
      });
    });
  }
});

test("without a usable journal, Codex is not started", async (t) => {
  await t.test("no directory", async () => {
    const overrides: ToolContextOverrides = {
      journal: new RunJournal(undefined),
      // Noticed before the call waits for its turn or anything is started.
      codex: { locate: () => Promise.reject(new Error("too late")) },
    };
    await withToolContext(overrides, async (tools) => {
      assertFailure(await generate(tools), "CONFIG_INVALID", NOTHING);
      await tools.assertCodexNotStarted();
    });
  });
  await t.test("the start cannot be recorded", async () => {
    await withToolContext({}, async (tools) => {
      mock.method(tools.context.journal, "start", () =>
        Promise.reject(new AppError("CONFIG_INVALID", "not writable")),
      );
      assertFailure(await generate(tools), "CONFIG_INVALID", NOTHING);
      await tools.assertCodexNotStarted();
      await assertNothingLeft(tools);
    });
  });
});

test("a run that breaks a rule publishes and downloads nothing", async (t) => {
  const started = generationEvent("started");
  const completed = generationEvent("completed");
  const other = { id: "item_2", taskId: `audiogen_${"1".repeat(32)}` };
  const cases: {
    name: string;
    exec: NonNullable<FakeCodexPlan["exec"]>;
    code: AudioFailureOutput["code"];
    knowledge: Knowledge;
  }[] = [
    {
      name: "no generation call",
      exec: { lines: envelope([]) },
      code: "SOUND_TOOL_NOT_CALLED",
      knowledge: NOTHING,
    },
    {
      name: "two generation calls",
      exec: {
        lines: envelope([
          started,
          completed,
          generationEvent("started", other),
          generationEvent("completed", other),
        ]),
      },
      code: "GENERATION_COUNT_MISMATCH",
      knowledge: { generation_calls: 2, task_id: null, recoverable: false },
    },
    {
      name: "another description",
      exec: {
        lines: generationRun({
          arguments: {
            caption: { description: REQUEST.description.replace("A", "a") },
            seconds: REQUEST.seconds,
            seed: REQUEST.seed,
          },
        }),
      },
      code: "REQUEST_MISMATCH",
      knowledge: { ...PAID, recoverable: false },
    },
    {
      name: "another agent",
      exec: {
        lines: envelope([
          JSON.stringify({
            type: "item.completed",
            item: { id: "item_0", type: "collab_tool_call" },
          }),
          started,
          completed,
        ]),
      },
      code: "UNEXPECTED_AGENT_ACTIVITY",
      knowledge: { ...PAID, recoverable: false },
    },
    {
      name: "no WAV in the result",
      exec: { lines: generationRun({ wav: null }) },
      code: "OUTPUT_MISSING",
      knowledge: PAID,
    },
    {
      name: "exit code 3",
      exec: { lines: generationRun(), exitCode: 3 },
      code: "CODEX_FAILED",
      knowledge: PAID,
    },
    {
      name: "a failed turn",
      exec: {
        lines: envelope([started, completed], {
          failed: true,
          completed: false,
        }),
      },
      code: "CODEX_FAILED",
      knowledge: PAID,
    },
    {
      name: "a damaged line",
      exec: {
        lines: envelope([
          started,
          '{"type":"item.completed","item":',
          completed,
        ]),
      },
      code: "CODEX_FAILED",
      knowledge: PAID,
    },
    {
      name: "no event at all",
      exec: { lines: ["not JSON"], exitCode: 1 },
      code: "CODEX_FAILED",
      knowledge: { ...NOTHING, generation_calls: null },
    },
  ];
  for (const { name, exec, code, knowledge } of cases) {
    await t.test(name, async () => {
      await withToolContext({ plan: { exec } }, async (tools) => {
        assertFailure(await generate(tools), code, knowledge);
        assert.equal(tools.downloads.length, 0);
        await assertNothingLeft(tools);
        await assertRecorded(tools, code, knowledge);
        if (knowledge.recoverable) await assertFetchable(tools);
      });
    });
  }
});

test("a paid sound that cannot be saved stays fetchable", async (t) => {
  const cases: {
    name: string;
    download: () => Promise<Buffer>;
    code: AudioFailureOutput["code"];
  }[] = [
    {
      name: "the download fails",
      download: () => Promise.reject(audioError("DOWNLOAD_FAILED")),
      code: "DOWNLOAD_FAILED",
    },
    {
      name: "it is not a WAV file",
      download: async () => Buffer.from("not a WAV file"),
      code: "INVALID_AUDIO",
    },
    {
      name: "something unforeseen goes wrong",
      download: () => Promise.reject(new Error(`broken at ${FIXTURE_HOST}`)),
      code: "INTERNAL_ERROR",
    },
  ];
  for (const { name, download, code } of cases) {
    await t.test(name, async () => {
      await withToolContext({ download }, async (tools) => {
        const output = await generate(tools);
        assertFailure(output, code, PAID);
        assert.ok(!output.message.includes(FIXTURE_HOST));
        await assertNothingLeft(tools);
        await assertRecorded(tools, code, PAID);
        await assertFetchable(tools);
      });
    });
  }
});

/** The same tools with another download, which may use what `tools` offers. */
function withDownload(
  tools: TestToolContext,
  download: () => Promise<Buffer>,
): TestToolContext {
  return { ...tools, context: { ...tools.context, download } };
}

test("a file that takes the target during the run is left alone", async () => {
  await withToolContext({}, async (tools) => {
    const target = path.join(tools.workspace, OUTPUT_PATH);
    const download = async (): Promise<Buffer> => {
      await mkdir(path.dirname(target));
      await writeFile(target, "mine");
      return makeWav({ frames: 48_000 });
    };
    assertFailure(
      await generate(withDownload(tools, download)),
      "OUTPUT_EXISTS",
      PAID,
    );
    assert.equal(await readFile(target, "utf8"), "mine");
    await assertRecorded(tools, "OUTPUT_EXISTS", PAID);
  });
});

test("a target that leads elsewhere after the run is not written to", async () => {
  await withToolContext({}, async (tools) => {
    const elsewhere = path.join(tools.workspace, "elsewhere");
    const download = async (): Promise<Buffer> => {
      await mkdir(elsewhere);
      // A junction needs no special rights on Windows.
      await symlink(elsewhere, path.join(tools.workspace, "sounds"), "junction");
      return makeWav({ frames: 48_000 });
    };
    const output = await generate(withDownload(tools, download));
    assertFailure(output, "PATH_OUTSIDE_WORKSPACE", PAID);
    assert.equal(
      output.message,
      "PATH_OUTSIDE_WORKSPACE: Output path changed while the request was running",
    );
    assert.deepEqual(await readdir(elsewhere), []);
  });
});

test("workspace_root selects one of several roots", async () => {
  await withToolContext({}, async (tools) => {
    const other = path.join(path.dirname(tools.workspace), "other");
    await mkdir(other);
    await tools.context.roots.replace([tools.workspace, other]);

    assertFailure(await generate(tools), "WORKSPACE_ROOT_REQUIRED", NOTHING);
    await tools.assertCodexNotStarted();

    const output = await generate(tools, { workspace_root: other });
    assertSuccess(output);
    assert.equal(output.absolute_path, path.join(other, OUTPUT_PATH));
    await assertNothingLeft(tools);
  });
});

/** A Codex that has started, reports no Sound call and does not end. */
const HANGING: ToolContextOverrides = {
  ...PATIENT,
  plan: {
    exec: { lines: envelope([], { completed: false }), hangAfterLines: true },
  },
};

function waitForCodex(tools: TestToolContext): Promise<void> {
  return waitFor(
    () => tools.readRecord().then(() => true, () => false),
    "Codex was not started",
  );
}

test("a target that is taken while the call waits is noticed before Codex starts", async () => {
  await withToolContext(HANGING, async (tools) => {
    const { gate, journal } = tools.context;
    const controller = new AbortController();
    const reason = new Error("stop");
    const first = assert.rejects(
      generate(tools, { output_path: "first.wav" }, { signal: controller.signal }),
      (error) => error === reason,
    );
    await waitForCodex(tools);

    const second = generate(tools, { output_path: "second.wav" });
    await waitFor(() => gate.pendingCount === 1, "the second call does not wait");
    await writeFile(path.join(tools.workspace, "second.wav"), "mine");
    await tools.setPlan({ exec: { lines: generationRun() } });
    controller.abort(reason);
    await first;

    assertFailure(await second, "OUTPUT_EXISTS", NOTHING);
    await tools.assertCodexNotStarted();
    assert.equal((await journal.recent(50)).length, 1);
  });
});

test("one call runs, eight wait, and the next one is refused", async () => {
  await withToolContext(HANGING, async (tools) => {
    const { gate, journal } = tools.context;
    const controller = new AbortController();
    const reason = new Error("stop");
    const accepted = Array.from({ length: 9 }, (_, index) =>
      assert.rejects(
        generate(
          tools,
          { output_path: `${index}.wav` },
          { signal: controller.signal },
        ),
        (error) => error === reason,
      ),
    );
    await waitFor(() => gate.pendingCount === 8, "not all of the calls wait");
    await waitForCodex(tools);

    assertFailure(await generate(tools), "RATE_LIMITED", NOTHING);

    controller.abort(reason);
    await Promise.all(accepted);
    // Neither the refused call nor those that only waited are on record.
    assert.equal((await journal.recent(50)).length, 1);
    await assertNothingLeft(tools);
  });
});

test("the time limit keeps what is known about the generation", async () => {
  const exec = {
    lines: envelope([generationEvent("started"), generationEvent("completed")], {
      completed: false,
    }),
    hangAfterLines: true,
  };
  const overrides = { plan: { exec }, codexTimeoutMs: 2_000 };
  await withToolContext(overrides, async (tools) => {
    assertFailure(await generate(tools), "TIMEOUT", PAID);
    assert.equal(tools.downloads.length, 0);
    await assertNothingLeft(tools);
    await assertRecorded(tools, "TIMEOUT", PAID);
    await assertFetchable(tools);
  });
});

test("a cancelled call rejects with the reason and is on record", async (t) => {
  const lines = envelope(
    [generationEvent("started"), generationEvent("completed")],
    { completed: false },
  );
  const cases = [
    {
      name: "before the generation is requested",
      lines,
      at: "Starting Codex",
      knowledge: NOTHING,
    },
    {
      name: "while the generation runs",
      lines: envelope([generationEvent("started")], { completed: false }),
      at: "Sound generation requested",
      knowledge: BEGUN,
    },
    {
      name: "after the generation",
      lines,
      at: "Sound generation finished",
      knowledge: PAID,
    },
  ];
  for (const { name, lines, at, knowledge } of cases) {
    await t.test(name, async () => {
      const plan = { exec: { lines, hangAfterLines: true } };
      await withToolContext({ ...PATIENT, plan }, async (tools) => {
        const { call, reason } = abortAt(at);
        await assert.rejects(
          generate(tools, {}, call),
          (error) => error === reason,
        );
        assert.equal(tools.downloads.length, 0);
        await assertNothingLeft(tools);
        await assertRecorded(tools, "cancelled", knowledge);
        if (knowledge.recoverable) await assertFetchable(tools);
      });
    });
  }
});

test("a call that is cancelled before its run starts leaves no record", async (t) => {
  const assertNoRun = async (
    overrides: ToolContextOverrides,
    { signal }: AbortController,
  ): Promise<void> => {
    await withToolContext(overrides, async (tools) => {
      await assert.rejects(
        generate(tools, {}, { signal }),
        (error) => error === signal.reason,
      );
      await tools.assertCodexNotStarted();
      assert.equal(await tools.readJournal(), "");
      await assertNothingLeft(tools);
    });
  };
  await t.test("beforehand", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    await assertNoRun({}, controller);
  });
  await t.test("while the login is checked", async () => {
    const controller = new AbortController();
    const inspect = async () => {
      controller.abort(new Error("stop"));
      return { version: "0.180.0", loginMethod: "chatgpt" as const };
    };
    await assertNoRun({ codex: { inspect } }, controller);
  });
});

test("a call that is cancelled after the download publishes nothing", async () => {
  const controller = new AbortController();
  const reason = new Error("stop");
  let publications = 0;
  const overrides: ToolContextOverrides = {
    download: async () => {
      controller.abort(reason);
      return makeWav({ frames: 48_000 });
    },
    publish: (options) => {
      publications += 1;
      return publishAudio(options);
    },
  };
  await withToolContext(overrides, async (tools) => {
    await assert.rejects(
      generate(tools, {}, { signal: controller.signal }),
      (error) => error === reason,
    );
    assert.equal(publications, 0);
    await assertNothingLeft(tools);
    await assertRecorded(tools, "cancelled", PAID);
    await assertFetchable(tools);
  });
});

test("the signal of the caller reaches the download and the publisher", async () => {
  const { signal } = new AbortController();
  const received: unknown[] = [];
  const overrides: ToolContextOverrides = {
    download: async (_receipt, downloadSignal) => {
      received.push(downloadSignal);
      return makeWav({ frames: 48_000 });
    },
    publish: (options) => {
      received.push(options.signal);
      return publishAudio(options);
    },
  };
  await withToolContext(overrides, async (tools) => {
    assertSuccess(await generate(tools, {}, { signal }));
  });
  assert.equal(received.length, 2);
  assert.ok(received.every((each) => each === signal));
});

test("snapshots that cannot be recorded do not disturb the run", async () => {
  await withToolContext({}, async (tools) => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => void unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const { mock: snapshots } = mock.method(
        tools.context.journal,
        "generationSnapshot",
        () => Promise.reject(new Error("refused")),
      );
      assertSuccess(await generate(tools));
      assert.ok(snapshots.callCount() > 0);
      await nextTurn();
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", listener);
    }
    assert.deepEqual(await readdir(path.join(tools.workspace, "sounds")), [
      "click.wav",
    ]);
  });
});

test("a snapshot that could not be recorded during the run is recorded after it", async () => {
  let refusing = true;
  const overrides: ToolContextOverrides = {
    download: () => Promise.reject(audioError("DOWNLOAD_FAILED")),
    observe: ({ kind }) => {
      if (kind === "codex_exit") refusing = false;
    },
  };
  await withToolContext(overrides, async (tools) => {
    const { journal } = tools.context;
    const record = journal.generationSnapshot.bind(journal);
    mock.method(
      journal,
      "generationSnapshot",
      (...args: Parameters<typeof record>) =>
        refusing ? Promise.reject(new Error("refused")) : record(...args),
    );
    assertFailure(await generate(tools), "DOWNLOAD_FAILED", PAID);
    // Without a snapshot, the journal would not let anyone fetch the sound.
    await assertFetchable(tools);
  });
});

test("an end that cannot be recorded does not change the result", async (t) => {
  const refuseEnd = ({ context }: TestToolContext): void => {
    mock.method(context.journal, "end", () =>
      Promise.reject(new Error("refused")),
    );
  };
  await t.test("success", async () => {
    await withToolContext({}, async (tools) => {
      refuseEnd(tools);
      const output = await generate(tools);
      assertSuccess(output);
      assert.equal(
        (await readFile(output.absolute_path)).length,
        output.size_bytes,
      );
    });
  });
  await t.test("failure", async () => {
    const download = () => Promise.reject(audioError("DOWNLOAD_FAILED"));
    await withToolContext({ download }, async (tools) => {
      refuseEnd(tools);
      assertFailure(await generate(tools), "DOWNLOAD_FAILED", PAID);
      await assertRecorded(tools, "unknown", PAID);
    });
  });
});

test("the observer sees each step once, in order", async () => {
  const events: JobEvent[] = [];
  const observe = (event: JobEvent): void => void events.push(event);
  await withToolContext({ observe }, async (tools) => {
    assertSuccess(await generate(tools));
    assert.deepEqual(events, [
      { kind: "codex_start" },
      { kind: "generation_seen", generationCalls: 1 },
      { kind: "codex_exit" },
      { kind: "download_done" },
      { kind: "publish_done" },
    ]);
  });
});

test("callbacks that throw do not disturb the run", async () => {
  const fail = (): never => {
    throw new Error("callback failed");
  };
  const overrides: ToolContextOverrides = {
    observe: fail,
    // An error thrown by the timer would end the process.
    heartbeatMs: 20,
    plan: { exec: { lines: generationRun(), lineDelayMs: 50 } },
  };
  await withToolContext(overrides, async (tools) => {
    assertSuccess(await generate(tools, {}, { progress: fail }));
    await assertRecorded(tools, "ok", PAID);
  });
});

test("a heartbeat is reported while Codex runs, and not after", async () => {
  const overrides: ToolContextOverrides = {
    heartbeatMs: 50,
    plan: { exec: { lines: generationRun(), lineDelayMs: 400 } },
  };
  await withToolContext(overrides, async (tools) => {
    const progress: string[] = [];
    const output = await generate(tools, {}, {
      progress: (message) => progress.push(message),
    });
    assertSuccess(output);
    const heartbeats = progress.filter(
      (message) => message === "Still waiting for Codex",
    );
    assert.ok(heartbeats.length >= 3, `${heartbeats.length} heartbeats`);
    assert.equal(progress.length, heartbeats.length + 5);
    assert.deepEqual(progress.slice(-2), ["Downloading audio", "Saving audio"]);

    await delay(200);
    assert.equal(progress.length, heartbeats.length + 5);
  });
});

test("only a failed run passes on the last message of Codex", async (t) => {
  // One space and 21,845 characters of three bytes each fill 64 KiB exactly.
  const longBlank = ` ${"\u200b".repeat(21_845)}`;
  const link = "https://" + FIXTURE_HOST + "/a.wav";
  const cases = [
    {
      name: "cleaned",
      lastMessage: `No tool.\nSee ${link}`,
      expected: "No tool.\\u000ASee [link removed]",
    },
    {
      name: "only its start is read",
      lastMessage: `${longBlank}too late`,
      expected: null,
    },
  ];
  for (const { name, lastMessage, expected } of cases) {
    await t.test(name, async () => {
      const plan = { exec: { lines: envelope([]), lastMessage } };
      await withToolContext({ plan }, async (tools) => {
        const output = await generate(tools);
        assertFailure(output, "SOUND_TOOL_NOT_CALLED", NOTHING);
        assert.equal(output.codex_message, expected);
      });
    });
  }
  await t.test("not written", async () => {
    const plan = { exec: { lines: envelope([]) } };
    await withToolContext({ plan }, async (tools) => {
      const output = await generate(tools);
      assertFailure(output, "SOUND_TOOL_NOT_CALLED", NOTHING);
      assert.equal(output.codex_message, null);
    });
  });
});

test("neither the results nor the journal hold what must not get out", async (t) => {
  const failing = { download: () => Promise.reject(audioError("DOWNLOAD_FAILED")) };
  for (const [name, overrides] of [
    ["success", {}],
    ["failure", failing],
  ] as const) {
    await t.test(name, async () => {
      await withToolContext(overrides, async (tools) => {
        const output = await generate(tools);
        const journal = await tools.readJournal();
        assert.equal(tools.downloads.length, 1);
        assert.notEqual(journal, "");
        for (const secret of [FIXTURE_HOST, "sig=", REQUEST.description]) {
          assert.ok(!JSON.stringify(output).includes(secret), secret);
          assert.ok(!journal.includes(secret), secret);
        }
        for (const text of ["click.wav", path.basename(tools.workspace)]) {
          assert.ok(!journal.includes(text), text);
        }
      });
    });
  }
});

test("the result warns about its length, its level and an untested Codex", async () => {
  const overrides: ToolContextOverrides = {
    codex: {
      inspect: async () => ({ version: "0.181.0", loginMethod: "chatgpt" }),
    },
    download: async () => makeWav({ frames: 72_000, amplitude: 100 }),
  };
  await withToolContext(overrides, async (tools) => {
    const output = await generate(tools);
    assertSuccess(output);
    assert.equal(output.duration_seconds, 1.5);
    assert.equal(output.codex_version, "0.181.0");
    assert.deepEqual(output.warnings, [
      "DURATION_MISMATCH",
      "LOW_PEAK",
      "CODEX_VERSION_UNTESTED",
    ]);
  });
});

/** While `run` runs, nothing below `directory` can be removed. */
async function withFailingRemoval(
  t: TestContext,
  directory: string,
  run: () => Promise<void>,
): Promise<void> {
  const remove = fsPromises.rm;
  const mocked = t.mock.method(
    fsPromises,
    "rm",
    async (...args: Parameters<typeof remove>) => {
      if (String(args[0]).startsWith(directory)) throw new Error("in use");
      await remove(...args);
    },
  );
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

test("a private directory that cannot be removed is only a warning", async (t) => {
  await t.test("success", async (t) => {
    const overrides: ToolContextOverrides = {
      publish: async (options) => ({
        ...(await publishAudio(options)),
        warnings: ["TEMP_CLEANUP_PENDING"],
      }),
    };
    for (const each of [{}, overrides]) {
      await withToolContext(each, async (tools) => {
        await withFailingRemoval(t, tools.tempRoot, async () => {
          const output = await generate(tools);
          assertSuccess(output);
          assert.deepEqual(output.warnings, ["TEMP_CLEANUP_PENDING"]);
        });
        await assertRecorded(tools, "ok", PAID);
      });
    }
  });
  await t.test("failure", async (t) => {
    const plan = { exec: { lines: envelope([]) } };
    await withToolContext({ plan }, async (tools) => {
      await withFailingRemoval(t, tools.tempRoot, async () => {
        assertFailure(await generate(tools), "SOUND_TOOL_NOT_CALLED", NOTHING);
      });
    });
  });
});

/** A plan like that of fetch_audio_result. */
const FETCH_PLAN: JobPlan = {
  tool: "fetch_audio_result",
  prompt: "Fetch it.",
  journalStart: { tool: "fetch_audio_result", taskId: FIXTURE_TASK_ID },
  fetchTaskId: FIXTURE_TASK_ID,
  audit: (facts) => auditFetch(facts, FIXTURE_TASK_ID),
  requestedSeconds: REQUEST.seconds,
  seed: REQUEST.seed,
  outputPath: OUTPUT_PATH,
};
const FETCHABLE: Knowledge = { ...PAID, generation_calls: 0 };

function resultEvent(phase: "started" | "completed"): string {
  return soundCall({
    id: "item_1",
    tool: "sound.get_audio_result",
    phase,
    arguments: { task_id: FIXTURE_TASK_ID },
  });
}

test("a fetch publishes the sound without a generation", async () => {
  const lines = envelope([resultEvent("started"), resultEvent("completed")]);
  await withToolContext({ plan: { exec: { lines } } }, async (tools) => {
    const output = await runJob(FETCH_PLAN, tools.context);
    assertSuccess(output);
    assert.equal(output.generation_calls, 0);
    assert.equal(output.task_id, FIXTURE_TASK_ID);
    await assertRecorded(tools, "ok", FETCHABLE);
  });
});

test("a fetch that fails before Codex starts leaves its task fetchable", async () => {
  await withToolContext({}, async (tools) => {
    await writeFile(path.join(tools.workspace, "taken.wav"), "mine");
    const plan = { ...FETCH_PLAN, outputPath: "taken.wav" };
    assertFailure(
      await runJob(plan, tools.context),
      "OUTPUT_EXISTS",
      FETCHABLE,
    );
    await tools.assertCodexNotStarted();
  });
});

test("a cancelled fetch counts what Codex did and leaves its task fetchable", async () => {
  // A generation that nobody asked for, and that is paid for all the same.
  const line = generationEvent("completed", {
    taskId: `audiogen_${"1".repeat(32)}`,
  });
  const lines = envelope([line], { completed: false });
  const plan = { exec: { lines, hangAfterLines: true } };
  await withToolContext({ ...PATIENT, plan }, async (tools) => {
    const { call, reason } = abortAt("Sound generation finished");
    await assert.rejects(
      runJob(FETCH_PLAN, tools.context, call),
      (error) => error === reason,
    );
    await assertRecorded(tools, "cancelled", PAID);
  });
});
