import { audioError } from "../errors.ts";

const RIFF_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;
const FMT_MIN_BYTES = 16;
const FMT_EXTENSIBLE_MIN_BYTES = 40;
const FORMAT_PCM = 1;
const FORMAT_EXTENSIBLE = 0xfffe;
const SUBFORMAT_OFFSET = 24;
const PCM_SUBFORMAT = Buffer.from("0100000000001000800000aa00389b71", "hex");
const MIN_SAMPLE_RATE_HZ = 8_000;
const MAX_SAMPLE_RATE_HZ = 192_000;
const FULL_SCALE_16_BIT = 32_768;
const SILENCE_DBFS = -120;

export interface WavInfo {
  sampleRateHz: number;
  bitsPerSample: 8 | 16 | 24 | 32;
  channels: 1 | 2;
  frames: number;
  durationSeconds: number;
  dataOffset: number;
  dataBytes: number;
}

type WavFormat = Pick<WavInfo, "sampleRateHz" | "bitsPerSample" | "channels"> & {
  blockAlign: number;
};

function isSupportedChannelCount(value: number): value is WavInfo["channels"] {
  return value === 1 || value === 2;
}

function isSupportedBitDepth(value: number): value is WavInfo["bitsPerSample"] {
  return value === 8 || value === 16 || value === 24 || value === 32;
}

// latin1 keeps every byte distinct; "ascii" would drop the high bit.
function readTag(bytes: Buffer, offset: number): string {
  return bytes.toString("latin1", offset, offset + 4);
}

function isPcm(fmt: Buffer): boolean {
  const formatTag = fmt.readUInt16LE(0);
  if (formatTag === FORMAT_PCM) return true;
  return (
    formatTag === FORMAT_EXTENSIBLE &&
    fmt.length >= FMT_EXTENSIBLE_MIN_BYTES &&
    fmt
      .subarray(SUBFORMAT_OFFSET, SUBFORMAT_OFFSET + PCM_SUBFORMAT.length)
      .equals(PCM_SUBFORMAT)
  );
}

function parseFormat(fmt: Buffer): WavFormat {
  if (fmt.length < FMT_MIN_BYTES || !isPcm(fmt)) {
    throw audioError("INVALID_AUDIO");
  }
  const channels = fmt.readUInt16LE(2);
  const sampleRateHz = fmt.readUInt32LE(4);
  const blockAlign = fmt.readUInt16LE(12);
  const bitsPerSample = fmt.readUInt16LE(14);
  if (
    !isSupportedChannelCount(channels) ||
    !isSupportedBitDepth(bitsPerSample) ||
    sampleRateHz < MIN_SAMPLE_RATE_HZ ||
    sampleRateHz > MAX_SAMPLE_RATE_HZ ||
    blockAlign !== (channels * bitsPerSample) / 8
  ) {
    throw audioError("INVALID_AUDIO");
  }
  return { sampleRateHz, bitsPerSample, channels, blockAlign };
}

/**
 * Reads the header of an untrusted file. Every length in it is checked against
 * the bytes that are really there before it is used, and none sizes an
 * allocation. The RIFF size is not used, and reading stops at the data chunk.
 */
export function parseWav(bytes: Buffer): WavInfo {
  if (
    bytes.length < RIFF_HEADER_BYTES ||
    readTag(bytes, 0) !== "RIFF" ||
    readTag(bytes, 8) !== "WAVE"
  ) {
    throw audioError("INVALID_AUDIO");
  }

  let format: WavFormat | undefined;
  let offset = RIFF_HEADER_BYTES;
  while (bytes.length - offset >= CHUNK_HEADER_BYTES) {
    const id = readTag(bytes, offset);
    const size = bytes.readUInt32LE(offset + 4);
    const bodyOffset = offset + CHUNK_HEADER_BYTES;
    if (size > bytes.length - bodyOffset) throw audioError("INVALID_AUDIO");

    if (id === "data") {
      if (format === undefined || size === 0 || size % format.blockAlign !== 0) {
        throw audioError("INVALID_AUDIO");
      }
      const { blockAlign, ...described } = format;
      const frames = size / blockAlign;
      return {
        ...described,
        frames,
        durationSeconds: frames / format.sampleRateHz,
        dataOffset: bodyOffset,
        dataBytes: size,
      };
    }

    if (id === "fmt ") {
      if (format !== undefined) throw audioError("INVALID_AUDIO");
      format = parseFormat(bytes.subarray(bodyOffset, bodyOffset + size));
    }
    // An odd-length body is followed by a padding byte, which may be missing at
    // the end of the file; the loop condition covers that.
    offset = bodyOffset + size + (size % 2);
  }
  throw audioError("INVALID_AUDIO");
}

/**
 * Peak level in dBFS, rounded to one decimal place, or null when the samples are
 * not 16-bit. Digital silence is reported as -120. `info` must come from
 * parseWav for the same bytes.
 */
export function measurePeakDbfs(bytes: Buffer, info: WavInfo): number | null {
  if (info.bitsPerSample !== 16) return null;
  const end = info.dataOffset + info.dataBytes;
  let peak = 0;
  for (let offset = info.dataOffset; offset < end; offset += 2) {
    peak = Math.max(peak, Math.abs(bytes.readInt16LE(offset)));
  }
  if (peak === 0) return SILENCE_DBFS;
  return Math.round(20 * Math.log10(peak / FULL_SCALE_16_BIT) * 10) / 10;
}
