# Changelog

All notable changes to this plugin are documented in this file.

## [0.1.0] - 2026-12-27

### Added

- `generate_audio`: has the local Codex CLI generate one sound with its Sound tool from a description, a length, and an optional seed, and saves it as a new WAV file in the project.
- `fetch_audio_result`: saves a sound that was generated earlier, by its task ID, without asking for a new generation. For sounds that were paid for but did not arrive.
- `get_status`: reports the Codex CLI, its sign-in, the workspace roots, and the last five runs. It generates nothing.
- The Skill `gpt-audio`, which asks for the user's approval before every generation, an internal Skill for reporting results, and the command `/gpt-audio:setup`.
- One optional setting, `codex_path`. The plugin uses the ChatGPT sign-in of the Codex CLI and has no key to enter.

What the plugin guarantees:

- It never retries automatically. One Codex run takes place at a time in each server process, and it is stopped after 15 minutes.
- Every audio result reports the number of generation calls that the server saw, or that this number is unknown.
- It checks the event stream of Codex before it saves anything. If the run was not exactly the one generation that was requested, or the one fetch, no file is saved.
- The file holds the bytes that the Sound tool delivered, is saved inside an approved workspace root, and never replaces an existing file.
- Each run is recorded in the plugin's data directory while it is going on, so an interrupted run can still be looked up. The run journal keeps the most recent 200 runs.
- The log and the run journal hold no descriptions, paths, download links, or account data.

### Verification

- Unit, protocol, and process tests cover the three tools, the event check, the download, the WAV check, the run journal, time limits, and cancellation. They use a fake Codex CLI or none. The tests of the installed copy start the prebuilt server without `node_modules`, and the host smoke test loads the plugin into an isolated Claude Code configuration.
- All of this was run on Windows with Node.js 26 only. Not run: Node.js 20, macOS, Linux, a Codex CLI installed by npm as a `.cmd` launcher, and a network that needs a proxy.
- The event check was developed against Codex CLI 0.180.0.

No live generation has been run through this plugin yet.
