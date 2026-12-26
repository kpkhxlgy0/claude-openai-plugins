import { isUnsafeTextCharacter } from "./unsafe-text-characters.ts";

/**
 * Format untrusted text as inline code for display in a tool result. Unsafe
 * characters (see `isUnsafeTextCharacter`) become `\uXXXX`.
 *
 * The output is not reversible: backslashes pass through unescaped, so text
 * that already contains `\u000a` looks like an escaped line feed. Characters
 * outside the unsafe set are not touched, including invisible ones such as
 * U+200B and U+FEFF. There is no length limit; the caller must bound the length.
 */
export function formatUntrustedInlineData(value: string): string {
  let escaped = "";
  for (const character of value) {
    if (isUnsafeTextCharacter(character)) {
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
