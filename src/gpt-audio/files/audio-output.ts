import { createHash, randomBytes as secureRandomBytes } from "node:crypto";
import {
  assertOutputExtension,
  publishBytes,
  resolvePublicationOperations,
  type PublishedFile,
} from "../../shared/files/atomic-publish.ts";
import type { ResolvedOutputPath } from "../../shared/files/workspace-paths.ts";
import { measurePeakDbfs, parseWav, type WavInfo } from "../audio/wav.ts";
import { AppError } from "../errors.ts";
import { DEFAULT_RELATIVE_OUTPUT_DIR } from "../limits.ts";

const TEMP_PREFIX = ".gpt-audio-";
const RANDOM_SUFFIX_BYTES = 4;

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

/** The overrides are a seam for tests; the plugin publishes with publishAudio. */
export function createAudioPublisher(
  overrides?: Parameters<typeof resolvePublicationOperations>[0],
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
