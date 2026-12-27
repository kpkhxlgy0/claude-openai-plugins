import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  inspectCodex,
  parseCodexVersion,
  parseLoginStatus,
  type CodexInspection,
} from "../../src/gpt-audio/codex/inspect.ts";
import type { QuickResult } from "../../src/gpt-audio/codex/run.ts";
import {
  prepareFakeCodex,
  type FakeCodexPlan,
} from "./helpers/fake-codex.ts";

const VERSION = { stdout: "codex-cli 0.180.0\n" };

async function inspectFake(
  plan: FakeCodexPlan,
  timeoutMs?: number,
): Promise<CodexInspection> {
  const directory = await mkdtemp(path.join(tmpdir(), "gpt-audio-test-"));
  try {
    const { command, env } = await prepareFakeCodex(directory, plan);
    return await inspectCodex(command, env, timeoutMs);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

test("parseCodexVersion takes the first version number", () => {
  assert.equal(parseCodexVersion("codex-cli 0.180.0\n"), "0.180.0");
  assert.equal(parseCodexVersion("codex-cli 0.181.0-alpha.2\n"), "0.181.0-alpha.2");
  assert.equal(parseCodexVersion("codex 1.2.3 (built with 4.5.6)"), "1.2.3");
  for (const output of ["", "codex-cli\n", "codex-cli 0.180\n"]) {
    assert.equal(parseCodexVersion(output), null, output);
  }
});

test("parseCodexVersion takes nothing longer than 32 characters for a version", () => {
  const longest = `0.180.0-${"a".repeat(24)}`;
  assert.equal(longest.length, 32);
  assert.equal(parseCodexVersion(`codex-cli ${longest}\n`), longest);
  // Not cut to a part that would look like a version, either.
  assert.equal(parseCodexVersion(`codex-cli ${longest}a\n`), null);
  assert.equal(parseCodexVersion(`codex-cli ${"1".repeat(30)}.2.3\n`), null);
});

test("parseLoginStatus reads both streams and trusts only a finished command", () => {
  const finished: QuickResult = {
    exitCode: 0,
    stdout: "",
    stderr: "",
    timedOut: false,
  };
  const chatgpt = "Logged in using ChatGPT\n";
  const apiKey = "API key configured\n";
  const none = "Not logged in\n";
  for (const [change, expected] of [
    [{ stderr: chatgpt }, "chatgpt"],
    [{ stdout: chatgpt }, "chatgpt"],
    [{ stderr: apiKey }, "api_key"],
    [{ stderr: none, exitCode: 1 }, "none"],
    [{ stderr: none }, "none"],
    [{ stderr: chatgpt, exitCode: 1 }, "unknown"],
    [{ stderr: apiKey, exitCode: 1 }, "unknown"],
    [{ stderr: chatgpt, exitCode: null }, "unknown"],
    [{ stderr: chatgpt, timedOut: true }, "unknown"],
    [{ stderr: none, exitCode: null, timedOut: true }, "unknown"],
    [{}, "unknown"],
  ] as const) {
    assert.equal(
      parseLoginStatus({ ...finished, ...change }),
      expected,
      JSON.stringify(change),
    );
  }
});

for (const { loginMethod, login } of [
  { loginMethod: "chatgpt", login: { stderr: "Logged in using ChatGPT\n" } },
  { loginMethod: "api_key", login: { stderr: "API key configured\n" } },
  { loginMethod: "none", login: { stderr: "Not logged in\n", exitCode: 1 } },
  { loginMethod: "unknown", login: { stderr: "Something else\n" } },
] as const) {
  test(`inspectCodex reports the login method ${loginMethod}`, async () => {
    assert.deepEqual(await inspectFake({ version: VERSION, login }), {
      version: "0.180.0",
      loginMethod,
    });
  });
}

test("inspectCodex does not wait for a login status that hangs", async () => {
  const startedAt = performance.now();
  const { loginMethod } = await inspectFake(
    {
      version: VERSION,
      login: { stderr: "Logged in using ChatGPT\n", hangMs: 60_000 },
    },
    300,
  );
  assert.equal(loginMethod, "unknown");
  assert.ok(performance.now() - startedAt < 10_000);
});

test("inspectCodex reports no version when the command fails or hangs", async () => {
  // A launcher that cannot start Codex may print the version of something else.
  const failed = await inspectFake({
    version: { stdout: "Node.js v22.1.0\n", exitCode: 1 },
  });
  assert.equal(failed.version, null);

  const hanging = await inspectFake(
    { version: { ...VERSION, hangMs: 60_000 } },
    300,
  );
  assert.equal(hanging.version, null);
});

test("inspectCodex survives a Codex that cannot be started", async () => {
  const file = path.join(tmpdir(), "gpt-audio-test-missing", "codex.exe");
  assert.deepEqual(
    await inspectCodex({ file, prefixArgs: [], viaCmd: false }, process.env),
    { version: null, loginMethod: "unknown" },
  );
});

test("inspectCodex keeps what login status prints to itself", async () => {
  const fragment = "KEY-FRAGMENT-7f3a";
  const inspection = await inspectFake({
    version: VERSION,
    login: {
      stdout: `${fragment}\n`,
      stderr: `Logged in using an API key - ${fragment}\n`,
    },
  });
  assert.equal(inspection.loginMethod, "api_key");
  assert.ok(!JSON.stringify(inspection).includes(fragment));
  assert.deepEqual(Object.keys(inspection).sort(), ["loginMethod", "version"]);
});
