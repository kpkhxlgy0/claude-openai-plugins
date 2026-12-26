import assert from "node:assert/strict";
import test from "node:test";
import { formatUntrustedInlineData } from "../../src/shared/untrusted-text.ts";

const LONG_TEXT = "a".repeat(100_000);

const CASES: readonly {
  readonly name: string;
  readonly value: string;
  readonly expected: string;
}[] = [
  {
    name: "wraps plain text without changing it",
    value: "outputs/red fox (1).png",
    expected: "` outputs/red fox (1).png `",
  },
  {
    name: "keeps non-ASCII text, including characters outside the BMP",
    value: "outputs/\u72d0\u72f8 \u{1f98a}.png",
    expected: "` outputs/\u72d0\u72f8 \u{1f98a}.png `",
  },
  {
    name: "wraps an empty string",
    value: "",
    expected: "`  `",
  },
  {
    name: "keeps backslashes as they are",
    value: "outputs\\fox.png",
    expected: "` outputs\\fox.png `",
  },
  {
    name: "escapes line breaks and tabs",
    value: "one\ntwo\tthree\r\n",
    expected: "` one\\u000atwo\\u0009three\\u000d\\u000a `",
  },
  {
    name: "escapes the bell character",
    value: "ring\u0007",
    expected: "` ring\\u0007 `",
  },
  {
    name: "escapes NUL, ESC, DEL and C1 control characters",
    value: "\u0000\u001b[31m\u001f\u007f\u0085\u009f",
    expected: "` \\u0000\\u001b[31m\\u001f\\u007f\\u0085\\u009f `",
  },
  {
    name: "escapes Unicode line and paragraph separators",
    value: "a\u2028b\u2029c",
    expected: "` a\\u2028b\\u2029c `",
  },
  {
    name: "escapes bidirectional control characters",
    value: "\u061c\u200e\u200f\u202a\u202b\u202e\u2066\u2067\u2069",
    expected:
      "` \\u061c\\u200e\\u200f\\u202a\\u202b\\u202e\\u2066\\u2067\\u2069 `",
  },
  {
    name: "keeps the characters next to the escaped ranges",
    value: " ~\u00a0\u200d\u202f\u2065\u206a",
    expected: "`  ~\u00a0\u200d\u202f\u2065\u206a `",
  },
  {
    name: "uses a longer delimiter than a single backtick in the text",
    value: "a`b",
    expected: "`` a`b ``",
  },
  {
    name: "uses a longer delimiter than the longest run of backticks",
    value: "`a```b``",
    expected: "```` `a```b`` ````",
  },
  {
    name: "does not shorten very long text",
    value: `${LONG_TEXT}\n`,
    expected: `\` ${LONG_TEXT}\\u000a \``,
  },
];

for (const { name, value, expected } of CASES) {
  test(`formatUntrustedInlineData ${name}`, () => {
    assert.equal(formatUntrustedInlineData(value), expected);
  });
}
