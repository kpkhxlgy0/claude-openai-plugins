// The installable plugins, one entry each. The build, the package validator and
// the tests read this table, so a plugin is built and validated once it has an
// entry here and its manifest expectations in validate-package.mjs.
export const PLUGINS = [
  {
    name: "gpt-image",
    version: "0.3.2",
    root: "plugins/gpt-image",
    sourceRoot: "src/gpt-image",
    testRoot: "test/gpt-image",
    distributionFiles: [
      ".claude-plugin/plugin.json",
      ".mcp.json",
      "CHANGELOG.md",
      "LICENSE",
      "README.md",
      "README.zh-CN.md",
      "THIRD_PARTY_NOTICES.md",
      "commands/setup.md",
      "dist/server.mjs",
      "skills/gpt-image-result-handling/SKILL.md",
      "skills/gpt-image/SKILL.md",
    ],
    bundle: {
      entryContents: [
        'import "./src/gpt-image/index.ts";',
        'export { inspectImage } from "./src/gpt-image/images/inspect-image.ts";',
      ].join("\n"),
      sourcefile: "src/gpt-image/bundle-entry.ts",
      define: {
        __BUNDLED_WEBP_WASM__: "true",
      },
      loader: {
        ".wasm": "base64",
      },
      embeddedBase64Assets: ["@jsquash/webp/codec/dec/webp_dec.wasm"],
    },
  },
  {
    name: "gpt-audio",
    version: "0.1.0",
    root: "plugins/gpt-audio",
    sourceRoot: "src/gpt-audio",
    testRoot: "test/gpt-audio",
    distributionFiles: [
      ".claude-plugin/plugin.json",
      ".mcp.json",
      "CHANGELOG.md",
      "LICENSE",
      "README.md",
      "README.zh-CN.md",
      "THIRD_PARTY_NOTICES.md",
      "commands/setup.md",
      "dist/server.mjs",
      "skills/gpt-audio-result-handling/SKILL.md",
      "skills/gpt-audio/SKILL.md",
    ],
    bundle: {
      entryContents: 'import "./src/gpt-audio/index.ts";',
      sourcefile: "src/gpt-audio/bundle-entry.ts",
      define: {},
      loader: {},
      embeddedBase64Assets: [],
    },
  },
];

export function bundleOutfile(plugin) {
  return `${plugin.root}/dist/server.mjs`;
}

export function esbuildOptions(plugin, projectRoot) {
  return {
    absWorkingDir: projectRoot,
    stdin: {
      contents: plugin.bundle.entryContents,
      loader: "ts",
      resolveDir: projectRoot,
      sourcefile: plugin.bundle.sourcefile,
    },
    platform: "node",
    format: "esm",
    target: "node20",
    bundle: true,
    packages: "bundle",
    preserveSymlinks: true,
    define: plugin.bundle.define,
    sourcemap: false,
    loader: plugin.bundle.loader,
  };
}

export function normalizeBundleText(text) {
  return text.replace(/^[\t ]+$/gm, "");
}
