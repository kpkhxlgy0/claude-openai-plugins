# KPK 的 Claude Code 插件

本仓库是一个 Claude Code 插件市场（marketplace），名字是 `kpk-plugins`。

[English](README.md)

## 插件

| 插件 | 用途 |
| --- | --- |
| [`gpt-image`](plugins/gpt-image/README.zh-CN.md) | 通过内置的本地 MCP server，在项目中使用 OpenAI GPT Image 模型生成和编辑图像。 |

## 安装

先添加 marketplace，再从中安装插件：

```bash
claude plugin marketplace add <repository-url-or-local-path>
```

```bash
claude plugin install gpt-image@kpk-plugins
```

运行要求、配置、工具和费用见插件自己的 README。

## 仓库结构

- `.claude-plugin/marketplace.json`：marketplace 清单。
- `plugins/`：每个插件一个目录，只放安装到用户机器上的文件，包括预构建的 server。
- `src/`：TypeScript 源码，每个插件一个目录，另有 `src/shared/` 放各插件共用的代码。
- `test/`：测试，每个插件一个目录，另有 `test/shared/` 测试共用的代码和仓库本身。
- `scripts/`：构建和校验脚本。

从源码构建和测试的步骤见[插件的 README](plugins/gpt-image/README.zh-CN.md#从源码构建与测试)，命令在仓库根目录运行。

## 许可证

MIT © 2026 KPK。参见 [LICENSE](LICENSE)。第三方声明随插件提供：[gpt-image](plugins/gpt-image/THIRD_PARTY_NOTICES.md)。
