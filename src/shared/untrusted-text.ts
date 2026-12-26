function isUnsafeResultTextCharacter(character: string): boolean {
  const codePoint = character.codePointAt(0)!;
  return (
    codePoint <= 0x1f ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x061c ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

export function formatUntrustedInlineData(value: string): string {
  let escaped = "";
  for (const character of value) {
    if (isUnsafeResultTextCharacter(character)) {
      const codePoint = character.codePointAt(0)!;
      escaped += `\\u${codePoint.toString(16).padStart(4, "0")}`;
    } else {
      escaped += character;
    }
  }

  let longestBacktickRun = 0;
  let currentBacktickRun = 0;
  for (const character of escaped) {
    if (character === "`") {
      currentBacktickRun += 1;
      longestBacktickRun = Math.max(longestBacktickRun, currentBacktickRun);
    } else {
      currentBacktickRun = 0;
    }
  }
  const delimiter = "`".repeat(longestBacktickRun + 1);
  return `${delimiter} ${escaped} ${delimiter}`;
}
