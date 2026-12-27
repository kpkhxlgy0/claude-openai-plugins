# Claude Desktop Code 的 GPT Audio 插件

通过本机 Codex 命令行的 Sound 工具生成音效、环境声和纯器乐音频，存成项目里的文件。一次调用生成一个声音，存成一个新的 WAV 文件。插件不覆盖已有文件，不自动重试，也不改动拿到的音频。

[English](README.md)

## 快速开始

1. 安装插件：先运行 `claude plugin marketplace add <repository-url-or-local-path>`，再运行 `claude plugin install gpt-audio@kpk-plugins`。
2. 安装 Codex 命令行，用付费 ChatGPT 套餐登录，比如运行 `codex login`。没有 API 密钥要填。
3. 重启 Claude Desktop，或者新建一个 Desktop Local 会话，然后运行 `/gpt-audio:setup`。应当看到 `codex_found: true` 和 `login_method: chatgpt`。
4. 让 Claude“生成一段两秒的木门关上的声音”。这次调用要花 Sound 的额度，所以 Claude 会先说明要生成什么，等你同意。文件存在 `.claude/generated-audio/gpt-audio/` 下。

## 支持的 Claude 使用界面

本插件用于 **Claude Desktop Code**，也就是 Claude Desktop 应用里面向项目的 Code 界面。**不支持 Claude Desktop Chat。** 它不是 MCPB 包，也不是远程 MCP 服务。

## 安装

在 Claude Desktop Code 里：

1. 打开要用的项目。
2. 打开 **Settings → Plugins**。不同版本的 Claude，名称可能略有不同。
3. 把本仓库添加为插件市场，然后安装 `gpt-audio@kpk-plugins`。
4. 为这个项目启用插件。

也可以在终端里用 Claude Code 命令行安装：

```bash
claude plugin marketplace add <repository-url-or-local-path>
```

```bash
claude plugin install gpt-audio@kpk-plugins
```

这样装在用户范围，对你的所有项目有效；加 `--scope project` 或 `--scope local` 可以缩小范围。装了插件，不等于允许 Claude 使用它的工具。

插件市场的清单在仓库根目录，其中本插件的来源是 `./plugins/gpt-audio`。装到你机器上的只有这个目录。

## 运行时要求

- **Node.js 20 或更高版本**，并且在 Claude Desktop Code 看得到的 PATH 里。插件直接启动预先打好的 `dist/server.mjs`，不需要 `node_modules`，也不运行 npm 或 npx。
- **Codex 命令行，并且用付费 ChatGPT 套餐登录。** 官方说明：[怎么安装](https://learn.chatgpt.com/docs/codex/cli)、[怎么登录](https://learn.chatgpt.com/docs/auth)。用 API 密钥登录的 Codex 不能用：调用会在 Codex 开始运行之前被拒绝，报 `CODEX_LOGIN_REQUIRED`。插件不替你安装 Codex，不替你登录，也不改它的配置。

插件是对着 Codex 命令行 0.180.0 开发的。别的版本不会被拒绝，但每个成功的结果都会带上 `CODEX_VERSION_UNTESTED` 警告。

**要走代理服务器的机器：** 音频由插件的服务自己下载，插件为此设了 `NODE_USE_ENV_PROXY=1`。Node.js 22.21 起的 22 系列，以及 24 或更高版本，会照代理服务器的环境变量走。更老的版本不认这个设置，直接连接。

## 配置

只有一个选项，可以不填：**Codex CLI path**（`codex_path`）。只有装了 Codex、但它不在 Claude 看得到的 PATH 里时才要填。填可执行文件的绝对路径，在 Windows 上是 `.exe` 或 `.cmd` 文件。

Claude Desktop 本身不提供这个配置界面。请在交互式的 Claude Code 终端里：

1. 运行 `/plugin`。
2. 打开 `Installed`。
3. 选择 `gpt-audio`。
4. 选择 `Configure options`。

然后重启 Claude Desktop，或者新建一个 Desktop Local 会话。

## 工具

### `get_status`

报告 Codex 的情况，以及最近五次运行的结果。它不生成声音，也不让 Codex 开始运行，只调用 `codex --version` 和 `codex login status`。`/gpt-audio:setup` 只用这一个工具。

| 字段 | 含义 |
| --- | --- |
| `codex_found`、`codex_version` | 找没找到 Codex 命令行，以及它的版本 |
| `tested_codex_version` | 开发插件时用的 Codex 版本 |
| `login_method` | `chatgpt`、`api_key`、`none` 或 `unknown` |
| `codex_path_configured` | 填没填 `codex_path` 选项 |
| `invalid_settings` | 给了但被忽略的设置的名字，因为它们不是绝对路径 |
| `workspace_roots` | 文件可以存到哪些目录里 |
| `default_relative_output_dir` | 不指定路径时存到哪里 |
| `journal_readable` | 以前的运行记录读不读得了；为 `false` 时，就算有过运行，`recent_runs` 也是空的 |
| `recent_runs` | 最近五次运行，新的在前：`started_at`、`tool`、`outcome`、`generation_calls`、`task_id`、`recoverable` |
| `server_version` | 插件服务的版本 |

从状态里看不出你的账号有没有 Sound 工具，也看不出额度还剩多少。

### `generate_audio`

让 Codex 生成一个声音并存下来。**每次调用都要求一次付费的生成。**

| 参数 | 规则 |
| --- | --- |
| `description` | 必填；1 到 2000 个字符，不许有制表符、回车和别的控制字符，可以换行。原样传给 Sound |
| `seconds` | 必填；0.1 到 180，每档 0.1；是整个文件的长度 |
| `seed` | 可选；0 到 9007199254740991 的整数。不给就由服务选一个，并写在结果里 |
| `output_path` | 可选；相对于工作区根目录的路径，以 `.wav` 结尾；那里不能已经有东西 |
| `workspace_root` | 有多个已批准的工作区根目录时才需要，用来选其中一个 |

不给 `output_path` 时，文件存成 `.claude/generated-audio/gpt-audio/<UTC 日期和时间>-<随机字符>.wav`。

结果里有：相对路径和绝对路径、大小、SHA-256、采样率、位深、声道数、实际长度和要求的长度、峰值、种子、`task_id`、`generation_calls` 和 Codex 的版本。峰值（`peak_dbfs`）只对 16 位的文件测量；`-120` 表示整个文件无声。结果可能带下面这些警告，每种情况下文件都已经存好：

- `LOW_PEAK`：峰值低于 -30 dBFS，声音很轻。
- `DURATION_MISMATCH`：实际长度和要求的相差超过 0.05 秒。
- `CODEX_VERSION_UNTESTED`：Codex 的版本不是开发插件时用的那个，或者读不出版本。
- `TEMP_CLEANUP_PENDING`：有临时文件或临时目录还没能删掉。

### `fetch_audio_result`

凭 `task_id` 把以前生成过的声音存下来，不要求新的生成。`output_path` 和 `workspace_root` 的规则同上。生成已经花了额度、文件却没到手时用它：超过时限、被打断、下载失败，或者目标路径被占用。已经存过的声音也可以再取，会另存一个文件。

它只接受本插件记录过、并且正好是一次正确生成的任务。别的任务会被拒绝，报 `TASK_NOT_RECOVERABLE`。

## 额度、并发与重试

- **每次生成都花你 ChatGPT 套餐里 Sound 的额度。** 插件看不到还剩多少。随插件带的 Skill 要求 Claude 事先说明每一次生成，并等你同意。
- **什么都不自动重试。** 失败的调用就停在那里，由你决定下一步。
- 每次生成要运行一次 Codex，算进你的 Codex 用量。每次再取也一样。再取算不算 Sound 的额度，看不到。
- 同一时刻只运行一次 Codex。后来的调用排队，并报告 `Waiting for an earlier audio request`。最多排 8 个，再多就被拒绝，报 `RATE_LIMITED`。这是按服务进程算的，所以两个 Claude Code 窗口可以各运行一次。
- 一次 Codex 运行最多 15 分钟。到时插件会停掉它，报 `TIMEOUT`。之后的下载最多再用 120 秒。超时或取消以后，等停止命令执行完，或者大约五秒以后，调用就返回。这时 Codex 的子进程可能还要一小会儿才退干净。

### `generation_calls` 说明什么

每个结果都会写明，服务看到 Codex 调用了几次生成。这是从事件里数出来的次数，不是账单。

| 值 | 含义 |
| --- | --- |
| `0` | 一次也没看到。如果 Codex 没有完成运行、超时被停掉，或者用了子代理（`CODEX_FAILED`、`TIMEOUT`、`UNEXPECTED_AGENT_ACTIVITY`），这个数就不能确定。 |
| `1` | 要求过一次生成。不管文件存没存下来，都当作已经花了额度。也可能是 Sound 工具拒绝了这次请求，服务分辨不出来。 |
| 大于 `1` | 额度可能花了不止一次。 |
| `null` 或 `unknown` | 不知道：Codex 启动了，但什么都没读到；或者服务在记下任何东西之前就结束了。 |

`fetch_audio_result` 的正常值是 `0`。比 0 大，说明只让 Codex 取结果，它却又生成了。

这里只数生成工具的调用。如果报的是 `UNEXPECTED_SOUND_CALL`，说明 Codex 另外调用了一次没人要求的 Sound 工具，那一次也可能花了额度。

### 文件没到手时

失败的结果里有 `task_id`（知道的话）和 `recoverable`。`recoverable: true` 表示有一个花过额度、你还没拿到的声音，`fetch_audio_result` 也许能取到它。`recent_runs` 里也有这个字段。已经存好的声音在那里显示 `false`，因为什么都不缺；它照样可以再取。

如果你打断了一次调用，它的结果就送不到 Claude 那里了。插件会停掉 Codex，并把这次运行记下来。所以请让 Claude 调用 `get_status`，看 `recent_runs`。`cancelled` 表示运行被停掉了。`unknown` 表示还在运行，或者结束时没能留下记录。

### 运行记录和它的局限

插件把每次运行记在它的数据目录里的 `runs.jsonl` 文件中。`get_status` 和 `fetch_audio_result` 都靠这个文件。

- 运行记录只留最近 200 次：超过 400 次时，删到只剩最新的 200 次。更早的声音不能再通过插件取回。
- 两个 Claude Code 窗口共用这份记录。一个窗口正在删旧记录时，另一个窗口刚好写入，那一行就可能丢掉；这只发生在最后一次检查和替换文件之间的一瞬间。丢的如果是某次运行的第一条记录，这次运行就从 `recent_runs` 里消失，它的声音也不能再取。丢的如果是后面的记录，显示的生成次数就可能比实际的少。
- 服务在写记录的中途被强行结束时，可能留下残缺的一行，读的时候会跳过。极少数情况下，丢的正好是“又调用了一次生成”那条记录。这时这次运行显示为一次调用，它的第一个结果仍然可以取。

## Sound 的脾气

使用 Sound 工具时见到的（不是通过本插件）：

- 出来的声音常常很轻。插件会报告峰值，并用 `LOW_PEAK` 提醒，但不会替你放大。
- 听得见的那一段可能比要求的短。`seconds` 是整个文件的长度。
- 没有无缝循环的选项。

Sound 工具自己的说明写着：片段和提示词会存进你的账号。

[官方帮助页](https://help.openai.com/en/articles/20001764-generating-sound-in-chatgpt-and-codex)（2026-12-27 读的）写着：所有付费 ChatGPT 套餐都可以用 Sound，有用量限制；不能通过 API 使用；不支持特定艺人风格的音乐。

音频里可能带有听不出来的水印。帮助页没有提到水印。

插件交付的 WAV 文件和 Sound 工具给的完全一样。它不裁剪、不放大、不转换格式。

## 条款与官方页面

某个声音能不能用在某种用途上，比如商用，插件不替你判断。本文也不是法律意见。请看官方页面，它们随时可能改动：

- ChatGPT 和 Codex 里的 Sound：<https://help.openai.com/en/articles/20001764-generating-sound-in-chatgpt-and-codex>
- Codex 命令行：<https://learn.chatgpt.com/docs/codex/cli>
- 登录 Codex：<https://learn.chatgpt.com/docs/auth>
- 以非交互方式运行 Codex（本插件就是这样用它的）：<https://learn.chatgpt.com/docs/non-interactive-mode>
- 使用条款：<https://openai.com/policies/terms-of-use/>
- 使用政策：<https://openai.com/policies/usage-policies/>

## 工作区与安全边界

**Codex 是一个通用的智能体程序，有你这个用户的权限。** 插件没有拿掉它的能力，而是用三种办法约束它：

- 一份写死的执行单，要求它正好调用一次 Sound，描述、长度和种子都照你给的
- Codex 的只读沙箱，加上一个空的私有目录作为工作目录
- 运行结束后核对事件：生成调用了几次、参数对不对、有没有别的 Sound 调用。有一样对不上，就不保存文件

Sound 以外的工具调用，比如 Codex 读它自己的文档，插件不阻止，也不报告。你自己的 Codex 配置照样生效。

发出去什么、拿回来什么：

- 发出去的只有文字：执行单，里面有描述、长度和种子。项目里的文件一个也不发。描述不会出现在命令行上。
- 音频由服务自己下载，只用 HTTPS，只连 `oaiusercontent.com` 和它的子域名。不跟随跳转，最多接收 64 MiB。大小必须和 Sound 工具报的一致，文件必须是有效的 WAV。
- 插件不读 Codex 的登录文件。它运行 `codex login status`，只留下“是哪种登录”。它从 Codex 的环境里去掉 `CODEX_API_KEY`，让 Codex 用的就是检查过的那个登录。

文件：

- 只存到 Claude Desktop Code 已批准的工作区根目录里。绝对路径，以及通到外面的路径，都会被拒绝；经过链接或目录联接通到外面的也一样。
- 不覆盖已有的文件，哪怕它是在 Codex 运行期间才出现的。
- 如果另一个有同样权限的进程，恰好在保存的那一刻替换了目录，这不在防护范围内。

记录：

- 日志和运行记录里没有描述、路径、下载链接和账号信息。每次运行记的是：时间、工具、长度、种子、描述的 SHA-256、任务编号、次数、结局，以及文件的大小和 SHA-256。
- 结果里没有下载链接。`codex_message` 是失败的运行里 Codex 最后说的话，会截到 1000 个字符，并去掉链接。它是不可信的文字，可能重复你的描述。

## 故障排查

失败的结果以一句固定的说明开头。错误码在结构化结果和 `recent_runs` 里。

- **`CODEX_NOT_FOUND`：** 安装 Codex 命令行；如果它不在 Claude 看得到的 PATH 里，就填 `codex_path`。
- **`CODEX_LOGIN_REQUIRED`：** 用 ChatGPT 登录 Codex，不要用 API 密钥。`codex login status` 读不出结果时，报的也是它。
- **`CONFIG_INVALID`：** 说明里写着是哪一处。要么是从填写的或找到的路径启动不了 Codex，要么是插件的数据目录写不了或读不了。不管哪种，这次调用都没有生成。如果是 `fetch_audio_result` 报的，任务没有丢：修好数据目录再取。
- **`invalid_settings` 不为空：** Claude Code 传来的值不是绝对路径。`GPT_AUDIO_WORKSPACE_ROOT` 是项目目录，`GPT_AUDIO_PLUGIN_DATA` 是数据目录。这两项不由你设置；请重启 Claude Desktop。
- **`journal_readable: false`：** 运行记录读不了。这时 `recent_runs` 是空的，但不表示没运行过，也不表示没花额度。
- **`INVALID_INPUT`、`PATH_OUTSIDE_WORKSPACE`：** 有参数不符合[工具](#工具)一节的规则，或者输出路径通到了项目外面。
- **`WORKSPACE_ROOT_REQUIRED`：** 打开一个项目，并为它启用插件。如果有多个已批准的根目录，调用时要用 `workspace_root` 指明一个。
- **`OUTPUT_EXISTS`：** 换一个路径。如果文件是在 Codex 运行期间出现的，这次生成已经花了额度：把它取到别的路径。
- **`SOUND_TOOL_NOT_CALLED`：** Codex 运行完了，但没有生成。你的账号可能没有 Sound 工具。
- **`CODEX_FAILED`、`TIMEOUT`：** Codex 没有完成运行。先看 `generation_calls` 和 `recoverable`，再决定怎么办。
- **`GENERATION_FAILED`、`OUTPUT_MISSING`：** Sound 调用没有成功，或者结果里没有能用的文件。
- **`GENERATION_COUNT_MISMATCH`、`REQUEST_MISMATCH`、`UNEXPECTED_SOUND_CALL`、`UNEXPECTED_AGENT_ACTIVITY`：** Codex 做的和要求的不一样，所以没有保存文件。如果是 `UNEXPECTED_SOUND_CALL`，并且 `recoverable` 为 `true`，要的那个声音可以再取。
- **`DOWNLOAD_FAILED`、`INVALID_AUDIO`：** 声音生成了，但文件下载不了，或者不是支持的 WAV。先检查网络或代理服务器，然后再取。
- **`TASK_NOT_RECOVERABLE`：** 插件没有允许再取这个任务的记录。有一种少见的情况：前面的结果写着 `recoverable: true`，再取却报这个。原因是运行的结局记下来了，之前的状态却没能记下来。
- **数据目录里有名为 `.runs-<hex>.tmp` 的文件：** 这是整理运行记录时被中断留下的，可以放心删除。
- **服务启动不了：** 确认 Claude Desktop Code 看得到的 PATH 里有 Node.js 20 或更高版本，并且项目已启用插件。然后重启 Claude Desktop，或者新建一个 Desktop Local 会话。

## 从源码构建与测试

下面的命令都在仓库根目录运行，不要在插件目录里运行。打好的包写到 `plugins/gpt-audio/dist/server.mjs`。

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build
npm run test:dist
npm run test:host
npm --ignore-scripts run validate
claude plugin validate . --strict
claude plugin validate plugins/gpt-audio --strict
```

没有哪个测试会生成声音，或者启动真的 Codex 命令行。测试用的是假的，或者干脆没有。

安装后副本的测试、宿主冒烟测试和校验脚本读的是 Git 暂存区，因为插件市场安装的就是那里的内容。运行它们之前，先把改动加进暂存区。校验脚本还会用暂存的源码重新打包，要求和暂存的包完全一致。

`npm run test:host` 需要 PATH 里有 Claude Code 命令行。它把插件装进一个隔离的临时 Claude 配置，检查服务连得上、收得到设置。它不运行模型，也不调用工具。

## 验证情况

还没有通过本插件真正生成过声音。

- 自动测试、打包校验和宿主冒烟测试都在 Windows 上用 Node.js 26 跑过。它们用假的 Codex 命令行，覆盖了三个工具、事件核对、下载、运行记录和打好的包。
- 事件核对是对着 Codex 命令行 0.180.0 开发的。设计期间直接用 Codex 命令行做过一次生成和一次再取，没有经过本插件。

还没有跑过的：

- Node.js 20（声明的最低版本），以及 26 以外的其他版本
- macOS 和 Linux
- 用 npm 安装、以 `.cmd` 文件启动的 Codex 命令行；只用假的启动文件测过
- 要走代理服务器的网络
- 0.180.0 以外的 Codex 命令行版本

生成要排队时，以及被限流时，Codex 会报告什么，都还没有见过。

## 许可证

MIT © 2026 KPK。见 [LICENSE](LICENSE) 和 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
