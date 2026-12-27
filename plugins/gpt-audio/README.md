# GPT Audio plugin for Claude Desktop Code

Generate sound effects, ambience, and instrumental audio into project files through the Sound tool of the local Codex CLI. One call asks for one sound and saves it as one new WAV file inside the project. The plugin never overwrites a file, never retries on its own, and never changes the audio it receives.

[简体中文](README.zh-CN.md)

## Quick start

1. Install the plugin: `claude plugin marketplace add <repository-url-or-local-path>`, then `claude plugin install gpt-audio@kpk-plugins`.
2. Install the Codex CLI and sign in with a paid ChatGPT plan, for example with `codex login`. There is no API key to enter.
3. Restart Claude Desktop or start a new Desktop Local session, then run `/gpt-audio:setup`. It should report `codex_found: true` and `login_method: chatgpt`.
4. Ask Claude to "generate a two-second sound of a wooden door closing". Claude says what it is going to generate and waits for your approval, because the call spends Sound allowance. The file is saved under `.claude/generated-audio/gpt-audio/`.

## Supported Claude surface

This plugin is for **Claude Desktop Code**, the project-oriented Code experience in the Claude Desktop application. **Claude Desktop Chat is not supported.** The plugin is not an MCPB package and not a remote MCP service.

## Install

In Claude Desktop Code:

1. Open the target project.
2. Open **Settings → Plugins**. Labels may vary slightly by Claude release.
3. Add this repository as a marketplace, then install `gpt-audio@kpk-plugins`.
4. Enable the plugin for the project.

From a terminal, with the Claude Code CLI:

```bash
claude plugin marketplace add <repository-url-or-local-path>
```

```bash
claude plugin install gpt-audio@kpk-plugins
```

This installs the plugin at user scope, for all of your projects; `--scope project` and `--scope local` limit it. Installing the plugin does not give Claude permission to use its tools.

The marketplace manifest is at the repository root, and its entry for this plugin points to `./plugins/gpt-audio`. Only that directory is installed on your machine.

## Runtime requirement

- **Node.js 20 or later** on the PATH that Claude Desktop Code sees. The plugin starts the prebuilt `dist/server.mjs` directly. It needs no `node_modules`, and it does not run npm or npx.
- **The Codex CLI, signed in with a paid ChatGPT plan.** OpenAI documents [how to install it](https://learn.chatgpt.com/docs/codex/cli) and [how to sign in](https://learn.chatgpt.com/docs/auth). A Codex that is signed in with an API key does not work: the call is refused with `CODEX_LOGIN_REQUIRED` before Codex starts a run. The plugin does not install Codex, sign it in, or change its configuration.

The plugin was developed against Codex CLI 0.180.0. Other versions are not refused, but every successful result then carries the warning `CODEX_VERSION_UNTESTED`.

**Behind a proxy:** the server downloads the audio itself, and the plugin sets `NODE_USE_ENV_PROXY=1` for that. Node.js 22.21 or later in the 22 line, and 24 or later, then use your proxy environment variables. Older versions ignore the setting and connect directly.

## Configuration

There is one option, and it may stay empty: **Codex CLI path** (`codex_path`). Fill it in only if Codex is installed but not on the PATH that Claude sees. It takes the absolute path of the executable, on Windows an `.exe` or `.cmd` file.

Claude Desktop itself does not provide this configuration screen. In an interactive Claude Code terminal:

1. Run `/plugin`.
2. Open `Installed`.
3. Select `gpt-audio`.
4. Choose `Configure options`.

Then restart Claude Desktop or start a new Desktop Local session.

## Tools

### `get_status`

Reports how Codex is set up and what the last five runs did. It generates nothing and starts no Codex run; it only calls `codex --version` and `codex login status`. `/gpt-audio:setup` uses this tool alone.

| Field | Meaning |
| --- | --- |
| `codex_found`, `codex_version` | whether the Codex CLI was found, and its version |
| `tested_codex_version` | the version that the plugin was developed against |
| `login_method` | `chatgpt`, `api_key`, `none`, or `unknown` |
| `codex_path_configured` | whether the option `codex_path` is filled in |
| `invalid_settings` | the names of settings that were given but ignored, because they are not absolute paths |
| `workspace_roots` | the directories that files may be saved in |
| `default_relative_output_dir` | where files go if no path is given |
| `journal_readable` | whether the record of earlier runs could be read; if it is `false`, `recent_runs` is empty even if there were runs |
| `recent_runs` | the last five runs, newest first: `started_at`, `tool`, `outcome`, `generation_calls`, `task_id`, `recoverable` |
| `server_version` | the version of the plugin's server |

The status cannot tell whether your account offers the Sound tool or how much allowance is left.

### `generate_audio`

Has Codex generate one sound and saves it. **Every call asks for one paid generation.**

| Input | Rules |
| --- | --- |
| `description` | required; 1 to 2000 characters, without tabs, carriage returns, or other control characters; line feeds are allowed. It is passed on unchanged |
| `seconds` | required; 0.1 to 180, in steps of 0.1; the length of the whole file |
| `seed` | optional; a whole number from 0 to 9007199254740991. If it is missing, the server picks one and reports it |
| `output_path` | optional; relative to the workspace root, ending in `.wav`; nothing may exist there yet |
| `workspace_root` | needed only if there are several approved roots; it selects one of them |

Without `output_path`, the file is saved as `.claude/generated-audio/gpt-audio/<UTC date and time>-<random>.wav`.

The result holds the relative and the absolute path, the size, the SHA-256 hash, the sample rate, the bit depth, the number of channels, the actual and the requested length, the peak level, the seed, the `task_id`, `generation_calls`, and the Codex version. The peak level (`peak_dbfs`) is measured for 16-bit files only; `-120` stands for a silent file. A result can carry these warnings. The file is saved in each case:

- `LOW_PEAK`: the peak is below -30 dBFS, so the clip is very quiet.
- `DURATION_MISMATCH`: the actual length differs from the requested one by more than 0.05 seconds.
- `CODEX_VERSION_UNTESTED`: the Codex version is not the one the plugin was developed against, or it is unknown.
- `TEMP_CLEANUP_PENDING`: a temporary file or directory could not be removed yet.

### `fetch_audio_result`

Saves a sound that was generated earlier, by its `task_id`, without asking for a new generation. `output_path` and `workspace_root` work as above. Use it when a generation was paid for, but its file did not arrive: after a time limit, an interruption, or a failed download, or because the target path was taken. It also gets a sound again that was already saved, and writes a second file.

It accepts only tasks that this plugin has on record as exactly one correct generation. Other tasks are refused with `TASK_NOT_RECOVERABLE`.

## Allowance, concurrency, and retries

- **Every generation spends the Sound allowance of your ChatGPT plan.** The plugin cannot see how much is left. The included Skill tells Claude to state each generation beforehand and to wait for your approval.
- **Nothing is retried automatically.** A failed call stays failed until you decide otherwise.
- Each generation takes one Codex run, which counts toward your Codex usage. So does each fetch. Whether fetching also counts toward the Sound allowance is not visible.
- One Codex run at a time: further calls wait and report `Waiting for an earlier audio request`. Up to 8 calls can wait; the next one is refused with `RATE_LIMITED`. This applies to each server process, so two Claude Code windows can run one each.
- A Codex run may take 15 minutes. Then the plugin stops it and reports `TIMEOUT`. The download may take another 120 seconds. After a time limit or a cancellation, the call returns once the kill command has ended, or after about five seconds. A child process of Codex may still be exiting for a moment.

### What `generation_calls` tells you

Every result says how many generation calls the server saw Codex make. This is a count of events, not a bill.

| Value | Meaning |
| --- | --- |
| `0` | None was seen. If Codex did not complete the run, was stopped at the time limit, or used other agents (`CODEX_FAILED`, `TIMEOUT`, `UNEXPECTED_AGENT_ACTIVITY`), this is not certain. |
| `1` | One generation was requested. Treat it as charged, whether or not a file was saved. The Sound tool may also have refused it, which the server cannot tell. |
| more than `1` | The allowance may have been spent more than once. |
| `null` or `unknown` | Not known: Codex was started, but nothing could be read from it, or the server ended before it recorded anything. |

After `fetch_audio_result`, the normal value is `0`. A higher number means that Codex generated although it was only asked to fetch.

Only calls of the generation tool are counted. If a run fails with `UNEXPECTED_SOUND_CALL`, Codex made another Sound call that nobody asked for, and that one may have been charged as well.

### When a file did not arrive

A failed result has a `task_id`, if one is known, and the field `recoverable`. `recoverable: true` means that there is a paid sound you do not have yet, and that `fetch_audio_result` may get it. The same field is in `recent_runs`. A saved sound shows `false` there, because nothing is missing; it can be fetched again all the same.

If you interrupt a call, its result cannot reach Claude any more. The plugin stops Codex and records the run, so ask for `get_status` and look at `recent_runs`. The outcome `cancelled` means that the run was stopped. `unknown` means that it is still going, or that it ended without a record.

### The run journal and its limits

The plugin records each run in the file `runs.jsonl` in its data directory. `get_status` and `fetch_audio_result` depend on this file.

- The run journal keeps the most recent 200 runs: once it holds more than 400, it is cut down to the newest 200. Older sounds can no longer be fetched through the plugin.
- Two Claude Code windows share the journal. If one of them cuts it down while the other one is writing, a line can be lost in the instant between the last check and the replacement of the file. If this is the first record of a run, the run disappears from `recent_runs`, and its sound can no longer be fetched. If it is a later record, the run can show fewer generation calls than it made.
- A server that is killed while it writes a record can leave a damaged line, which is skipped. In the rare case that this record said that a second generation call was made, the run shows one call, and its first result can still be fetched.

## What to expect from Sound

Seen while using the Sound tool, not through this plugin:

- The output is often very quiet. The plugin reports the peak level and warns with `LOW_PEAK`, but it does not amplify anything.
- The audible part can be shorter than the length you asked for. `seconds` is the length of the whole file.
- There is no option for a seamless loop.

From the Sound tool's own description: clips and prompts are saved in your account.

From the [official help page](https://help.openai.com/en/articles/20001764-generating-sound-in-chatgpt-and-codex), read on 2026-12-27: Sound is available on all paid ChatGPT plans and has usage limits, it cannot be used through the API, and it does not support music in the style of specific artists.

The audio may carry an inaudible watermark. The help page did not mention one.

The plugin delivers the WAV file exactly as the Sound tool provides it. It does not trim, amplify, or convert.

## Terms and official pages

The plugin does not decide whether you may use a sound for a certain purpose, commercially for example, and this README is not legal advice. Read the official pages, which may change at any time:

- Sound in ChatGPT and Codex: <https://help.openai.com/en/articles/20001764-generating-sound-in-chatgpt-and-codex>
- Codex CLI: <https://learn.chatgpt.com/docs/codex/cli>
- Signing in to Codex: <https://learn.chatgpt.com/docs/auth>
- Running Codex non-interactively, which is what this plugin does: <https://learn.chatgpt.com/docs/non-interactive-mode>
- Terms of use: <https://openai.com/policies/terms-of-use/>
- Usage policies: <https://openai.com/policies/usage-policies/>

## Workspace and security boundary

**Codex is a general-purpose agent that runs with your user's permissions.** The plugin does not take its abilities away. It constrains Codex in three ways:

- a fixed instruction sheet, which asks for exactly one Sound call with exactly your description, length, and seed
- Codex's read-only sandbox and an empty private directory as the working directory
- a check of the event stream after the run: the number of generation calls, their arguments, and any other Sound call. If something does not match, no file is saved

Tool calls outside of Sound, such as Codex reading its own documentation, are neither blocked nor reported. Your own Codex configuration applies to the run.

What goes in and out:

- Only text is sent: the instruction sheet with the description, the length, and the seed. No file of your project is sent. The description never appears on a command line.
- The server downloads the audio itself, over HTTPS and only from `oaiusercontent.com` and its subdomains. It follows no redirects and accepts at most 64 MiB. The size has to match what the Sound tool stated, and the file has to be a valid WAV file.
- The plugin does not read Codex's login files. It runs `codex login status` and keeps only the kind of login. It removes `CODEX_API_KEY` from the environment of Codex, so that Codex uses the login that was checked.

Files:

- A file is saved only inside a workspace root that Claude Desktop Code has approved. Absolute output paths and paths that lead outside are refused, also through links and junctions.
- An existing file is never overwritten, not even if it appears while Codex is running.
- Another process with the same permissions that swaps a directory at the moment of saving is outside of this boundary.

Records:

- The log and the run journal hold no descriptions, paths, download links, or account data. For each run, the journal has the time, the tool, the length, the seed, a SHA-256 hash of the description, the task ID, the counts, the outcome, and the size and hash of the file.
- Results hold no download links. `codex_message`, the last message of Codex in a failed run, is cut to 1000 characters and stripped of links. It is untrusted text and may repeat your description.

## Troubleshooting

A failed result starts with a fixed sentence. The code is in the structured result and in `recent_runs`.

- **`CODEX_NOT_FOUND`:** install the Codex CLI, or fill in `codex_path` if it is not on the PATH that Claude sees.
- **`CODEX_LOGIN_REQUIRED`:** sign in to Codex with ChatGPT, not with an API key. This is also the answer if `codex login status` could not be read.
- **`CONFIG_INVALID`:** the message says which part is meant. Either Codex cannot be started from the given or found path, or the plugin's data directory cannot be written or read. Either way, this call generated nothing. If `fetch_audio_result` answers this way, the task is not lost: fix the data directory and fetch again.
- **`invalid_settings` is not empty:** Claude Code passed a value that is not an absolute path. `GPT_AUDIO_WORKSPACE_ROOT` is the project directory, `GPT_AUDIO_PLUGIN_DATA` the data directory. You do not set these yourself; restart Claude Desktop.
- **`journal_readable: false`:** the run journal could not be read. The empty `recent_runs` does not mean that nothing ran or that nothing was charged.
- **`INVALID_INPUT`, `PATH_OUTSIDE_WORKSPACE`:** an input breaks one of the rules under [Tools](#tools), or the output path leads outside of the project.
- **`WORKSPACE_ROOT_REQUIRED`:** open a project and enable the plugin for it. If there are several approved roots, the call has to name one as `workspace_root`.
- **`OUTPUT_EXISTS`:** choose another path. If the file appeared while Codex was running, the generation has been paid for: fetch it to another path.
- **`SOUND_TOOL_NOT_CALLED`:** Codex finished without generating. The account may not offer the Sound tool.
- **`CODEX_FAILED`, `TIMEOUT`:** Codex did not complete the run. Look at `generation_calls` and `recoverable` before you decide what to do.
- **`GENERATION_FAILED`, `OUTPUT_MISSING`:** the Sound call did not succeed, or its result had no usable file.
- **`GENERATION_COUNT_MISMATCH`, `REQUEST_MISMATCH`, `UNEXPECTED_SOUND_CALL`, `UNEXPECTED_AGENT_ACTIVITY`:** Codex did something other than it was asked to, so no file was saved. After `UNEXPECTED_SOUND_CALL`, the requested sound can be fetched if `recoverable` is `true`.
- **`DOWNLOAD_FAILED`, `INVALID_AUDIO`:** the sound was generated, but the file could not be downloaded or is not a supported WAV file. Check the network or the proxy, then fetch it.
- **`TASK_NOT_RECOVERABLE`:** the plugin has no record that allows it to fetch this task. In one rare case this follows a result with `recoverable: true`: the end of the run could be recorded, but not the state before it.
- **A file named `.runs-<hex>.tmp` in the data directory:** left over from an interrupted cleanup of the run journal. It is safe to delete.
- **The server does not start:** check that Node.js 20 or later is on the PATH that Claude Desktop Code sees and that the plugin is enabled for the project. Then restart Claude Desktop or start a new Desktop Local session.

## Build and test from source

Run these commands from the repository root, not from the plugin directory. The build writes the bundle to `plugins/gpt-audio/dist/server.mjs`.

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

No test generates sound or starts the real Codex CLI. The tests use a fake one, or none.

The tests of the installed copy, the host smoke test, and the validator read the Git index, because this is what a marketplace installs. Stage your changes before you run them. The validator also rebuilds the bundle from the indexed sources and requires an exact match.

`npm run test:host` needs the Claude Code CLI on the PATH. It loads the plugin into an isolated, temporary Claude configuration and checks that the server connects and receives its settings. It runs no model and calls no tool.

## Verification status

No live generation has been run through this plugin yet.

- The automated tests, the package validation, and the host smoke test were run on Windows with Node.js 26. They cover the tools, the event check, the download, the run journal, and the prebuilt server, with a fake Codex CLI.
- The event check was developed against Codex CLI 0.180.0. During the design, one generation and one fetch were made with the Codex CLI directly, not through this plugin.

Not run so far:

- Node.js 20, the declared minimum, or any other version than 26
- macOS and Linux
- a Codex CLI that npm installed as a `.cmd` launcher; only fake launchers were tested
- a network that needs a proxy
- Codex CLI versions other than 0.180.0

How Codex reports a generation that has to wait in a queue, and what it reports when it is rate-limited, has not been observed.

## License

MIT © 2026 KPK. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
