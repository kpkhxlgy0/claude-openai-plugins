import { realpath, writeFile } from "node:fs/promises";
import path from "node:path";

export function copyEnvironmentValue(
  target: NodeJS.ProcessEnv,
  name: string,
): void {
  const value = process.env[name];
  if (typeof value === "string") {
    target[name] = value;
  }
}

export function isolatedClaudeEnvironment(
  configRoot: string,
  homeRoot: string,
  tempRoot: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    CLAUDE_CONFIG_DIR: configRoot,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    HOME: homeRoot,
    USERPROFILE: homeRoot,
    TEMP: tempRoot,
    TMP: tempRoot,
    TMPDIR: tempRoot,
    APPDATA: path.join(homeRoot, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(homeRoot, "AppData", "Local"),
    XDG_CACHE_HOME: path.join(homeRoot, ".cache"),
    XDG_CONFIG_HOME: path.join(homeRoot, ".config"),
    OPENAI_ADMIN_KEY: "host-smoke-sentinel",
    OPENAI_ORG_ID: "host-smoke-sentinel",
    OPENAI_PROJECT_ID: "host-smoke-sentinel",
    OPENAI_WEBHOOK_SECRET: "host-smoke-sentinel",
    OPENAI_CUSTOM_HEADERS: "host-smoke-sentinel",
    NO_COLOR: "1",
  };
  env[["OPENAI", "API", "KEY"].join("_")] = "host-smoke-sentinel";

  for (const name of [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "WINDIR",
    "ComSpec",
  ]) {
    copyEnvironmentValue(env, name);
  }
  return env;
}

// Claude Code skips MCP health checks in untrusted folders. It looks projects
// up by the forward-slash form of their real path, so neither a native Windows
// path nor one through a short name or a symbolic link would match.
export async function trustWorkspace(
  configRoot: string,
  workspaceRoot: string,
): Promise<void> {
  const projectKey = (await realpath(workspaceRoot)).replaceAll(path.sep, "/");
  const config = {
    projects: { [projectKey]: { hasTrustDialogAccepted: true } },
  };
  await writeFile(
    path.join(configRoot, ".claude.json"),
    `${JSON.stringify(config, null, 2)}\n`,
  );
}

export function reportsConnected(output: string): boolean {
  const statuses = output
    .split(/\r?\n/)
    .map((line) => /^\s*Status:\s*(.*?)\s*$/i.exec(line)?.[1])
    .filter((value): value is string => value !== undefined);
  return (
    statuses.length === 1 &&
    /^(?:[√✓✔]\s*)?connected$/i.test(statuses[0] ?? "")
  );
}
