import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { PLUGINS } from "../../scripts/plugins.mjs";

async function json(path: string) {
  return JSON.parse(await readFile(path, "utf8"));
}

test("plugin identity and the one optional, non-sensitive setting", async () => {
  const definition = PLUGINS.find(({ name }) => name === "gpt-audio");
  assert.ok(definition);
  const plugin = await json("plugins/gpt-audio/.claude-plugin/plugin.json");
  assert.equal(plugin.name, definition.name);
  assert.equal(plugin.version, definition.version);
  assert.equal(plugin.author.name, "KPK");
  assert.deepEqual(Object.keys(plugin.userConfig), ["codex_path"]);
  assert.equal(plugin.userConfig.codex_path.type, "string");
  assert.equal(plugin.userConfig.codex_path.required, false);
  assert.equal(plugin.userConfig.codex_path.sensitive, undefined);
});

test("the marketplace entry agrees with the plugin manifest", async () => {
  const plugin = await json("plugins/gpt-audio/.claude-plugin/plugin.json");
  const marketplace = await json(".claude-plugin/marketplace.json");
  const entry = marketplace.plugins.find(
    ({ name }: { name: string }) => name === plugin.name,
  );
  assert.ok(entry);
  assert.equal(entry.version, plugin.version);
  assert.equal(entry.description, plugin.description);
  assert.equal(entry.license, plugin.license);
  assert.equal(entry.author.name, plugin.author.name);
  assert.deepEqual(entry.tags, plugin.keywords);
});

test("MCP configuration starts the bundle with the plugin substitutions", async () => {
  const mcp = await json("plugins/gpt-audio/.mcp.json");
  assert.deepEqual(Object.keys(mcp.mcpServers), ["audio"]);
  assert.deepEqual(mcp, {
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
  });
});
