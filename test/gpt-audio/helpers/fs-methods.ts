import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";

type Replaceable = Pick<typeof fsPromises, "open" | "rm" | "unlink">;

/** An error like those of node:fs. */
export function systemError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: refused`), { code });
}

/**
 * While `run` runs, a function of node:fs/promises is replaced, also for modules
 * that have imported it by its name.
 */
export async function withFsMethod<Name extends keyof Replaceable>(
  name: Name,
  replace: (original: Replaceable[Name]) => Replaceable[Name],
  run: () => Promise<void>,
): Promise<void> {
  const replacement = replace(fsPromises[name] as Replaceable[Name]);
  const mocked = mock.method(fsPromises, name, replacement as never);
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}
