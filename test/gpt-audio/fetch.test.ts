import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rmdir,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import test, { mock } from "node:test";
import { buildFetchPrompt } from "../../src/gpt-audio/codex/prompts.ts";
import { audioError } from "../../src/gpt-audio/errors.ts";
import { createOutputProbe } from "../../src/gpt-audio/files/audio-output.ts";
import { DEFAULT_RELATIVE_OUTPUT_DIR } from "../../src/gpt-audio/limits.ts";
import type { RunSummary } from "../../src/gpt-audio/runs/journal.ts";
import type { FetchAudioResultInput } from "../../src/gpt-audio/schemas.ts";
import { fetchAudioResult } from "../../src/gpt-audio/tools/fetch.ts";
import { generateAudio } from "../../src/gpt-audio/tools/generate.ts";
import type {
  AudioFailureOutput,
  AudioSuccessOutput,
  AudioToolOutput,
} from "../../src/gpt-audio/tools/result.ts";
import type { ToolCall, ToolContext } from "../../src/gpt-audio/tools/types.ts";
import {
  envelope,
  FIXTURE_TASK_ID,
  loadFixtureLines,
  soundCall,
} from "./helpers/codex-events.ts";
import type { FakeCodexPlan } from "./helpers/fake-codex.ts";
import { systemError, withFsMethod } from "./helpers/fs-methods.ts";
import {
  generationEvent,
  REQUEST,
  UNUSABLE_ON_WINDOWS,
  withToolContext,
  type TestToolContext,
  type ToolContextOverrides,
} from "./helpers/tool-context.ts";
import { makeWav } from "./helpers/wav-fixtures.ts";

const OTHER_TASK_ID = `audiogen_${"1".repeat(32)}`;
const WAV = makeWav({ frames: 48_000 });
/** A recorded run that fetched FIXTURE_TASK_ID. */
const FETCH_RUN: FakeCodexPlan = { exec: { lines: loadFixtureLines("fetch") } };

type Knowledge = Pick<
  AudioFailureOutput,
  "generation_calls" | "task_id" | "recoverable"
>;

const FETCHABLE: Knowledge = {
  generation_calls: 0,
  task_id: FIXTURE_TASK_ID,
  recoverable: true,
};
const PAID: Knowledge = { ...FETCHABLE, generation_calls: 1 };

function resultEvent(
  phase: "started" | "completed",
  overrides: Partial<Parameters<typeof soundCall>[0]> = {},
): string {
  return soundCall({
    id: "item_2",
    tool: "sound.get_audio_result",
    phase,
    arguments: { task_id: FIXTURE_TASK_ID },
    ...overrides,
  });
}

function fetch(
  { context }: Pick<TestToolContext, "context">,
  input: Partial<FetchAudioResultInput> = {},
  call?: ToolCall,
): Promise<AudioToolOutput> {
  return fetchAudioResult({ task_id: FIXTURE_TASK_ID, ...input }, context, call);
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

function assertNotRecoverable(output: AudioToolOutput, taskId: string): void {
  assert.deepEqual(output, {
    isError: true,
    code: "TASK_NOT_RECOVERABLE",
    message:
      "TASK_NOT_RECOVERABLE: This task is not recorded as one whose audio can be fetched again",
    generation_calls: 0,
    task_id: taskId,
    recoverable: false,
    warnings: [],
    codex_message: null,
  });
}

/** The last run on record is a fetch that ended like this. */
async function assertRecorded(
  { context }: TestToolContext,
  outcome: RunSummary["outcome"],
  knowledge: Knowledge,
): Promise<void> {
  const [last] = await context.journal.recent(1);
  assert.ok(last !== undefined, "no run is on record");
  const { started_at, ...rest } = last;
  assert.deepEqual(rest, { tool: "fetch_audio_result", outcome, ...knowledge });
}

/** While `run` runs, neither Codex is started nor anything put on record. */
async function assertNothingStarted(
  tools: TestToolContext,
  run: () => Promise<void>,
): Promise<void> {
  const before = await tools.readJournal();
  await run();
  await tools.assertCodexNotStarted();
  assert.equal(await tools.readJournal(), before);
}

/** Starts with a sound that is paid for but not saved. Later downloads succeed. */
async function withPaidSound(
  run: (tools: TestToolContext) => Promise<void>,
): Promise<void> {
  let downloads = 0;
  const overrides: ToolContextOverrides = {
    // Another one than that of the request, which the fetch has to report.
    randomSeed: () => 1,
    download: async () => {
      downloads += 1;
      if (downloads === 1) throw audioError("DOWNLOAD_FAILED");
      return WAV;
    },
  };
  await withToolContext(overrides, async (tools) => {
    assertFailure(
      await generateAudio(REQUEST, tools.context),
      "DOWNLOAD_FAILED",
      PAID,
    );
    await tools.setPlan(FETCH_RUN);
    await run(tools);
  });
}

test("a paid sound that was not saved is fetched without a generation", async () => {
  await withPaidSound(async (tools) => {
    const progress: string[] = [];
    const output = await fetch(tools, {}, {
      progress: (message) => progress.push(message),
    });

    assertSuccess(output);
    assert.equal(output.generation_calls, 0);
    assert.equal(output.task_id, FIXTURE_TASK_ID);
    assert.equal(output.requested_seconds, REQUEST.seconds);
    assert.equal(output.seed, REQUEST.seed);
    assert.deepEqual(output.warnings, []);
    assert.ok((await readFile(output.absolute_path)).equals(WAV));

    assert.equal(
      (await tools.readRecord()).stdin,
      buildFetchPrompt(FIXTURE_TASK_ID),
    );
    assert.deepEqual(progress, [
      "Starting Codex",
      "Downloading audio",
      "Saving audio",
    ]);
    await assertRecorded(tools, "ok", { ...FETCHABLE, recoverable: false });
  });
});

test("output_path and workspace_root decide where the sound goes", async () => {
  await withPaidSound(async (tools) => {
    const other = path.join(path.dirname(tools.workspace), "other");
    await mkdir(other);
    await tools.context.roots.replace([tools.workspace, other]);
    const output = await fetch(tools, {
      output_path: "sounds/click.wav",
      workspace_root: other,
    });
    assertSuccess(output);
    assert.equal(output.absolute_path, path.join(other, "sounds", "click.wav"));
    assert.deepEqual(await readdir(tools.workspace), []);
  });
});

test("a task that is not on record is refused before Codex starts", async () => {
  await withPaidSound(async (tools) => {
    await assertNothingStarted(tools, async () => {
      const output = await fetch(tools, { task_id: OTHER_TASK_ID });
      assertNotRecoverable(output, OTHER_TASK_ID);
    });
    assert.deepEqual(await readdir(tools.workspace), []);
  });
});

test("a journal that cannot be read says nothing about the task", async () => {
  await withPaidSound(async (tools) => {
    mock.method(tools.context.journal, "findFetchable", () =>
      Promise.reject(new Error(`EACCES: ${tools.workspace}`)),
    );
    await assertNothingStarted(tools, async () => {
      assert.deepEqual(await fetch(tools), {
        isError: true,
        code: "CONFIG_INVALID",
        message: "CONFIG_INVALID: The run journal could not be read",
        ...FETCHABLE,
        warnings: [],
        codex_message: null,
      });
    });
  });
});

test("a paid sound is not given up because the journal file cannot be read", async () => {
  await withPaidSound(async (tools) => {
    const { pluginDataRoot } = tools.context.config;
    assert.ok(pluginDataRoot !== undefined);
    const file = path.join(pluginDataRoot, "runs.jsonl");
    const aside = path.join(pluginDataRoot, "aside");
    await rename(file, aside);
    await mkdir(file);
    assertFailure(await fetch(tools), "CONFIG_INVALID", FETCHABLE);
    await tools.assertCodexNotStarted();
    assert.deepEqual(await readdir(file), []);

    await rmdir(file);
    await rename(aside, file);
    assertSuccess(await fetch(tools));
  });
});

test("a target that exists is refused before Codex starts", async () => {
  await withPaidSound(async (tools) => {
    const target = path.join(tools.workspace, "taken.wav");
    await writeFile(target, "mine");
    await assertNothingStarted(tools, async () => {
      assertFailure(
        await fetch(tools, { output_path: "taken.wav" }),
        "OUTPUT_EXISTS",
        FETCHABLE,
      );
    });
    assert.equal(await readFile(target, "utf8"), "mine");
  });
});

test("a name that Windows cannot create is refused, and the task stays fetchable", {
  skip: process.platform !== "win32" && "other systems can create such names",
}, async () => {
  await withPaidSound(async (tools) => {
    for (const output_path of UNUSABLE_ON_WINDOWS) {
      await assertNothingStarted(tools, async () => {
        const output = await fetch(tools, { output_path });
        assertFailure(output, "INVALID_INPUT", FETCHABLE);
      });
      assert.deepEqual(await readdir(tools.workspace), []);
    }
    assertSuccess(await fetch(tools));
  });
});

test("a place where no file can be saved is noticed, and the task stays fetchable", async () => {
  await withPaidSound(async (tools) => {
    const assertCannotSave = async (
      context: ToolContext = tools.context,
    ): Promise<void> => {
      await assertNothingStarted(tools, async () => {
        assert.deepEqual(await fetch({ context }), {
          isError: true,
          code: "CONFIG_INVALID",
          message:
            "CONFIG_INVALID: The output location is not writable or its file system does not support hard links",
          ...FETCHABLE,
          warnings: [],
          codex_message: null,
        });
      });
      assert.deepEqual(await readdir(tools.workspace), []);
    };

    for (const code of ["EPERM", "ENOSYS", "EXDEV"]) {
      const probeOutput = createOutputProbe({
        createPublicationLink: () => Promise.reject(systemError(code)),
      });
      await assertCannotSave({ ...tools.context, probeOutput });
    }
    await withFsMethod(
      "open",
      (open) => async (file, ...rest) => {
        if (path.dirname(String(file)) === tools.workspace) {
          throw systemError("EACCES");
        }
        return open(file, ...rest);
      },
      assertCannotSave,
    );

    assertSuccess(await fetch(tools, { output_path: "click.wav" }));
    assert.deepEqual(await readdir(tools.workspace), ["click.wav"]);
  });
});

test("a fetch that breaks a rule publishes nothing and can be repeated", async (t) => {
  const generation = { id: "item_1", taskId: OTHER_TASK_ID };
  const other = {
    arguments: { task_id: OTHER_TASK_ID },
    taskId: OTHER_TASK_ID,
  };
  const cases: {
    name: string;
    lines: string[];
    code: AudioFailureOutput["code"];
    knowledge: Knowledge;
  }[] = [
    {
      name: "a generation",
      lines: envelope([
        generationEvent("started", generation),
        generationEvent("completed", generation),
        resultEvent("started"),
        resultEvent("completed"),
      ]),
      code: "GENERATION_COUNT_MISMATCH",
      knowledge: PAID,
    },
    {
      name: "the result of another task",
      lines: envelope([
        resultEvent("started", other),
        resultEvent("completed", other),
      ]),
      code: "UNEXPECTED_SOUND_CALL",
      knowledge: FETCHABLE,
    },
    {
      name: "a result call that fails",
      lines: envelope([
        resultEvent("started"),
        resultEvent("completed", { status: "failed" }),
      ]),
      code: "GENERATION_FAILED",
      knowledge: FETCHABLE,
    },
  ];
  for (const { name, lines, code, knowledge } of cases) {
    await t.test(name, async () => {
      await withPaidSound(async (tools) => {
        const downloads = tools.downloads.length;
        await tools.setPlan({ exec: { lines } });
        assertFailure(await fetch(tools), code, knowledge);
        assert.equal(tools.downloads.length, downloads);
        assert.deepEqual(await readdir(tools.workspace), []);
        await assertRecorded(tools, code, knowledge);

        await tools.setPlan(FETCH_RUN);
        assertSuccess(await fetch(tools));
      });
    });
  }
});

test("a failed fetch passes on what the tools said, but not what the model wrote", async (t) => {
  const written = "PRIVATE";
  const item = { id: "item_9", type: "agent_message", text: written };
  const said = JSON.stringify({ type: "item.completed", item });
  const turnFailed = JSON.stringify({
    type: "turn.failed",
    error: { message: "Your workspace is out of credits. Ask PRIVATE for more." },
  });
  const failedCall = resultEvent("completed", { status: "failed" });
  const cases: {
    name: string;
    lines: string[];
    code: AudioFailureOutput["code"];
    expected: string | null;
  }[] = [
    {
      name: "the model did not call the tool",
      lines: envelope([said]),
      code: "SOUND_TOOL_NOT_CALLED",
      expected: null,
    },
    {
      name: "the turn failed",
      lines: envelope([said, turnFailed], { completed: false }),
      code: "CODEX_FAILED",
      expected: "Your workspace is out of credits.",
    },
    {
      name: "the turn failed for a reason that is not known",
      lines: envelope([said], { failed: true, completed: false }),
      code: "CODEX_FAILED",
      expected: null,
    },
    {
      name: "the call failed",
      lines: envelope([resultEvent("started"), failedCall, said]),
      code: "GENERATION_FAILED",
      expected: "tool call failed",
    },
  ];
  await withPaidSound(async (tools) => {
    for (const { name, lines, code, expected } of cases) {
      await t.test(name, async () => {
        await tools.setPlan({ exec: { lines, lastMessage: written } });
        const output = await fetch(tools);
        assertFailure(output, code, FETCHABLE);
        assert.equal(output.codex_message, expected);
        assert.ok(!JSON.stringify(output).includes(written));
      });
    }
  });
});

test("a fetch says that Codex used other tools", async () => {
  const item = { id: "item_9", type: "command_execution", command: "dir" };
  const command = JSON.stringify({ type: "item.completed", item });
  await withPaidSound(async (tools) => {
    await tools.setPlan({ exec: { lines: envelope([command]) } });
    const failure = await fetch(tools);
    assertFailure(failure, "SOUND_TOOL_NOT_CALLED", FETCHABLE);
    assert.deepEqual(failure.warnings, ["OTHER_TOOL_ACTIVITY"]);

    const lines = envelope([
      command,
      resultEvent("started"),
      resultEvent("completed"),
    ]);
    await tools.setPlan({ exec: { lines } });
    const output = await fetch(tools);
    assertSuccess(output);
    assert.deepEqual(output.warnings, ["OTHER_TOOL_ACTIVITY"]);
    assert.ok((await readFile(output.absolute_path)).equals(WAV));
  });
});

test("a fetch whose download fails can be repeated", async () => {
  await withPaidSound(async (tools) => {
    const context: ToolContext = {
      ...tools.context,
      download: () => Promise.reject(audioError("DOWNLOAD_FAILED")),
    };
    assertFailure(await fetch({ context }), "DOWNLOAD_FAILED", FETCHABLE);
    assert.deepEqual(await readdir(tools.workspace), []);
    await assertRecorded(tools, "DOWNLOAD_FAILED", FETCHABLE);

    assertSuccess(await fetch(tools));
  });
});

test("a cancelled fetch rejects with the reason and can be repeated", async () => {
  await withPaidSound(async (tools) => {
    await tools.setPlan({
      exec: { lines: envelope([], { completed: false }), hangAfterLines: true },
    });
    const controller = new AbortController();
    const reason = new Error("stop");
    const { codex } = tools.context;
    const context: ToolContext = {
      ...tools.context,
      codexTimeoutMs: 30_000,
      codex: {
        ...codex,
        // Until its first event, there is no telling what Codex has done.
        exec: (options) =>
          codex.exec({
            ...options,
            onEvent: (event) => {
              options.onEvent?.(event);
              controller.abort(reason);
            },
          }),
      },
    };
    await assert.rejects(
      fetch({ context }, {}, { signal: controller.signal }),
      (error) => error === reason,
    );
    assert.deepEqual(await readdir(tools.workspace), []);
    await assertRecorded(tools, "cancelled", FETCHABLE);

    await tools.setPlan(FETCH_RUN);
    assertSuccess(await fetch(tools));
  });
});

test("a call that is cancelled beforehand does not even read the journal", async () => {
  await withPaidSound(async (tools) => {
    const { mock: reads } = mock.method(tools.context.journal, "findFetchable");
    const reason = new Error("stop");
    await assertNothingStarted(tools, async () => {
      await assert.rejects(
        fetch(tools, {}, { signal: AbortSignal.abort(reason) }),
        (error) => error === reason,
      );
    });
    assert.equal(reads.callCount(), 0);
  });
});

test("a call that is cancelled while the journal is read has no other outcome", async (t) => {
  const { seconds, seed } = REQUEST;
  const answers = {
    "a task that can be fetched": async () => ({ seconds, seed }),
    "an unknown task": async () => undefined,
    "an unreadable journal": () => Promise.reject(new Error("unreadable")),
  };
  for (const [name, answer] of Object.entries(answers)) {
    await t.test(name, async () => {
      await withPaidSound(async (tools) => {
        const controller = new AbortController();
        const reason = new Error("stop");
        mock.method(tools.context.journal, "findFetchable", () => {
          controller.abort(reason);
          return answer();
        });
        await assertNothingStarted(tools, async () => {
          await assert.rejects(
            fetch(tools, {}, { signal: controller.signal }),
            (error) => error === reason,
          );
        });
      });
    });
  }
});

test("a sound that was held back for an unrequested call can be fetched", async () => {
  const other = {
    arguments: { task_id: OTHER_TASK_ID },
    taskId: OTHER_TASK_ID,
  };
  const lines = envelope([
    generationEvent("started"),
    generationEvent("completed"),
    resultEvent("started", other),
    resultEvent("completed", other),
  ]);
  await withToolContext({ plan: { exec: { lines } } }, async (tools) => {
    assertFailure(
      await generateAudio(REQUEST, tools.context),
      "UNEXPECTED_SOUND_CALL",
      PAID,
    );
    assert.deepEqual(await readdir(tools.workspace), []);

    await tools.setPlan(FETCH_RUN);
    const output = await fetch(tools);
    assertSuccess(output);
    assert.ok((await readFile(output.absolute_path)).equals(WAV));
  });
});

test("neither of two generations in one run can be fetched", async () => {
  const second = { id: "item_2", taskId: OTHER_TASK_ID };
  const lines = envelope([
    generationEvent("started"),
    generationEvent("completed"),
    generationEvent("started", second),
    generationEvent("completed", second),
  ]);
  await withToolContext({ plan: { exec: { lines } } }, async (tools) => {
    assertFailure(
      await generateAudio(REQUEST, tools.context),
      "GENERATION_COUNT_MISMATCH",
      { generation_calls: 2, task_id: null, recoverable: false },
    );
    await tools.setPlan(FETCH_RUN);
    await assertNothingStarted(tools, async () => {
      for (const task_id of [FIXTURE_TASK_ID, OTHER_TASK_ID]) {
        assertNotRecoverable(await fetch(tools, { task_id }), task_id);
      }
    });
  });
});

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Each download is a sound of its own, so that a file shows which one it holds. */
function distinctDownloads(): {
  /** Of the sounds so far. */
  readonly hashes: readonly string[];
  readonly download: () => Promise<Buffer>;
} {
  const hashes: string[] = [];
  return {
    hashes,
    download: async () => {
      const sound = makeWav({
        frames: 48_000,
        amplitude: 10_000 + hashes.length,
      });
      hashes.push(sha256(sound));
      return sound;
    },
  };
}

/** The hashes of the files, after checking that each output has one of its own. */
async function hashPublished(
  { workspace }: TestToolContext,
  outputs: readonly AudioToolOutput[],
): Promise<string[]> {
  const names: string[] = [];
  const hashes: string[] = [];
  for (const output of outputs) {
    assertSuccess(output);
    names.push(path.basename(output.absolute_path));
    hashes.push(sha256(await readFile(output.absolute_path)));
  }
  const directory = path.join(workspace, DEFAULT_RELATIVE_OUTPUT_DIR);
  assert.deepEqual((await readdir(directory)).sort(), names.sort());
  return hashes;
}

test("a published sound can be fetched again, into another file", async () => {
  const { hashes, download } = distinctDownloads();
  await withToolContext({ download }, async (tools) => {
    const first = await generateAudio(REQUEST, tools.context);
    await tools.setPlan(FETCH_RUN);
    const second = await fetch(tools);
    assert.equal(hashes.length, 2);
    assert.deepEqual(await hashPublished(tools, [first, second]), hashes);
  });
});

test("two fetches of the same task at once publish two files", async () => {
  const { hashes, download } = distinctDownloads();
  await withToolContext({ download }, async (tools) => {
    const generated = await generateAudio(REQUEST, tools.context);
    await tools.setPlan(FETCH_RUN);
    const fetched = await Promise.all([fetch(tools), fetch(tools)]);
    assert.equal(hashes.length, 3);
    // Either of the two may have had the first turn.
    assert.deepEqual(
      (await hashPublished(tools, [generated, ...fetched])).sort(),
      [...hashes].sort(),
    );
  });
});
