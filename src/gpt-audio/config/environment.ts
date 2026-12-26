import path from "node:path";

export type InvalidSetting = "GPT_AUDIO_WORKSPACE_ROOT" | "GPT_AUDIO_PLUGIN_DATA";

export interface RuntimeConfig {
  /** As given; the Codex lookup decides whether it is usable. */
  codexPath?: string;
  workspaceRoot?: string;
  pluginDataRoot?: string;
  /** Settings that were given but ignored because they are not absolute paths. */
  invalid: readonly InvalidSetting[];
}

function readSetting(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const value = env[name];
  return value === undefined || value.trim() === "" ? undefined : value;
}

/** Never throws: the server has to start so that `get_status` can report. */
export function loadEnvironment(env: NodeJS.ProcessEnv): RuntimeConfig {
  const invalid: InvalidSetting[] = [];
  const readAbsolutePath = (name: InvalidSetting): string | undefined => {
    const value = readSetting(env, name);
    if (value === undefined || path.isAbsolute(value)) {
      return value;
    }
    invalid.push(name);
    return undefined;
  };

  const codexPath = readSetting(env, "GPT_AUDIO_CODEX_PATH");
  const workspaceRoot = readAbsolutePath("GPT_AUDIO_WORKSPACE_ROOT");
  const pluginDataRoot = readAbsolutePath("GPT_AUDIO_PLUGIN_DATA");

  return {
    ...(codexPath === undefined ? {} : { codexPath }),
    ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    ...(pluginDataRoot === undefined ? {} : { pluginDataRoot }),
    invalid,
  };
}
