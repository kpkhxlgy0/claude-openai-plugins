import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AppError,
  ERROR_MESSAGES,
  type ErrorCode,
} from "../../src/gpt-audio/errors.ts";
import {
  assertWavOutput,
  createAudioPublisher,
  inspectAudio,
  makeDefaultOutputPath,
  publishAudio,
} from "../../src/gpt-audio/files/audio-output.ts";
import { resolvePublicationOperations } from "../../src/shared/files/atomic-publish.ts";
import { WorkspacePaths } from "../../src/shared/files/workspace-paths.ts";
import { WorkspaceRootRegistry } from "../../src/shared/files/workspace-roots.ts";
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
