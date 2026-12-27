import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

interface BundledPackage {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  /** The texts of its licence files, and of a NOTICE file if it has one. */
  readonly texts: readonly string[];
}

/** The codec that @jsquash/webp ships has a licence of its own. */
const CODEC_HEADING = "## libwebp codec bundled by @jsquash/webp — BSD 3-Clause";
const CODEC_LICENSE = "node_modules/@jsquash/webp/codec/LICENSE.codec.md";

/** Line endings and white space at the end of a line do not count. */
function normalize(text: string): string {
  return text.replace(/[^\S\n]+$/gm, "").trim();
}

async function readPackage(directory: string): Promise<BundledPackage> {
  const { version, license } = JSON.parse(
    await readFile(path.join(directory, "package.json"), "utf8"),
  );
  const files = (await readdir(directory)).filter((file) =>
    /^(?:licen[cs]e|copying|notice)/i.test(file),
  );
  assert.ok(files.length > 0, `${directory} has no licence file`);
  return {
    name: directory.replace(/^.*node_modules\//, ""),
    version,
    license,
    texts: await Promise.all(
      files.map((file) => readFile(path.join(directory, file), "utf8")),
    ),
  };
}

async function readBundle(): Promise<string> {
  return readFile("plugins/gpt-image/dist/server.mjs", "utf8");
}

/** The packages whose code is in the bundle, by the path comments of esbuild. */
async function readBundledPackages(): Promise<BundledPackage[]> {
  const directories = new Set(
    // Greedy, so that a package inside of another one counts as itself.
    [
      ...(await readBundle()).matchAll(
        /^\/\/ ((?:.*\/)?node_modules\/(?:@[^/\n]+\/)?[^/\n]+)\//gm,
      ),
    ].map(([, directory = ""]) => directory),
  );
  return Promise.all([...directories].map(readPackage));
}

async function readNotices(): Promise<string> {
  return normalize(
    await readFile("plugins/gpt-image/THIRD_PARTY_NOTICES.md", "utf8"),
  );
}

test("the third-party notices list exactly the packages in the bundle", async () => {
  const packages = await readBundledPackages();
  const notices = await readNotices();
  const headings = notices.match(/^## .*$/gm) ?? [];
  const rows = notices.match(/^\| `.*$/gm) ?? [];
  assert.deepEqual(
    headings.sort(),
    [
      ...packages.map(
        ({ name, version, license }) => `## ${name} ${version} — ${license}`,
      ),
      CODEC_HEADING,
    ].sort(),
  );
  assert.deepEqual(
    rows.sort(),
    packages
      .map(
        ({ name, version, license }) =>
          `| \`${name}\` | ${version} | ${license} |`,
      )
      .sort(),
  );
});

test("the third-party notices hold the licence text of each package", async () => {
  const sections = (await readNotices()).split(/^## /m);
  for (const { name, version, texts } of await readBundledPackages()) {
    // The bundle may hold two versions of a package.
    const title = `${name} ${version}`;
    const section = sections.find((text) => text.startsWith(`${title} `));
    assert.ok(section !== undefined, `${title} has no section`);
    for (const text of texts) {
      assert.ok(
        section.includes(normalize(text)),
        `the section of ${title} must contain its licence text`,
      );
    }
  }
});

test("the third-party notices hold the licence text of the bundled codec", async () => {
  assert.match(
    await readBundle(),
    /^\/\/ node_modules\/@jsquash\/webp\/codec\//m,
    "the bundle no longer contains the codec; drop its section and this test",
  );
  const section = (await readNotices())
    .split(/^## /m)
    .find((text) => `## ${text}`.startsWith(CODEC_HEADING));
  assert.ok(section !== undefined, "the codec has no section");
  assert.ok(
    section.includes(normalize(await readFile(CODEC_LICENSE, "utf8"))),
    "the section of the codec must contain its licence text",
  );
});
