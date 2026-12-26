import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkoutPluginFromIndex } from "./helpers/plugin-checkout.ts";

const projectRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("checking out a plugin root without indexed files fails and creates nothing", async () => {
  const temporaryRoot = await mkdtemp(
    path.join(tmpdir(), "plugin-checkout-empty-"),
  );

  try {
    assert.throws(
      () =>
        checkoutPluginFromIndex(
          projectRoot,
          "plugins/not-a-plugin",
          path.join(temporaryRoot, "checkout"),
        ),
      /no indexed files under plugin root plugins\/not-a-plugin/,
    );
    assert.deepEqual(await readdir(temporaryRoot), []);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});
