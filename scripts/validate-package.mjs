import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { build as buildModule } from "esbuild";
import { findUnapprovedEndpointLiterals } from "./endpoint-literals.mjs";
import {
  readGitBlobText,
  readGitIndexEntries,
} from "./git-index.mjs";
import {
  PLUGINS,
  bundleOutfile,
  esbuildOptions,
  normalizeBundleText,
} from "./plugins.mjs";

const projectRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const require = createRequire(import.meta.url);
const failures = [];

const REQUIRED_FILES = [
  ".claude-plugin/marketplace.json",
  ".gitignore",
  "LICENSE",
  "README.md",
  "README.zh-CN.md",
  "package-lock.json",
  "package.json",
  "scripts/build.mjs",
  "scripts/git-index.d.mts",
  "scripts/git-index.mjs",
  "scripts/plugins.d.mts",
  "scripts/plugins.mjs",
];

// Relative to each plugin's test root.
const REQUIRED_PLUGIN_TESTS = [
  "dist/installed-plugin.test.ts",
  "host/claude-host.smoke.ts",
];

// What the manifests of each plugin must declare, by plugin name.
const PLUGIN_EXPECTATIONS = {
  "gpt-image": {
    mcp: {
      mcpServers: {
        images: {
          command: "node",
          args: ["${CLAUDE_PLUGIN_ROOT}/dist/server.mjs"],
          env: {
            OPENAI_API_KEY: "${user_config.openai_api_key}",
            OPENAI_BASE_URL: "${user_config.openai_base_url}",
            OPENAI_ADMIN_KEY: "",
            OPENAI_ORG_ID: "",
            OPENAI_PROJECT_ID: "",
            OPENAI_WEBHOOK_SECRET: "",
            OPENAI_CUSTOM_HEADERS: "",
            GPT_IMAGE_WORKSPACE_ROOT: "${CLAUDE_PROJECT_DIR}",
            GPT_IMAGE_PLUGIN_DATA: "${CLAUDE_PLUGIN_DATA}",
          },
        },
      },
    },
    userConfig: [
      {
        key: "openai_api_key",
        label: "optional-at-startup sensitive API-key",
        expected: {
          type: "string",
          title: "OpenAI API key",
          description:
            "API key used only by the local GPT Image MCP server. Stored in Claude's sensitive plugin configuration.",
          sensitive: true,
          required: false,
        },
      },
      {
        key: "openai_base_url",
        label: "optional Base URL",
        expected: {
          type: "string",
          title: "OpenAI Base URL",
          description:
            "OpenAI or trusted OpenAI-compatible endpoint base URL. The chosen endpoint receives the API key, image prompt, and edit input images. Default: https://api.openai.com/v1",
          required: false,
          default: "https://api.openai.com/v1",
        },
      },
    ],
  },
  "gpt-audio": {
    mcp: {
      mcpServers: {
        audio: {
          command: "node",
          args: ["${CLAUDE_PLUGIN_ROOT}/dist/server.mjs"],
          env: {
            GPT_AUDIO_CODEX_PATH: "${user_config.codex_path}",
            GPT_AUDIO_WORKSPACE_ROOT: "${CLAUDE_PROJECT_DIR}",
            GPT_AUDIO_PLUGIN_DATA: "${CLAUDE_PLUGIN_DATA}",
            NODE_USE_ENV_PROXY: "1",
          },
        },
      },
    },
    userConfig: [
      {
        key: "codex_path",
        label: "optional Codex CLI path",
        expected: {
          type: "string",
          title: "Codex CLI path",
          description:
            "Optional absolute path to the Codex CLI executable. Leave empty to find codex on PATH.",
          required: false,
        },
      },
    ],
  },
};

const EXPECTED_RUNTIME_DEPENDENCIES = {
  "@jsquash/webp": "1.5.0",
  "@modelcontextprotocol/sdk": "1.30.0",
  openai: "6.49.0",
  zod: "4.4.3",
};

const EXPECTED_DEV_DEPENDENCIES = {
  "@types/node": "20.19.43",
  esbuild: "0.28.2",
  tsx: "4.23.12",
  typescript: "7.0.2",
};

const REQUIRED_SCRIPTS = {
  typecheck: "tsc --noEmit",
  test: "tsx --test test/shared/*.test.ts test/gpt-image/*.test.ts test/gpt-image/dist/*.test.ts test/gpt-audio/*.test.ts test/gpt-audio/dist/*.test.ts",
  build: "node scripts/build.mjs",
  "test:dist": "tsx --test test/gpt-image/dist/*.test.ts test/gpt-audio/dist/*.test.ts",
  "test:host": "tsx --test test/gpt-image/host/*.smoke.ts test/gpt-audio/host/*.smoke.ts",
  validate: "node scripts/validate-package.mjs",
};

const NPM_REGISTRY_ORIGIN = "https://registry.npmjs.org";

const APPROVED_ENDPOINT_HOSTS = new Set([
  "127.0.0.1",
  "api.example.invalid",
  "api.openai.com",
  "example.test",
  "help.openai.com",
  "learn.chatgpt.com",
  "openai.com",
  "private-provider.example",
  "provider.example.invalid",
  "provider.example.test",
  "registry.npmjs.org",
  "sdmntpreastus2.oaiusercontent.com",
  "secret-endpoint.example.invalid",
  "secret-provider.example.invalid",
]);

// Exact XML namespace and DTD identifier strings used by SVG output
// validation and its tests. They name vocabularies and are never fetched. Only
// these exact literals are exempt; any other URL on their host is reported.
const APPROVED_ENDPOINT_LITERALS = new Set([
  "http://www.w3.org/1999/xhtml",
  "http://www.w3.org/1999/xlink",
  "http://www.w3.org/2000/svg",
  "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd",
  "http://www.w3.org/TR/2001/REC-SVG-20010904/DTD/svg10.dtd",
]);

const API_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{16,}\b/;
const SENSITIVE_ASSIGNMENT_PATTERN =
  /\b(?:OPENAI_API_KEY|openai_api_key)\b["']?\s*[:=]\s*(?:"([^"]*)"|'([^']*)'|([^\s,}]+))/gi;
const SHA512_INTEGRITY_PATTERN = /^sha512-[A-Za-z0-9+/]+={0,2}$/;

function fail(message) {
  failures.push(message);
}

const MAX_INDEX_FILE_BYTES = 128 * 1024 * 1024;
// The root package is private tooling; each plugin carries its own version.
const ROOT_PACKAGE_NAME = "claude-openai-plugins";
const ROOT_PACKAGE_VERSION = "0.0.0";

let indexMaterializationSafe = true;
let indexEntries = [];
try {
  indexEntries = readGitIndexEntries(projectRoot);
} catch {
  fail("could not read the active Git index safely");
  indexMaterializationSafe = false;
}

const entriesByPath = new Map();
for (const entry of indexEntries) {
  const existing = entriesByPath.get(entry.path) ?? [];
  existing.push(entry);
  entriesByPath.set(entry.path, existing);
}

const indexedEntryByPath = new Map();
for (const [relativePath, entries] of entriesByPath) {
  if (entries.length !== 1 || entries[0]?.stage !== 0) {
    fail(`Git-index entry must be unique stage 0: ${relativePath}`);
    indexMaterializationSafe = false;
    continue;
  }
  const entry = entries[0];
  if (entry.mode !== "100644") {
    fail(`unsupported Git-index mode ${entry.mode}: ${relativePath}`);
    indexMaterializationSafe = false;
  }
  indexedEntryByPath.set(relativePath, entry);
}

function readIndexedText(relativePath) {
  const entry = indexedEntryByPath.get(relativePath);
  if (entry === undefined) {
    throw new Error("Indexed file is unavailable");
  }
  const text = readGitBlobText(projectRoot, entry.objectId);
  if (Buffer.byteLength(text, "utf8") > MAX_INDEX_FILE_BYTES) {
    throw new Error("Indexed file exceeds the validation limit");
  }
  return text;
}

async function readJson(relativePath) {
  try {
    return JSON.parse(readIndexedText(relativePath));
  } catch {
    fail(`missing or invalid indexed JSON file: ${relativePath}`);
    return {};
  }
}

function hasEntries(value) {
  return value !== undefined && value !== null && Object.keys(value).length > 0;
}

function isCredentialShapedAssignment(value) {
  const normalized = value.trim();
  if (
    normalized === "" ||
    normalized.startsWith("${") ||
    /^(?:test|fake|dummy|example|placeholder|redacted)(?:[-_]|$)/i.test(
      normalized,
    )
  ) {
    return false;
  }
  return (
    normalized.length >= 16 &&
    /[A-Za-z]/.test(normalized) &&
    /[0-9_-]/.test(normalized)
  );
}

function validateLockEntry(relativePath, entry) {
  if (entry?.link === true) {
    fail(`package-lock.json must not contain linked package ${relativePath}`);
    return;
  }
  if (typeof entry?.resolved !== "string") {
    fail(`package-lock.json package is missing a resolved URL: ${relativePath}`);
  } else {
    try {
      const resolved = new URL(entry.resolved);
      if (
        resolved.protocol !== "https:" ||
        resolved.origin !== NPM_REGISTRY_ORIGIN
      ) {
        fail(`package-lock.json package must resolve from the npm registry: ${relativePath}`);
      }
    } catch {
      fail(`package-lock.json package has an invalid resolved URL: ${relativePath}`);
    }
  }
  if (
    typeof entry?.integrity !== "string" ||
    !SHA512_INTEGRITY_PATTERN.test(entry.integrity)
  ) {
    fail(`package-lock.json package must have SHA-512 integrity: ${relativePath}`);
  }
}

function dependencyLockPath(name) {
  return `node_modules/${name}`;
}

function isEndpointScannedPluginFile(relativePath) {
  return PLUGINS.some(
    ({ root }) =>
      relativePath === `${root}/.claude-plugin/plugin.json` ||
      relativePath === `${root}/.mcp.json` ||
      relativePath === `${root}/CHANGELOG.md` ||
      relativePath === `${root}/README.md` ||
      relativePath === `${root}/README.zh-CN.md` ||
      relativePath.startsWith(`${root}/commands/`) ||
      relativePath.startsWith(`${root}/skills/`),
  );
}

function shouldScanEndpointLiterals(relativePath) {
  return (
    relativePath === ".claude-plugin/marketplace.json" ||
    relativePath === "README.md" ||
    relativePath === "README.zh-CN.md" ||
    isEndpointScannedPluginFile(relativePath) ||
    relativePath.startsWith("scripts/") ||
    relativePath.startsWith("src/") ||
    relativePath.startsWith("test/")
  );
}

function allowsSourceCheckoutPath(relativePath) {
  return (
    relativePath.startsWith("docs/superpowers/plans/") ||
    relativePath.startsWith("docs/superpowers/specs/")
  );
}

const tracked = [...entriesByPath.keys()];
const trackedSet = new Set(tracked);

for (const relativePath of REQUIRED_FILES) {
  if (!trackedSet.has(relativePath)) {
    fail(`missing required indexed file: ${relativePath}`);
  }
}

for (const relativePath of tracked) {
  if (/(^|\/)node_modules(?:\/|$)/i.test(relativePath)) {
    fail(`node_modules must not be tracked: ${relativePath}`);
  }
  if (/(^|\/)\.env(?:\.[^/]*)?(?:\/|$)/i.test(relativePath)) {
    fail(`environment files must not be tracked: ${relativePath}`);
  }
  if (/(^|\/)\.claude(?:\/|$)/i.test(relativePath)) {
    fail(`temporary Claude workspace files must not be tracked: ${relativePath}`);
  }
  if (/(^|\/)(?:tmp|temp)(?:\/|$)/i.test(relativePath)) {
    fail(`temporary files must not be tracked: ${relativePath}`);
  }
  if (/(^|\/)generated-images(?:\/|$)/i.test(relativePath)) {
    fail(`generated images must not be tracked: ${relativePath}`);
  }
  if (/(^|\/)generated-audio(?:\/|$)/i.test(relativePath)) {
    fail(`generated audio must not be tracked: ${relativePath}`);
  }
  // Anchored on purpose: test/<plugin>/dist/ holds tests, not build output.
  if (
    /^dist\//.test(relativePath) ||
    /^plugins\/[^/]+\/dist\/(?!server\.mjs$)/.test(relativePath)
  ) {
    fail(`unexpected tracked dist file: ${relativePath}`);
  }
}

try {
  const ignoreLines = readIndexedText(".gitignore")
    .split(/\r?\n/)
    .map((line) => line.trim());
  if (!ignoreLines.includes("plugins/*/dist/*")) {
    fail(".gitignore must ignore other dist contents with plugins/*/dist/*");
  }
  if (!ignoreLines.includes("!plugins/*/dist/server.mjs")) {
    fail(".gitignore must explicitly allow plugins/*/dist/server.mjs");
  }
} catch {
  fail("missing or unreadable indexed file: .gitignore");
}

const [marketplace, pkg, lock] = await Promise.all([
  readJson(".claude-plugin/marketplace.json"),
  readJson("package.json"),
  readJson("package-lock.json"),
]);

if (pkg.name !== ROOT_PACKAGE_NAME) {
  fail(`package.json name must be exactly ${ROOT_PACKAGE_NAME}`);
}
if (pkg.engines?.node !== ">=20") {
  fail(`package.json Node engine must be exactly ">=20"`);
}

if (!isDeepStrictEqual(pkg.dependencies, EXPECTED_RUNTIME_DEPENDENCIES)) {
  fail("package.json runtime dependencies must exactly match the pinned release set");
}
if (!isDeepStrictEqual(pkg.devDependencies, EXPECTED_DEV_DEPENDENCIES)) {
  fail("package.json development dependencies must exactly match the pinned build set");
}

for (const section of [
  "optionalDependencies",
  "peerDependencies",
  "bundledDependencies",
  "bundleDependencies",
]) {
  if (hasEntries(pkg[section])) {
    fail(`package.json must not declare additional runtime dependencies in ${section}`);
  }
}

if (!isDeepStrictEqual(pkg.scripts, REQUIRED_SCRIPTS)) {
  fail("package.json scripts must exactly match the approved command set");
}

const lockRoot = lock.packages?.[""];
if (pkg.version !== ROOT_PACKAGE_VERSION) {
  fail(`package.json version must be exactly ${ROOT_PACKAGE_VERSION}`);
}
if (lock.name !== pkg.name) {
  fail("package-lock.json name must match package.json");
}
if (lockRoot?.name !== pkg.name) {
  fail("package-lock.json root package name must match package.json");
}
if (lock.version !== pkg.version) {
  fail("package-lock.json version must match package.json");
}
if (lockRoot?.version !== pkg.version) {
  fail("package-lock.json root package version must match package.json");
}
if (lockRoot?.engines?.node !== ">=20") {
  fail(`package-lock.json root Node engine must be exactly ">=20"`);
}
if (!isDeepStrictEqual(lockRoot?.dependencies, EXPECTED_RUNTIME_DEPENDENCIES)) {
  fail("package-lock.json root runtime dependencies must match package.json exactly");
}
if (!isDeepStrictEqual(lockRoot?.devDependencies, EXPECTED_DEV_DEPENDENCIES)) {
  fail("package-lock.json root development dependencies must match package.json exactly");
}

for (const [relativePath, entry] of Object.entries(lock.packages ?? {})) {
  if (relativePath === "") continue;
  validateLockEntry(relativePath, entry);
}
for (const [name, expectedVersion] of Object.entries({
  ...EXPECTED_RUNTIME_DEPENDENCIES,
  ...EXPECTED_DEV_DEPENDENCIES,
})) {
  const entry = lock.packages?.[dependencyLockPath(name)];
  if (entry?.version !== expectedVersion) {
    fail(`package-lock.json must pin ${name} to ${expectedVersion}`);
  }
}

if (marketplace.name !== "kpk-plugins") {
  fail("marketplace.json name must be kpk-plugins");
}
if (marketplace.owner?.name !== "KPK") {
  fail("marketplace.json owner must be KPK");
}
const marketplaceEntries = Array.isArray(marketplace.plugins)
  ? marketplace.plugins
  : [];
const pluginNames = PLUGINS.map((plugin) => plugin.name).sort();
if (
  !isDeepStrictEqual(
    marketplaceEntries.map((entry) => entry?.name).sort(),
    pluginNames,
  )
) {
  fail(`marketplace.json must list exactly these plugins: ${pluginNames.join(", ")}`);
}

function validatePluginFiles(plugin) {
  for (const testFile of REQUIRED_PLUGIN_TESTS) {
    const relativePath = `${plugin.testRoot}/${testFile}`;
    if (!trackedSet.has(relativePath)) {
      fail(`missing required indexed file: ${relativePath}`);
    }
  }

  const prefix = `${plugin.root}/`;
  const actualFiles = tracked
    .filter((relativePath) => relativePath.startsWith(prefix))
    .map((relativePath) => relativePath.slice(prefix.length));
  const missing = plugin.distributionFiles.filter(
    (file) => !actualFiles.includes(file),
  );
  const unexpected = actualFiles.filter(
    (file) => !plugin.distributionFiles.includes(file),
  );
  if (missing.length > 0 || unexpected.length > 0) {
    const differences = [
      ...(missing.length > 0 ? [`missing: ${missing.join(", ")}`] : []),
      ...(unexpected.length > 0
        ? [`unexpected: ${unexpected.join(", ")}`]
        : []),
    ];
    fail(
      `${plugin.root} must contain exactly its distribution files; ${differences.join("; ")}`,
    );
  }

  if (!trackedSet.has(bundleOutfile(plugin))) {
    fail(`${bundleOutfile(plugin)} must be tracked so Git marketplace installs include the runtime entry point`);
  }
}

function validatePluginVersion(plugin, actualVersion, relativePath) {
  if (actualVersion !== plugin.version) {
    fail(`${plugin.name} version must be exactly ${plugin.version} in ${relativePath}`);
  }
}

async function validatePluginMetadata(plugin) {
  const manifestPath = `${plugin.root}/.claude-plugin/plugin.json`;
  const mcpPath = `${plugin.root}/.mcp.json`;
  const entrypointPath = `${plugin.sourceRoot}/index.ts`;
  const [manifest, mcp] = await Promise.all([
    readJson(manifestPath),
    readJson(mcpPath),
  ]);

  if (manifest.name !== plugin.name) {
    fail(`${manifestPath} name must be ${plugin.name}`);
  }
  validatePluginVersion(plugin, manifest.version, manifestPath);
  if (manifest.author?.name !== "KPK") {
    fail(`${manifestPath} author must be KPK`);
  }
  if (manifest.license !== "MIT") {
    fail(`${manifestPath} license must be MIT`);
  }

  const expectations = PLUGIN_EXPECTATIONS[plugin.name];
  if (expectations === undefined) {
    fail(`validate-package.mjs has no manifest expectations for ${plugin.name}`);
  } else {
    if (!isDeepStrictEqual(mcp, expectations.mcp)) {
      fail(`${mcpPath} must exactly match the supported plugin substitution contract`);
    }
    for (const { key, label, expected } of expectations.userConfig) {
      if (!isDeepStrictEqual(manifest.userConfig?.[key], expected)) {
        fail(`${manifestPath} must define the exact ${label} configuration`);
      }
    }
  }

  const marketplaceEntry = marketplaceEntries.find(
    (entry) => entry?.name === plugin.name,
  );
  if (marketplaceEntry !== undefined) {
    validatePluginVersion(
      plugin,
      marketplaceEntry.version,
      ".claude-plugin/marketplace.json",
    );
    if (marketplaceEntry.source !== `./${plugin.root}`) {
      fail(`marketplace plugin ${plugin.name} source must be "./${plugin.root}"`);
    }
    if (marketplaceEntry.author?.name !== "KPK") {
      fail(`marketplace plugin ${plugin.name} author must be KPK`);
    }
    if (marketplaceEntry.license !== "MIT") {
      fail(`marketplace plugin ${plugin.name} license must be MIT`);
    }
    if (marketplaceEntry.strict !== true) {
      fail(`marketplace plugin ${plugin.name} must enable strict validation`);
    }
  }

  try {
    const declaration = /^const SERVER_VERSION = "([^"]*)";$/m.exec(
      readIndexedText(entrypointPath),
    );
    validatePluginVersion(plugin, declaration?.[1], entrypointPath);
  } catch {
    fail(`missing or unreadable indexed file: ${entrypointPath}`);
  }
}

async function checkOutIndexedSources() {
  let sourceRoot;
  try {
    sourceRoot = await mkdtemp(path.join(os.tmpdir(), "plugin-index-source-"));
    const prefix = `${path.resolve(sourceRoot).replaceAll("\\", "/")}/`;
    execFileSync("git", ["checkout-index", "--all", `--prefix=${prefix}`], {
      cwd: projectRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    await symlink(
      path.join(projectRoot, "node_modules"),
      path.join(sourceRoot, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    return sourceRoot;
  } catch {
    fail("could not check out the indexed sources to rebuild the plugin bundles");
    if (sourceRoot !== undefined) {
      await rm(sourceRoot, { recursive: true, force: true });
    }
    return undefined;
  }
}

async function validatePluginBundle(plugin, indexedSourceRoot) {
  const outfile = bundleOutfile(plugin);
  let distContents;
  try {
    distContents = readIndexedText(outfile);
  } catch {
    fail(`could not read indexed ${outfile}`);
    return;
  }
  if (Buffer.byteLength(distContents, "utf8") === 0) {
    fail(`${outfile} must not be empty`);
    return;
  }

  let distValidationRoot;
  try {
    distValidationRoot = await mkdtemp(
      path.join(os.tmpdir(), "plugin-index-dist-"),
    );
    const distPath = path.join(distValidationRoot, "server.mjs");
    await writeFile(distPath, distContents);

    try {
      execFileSync(process.execPath, ["--check", distPath], {
        cwd: distValidationRoot,
        stdio: "ignore",
      });
    } catch {
      fail(`${outfile} must pass node --check`);
    }

    try {
      const analysis = await buildModule({
        entryPoints: [distPath],
        bundle: false,
        write: false,
        metafile: true,
        platform: "node",
        format: "esm",
        target: "node20",
        logLevel: "silent",
      });
      // Without bundling, esbuild lists the imports only on the output.
      for (const output of Object.values(analysis.metafile.outputs)) {
        for (const imported of output.imports) {
          if (!imported.path.startsWith("node:")) {
            fail(
              `${outfile} contains a non-builtin runtime import: ${imported.path}`,
            );
          }
        }
      }
    } catch {
      fail(`${outfile} must be parseable by esbuild`);
    }
  } catch {
    fail(`could not materialize indexed ${outfile} for validation`);
  } finally {
    if (distValidationRoot !== undefined) {
      await rm(distValidationRoot, { recursive: true, force: true });
    }
  }

  if (indexedSourceRoot !== undefined) {
    try {
      const rebuilt = await buildModule({
        ...esbuildOptions(plugin, indexedSourceRoot),
        outfile: path.join(indexedSourceRoot, outfile),
        write: false,
        logLevel: "silent",
      });
      const rebuiltText = rebuilt.outputFiles?.[0]?.text;
      if (
        rebuiltText === undefined ||
        normalizeBundleText(rebuiltText) !== distContents
      ) {
        fail(`${outfile} must match the deterministic build from indexed sources`);
      }
    } catch {
      fail(`could not rebuild ${outfile} from indexed sources`);
    }
  }

  for (const asset of plugin.bundle.embeddedBase64Assets) {
    try {
      const assetBase64 = (await readFile(require.resolve(asset))).toString(
        "base64",
      );
      if (!distContents.includes(assetBase64)) {
        fail(`${outfile} is missing the complete embedded asset ${asset}`);
      }
    } catch {
      fail(`could not verify the complete embedded asset ${asset} in ${outfile}`);
    }
  }
}

const indexedSourceRoot = indexMaterializationSafe
  ? await checkOutIndexedSources()
  : undefined;
try {
  for (const plugin of PLUGINS) {
    validatePluginFiles(plugin);
    await validatePluginMetadata(plugin);
    await validatePluginBundle(plugin, indexedSourceRoot);
  }
} finally {
  if (indexedSourceRoot !== undefined) {
    await rm(indexedSourceRoot, { recursive: true, force: true });
  }
}

const normalizedRoot = projectRoot
  .replace(/\\+/g, "/")
  .replace(/\/+$/, "")
  .toLowerCase();
for (const relativePath of tracked) {
  let text;
  try {
    text = readIndexedText(relativePath);
  } catch {
    fail(`could not read tracked Git-index file: ${relativePath}`);
    continue;
  }

  if (API_KEY_PATTERN.test(text)) {
    fail(`tracked file contains an API-key-shaped value: ${relativePath}`);
  }
  SENSITIVE_ASSIGNMENT_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(SENSITIVE_ASSIGNMENT_PATTERN)) {
    const value = match[1] ?? match[2] ?? match[3] ?? "";
    if (isCredentialShapedAssignment(value)) {
      fail(`tracked file contains a credential-shaped assignment: ${relativePath}`);
    }
  }

  const normalizedText = text.replace(/\\+/g, "/").toLowerCase();
  if (
    !allowsSourceCheckoutPath(relativePath) &&
    normalizedText.includes(normalizedRoot)
  ) {
    fail(`runtime or release file contains the absolute source checkout path: ${relativePath}`);
  }

  if (shouldScanEndpointLiterals(relativePath)) {
    if (
      findUnapprovedEndpointLiterals(text, APPROVED_ENDPOINT_HOSTS).some(
        (literal) => !APPROVED_ENDPOINT_LITERALS.has(literal),
      )
    ) {
      fail(`application file contains an unapproved endpoint URL literal: ${relativePath}`);
    }
  }
}

if (failures.length > 0) {
  for (const message of [...new Set(failures)]) {
    console.error(`validate: ${message}`);
  }
  process.exitCode = 1;
} else {
  console.error("validate: package ok");
}
