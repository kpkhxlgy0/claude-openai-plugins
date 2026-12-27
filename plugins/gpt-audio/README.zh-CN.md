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
- **项目文件夹要能写入，所在的磁盘要支持硬链接。** exFAT 和 FAT32 不支持硬链接，插件没法把文件存到那里。服务会在启动 Codex 之前先试一次。试不成，或者试的时候磁盘没有响应，调用就被拒绝，报 `CONFIG_INVALID: The output location is not writable or its file system does not support hard links`，不会生成。

插件是对着 Codex 命令行 0.180.0 开发的。别的版本不会被拒绝，但结果会带上 `CODEX_VERSION_UNTESTED` 警告。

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
| `description` | 必填；1 到 2000 个字符；规则见下。原样传给 Sound |
| `seconds` | 必填；0.1 到 180，每档 0.1；是整个文件的长度 |
| `seed` | 可选；0 到 9007199254740991 的整数。不给就由服务选一个，并写在结果里 |
| `output_path` | 可选；相对于工作区根目录的路径，以 `.wav` 结尾；那里不能已经有东西；规则见下 |
| `workspace_root` | 有多个已批准的工作区根目录时才需要，用来选其中一个 |

- `description` 的开头和结尾不许有空白。整段描述里，除了换行，不许有控制字符，也不许有看不见的字符。零宽连接符和表情符号用的变体选择符可以有。少数旗帜表情（比如苏格兰旗）里有看不见的字符，会被拒绝。空的字符最多连着出现三个；空白、零宽连接符、变体选择符和空的盲文字符都算空的字符。不许有以 `Task ID:` 开头的行，因为结果就是用这样的行写明任务编号的。
- `output_path` 最多 1024 个字符，其中每一段最多 255 个。在 macOS 和 Linux 上，每一段按 UTF-8 算还不能超过 255 个字节，大约是 80 个汉字。任何一段都不能是 `.` 或 `..`，所以路径不能以 `./` 开头。路径里不许有冒号、`CON` 这类 Windows 设备名，也不许有看不见的字符，零宽连接符和表情符号用的变体选择符除外。如果有链接通到别的文件夹，那个文件夹的真实名字也要符合这些规则。在 Windows 上，每一段里都不许有 `< > " | ? *`，也不许以点或空格结尾。

参数不合规则，调用会在启动 Codex 之前被拒绝。不给 `output_path` 时，文件存成 `.claude/generated-audio/gpt-audio/<UTC 日期和时间>-<随机字符>.wav`。

结果里有：相对路径和绝对路径、大小、SHA-256、采样率、位深、声道数、实际长度和要求的长度、峰值、种子、`task_id`、`generation_calls` 和 Codex 的版本。峰值（`peak_dbfs`）只对 16 位的文件测量；`-120` 表示整个文件无声。失败的结果里是另一些内容：错误、`generation_calls`、`task_id`、`recoverable` 和 `codex_message`。

成功和失败的结果都可能带警告。如果调用成功了，不管有哪种警告，文件都已经存好。失败的结果只可能带最后两种：

- `LOW_PEAK`：峰值低于 -30 dBFS，声音很轻。
- `DURATION_MISMATCH`：实际长度和要求的相差超过 0.05 秒。
- `TEMP_CLEANUP_PENDING`：有临时文件或临时目录还没能删掉。
- `CODEX_VERSION_UNTESTED`：Codex 的版本不是开发插件时用的那个。读不出版本时，成功的结果也会带它，失败的结果不带。
- `OTHER_TOOL_ACTIVITY`：这次运行里，Codex 还用了 Sound 以外的东西，比如运行命令、搜索网页、生成或查看图片，或者用了别的应用；或者报告了一个服务不认识的步骤。插件不说明是哪一种。没有这个警告，也不能证明什么，原因见[下文](#插件防不住什么)。

### `fetch_audio_result`

凭 `task_id` 把以前生成过的声音存下来，不要求新的生成。`output_path` 和 `workspace_root` 的规则同上。生成已经花了额度、文件却没到手时用它：超过时限、被打断、下载失败，或者目标路径被占用。已经存过的声音也可以再取，会另存一个文件。

它只接受本插件记录过、并且正好是一次正确生成的任务。别的任务会被拒绝，报 `TASK_NOT_RECOVERABLE`。

## 额度、并发与重试

- **每次生成都花你 ChatGPT 套餐里 Sound 的额度。** 插件看不到还剩多少。随插件带的 Skill 要求 Claude 事先说明每一次生成，并等你同意。
- **什么都不自动重试。** 失败的调用就停在那里，由你决定下一步。
- 每次生成要运行一次 Codex，算进你的 Codex 用量。每次重新取回也一样。重新取回算不算 Sound 的额度，看不到。
- 同一时刻只运行一次 Codex。后来的调用排队，并报告 `Waiting for an earlier audio request`。最多排 8 个，再多就被拒绝，报 `RATE_LIMITED`。这是按服务进程算的，所以两个 Claude Code 窗口可以各运行一次。
- 一次 Codex 运行最多 15 分钟。到时插件会停掉它，报 `TIMEOUT`。之后的下载最多再用 120 秒。
- 超时或取消以后，收尾可能要 20 秒左右，比如 Codex 启动的某个进程还占着临时目录的时候。下一个调用要等收尾做完。

### `generation_calls` 说明什么

每个结果都会写明，服务看到 Codex 调用了几次生成。这是从 Codex 的输出里数出来的次数，不是账单。

| 值 | 含义 |
| --- | --- |
| `0` | 一次也没看到。只有 Codex 根本没有启动时，才能确定没有生成：调用被拒绝了，或者 Codex 启动不了。如果运行失败了、超时被停掉了，或者被取消了，仍然可能生成过。 |
| `1` | 看到 Codex 调用了一次生成。不管文件存没存下来，都当作已经花了额度。如果是 Sound 工具拒绝了这次请求，服务看不出有没有扣额度。 |
| 大于 `1` | 额度可能花了不止一次。 |
| `null` | 数不出来。结果的文字部分把它写成 `unknown`。 |

`CODEX_FAILED` 加上 `0` 有两种可能：Codex 启动不了，或者运行到一半断了。从结果里分不出是哪一种。

一次生成也没看到，并且有下面任何一种情况时，这个值是 `null`：

- Codex 启动了，但什么都没读到。
- Codex 用了子代理，子代理的调用不一定都看得到。
- Codex 调用了别的 Sound 工具。
- Codex 的输出有一行是坏的，或者输出太长。被取消的运行不查这一项。
- 输出里提到了生成工具，但名字的写法服务不认识。
- 在 `recent_runs` 里：这次运行还没结束，或者服务在记下生成之前就结束了。

如果运行没有正常结束、被取消了，或者有上面任何一种情况，那么 `1` 和更大的数只表示“至少这么多次”。

`fetch_audio_result` 的正常值是 `0`。比 0 大，说明只让 Codex 取回结果，它却又生成了。`null` 表示数不出来。

这里只数生成工具的调用。任何一次失败的运行里都可能还有别的 Sound 调用，比如把一段声音接长；那些调用也可能花了额度。报 `UNEXPECTED_SOUND_CALL` 时，很可能有过这样的调用。报别的错误，也不能排除。如果值是 `0`，服务也没有看到这样的调用；只有查询结果的那种调用可能例外。

### 文件没到手时

失败的结果里有 `task_id`（知道的话）和 `recoverable`。生成失败后，`recoverable: true` 表示有一次生成很可能花了额度，声音却没有存下来，`fetch_audio_result` 也许能取到它。取回失败后，它只表示这个任务还可以再取一次。

`recent_runs` 里也有这个字段。只要声音已经存下来了，不管是那次运行自己存的，还是后来用 `fetch_audio_result` 存的，那里都显示 `false`。这是插件读运行记录时算出来的，第一次运行的那条记录并没有改写。存好的声音仍然可以再取，会另存一个文件。

如果你打断了一次调用，它的结果就送不到 Claude 那里了。插件会停掉 Codex，并把这次运行记下来。所以请让 Claude 调用 `get_status`，看 `recent_runs`：

- `cancelled` 表示运行被停掉了，没有存下文件。
- `unknown` 表示还在运行，或者结束时没能留下记录。如果是后一种，文件也可能已经存好了，先找一找。
- `generation_calls` 是 `0`，表示停掉的时候还没看到生成；当时正要发出的那一次，不能排除。是 `null`，表示谁也不知道。
- 如果在 Codex 启动之前就打断了，那次调用不会出现在里面。

### 运行记录和它的局限

插件把每次运行记在它的数据目录里的 `runs.jsonl` 文件中。`get_status` 和 `fetch_audio_result` 都靠这个文件。数据目录是 Claude 配置目录里的 `plugins/data/gpt-audio-kpk-plugins/`。Claude 配置目录一般是你用户目录下的 `.claude`。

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

- 一份固定的指令，要求它正好调用一次 Sound，描述、长度和种子都照你给的
- Codex 的只读沙箱，一个空的私有目录作为工作目录，再加两个选项，要求它不理会上级目录里的 `AGENTS.md`
- 运行结束后检查 Codex 的输出：生成调用了几次、参数对不对、有没有别的 Sound 调用。有一样对不上，就不保存文件

Sound 以外的工具调用，插件不阻止。服务看得到的，会用 `OTHER_TOOL_ACTIVITY` 警告报告出来。

发出去什么、拿回来什么：

- 插件发给 Codex 的只有文字：那份固定的指令，里面填上描述、长度和种子；取回时只填任务编号。插件不发送你项目里的任何文件。描述不会出现在命令行上。
- 音频由服务自己下载，只用 HTTPS，只连 `oaiusercontent.com` 和它的子域名。不跟随跳转，最多接收 128 MiB。大小必须和 Sound 工具报的一致，文件必须是有效的 WAV。
- 插件不读 Codex 的登录文件。它运行 `codex login status`，只留下“是哪种登录”。它从 Codex 的环境里去掉 `CODEX_API_KEY`，让 Codex 用的就是检查过的那个登录。

文件：

- 只存到 Claude Desktop Code 已批准的工作区根目录里。绝对路径，以及通到外面的路径，都会被拒绝；经过链接或目录联接通到外面的也一样。
- 不覆盖已有的文件，哪怕它是在 Codex 运行期间才出现的。
- 如果另一个有同样权限的进程，恰好在保存的那一刻替换了目录，这不在防护范围内。

记录：

- 日志和运行记录里没有描述、路径、下载链接和账号信息。每次运行记的是：时间、工具、长度、种子、描述的 SHA-256、任务编号、次数、成功还是哪种错误，以及文件的大小和 SHA-256。
- 结果里没有下载链接。
- `codex_message` 写的是失败的原因。如果是要求的那次 Sound 调用失败了，它是 Sound 工具给的文字。如果是整个运行失败了，插件认得 Codex 命令行 0.180.0 的几种说明，比如用量到了上限，或者模型太忙。插件用固定的英文句子写出来，可能的话还带上什么时候可以再试，或者 HTTP 状态码。其他情况都是 `null`；别的版本的命令行换了说法，也是 `null`。它绝不是 Codex 的模型写的话。它会截到 1000 个字符，并去掉链接。请把它当作不可信的文字，它可能重复你的描述。

## 插件防不住什么

- **Codex 能读你的文件。** 它是一个通用的智能体程序，有你的权限。运行期间，你能读的文件它都能读，读到的内容会发给 OpenAI。只读沙箱只管它运行的命令。你连到 ChatGPT 的应用、在 Codex 里配置的 MCP 服务，以及网页搜索，都不受沙箱限制。
- **描述可能被人利用。** 调用插件的一方能加进 Codex 指令里的文字，只有描述。所以要先给你看过、等你同意；也正因为这样，不许有看不见的字符。同意之前，请读一遍描述。
- **`OTHER_TOOL_ACTIVITY` 不可能报全。** 它表示服务看到 Codex 用了 Sound 以外的东西，或者 Codex 报告了一个服务不认识的步骤。但是每次运行里，Codex 都要执行几步脚本，去找 Sound 工具、读它的说明。这些步骤不管有没有害，在输出里看起来都一样，所以插件不报告它们。没有这个警告，也不能证明什么。
- **能限制付费生成的，只有你的同意。** 请保留 `generate_audio` 的批准提示。如果你永久允许了这个工具，就没有别的东西能限制付费生成了。
- **你的环境变量和 Codex 设置对运行有效。** 除了 `CODEX_API_KEY`，你的环境变量都会传给它。你在 Codex 里的用户级配置和指令也照样生效。上级目录里可能还有项目指令。插件要求 Codex 不理会它们，但这有没有用，还没有验证过。
- **服务被强行结束时，停不掉 Codex。** 正在进行的 Codex 运行仍然可能完成一次付费的生成。之后请查看 `get_status`。
- **数据目录里的内容，插件是相信的。** 能写这个目录的人，可以让 `fetch_audio_result` 为他指定的任务编号运行一次 Codex。这不要求生成，传给 Codex 的也只有这个编号。
- **Node 可能把下载链接写进日志。** 设了 `NODE_DEBUG=fetch` 时，Node 会这样做。

## 故障排查

失败的结果以错误码和一句固定的英文说明开头，比如 `CODEX_FAILED: Codex did not complete the run`。下面的括号里就是这些说明。在 `recent_runs` 里，错误码写在 `outcome` 中。Codex 启动之前就被拒绝的调用，不会出现在那里。

- **`CODEX_NOT_FOUND`**（`The Codex CLI was not found; install it, or check the codex_path option`）：安装 Codex 命令行；如果它不在 Claude 看得到的 PATH 里，就填 `codex_path`。查找 Codex 超过 20 秒时，报的也是它，比如 PATH 里有一个没有响应的网络盘。
- **`CODEX_LOGIN_REQUIRED`**（`Codex must be signed in with a ChatGPT account`）：用 ChatGPT 登录 Codex，不要用 API 密钥。`codex login status` 读不出结果时，报的也是它。
- **`CONFIG_INVALID`** 有三种原因。不管哪种，这次调用都没有生成；你想取回的声音也没有丢。
  - 说明里提到 Codex 或 `codex_path`：从填写的或找到的路径启动不了 Codex。请改正 `codex_path`。
  - `The plugin data directory is not writable` 或 `The run journal could not be read`：请修好[数据目录](#运行记录和它的局限)，或者里面的 `runs.jsonl` 文件。
  - `The output location is not writable or its file system does not support hard links`：插件没法把文件存到那里，或者服务试着存的时候，磁盘没有响应（最多等 20 秒）。在这之前对路径的检查没有时限，所以磁盘没有响应时，调用也可能一直等在那里。让文件夹可以写入，或者换用另一个磁盘上的项目。原因排除以后，再调用才有用。
- **`invalid_settings` 不为空：** Claude Code 传来的值不是绝对路径。`GPT_AUDIO_WORKSPACE_ROOT` 是项目目录，`GPT_AUDIO_PLUGIN_DATA` 是数据目录。这两项不由你设置；请重启 Claude Desktop。
- **`journal_readable: false`：** 运行记录读不了。这时 `recent_runs` 是空的，但不表示没运行过，也不表示没花额度。这个文件是[数据目录](#运行记录和它的局限)里的 `runs.jsonl`。
- **`INVALID_INPUT`**（`Audio tool input is invalid` 或 `Output filename extension must be .wav`）：有参数不符合[工具](#工具)一节的规则。Codex 没有启动。
- **`PATH_OUTSIDE_WORKSPACE`**（说明里写着路径哪里不对）：输出路径通到了项目外面，或者含有不允许的内容。生成已经花了额度之后也可能报它：运行期间，目标或者路上的某个文件夹变了。如果 `recoverable` 是 `true`，就把声音取到别的路径。
- **`OUTPUT_EXISTS`**（`Output path already exists`）：换一个路径。如果文件是在 Codex 运行期间出现的，这次生成已经花了额度：把它取到别的路径。
- **`WORKSPACE_ROOT_REQUIRED`**（`No approved workspace root is configured` 或 `Multiple workspace roots require an explicit approved selector`）：打开一个项目，并为它启用插件。如果有多个已批准的根目录，调用时要用 `workspace_root` 指明一个。如果项目开着，却还是一个根目录都没有，说明插件没能读到这份列表。再试一次，下一次调用可能会重新读取。还是不行，就重启 Claude Desktop。如果项目是在运行期间关掉的，这次生成可能已经花了额度，请看 `recoverable`。
- **`RATE_LIMITED`**（`Too many audio requests are already queued`）：已经有 8 个调用在排队。这一个没有启动。
- **`INTERNAL_ERROR`**（比如 `An unexpected error occurred` 或 `Output file could not be published`）：出了没有料到的问题。它可能发生在生成已经花了额度之后，比如磁盘满了，或者文件夹变得不能写入。先看 `generation_calls`、`task_id` 和 `recoverable`，排除原因，然后重新取回这个声音，存到同一个项目，或者另一个磁盘上的项目。
- **`SOUND_TOOL_NOT_CALLED`**（`Codex finished without making the requested Sound tool call`）：你的账号可能没有 Sound 工具。如果 `generation_calls` 是 `null`，说明 Codex 调用的是别的 Sound 工具。
- **`CODEX_FAILED`**（`Codex did not complete the run`）和 **`TIMEOUT`**（`Codex did not finish within the time limit and was stopped`）：先看 `generation_calls` 和 `recoverable`，再决定怎么办。`codex_message` 里可能有原因。
- **`GENERATION_FAILED`**（`The Sound tool call did not complete successfully`）：Sound 工具拒绝了这次调用，或者没有做完。`codex_message` 里可能有原因。
- **`OUTPUT_MISSING`**（`The Sound tool result did not include the expected audio file`）：结果里没有能用的文件，或者那是另一个任务的结果。
- **Codex 做的和要求的不一样。** 文件没有保存。如果 `recoverable` 是 `true`，要的那个声音仍然可以取回。
  - `GENERATION_COUNT_MISMATCH`（`Codex made a generation call that was not requested or could not be counted, so no audio was published`）：如果工具名的写法服务不认识，那次调用就数不进去。这时 `generation_calls` 是其他生成调用的次数；没有其他的，就是 `null`。
  - `REQUEST_MISMATCH`（`The generation call did not match the request exactly, so no audio was published`）
  - `UNEXPECTED_SOUND_CALL`（`Codex made a Sound tool call that was not requested, so no audio was published`）
  - `UNEXPECTED_AGENT_ACTIVITY`（`Codex used other agents, so its generation calls could not be counted and no audio was published`）
- **`DOWNLOAD_FAILED`**（`The generated audio could not be downloaded`）：声音生成了，但下载不了。先检查网络或代理服务器，然后重新取回。
- **`INVALID_AUDIO`**（`The downloaded file is not a supported WAV file`）：声音生成了，但插件用不了这个文件。重新取回很可能只是多花一次 Codex 运行，然后同样失败：在唯一一次直接试用里，取回的文件和第一次拿到的一个字节都不差。
- **`TASK_NOT_RECOVERABLE`**（`This task is not recorded as one whose audio can be fetched again`）：运行记录里查不到这个任务，或者那次运行不是正好一次符合要求的生成。也可能是太久以前的任务，见[运行记录的局限](#运行记录和它的局限)。
- **输出文件夹或它的上级文件夹里，有名为 `.gpt-audio-<hex>.tmp` 的空文件：** 服务检查那里能不能存文件时留下的。如果是调用被取消了，或者磁盘没有响应，那么磁盘恢复以后，服务还会把它删掉；如果服务在这之前就结束了，它会一直留着。如果这样的文件不是空的，就是保存声音时留下的。没有调用在运行时，两种都可以删除。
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

检查安装后副本的测试、连接 Claude Code 的测试（`npm run test:host`）和校验脚本，读的都是 Git 暂存区，因为插件市场安装的就是那里的内容。运行它们之前，先把改动加进暂存区。校验脚本还会用暂存的源码重新打包，要求和暂存的包完全一致。

`npm run test:host` 需要 PATH 里有 Claude Code 命令行。它把插件装进一个隔离的临时 Claude 配置，检查服务连得上、收得到设置。它不运行模型，也不调用工具。

## 验证情况

已在 2026-12-27 通过本插件真正生成过声音：用装好的插件做了一次生成、一次取回，在 Windows 上，Codex 命令行是 0.180.0。

那一次看到的：

- 插件是用 Claude Code 的插件安装命令装的，再由一个小的测试客户端启动它打好的服务。`generate_audio` 调用了一次，要一个 1 秒的声音。服务看到一次生成调用，存下一个 1.0 秒的 WAV 文件（48 kHz、16 位、立体声，峰值 -7.6 dBFS），没有警告。
- 接着对同一个任务调用了一次 `fetch_audio_result`。服务没有看到生成调用，存下的第二个文件和第一个逐字节相同。
- 在一个 Claude Code 会话里，装好的插件的 `get_status` 经 Claude Code 本身答了话。

测过的（都只在 Windows 上，用 Node.js 26）：

- 本仓库的测试、打包校验和 `claude plugin validate` 都通过了。有一个给别的系统用的测试跳过了。
- 测试覆盖了三个工具、对 Codex 输出的检查、从本机测试服务器下载、WAV 检查、保存文件、运行记录、时限和取消。需要 Codex 的地方，用的是假的 Codex。这类测试如果要单独启动服务，启动的是源码，不是打好的包。
- 在这些测试里，打好的包只在没有 Codex 的情况下启动过：它列出了自己的工具，回答了 `get_status`，Claude Code 也连上了它（`npm run test:host`）。

用真的 Codex 命令行 0.180.0 试过的（直接用，没有经过本插件）：

- 设计期间做过一次生成和一次取回。那个声音长 1 秒。对 Codex 输出的检查，就是照这两次运行开发的。
- 2026-12-27 做过一次不生成声音的运行。Codex 接受了那两个要求它不理会项目指令的选项。上面那次真生成就带着这两个选项，所以加上它们以后 Sound 工具是正常的。它们有没有起作用，还没有验证过。

还没有跑过的：

- 由 Claude Code 的模型自己发起的生成；那次真生成用的是测试客户端
- Node.js 20（声明的最低版本），以及 26 以外的其他版本
- macOS 和 Linux
- 真的不支持硬链接的磁盘，或者真的没有响应的磁盘；测试里只是模拟
- 用 npm 安装、以 `.cmd` 文件启动的 Codex 命令行；只用假的启动文件测过
- 要走代理服务器的网络
- 0.180.0 以外的 Codex 命令行版本

还没有见过，所以不知道的：

- Codex 在一段脚本里连续调用几次生成时，每次调用会不会都出现在输出里。如果不会，`generation_calls` 就会偏少
- 超过 90 秒的声音会是什么样，虽然 `seconds` 最多可以填 180
- 生成要排队时，Sound 工具会回答什么。插件按假定的格式读取
- Sound 调用失败，或者整个运行失败时，Codex 用什么形式转达原因。插件按 Codex 公开的事件类型读取
- 被限流时，Codex 会报告什么

## 许可证

MIT © 2026 KPK。见 [LICENSE](LICENSE) 和 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
