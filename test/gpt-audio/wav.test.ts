import assert from "node:assert/strict";
import test from "node:test";
import { measurePeakDbfs, parseWav } from "../../src/gpt-audio/audio/wav.ts";
import { AppError, ERROR_MESSAGES } from "../../src/gpt-audio/errors.ts";
import { makeWav } from "./helpers/wav-fixtures.ts";

// Offsets in a makeWav file without extra chunks.
const RIFF_SIZE = 4;
const FMT_CHUNK = 12;
const FMT_SIZE = 16;
const FMT_BODY = 20;
const DATA_CHUNK = 36;
const DATA_SIZE = 40;
const DATA_BODY = 44;
const EXTENSIBLE_SUBFORMAT = FMT_BODY + 24;

function isInvalidAudio(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.code === "INVALID_AUDIO" &&
    error.message === `INVALID_AUDIO: ${ERROR_MESSAGES.INVALID_AUDIO}` &&
    error.cause === undefined
  );
}

function assertRejected(bytes: Buffer, label?: string): void {
  assert.throws(() => parseWav(bytes), isInvalidAudio, label);
}

function patched(bytes: Buffer, patch: (copy: Buffer) => void): Buffer {
  const copy = Buffer.from(bytes);
  patch(copy);
  return copy;
}

function peakOf(bytes: Buffer): number | null {
  return measurePeakDbfs(bytes, parseWav(bytes));
}

test("parseWav describes a 48 kHz 16-bit stereo file", () => {
  assert.deepEqual(parseWav(makeWav({ frames: 48_000 })), {
    sampleRateHz: 48_000,
    bitsPerSample: 16,
    channels: 2,
    frames: 48_000,
    durationSeconds: 1,
    dataOffset: 44,
    dataBytes: 192_000,
  });
});

test("parseWav accepts every supported depth, channel count and rate limit", () => {
  for (const bitsPerSample of [8, 16, 24, 32]) {
    for (const channels of [1, 2]) {
      for (const sampleRateHz of [8_000, 192_000]) {
        const bytes = makeWav({ sampleRateHz, bitsPerSample, channels, frames: 3 });
        const info = parseWav(bytes);
        assert.equal(info.bitsPerSample, bitsPerSample);
        assert.equal(info.channels, channels);
        assert.equal(info.sampleRateHz, sampleRateHz);
        assert.equal(info.frames, 3);
        assert.equal(info.durationSeconds, 3 / sampleRateHz);
      }
    }
  }
});

test("parseWav skips an odd-length chunk and its padding byte", () => {
  const bytes = makeWav({
    frames: 10,
    extraChunksBeforeData: [{ id: "LIST", body: Buffer.from("INFOabc", "latin1") }],
  });
  const info = parseWav(bytes);
  assert.equal(info.dataOffset, DATA_BODY + 8 + 7 + 1);
  assert.equal(info.dataBytes, 40);
  assert.equal(info.frames, 10);
});

test("parseWav does not need the padding byte after odd-length data", () => {
  const padded = makeWav({ bitsPerSample: 8, channels: 1, frames: 3 });
  assert.equal(padded.length, DATA_BODY + 4);
  assert.equal(parseWav(padded).dataBytes, 3);
  assert.equal(parseWav(padded.subarray(0, DATA_BODY + 3)).dataBytes, 3);
});

test("parseWav ignores the RIFF size and anything after the data chunk", () => {
  const bytes = makeWav({ frames: 10 });
  const expected = parseWav(bytes);
  for (const size of [0, 0xffffffff]) {
    const changed = patched(bytes, (copy) => copy.writeUInt32LE(size, RIFF_SIZE));
    assert.deepEqual(parseWav(changed), expected);
  }
  assert.deepEqual(
    parseWav(Buffer.concat([bytes, Buffer.from("LIST\xff\xff", "latin1")])),
    expected,
  );
});

test("parseWav accepts an extensible header only with the PCM subformat", () => {
  const bytes = makeWav({ frames: 10, formatTag: 0xfffe });
  const info = parseWav(bytes);
  assert.equal(info.dataOffset, DATA_BODY + 24);
  assert.equal(info.frames, 10);
  assertRejected(
    patched(bytes, (copy) => copy.writeUInt16LE(3, EXTENSIBLE_SUBFORMAT)),
    "float subformat",
  );
  assertRejected(
    patched(bytes, (copy) => copy.writeUInt8(0x72, EXTENSIBLE_SUBFORMAT + 15)),
    "last GUID byte differs",
  );
  assertRejected(
    patched(makeWav({ frames: 10 }), (copy) => copy.writeUInt16LE(0xfffe, FMT_BODY)),
    "extensible tag in a 16-byte fmt chunk",
  );
});

test("parseWav rejects malformed and unsupported files", () => {
  const valid = makeWav({ frames: 10 });
  const fmtChunk = valid.subarray(FMT_CHUNK, DATA_CHUNK);
  const riffHeader = valid.subarray(0, FMT_CHUNK);
  const dataChunk = valid.subarray(DATA_CHUNK);
  const cases: ReadonlyArray<readonly [string, Buffer]> = [
    ["empty", Buffer.alloc(0)],
    ["RIFX", patched(valid, (copy) => copy.write("RIFX", 0, "latin1"))],
    ["RIFF with a high bit set", patched(valid, (copy) => copy.writeUInt8(0xd2, 0))],
    ["not WAVE", patched(valid, (copy) => copy.write("AVI ", 8, "latin1"))],
    ["no fmt chunk", Buffer.concat([riffHeader, dataChunk])],
    ["fmt chunk after data", Buffer.concat([riffHeader, dataChunk, fmtChunk])],
    ["two fmt chunks", Buffer.concat([riffHeader, fmtChunk, fmtChunk, dataChunk])],
    ["no data chunk", Buffer.concat([riffHeader, fmtChunk])],
    [
      "14-byte fmt chunk",
      Buffer.concat([
        riffHeader,
        patched(fmtChunk, (copy) =>
          copy.writeUInt32LE(14, FMT_SIZE - FMT_CHUNK),
        ).subarray(0, 8 + 14),
        dataChunk,
      ]),
    ],
    ["float format tag", makeWav({ frames: 10, formatTag: 3, bitsPerSample: 32 })],
    ["no channels", patched(valid, (copy) => copy.writeUInt16LE(0, FMT_BODY + 2))],
    ["3 channels", makeWav({ frames: 10, channels: 3 })],
    ["12-bit samples", makeWav({ frames: 10, bitsPerSample: 12 })],
    ["sample rate 0", makeWav({ frames: 10, sampleRateHz: 0 })],
    ["sample rate below 8000", makeWav({ frames: 10, sampleRateHz: 7_999 })],
    ["sample rate above 192000", makeWav({ frames: 10, sampleRateHz: 192_001 })],
    [
      "block align that does not match",
      patched(valid, (copy) => copy.writeUInt16LE(2, FMT_BODY + 12)),
    ],
    ["empty data", makeWav({ frames: 0 })],
    [
      "data that ends inside a frame",
      patched(valid, (copy) => copy.writeUInt32LE(38, DATA_SIZE)),
    ],
    [
      "data one byte longer than the file",
      patched(makeWav({ frames: 4, bitsPerSample: 8, channels: 1 }), (copy) =>
        copy.writeUInt32LE(5, DATA_SIZE),
      ),
    ],
    ["6-byte chunk header at the end", valid.subarray(0, DATA_CHUNK + 6)],
  ];
  for (const [label, bytes] of cases) assertRejected(bytes, label);
});

test("parseWav rejects a data size far beyond the file without acting on it", () => {
  const bytes = patched(makeWav({ frames: 14 }), (copy) =>
    copy.writeUInt32LE(0xfffffff0, DATA_SIZE),
  );
  assert.equal(bytes.length, 100);
  const started = performance.now();
  assertRejected(bytes);
  assert.ok(performance.now() - started < 1_000);
});

test("parseWav never fails with anything but INVALID_AUDIO", () => {
  const bytes = makeWav({
    frames: 4,
    formatTag: 0xfffe,
    extraChunksBeforeData: [{ id: "LIST", body: Buffer.from("abc", "latin1") }],
  });
  for (let length = 0; length < bytes.length; length += 1) {
    assertRejected(bytes.subarray(0, length), `first ${length} bytes`);
  }
  for (let offset = 0; offset < bytes.length; offset += 1) {
    for (const value of [0x00, 0x01, 0x7f, 0x80, 0xff]) {
      const changed = patched(bytes, (copy) => copy.writeUInt8(value, offset));
      try {
        const info = parseWav(changed);
        assert.ok(info.dataOffset + info.dataBytes <= changed.length);
      } catch (error) {
        assert.ok(isInvalidAudio(error), `byte ${offset} set to ${value}: ${error}`);
      }
    }
  }
});

test("measurePeakDbfs rounds the 16-bit peak to one decimal place", () => {
  // Full scale rounds to -0, which assert.equal tells apart from 0.
  assert.ok(peakOf(makeWav({ frames: 10, amplitude: 32_767 })) === 0);
  assert.equal(peakOf(makeWav({ frames: 10, amplitude: 27 })), -61.7);
  assert.equal(peakOf(makeWav({ frames: 10, amplitude: 1 })), -90.3);
  assert.equal(peakOf(makeWav({ frames: 10, amplitude: 0 })), -120);
});

test("measurePeakDbfs finds a single peak of either sign anywhere in the data", () => {
  const silent = makeWav({ frames: 4, amplitude: 0 });
  const lastSample = silent.length - 2;
  for (const offset of [DATA_BODY, DATA_BODY + 6, lastSample]) {
    for (const sample of [-16_384, 16_384]) {
      const bytes = patched(silent, (copy) => copy.writeInt16LE(sample, offset));
      assert.equal(peakOf(bytes), -6);
    }
    const lowest = patched(silent, (copy) => copy.writeInt16LE(-32_768, offset));
    assert.ok(peakOf(lowest) === 0);
  }
});

test("measurePeakDbfs reads only the data chunk", () => {
  const silent = makeWav({
    frames: 4,
    amplitude: 0,
    extraChunksBeforeData: [{ id: "LIST", body: Buffer.alloc(8, 0x7f) }],
  });
  assert.equal(peakOf(Buffer.concat([silent, Buffer.alloc(8, 0x7f)])), -120);
});

test("measurePeakDbfs measures 16-bit files only", () => {
  for (const bitsPerSample of [8, 24, 32]) {
    assert.equal(peakOf(makeWav({ frames: 10, bitsPerSample })), null);
  }
});
