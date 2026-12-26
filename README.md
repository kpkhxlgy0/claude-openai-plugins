# KPK plugins for Claude Code

This repository is a Claude Code plugin marketplace named `kpk-plugins`.

[简体中文](README.zh-CN.md)

## Plugins

| Plugin | What it does |
| --- | --- |
| [`gpt-image`](plugins/gpt-image/README.md) | Generate and edit project images with OpenAI GPT Image models through a bundled local MCP server. |

## Install

Add the marketplace, then install a plugin from it:

```bash
claude plugin marketplace add <repository-url-or-local-path>
```

```bash
claude plugin install gpt-image@kpk-plugins
```

The plugin's README covers its requirements, configuration, tools, and costs.

## Repository layout

- `.claude-plugin/marketplace.json`: the marketplace manifest.
- `plugins/`: one directory per plugin, holding only the files that are installed on a user's machine, including the prebuilt server.
- `src/`: TypeScript sources, one directory per plugin plus `src/shared/` for code the plugins share.
- `test/`: tests, one directory per plugin plus `test/shared/` for the shared code and the repository itself.
- `scripts/`: the build and package validation scripts.

To build and test from source, follow [the plugin's README](plugins/gpt-image/README.md#build-and-test-from-source). Run the commands from the repository root.

## License

MIT © 2026 KPK. See [LICENSE](LICENSE). Third-party notices ship with the plugin: [gpt-image](plugins/gpt-image/THIRD_PARTY_NOTICES.md).
