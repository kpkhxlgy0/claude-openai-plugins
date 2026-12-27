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
- What would keep a sound from being saved is checked before Codex starts, as far as that is possible: the output path and its names, whether something exists there already, and whether the location can be written to and supports hard links.
- A description that holds invisible characters or a long run of blank characters is refused, so that the user sees all of what is approved. So is one with a line that looks like the task ID of a result.
- Every audio result reports the number of generation calls that the server saw, or that they could not be counted.
- It checks the event stream of Codex before it saves anything. If the run was not exactly the one generation that was requested, or the one fetch, no file is saved.
- Results carry warnings, also those of failed calls. `OTHER_TOOL_ACTIVITY` says that Codex also used something other than the Sound tool, as far as the server can see that, or reported a step that the server does not know.
- What Codex's model writes never gets into a result. `codex_message` is the reason that the Sound tool gave for a failed call, or a known message of the Codex CLI in fixed words.
- The file holds the bytes that the Sound tool delivered, is saved inside an approved workspace root, and never replaces an existing file.
- Each run is recorded in the plugin's data directory while it is going on, so an interrupted run can still be looked up. The run journal keeps the most recent 200 runs. A run is shown as recoverable only until its sound has been saved.
- The log and the run journal hold no descriptions, paths, download links, or account data.

Codex is a general agent that runs with the user's rights. The README lists what the plugin cannot prevent.

### Verification

- Unit, protocol, and process tests cover the three tools, the event check, the download, the WAV check, the run journal, time limits, and cancellation. They use a fake Codex CLI or none. The tests of the installed copy start the prebuilt server without `node_modules` and without Codex, and the host smoke test loads the plugin into an isolated Claude Code configuration.
- All of this was run on Windows with Node.js 26 only. Not run: Node.js 20, macOS, Linux, a drive without hard links, a Codex CLI installed by npm as a `.cmd` launcher, and a network that needs a proxy.
- The event check was developed against Codex CLI 0.180.0.
- Two options tell Codex to ignore project instructions in parent directories. Codex CLI 0.180.0 accepted them in a run that generated nothing; whether they work has not been verified.
- More is unverified, such as the answer to a queued generation and the format of a failure text. See "Verification status" in the README.

Live generation verified on 2026-12-27: one generation of 1 second and one fetch of the same sound through the installed plugin, on Windows with Codex CLI 0.180.0. Both ran with the two options above. See "Verification status" in the README.
