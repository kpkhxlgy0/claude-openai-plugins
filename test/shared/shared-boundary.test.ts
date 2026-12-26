import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const PLUGIN_DIRECTORY = /\/(?:gpt-image|gpt-audio)\//;

// Matches the specifier of `import … from "x"`, `export … from "x"`,
// `import "x"` and `import("x")`, on one line or several.
const MODULE_SPECIFIER = /\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g;

test("shared code never imports from a plugin directory", async () => {
  const files = (await readdir("src/shared", { recursive: true }))
    .map((file) => `src/shared/${file.replaceAll("\\", "/")}`)
    .filter((file) => file.endsWith(".ts"));
  assert.ok(files.length > 0, "src/shared contains no TypeScript files");
  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const [, specifier = ""] of source.matchAll(MODULE_SPECIFIER)) {
      assert.doesNotMatch(specifier, PLUGIN_DIRECTORY, `${file} imports ${specifier}`);
    }
  }
});
