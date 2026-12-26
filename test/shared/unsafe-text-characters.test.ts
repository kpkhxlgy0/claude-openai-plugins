import assert from "node:assert/strict";
import test from "node:test";
import { isUnsafeTextCharacter } from "../../src/shared/unsafe-text-characters.ts";

// Each group lists the code points just inside and just outside its range.
const RANGE_EDGES: readonly {
  readonly name: string;
  readonly edges: readonly (readonly [codePoint: number, unsafe: boolean])[];
}[] = [
  {
    name: "C0 control characters",
    edges: [
      [0x00, true],
      [0x1f, true],
      [0x20, false],
    ],
  },
  {
    name: "DEL and C1 control characters",
    edges: [
      [0x7e, false],
      [0x7f, true],
      [0x9f, true],
      [0xa0, false],
    ],
  },
  {
    name: "the Arabic letter mark",
    edges: [
      [0x061b, false],
      [0x061c, true],
      [0x061d, false],
    ],
  },
  {
    name: "the left-to-right and right-to-left marks",
    edges: [
      [0x200d, false],
      [0x200e, true],
      [0x200f, true],
      [0x2010, false],
    ],
  },
  {
    name: "line and paragraph separators, bidirectional embeddings and overrides",
    edges: [
      [0x2027, false],
      [0x2028, true],
      [0x2029, true],
      [0x202a, true],
      [0x202e, true],
      [0x202f, false],
    ],
  },
  {
    name: "bidirectional isolates",
    edges: [
      [0x2065, false],
      [0x2066, true],
      [0x2069, true],
      [0x206a, false],
    ],
  },
];

for (const { name, edges } of RANGE_EDGES) {
  test(`isUnsafeTextCharacter pins the edges of ${name}`, () => {
    assert.deepEqual(
      edges.map(([codePoint]) => [
        codePoint,
        isUnsafeTextCharacter(String.fromCodePoint(codePoint)),
      ]),
      edges,
    );
  });
}
