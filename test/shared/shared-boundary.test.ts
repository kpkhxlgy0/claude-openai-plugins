import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const PLUGIN_DIRECTORY = /\/(?:gpt-image|gpt-audio)\//;

// Matches the specifier of `import … from "x"`, `export … from "x"`,
// `import "x"` and `import("x")`, on one line or several.
const MODULE_SPECIFIER = /\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g;

function pluginImports(source: string): string[] {
  return [...source.matchAll(MODULE_SPECIFIER)]
    .map(([, specifier = ""]) => specifier)
    .filter((specifier) => PLUGIN_DIRECTORY.test(specifier));
}

test("the boundary check flags every quoted form of import from a plugin directory", () => {
  const flagged: [source: string, specifier: string][] = [
    ['import { a } from "../gpt-image/errors.ts";', "../gpt-image/errors.ts"],
    ['import "../gpt-audio/index.ts";', "../gpt-audio/index.ts"],
    ['export { a } from "../gpt-audio/errors.ts";', "../gpt-audio/errors.ts"],
    ['const a = await import("../../gpt-image/server.ts");', "../../gpt-image/server.ts"],
    ['import {\n  a,\n  type B,\n} from "../../gpt-audio/files/b.ts";', "../../gpt-audio/files/b.ts"],
  ];
  for (const [source, specifier] of flagged) {
    assert.deepEqual(pluginImports(source), [specifier], source);
  }
});

test("the boundary check accepts Node modules and other shared files", () => {
  for (const source of [
    'import path from "node:path";',
    'import { a } from "./sibling.ts";',
    'import { AppError } from "../errors.ts";',
  ]) {
    assert.deepEqual(pluginImports(source), [], source);
  }
});

test("shared code never imports from a plugin directory", async () => {
  const files = (await readdir("src/shared", { recursive: true }))
    .map((file) => `src/shared/${file.replaceAll("\\", "/")}`)
    .filter((file) => file.endsWith(".ts"));
  assert.ok(files.length > 0, "src/shared contains no TypeScript files");
  for (const file of files) {
    const found = pluginImports(await readFile(file, "utf8"));
    assert.deepEqual(found, [], `${file} imports ${found.join(", ")}`);
  }
});
