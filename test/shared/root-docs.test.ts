import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PLUGINS } from "../../scripts/plugins.mjs";

const projectRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

for (const readme of ["README.md", "README.zh-CN.md"]) {
  test(`root ${readme} introduces the marketplace and links to each plugin README`, async () => {
    const source = await readFile(path.join(projectRoot, readme), "utf8");
    const pluginReadmes = PLUGINS.map(({ root }) => `${root}/${readme}`);
    for (const required of [
      "kpk-plugins",
      "<repository-url-or-local-path>",
      ...PLUGINS.map(({ name }) => `${name}@kpk-plugins`),
      ...pluginReadmes.map((pluginReadme) => `](${pluginReadme})`),
    ]) {
      assert.ok(
        source.includes(required),
        `${readme} must include ${JSON.stringify(required)}`,
      );
    }
    for (const pluginReadme of pluginReadmes) {
      await access(path.join(projectRoot, pluginReadme));
    }
    assert.doesNotMatch(source, /github\.com/i);
  });
}

for (const { name, root } of PLUGINS) {
  test(`root LICENSE is byte-identical to the license shipped with ${name}`, async () => {
    const [rootLicense, pluginLicense] = await Promise.all([
      readFile(path.join(projectRoot, "LICENSE")),
      readFile(path.join(projectRoot, root, "LICENSE")),
    ]);
    assert.ok(rootLicense.equals(pluginLicense));
  });
}
