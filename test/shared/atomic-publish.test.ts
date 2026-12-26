import assert from "node:assert/strict";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AppError, type SharedErrorCode } from "../../src/shared/errors.ts";
import {
  assertOutputExtension,
  publishBytes,
  resolvePublicationOperations,
} from "../../src/shared/files/atomic-publish.ts";
import { WorkspacePaths } from "../../src/shared/files/workspace-paths.ts";
import { WorkspaceRootRegistry } from "../../src/shared/files/workspace-roots.ts";

const TEMP_PREFIX = ".atomic-publish-test-";
const BYTES = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x1a, 0x80]);

async function withWorkspace(
  fn: (paths: WorkspacePaths) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "atomic-publish-"));
  try {
    const registry = new WorkspaceRootRegistry();
    await registry.replace([root]);
    await fn(new WorkspacePaths(registry));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

function isAppError(
  code: SharedErrorCode,
  message: string,
): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, code);
    assert.equal(error.message, `${code}: ${message}`);
    return true;
  };
}

function unexpectedValidation(): never {
  assert.fail("validateStored must not run");
}

test("publishBytes validates the stored bytes before linking them into place", async () => {
  await withWorkspace(async (paths) => {
    const output = await paths.resolveOutput("outputs/result.bin");
    const defaults = resolvePublicationOperations();
    const steps: string[] = [];
    const info = { label: "validated" };

    const published = await publishBytes(
      {
        output,
        bytes: BYTES,
        tempPrefix: TEMP_PREFIX,
        async validateStored(stored) {
          steps.push("validate");
          assert.notEqual(stored, BYTES);
          assert.deepEqual(stored, BYTES);
          await assert.rejects(() => access(output.absolutePath), { code: "ENOENT" });
          return info;
        },
      },
      resolvePublicationOperations({
        async writeAndFlushTemporary(handle, bytes) {
          steps.push("write");
          await defaults.writeAndFlushTemporary(handle, bytes);
        },
        async createPublicationLink(tempPath, finalPath) {
          steps.push("link");
          await defaults.createPublicationLink(tempPath, finalPath);
        },
        async removeTemporary(tempPath) {
          steps.push("remove");
          await defaults.removeTemporary(tempPath);
        },
      }),
    );

    assert.deepEqual(steps, ["write", "validate", "link", "remove"]);
    assert.deepEqual(published, {
      relativePath: "outputs/result.bin",
      absolutePath: output.absolutePath,
      filename: "result.bin",
      info: { label: "validated" },
      sizeBytes: BYTES.length,
      warnings: [],
    });
    assert.equal(published.info, info);
    assert.deepEqual(await readFile(output.absolutePath), BYTES);
    assert.deepEqual(await readdir(output.parentPath), ["result.bin"]);
  });
});

test("publishBytes leaves an existing destination untouched", async () => {
  await withWorkspace(async (paths) => {
    const output = await paths.resolveOutput("outputs/existing.bin");
    const existing = Buffer.from("existing destination");
    await mkdir(output.parentPath, { recursive: true });
    await writeFile(output.absolutePath, existing);

    await assert.rejects(
      () =>
        publishBytes(
          {
            output,
            bytes: BYTES,
            tempPrefix: TEMP_PREFIX,
            validateStored: unexpectedValidation,
          },
          resolvePublicationOperations(),
        ),
      isAppError("OUTPUT_EXISTS", "Output path already exists"),
    );
    assert.deepEqual(await readFile(output.absolutePath), existing);
    assert.deepEqual(await readdir(output.parentPath), ["existing.bin"]);
  });
});

test("publishBytes rethrows a validation error as is and publishes nothing", async () => {
  await withWorkspace(async (paths) => {
    const output = await paths.resolveOutput("outputs/invalid.bin");
    const failure = new Error("stored bytes rejected");

    for (const validateStored of [
      () => {
        throw failure;
      },
      () => Promise.reject(failure),
    ]) {
      await assert.rejects(
        () =>
          publishBytes(
            { output, bytes: BYTES, tempPrefix: TEMP_PREFIX, validateStored },
            resolvePublicationOperations(),
          ),
        (error: unknown) => error === failure,
      );
      assert.deepEqual(await readdir(output.parentPath), []);
    }
  });
});

test("publishBytes creates nothing when the signal is already aborted", async () => {
  await withWorkspace(async (paths) => {
    const output = await paths.resolveOutput("outputs/aborted.bin");
    const signal = AbortSignal.abort();

    await assert.rejects(
      () =>
        publishBytes(
          {
            output,
            bytes: BYTES,
            tempPrefix: TEMP_PREFIX,
            validateStored: unexpectedValidation,
            signal,
          },
          resolvePublicationOperations(),
        ),
      (error: unknown) =>
        error instanceof DOMException &&
        error.name === "AbortError" &&
        error === signal.reason,
    );
    assert.deepEqual(await readdir(output.root.canonicalPath), []);
  });
});

test("publishBytes reports a destination that appears at link time and cleans up", async () => {
  await withWorkspace(async (paths) => {
    const output = await paths.resolveOutput("outputs/raced.bin");

    await assert.rejects(
      () =>
        publishBytes(
          {
            output,
            bytes: BYTES,
            tempPrefix: TEMP_PREFIX,
            validateStored: () => undefined,
          },
          resolvePublicationOperations({
            async createPublicationLink() {
              throw Object.assign(new Error("simulated race"), { code: "EEXIST" });
            },
          }),
        ),
      isAppError("OUTPUT_EXISTS", "Output path already exists"),
    );
    assert.deepEqual(await readdir(output.parentPath), []);
  });
});

test("publishBytes rechecks the parent after validation and never links through a swapped directory", async (t) => {
  await withWorkspace(async (paths) => {
    const output = await paths.resolveOutput("swapped/result.bin");
    const movedInside = path.join(output.root.canonicalPath, "swapped-original");
    const outside = await mkdtemp(path.join(tmpdir(), "atomic-publish-outside-"));
    try {
      const defaults = resolvePublicationOperations();
      let linkCalls = 0;
      let swapFailure: unknown;

      const failure = await publishBytes(
        {
          output,
          bytes: BYTES,
          tempPrefix: TEMP_PREFIX,
          async validateStored() {
            await rename(output.parentPath, movedInside);
            try {
              await symlink(
                outside,
                output.parentPath,
                process.platform === "win32" ? "junction" : "dir",
              );
            } catch (error) {
              await rename(movedInside, output.parentPath);
              swapFailure = error;
              throw error;
            }
          },
        },
        resolvePublicationOperations({
          async createPublicationLink(tempPath, finalPath) {
            linkCalls += 1;
            await defaults.createPublicationLink(tempPath, finalPath);
          },
        }),
      ).then(
        () => assert.fail("Expected the swapped parent to be rejected"),
        (error: unknown) => error,
      );
      if (swapFailure !== undefined) {
        const code = (swapFailure as NodeJS.ErrnoException).code;
        if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP") {
          t.skip(`directory links unavailable: ${code}`);
          return;
        }
        throw swapFailure;
      }

      isAppError(
        "PATH_OUTSIDE_WORKSPACE",
        "Output parent contains an unsafe path component",
      )(failure);
      assert.equal(linkCalls, 0);
      assert.deepEqual(await readdir(outside), []);
      // Cleanup uses the original path, which now leads outside, so the
      // temporary file stays behind in the moved directory. Nothing else does.
      const [tempName = "", ...others] = await readdir(movedInside);
      assert.equal(tempName.startsWith(TEMP_PREFIX), true);
      assert.deepEqual(others, []);
    } finally {
      await rm(outside, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

test("publishBytes succeeds with a warning when the temporary file cannot be removed", async () => {
  await withWorkspace(async (paths) => {
    const output = await paths.resolveOutput("outputs/pending.bin");
    let removals = 0;
    const deferred: (() => Promise<void>)[] = [];

    const published = await publishBytes(
      {
        output,
        bytes: BYTES,
        tempPrefix: TEMP_PREFIX,
        validateStored: () => "validated",
      },
      resolvePublicationOperations({
        async removeTemporary() {
          removals += 1;
          throw Object.assign(new Error("simulated sharing violation"), {
            code: "EPERM",
          });
        },
        deferCleanup(task) {
          deferred.push(task);
        },
      }),
    );

    assert.equal(published.info, "validated");
    assert.deepEqual(published.warnings, ["TEMP_CLEANUP_PENDING"]);
    assert.equal(removals, 3);
    assert.equal(deferred.length, 1);
    assert.deepEqual(await readFile(output.absolutePath), BYTES);
  });
});

test("publishBytes names the temporary file after tempPrefix", async () => {
  await withWorkspace(async (paths) => {
    const output = await paths.resolveOutput("outputs/prefixed.bin");
    const defaults = resolvePublicationOperations();
    const tempPaths: string[] = [];
    let entriesDuringWrite: string[] = [];

    await publishBytes(
      {
        output,
        bytes: BYTES,
        tempPrefix: ".probe-",
        validateStored: () => undefined,
      },
      resolvePublicationOperations({
        async writeAndFlushTemporary(handle, bytes) {
          entriesDuringWrite = await readdir(output.parentPath);
          await defaults.writeAndFlushTemporary(handle, bytes);
        },
        async createPublicationLink(tempPath, finalPath) {
          tempPaths.push(tempPath);
          await defaults.createPublicationLink(tempPath, finalPath);
        },
        async removeTemporary(tempPath) {
          tempPaths.push(tempPath);
          await defaults.removeTemporary(tempPath);
        },
      }),
    );

    assert.equal(entriesDuringWrite.length, 1);
    const [tempName = ""] = entriesDuringWrite;
    assert.match(tempName, /^\.probe-[0-9a-f]{24}\.tmp$/);
    const tempPath = path.join(output.parentPath, tempName);
    assert.deepEqual(tempPaths, [tempPath, tempPath]);
  });
});

test("assertOutputExtension accepts listed extensions only and uses the given message", async () => {
  await withWorkspace(async (paths) => {
    const message = "Extension must be .aaa or .bbb";
    for (const name of ["listed.aaa", "listed.bbb", "listed.BBB"]) {
      const output = await paths.resolveOutput(name);
      assertOutputExtension(output, [".aaa", ".bbb"], message);
    }
    for (const name of ["other.ccc", "none", "listed.aaa.ccc"]) {
      const output = await paths.resolveOutput(name);
      assert.throws(
        () => assertOutputExtension(output, [".aaa", ".bbb"], message),
        isAppError("INVALID_INPUT", message),
        name,
      );
    }
  });
});
