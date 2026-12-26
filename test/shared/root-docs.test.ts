import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

for (const [readme, pluginReadme] of [
  ["README.md", "plugins/gpt-image/README.md"],
  ["README.zh-CN.md", "plugins/gpt-image/README.zh-CN.md"],
] as const) {
  test(`root ${readme} introduces the marketplace and links to the plugin README`, async () => {
    const source = await readFile(path.join(projectRoot, readme), "utf8");
    for (const required of [
      "kpk-plugins",
      "gpt-image@kpk-plugins",
      "<repository-url-or-local-path>",
      `](${pluginReadme})`,
    ]) {
      assert.ok(
        source.includes(required),
        `${readme} must include ${JSON.stringify(required)}`,
      );
    }
    await access(path.join(projectRoot, pluginReadme));
    assert.doesNotMatch(source, /github\.com/i);
  });
}

test("root LICENSE is byte-identical to the license shipped with gpt-image", async () => {
  const [rootLicense, pluginLicense] = await Promise.all([
    readFile(path.join(projectRoot, "LICENSE")),
    readFile(path.join(projectRoot, "plugins", "gpt-image", "LICENSE")),
  ]);
  assert.ok(rootLicense.equals(pluginLicense));
});
