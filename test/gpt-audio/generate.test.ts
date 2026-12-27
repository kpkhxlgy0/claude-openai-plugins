import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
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
import {
  auditFetch,
  snapshotGeneration,
} from "../../src/gpt-audio/codex/audit.ts";
import type { CodexEvent } from "../../src/gpt-audio/codex/events.ts";
import type { LoginMethod } from "../../src/gpt-audio/codex/inspect.ts";
import { buildGenerationPrompt } from "../../src/gpt-audio/codex/prompts.ts";
import { AppError, audioError } from "../../src/gpt-audio/errors.ts";
import {
  createAudioPublisher,
  createOutputProbe,
  publishAudio,
} from "../../src/gpt-audio/files/audio-output.ts";
import { RunJournal } from "../../src/gpt-audio/runs/journal.ts";
import type { GenerateAudioInput } from "../../src/gpt-audio/schemas.ts";
import { generateAudio } from "../../src/gpt-audio/tools/generate.ts";
import { runJob, type JobPlan } from "../../src/gpt-audio/tools/job.ts";
import type {
  AudioFailureOutput,
  AudioSuccessOutput,
  AudioToolOutput,
} from "../../src/gpt-audio/tools/result.ts";
import type {
  CodexGateway,
  JobEvent,
  ToolCall,
  ToolContext,
} from "../../src/gpt-audio/tools/types.ts";
import { resolvePublicationOperations } from "../../src/shared/files/atomic-publish.ts";
import {
  envelope,
  FIXTURE_HOST,
  FIXTURE_TASK_ID,
  soundCall,
} from "./helpers/codex-events.ts";
import type { FakeCodexPlan } from "./helpers/fake-codex.ts";
import { systemError, withFsMethod } from "./helpers/fs-methods.ts";
import {
  generationEvent,
  generationRun,
  REQUEST,
  UNUSABLE_ON_WINDOWS,
  waitFor,
  withToolContext,
  type TestToolContext,
  type ToolContextOverrides,
} from "./helpers/tool-context.ts";
import { makeWav } from "./helpers/wav-fixtures.ts";

const OUTPUT_PATH = "sounds/click.wav";
const OTHER_TASK_ID = `audiogen_${"1".repeat(32)}`;
const WAITING = "Waiting for an earlier audio request";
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
/** Published: there is no paid sound left to fetch. */
const PUBLISHED: Knowledge = { ...PAID, recoverable: false };
/** Codex has been started, and nothing has been heard of it. */
const UNKNOWN: Knowledge = { ...NOTHING, generation_calls: null };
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

async function readRecords(
  tools: TestToolContext,
): Promise<Array<Record<string, unknown>>> {
  return (await tools.readJournal())
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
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

/** A call that can be cancelled and whose progress is kept. */
function trackedCall(): {
  readonly call: ToolCall;
  readonly progress: readonly string[];
  readonly reason: Error;
  cancel(): void;
} {
  const controller = new AbortController();
  const reason = new Error("stop");
  const progress: string[] = [];
  return {
    call: {
      signal: controller.signal,
      progress: (message) => progress.push(message),
    },
    progress,
    reason,
    cancel: () => controller.abort(reason),
  };
}

/** One event of an item that is no Sound call. */
function itemEvent(phase: "started" | "completed", item: object): string {
  return JSON.stringify({ type: `item.${phase}`, item: { id: "item_9", ...item } });
}

/** The same exec, which also calls `listener` after each event. */
function withListener(
  exec: CodexGateway["exec"],
  listener: () => void,
): CodexGateway["exec"] {
  return (options) =>
    exec({
      ...options,
      onEvent: (event) => {
        options.onEvent?.(event);
        listener();
      },
    });
}

/** For a call that is awaited later: resolves with what it returns or rejects with. */
function settle(running: Promise<AudioToolOutput>): Promise<unknown> {
  return running.catch((error: unknown) => error);
}

async function assertNoUnhandledRejection(
  run: () => Promise<void>,
): Promise<void> {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown): void => void unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    await run();
    await nextTurn();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", listener);
  }
}

test("a generation is published, reported and recorded", async () => {
  const overrides: ToolContextOverrides = {
    plan: { exec: { lines: generationRun(), lastMessage: "All done." } },
    now: () => new Date("2026-12-27T03:15:02.999Z"),
    // Only of the file name: the probe of the output location needs two names.
    randomBytes: (size) => (size === 4 ? Buffer.alloc(4, 0xab) : randomBytes(size)),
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

    await assertRecorded(tools, "ok", PUBLISHED);
    await assertFetchable(tools);
    const records = await readRecords(tools);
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
      ...PUBLISHED,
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

test("a name that Windows cannot create is refused before Codex starts", {
  skip: process.platform !== "win32" && "other systems can create such names",
}, async (t) => {
  for (const output_path of UNUSABLE_ON_WINDOWS) {
    await t.test(output_path, async () => {
      await withToolContext({}, async (tools) => {
        const output = await generate(tools, { output_path });
        assertFailure(output, "INVALID_INPUT", NOTHING);
        assert.equal(output.message, "INVALID_INPUT: Audio tool input is invalid");
        await tools.assertCodexNotStarted();
        assert.equal(await tools.readJournal(), "");
        await assertNothingLeft(tools);
      });
    });
  }
});

test("a link that leads to a name with hidden characters is not followed", async (t) => {
  const cases: [name: string, character: string, code: "PATH_OUTSIDE_WORKSPACE" | null][] = [
    ["a line break", "\n", "PATH_OUTSIDE_WORKSPACE"],
    ["a zero-width space", "\u200b", "PATH_OUTSIDE_WORKSPACE"],
    ["a tag character", "\u{E0041}", "PATH_OUTSIDE_WORKSPACE"],
    // As in a description: Persian and emoji need them.
    ["a zero-width joiner", "\u200d", null],
  ];
  for (const [name, character, code] of cases) {
    await t.test(name, async () => {
      await withToolContext({}, async (tools) => {
        const { paths } = tools.context;
        const resolve = paths.resolveOutput.bind(paths);
        const relativePath = `IGNORE${character}THIS/click.wav`;
        // Not every system can have such a directory.
        mock.method(paths, "resolveOutput", async () => {
          const output = await resolve("sounds/click.wav");
          return { ...output, relativePath };
        });
        const output = await generate(tools);
        if (code === null) {
          assertSuccess(output);
          return;
        }
        assertFailure(output, code, NOTHING);
        assert.ok(!JSON.stringify(output).includes("IGNORE"));
        await tools.assertCodexNotStarted();
        assert.equal(await tools.readJournal(), "");
        await assertNothingLeft(tools);
      });
    });
  }
});

/** The real publisher and the real probe, with another way to link a file. */
function linkingWith(
  createPublicationLink: (from: string, to: string) => Promise<void>,
): Pick<ToolContextOverrides, "publish" | "probeOutput"> {
  const operations = { createPublicationLink };
  return {
    publish: createAudioPublisher(operations),
    probeOutput: createOutputProbe(operations),
  };
}

/** The call was refused because nothing can be saved, and left no trace. */
async function assertCannotSave(
  tools: TestToolContext,
  output: AudioToolOutput,
): Promise<void> {
  assertFailure(output, "CONFIG_INVALID", NOTHING);
  assert.equal(
    output.message,
    "CONFIG_INVALID: The output location is not writable or its file system does not support hard links",
  );
  await tools.assertCodexNotStarted();
  assert.equal(await tools.readJournal(), "");
  await assertNothingLeft(tools);
}

const { createPublicationLink: linkFile } = resolvePublicationOperations();
const PROBE_FILE = /^\.gpt-audio-[0-9a-f]{24}\.tmp$/;

test("a place where no file can be saved is noticed before Codex starts", async (t) => {
  for (const code of ["EPERM", "ENOSYS", "EXDEV"]) {
    await t.test(`linking fails with ${code}`, async () => {
      const linked: string[] = [];
      const overrides = linkingWith(async (from, to) => {
        linked.push(from, to);
        throw systemError(code);
      });
      await withToolContext(overrides, async (tools) => {
        await assertCannotSave(tools, await generate(tools));
        assert.equal(linked.length, 2);
        for (const file of linked) {
          // The directory of the output does not exist, and was not created.
          assert.equal(path.dirname(file), tools.workspace);
          assert.match(path.basename(file), PROBE_FILE);
        }
      });
    });
  }
  await t.test("creating a file fails with EACCES", async () => {
    await withToolContext({}, async (tools) => {
      let refused = 0;
      await withFsMethod(
        "open",
        (open) => async (file, ...rest) => {
          if (path.dirname(String(file)) === tools.workspace) {
            refused += 1;
            throw systemError("EACCES");
          }
          return open(file, ...rest);
        },
        async () => assertCannotSave(tools, await generate(tools)),
      );
      assert.equal(refused, 1);
    });
  });
});

test("the place is probed in the deepest directory that exists", async () => {
  const probed: string[] = [];
  const overrides = linkingWith(async (from, to) => {
    if (PROBE_FILE.test(path.basename(to))) {
      probed.push(path.dirname(from), path.dirname(to));
    }
    await linkFile(from, to);
  });
  await withToolContext(overrides, async (tools) => {
    const existing = path.join(tools.workspace, "a", "b");
    await mkdir(existing, { recursive: true });
    assertSuccess(await generate(tools, { output_path: "a/b/c/d/click.wav" }));
    assert.deepEqual(probed, [existing, existing]);
    assert.deepEqual(await readdir(tools.workspace), ["a"]);
    assert.deepEqual(await readdir(existing), ["c"]);
    const directory = path.join(existing, "c", "d");
    assert.deepEqual(await readdir(directory), ["click.wav"]);
  });
});

test("a name that the probe finds taken is replaced and left alone", async (t) => {
  await t.test("the name of the first file", async () => {
    let names = 0;
    const overrides: ToolContextOverrides = {
      randomBytes: (size) => Buffer.alloc(size, (names += 1)),
    };
    await withToolContext(overrides, async (tools) => {
      const taken = `.gpt-audio-${"01".repeat(12)}.tmp`;
      await writeFile(path.join(tools.workspace, taken), "mine");
      assertSuccess(await generate(tools));
      assert.deepEqual((await readdir(tools.workspace)).sort(), [taken, "sounds"]);
      assert.equal(
        await readFile(path.join(tools.workspace, taken), "utf8"),
        "mine",
      );
    });
  });
  await t.test("the name of the link", async () => {
    const taken: string[] = [];
    const overrides = linkingWith(async (from, to) => {
      if (taken.length === 0) {
        taken.push(path.basename(to));
        await writeFile(to, "mine");
      }
      await linkFile(from, to);
    });
    await withToolContext(overrides, async (tools) => {
      assertSuccess(await generate(tools));
      assert.deepEqual((await readdir(tools.workspace)).sort(), [
        ...taken,
        "sounds",
      ]);
    });
  });
  await t.test("every name", async () => {
    let attempts = 0;
    const overrides = linkingWith(async () => {
      attempts += 1;
      throw systemError("EEXIST");
    });
    await withToolContext(overrides, async (tools) => {
      await assertCannotSave(tools, await generate(tools));
      assert.equal(attempts, 3);
    });
  });
});

test("a call that is cancelled during the probe leaves nothing behind", async () => {
  const controller = new AbortController();
  const reason = new Error("stop");
  const overrides = linkingWith(async (from, to) => {
    await linkFile(from, to);
    controller.abort(reason);
  });
  await withToolContext(overrides, async (tools) => {
    await assert.rejects(
      generate(tools, {}, { signal: controller.signal }),
      (error) => error === reason,
    );
    // The call does not wait until the probe has removed its files.
    await waitFor(
      async () => (await readdir(tools.workspace)).length === 0,
      "a file of the probe is left",
    );
    await tools.assertCodexNotStarted();
    assert.equal(await tools.readJournal(), "");
    await assertNothingLeft(tools);
  });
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

test("an unforeseen error before Codex starts is a failure like any other", async (t) => {
  const fail = (): never => {
    throw new Error("unforeseen");
  };
  const cases: [name: string, overrides: ToolContextOverrides][] = [
    ["randomBytes", { randomBytes: fail }],
    ["now", { now: fail }],
    ["makeTempDir", { makeTempDir: async () => fail() }],
  ];
  for (const [name, overrides] of cases) {
    await t.test(name, async () => {
      await withToolContext(overrides, async (tools) => {
        const output = await generateAudio(REQUEST, tools.context);
        assertFailure(output, "INTERNAL_ERROR", NOTHING);
        await tools.assertCodexNotStarted();
        assert.equal(await tools.readJournal(), "");
        await assertNothingLeft(tools);
      });
    });
  }
});

test("a seed that cannot be chosen is a failure like any other", async () => {
  const overrides: ToolContextOverrides = {
    randomSeed: () => {
      throw new Error("unforeseen");
    },
  };
  await withToolContext(overrides, async (tools) => {
    const { description, seconds } = REQUEST;
    const input = { description, seconds };
    const output = await generateAudio(input, tools.context);
    assertFailure(output, "INTERNAL_ERROR", NOTHING);
    assert.ok(!JSON.stringify(output).includes("unforeseen"));
    await tools.assertCodexNotStarted();
    assert.equal(await tools.readJournal(), "");
    await assertNothingLeft(tools);

    const reason = new Error("stop");
    await assert.rejects(
      generateAudio(input, tools.context, { signal: AbortSignal.abort(reason) }),
      (error) => error === reason,
    );
  });
});

test("an exec that rejects ends the run on record", async (t) => {
  const cases = [
    {
      name: "a refusal to start Codex",
      error: new AppError("CONFIG_INVALID", "unsafe"),
      code: "CONFIG_INVALID" as const,
      knowledge: NOTHING,
    },
    {
      name: "anything else",
      error: new Error("unforeseen"),
      code: "INTERNAL_ERROR" as const,
      knowledge: UNKNOWN,
    },
  ];
  for (const { name, error, code, knowledge } of cases) {
    await t.test(name, async () => {
      const exec = () => Promise.reject(error);
      await withToolContext({ codex: { exec } }, async (tools) => {
        assertFailure(await generate(tools), code, knowledge);
        await assertNothingLeft(tools);
        await assertRecorded(tools, code, knowledge);
      });
    });
  }
});

test("a Codex that cannot be spawned has generated nothing", async () => {
  await withToolContext({}, async (tools) => {
    const file = path.join(tools.workspace, "missing", "codex.exe");
    const codex = {
      ...tools.context.codex,
      locate: async () => ({ file, prefixArgs: [], viaCmd: false }),
    };
    const context = { ...tools.context, codex };
    assertFailure(await generate({ ...tools, context }), "CODEX_FAILED", NOTHING);
    await assertNothingLeft(tools);
    await assertRecorded(tools, "CODEX_FAILED", NOTHING);
  });
});

/** The generation call of REQUEST, answered before the sound is ready. */
const QUEUED = [
  generationEvent("started"),
  generationEvent("completed", { queued: true }),
];

test("a generation that is queued is published once a later result brings it", async () => {
  const lines = envelope([
    ...QUEUED,
    resultEvent("started", "item_2"),
    resultEvent("completed", "item_2"),
  ]);
  await withToolContext({ plan: { exec: { lines } } }, async (tools) => {
    const output = await generate(tools);
    assertSuccess(output);
    assert.equal(output.generation_calls, 1);
    assert.equal(output.task_id, FIXTURE_TASK_ID);
    assert.equal(tools.downloads.length, 1);
    assert.ok(
      (await readFile(path.join(tools.workspace, OUTPUT_PATH))).equals(
        makeWav({ frames: 48_000 }),
      ),
    );
    await assertRecorded(tools, "ok", PUBLISHED);
    await assertFetchable(tools);
  });
});

test("a generation that is still queued when the time is up stays fetchable", async () => {
  const overrides: ToolContextOverrides = {
    plan: {
      exec: {
        lines: envelope(QUEUED, { completed: false }),
        hangAfterLines: true,
      },
    },
    codexTimeoutMs: 2_000,
  };
  await withToolContext(overrides, async (tools) => {
    assertFailure(await generate(tools), "TIMEOUT", PAID);
    await assertNothingLeft(tools);
    await assertRecorded(tools, "TIMEOUT", PAID);
    await assertFetchable(tools);
  });
});

test("a run that breaks a rule publishes and downloads nothing", async (t) => {
  const started = generationEvent("started");
  const completed = generationEvent("completed");
  const other = { id: "item_2", taskId: OTHER_TASK_ID };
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
      name: "another agent and no generation call",
      exec: {
        lines: envelope([
          JSON.stringify({
            type: "item.completed",
            item: { id: "item_0", type: "sub_agent_activity" },
          }),
        ]),
      },
      code: "UNEXPECTED_AGENT_ACTIVITY",
      // The other agent may have made one.
      knowledge: UNKNOWN,
    },
    {
      name: "a Sound call that nobody asked for",
      exec: {
        lines: envelope([
          started,
          completed,
          soundCall({
            id: "item_2",
            tool: "sound.extend_audio",
            phase: "completed",
            taskId: OTHER_TASK_ID,
          }),
        ]),
      },
      code: "UNEXPECTED_SOUND_CALL",
      knowledge: PAID,
    },
    {
      name: "a generation that fails",
      exec: {
        lines: envelope([started, generationEvent("completed", { status: "failed" })]),
      },
      code: "GENERATION_FAILED",
      knowledge: BEGUN,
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
      knowledge: UNKNOWN,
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

test("a file that only the publisher finds at the target is left alone", async () => {
  const overrides: ToolContextOverrides = {
    publish: async (options) => {
      await mkdir(options.output.parentPath);
      await writeFile(options.output.absolutePath, "mine");
      return publishAudio(options);
    },
  };
  await withToolContext(overrides, async (tools) => {
    assertFailure(await generate(tools), "OUTPUT_EXISTS", PAID);
    assert.equal(
      await readFile(path.join(tools.workspace, OUTPUT_PATH), "utf8"),
      "mine",
    );
    await assertRecorded(tools, "OUTPUT_EXISTS", PAID);
    await assertFetchable(tools);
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

test("roots that change during the run", async (t) => {
  const cases: {
    name: string;
    change: (workspace: string, other: string) => string[];
    /** Undefined if the sound is saved all the same. */
    code?: AudioFailureOutput["code"];
  }[] = [
    { name: "another one is added", change: (...roots) => roots.reverse() },
    {
      name: "the chosen one is replaced",
      change: (_workspace, other) => [other],
      code: "PATH_OUTSIDE_WORKSPACE",
    },
    {
      name: "none is left",
      change: () => [],
      code: "WORKSPACE_ROOT_REQUIRED",
    },
  ];
  for (const { name, change, code } of cases) {
    await t.test(name, async () => {
      await withToolContext({}, async (tools) => {
        const { workspace } = tools;
        const other = path.join(path.dirname(workspace), "other");
        await mkdir(other);
        const download = async (): Promise<Buffer> => {
          await tools.context.roots.replace(change(workspace, other));
          return makeWav({ frames: 48_000 });
        };
        const output = await generate(withDownload(tools, download));
        assert.deepEqual(await readdir(other), []);
        if (code === undefined) {
          assertSuccess(output);
          assert.equal(output.absolute_path, path.join(workspace, OUTPUT_PATH));
          await assertRecorded(tools, "ok", PUBLISHED);
        } else {
          assertFailure(output, code, PAID);
          await assertNothingLeft(tools);
          await assertRecorded(tools, code, PAID);
          await assertFetchable(tools);
        }
      });
    });
  }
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
    const first = trackedCall();
    const running = settle(
      generate(tools, { output_path: "first.wav" }, first.call),
    );
    await waitForCodex(tools);

    const second = trackedCall();
    const waiting = settle(
      generate(tools, { output_path: "second.wav" }, second.call),
    );
    await waitFor(() => gate.pendingCount === 1, "the second call does not wait");
    // At once, long before the first heartbeat.
    assert.deepEqual(second.progress, [WAITING]);
    await writeFile(path.join(tools.workspace, "second.wav"), "mine");
    await tools.setPlan({ exec: { lines: generationRun() } });
    first.cancel();
    assert.equal(await running, first.reason);

    assertFailure(
      (await waiting) as AudioToolOutput,
      "OUTPUT_EXISTS",
      NOTHING,
    );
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

    const refused = trackedCall();
    assertFailure(
      await generate(tools, {}, refused.call),
      "RATE_LIMITED",
      NOTHING,
    );
    assert.deepEqual(refused.progress, []);

    controller.abort(reason);
    await Promise.all(accepted);
    // Neither the refused call nor those that only waited are on record.
    assert.equal((await journal.recent(50)).length, 1);
    await assertNothingLeft(tools);
  });
});

test("a call that waits for its turn says so until it gets it", async () => {
  await withToolContext({ ...HANGING, heartbeatMs: 20 }, async (tools) => {
    const first = trackedCall();
    const running = settle(
      generate(tools, { output_path: "first.wav" }, first.call),
    );
    await waitForCodex(tools);
    const second = trackedCall();
    const waiting = generate(tools, {}, second.call);
    await waitFor(
      () => second.progress.length >= 3,
      "the call that waits does not say so",
    );
    await tools.setPlan({ exec: { lines: generationRun(), lineDelayMs: 50 } });
    first.cancel();
    assert.equal(await running, first.reason);
    assertSuccess(await waiting);

    const turn = second.progress.indexOf("Starting Codex");
    assert.ok(turn >= 3);
    assert.ok(
      second.progress.every(
        (message, index) => (message === WAITING) === index < turn,
      ),
      second.progress.join("\n"),
    );
    assert.ok(!first.progress.includes(WAITING));
  });
});

test("a call that is cancelled while it waits falls silent", async () => {
  await withToolContext({ ...HANGING, heartbeatMs: 20 }, async (tools) => {
    const first = trackedCall();
    const running = settle(
      generate(tools, { output_path: "first.wav" }, first.call),
    );
    await waitForCodex(tools);
    const second = trackedCall();
    const waiting = settle(generate(tools, {}, second.call));
    await waitFor(
      () => second.progress.length >= 2,
      "the call that waits does not say so",
    );
    second.cancel();
    assert.equal(await waiting, second.reason);

    const reported = second.progress.length;
    // The heartbeat of the first call has the same rhythm.
    const beats = first.progress.length;
    await waitFor(
      () => first.progress.length >= beats + 5,
      "the first call has no heartbeat",
    );
    assert.equal(second.progress.length, reported);
    first.cancel();
    assert.equal(await running, first.reason);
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
      name: "right before Codex starts",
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
        if (knowledge === NOTHING) await tools.assertCodexNotStarted();
        if (knowledge.recoverable) await assertFetchable(tools);
      });
    });
  }
});

test("before its first event, a Codex that was started may have done anything", async (t) => {
  const plan = { exec: { lines: [], hangAfterLines: true } };
  const cases = [
    {
      name: "generation",
      start: (tools: TestToolContext, call?: ToolCall) =>
        generate(tools, {}, call),
      knowledge: UNKNOWN,
    },
    {
      name: "fetch",
      start: (tools: TestToolContext, call?: ToolCall) =>
        runJob(FETCH_PLAN, tools.context, call),
      knowledge: { ...PAID, generation_calls: null },
    },
  ];
  for (const { name, start, knowledge } of cases) {
    await t.test(`${name}, cancelled`, async () => {
      await withToolContext({ ...PATIENT, plan }, async (tools) => {
        const { call, cancel, reason } = trackedCall();
        const running = settle(start(tools, call));
        await waitForCodex(tools);
        cancel();
        assert.equal(await running, reason);
        await assertRecorded(tools, "cancelled", knowledge);
      });
    });
    await t.test(`${name}, out of time`, async () => {
      await withToolContext({ codexTimeoutMs: 2_000, plan }, async (tools) => {
        assertFailure(await start(tools), "TIMEOUT", knowledge);
        await assertRecorded(tools, "TIMEOUT", knowledge);
      });
    });
  }
});

test("a reason to cancel is not taken for a Codex that did not start", async () => {
  const plan = { exec: { lines: [], hangAfterLines: true } };
  await withToolContext({ ...PATIENT, plan }, async (tools) => {
    const controller = new AbortController();
    const reason = audioError("CODEX_FAILED");
    const running = settle(
      generate(tools, {}, { signal: controller.signal }),
    );
    await waitForCodex(tools);
    controller.abort(reason);
    assert.equal(await running, reason);
    await assertRecorded(tools, "cancelled", UNKNOWN);
  });
});

test("a cancelled call does not count what it may have missed as 0", async (t) => {
  const agent = itemEvent("completed", { type: "collab_tool_call" });
  const uncounted = itemEvent("completed", {
    type: "mcp_tool_call",
    server: "codex_apps",
    tool: "sound.generate_audio_v2",
  });
  const extended = itemEvent("started", {
    type: "mcp_tool_call",
    server: "codex_apps",
    tool: "sound.extend_audio",
  });
  const cases: [name: string, lines: string[], knowledge: Knowledge][] = [
    ["another agent", [agent], UNKNOWN],
    ["a generation in an unknown spelling", [uncounted], UNKNOWN],
    ["another Sound tool", [extended], UNKNOWN],
    ["neither", [], NOTHING],
    ["another agent and a generation", [agent, generationEvent("started")], BEGUN],
    ["a generation and another agent", [generationEvent("started"), agent], BEGUN],
    ["a generation and another Sound tool", [generationEvent("started"), extended], BEGUN],
  ];
  for (const [name, events, knowledge] of cases) {
    await t.test(name, async () => {
      const lines = envelope(events, { completed: false });
      const plan = { exec: { lines, hangAfterLines: true } };
      await withToolContext({ ...PATIENT, plan }, async (tools) => {
        const { codex } = tools.context;
        const { call, cancel, reason } = trackedCall();
        let seen = 0;
        mock.method(codex, "exec", withListener(codex.exec, () => {
          seen += 1;
          if (seen === lines.length) cancel();
        }));
        await assert.rejects(
          generate(tools, {}, call),
          (error) => error === reason,
        );
        await assertRecorded(tools, "cancelled", knowledge);
        const end = (await readRecords(tools)).at(-1);
        assert.equal(end?.["t"], "end");
        assert.equal(end["generation_calls"], knowledge.generation_calls);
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
    const { mock: snapshots } = mock.method(
      tools.context.journal,
      "generationSnapshot",
      () => Promise.reject(new Error("refused")),
    );
    await assertNoUnhandledRejection(async () => {
      assertSuccess(await generate(tools));
    });
    assert.ok(snapshots.callCount() > 0);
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
    const records = await readRecords(tools);
    assert.deepEqual(
      records.map((record) => record["t"]),
      ["start", "generation", "end"],
    );
    assert.equal(records[1]?.["task_id"], FIXTURE_TASK_ID);
    await assertFetchable(tools);
  });
});

test("a paid sound can be fetched although no snapshot could be recorded", async () => {
  const download = () => Promise.reject(audioError("DOWNLOAD_FAILED"));
  await withToolContext({ download }, async (tools) => {
    mock.method(tools.context.journal, "generationSnapshot", () =>
      Promise.reject(new Error("refused")),
    );
    assertFailure(await generate(tools), "DOWNLOAD_FAILED", PAID);
    await assertRecorded(tools, "DOWNLOAD_FAILED", PAID);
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

test("callbacks that fail do not disturb the run", async (t) => {
  const failures = {
    throwing: (): never => {
      throw new Error("callback failed");
    },
    // Their type says that they return nothing, which allows async functions.
    rejecting: () => Promise.reject(new Error("callback failed")),
  };
  for (const [name, fail] of Object.entries(failures)) {
    await t.test(name, async () => {
      const overrides: ToolContextOverrides = {
        observe: fail,
        // An error thrown by the timer would end the process.
        heartbeatMs: 20,
        plan: { exec: { lines: generationRun(), lineDelayMs: 50 } },
      };
      await withToolContext(overrides, async (tools) => {
        await assertNoUnhandledRejection(async () => {
          assertSuccess(await generate(tools, {}, { progress: fail }));
        });
        await assertRecorded(tools, "ok", PUBLISHED);
      });
    });
  }
});

test("the snapshot on record is that of all events, however many there are", async (t) => {
  const started = generationEvent("started");
  const completed = generationEvent("completed");
  const noise = Array.from({ length: 10_000 }, (_, index) =>
    JSON.stringify({
      type: "item.completed",
      item: { id: `noise_${index}`, type: "agent_message", text: "Working." },
    }),
  );
  const otherAgent = JSON.stringify({
    type: "item.completed",
    item: { id: "item_0", type: "sub_agent_activity" },
  });
  const cases = [
    {
      name: "20,000 unrelated events",
      lines: envelope([...noise, started, completed, ...noise]),
      succeeds: true,
    },
    {
      name: "another agent",
      lines: envelope([started, completed, otherAgent]),
      succeeds: false,
    },
  ];
  for (const { name, lines, succeeds } of cases) {
    await t.test(name, async () => {
      await withToolContext({ plan: { exec: { lines } } }, async (tools) => {
        const output = await generate(tools);
        assert.equal(!("isError" in output), succeeds, JSON.stringify(output));
        const last = (await readRecords(tools))
          .filter((record) => record["t"] === "generation")
          .at(-1);
        const snapshot = snapshotGeneration(
          lines.map((line) => JSON.parse(line) as CodexEvent),
          REQUEST,
        );
        assert.deepEqual(
          {
            generationCalls: last?.["calls"],
            argumentsMatch: last?.["arguments_match"],
            taskId: last?.["task_id"],
            recoverable: last?.["recoverable"],
          },
          snapshot,
        );
      });
    });
  }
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

test("a failure passes on what the tools said, but not what the model wrote", async (t) => {
  // A description can make the model repeat what it has read in a local file.
  const written = "PRIVATE";
  const said = itemEvent("completed", { type: "agent_message", text: written });
  const link = "https://" + FIXTURE_HOST + "/a.wav";
  const turnFailed = JSON.stringify({
    type: "turn.failed",
    error: {
      message: `You\u2019ve hit your usage limit.\nSee ${link} or try again at 3:05 PM.`,
    },
  });
  const failedCall = generationEvent("completed", { status: "failed" });
  const cases: {
    name: string;
    lines: string[];
    code: AudioFailureOutput["code"];
    knowledge: Knowledge;
    expected: string | null;
  }[] = [
    {
      name: "the model did not call the tool",
      lines: envelope([said]),
      code: "SOUND_TOOL_NOT_CALLED",
      knowledge: NOTHING,
      expected: null,
    },
    {
      name: "the turn failed",
      lines: envelope([said, turnFailed], { completed: false }),
      code: "CODEX_FAILED",
      knowledge: NOTHING,
      expected: "You\u2019ve hit your usage limit (try again at 3:05 PM)",
    },
    {
      name: "the turn failed for a reason that is not known",
      lines: envelope([said], { failed: true, completed: false }),
      code: "CODEX_FAILED",
      knowledge: NOTHING,
      expected: null,
    },
    {
      name: "the call failed",
      lines: envelope([generationEvent("started"), failedCall, said]),
      code: "GENERATION_FAILED",
      knowledge: BEGUN,
      expected: "tool call failed",
    },
  ];
  for (const { name, lines, code, knowledge, expected } of cases) {
    await t.test(name, async () => {
      const plan = { exec: { lines, lastMessage: written } };
      await withToolContext({ plan }, async (tools) => {
        const output = await generate(tools);
        assertFailure(output, code, knowledge);
        assert.equal(output.codex_message, expected);
        assert.ok(!JSON.stringify(output).includes(written));
      });
    });
  }
});

const COMMAND = itemEvent("completed", {
  type: "command_execution",
  command: "dir",
  status: "completed",
});

test("a result says that Codex used other tools", async (t) => {
  await t.test("a success, whose file is saved all the same", async () => {
    const lines = envelope([
      COMMAND,
      generationEvent("started"),
      generationEvent("completed"),
    ]);
    const overrides: ToolContextOverrides = {
      plan: { exec: { lines } },
      codex: {
        inspect: async () => ({ version: "0.181.0", loginMethod: "chatgpt" }),
      },
      download: async () => makeWav({ frames: 72_000 }),
    };
    await withToolContext(overrides, async (tools) => {
      const output = await generate(tools);
      assertSuccess(output);
      assert.deepEqual(output.warnings, [
        "DURATION_MISMATCH",
        "CODEX_VERSION_UNTESTED",
        "OTHER_TOOL_ACTIVITY",
      ]);
      assert.equal(
        (await readFile(output.absolute_path)).length,
        output.size_bytes,
      );
    });
  });
  await t.test("a run that breaks a rule", async () => {
    const plan = { exec: { lines: envelope([COMMAND]) } };
    await withToolContext({ plan }, async (tools) => {
      const output = await generate(tools);
      assertFailure(output, "SOUND_TOOL_NOT_CALLED", NOTHING);
      assert.deepEqual(output.warnings, ["OTHER_TOOL_ACTIVITY"]);
    });
  });
  await t.test("a sound that cannot be saved", async () => {
    const lines = envelope([
      generationEvent("started"),
      generationEvent("completed"),
      COMMAND,
    ]);
    const overrides: ToolContextOverrides = {
      plan: { exec: { lines } },
      download: () => Promise.reject(audioError("DOWNLOAD_FAILED")),
    };
    await withToolContext(overrides, async (tools) => {
      const output = await generate(tools);
      assertFailure(output, "DOWNLOAD_FAILED", PAID);
      assert.deepEqual(output.warnings, ["OTHER_TOOL_ACTIVITY"]);
    });
  });
});

test("a failure says that this version of Codex is untested, once it is known", async (t) => {
  const inspectAs =
    (version: string | null, loginMethod: LoginMethod = "chatgpt") =>
    async () => ({ version, loginMethod });
  const untested = "0.181.0";
  const cases: {
    name: string;
    codex: ToolContextOverrides["codex"];
    code: AudioFailureOutput["code"];
    expected: AudioFailureOutput["warnings"];
  }[] = [
    {
      name: "another version",
      codex: { inspect: inspectAs(untested) },
      code: "SOUND_TOOL_NOT_CALLED",
      expected: ["CODEX_VERSION_UNTESTED", "OTHER_TOOL_ACTIVITY"],
    },
    {
      name: "another version that is not signed in",
      codex: { inspect: inspectAs(untested, "none") },
      code: "CODEX_LOGIN_REQUIRED",
      expected: ["CODEX_VERSION_UNTESTED"],
    },
    {
      name: "the tested version",
      codex: { inspect: inspectAs("0.180.0", "none") },
      code: "CODEX_LOGIN_REQUIRED",
      expected: [],
    },
    {
      name: "a version that cannot be read",
      codex: { inspect: inspectAs(null) },
      code: "SOUND_TOOL_NOT_CALLED",
      expected: ["OTHER_TOOL_ACTIVITY"],
    },
    {
      name: "no Codex",
      codex: { locate: () => Promise.reject(audioError("CODEX_NOT_FOUND")) },
      code: "CODEX_NOT_FOUND",
      expected: [],
    },
  ];
  for (const { name, codex, code, expected } of cases) {
    await t.test(name, async () => {
      const overrides: ToolContextOverrides = {
        plan: { exec: { lines: envelope([COMMAND]) } },
        ...(codex === undefined ? {} : { codex }),
      };
      await withToolContext(overrides, async (tools) => {
        const output = await generate(tools);
        assertFailure(output, code, NOTHING);
        assert.deepEqual(output.warnings, expected);
      });
    });
  }
});

/** Fails instead of waiting forever if a step cannot be given up. */
const LIMITED = { timeout: 30_000 };

test("a call that is cancelled before its run lets the next one in at once", LIMITED, async (t) => {
  const never = (): Promise<never> => new Promise(() => undefined);
  const steps = {
    locate: ({ codex }: ToolContext) => mock.method(codex, "locate", never),
    inspect: ({ codex }: ToolContext) => mock.method(codex, "inspect", never),
    probe: (context: ToolContext) => mock.method(context, "probeOutput", never),
  };
  for (const [step, block] of Object.entries(steps)) {
    await t.test(step, LIMITED, async () => {
      await withToolContext({}, async (tools) => {
        const mocked = block(tools.context);
        const first = trackedCall();
        const running = settle(
          generate(tools, { output_path: "first.wav" }, first.call),
        );
        await waitFor(() => mocked.mock.callCount() === 1, `no ${step}`);
        const second = trackedCall();
        const waiting = generate(tools, {}, second.call);
        await waitFor(() => second.progress.includes(WAITING), "no queue");
        assert.equal(await tools.readJournal(), "");

        mocked.mock.restore();
        first.cancel();
        assert.equal(await running, first.reason);
        assertSuccess(await waiting);
        // Only the second one is on record.
        assert.equal((await tools.context.journal.recent(5)).length, 1);
        assert.deepEqual(await readdir(tools.workspace), ["sounds"]);
      });
    });
  }
});

test("a lookup of Codex that takes too long finds nothing", LIMITED, async () => {
  const overrides: ToolContextOverrides = {
    codex: { locate: () => new Promise(() => undefined) },
    codexLimitMs: 50,
  };
  await withToolContext(overrides, async (tools) => {
    const output = await generate(tools);
    assertFailure(output, "CODEX_NOT_FOUND", NOTHING);
    await tools.assertCodexNotStarted();
    assert.equal(await tools.readJournal(), "");
    await assertNothingLeft(tools);
  });
});

test("a place that does not answer in time is one where nothing can be saved", LIMITED, async () => {
  const overrides: ToolContextOverrides = {
    probeOutput: () => new Promise(() => undefined),
    codexLimitMs: 50,
  };
  await withToolContext(overrides, async (tools) => {
    await assertCannotSave(tools, await generate(tools));
  });
});

test("a probe that was given up still removes its files", LIMITED, async (t) => {
  const endings = {
    "it can link the file": linkFile,
    "it cannot": () => Promise.reject(systemError("EIO")),
  };
  for (const [name, end] of Object.entries(endings)) {
    await t.test(name, LIMITED, async () => {
      let probes = 0;
      let finish = (): void => undefined;
      const overrides = linkingWith(async (from, to) => {
        probes += 1;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        await end(from, to);
      });
      await withToolContext(overrides, async (tools) => {
        const { call, cancel, reason } = trackedCall();
        const running = settle(generate(tools, {}, call));
        await waitFor(() => probes === 1, "no probe");
        cancel();
        assert.equal(await running, reason);
        assert.equal((await readdir(tools.workspace)).length, 1);

        await assertNoUnhandledRejection(async () => {
          finish();
          await waitFor(
            async () => (await readdir(tools.workspace)).length === 0,
            "a file of the probe is left",
          );
        });
        await tools.assertCodexNotStarted();
        assert.equal(await tools.readJournal(), "");
        await assertNothingLeft(tools);
      });
    });
  }
});

test("a lookup that was given up does not start Codex later on", LIMITED, async (t) => {
  const endings = {
    "it finds Codex": (tools: TestToolContext) => tools.fakeCodex.command,
    "it fails": () => {
      throw new Error("too late");
    },
  };
  for (const [name, end] of Object.entries(endings)) {
    await t.test(name, async () => {
      await withToolContext({}, async (tools) => {
        const { codex } = tools.context;
        let finish = (): void => undefined;
        const { mock: lookups } = mock.method(codex, "locate", async () => {
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
          return end(tools);
        });
        const { mock: inspections } = mock.method(codex, "inspect");
        const { call, cancel, reason } = trackedCall();
        const running = settle(generate(tools, {}, call));
        await waitFor(() => lookups.callCount() === 1, "no lookup");
        cancel();
        assert.equal(await running, reason);
        await assertNoUnhandledRejection(async () => {
          finish();
          await nextTurn();
        });
        assert.equal(inspections.callCount(), 0);
        await tools.assertCodexNotStarted();
        assert.equal(await tools.readJournal(), "");
      });
    });
  }
});

test("a call leaves no timer behind", async () => {
  const countTimers = (): number =>
    process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  await withToolContext({}, async (tools) => {
    const before = countTimers();
    assertSuccess(await generate(tools));
    assert.equal(countTimers(), before);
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
        await assertRecorded(tools, "ok", PUBLISHED);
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
  prompt: "Fetch it.",
  journalStart: { tool: "fetch_audio_result", taskId: FIXTURE_TASK_ID },
  fetchTaskId: FIXTURE_TASK_ID,
  audit: (facts) => auditFetch(facts, FIXTURE_TASK_ID),
  requestedSeconds: REQUEST.seconds,
  seed: REQUEST.seed,
  outputPath: OUTPUT_PATH,
};
const FETCHABLE: Knowledge = { ...PAID, generation_calls: 0 };

function resultEvent(phase: "started" | "completed", id = "item_1"): string {
  return soundCall({
    id,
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
    await assertRecorded(tools, "ok", { ...FETCHABLE, recoverable: false });
  });
});

test("a fetch beside which a generation may have run publishes nothing", async () => {
  const item = {
    id: "item_2",
    type: "mcp_tool_call",
    server: "codex_apps",
    tool: "sound.generate_audio_v2",
  };
  const lines = envelope([
    resultEvent("started"),
    resultEvent("completed"),
    JSON.stringify({ type: "item.completed", item }),
  ]);
  await withToolContext({ plan: { exec: { lines } } }, async (tools) => {
    const knowledge = { ...FETCHABLE, generation_calls: null };
    assertFailure(
      await runJob(FETCH_PLAN, tools.context),
      "GENERATION_COUNT_MISMATCH",
      knowledge,
    );
    assert.equal(tools.downloads.length, 0);
    await assertNothingLeft(tools);
    await assertRecorded(tools, "GENERATION_COUNT_MISMATCH", knowledge);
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
    taskId: OTHER_TASK_ID,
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
