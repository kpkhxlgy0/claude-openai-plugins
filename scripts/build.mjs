import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import {
  PLUGINS,
  bundleOutfile,
  esbuildOptions,
  normalizeBundleText,
} from "./plugins.mjs";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);

for (const plugin of PLUGINS) {
  const outfile = join(projectRoot, bundleOutfile(plugin));
  await mkdir(dirname(outfile), { recursive: true });

  await build({ ...esbuildOptions(plugin, projectRoot), outfile });

  const bundleText = await readFile(outfile, "utf8");
  const normalizedBundle = normalizeBundleText(bundleText);
  if (normalizedBundle !== bundleText) {
    await writeFile(outfile, normalizedBundle, "utf8");
  }

  for (const asset of plugin.bundle.embeddedBase64Assets) {
    const assetBase64 = (await readFile(require.resolve(asset))).toString(
      "base64",
    );
    if (!normalizedBundle.includes(assetBase64)) {
      throw new Error(
        `${bundleOutfile(plugin)} is missing the complete embedded asset ${asset}`,
      );
    }
  }

  console.error(`built ${outfile}`);
}
