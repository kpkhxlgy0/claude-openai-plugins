import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

async function json(path: string) {
  return JSON.parse(await readFile(path, "utf8"));
}

function git(args: string[]): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

test("root marketplace lists gpt-image from its plugin directory", async () => {
  const marketplace = await json(".claude-plugin/marketplace.json");
  assert.equal(marketplace.name, "kpk-plugins");
  assert.deepEqual(
    marketplace.plugins.map((p: { name: string; source: string }) => ({
      name: p.name,
      source: p.source,
    })),
    [{ name: "gpt-image", source: "./plugins/gpt-image" }],
  );
});

test("package scripts and engines match the scaffold contract", async () => {
  const pkg = await json("package.json");
  assert.equal(pkg.name, "claude-openai-gpt-image");
  assert.equal(pkg.version, "0.3.0");
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, "module");
  assert.equal(pkg.engines.node, ">=20");
  assert.deepEqual(pkg.scripts, {
    typecheck: "tsc --noEmit",
    test: "tsx --test test/shared/*.test.ts test/gpt-image/*.test.ts test/gpt-image/dist/*.test.ts",
    build: "node scripts/build.mjs",
    "test:dist": "tsx --test test/gpt-image/dist/*.test.ts",
    "test:host": "tsx --test test/gpt-image/host/*.smoke.ts",
    validate: "node scripts/validate-package.mjs",
  });
});

test("npm test covers every test file without recursive shell globs", async () => {
  const pkg = await json("package.json");
  const patterns: string[] = pkg.scripts.test.split(" ").slice(2);
  for (const script of ["test", "test:dist", "test:host"]) {
    assert.doesNotMatch(pkg.scripts[script], /\*\*/);
  }
  const coveredDirectories = new Set(
    patterns.map((pattern) => path.posix.dirname(pattern)),
  );
  const testFiles = (await readdir("test", { recursive: true }))
    .map((file) => `test/${file.replaceAll("\\", "/")}`)
    .filter((file) => file.endsWith(".test.ts"));
  assert.ok(testFiles.length > 0);
  for (const file of testFiles) {
    assert.ok(
      coveredDirectories.has(path.posix.dirname(file)),
      `npm test does not cover ${file}`,
    );
  }
});

test("release version is synchronized across source and package metadata", async () => {
  const [pkg, lock, plugin, marketplace, entrypoint] = await Promise.all([
    json("package.json"),
    json("package-lock.json"),
    json("plugins/gpt-image/.claude-plugin/plugin.json"),
    json(".claude-plugin/marketplace.json"),
    readFile("src/gpt-image/index.ts", "utf8"),
  ]);

  assert.equal(pkg.version, "0.3.0");
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  assert.equal(plugin.version, pkg.version);
  assert.equal(marketplace.plugins[0].version, pkg.version);
  assert.match(entrypoint, /const SERVER_VERSION = "0\.3\.0";/);
});

test("production entry point delegates process tool-context wiring", async () => {
  const entrypoint = await readFile("src/gpt-image/index.ts", "utf8");

  assert.match(
    entrypoint,
    /import \{ createProcessToolContext \} from "\.\/process-context\.ts";/,
  );
  assert.match(entrypoint, /const context = createProcessToolContext\(\{/);
  assert.doesNotMatch(entrypoint, /processPaidCallGate|paidCallGate\s*:/);
});

test("marketplace owner is KPK and plugin version matches package", async () => {
  const marketplace = await json(".claude-plugin/marketplace.json");
  const plugin = await json("plugins/gpt-image/.claude-plugin/plugin.json");
  const pkg = await json("package.json");
  assert.equal(marketplace.owner.name, "KPK");
  assert.equal(marketplace.plugins[0].version, pkg.version);
  assert.equal(plugin.version, pkg.version);
  assert.equal(marketplace.plugins[0].author.name, "KPK");
});

test("required scaffold files exist", async () => {
  for (const path of [
    ".gitignore",
    "tsconfig.json",
    "scripts/build.mjs",
    "scripts/git-index.mjs",
    "scripts/git-index.d.mts",
    "scripts/validate-package.mjs",
    "src/gpt-image/index.ts",
    "plugins/gpt-image/dist/server.mjs",
  ]) {
    await access(path);
  }
});

test("plugins/gpt-image/dist/server.mjs is not gitignored and is tracked for marketplace installs", () => {
  let ignored = false;
  try {
    git(["check-ignore", "-q", "plugins/gpt-image/dist/server.mjs"]);
    ignored = true;
  } catch {
    ignored = false;
  }
  assert.equal(
    ignored,
    false,
    "plugins/gpt-image/dist/server.mjs must not be ignored so marketplace checkouts ship the bundled server",
  );

  const tracked = git(["ls-files", "--", "plugins/gpt-image/dist/server.mjs"]);
  assert.equal(
    tracked.replaceAll("\\", "/"),
    "plugins/gpt-image/dist/server.mjs",
    "plugins/gpt-image/dist/server.mjs must be tracked so Git marketplace installs include the runtime entry point",
  );
});

test(".gitignore ignores plugin dist contents but allows each dist/server.mjs", async () => {
  const ignore = await readFile(".gitignore", "utf8");
  const lines = ignore.split(/\r?\n/).map((line) => line.trim());
  assert.ok(
    lines.includes("plugins/*/dist/*"),
    ".gitignore must ignore other plugin dist contents",
  );
  assert.ok(
    lines.includes("!plugins/*/dist/server.mjs"),
    ".gitignore must explicitly un-ignore each plugin's dist/server.mjs",
  );
  for (const unanchored of ["dist/", "dist/*", "**/dist/*"]) {
    assert.equal(
      lines.includes(unanchored),
      false,
      `.gitignore must limit dist rules to plugins/, not ${unanchored}`,
    );
  }
});

test("new tests under a test dist directory are not gitignored", () => {
  assert.notEqual(
    spawnSync(
      "git",
      ["check-ignore", "-q", "test/gpt-image/dist/new-case.test.ts"],
      { cwd: projectRoot },
    ).status,
    0,
  );
});
