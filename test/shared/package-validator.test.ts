import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PLUGINS } from "../../scripts/plugins.mjs";

const projectRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

function isolatedGitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ]) {
    delete env[name];
  }
  return env;
}

function runGit(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): string {
  return execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function writeGitBlob(
  cwd: string,
  contents: string,
  env: NodeJS.ProcessEnv,
): string {
  return execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd,
    env,
    input: contents,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

async function copyTrackedWorkingTree(destination: string): Promise<void> {
  const tracked = runGit(projectRoot, [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    ".",
  ])
    .split("\0")
    .filter(Boolean);

  for (const relativePath of tracked) {
    const target = path.join(destination, relativePath);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, await readFile(path.join(projectRoot, relativePath)));
  }
}

async function linkDevelopmentDependencies(fixtureRoot: string): Promise<void> {
  await symlink(
    path.join(projectRoot, "node_modules"),
    path.join(fixtureRoot, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

test("package validator rejects invalid candidate files staged only in the Git index", async () => {
  const fixtureRoot = await mkdtemp(
    path.join(tmpdir(), "gpt-image-validator-index-"),
  );
  const gitEnv = isolatedGitEnvironment();

  try {
    await copyTrackedWorkingTree(fixtureRoot);
    runGit(fixtureRoot, ["init", "--quiet"], gitEnv);
    runGit(fixtureRoot, ["add", "--all", "--force", "--", "."], gitEnv);
    await linkDevelopmentDependencies(fixtureRoot);

    const pluginPath = path.join(
      fixtureRoot,
      "plugins",
      "gpt-image",
      ".claude-plugin",
      "plugin.json",
    );
    const safePlugin = await readFile(pluginPath, "utf8");
    const stagedPlugin = JSON.parse(safePlugin);
    stagedPlugin.userConfig.openai_api_key.required = true;
    await writeFile(pluginPath, `${JSON.stringify(stagedPlugin, null, 2)}\n`);
    runGit(
      fixtureRoot,
      ["add", "--", "plugins/gpt-image/.claude-plugin/plugin.json"],
      gitEnv,
    );
    await writeFile(pluginPath, safePlugin);

    const skillPath = path.join(
      fixtureRoot,
      "plugins",
      "gpt-image",
      "skills",
      "gpt-image",
      "SKILL.md",
    );
    const safeSkill = await readFile(skillPath, "utf8");
    const credentialShapedValue = "unsafe" + "_candidate_1234567890";
    await writeFile(
      skillPath,
      `${safeSkill}\nOPENAI_API_KEY=${credentialShapedValue}\n`,
    );
    runGit(
      fixtureRoot,
      ["add", "--", "plugins/gpt-image/skills/gpt-image/SKILL.md"],
      gitEnv,
    );
    await writeFile(skillPath, safeSkill);

    const distPath = path.join(
      fixtureRoot,
      "plugins",
      "gpt-image",
      "dist",
      "server.mjs",
    );
    const safeDist = await readFile(distPath);
    await writeFile(distPath, "this is not valid JavaScript\n");
    runGit(
      fixtureRoot,
      ["add", "--", "plugins/gpt-image/dist/server.mjs"],
      gitEnv,
    );
    await writeFile(distPath, safeDist);

    const result = spawnSync(
      process.execPath,
      ["scripts/validate-package.mjs"],
      {
        cwd: fixtureRoot,
        env: gitEnv,
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;

    assert.notEqual(
      result.status,
      0,
      `validator accepted index metadata that differs from the safe working tree:\n${output}`,
    );
    assert.match(
      output,
      /plugins\/gpt-image\/\.claude-plugin\/plugin\.json must define the exact optional-at-startup sensitive API-key configuration/,
    );
    assert.match(
      output,
      /tracked file contains a credential-shaped assignment: plugins\/gpt-image\/skills\/gpt-image\/SKILL\.md/,
    );
    assert.match(
      output,
      /plugins\/gpt-image\/dist\/server\.mjs must pass node --check/,
    );
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("package validator rejects an indexed bundle that diverges from indexed sources", async () => {
  const fixtureRoot = await mkdtemp(
    path.join(tmpdir(), "gpt-image-validator-bundle-"),
  );
  const gitEnv = isolatedGitEnvironment();

  try {
    await copyTrackedWorkingTree(fixtureRoot);
    runGit(fixtureRoot, ["init", "--quiet"], gitEnv);
    runGit(fixtureRoot, ["add", "--all", "--force", "--", "."], gitEnv);
    await linkDevelopmentDependencies(fixtureRoot);

    const baseline = spawnSync(
      process.execPath,
      ["scripts/validate-package.mjs"],
      {
        cwd: fixtureRoot,
        env: gitEnv,
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    const baselineOutput = `${baseline.stdout ?? ""}\n${baseline.stderr ?? ""}`;
    assert.equal(
      baseline.status,
      0,
      `validator rejected a clean bundle built from indexed sources:\n${baselineOutput}`,
    );

    const distPath = path.join(
      fixtureRoot,
      "plugins",
      "gpt-image",
      "dist",
      "server.mjs",
    );
    const safeDist = await readFile(distPath, "utf8");
    await writeFile(
      distPath,
      `${safeDist}\nvoid "staged-only-bundle-divergence";\n`,
    );
    runGit(
      fixtureRoot,
      ["add", "--", "plugins/gpt-image/dist/server.mjs"],
      gitEnv,
    );
    await writeFile(distPath, safeDist);

    const result = spawnSync(
      process.execPath,
      ["scripts/validate-package.mjs"],
      {
        cwd: fixtureRoot,
        env: gitEnv,
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;

    assert.notEqual(
      result.status,
      0,
      `validator accepted an indexed bundle that differs from indexed source:\n${output}`,
    );
    assert.match(
      output,
      /plugins\/gpt-image\/dist\/server\.mjs must match the deterministic build from indexed sources/,
    );
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("Git-index blobs are read by object ID even when a path resembles stage syntax", async () => {
  const fixtureRoot = await mkdtemp(
    path.join(tmpdir(), "gpt-image-index-reader-"),
  );
  const gitEnv = isolatedGitEnvironment();

  try {
    runGit(fixtureRoot, ["init", "--quiet"], gitEnv);
    const ambiguousBlob = writeGitBlob(
      fixtureRoot,
      "ambiguous-path-index-blob\n",
      gitEnv,
    );

    const {
      parseGitIndexEntries,
      readGitBlobText,
    } = await import("../../scripts/git-index.mjs");
    const entries = parseGitIndexEntries(
      `100644 ${ambiguousBlob} 0\t0:leak.txt\0`,
    );
    assert.deepEqual(entries, [
      {
        mode: "100644",
        objectId: ambiguousBlob,
        stage: 0,
        path: "0:leak.txt",
      },
    ]);
    assert.equal(
      readGitBlobText(fixtureRoot, ambiguousBlob, gitEnv),
      "ambiguous-path-index-blob\n",
    );
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

interface ValidatorFixture {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
}

async function stageFile(
  fixture: ValidatorFixture,
  relativePath: string,
  contents: string,
): Promise<void> {
  const target = path.join(fixture.root, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, contents);
  runGit(fixture.root, ["add", "--force", "--", relativePath], fixture.env);
}

async function stageEditedJson(
  fixture: ValidatorFixture,
  relativePath: string,
  edit: (value: any) => void,
): Promise<void> {
  const value = JSON.parse(
    await readFile(path.join(fixture.root, relativePath), "utf8"),
  );
  edit(value);
  await stageFile(
    fixture,
    relativePath,
    `${JSON.stringify(value, null, 2)}\n`,
  );
}

const gptImage = PLUGINS.find(({ name }) => name === "gpt-image");
assert.ok(gptImage);

const validatorCases: readonly {
  readonly title: string;
  readonly change?: (fixture: ValidatorFixture) => Promise<void> | void;
  /** Text the validator must print; omitted when it must accept the fixture. */
  readonly rejection?: string;
}[] = [
  { title: "accepts an unchanged checkout" },
  {
    title: "rejects an extra file in a plugin directory",
    change: (fixture) =>
      stageFile(fixture, "plugins/gpt-image/notes.txt", "notes\n"),
    rejection:
      "plugins/gpt-image must contain exactly its distribution files; unexpected: notes.txt",
  },
  {
    title: "rejects a plugin directory that lacks a distribution file",
    change: (fixture) => {
      runGit(
        fixture.root,
        ["rm", "--cached", "--quiet", "--", "plugins/gpt-image/commands/setup.md"],
        fixture.env,
      );
    },
    rejection:
      "plugins/gpt-image must contain exactly its distribution files; missing: commands/setup.md",
  },
  {
    title: "accepts another test under a test dist directory",
    change: (fixture) =>
      stageFile(
        fixture,
        "test/gpt-image/dist/extra-case.test.ts",
        'import test from "node:test";\n\ntest("extra case", () => {});\n',
      ),
  },
  {
    title: "rejects a bundle at the repository root",
    change: (fixture) => stageFile(fixture, "dist/server.mjs", "export {};\n"),
    rejection: "unexpected tracked dist file: dist/server.mjs",
  },
  {
    title: "rejects a tracked file in a directory of generated audio",
    change: (fixture) =>
      stageFile(fixture, "generated-audio/gpt-audio/sound.wav", "sound\n"),
    rejection:
      "generated audio must not be tracked: generated-audio/gpt-audio/sound.wav",
  },
  {
    title: "rejects another version in the plugin manifest",
    change: (fixture) =>
      stageEditedJson(
        fixture,
        "plugins/gpt-image/.claude-plugin/plugin.json",
        (plugin) => {
          plugin.version = "9.9.9";
        },
      ),
    rejection:
      `gpt-image version must be exactly ${gptImage.version} in plugins/gpt-image/.claude-plugin/plugin.json`,
  },
  {
    title: "rejects another version in the marketplace entry",
    change: (fixture) =>
      stageEditedJson(
        fixture,
        ".claude-plugin/marketplace.json",
        (marketplace) => {
          marketplace.plugins[0].version = "9.9.9";
        },
      ),
    rejection:
      `gpt-image version must be exactly ${gptImage.version} in .claude-plugin/marketplace.json`,
  },
  {
    title: "rejects another version in the plugin source",
    change: async (fixture) => {
      const entrypoint = "src/gpt-image/index.ts";
      const source = await readFile(
        path.join(fixture.root, entrypoint),
        "utf8",
      );
      const edited = source.replace(
        /const SERVER_VERSION = "[^"]*";/,
        'const SERVER_VERSION = "9.9.9";',
      );
      assert.notEqual(edited, source);
      await stageFile(fixture, entrypoint, edited);
    },
    rejection:
      `gpt-image version must be exactly ${gptImage.version} in src/gpt-image/index.ts`,
  },
  {
    title: "rejects a marketplace source other than the plugin directory",
    change: (fixture) =>
      stageEditedJson(
        fixture,
        ".claude-plugin/marketplace.json",
        (marketplace) => {
          marketplace.plugins[0].source = "./";
        },
      ),
    rejection:
      'marketplace plugin gpt-image source must be "./plugins/gpt-image"',
  },
  {
    title: "rejects a plugin version in the root package.json",
    change: (fixture) =>
      stageEditedJson(fixture, "package.json", (pkg) => {
        pkg.version = gptImage.version;
      }),
    rejection: "package.json version must be exactly 0.0.0",
  },
  {
    title: "rejects another name in the lockfile",
    change: (fixture) =>
      stageEditedJson(fixture, "package-lock.json", (lock) => {
        lock.name = "another-name";
      }),
    rejection: "package-lock.json name must match package.json",
  },
  {
    title: "rejects a bundle that imports a package at runtime",
    change: async (fixture) => {
      const bundle = "plugins/gpt-image/dist/server.mjs";
      const contents = await readFile(path.join(fixture.root, bundle), "utf8");
      await stageFile(fixture, bundle, `import "left-pad";\n${contents}`);
    },
    rejection:
      "plugins/gpt-image/dist/server.mjs contains a non-builtin runtime import: left-pad",
  },
];

for (const { title, change, rejection } of validatorCases) {
  test(`package validator ${title}`, async () => {
    const fixture: ValidatorFixture = {
      root: await mkdtemp(path.join(tmpdir(), "plugin-validator-case-")),
      env: isolatedGitEnvironment(),
    };

    try {
      await copyTrackedWorkingTree(fixture.root);
      runGit(fixture.root, ["init", "--quiet"], fixture.env);
      runGit(
        fixture.root,
        ["add", "--all", "--force", "--", "."],
        fixture.env,
      );
      await linkDevelopmentDependencies(fixture.root);
      await change?.(fixture);

      const result = spawnSync(
        process.execPath,
        ["scripts/validate-package.mjs"],
        {
          cwd: fixture.root,
          env: fixture.env,
          encoding: "utf8",
          timeout: 120_000,
        },
      );
      const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;

      if (rejection === undefined) {
        assert.equal(result.status, 0, output);
        assert.match(output, /validate: package ok/);
      } else {
        assert.equal(result.status, 1, output);
        assert.ok(
          output.includes(rejection),
          `validator must report ${JSON.stringify(rejection)}:\n${output}`,
        );
      }
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
}

test("package validator rejects non-regular and unmerged Git-index entries", async () => {
  const fixtureRoot = await mkdtemp(
    path.join(tmpdir(), "gpt-image-validator-index-mode-"),
  );
  const gitEnv = isolatedGitEnvironment();

  try {
    await copyTrackedWorkingTree(fixtureRoot);
    runGit(fixtureRoot, ["init", "--quiet"], gitEnv);
    runGit(fixtureRoot, ["add", "--all", "--force", "--", "."], gitEnv);
    await linkDevelopmentDependencies(fixtureRoot);

    const linkBlob = writeGitBlob(fixtureRoot, "LICENSE", gitEnv);
    runGit(
      fixtureRoot,
      [
        "update-index",
        "--add",
        "--cacheinfo",
        "120000",
        linkBlob,
        "plugins/gpt-image/README.md",
      ],
      gitEnv,
    );
    const linkResult = spawnSync(
      process.execPath,
      ["scripts/validate-package.mjs"],
      {
        cwd: fixtureRoot,
        env: gitEnv,
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    const linkOutput = `${linkResult.stdout ?? ""}\n${linkResult.stderr ?? ""}`;
    assert.notEqual(linkResult.status, 0, linkOutput);
    assert.match(
      linkOutput,
      /unsupported Git-index mode 120000: plugins\/gpt-image\/README\.md/,
    );

    runGit(
      fixtureRoot,
      ["update-index", "--force-remove", "--", "plugins/gpt-image/README.md"],
      gitEnv,
    );
    const baseBlob = writeGitBlob(fixtureRoot, "base README\n", gitEnv);
    const indexInfo = `100644 ${baseBlob} 1\tplugins/gpt-image/README.md\0`;
    execFileSync("git", ["update-index", "-z", "--index-info"], {
      cwd: fixtureRoot,
      env: gitEnv,
      input: indexInfo,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const unmergedResult = spawnSync(
      process.execPath,
      ["scripts/validate-package.mjs"],
      {
        cwd: fixtureRoot,
        env: gitEnv,
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    const unmergedOutput = `${unmergedResult.stdout ?? ""}\n${unmergedResult.stderr ?? ""}`;
    assert.notEqual(unmergedResult.status, 0, unmergedOutput);
    assert.match(
      unmergedOutput,
      /Git-index entry must be unique stage 0: plugins\/gpt-image\/README\.md/,
    );
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("package validator approves only the exact XML identifier literals on www.w3.org", async () => {
  const fixtureRoot = await mkdtemp(
    path.join(tmpdir(), "gpt-image-validator-identifiers-"),
  );
  const gitEnv = isolatedGitEnvironment();
  const approvedIdentifiers = [
    "http://www.w3.org/2000/svg",
    "http://www.w3.org/1999/xlink",
    "http://www.w3.org/1999/xhtml",
    "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd",
    "http://www.w3.org/TR/2001/REC-SVG-20010904/DTD/svg10.dtd",
  ];
  const svgNamespace = approvedIdentifiers[0]!;
  // Derived at runtime so this scanned file contains only approved literals.
  const otherHostUrls = [
    `${svgNamespace}/extension`,
    new URL("/1998/Math/MathML", svgNamespace).href,
    svgNamespace.replace("http:", "https:"),
    svgNamespace.toUpperCase(),
  ];

  try {
    await copyTrackedWorkingTree(fixtureRoot);
    await writeFile(
      path.join(fixtureRoot, "src", "identifier-literals.ts"),
      approvedIdentifiers
        .map((identifier, index) => `export const identifier${index} = "${identifier}";`)
        .join("\n") + "\n",
    );
    for (const [index, url] of otherHostUrls.entries()) {
      await writeFile(
        path.join(fixtureRoot, "test", `other-w3-url-${index}.ts`),
        `export const url = "${url}";\n`,
      );
    }
    runGit(fixtureRoot, ["init", "--quiet"], gitEnv);
    runGit(fixtureRoot, ["add", "--all", "--force", "--", "."], gitEnv);
    await linkDevelopmentDependencies(fixtureRoot);

    const result = spawnSync(
      process.execPath,
      ["scripts/validate-package.mjs"],
      {
        cwd: fixtureRoot,
        env: gitEnv,
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;

    assert.notEqual(result.status, 0, output);
    for (const index of otherHostUrls.keys()) {
      assert.match(
        output,
        new RegExp(`unapproved endpoint URL literal: test/other-w3-url-${index}\\.ts`),
        `${otherHostUrls[index]} must be reported:\n${output}`,
      );
    }
    for (const approvedFile of [
      "src/identifier-literals.ts",
      "src/gpt-image/images/svg.ts",
      "test/gpt-image/helpers/image-fixtures.ts",
      "test/gpt-image/svg-inspection.test.ts",
      "test/shared/package-validator.test.ts",
    ]) {
      assert.ok(
        !output.includes(`unapproved endpoint URL literal: ${approvedFile}`),
        `${approvedFile} must pass the endpoint scan:\n${output}`,
      );
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});
