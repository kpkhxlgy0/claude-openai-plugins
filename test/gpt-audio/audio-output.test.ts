import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  AppError,
  ERROR_MESSAGES,
  type ErrorCode,
} from "../../src/gpt-audio/errors.ts";
import {
  assertCreatablePath,
  assertWavOutput,
  createAudioPublisher,
  createOutputProbe,
  inspectAudio,
  makeDefaultOutputPath,
  publishAudio,
} from "../../src/gpt-audio/files/audio-output.ts";
import { resolvePublicationOperations } from "../../src/shared/files/atomic-publish.ts";
import {
  WorkspacePaths,
  type ResolvedOutputPath,
} from "../../src/shared/files/workspace-paths.ts";
import { WorkspaceRootRegistry } from "../../src/shared/files/workspace-roots.ts";
import { systemError, withFsMethod } from "./helpers/fs-methods.ts";
import { makeWav } from "./helpers/wav-fixtures.ts";

async function withWorkspace(
  fn: (paths: WorkspacePaths) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "gpt-audio-test-"));
  try {
    const registry = new WorkspaceRootRegistry();
    await registry.replace([root]);
    await fn(new WorkspacePaths(registry));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

function isAppError(
  code: ErrorCode,
  message: string,
): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, code);
    assert.equal(error.message, `${code}: ${message}`);
    assert.equal(error.cause, undefined);
    return true;
  };
}

test("makeDefaultOutputPath names the file after the UTC time and random bytes", () => {
  const output = makeDefaultOutputPath(
    new Date("2026-12-27T03:15:02.999Z"),
    (size) => {
      assert.equal(size, 4);
      return Buffer.from("0a1b2c3d", "hex");
    },
  );
  assert.equal(
    output,
    ".claude/generated-audio/gpt-audio/20261227-031502-0a1b2c3d.wav",
  );
});

test("makeDefaultOutputPath gives different paths by default", () => {
  const first = makeDefaultOutputPath();
  assert.match(
    first,
    /^\.claude\/generated-audio\/gpt-audio\/\d{8}-\d{6}-[0-9a-f]{8}\.wav$/,
  );
  assert.notEqual(makeDefaultOutputPath(), first);
});

test("assertWavOutput accepts only the .wav extension, in any case", async () => {
  await withWorkspace(async (paths) => {
    for (const accepted of ["sound.wav", "SOUND.WAV", "a/b.mp3.wav"]) {
      assertWavOutput(await paths.resolveOutput(accepted));
    }
    for (const rejected of ["sound.mp3", "sound", "sound.wav.mp3", "wav"]) {
      const output = await paths.resolveOutput(rejected);
      assert.throws(
        () => assertWavOutput(output),
        isAppError("INVALID_INPUT", "Output filename extension must be .wav"),
        rejected,
      );
    }
  });
});

/** An output that is only a name: no file system has to accept it. */
function outputAt(relativePath: string): ResolvedOutputPath {
  const rootPath = path.resolve("workspace");
  const absolutePath = path.join(rootPath, relativePath);
  return {
    root: { displayPath: rootPath, canonicalPath: rootPath },
    absolutePath,
    relativePath,
    parentPath: path.dirname(absolutePath),
  };
}

const INVALID_INPUT = isAppError("INVALID_INPUT", "Audio tool input is invalid");

test("names that Windows cannot create are refused there, and only there", () => {
  const controls = Array.from({ length: 0x20 }, (_, index) =>
    String.fromCodePoint(index),
  );
  const names = [
    ...[...'<>"|?*', ...controls].map((character) => `a${character}b`),
    "a.",
    "a ",
    "...",
  ];
  for (const name of names) {
    for (const relativePath of [name, `${name}/b.wav`, `a/${name}/b.wav`]) {
      const output = outputAt(relativePath);
      assert.throws(
        () => assertCreatablePath(output, "win32"),
        INVALID_INPUT,
        JSON.stringify(relativePath),
      );
      for (const platform of ["linux", "darwin"] as const) {
        assertCreatablePath(output, platform);
      }
    }
  }
  for (const usable of [".claude/a b/c.d.wav", "声音/木门 1.wav", "a/.b"]) {
    assertCreatablePath(outputAt(usable), "win32");
  }
});

const EMOJI = "\u{1F600}";

test("a name of more than 255 UTF-16 code units is refused everywhere", () => {
  for (const [platform, longestNames] of [
    ["win32", ["a".repeat(255), "声".repeat(255), `${EMOJI.repeat(127)}a`]],
    ["linux", ["a".repeat(255)]],
    ["darwin", ["a".repeat(255)]],
  ] as const) {
    for (const longest of longestNames) {
      assertCreatablePath(outputAt(longest), platform);
      assertCreatablePath(outputAt(`${longest}/${longest}`), platform);
      for (const relativePath of [`${longest}a`, `a/${longest}a/b.wav`]) {
        assert.throws(
          () => assertCreatablePath(outputAt(relativePath), platform),
          INVALID_INPUT,
        );
      }
    }
  }
});

test("a name of more than 255 bytes is refused where names are counted in bytes", () => {
  // 255 bytes each: the characters take one, two, three and four of them.
  for (const longest of [
    "a".repeat(255),
    `${"é".repeat(127)}a`,
    "声".repeat(85),
    `${EMOJI.repeat(63)}声`,
  ]) {
    assert.equal(Buffer.byteLength(longest), 255);
    for (const relativePath of [`${longest}a`, `a/${longest}a/b.wav`]) {
      for (const platform of ["linux", "darwin"] as const) {
        assertCreatablePath(outputAt(longest), platform);
        assertCreatablePath(outputAt(`${longest}/${longest}`), platform);
        assert.throws(
          () => assertCreatablePath(outputAt(relativePath), platform),
          INVALID_INPUT,
        );
      }
    }
  }
  const chinese = outputAt(`new-folder/${"声".repeat(100)}.wav`);
  assertCreatablePath(chinese, "win32");
  assert.throws(() => assertCreatablePath(chinese, "linux"), INVALID_INPUT);
});

test("inspectAudio describes the bytes it was given", () => {
  const bytes = makeWav({ frames: 24_000, amplitude: 16_384 });
  const audio = inspectAudio(bytes);
  assert.equal(audio.bytes, bytes);
  assert.deepEqual(audio, {
    bytes,
    info: {
      sampleRateHz: 48_000,
      bitsPerSample: 16,
      channels: 2,
      frames: 24_000,
      durationSeconds: 0.5,
      dataOffset: 44,
      dataBytes: 96_000,
    },
    sha256: createHash("sha256").update(bytes).digest("hex"),
    peakDbfs: -6,
  });
});

test("inspectAudio reports a full-scale peak as 0, never as -0", () => {
  // 32767 is a hair below full scale: its level rounds to zero from below.
  for (const amplitude of [32_767, 32_768]) {
    const { peakDbfs } = inspectAudio(makeWav({ frames: 4, amplitude }));
    assert.ok(Object.is(peakDbfs, 0), `amplitude ${amplitude}`);
  }
});

test("inspectAudio has no peak for samples that are not 16-bit", () => {
  const audio = inspectAudio(makeWav({ frames: 4, bitsPerSample: 24 }));
  assert.equal(audio.peakDbfs, null);
});

test("inspectAudio rejects bytes that are not a WAV file", () => {
  assert.throws(
    () => inspectAudio(Buffer.from("nope")),
    isAppError("INVALID_AUDIO", ERROR_MESSAGES.INVALID_AUDIO),
  );
});

test("publishAudio writes the bytes unchanged and leaves nothing else behind", async () => {
  await withWorkspace(async (paths) => {
    const bytes = makeWav({ frames: 480 });
    const audio = inspectAudio(bytes);
    const output = await paths.resolveOutput(makeDefaultOutputPath());

    const published = await publishAudio({ output, audio });

    assert.deepEqual(published, {
      relativePath: output.relativePath,
      absolutePath: output.absolutePath,
      filename: path.basename(output.absolutePath),
      info: audio,
      sizeBytes: bytes.length,
      warnings: [],
    });
    assert.equal(published.info, audio);
    assert.deepEqual(await readFile(output.absolutePath), bytes);
    assert.deepEqual(await readdir(output.parentPath), [published.filename]);
  });
});

test("the temporary file is named after the plugin", async () => {
  await withWorkspace(async (paths) => {
    const defaults = resolvePublicationOperations();
    const temporaryNames: string[] = [];
    const publish = createAudioPublisher({
      async createPublicationLink(tempPath, finalPath) {
        temporaryNames.push(path.basename(tempPath));
        await defaults.createPublicationLink(tempPath, finalPath);
      },
    });
    await publish({
      output: await paths.resolveOutput("sound.wav"),
      audio: inspectAudio(makeWav({ frames: 4 })),
    });
    assert.equal(temporaryNames.length, 1);
    assert.match(temporaryNames[0]!, /^\.gpt-audio-[0-9a-f]+\.tmp$/);
  });
});

test("publishAudio never overwrites a file", async () => {
  await withWorkspace(async (paths) => {
    const output = await paths.resolveOutput("sounds/existing.wav");
    const existing = Buffer.from("already here");
    await mkdir(output.parentPath, { recursive: true });
    await writeFile(output.absolutePath, existing);

    await assert.rejects(
      publishAudio({ output, audio: inspectAudio(makeWav({ frames: 4 })) }),
      isAppError("OUTPUT_EXISTS", "Output path already exists"),
    );
    assert.deepEqual(await readFile(output.absolutePath), existing);
    assert.deepEqual(await readdir(output.parentPath), ["existing.wav"]);
  });
});

test("nothing is published when the stored bytes differ", async () => {
  const alterations: Record<string, (bytes: Buffer) => Buffer> = {
    "one byte short": (bytes) => bytes.subarray(0, -1),
    "one byte changed": (bytes) => {
      const copy = Buffer.from(bytes);
      copy[copy.length - 1]! ^= 1;
      return copy;
    },
  };
  await withWorkspace(async (paths) => {
    for (const [label, alter] of Object.entries(alterations)) {
      const output = await paths.resolveOutput("sounds/altered.wav");
      const publish = createAudioPublisher({
        async writeAndFlushTemporary(handle, bytes) {
          await handle.writeFile(alter(bytes));
        },
      });
      await assert.rejects(
        publish({ output, audio: inspectAudio(makeWav({ frames: 4 })) }),
        isAppError(
          "INTERNAL_ERROR",
          "Stored audio does not match the downloaded bytes",
        ),
        label,
      );
      await assert.rejects(access(output.absolutePath), { code: "ENOENT" });
      assert.deepEqual(await readdir(output.parentPath), [], label);
    }
  });
});

const CANNOT_SAVE = isAppError(
  "CONFIG_INVALID",
  "The output location is not writable or its file system does not support hard links",
);

/** An empty directory, by its real path. */
async function withDirectory(
  run: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await realpath(
    await mkdtemp(path.join(tmpdir(), "gpt-audio-test-")),
  );
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

test("the probe links one hidden file to another and removes both", async () => {
  await withDirectory(async (directory) => {
    const { createPublicationLink } = resolvePublicationOperations();
    const links: string[][] = [];
    const probe = createOutputProbe({
      async createPublicationLink(from, to) {
        await createPublicationLink(from, to);
        links.push([from, to].map((file) => path.basename(file)));
        assert.deepEqual((await readdir(directory)).sort(), links[0]?.sort());
        assert.equal((await readFile(from)).length, 0);
      },
    });
    const sizes: number[] = [];
    await probe({
      directory,
      rootPath: directory,
      randomBytes: (size) => {
        sizes.push(size);
        return randomBytes(size);
      },
    });
    assert.deepEqual(sizes, [12, 12]);
    assert.equal(links.length, 1);
    for (const name of links.flat()) {
      assert.match(name, /^\.gpt-audio-[0-9a-f]{24}\.tmp$/);
    }
    assert.deepEqual(await readdir(directory), []);
  });
});

test("where the publisher cannot link a file, neither can the probe", async () => {
  await withWorkspace(async (paths) => {
    const operations = {
      createPublicationLink: () => Promise.reject(systemError("EPERM")),
    };
    const output = await paths.resolveOutput("sound.wav");
    await assert.rejects(
      createAudioPublisher(operations)({
        output,
        audio: inspectAudio(makeWav({ frames: 4 })),
      }),
      { code: "INTERNAL_ERROR" },
    );
    await assert.rejects(
      createOutputProbe(operations)({
        directory: output.parentPath,
        rootPath: output.root.canonicalPath,
        randomBytes,
      }),
      CANNOT_SAVE,
    );
    assert.deepEqual(await readdir(output.parentPath), []);
  });
});

test("the probe refuses a directory that leads elsewhere", async () => {
  await withDirectory(async (base) => {
    const rootPath = path.join(base, "root");
    const elsewhere = path.join(base, "elsewhere");
    const sibling = path.join(rootPath, "sibling");
    for (const directory of [rootPath, elsewhere, sibling]) await mkdir(directory);
    const link = path.join(rootPath, "link");
    // Out of the root, inside of it, and not even reached through it.
    for (const [directory, target] of [
      [link, elsewhere],
      [link, sibling],
      [elsewhere, elsewhere],
    ] as const) {
      if (directory === link) {
        await rm(link, { force: true, recursive: true });
        // A junction needs no special rights on Windows.
        await symlink(target, link, "junction");
      }
      await assert.rejects(
        createOutputProbe()({ directory, rootPath, randomBytes }),
        CANNOT_SAVE,
      );
      assert.deepEqual(await readdir(target), []);
    }
  });
});

test("a file of the probe is removed as soon as nobody uses it", async (t) => {
  const cases: [name: string, code: string, refusals: number, left: number][] = [
    ["it is in use at first", "EBUSY", 2, 0],
    // No reason to refuse the call: the place can be written to.
    ["it stays in use", "EPERM", Infinity, 2],
    ["it is gone already", "ENOENT", Infinity, 2],
  ];
  for (const [name, code, refusals, left] of cases) {
    await t.test(name, async () => {
      await withDirectory(async (directory) => {
        const attempts = new Map<string, number>();
        await withFsMethod(
          "unlink",
          (unlink) => async (file) => {
            const attempt = (attempts.get(String(file)) ?? 0) + 1;
            attempts.set(String(file), attempt);
            if (attempt <= refusals) throw systemError(code);
            await unlink(file);
          },
          () =>
            createOutputProbe()({ directory, rootPath: directory, randomBytes }),
        );
        assert.equal(attempts.size, 2);
        for (const count of attempts.values()) {
          assert.ok(code === "ENOENT" ? count === 1 : count > 2 && count < 10);
        }
        assert.equal((await readdir(directory)).length, left);
      });
    });
  }
});

test("publishAudio stops with the reason of an aborted signal", async () => {
  await withWorkspace(async (paths) => {
    const output = await paths.resolveOutput("sound.wav");
    const reason = new Error("cancelled by the client");
    await assert.rejects(
      publishAudio({
        output,
        audio: inspectAudio(makeWav({ frames: 4 })),
        signal: AbortSignal.abort(reason),
      }),
      (error) => error === reason,
    );
    assert.deepEqual(await readdir(output.parentPath), []);
  });
});
