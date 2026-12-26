const FORMAT_PCM = 1;
const FORMAT_EXTENSIBLE = 0xfffe;
const PCM_SUBFORMAT = Buffer.from("0100000000001000800000aa00389b71", "hex");

function chunk(id: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(id, 0, 4, "latin1");
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body, Buffer.alloc(body.length % 2)]);
}

function writeSample(
  data: Buffer,
  offset: number,
  value: number,
  bitsPerSample: number,
): void {
  // 8-bit WAV samples are unsigned with silence at 128; wider ones are signed.
  if (bitsPerSample === 8) data.writeUInt8(value + 128, offset);
  else data.writeIntLE(value, offset, bitsPerSample / 8);
}

/**
 * Builds a WAV file: 48 kHz, 16-bit, stereo PCM unless told otherwise.
 *
 * `amplitude` is the peak absolute sample value. Frames alternate between
 * -amplitude and +amplitude, starting negative, so 32768 is allowed at 16 bits
 * (its positive frames hold 32767). It defaults to the largest positive sample.
 * Format tag 0xFFFE writes the 40-byte extensible header with the PCM subformat.
 * A bit depth that is not a whole number of bytes gets silent data.
 */
export function makeWav(options: {
  sampleRateHz?: number;
  bitsPerSample?: number;
  channels?: number;
  frames: number;
  amplitude?: number;
  formatTag?: number;
  extraChunksBeforeData?: ReadonlyArray<{ id: string; body: Buffer }>;
}): Buffer {
  const {
    sampleRateHz = 48_000,
    bitsPerSample = 16,
    channels = 2,
    frames,
    formatTag = FORMAT_PCM,
    extraChunksBeforeData = [],
  } = options;
  const largestSample = 2 ** (bitsPerSample - 1) - 1;
  const amplitude = options.amplitude ?? largestSample;
  const blockAlign = (channels * bitsPerSample) / 8;

  const extensible = formatTag === FORMAT_EXTENSIBLE;
  const format = Buffer.alloc(extensible ? 40 : 16);
  format.writeUInt16LE(formatTag, 0);
  format.writeUInt16LE(channels, 2);
  format.writeUInt32LE(sampleRateHz, 4);
  format.writeUInt32LE(sampleRateHz * blockAlign, 8);
  format.writeUInt16LE(blockAlign, 12);
  format.writeUInt16LE(bitsPerSample, 14);
  if (extensible) {
    format.writeUInt16LE(22, 16);
    format.writeUInt16LE(bitsPerSample, 18);
    format.writeUInt32LE(channels === 1 ? 0x4 : 0x3, 20);
    PCM_SUBFORMAT.copy(format, 24);
  }

  const data = Buffer.alloc(frames * blockAlign);
  if (bitsPerSample % 8 === 0) {
    const bytesPerSample = bitsPerSample / 8;
    for (let index = 0; index < frames * channels; index += 1) {
      const negative = Math.floor(index / channels) % 2 === 0;
      const value = negative ? -amplitude : Math.min(amplitude, largestSample);
      writeSample(data, index * bytesPerSample, value, bitsPerSample);
    }
  }

  const body = Buffer.concat([
    Buffer.from("WAVE", "latin1"),
    chunk("fmt ", format),
    ...extraChunksBeforeData.map(({ id, body: extra }) => chunk(id, extra)),
    chunk("data", data),
  ]);
  const riffHeader = Buffer.alloc(8);
  riffHeader.write("RIFF", 0, 4, "latin1");
  riffHeader.writeUInt32LE(body.length, 4);
  return Buffer.concat([riffHeader, body]);
}
