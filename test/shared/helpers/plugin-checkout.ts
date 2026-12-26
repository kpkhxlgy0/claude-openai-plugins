import { execFileSync } from "node:child_process";
import path from "node:path";

function listIndexedPaths(projectRoot: string, pluginRoot: string): string {
  return execFileSync("git", ["ls-files", "-z", "--", pluginRoot], {
    cwd: projectRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Sorted plugin-relative paths of the Git-index files under `pluginRoot`. */
export function listIndexedPluginFiles(
  projectRoot: string,
  pluginRoot: string,
): string[] {
  return listIndexedPaths(projectRoot, pluginRoot)
    .split("\0")
    .filter(Boolean)
    .map((file) => path.posix.relative(pluginRoot, file))
    .sort();
}

/**
 * Checks out only the Git-index files under `pluginRoot` into `targetRoot`,
 * the way a marketplace install copies a plugin directory without the rest of
 * the repository. Returns the absolute root of the installed plugin.
 */
export function checkoutPluginFromIndex(
  projectRoot: string,
  pluginRoot: string,
  targetRoot: string,
): string {
  const absoluteTarget = path.resolve(targetRoot);
  const prefix = `${absoluteTarget.replaceAll("\\", "/")}/`;
  execFileSync(
    "git",
    ["checkout-index", "-z", "--stdin", `--prefix=${prefix}`],
    {
      cwd: projectRoot,
      input: listIndexedPaths(projectRoot, pluginRoot),
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  return path.join(absoluteTarget, pluginRoot);
}
