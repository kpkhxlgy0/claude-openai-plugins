# 两个插件的仓库：搬家和抽公用代码 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把"仓库根就是 `gpt-image` 插件"改成"一个仓库、一个市场 `kpk-plugins`、插件放在 `plugins/` 下"，并把以后 `gpt-audio` 也要用的代码抽到 `src/shared/`；`gpt-image` 的工具行为一点不变，版本记 0.3.1。

**Architecture:** 分两步。步 A 只搬文件、改写死的路径，用"重打出来的包和 v0.3.0 的包只差 40 行路径注释"证明行为没变。步 B 一块一块把公用代码抽出去，图片这边留同名的薄包装，所以图片插件别的文件的导入基本不动；每抽一块跑全套验证。

**Tech Stack:** TypeScript（ESM，Node 20 以上）、esbuild 打单文件、`node:test` 经 `tsx --test`、git 暂存区当发布候选、Claude Code 命令行做清单校验和宿主冒烟。

**Spec:** `docs/superpowers/specs/2026-12-26-two-plugin-repo-design.md`（第 11 节是动手前量的底）。`gpt-audio` 本身的设计在 `docs/superpowers/specs/2026-12-26-gpt-audio-plugin-design.md`，它的实现是另一份计划。

## Global Constraints

- 只在分支 `claude/two-plugin-repo` 上做。不动 `master`，不推送，不打标签，不动 GitHub，不动这台机器上 Claude Code 的配置。
- 不 `npm install`、不 `npm ci`：`node_modules` 已经在，这份计划不加、不改任何依赖。`package-lock.json` 里要改的字段手改。
- 不改 `gpt-image` 任何工具的名字、参数、结果、默认值、错误码、错误文字。不真调图片接口。
- 行号都是搬家之前的（提交 `c0ad769`），搬了以后按内容找。
- **验证的固定顺序**（每个任务都这样走）：改 → `npm run typecheck` → `npm run build` → `git add <本任务点名的路径>` → `npm test` → `npm run test:dist` → `npm --ignore-scripts run validate` → `npm run test:host` → 提交。校验脚本、`installed-plugin` 测试、宿主冒烟读的是 **git 暂存区**，不是工作区；重打了包没暂存，它们验的就是旧包。
- 暂存只用点名的路径，**不用 `git add .`、`git add -A`**。搬文件只用 `git mv`。
- 同一时刻只有一个代理在这个仓库里跑验证或改暂存区。只读审查者不跑测试。
- **仓库里不留任何未跟踪的文件**：比较用的产物、临时脚本、进度记录都放系统临时目录。（`package-validator` 测试会把未跟踪、没被忽略的文件拷进夹具，多出来的文件会让它红。）
- 文件一律 LF 行尾，模式 `100644`。
- 文档和代码里不写绝对路径，不写钥匙形状的字符串（被跟踪的文件全都会被扫）。仓库根的 README 里不写 GitHub 地址，用占位 `<repository-url-or-local-path>`。
- 提交说明用英文，一句话的前缀照旧（`refactor:`、`test:`、`docs:`、`chore:`），末尾带一行 `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`。
- 量的底：`npm test` 321 条、`npm run test:dist` 3 条全过；`npm run test:host` 在任务 1 之前不过，任务 1 以后应是 2 条全过。之后每个任务结束时，测试数只许多、不许少，少了要在报告里逐条说明去了哪。
- 逐字节比较的基准是 `git show v0.3.0:dist/server.mjs`（1,898,093 字节；从 `v0.3.0` 到 `c0ad769` 没变过）。

## Review Focus

下面五种情形设计里有、原来的测试不管，最容易在以后咬人。每条的测试落在括号里的任务上。

1. `plugins/gpt-image/` 下多跟踪了一个不该装出去的文件（源码、测试、笔记）：校验应当不过，并点出是哪个文件。（任务 4）
2. 以后在 `test/gpt-image/dist/` 下新加测试文件：不应被 `.gitignore` 悄悄忽略，也不应被校验当成"不该跟踪的 dist 文件"。（任务 3、任务 4）
3. 一个插件的版本在 `plugin.json`、市场清单、源码常量三处对不上：校验应当不过，并说出是哪一处。（任务 4）
4. 装到用户机器上的只有插件目录：没有 `src/`、没有 `node_modules`、没有市场清单，服务照样起得来，`get_status` 回得出。（任务 3）
5. `src/shared/` 里的文件反过来引用了某个插件目录的代码：测试应当不过。（任务 5）

---

## 步 A：只搬不改

### Task 1: 宿主冒烟在新版 Claude Code 上重新有效

量底时它不过：测试用全新的配置目录和临时工作目录起 Claude Code，命令行（2.1.358）把那个目录当成没信任过的，健康检查没做，状态是 `Not checked (folder not trusted…)`。已经在临时副本上验过修法：在隔离的配置目录里预先写一条信任记录，四次健康检查全过，反向对照报 `Failed to connect`。键必须用**正斜杠**的路径；用 Windows 原生反斜杠的键不认。

**Files:**
- Modify: `test/host/claude-host.smoke.ts`（`prepareSmokePlugin(...)` 那次调用之后，约 297–301 行；反向对照的断言，约 352–363 行）

**Interfaces:**
- Produces: `trustWorkspace(configRoot: string, workspaceRoot: string): Promise<void>`（本文件内的函数，不导出）

- [ ] **Step 1: 跑一遍，确认现在是红的**

Run: `npm run test:host`
Expected: 1 条过、1 条不过，报 `Claude host did not report the smoke plugin as connected`。

- [ ] **Step 2: 加 `trustWorkspace`，在 `prepareSmokePlugin(...)` 之后调用**

它往 `path.join(configRoot, ".claude.json")` 写：

```json
{ "projects": { "<workspaceRoot，分隔符全换成 />": { "hasTrustDialogAccepted": true } } }
```

- [ ] **Step 3: 把反向对照钉实**

反向对照（给一个不相干的绝对数据目录）现在只断言"没有报 Connected"，没信任时的 `Not checked` 也能蒙混过去。在它后面加一条：

```ts
assert.match(
  rejectedOutput,
  /Failed to connect/i,
  "Negative control did not reach the MCP health check",
);
```

- [ ] **Step 4: 跑到绿**

Run: `npm run test:host`
Expected: `pass 2`、`fail 0`。

- [ ] **Step 5: 走一遍固定顺序，提交**

```bash
git add test/host/claude-host.smoke.ts
git commit -m "test: pre-trust the isolated workspace so the host smoke reaches the MCP health check"
```

### Task 2: 源码和测试搬到各自的目录（装出去的文件先留在仓库根）

**Files:**
- Move: `src/**`（34 个文件）→ `src/gpt-image/**`。不能直接把目录搬进自己：先 `git mv src src-moving`，`mkdir src`，再 `git mv src-moving src/gpt-image`。
- Move: `test/{config,content,detect-format,file-lifecycle,gif-inspection,image-inspection,manifest,openai-client,protocol,schemas,svg-inspection,tools,workspace-paths}.test.ts` → `test/gpt-image/`
- Move: `test/helpers/image-fixtures.ts` → `test/gpt-image/helpers/`；`test/dist/*.test.ts` → `test/gpt-image/dist/`；`test/host/claude-host.smoke.ts` → `test/gpt-image/host/`
- Move: `test/{repository-shape,package-validation,package-validator}.test.ts` → `test/shared/`（它们测的是仓库的摆法和公用的脚本）
- Modify: `src/gpt-image/types/wasm.d.ts:1`（`/// <reference path>` 多加一层 `../`；这是这个任务里**唯一**改的源码行）
- Modify: `test/gpt-image/*.test.ts` 的导入（`"../src/` → `"../../src/gpt-image/`）；`test/gpt-image/dist/*.test.ts`、`test/gpt-image/host/claude-host.smoke.ts` 的 `projectRoot`（`../..` → `../../..`）
- Modify: `test/shared/package-validation.test.ts:4`、`test/shared/package-validator.test.ts:16,248`（多一层 `../`）；`test/shared/package-validator.test.ts:482-493`（断言里的四个路径换成 `src/gpt-image/images/svg.ts`、`test/gpt-image/helpers/image-fixtures.ts`、`test/gpt-image/svg-inspection.test.ts`、`test/shared/package-validator.test.ts`；不换测试照样绿，但断言成了空话）
- Modify: `test/shared/repository-shape.test.ts`（`src/index.ts` → `src/gpt-image/index.ts`，共三处：版本正则、`process-context` 那条、文件存在那条；三条脚本的字符串）
- Modify: `scripts/build.mjs:17-23`（入口 `./src/gpt-image/index.ts`、`./src/gpt-image/images/inspect-image.ts`，`sourcefile: "src/gpt-image/bundle-entry.ts"`）
- Modify: `scripts/validate-package.mjs`（`REQUIRED_FILES` 里搬走的测试和 `src/index.ts`、`REQUIRED_SCRIPTS`、重建那段里和 `build.mjs` 重复的入口配置）
- Modify: `package.json` 三条脚本
- Rebuild: `dist/server.mjs`

**Interfaces:**
- Produces（后面的任务都靠这三条脚本字符串，三处要逐字一样：`package.json`、`scripts/validate-package.mjs`、`test/shared/repository-shape.test.ts`）：
  - `test`: `tsx --test test/shared/*.test.ts test/gpt-image/*.test.ts test/gpt-image/dist/*.test.ts`
  - `test:dist`: `tsx --test test/gpt-image/dist/*.test.ts`
  - `test:host`: `tsx --test test/gpt-image/host/*.smoke.ts`

- [ ] **Step 1: 搬文件**（上面 Move 的几行，先 `mkdir -p` 目标目录）

- [ ] **Step 2: 改上面 Modify 列的各处**

- [ ] **Step 3: 类型检查、重打、暂存**

Run: `npm run typecheck && npm run build`
Expected: 都是退出码 0。然后 `git add src test scripts package.json dist/server.mjs`（这几个都是本任务点名的路径）。

- [ ] **Step 4: 证明包只差路径注释**

```bash
T="$(mktemp -d)"; git show v0.3.0:dist/server.mjs > "$T/old.mjs"
node -e '
const fs=require("fs");const [a,b]=process.argv.slice(1).map(f=>fs.readFileSync(f,"utf8"));
const strict=b.replace(/^\/\/ src\/gpt-image\//gm,"// src/")===a;
const strip=s=>s.replace(/^\/\/ (?:src|node_modules)\/[^\n]*\n/gm,"");
console.log(JSON.stringify({strict,loose:strip(a)===strip(b)}));process.exit(strict&&strip(a)===strip(b)?0:1)
' "$T/old.mjs" dist/server.mjs; echo "exit $?"; rm -rf "$T"
```

Expected: `{"strict":true,"loose":true}`、`exit 0`。`strict` 的意思是：把新包里 `// src/gpt-image/` 开头的注释还原成 `// src/` 以后，和 v0.3.0 的包逐字节一样。不是这个结果就停下报告，不往下做。

- [ ] **Step 5: 源码除了改名只差一行**

Run: `git diff --cached -M --stat v0.3.0 -- src | tail -3` 和 `git diff --cached -M v0.3.0 -- src | grep -E '^[+-][^+-]'`
Expected: 34 个改名；带 `+`/`-` 的内容行只有 `wasm.d.ts` 的那一对。

- [ ] **Step 6: 余下的固定顺序**

Run: `npm test`、`npm run test:dist`、`npm --ignore-scripts run validate`、`npm run test:host`
Expected: 321 条、3 条、`validate: package ok`、2 条。

- [ ] **Step 7: 提交**，并在报告里记下 `git rev-parse HEAD:dist/server.mjs` 的值（任务 3、4 要对它）。

```bash
git commit -m "refactor: move gpt-image sources and tests under per-plugin directories"
```

### Task 3: 装出去的文件搬到 `plugins/gpt-image/`

**Files:**
- Move → `plugins/gpt-image/` 下同名路径：`.claude-plugin/plugin.json`、`.mcp.json`、`commands/setup.md`、`skills/**`、`dist/server.mjs`、`README.md`、`README.zh-CN.md`、`CHANGELOG.md`、`THIRD_PARTY_NOTICES.md`、`LICENSE`
- 不动：`.claude-plugin/marketplace.json`（留在仓库根）、`scripts/`、`docs/`、`package.json`、`package-lock.json`、`tsconfig.json`
- Create: 仓库根 `README.md`、`README.zh-CN.md`、`LICENSE`（和插件里那份逐字一样）
- Create: `test/shared/helpers/plugin-checkout.ts`、`test/shared/root-docs.test.ts`
- Modify: `.claude-plugin/marketplace.json`（`source` → `"./plugins/gpt-image"`）
- Modify: `.gitignore`（`dist/*`、`!dist/server.mjs` 两行换成 `plugins/*/dist/*`、`!plugins/*/dist/server.mjs`）
- Modify: `scripts/build.mjs`（输出到 `plugins/gpt-image/dist/server.mjs`）
- Modify: `scripts/validate-package.mjs`（必需文件和分发文件的路径、读清单和 `.mcp.json` 的路径、`.gitignore` 的两行、dist 规则、扫网址的范围、重建后比的那个路径、报错文字里的路径；`source` 期望 `./plugins/gpt-image`；仓库根新加的三个文件进必需清单）
- Modify: `test/gpt-image/manifest.test.ts`、`test/gpt-image/content.test.ts`、`test/shared/repository-shape.test.ts`、`test/shared/package-validator.test.ts`、`test/gpt-image/dist/installed-plugin.test.ts`、`test/gpt-image/dist/server-process.test.ts`、`test/gpt-image/host/claude-host.smoke.ts`
- Modify: `plugins/gpt-image/README.md`、`plugins/gpt-image/README.zh-CN.md`
- 这个任务**不改** `package.json` 的名字和版本（任务 4 改）。

**Interfaces:**
- Consumes: 任务 2 记下的包的 blob 号。
- Produces（`test/shared/helpers/plugin-checkout.ts`，以后声音插件的测试也用）：
  - `listIndexedPluginFiles(projectRoot: string, pluginRoot: string): string[]`：暂存区里 `pluginRoot`（仓库相对路径，如 `"plugins/gpt-image"`）下的文件，返回相对 `pluginRoot` 的路径，正斜杠，排好序。
  - `checkoutPluginFromIndex(projectRoot: string, pluginRoot: string, targetRoot: string): string`：把那些文件从暂存区取到 `targetRoot` 下，返回装好的插件根的绝对路径（`<targetRoot>/<pluginRoot>`）。做法：`git ls-files -z -- <pluginRoot>` 的输出喂给 `git checkout-index -z --stdin --prefix=<targetRoot 用正斜杠、以 / 结尾>`（这台机器上验过）。
- Produces: `GPT_IMAGE_DISTRIBUTION_FILES`，11 个，相对插件根：`.claude-plugin/plugin.json`、`.mcp.json`、`CHANGELOG.md`、`LICENSE`、`README.md`、`README.zh-CN.md`、`THIRD_PARTY_NOTICES.md`、`commands/setup.md`、`dist/server.mjs`、`skills/gpt-image-result-handling/SKILL.md`、`skills/gpt-image/SKILL.md`。这个任务里先写在 `installed-plugin.test.ts` 里；任务 4 挪到插件表。

- [ ] **Step 1: 先写会红的测试**

1. `test/gpt-image/dist/installed-plugin.test.ts`：改用 `checkoutPluginFromIndex`，`installedRoot` 指它的返回值；加断言：

```ts
assert.deepEqual(listIndexedPluginFiles(projectRoot, "plugins/gpt-image"), GPT_IMAGE_DISTRIBUTION_FILES);
assert.equal(existsSync(path.join(installedRoot, "src")), false);
assert.equal(existsSync(path.join(installedRoot, "node_modules")), false);
assert.equal(existsSync(path.join(installedRoot, ".claude-plugin", "marketplace.json")), false);
```

2. `test/shared/repository-shape.test.ts`：市场那条改成 `{ name: "gpt-image", source: "./plugins/gpt-image" }`；文件存在、`git check-ignore`、`git ls-files` 那几条换成 `plugins/gpt-image/dist/server.mjs`；`.gitignore` 那条改成要有 `plugins/*/dist/*` 和 `!plugins/*/dist/server.mjs` 两行，并且**不许**有单独一行 `dist/`、`dist/*`、`**/dist/*`；再加一条：

```ts
// 测试目录里也有个 dist/，以后新加的测试不能被忽略
assert.notEqual(
  spawnSync("git", ["check-ignore", "-q", "test/gpt-image/dist/new-case.test.ts"], { cwd: projectRoot }).status,
  0,
);
```

3. `test/shared/root-docs.test.ts`：仓库根的 `README.md`、`README.zh-CN.md`、`LICENSE` 都在；两份 README 都有 `kpk-plugins`、`gpt-image@kpk-plugins`、指向 `plugins/gpt-image/README.md`（中文那份指 `plugins/gpt-image/README.zh-CN.md`）的相对链接、占位 `<repository-url-or-local-path>`；都没有 `github.com`；根的 `LICENSE` 和 `plugins/gpt-image/LICENSE` 逐字节一样。

Run: `npm test`
Expected: 新加和改过的这几条不过。

- [ ] **Step 2: 搬文件、改 `.gitignore`、市场清单、`build.mjs`**

- [ ] **Step 3: 改 `scripts/validate-package.mjs`**

- dist 规则写成锚定的：`^plugins/[^/]+/dist/` 下只许 `server.mjs`；仓库根的 `^dist/` 一律不许。不要写成 `(^|/)dist/`，会误伤 `test/gpt-image/dist/`。
- 扫网址的范围：仓库根的 `.claude-plugin/marketplace.json`、两份 README、`scripts/`、`src/`、`test/`；`plugins/gpt-image/` 下的 `.claude-plugin/plugin.json`、`.mcp.json`、`CHANGELOG.md`、两份 README、`commands/`、`skills/`。`docs/`、打好的包、`LICENSE`、`THIRD_PARTY_NOTICES.md`、`package*.json` 照旧不扫。
- 报错文字里出现的文件路径带上 `plugins/gpt-image/` 前缀。

- [ ] **Step 4: 改其余测试**

- `test/gpt-image/content.test.ts`：让 `text(path)` 读 `plugins/gpt-image/` 下的文件，`CONTENT_FILES` 不动；读 `docs/superpowers/` 的那两处（约 453–454、683 行）改用一个读仓库根的函数；命令清单在 `"claude plugin validate . --strict"` 后面加 `"claude plugin validate plugins/gpt-image --strict"`（英文、中文两处）。
- `test/gpt-image/manifest.test.ts`：两个文件的路径加前缀。
- `test/shared/package-validator.test.ts`：夹具里改的、`git add` 的路径加 `plugins/gpt-image/` 前缀；期望输出的正则写成带前缀的。
- `test/gpt-image/dist/server-process.test.ts`：包的路径改 `plugins/gpt-image/dist/server.mjs`。
- `test/gpt-image/host/claude-host.smoke.ts`：`pluginRoot` 用 `checkoutPluginFromIndex` 的返回值；`setSmokePluginIdentity` 里改市场清单的那几行删掉（插件目录里不再有市场清单，`--plugin-dir` 也不读它）。

- [ ] **Step 5: 写仓库根的两份 README，改插件的两份 README**

仓库根的 README（英文、中文各一份，内容对得上）：这是什么（一个 Claude Code 插件市场 `kpk-plugins`）；有哪些插件（一张表，现在只有 `gpt-image`，链到它的 README）；怎么加市场、怎么装（`claude plugin marketplace add <repository-url-or-local-path>`、`claude plugin install gpt-image@kpk-plugins`）；仓库怎么摆（`plugins/` 下只放装出去的，源码在 `src/`、测试在 `test/`）；从源码构建和测试见插件的 README；许可。不提还没做的插件。

插件的 README（两份）只改和摆法有关的话：
- "The plugin root is the marketplace root, and the marketplace entry points to `./`."（中文："仓库根目录就是 marketplace 根目录，其中的插件来源为 `./`"）改成：市场清单在仓库根，这个插件在 `./plugins/gpt-image`；装到机器上的只有这个插件目录。
- "Build and test from source" 一节：写明命令在仓库根跑，包在 `plugins/gpt-image/dist/server.mjs`，installed-copy 测试和宿主冒烟只取插件目录；命令清单末尾加 `claude plugin validate plugins/gpt-image --strict`。`content.test.ts` 逐字要求的句子（约 531–541、553–554、571–572、634–644、657–658、672–673 行）一个字不动。

- [ ] **Step 6: 固定顺序**

`npm run typecheck && npm run build`，然后 `git add .gitignore .claude-plugin README.md README.zh-CN.md LICENSE plugins scripts test`，再跑 `npm test`、`npm run test:dist`、`npm --ignore-scripts run validate`、`npm run test:host`。
Expected: 全过；`npm test` 比 321 多出新加的几条。

- [ ] **Step 7: 包没变；清单校验两处都过**

Run: `git rev-parse :plugins/gpt-image/dist/server.mjs`
Expected: 和任务 2 记下的 blob 号一样。

Run: `claude plugin validate . --strict` 和 `claude plugin validate plugins/gpt-image --strict`
Expected: 都是 `Validation passed`、退出码 0（没有图标、没声明主机的两条提示量底时就有，不算）。

- [ ] **Step 8: 提交**

```bash
git commit -m "refactor: ship gpt-image from plugins/gpt-image with the marketplace at the repository root"
```

### Task 4: 打包和校验改成照插件表走，版本各记各的

**Files:**
- Create: `scripts/plugins.mjs`、`scripts/plugins.d.mts`
- Modify: `scripts/build.mjs`、`scripts/validate-package.mjs`
- Modify: `package.json`（`name` → `claude-openai-plugins`，`version` → `0.0.0`）、`package-lock.json`（顶层的 `name`、`version` 和 `packages[""]` 的 `name`、`version`，共四个字段，手改）
- Modify: `test/shared/repository-shape.test.ts`、`test/shared/package-validator.test.ts`、`test/gpt-image/dist/installed-plugin.test.ts`（分发清单改从插件表取）

**Interfaces:**
- Produces（`scripts/plugins.d.mts`；声音插件以后在 `PLUGINS` 里加一项）：

```ts
export interface PluginDefinition {
  readonly name: string;          // "gpt-image"
  readonly version: string;       // "0.3.0"
  readonly root: string;          // "plugins/gpt-image"
  readonly sourceRoot: string;    // "src/gpt-image"
  readonly testRoot: string;      // "test/gpt-image"
  readonly distributionFiles: readonly string[];  // 相对 root，排好序；gpt-image 是任务 3 那 11 个
  readonly bundle: {
    readonly entryContents: string;   // 虚拟入口的源码
    readonly sourcefile: string;      // "src/gpt-image/bundle-entry.ts"
    readonly define: Readonly<Record<string, string>>;
    readonly loader: Readonly<Record<string, string>>;
    readonly embeddedBase64Assets: readonly string[];  // 这些模块的 base64 必须整段出现在包里
  };
}
export const PLUGINS: readonly PluginDefinition[];
export function bundleOutfile(plugin: PluginDefinition): string;   // `${plugin.root}/dist/server.mjs`
export function esbuildOptions(plugin: PluginDefinition, projectRoot: string): Record<string, unknown>;  // 不含 outfile 和 write
export function normalizeBundleText(text: string): string;        // 把只有空白的行清空
```

- `build.mjs` 和 `validate-package.mjs` 的重建那一段都从这里取配置；两边不再各写一份。

- [ ] **Step 1: 先写会红的测试**（`test/shared/package-validator.test.ts`，沿用它现有的"造一个夹具仓库、改一处、跑校验、看输出"的写法）

| 夹具里改什么 | 期望 |
| --- | --- |
| 什么都不改 | 过 |
| 多跟踪一个 `plugins/gpt-image/notes.txt` | 不过，输出含 `plugins/gpt-image must contain exactly its distribution files; unexpected: notes.txt` |
| 删掉 `plugins/gpt-image/commands/setup.md` 的跟踪 | 不过，输出含 `missing: commands/setup.md` |
| 多跟踪一个 `test/gpt-image/dist/extra-case.test.ts`（内容是一个空测试） | **过**（dist 规则不误伤测试目录） |
| 多跟踪一个仓库根的 `dist/server.mjs` | 不过 |
| `plugins/gpt-image/.claude-plugin/plugin.json` 的版本改成 `9.9.9` | 不过，输出含 `gpt-image version must be exactly 0.3.0 in plugins/gpt-image/.claude-plugin/plugin.json` |
| 市场清单里那一项的版本改成 `9.9.9` | 不过，输出含 `gpt-image version must be exactly 0.3.0 in .claude-plugin/marketplace.json` |
| `src/gpt-image/index.ts` 的 `SERVER_VERSION` 改成 `"9.9.9"` | 不过，输出含 `gpt-image version must be exactly 0.3.0 in src/gpt-image/index.ts`（所以三处版本的检查要排在"重打出来和暂存的包一样"之前，或者校验把问题攒起来一起报） |
| 市场清单里那一项的 `source` 改成 `"./"` | 不过 |
| `package.json` 的 `version` 改成 `0.3.0` | 不过，输出含 `package.json version must be exactly 0.0.0` |

原来 269–345 行那条"四处都改成 0.3.1、期望报 `package.json version must be exactly 0.3.0`"的测试删掉，由上面几条顶替。

`test/shared/repository-shape.test.ts`：`pkg.name === "claude-openai-plugins"`、`pkg.version === "0.0.0"`（锁文件两处相同）；版本一致那条改成对每个 `PLUGINS` 的项查三处。

Run: `npm test`
Expected: 新加的这些不过。

- [ ] **Step 2: 写 `scripts/plugins.mjs`、`scripts/plugins.d.mts`；`build.mjs` 改成对 `PLUGINS` 逐个打**

图片插件的 `define`（`__BUNDLED_WEBP_WASM__`）、`.wasm` 用 base64、"包里要有完整的 WebP 解码器"的检查，都是它那一项的数据，不写死在循环里。

- [ ] **Step 3: `validate-package.mjs` 改成照表走**

- 仓库级查一次：市场名和所有者、根的必需文件、`package.json`（名字、版本、六条脚本、依赖表）、锁文件、`.gitignore`、禁止的路径、全量的钥匙和绝对路径扫描。
- 每个插件查一遍：必需文件；`<root>/` 下跟踪的文件正好等于 `distributionFiles`；`plugin.json`（名字、作者、许可、`userConfig`）；`.mcp.json`；市场里它那一项（名字、`source === "./" + root`、版本、`strict`）；三处版本；包能过 `node --check`、只引用 `node:` 模块、内嵌资源齐；从暂存的源码重打出来和暂存的包逐字节一样。
- 取暂存区、给 `node_modules` 做联接只做一次，然后对每个插件各重打一次。
- 每个插件各自的期望（`EXPECTED_MCP`、`userConfig` 等）按插件名放，可以留在这个文件里。
- `scripts/git-index.mjs`、`scripts/endpoint-literals.mjs` 本来就是独立的帮手，不搬、不改，两个插件合用。

- [ ] **Step 4: 改 `package.json`、`package-lock.json`；`installed-plugin.test.ts` 的清单改从 `PLUGINS` 取**

- [ ] **Step 5: 固定顺序**

`npm run typecheck && npm run build`，`git add scripts package.json package-lock.json test`，再跑四条。
Expected: 全过。

- [ ] **Step 6: 包没变**

Run: `git status --short plugins` 和 `git rev-parse :plugins/gpt-image/dist/server.mjs`
Expected: `plugins/` 下没有改动；blob 号和任务 2 记下的一样。

- [ ] **Step 7: 提交**

```bash
git commit -m "refactor: drive the build and the package validator from a per-plugin table"
```

### 步 A 的检查点

步 A 做完，整支交给只读审查者以前，备齐这几样证据：

- 任务 2 第 4 步的输出（`{"strict":true,"loose":true}`）。
- `git diff -M --stat v0.3.0..HEAD -- src plugins/gpt-image/dist` ：源码只有改名和 `wasm.d.ts` 一行；包只有路径注释那 40 行。
- 四条验证和两条 `claude plugin validate` 的原文结果。

---

## 步 B：抽公用的

每个任务都会让包变（模块的先后、注释），所以每个任务都要重打并暂存 `plugins/gpt-image/dist/server.mjs`。行为没变靠图片插件的全套测试把关：**除了任务里点名要搬的，现有测试的断言一条不改**；要改才能过，就停下报告。

### Task 5: 错误的底子和"公用代码不许反过来引用插件"的测试

**Files:**
- Create: `src/shared/errors.ts`、`test/shared/errors.test.ts`、`test/shared/shared-boundary.test.ts`
- Modify: `src/gpt-image/errors.ts`（变成码表加绑定，导出的名字不变）

**Interfaces:**
- Produces（`src/shared/errors.ts`）：

```ts
export type SharedErrorCode =
  | "INVALID_INPUT" | "CONFIG_INVALID" | "WORKSPACE_ROOT_REQUIRED" | "PATH_OUTSIDE_WORKSPACE"
  | "OUTPUT_EXISTS" | "RATE_LIMITED" | "INTERNAL_ERROR";
export class AppError<Code extends string = SharedErrorCode> extends Error {
  readonly code: Code;
  constructor(code: NoInfer<Code>, message: string, options?: ErrorOptions);
}
export interface ErrorResult<Code extends string = SharedErrorCode> {
  isError: true; code: Code | "INTERNAL_ERROR"; message: string;
}
export function toErrorResult<Code extends string = SharedErrorCode>(error: unknown): ErrorResult<Code>;
```

- `src/gpt-image/errors.ts` 继续导出 `ErrorCode`（上面 7 个加图片自己的 6 个：`CONFIG_MISSING`、`INPUT_FILE_INVALID`、`AUTHENTICATION_FAILED`、`MODERATION_BLOCKED`、`PROVIDER_FAILURE`、`INVALID_PROVIDER_RESPONSE`）、`AppError`（类型和值两个都要）、`ErrorResult`、`toErrorResult`。图片这边其余 25 个引用它的文件一行不改。
- 不能变的：运行时只有**一个**类（公用代码抛的，图片代码 `instanceof AppError` 认得出）；`message` 是 `` `${code}: ${message}` ``；`name === "AppError"`；认不出的错兜底成 `INTERNAL_ERROR: An unexpected error occurred`。
- 上面的泛型写法没编译过。`tsc` 不认的话可以换写法，条件是：上面"不能变的"都成立，公用模块里写了 7 个以外的码过不了类型检查，图片这边那 25 个文件不用改。

- [ ] **Step 1: 写会红的测试**

`test/shared/errors.test.ts`：

```ts
test("AppError carries the code in its message and name", () => {
  const error = new AppError("OUTPUT_EXISTS", "already there");
  assert.equal(error.code, "OUTPUT_EXISTS");
  assert.equal(error.message, "OUTPUT_EXISTS: already there");
  assert.equal(error.name, "AppError");
});
test("toErrorResult keeps an AppError and hides anything else", () => {
  assert.deepEqual(toErrorResult(new AppError("RATE_LIMITED", "busy")), { isError: true, code: "RATE_LIMITED", message: "RATE_LIMITED: busy" });
  assert.deepEqual(toErrorResult(new Error("secret detail")), { isError: true, code: "INTERNAL_ERROR", message: "INTERNAL_ERROR: An unexpected error occurred" });
});
test("the gpt-image AppError is the shared class", async () => {
  const image = await import("../../src/gpt-image/errors.ts");
  assert.equal(image.AppError, AppError);
  assert.ok(new image.AppError("CONFIG_MISSING", "x") instanceof AppError);
});
```

（第二条里两个 `message` 的写法以现在 `src/gpt-image/errors.ts` 的行为为准，先读它再定稿。）

`test/shared/shared-boundary.test.ts`：把 `src/shared/` 下所有 `.ts` 读一遍，任何一个 `import`/`export … from` 的说明符里出现 `/gpt-image/` 或 `/gpt-audio/` 就不过；目录是空的也不过（防止 glob 写错以后永远绿）。

Run: `npm test`
Expected: 这两个文件不过（模块还不存在）。

- [ ] **Step 2: 写 `src/shared/errors.ts`，改 `src/gpt-image/errors.ts`**

- [ ] **Step 3: 固定顺序**，`git add src/shared src/gpt-image/errors.ts test/shared plugins/gpt-image/dist/server.mjs`

Expected: 全过。

- [ ] **Step 4: 提交**

```bash
git commit -m "refactor: share the error base class between plugins"
```

### Task 6: 工作区和路径规则

三个文件整个是通用的，没有图片专用的字。

**Files:**
- Move: `src/gpt-image/files/{windows-paths,workspace-roots,workspace-paths}.ts` → `src/shared/files/`（文件内容零改动：它们里面的 `../errors.ts` 搬过去以后正好指向 `src/shared/errors.ts`）
- Move: `test/gpt-image/workspace-paths.test.ts` → `test/shared/`（只改导入路径）
- Modify: 引用它们的 8 个图片文件的导入路径：`index.ts`、`server.ts`、`process-context.ts`、`tools/types.ts`、`tools/edit-image.ts`、`tools/result.ts`、`files/atomic-output.ts`、`files/input-snapshot.ts`；以及 `test/gpt-image/` 里引用它们的测试（`file-lifecycle`、`protocol`、`tools`）

**Interfaces:**
- Produces（导出原样）：`src/shared/files/workspace-roots.ts` 的 `WorkspaceRoot`、`WorkspaceRootRegistry`、`selectApprovedWorkspaceRoot`、`createCanonicalPathOps`、`isSamePath`、`isPathInsideRoot`、`deduplicateCanonicalRoots` 等；`src/shared/files/workspace-paths.ts` 的 `WorkspacePaths`、`ResolvedInputPath`、`ResolvedOutputPath`；`src/shared/files/windows-paths.ts` 的 `assertSafePathText`、`assertPortableRelativePath`、`toPosixRelative`。

- [ ] **Step 1: `git mv`，改导入**
- [ ] **Step 2: 三个文件内容没变**

Run: `git diff --cached -M --stat HEAD -- src/shared/files | tail -4`
Expected: 三个都是 100% 改名（`0 insertions, 0 deletions`）。

- [ ] **Step 3: 固定顺序**，`git add src test plugins/gpt-image/dist/server.mjs`

Expected: 全过；`workspace-paths` 的 22 条现在在 `test/shared/` 下跑。

- [ ] **Step 4: 提交**

```bash
git commit -m "refactor: share workspace roots and path rules between plugins"
```

### Task 7: 同一时刻只许一个的闸

**Files:**
- Create: `src/shared/semaphore.ts`、`test/shared/semaphore.test.ts`
- Modify: `src/gpt-image/concurrency.ts`（变薄）
- Move: `test/gpt-image/tools.test.ts` 里三条只测 `Semaphore` 的测试（约 1416–1525 行）→ `test/shared/semaphore.test.ts`

**Interfaces:**
- Produces: `new Semaphore(capacity = 1, maxPending = Number.MAX_SAFE_INTEGER, overflowMessage = "Too many requests are already queued")`；排满时抛 `AppError("RATE_LIMITED", overflowMessage)`；其余方法和现在的类一样。
- `src/gpt-image/concurrency.ts` 继续导出 `Semaphore`（转出公用的）、`PAID_CALL_MAX_PENDING`、`processPaidCallGate`；后者用图片那句 `"Too many paid image requests are already queued"` 构造（`test/gpt-image/protocol.test.ts` 逐字断言了它）。

- [ ] **Step 1: 写会红的测试**

```ts
test("overflow uses the caller's message", async () => {
  const gate = new Semaphore(1, 0, "Too many widgets are already queued");
  const release = await gate.acquire();
  await assert.rejects(gate.acquire(), (error: unknown) =>
    error instanceof AppError && error.code === "RATE_LIMITED" && error.message === "RATE_LIMITED: Too many widgets are already queued");
  release();
});
```

（`acquire`、`release` 的叫法以现在的类为准，先读它再定稿。）

- [ ] **Step 2: 抽类、搬三条测试、图片这边变薄**
- [ ] **Step 3: 固定顺序**，`git add src test plugins/gpt-image/dist/server.mjs`；`protocol.test.ts` 里那句图片的文字仍过。
- [ ] **Step 4: 提交**

```bash
git commit -m "refactor: share the bounded semaphore between plugins"
```

### Task 8: 把不可信的文字安全地写进结果

**Files:**
- Create: `src/shared/untrusted-text.ts`、`test/shared/untrusted-text.test.ts`
- Modify: `src/gpt-image/tools/result.ts`（约 41–79 行的两个函数搬走，改成引用）

**Interfaces:**
- Produces: `formatUntrustedInlineData(value: string): string`（行为和现在 `result.ts` 里的那个逐字一样）。
- `result.ts` 其余的（用量、尺寸、`buildImageToolOutput`、`toMcpSuccess`、`toMcpError`）都是图片的，不动。`windows-paths.ts` 里另有一个判定相同的函数，这次不合并。

- [ ] **Step 1: 写会红的测试**：先读现在的实现，各取一个例子钉住：普通文字原样、换行和制表符、别的控制字符、反引号或它用来包裹的符号、很长的文字。期望值用现在的函数跑出来的结果（先在 `result.ts` 没改时算好，写成字面量）。
- [ ] **Step 2: 搬函数，`result.ts` 改引用**
- [ ] **Step 3: 固定顺序**，`git add src test plugins/gpt-image/dist/server.mjs`；`tools.test.ts` 里经 `toMcpSuccess` 测它的那条仍过。
- [ ] **Step 4: 提交**

```bash
git commit -m "refactor: share untrusted-text formatting between plugins"
```

### Task 9: 白名单日志的底子

**Files:**
- Create: `src/shared/safe-logger.ts`、`test/shared/safe-logger.test.ts`
- Modify: `src/gpt-image/logger.ts`（变成三张表加一层包装，导出的名字不变）

**Interfaces:**
- Produces：

```ts
export interface SafeLogSchema<E extends string, P extends string, C extends string> {
  readonly events: ReadonlySet<E>;
  readonly phases: ReadonlySet<P>;
  readonly codes: ReadonlySet<C>;
  readonly counts?: Readonly<Record<string, string>>;   // 入参的字段名 → 输出的键；只收非负的安全整数
  readonly strings?: Readonly<Record<string, { readonly key: string; sanitize(value: unknown): string | undefined }>>;
}
export type SafeLogWriter = (line: string) => void;
export function createAllowlistLogger<E extends string, P extends string, C extends string>(
  schema: SafeLogSchema<E, P, C>, write?: SafeLogWriter,
): { log(event: E, fields?: { code?: C; phase?: P } & Record<string, unknown>): void };
```

- 输出的键的先后固定：`event`、`code`、`phase`，然后是 `strings` 里的（照表里的先后），再是 `counts` 里的（照表里的先后）。图片这边传的表要让输出还是 `event, code, phase, request_id, root_count, tool_count`。
- 底子不引用任何插件目录：`requestId` 的清洗函数由图片这边传进来。
- `src/gpt-image/logger.ts` 继续导出 `SafeLogEvent`、`SafeLogPhase`、`SafeLogFields`、`SafeLogger`、`SafeLogWriter`、`createSafeLogger`；`server.ts`、`index.ts`、`protocol.test.ts` 不改。

- [ ] **Step 1: 写会红的测试**（`test/shared/safe-logger.test.ts`，用一张测试自己的小表）

- 表里的事件写出一行 JSON，键的先后和上面说的一样。
- 表外的事件：什么都不写。
- 表外的 `code`、`phase`：这两个键不写，行照写。
- `counts` 里的值是负数、小数、字符串、超过安全整数：这个键不写。
- `strings` 里的清洗函数返回 `undefined`：这个键不写。
- 没在表里登记的字段（比如 `{ path: "x" }`）：不写。
- 写的函数抛错：`log` 不抛。

- [ ] **Step 2: 写底子，图片的 `logger.ts` 改成调它**
- [ ] **Step 3: 固定顺序**，`git add src test plugins/gpt-image/dist/server.mjs`；协议测试里对日志的断言仍过。
- [ ] **Step 4: 提交**

```bash
git commit -m "refactor: share the allowlist logger between plugins"
```

### Task 10: 不盖已有文件的发布

风险最高的一块：步骤的先后、错误码和文字、测试往里注入假操作的那条路，一样都不能变。

**Files:**
- Create: `src/shared/files/atomic-publish.ts`、`test/shared/atomic-publish.test.ts`
- Modify: `src/gpt-image/files/atomic-output.ts`（变薄，导出的名字不变）

**Interfaces:**
- Produces（`src/shared/files/atomic-publish.ts`）：

```ts
export type PublicationWarning = "TEMP_CLEANUP_PENDING";
export interface OutputPublicationOperations { /* 现在 atomic-output.ts 里的那四个，原样 */ }
export interface PublishBytesOptions<Info> {
  readonly output: ResolvedOutputPath;
  readonly bytes: Buffer;              // 原样落盘
  readonly tempPrefix: string;         // 图片传 ".gpt-image-"
  readonly validateStored: (stored: Buffer) => Promise<Info> | Info;  // 收到从临时文件读回来的字节；抛错就什么都不发布
  readonly signal?: AbortSignal;
}
export interface PublishedFile<Info> {
  relativePath: string; absolutePath: string; filename: string;
  info: Info; sizeBytes: number; warnings: readonly PublicationWarning[];
}
export function assertOutputExtension(output: ResolvedOutputPath, allowed: readonly string[], message: string): void;
export function resolvePublicationOperations(overrides?: Partial<OutputPublicationOperations>): OutputPublicationOperations;
export function publishBytes<Info>(options: PublishBytesOptions<Info>, operations: OutputPublicationOperations): Promise<PublishedFile<Info>>;
```

- 核心里的先后不动：查取消 → 建父目录并确认它还在工作区里 → 查目标不存在 → 在目标的目录里建随机名的临时文件、写、落盘 → 读回来交给 `validateStored` → 再查一次父目录 → 硬链接提交（目标已在报 `OUTPUT_EXISTS`）→ 删临时文件（删不掉给 `TEMP_CLEANUP_PENDING`）。
- 留在图片这边的：`PublishOutputOptions`（带 `base64` 和 `format`）、`PublishedImage`、格式到扩展名的对应、严格解 base64、读回以后解析图片并把 `INPUT_FILE_INVALID` 转成 `INVALID_PROVIDER_RESPONSE` 的那段（放进 `validateStored`）。图片这边的先后也不动：查取消 → 查扩展名 → 解 base64 → 进核心。
- `src/gpt-image/files/atomic-output.ts` 继续导出 `PublishOutputOptions`、`PublicationWarning`、`PublishedImage`、`OutputPublicationOperations`、`OutputPublisher`、`createOutputPublisher`、`publishOutput`。`createOutputPublisher(overrides)` 注入假操作的路原样能用（测试里有 10 处在用）。`PublishedImage` 的字段不变：`sizeBytes`、图片的那些信息还在原来的位置上，别因为核心里叫 `info` 就多套一层。

- [ ] **Step 1: 写会红的测试**（`test/shared/atomic-publish.test.ts`，在系统临时目录里造一个工作区，`validateStored` 用假的）

- 成功：目标文件的字节和给的一样；返回的 `sizeBytes`、`relativePath`、`info`（假校验返回的东西）对；目标的目录里没有剩下以 `tempPrefix` 开头的文件。
- 目标已在：报 `OUTPUT_EXISTS`，原来的文件一个字节没变。
- `validateStored` 抛错：原样抛出，目标不存在，临时文件没剩。
- 一开始 `signal` 就已取消：报错，什么都没建。
- 硬链接那一步注入"目标已存在"：报 `OUTPUT_EXISTS`，临时文件没剩。
- 删临时文件注入一直失败：成功，`warnings` 里有 `TEMP_CLEANUP_PENDING`。
- `tempPrefix` 传 `".probe-"`：注入的"建临时文件"操作收到的名字以它开头。
- `assertOutputExtension`：扩展名不在表里报 `INVALID_INPUT`，文字是传进去的那句。

（错误码以现在 `atomic-output.ts` 对应处的为准，先读再定稿；这些测试钉的是"抽出来以后和现在一样"。）

- [ ] **Step 2: 抽核心，图片这边变薄**
- [ ] **Step 3: 固定顺序**，`git add src test plugins/gpt-image/dist/server.mjs`

Expected: 全过；`test/gpt-image/file-lifecycle.test.ts` 的 32 条**一条断言没改**（`git diff --cached HEAD -- test/gpt-image/file-lifecycle.test.ts` 最多只有导入路径的改动）。

- [ ] **Step 4: 提交**

```bash
git commit -m "refactor: share no-overwrite publication between plugins"
```

### Task 11: 图片插件记 0.3.1

**Files:**
- Modify: `plugins/gpt-image/.claude-plugin/plugin.json`、`.claude-plugin/marketplace.json`（那一项）、`src/gpt-image/index.ts`（`SERVER_VERSION`）、`scripts/plugins.mjs`（表里的版本）
- Modify: `test/gpt-image/manifest.test.ts`、`test/gpt-image/dist/installed-plugin.test.ts`（清单的版本和 `server_version` 两处）、`test/shared/package-validator.test.ts`（任务 4 那几条期望文字里的 `0.3.0`）、`test/gpt-image/content.test.ts`（加新段的断言）
- Modify: `plugins/gpt-image/CHANGELOG.md`
- Modify: `docs/superpowers/specs/2026-12-26-two-plugin-repo-design.md`（第 10 节）
- Rebuild: `plugins/gpt-image/dist/server.mjs`

- [ ] **Step 1: 先改测试**：上面各处的期望改成 `0.3.1`；`content.test.ts` 加：CHANGELOG 有 `## [0.3.1] - <执行当天的日期>`，排在 `## [0.3.0]` 前面，这一段里有 `plugins/gpt-image` 和 `kpk-plugins`。

Run: `npm test`
Expected: 这几条不过。

- [ ] **Step 2: 改版本的四处；CHANGELOG 在最前面加一段**

```markdown
## [0.3.1] - <执行当天的日期，YYYY-MM-DD>

### Changed

- This repository now hosts more than one plugin in the `kpk-plugins` marketplace. `gpt-image` moved to `plugins/gpt-image/`, and the marketplace entry points to `./plugins/gpt-image`. An installed copy contains only that directory: the manifest, the MCP configuration, the skills, the command, the prebuilt server and these documents.
- Workspace and path rules, no-overwrite publication, the bounded request gate, and the error and logging foundations now live in code shared with other plugins in this repository. Tool names, inputs, results, defaults, error codes and messages are unchanged.

### Verification

- Type checking, the unit and protocol tests, the prebuilt-bundle tests, strict package validation, `claude plugin validate` for the marketplace root and for the plugin directory, and the Claude host smoke test pass.
- No paid image API call was made for this release, and no live provider verification was performed.
```

（`content.test.ts` 约 784–787 行不许 CHANGELOG 里出现"live provider … verified"之类的说法；上面这段不触发它，改写时留意。）

- [ ] **Step 3: 设计文档第 10 节**：把"`claude plugin validate` 对这种摆法的要求"那一条从"没验的"里去掉，改写成验到了什么（对仓库根跑查市场清单和版本，对插件目录跑查插件）。"推送以后装着的插件自动更新、钥匙还在不在"那一条留着。

- [ ] **Step 4: 固定顺序**，`git add plugins .claude-plugin src/gpt-image/index.ts scripts/plugins.mjs test docs/superpowers/specs/2026-12-26-two-plugin-repo-design.md`，再加两条 `claude plugin validate`。

Expected: 全过。

- [ ] **Step 5: 提交**

```bash
git commit -m "chore: release gpt-image 0.3.1"
```

（不打标签。标签 `gpt-image-v0.3.1` 等用户说。）

---

## 做完以后

- 整支分支交给只读审查者看一遍（`v0.3.0..HEAD`），带上步 A 检查点的证据和最后一遍六条验证的原文结果。
- 向用户报告：改了什么、验了什么、没验的（推送以后装着的插件怎么更新、钥匙还在不在）。合回 `master`、推送、GitHub 上改仓库名、打标签，都等用户说。
- 然后写 `gpt-audio` 的计划。它要先知道的三件事：
  - 事件样本拷进 `test/gpt-audio/fixtures/` 以后就在扫网址的范围里；校验的主机白名单是精确的主机名，要给样本里那个主机和 README 要列的官方页面加项。
  - `scripts/plugins.mjs` 的 `PLUGINS` 加一项；市场清单加一项；`package.json` 的三条脚本加上 `test/gpt-audio/` 的 glob（三处同步）。
  - 公用的东西从 `src/shared/` 取：`errors.ts`、`files/workspace-roots.ts`、`files/workspace-paths.ts`、`files/atomic-publish.ts`（`tempPrefix` 传 `".gpt-audio-"`，`validateStored` 里解析 WAV）、`semaphore.ts`、`untrusted-text.ts`、`safe-logger.ts`；测试里取插件目录用 `test/shared/helpers/plugin-checkout.ts`。
