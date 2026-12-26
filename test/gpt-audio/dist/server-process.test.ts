import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));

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

interface BuiltServer {
  readonly child: ChildProcessWithoutNullStreams;
  send(message: Readonly<Record<string, unknown>>): void;
  /** Resolves with the exit code and the signal; after 30 seconds, it is killed. */
  readonly closed: Promise<unknown[]>;
  /** Everything on standard error so far. */
  readLog(): string;
}

/** Runs the built bundle of the working tree, with no Codex on its PATH. */
async function withBuiltServer(
  run: (server: BuiltServer) => Promise<void>,
): Promise<void> {
  const temporaryRoot = await mkdtemp(
    path.join(tmpdir(), "gpt-audio-server-process-"),
  );
  try {
    const bundle = await readFile(
      path.join(projectRoot, "plugins", "gpt-audio", "dist", "server.mjs"),
      "utf8",
    );
    assert.doesNotMatch(bundle, /^[\t ]+$/m);

    const workspaceRoot = path.join(temporaryRoot, "workspace");
    const emptyRoot = path.join(temporaryRoot, "empty");
    await Promise.all([mkdir(workspaceRoot), mkdir(emptyRoot)]);
    const env: NodeJS.ProcessEnv = {
      // Windows hands down the real PATH, and the Codex on it, if none is given.
      PATH: emptyRoot,
      GPT_AUDIO_WORKSPACE_ROOT: workspaceRoot,
      GPT_AUDIO_PLUGIN_DATA: path.join(temporaryRoot, "plugin-data"),
    };
    for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP"]) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }

    const child = spawn(process.execPath, ["plugins/gpt-audio/dist/server.mjs"], {
      cwd: projectRoot,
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
      await run({
        child,
        send: (message) => {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
        },
        closed,
        readLog: () => log,
      });
    } finally {
      child.kill();
      await closed;
    }
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

const INITIALIZE = {
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "server-process-test", version: "1.0.0" },
  },
};

test("the built server emits JSON-RPC only and exits when its input closes", async () => {
  await withBuiltServer(async ({ child, send, closed, readLog }) => {
    send(INITIALIZE);
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list" });

    const results = new Map<unknown, JsonRpcMessage["result"]>();
    for await (const line of createInterface({ input: child.stdout })) {
      const message = parseJsonRpcLine(line);
      if (message.id === undefined) continue;
      assert.equal(message.error, undefined, line);
      results.set(message.id, message.result);
      if (message.id === 2) child.stdin.end();
    }
    assert.deepEqual(await closed, [0, null], readLog());

    assert.ok(results.get(1));
    const tools = results.get(2)?.["tools"] as { name: string }[];
    assert.deepEqual(tools.map(({ name }) => name).sort(), [
      "fetch_audio_result",
      "generate_audio",
      "get_status",
    ]);
  });
});

test("a broken output keeps its nonzero exit code when the input closes too", async () => {
  // Unlike with gpt-image, a line that cannot be read is no reason to end: the
  // server may be in the middle of a paid run.
  await withBuiltServer(async ({ child, send, closed, readLog }) => {
    child.stdout.destroy();
    send(INITIALIZE);
    child.stdin.end();
    assert.deepEqual(await closed, [1, null], readLog());
  });
});
