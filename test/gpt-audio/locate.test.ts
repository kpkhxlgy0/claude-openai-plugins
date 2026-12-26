import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { locateCodex } from "../../src/gpt-audio/codex/locate.ts";
import { ERROR_MESSAGES } from "../../src/gpt-audio/errors.ts";

const { platform } = process;
const onWindows = platform === "win32";
const EXECUTABLE = onWindows ? "codex.exe" : "codex";

const NOT_FOUND = {
  name: "AppError",
  code: "CODEX_NOT_FOUND",
  message: `CODEX_NOT_FOUND: ${ERROR_MESSAGES.CODEX_NOT_FOUND}`,
};

function configInvalid(message: string) {
  return {
    name: "AppError",
    code: "CONFIG_INVALID",
    message: `CONFIG_INVALID: ${message}`,
  };
}

async function withTempDirectory(
  run: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "gpt-audio-test-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Creates an executable file, never started here, and returns its path. */
async function placeFile(...segments: string[]): Promise<string> {
  const file = path.join(...segments);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "", { mode: 0o755 });
  return file;
}

test("a relative configured path is refused", async () => {
  await assert.rejects(
    locateCodex({
      configuredPath: path.join("bin", EXECUTABLE),
      env: process.env,
      platform,
    }),
    configInvalid("codex_path must be an absolute path"),
  );
});

test("a configured path that is not an existing file is not found", async () => {
  await withTempDirectory(async (directory) => {
    const installed = await placeFile(directory, "bin", EXECUTABLE);
    // The configured path is the user's choice: PATH does not replace it.
    const env = { PATH: path.dirname(installed) };
    await mkdir(path.join(directory, "directory.exe"));
    for (const name of ["missing.exe", "directory.exe"]) {
      await assert.rejects(
        locateCodex({
          configuredPath: path.join(directory, name),
          env,
          platform,
        }),
        NOT_FOUND,
        name,
      );
    }
  });
});

test("a configured executable is used as it is", async () => {
  await withTempDirectory(async (directory) => {
    const file = await placeFile(directory, onWindows ? "my-codex.EXE" : "my-codex");
    assert.deepEqual(
      await locateCodex({ configuredPath: file, env: {}, platform }),
      { file, prefixArgs: [], viaCmd: false },
    );
  });
});

test("PATH is searched in order", async () => {
  await withTempDirectory(async (directory) => {
    const empty = path.join(directory, "empty");
    await mkdir(empty);
    const second = await placeFile(directory, "second", EXECUTABLE);
    const third = await placeFile(directory, "third", EXECUTABLE);
    const directories = [empty, path.dirname(second), path.dirname(third)];
    assert.deepEqual(
      await locateCodex({
        env: { PATH: directories.join(path.delimiter) },
        platform,
      }),
      { file: second, prefixArgs: [], viaCmd: false },
    );
  });
});

test("empty and relative PATH entries are skipped", async () => {
  await withTempDirectory(async (directory) => {
    // What an empty entry, "." and "relative" would find from this directory.
    await placeFile(directory, EXECUTABLE);
    await placeFile(directory, "relative", EXECUTABLE);
    const expected = await placeFile(directory, "absolute", EXECUTABLE);
    const entries = ["", ".", "relative"];

    const previous = process.cwd();
    process.chdir(directory);
    try {
      const found = await locateCodex({
        env: {
          PATH: [...entries, path.dirname(expected)].join(path.delimiter),
        },
        platform,
      });
      assert.equal(found.file, expected);
      await assert.rejects(
        locateCodex({ env: { PATH: entries.join(path.delimiter) }, platform }),
        NOT_FOUND,
      );
    } finally {
      process.chdir(previous);
    }
  });
});

test("the PATH variable is found whatever its case", async () => {
  await withTempDirectory(async (directory) => {
    const file = await placeFile(directory, EXECUTABLE);
    const found = await locateCodex({ env: { Path: directory }, platform });
    assert.equal(found.file, file);
  });
});

test("directory names may hold spaces and Chinese characters", async () => {
  await withTempDirectory(async (directory) => {
    const file = await placeFile(directory, "我的 工具", EXECUTABLE);
    for (const options of [
      { env: { PATH: path.dirname(file) } },
      { env: {}, configuredPath: file },
    ]) {
      const found = await locateCodex({ ...options, platform });
      assert.equal(found.file, file);
    }
  });
});

test("Codex is not found without a PATH that holds it", async () => {
  await withTempDirectory(async (directory) => {
    for (const env of [{}, { PATH: "" }, { PATH: directory }]) {
      await assert.rejects(locateCodex({ env, platform }), NOT_FOUND);
    }
  });
});

test("on Windows, codex.exe wins over the launchers next to it", { skip: !onWindows }, async () => {
  await withTempDirectory(async (directory) => {
    const env = { PATH: directory };
    // From the last choice to the first: each new file takes precedence.
    for (const [name, viaCmd] of [
      ["codex.bat", true],
      ["codex.cmd", true],
      ["codex.exe", false],
    ] as const) {
      const file = await placeFile(directory, name);
      assert.deepEqual(await locateCodex({ env, platform }), {
        file,
        prefixArgs: [],
        viaCmd,
      });
    }
  });
});

test("on Windows, an earlier directory wins over a better file type", { skip: !onWindows }, async () => {
  await withTempDirectory(async (directory) => {
    const launcher = await placeFile(directory, "first", "codex.cmd");
    const program = await placeFile(directory, "second", "codex.exe");
    const found = await locateCodex({
      env: {
        PATH: [launcher, program].map((file) => path.dirname(file)).join(";"),
      },
      platform,
    });
    assert.equal(found.file, launcher);
  });
});

test("on Windows, other files named codex do not count, whatever PATHEXT says", { skip: !onWindows }, async () => {
  await withTempDirectory(async (directory) => {
    for (const name of ["codex", "codex.ps1", "codex.js"]) {
      await placeFile(directory, name);
    }
    await assert.rejects(
      locateCodex({ env: { PATH: directory, PATHEXT: ".PS1;.JS" }, platform }),
      NOT_FOUND,
    );
  });
});

test("on Windows, the extension of a configured path decides how it is started", { skip: !onWindows }, async () => {
  await withTempDirectory(async (directory) => {
    for (const name of ["codex.cmd", "codex.CMD", "codex.bat"]) {
      const file = await placeFile(directory, name);
      assert.deepEqual(
        await locateCodex({ configuredPath: file, env: {}, platform }),
        { file, prefixArgs: [], viaCmd: true },
      );
    }
    for (const name of ["codex.ps1", "codex"]) {
      await assert.rejects(
        locateCodex({
          configuredPath: await placeFile(directory, name),
          env: {},
          platform,
        }),
        configInvalid("codex_path must point to an .exe or .cmd file"),
        name,
      );
    }
  });
});

test("outside Windows, a file without execute permission is skipped", { skip: onWindows }, async () => {
  await withTempDirectory(async (directory) => {
    const first = path.join(directory, "first");
    await mkdir(first);
    await writeFile(path.join(first, "codex"), "", { mode: 0o644 });
    const second = await placeFile(directory, "second", "codex");
    const found = await locateCodex({
      env: { PATH: `${first}:${path.dirname(second)}` },
      platform,
    });
    assert.equal(found.file, second);
  });
});
