import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  isolatedClaudeEnvironment,
  reportsConnected,
  trustWorkspace,
} from "../../shared/helpers/claude-host.ts";
import { checkoutPluginFromIndex } from "../../shared/helpers/plugin-checkout.ts";

const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const smokePluginName = "gpt-audio-host-smoke";
const alternateSmokePluginName = "gpt-audio-host-smoke-alternate";

const SETTINGS = [
  "GPT_AUDIO_CODEX_PATH",
  "GPT_AUDIO_WORKSPACE_ROOT",
  "GPT_AUDIO_PLUGIN_DATA",
  "NODE_USE_ENV_PROXY",
] as const;

type Settings = Readonly<Record<(typeof SETTINGS)[number], string | null>>;

/**
 * Stands in for the bundle: writes down the settings that the host has given to
 * the server, then starts the bundle. Without a PATH, it can never start Codex.
 */
function recorder(recordFile: string): string {
  return `import { writeFileSync } from "node:fs";
const settings = ${JSON.stringify(SETTINGS)}.map((name) => [name, process.env[name] ?? null]);
writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify(Object.fromEntries(settings)));
delete process.env.PATH;
await import("./actual-server.mjs");
`;
}

async function setSmokePluginIdentity(
  pluginRoot: string,
  pluginName: string,
): Promise<void> {
  const manifestPath = path.join(pluginRoot, ".claude-plugin", "plugin.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.name = pluginName;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

test("MCP status parser accepts only an exact Connected status", () => {
  assert.equal(reportsConnected("Status: Connected\n"), true);
  assert.equal(reportsConnected("Status: √ Connected\n"), true);
  assert.equal(reportsConnected("Status: ✓ Connected\n"), true);
  assert.equal(reportsConnected("Status: ✔ Connected\n"), true);
  assert.equal(reportsConnected("Status: Disconnected\n"), false);
  assert.equal(reportsConnected("Status: Not Connected\n"), false);
});

test(
  "Claude host resolves the optional plugin configuration and starts the indexed bundle",
  { timeout: 120_000 },
  async () => {
    const testRoot = await realpath(
      await mkdtemp(path.join(tmpdir(), "gpt-audio-host-smoke-")),
    );
    const workspaceRoot = path.join(testRoot, "workspace");
    const configRoot = path.join(testRoot, "claude-config");
    const homeRoot = path.join(testRoot, "home");
    const childTempRoot = path.join(testRoot, "temp");
    const recordFile = path.join(testRoot, "settings.json");

    try {
      await Promise.all(
        [workspaceRoot, configRoot, homeRoot, childTempRoot].map((directory) =>
          mkdir(directory),
        ),
      );
      const pluginRoot = checkoutPluginFromIndex(
        projectRoot,
        "plugins/gpt-audio",
        path.join(testRoot, "checkout"),
      );
      const distRoot = path.join(pluginRoot, "dist");
      const serverPath = path.join(distRoot, "server.mjs");
      await rename(serverPath, path.join(distRoot, "actual-server.mjs"));
      await trustWorkspace(configRoot, workspaceRoot);

      const env: NodeJS.ProcessEnv = {
        ...isolatedClaudeEnvironment(configRoot, homeRoot, childTempRoot),
        // What the plugin leaves empty must not come from the user's environment.
        GPT_AUDIO_CODEX_PATH: "host-smoke-sentinel",
      };
      const askHost = async (
        pluginName: string,
      ): Promise<{ status: number | null; output: string }> => {
        await setSmokePluginIdentity(pluginRoot, pluginName);
        const result = spawnSync(
          process.platform === "win32" ? "claude.exe" : "claude",
          [
            "--plugin-dir",
            pluginRoot,
            "mcp",
            "get",
            `plugin:${pluginName}:audio`,
          ],
          {
            cwd: workspaceRoot,
            env,
            encoding: "utf8",
            maxBuffer: 4 * 1024 * 1024,
            timeout: 90_000,
            windowsHide: true,
          },
        );
        assert.equal(result.error, undefined, "Claude Code CLI could not start");
        return {
          status: result.status,
          output: `${result.stdout}\n${result.stderr}`,
        };
      };
      const connect = async (pluginName: string): Promise<Settings> => {
        await rm(recordFile, { force: true });
        const { status, output } = await askHost(pluginName);
        assert.equal(status, 0, output);
        assert.equal(reportsConnected(output), true, output);
        return JSON.parse(await readFile(recordFile, "utf8")) as Settings;
      };

      // The control: a server that ends at once is not reported as connected.
      await writeFile(serverPath, "process.exit(1);\n");
      const { output: refused } = await askHost(smokePluginName);
      assert.equal(reportsConnected(refused), false, refused);
      assert.match(refused, /Failed to connect/i);

      await writeFile(serverPath, recorder(recordFile));
      const settings = await connect(smokePluginName);
      assert.equal(settings.GPT_AUDIO_CODEX_PATH ?? "", "");
      assert.equal(settings.NODE_USE_ENV_PROXY, "1");
      assert.equal(
        await realpath(settings.GPT_AUDIO_WORKSPACE_ROOT ?? ""),
        workspaceRoot,
      );
      const pluginData = settings.GPT_AUDIO_PLUGIN_DATA ?? "";
      assert.ok(path.isAbsolute(pluginData), pluginData);
      assert.equal(
        path.relative(configRoot, path.dirname(pluginData)),
        path.join("plugins", "data"),
        pluginData,
      );

      // The run journal is found again after a restart, by this plugin only.
      const again = await connect(smokePluginName);
      assert.equal(again.GPT_AUDIO_PLUGIN_DATA, pluginData);
      const alternate = await connect(alternateSmokePluginName);
      assert.notEqual(alternate.GPT_AUDIO_PLUGIN_DATA, pluginData);
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  },
);
