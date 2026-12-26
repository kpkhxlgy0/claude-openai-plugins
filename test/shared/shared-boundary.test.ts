import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { PLUGINS } from "../../scripts/plugins.mjs";

const PLUGIN_DIRECTORY = /\/(?:gpt-image|gpt-audio)\//;

// Matches the specifier of `import … from "x"`, `export … from "x"`,
// `import "x"` and `import("x")`, on one line or several.
const MODULE_SPECIFIER = /\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g;

function moduleSpecifiers(source: string): string[] {
  return [...source.matchAll(MODULE_SPECIFIER)].map(
    ([, specifier = ""]) => specifier,
  );
}

function pluginImports(source: string): string[] {
  return moduleSpecifiers(source).filter((specifier) =>
    PLUGIN_DIRECTORY.test(specifier),
  );
}

// The project-relative path a relative specifier in `file` points to, or
// undefined for a package or a Node module.
function resolveRelativeImport(
  file: string,
  specifier: string,
): string | undefined {
  return /^\.\.?(?:\/|$)/.test(specifier)
    ? path.posix.join(path.posix.dirname(file), specifier)
    : undefined;
}

function relativeImportTargets(file: string, source: string): string[] {
  return moduleSpecifiers(source)
    .map((specifier) => resolveRelativeImport(file, specifier))
    .filter((target) => target !== undefined);
}

function isInside(target: string, directory: string): boolean {
  return target === directory || target.startsWith(`${directory}/`);
}

function importsOutside(
  file: string,
  source: string,
  directory: string,
): string[] {
  return relativeImportTargets(file, source).filter(
    (target) => !isInside(target, directory),
  );
}

function importsInto(
  file: string,
  source: string,
  directories: readonly string[],
): string[] {
  return relativeImportTargets(file, source).filter((target) =>
    directories.some((directory) => isInside(target, directory)),
  );
}

async function typeScriptFiles(directory: string): Promise<string[]> {
  const files = (await readdir(directory, { recursive: true }))
    .map((file) => `${directory}/${file.replaceAll("\\", "/")}`)
    .filter((file) => file.endsWith(".ts"));
  assert.ok(files.length > 0, `${directory} contains no TypeScript files`);
  return files;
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

test("relative imports resolve from the importing file", () => {
  const resolved: [file: string, specifier: string, target: string | undefined][] = [
    ["src/shared/files/a.ts", "./b.ts", "src/shared/files/b.ts"],
    ["src/shared/files/a.ts", "../errors.ts", "src/shared/errors.ts"],
    ["src/shared/files/a.ts", "../../gpt-image/errors.ts", "src/gpt-image/errors.ts"],
    ["src/shared/a.ts", "..", "src"],
    ["src/shared/a.ts", "node:path", undefined],
    ["src/shared/a.ts", "zod", undefined],
  ];
  for (const [file, specifier, target] of resolved) {
    assert.equal(resolveRelativeImport(file, specifier), target, specifier);
  }
});

test("the resolved-path checks flag imports that cross a boundary", () => {
  assert.deepEqual(
    importsOutside(
      "src/shared/files/a.ts",
      [
        'import path from "node:path";',
        'import { AppError } from "../errors.ts";',
        'import { a } from "../../other/a.ts";',
        'export { b } from "../../shared-extra/b.ts";',
        'const c = await import("../../../scripts/plugins.mjs");',
      ].join("\n"),
      "src/shared",
    ),
    ["src/other/a.ts", "src/shared-extra/b.ts", "scripts/plugins.mjs"],
  );

  assert.deepEqual(
    importsInto(
      "src/gpt-audio/files/a.ts",
      [
        'import { z } from "zod";',
        'import { AppError } from "../errors.ts";',
        'import { b } from "../../shared/errors.ts";',
        'import { c } from "../../gpt-image-tools/c.ts";',
        'import {\n  d,\n} from "../../gpt-image/errors.ts";',
        'import "../../gpt-image/index.ts";',
      ].join("\n"),
      ["src/gpt-image"],
    ),
    ["src/gpt-image/errors.ts", "src/gpt-image/index.ts"],
  );
});

test("shared code's relative imports stay inside src/shared", async () => {
  for (const file of await typeScriptFiles("src/shared")) {
    const found = importsOutside(file, await readFile(file, "utf8"), "src/shared");
    assert.deepEqual(found, [], `${file} imports ${found.join(", ")}`);
  }
});

test("plugins never import each other's sources", async () => {
  // src/gpt-audio is named here until the plugin has its entry in PLUGINS.
  const sourceRoots = [
    ...new Set([...PLUGINS.map(({ sourceRoot }) => sourceRoot), "src/gpt-audio"]),
  ];
  for (const sourceRoot of sourceRoots.filter((root) => existsSync(root))) {
    const otherRoots = sourceRoots.filter((root) => root !== sourceRoot);
    for (const file of await typeScriptFiles(sourceRoot)) {
      const found = importsInto(file, await readFile(file, "utf8"), otherRoots);
      assert.deepEqual(found, [], `${file} imports ${found.join(", ")}`);
    }
  }
});
