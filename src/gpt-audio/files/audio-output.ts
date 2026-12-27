import { createHash, randomBytes as secureRandomBytes } from "node:crypto";
import { open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  assertOutputExtension,
  publishBytes,
  resolvePublicationOperations,
  type PublishedFile,
} from "../../shared/files/atomic-publish.ts";
import type { ResolvedOutputPath } from "../../shared/files/workspace-paths.ts";
import {
  isPathInsideRoot,
  isSamePath,
} from "../../shared/files/workspace-roots.ts";
import { measurePeakDbfs, parseWav, type WavInfo } from "../audio/wav.ts";
import { AppError } from "../errors.ts";
import { DEFAULT_RELATIVE_OUTPUT_DIR } from "../limits.ts";

const TEMP_PREFIX = ".gpt-audio-";
const RANDOM_SUFFIX_BYTES = 4;

/** The one sentence for everything that is wrong with the input of a tool. */
export const INVALID_INPUT_MESSAGE = "Audio tool input is invalid";

/** For a place where the probe fails, or does not get an answer in time. */
export const UNUSABLE_OUTPUT_MESSAGE =
  "The output location is not writable or its file system does not support hard links";

// Windows counts UTF-16 code units, and no system accepts more of them. The other
// systems count bytes, which a name can have more of.
const MAX_NAME_LENGTH = 255;
const FORBIDDEN_ON_WINDOWS = /[<>"|?*\u0000-\u001f]|[. ]$/;

const PROBE_NAME_BYTES = 12;
const PROBE_ATTEMPTS = 3;
const PROBE_REMOVE_ATTEMPTS = 4;
const PROBE_REMOVE_RETRY_DELAY_MS = 50;

export interface InspectedAudio {
  readonly bytes: Buffer;
  readonly info: WavInfo;
  readonly sha256: string;
  /** Null when the samples are not 16-bit. */
  readonly peakDbfs: number | null;
}

export type AudioPublisher = (options: {
  output: ResolvedOutputPath;
  audio: InspectedAudio;
  signal?: AbortSignal;
}) => Promise<PublishedFile<InspectedAudio>>;

/** Rejects unless a file can be published in the directory. Leaves nothing there. */
export type OutputProbe = (options: {
  /** An existing directory, by its real path. */
  readonly directory: string;
  readonly rootPath: string;
  readonly randomBytes: (size: number) => Buffer;
}) => Promise<void>;

export function makeDefaultOutputPath(
  now: Date = new Date(),
  randomBytes: (size: number) => Buffer = secureRandomBytes,
): string {
  // 2026-12-27T03:15:02.999Z becomes 20261227-031502.
  const timestamp = now
    .toISOString()
    .slice(0, 19)
    .replace(/[-:]/g, "")
    .replace("T", "-");
  const suffix = randomBytes(RANDOM_SUFFIX_BYTES).toString("hex");
  return `${DEFAULT_RELATIVE_OUTPUT_DIR}/${timestamp}-${suffix}.wav`;
}

export function assertWavOutput(output: ResolvedOutputPath): void {
  assertOutputExtension(
    output,
    [".wav"],
    "Output filename extension must be .wav",
  );
}

/**
 * Refuses names that the system cannot create. To lstat, they look like names that
 * are free, so without this only publishing would fail: after the generation has
 * been paid for.
 */
export function assertCreatablePath(
  output: ResolvedOutputPath,
  platform: NodeJS.Platform = process.platform,
): void {
  for (const name of output.relativePath.split("/")) {
    if (
      name.length > MAX_NAME_LENGTH ||
      (platform === "win32"
        ? FORBIDDEN_ON_WINDOWS.test(name)
        : Buffer.byteLength(name, "utf8") > MAX_NAME_LENGTH)
    ) {
      throw new AppError("INVALID_INPUT", INVALID_INPUT_MESSAGE);
    }
  }
}

/** Throws INVALID_AUDIO unless the bytes are a supported WAV file. */
export function inspectAudio(bytes: Buffer): InspectedAudio {
  const info = parseWav(bytes);
  const peakDbfs = measurePeakDbfs(bytes, info);
  return {
    bytes,
    info,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    // A peak just below full scale is rounded to -0.
    peakDbfs: Object.is(peakDbfs, -0) ? 0 : peakDbfs,
  };
}

type PublicationOverrides = Parameters<typeof resolvePublicationOperations>[0];

/** The overrides are a seam for tests; the plugin publishes with publishAudio. */
export function createAudioPublisher(
  overrides?: PublicationOverrides,
): AudioPublisher {
  const operations = resolvePublicationOperations(overrides);
  return ({ output, audio, signal }) =>
    publishBytes(
      {
        output,
        bytes: audio.bytes,
        tempPrefix: TEMP_PREFIX,
        // The audio was inspected before; comparing keeps the time between
        // reading the temporary file and linking it into place short.
        validateStored(stored) {
          if (!stored.equals(audio.bytes)) {
            throw new AppError(
              "INTERNAL_ERROR",
              "Stored audio does not match the downloaded bytes",
            );
          }
          return audio;
        },
        ...(signal === undefined ? {} : { signal }),
      },
      operations,
    );
}

export const publishAudio: AudioPublisher = createAudioPublisher();

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

/** Gives up in the end: an empty file that stays is no reason to refuse a call. */
async function removeProbeFile(file: string): Promise<void> {
  for (let attempt = 1; attempt <= PROBE_REMOVE_ATTEMPTS; attempt += 1) {
    try {
      await unlink(file);
      return;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return;
      // On Windows, a virus scanner may hold on to a new file for a moment.
      if (attempt < PROBE_REMOVE_ATTEMPTS) {
        await delay(PROBE_REMOVE_RETRY_DELAY_MS * attempt);
      }
    }
  }
}

/**
 * Tries out what publishing does: it creates a file and links a second name to it,
 * in the same way as a publisher with the same overrides.
 */
export function createOutputProbe(
  overrides?: PublicationOverrides,
): OutputProbe {
  const { createPublicationLink } = resolvePublicationOperations(overrides);

  /** False if one of the names is taken. */
  const tryNames = async (
    file: string,
    linked: string,
    rootPath: string,
  ): Promise<boolean> => {
    // Never a name that is taken: that file belongs to somebody else.
    const own: string[] = [];
    const claim = async (
      name: string,
      create: () => Promise<void>,
    ): Promise<void> => {
      own.push(name);
      try {
        await create();
      } catch (error) {
        if (hasCode(error, "EEXIST")) own.pop();
        throw error;
      }
    };
    try {
      await claim(file, async () => {
        await (await open(file, "wx", 0o600)).close();
      });
      const actual = await realpath(file);
      if (!isSamePath(actual, file) || !isPathInsideRoot(rootPath, actual)) {
        throw new Error("The directory leads elsewhere");
      }
      await claim(linked, () => createPublicationLink(file, linked));
      return true;
    } catch (error) {
      if (hasCode(error, "EEXIST")) return false;
      throw error;
    } finally {
      for (const name of own) await removeProbeFile(name);
    }
  };

  return async ({ directory, rootPath, randomBytes }) => {
    const newName = (): string =>
      path.join(
        directory,
        `${TEMP_PREFIX}${randomBytes(PROBE_NAME_BYTES).toString("hex")}.tmp`,
      );
    for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt += 1) {
      const [file, linked] = [newName(), newName()];
      try {
        if (await tryNames(file, linked, rootPath)) return;
      } catch {
        // Whatever it was, publishing would fail in the same way.
        break;
      }
    }
    throw new AppError("CONFIG_INVALID", UNUSABLE_OUTPUT_MESSAGE);
  };
}

export const probeOutput: OutputProbe = createOutputProbe();
