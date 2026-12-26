import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { loadEnvironment } from "../../src/gpt-audio/config/environment.ts";

const workspaceRoot = path.resolve("workspace");
const pluginDataRoot = path.resolve("plugin-data");

test("loadEnvironment treats missing and blank settings as not given", () => {
  assert.deepEqual(loadEnvironment({}), { invalid: [] });
  assert.deepEqual(
    loadEnvironment({
      GPT_AUDIO_CODEX_PATH: "",
      GPT_AUDIO_WORKSPACE_ROOT: "   ",
      GPT_AUDIO_PLUGIN_DATA: "\t",
    }),
    { invalid: [] },
  );
});

test("loadEnvironment returns valid settings unchanged", () => {
  const codexPath = path.resolve("codex");
  assert.deepEqual(
    loadEnvironment({
      GPT_AUDIO_CODEX_PATH: codexPath,
      GPT_AUDIO_WORKSPACE_ROOT: workspaceRoot,
      GPT_AUDIO_PLUGIN_DATA: pluginDataRoot,
    }),
    { codexPath, workspaceRoot, pluginDataRoot, invalid: [] },
  );
});

test("loadEnvironment drops and names a relative workspace root", () => {
  const config = loadEnvironment({
    GPT_AUDIO_WORKSPACE_ROOT: "workspace",
    GPT_AUDIO_PLUGIN_DATA: pluginDataRoot,
  });
  assert.equal(config.workspaceRoot, undefined);
  assert.equal(config.pluginDataRoot, pluginDataRoot);
  assert.deepEqual(config.invalid, ["GPT_AUDIO_WORKSPACE_ROOT"]);
});

test("loadEnvironment names both settings when both are relative", () => {
  assert.deepEqual(
    loadEnvironment({
      GPT_AUDIO_WORKSPACE_ROOT: "workspace",
      GPT_AUDIO_PLUGIN_DATA: "./plugin-data",
    }),
    { invalid: ["GPT_AUDIO_WORKSPACE_ROOT", "GPT_AUDIO_PLUGIN_DATA"] },
  );
});

test("loadEnvironment keeps a relative Codex path for the Codex lookup to judge", () => {
  assert.deepEqual(loadEnvironment({ GPT_AUDIO_CODEX_PATH: "bin/codex" }), {
    codexPath: "bin/codex",
    invalid: [],
  });
});
