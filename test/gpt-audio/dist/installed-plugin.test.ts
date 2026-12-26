import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PLUGINS } from "../../../scripts/plugins.mjs";
import {
  checkoutPluginFromIndex,
  listIndexedPluginFiles,
} from "../../shared/helpers/plugin-checkout.ts";

const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));

const definition = PLUGINS.find(({ name }) => name === "gpt-audio");
assert.ok(definition);

interface JsonRpcMessage {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly result?: Readonly<Record<string, unknown>>;
  readonly error?: unknown;
}

function parseJsonRpcLine(line: string): JsonRpcMessage {
  const message = JSON.parse(line) as JsonRpcMessage | null;
  assert.equal(message?.jsonrpc, "2.0", line);
  assert.ok(message.id !== undefined || typeof message.method === "string", line);
  return message;
}

/** Makes paths comparable, also those in JSON, where backslashes are doubled. */
function normalizePaths(text: string): string {
  return text.replace(/\\+/g, "/").replace(/\/+$/, "").toLowerCase();
}

interface Installation {
  readonly installedRoot: string;
  readonly workspaceRoot: string;
  readonly pluginDataRoot: string;
  /** Has no Codex on its PATH and no plugin setting but the workspace. */
  readonly env: NodeJS.ProcessEnv;
}

/** Installs the plugin the way a marketplace does, outside of the checkout. */
async function withInstallation(
  run: (installation: Installation) => Promise<void>,
): Promise<void> {
  const temporaryRoot = await realpath(
    await mkdtemp(path.join(tmpdir(), "gpt-audio-installed-plugin-")),
  );
  try {
    const temporaryRelative = path.relative(
      await realpath(projectRoot),
      temporaryRoot,
    );
    assert.ok(
      path.isAbsolute(temporaryRelative) ||
        temporaryRelative.startsWith(`..${path.sep}`),
      "the installed copy must be outside the source checkout",
    );

    const workspaceRoot = path.join(temporaryRoot, "workspace");
    const pluginDataRoot = path.join(temporaryRoot, "plugin-data");
    const homeRoot = path.join(temporaryRoot, "home");
    const tempRoot = path.join(temporaryRoot, "temp");
    const emptyRoot = path.join(temporaryRoot, "empty");
    await Promise.all(
      [workspaceRoot, pluginDataRoot, homeRoot, tempRoot, emptyRoot].map(
        (directory) => mkdir(directory),
      ),
    );

    const env: NodeJS.ProcessEnv = {
      // Windows hands down the real PATH, and the Codex on it, if none is given.
      PATH: emptyRoot,
      HOME: homeRoot,
      USERPROFILE: homeRoot,
      TEMP: tempRoot,
      TMP: tempRoot,
      TMPDIR: tempRoot,
      GPT_AUDIO_WORKSPACE_ROOT: workspaceRoot,
    };
    for (const name of ["SystemRoot", "WINDIR"]) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }

    await run({
      installedRoot: checkoutPluginFromIndex(
        projectRoot,
        "plugins/gpt-audio",
        path.join(temporaryRoot, "checkout"),
      ),
      workspaceRoot,
      pluginDataRoot,
      env,
    });
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

const REQUESTS = [
  {
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "installed-plugin-test", version: "1.0.0" },
    },
  },
  { method: "notifications/initialized" },
  { id: 2, method: "tools/list" },
  { id: 3, method: "tools/call", params: { name: "get_status", arguments: {} } },
];

interface Session {
  /** The results of the requests above, by their id. */
  readonly results: ReadonlyMap<
    unknown,
    Readonly<Record<string, unknown>> | undefined
  >;
  readonly log: string;
}

/** Fails if anything but JSON-RPC is on standard output. */
async function runSession(
  installedRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<Session> {
  const child = spawn(process.execPath, ["dist/server.mjs"], {
    cwd: installedRoot,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 30_000,
    windowsHide: true,
  });
  child.stdin.on("error", () => undefined);
  let log = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => (log += chunk));
  const closed = once(child, "close");

  try {
    for (const request of REQUESTS) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`);
    }
    const results = new Map<unknown, JsonRpcMessage["result"]>();
    for await (const line of createInterface({ input: child.stdout })) {
      const message = parseJsonRpcLine(line);
      if (message.id === undefined) continue;
      assert.equal(message.error, undefined, line);
      results.set(message.id, message.result);
      if (message.id === 3) child.stdin.end();
    }
    assert.deepEqual(await closed, [0, null], log);
    return { results, log };
  } finally {
    child.kill();
  }
}

function statusOf({ results }: Session): Readonly<Record<string, unknown>> {
  const result = results.get(3);
  assert.ok(result);
  assert.equal(result["isError"], undefined);
  return result["structuredContent"] as Readonly<Record<string, unknown>>;
}

test("the Git index holds exactly the files of an installed gpt-audio", async () => {
  assert.deepEqual(
    listIndexedPluginFiles(projectRoot, "plugins/gpt-audio"),
    definition.distributionFiles,
  );
  await withInstallation(async ({ installedRoot }) => {
    for (const absent of [
      "src",
      "node_modules",
      path.join(".claude-plugin", "marketplace.json"),
    ]) {
      assert.equal(existsSync(path.join(installedRoot, absent)), false, absent);
    }
  });
});

test("the installed bundle does not name its source checkout", async () => {
  await withInstallation(async ({ installedRoot }) => {
    const bundle = await readFile(
      path.join(installedRoot, "dist", "server.mjs"),
      "utf8",
    );
    assert.equal(
      normalizePaths(bundle).includes(normalizePaths(projectRoot)),
      false,
    );
  });
});

test("the installed server answers without node_modules and without Codex", async () => {
  await withInstallation(async (installation) => {
    const { installedRoot, workspaceRoot, pluginDataRoot, env } = installation;
    const session = await runSession(installedRoot, {
      ...env,
      GPT_AUDIO_PLUGIN_DATA: pluginDataRoot,
    });

    assert.deepEqual(session.results.get(1)?.["serverInfo"], {
      name: "gpt-audio",
      version: definition.version,
    });
    const tools = session.results.get(2)?.["tools"] as { name: string }[];
    assert.deepEqual(tools.map(({ name }) => name).sort(), [
      "fetch_audio_result",
      "generate_audio",
      "get_status",
    ]);

    const status = statusOf(session);
    assert.equal(status["codex_found"], false);
    assert.equal(status["codex_version"], null);
    assert.equal(status["login_method"], "unknown");
    assert.equal(status["codex_path_configured"], false);
    assert.deepEqual(status["invalid_settings"], []);
    assert.deepEqual(status["workspace_roots"], [workspaceRoot]);
    assert.equal(status["journal_readable"], true);
    assert.deepEqual(status["recent_runs"], []);
    assert.equal(status["server_version"], definition.version);

    const log = normalizePaths(session.log);
    assert.equal(log.includes(normalizePaths(installedRoot)), false);
    assert.equal(log.includes(normalizePaths(workspaceRoot)), false);

    const withoutData = statusOf(await runSession(installedRoot, env));
    assert.equal(withoutData["codex_found"], false);
    assert.deepEqual(withoutData["invalid_settings"], []);
    assert.equal(withoutData["journal_readable"], false);
    assert.deepEqual(withoutData["recent_runs"], []);
  });
});
