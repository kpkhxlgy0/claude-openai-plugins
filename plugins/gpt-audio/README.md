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
- **A project folder that can be written to, on a file system with hard links.** exFAT and FAT32 do not support hard links, so the plugin cannot save there. The server tries this out before Codex starts. If it fails, or if the drive stops answering during this trial, the call is refused with `CONFIG_INVALID: The output location is not writable or its file system does not support hard links`, and nothing is generated.

The plugin was developed against Codex CLI 0.180.0. Other versions are not refused, but the results then carry the warning `CODEX_VERSION_UNTESTED`.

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
| `description` | required; 1 to 2000 characters; see below. It is passed on unchanged |
| `seconds` | required; 0.1 to 180, in steps of 0.1; the length of the whole file |
| `seed` | optional; a whole number from 0 to 9007199254740991. If it is missing, the server picks one and reports it |
| `output_path` | optional; relative to the workspace root, ending in `.wav`; nothing may exist there yet; see below |
| `workspace_root` | needed only if there are several approved roots; it selects one of them |

- `description` must have no white space at either end, and no invisible or control characters other than line feeds. Zero-width joiners and the emoji variation selector are allowed. A few flags, such as that of Scotland, contain invisible characters and are refused. No more than three blank characters may stand in a row; white space, the joiners, the variation selector, and the empty braille pattern all count as blank. No line may begin with `Task ID:`, because that is how a result names its task.
- `output_path` may have at most 1024 characters, and each part of it at most 255. On macOS and Linux, a part may also have at most 255 bytes in UTF-8, which is about 80 Chinese characters. No part may be `.` or `..`, so the path cannot start with `./`. The path must not contain a colon, a device name of Windows such as `CON`, or invisible characters other than zero-width joiners and the emoji variation selector. If a link leads to another folder, this applies to the real name of that folder as well. On Windows, no part may contain `< > " | ? *` or end in a dot or a space.

An input that breaks a rule is refused before Codex starts. Without `output_path`, the file is saved as `.claude/generated-audio/gpt-audio/<UTC date and time>-<random>.wav`.

The result holds the relative and the absolute path, the size, the SHA-256 hash, the sample rate, the bit depth, the number of channels, the actual and the requested length, the peak level, the seed, the `task_id`, `generation_calls`, and the Codex version. The peak level (`peak_dbfs`) is measured for 16-bit files only; `-120` stands for a silent file. A failed result has other fields: the error, `generation_calls`, the `task_id`, `recoverable`, and `codex_message`.

Both kinds of result can carry warnings. If the call succeeded, the file is saved in each case. A failed result can carry only the last two:

- `LOW_PEAK`: the peak is below -30 dBFS, so the clip is very quiet.
- `DURATION_MISMATCH`: the actual length differs from the requested one by more than 0.05 seconds.
- `TEMP_CLEANUP_PENDING`: a temporary file or directory could not be removed yet.
- `CODEX_VERSION_UNTESTED`: the Codex version is not the one the plugin was developed against. A successful result also says this if the version could not be read; a failed one does not.
- `OTHER_TOOL_ACTIVITY`: Codex also used something other than the Sound tool during the run, for example a shell command, a web search, an image, or another app, or reported a step that the server does not know. The plugin does not say what it was. If this warning is missing, that proves nothing; see [below](#what-the-plugin-cannot-prevent).

### `fetch_audio_result`

Saves a sound that was generated earlier, by its `task_id`, without asking for a new generation. `output_path` and `workspace_root` work as above. Use it when a generation was paid for, but its file did not arrive: after a time limit, an interruption, or a failed download, or because the target path was taken. It also gets a sound again that was already saved, and writes a second file.

It accepts only tasks that this plugin has on record as exactly one correct generation. Other tasks are refused with `TASK_NOT_RECOVERABLE`.

## Allowance, concurrency, and retries

- **Every generation spends the Sound allowance of your ChatGPT plan.** The plugin cannot see how much is left. The included Skill tells Claude to state each generation beforehand and to wait for your approval.
- **Nothing is retried automatically.** A failed call stays failed until you decide otherwise.
- Each generation takes one Codex run, which counts toward your Codex usage. So does each fetch. Whether fetching also counts toward the Sound allowance is not visible.
- One Codex run at a time: further calls wait and report `Waiting for an earlier audio request`. Up to 8 calls can wait; the next one is refused with `RATE_LIMITED`. This applies to each server process, so two Claude Code windows can run one each.
- A Codex run may take 15 minutes. Then the plugin stops it and reports `TIMEOUT`. The download may take another 120 seconds.
- After a time limit or a cancellation, cleaning up can take about 20 seconds, for example if a process that Codex started still holds on to the temporary directory. The next call waits until then.

### What `generation_calls` tells you

Every result says how many generation calls the server saw Codex make. This is a count of events, not a bill.

| Value | Meaning |
| --- | --- |
| `0` | None was seen. This is certain only if Codex never started, because the call was refused or Codex could not be started. After a run that failed, was stopped at the time limit, or was cancelled, a generation may still have been made. |
| `1` | One generation was requested. Treat it as charged, whether or not a file was saved. If the Sound tool refused it, the server cannot tell whether it was charged. |
| more than `1` | The allowance may have been spent more than once. |
| `null` | The calls could not be counted. The text of a result shows this as `unknown`. |

`CODEX_FAILED` with `0` can mean either: a Codex that could not be started, or a run that broke off. The result does not show which.

The value is `null` if no generation was seen and one of these is true:

- Codex was started, but nothing could be read from it.
- Codex used other agents, whose calls do not all show up.
- Codex called another Sound tool.
- A line of Codex's output was damaged, or the output was too long. A cancelled run is not checked for this.
- The output names the generation tool in a spelling that the server does not know.
- In `recent_runs`: the run is still going, or the server ended before it recorded a generation.

A number from `1` up is only the least that was made if the run did not come to a normal end, if it was cancelled, or if one of the reasons above applies.

After `fetch_audio_result`, the normal value is `0`. A higher number means that Codex generated although it was only asked to fetch. `null` means that this could not be counted.

Only calls of the generation tool are counted. Any failed run may also contain other Sound calls, for example one that extends a clip, and these may have been charged as well. `UNEXPECTED_SOUND_CALL` says that there was probably one. Other errors do not rule it out. With `0`, the server saw no such call either, except possibly one that only looks up a result.

### When a file did not arrive

A failed result has a `task_id`, if one is known, and the field `recoverable`. After a failed generation, `recoverable: true` means that there is a generation that was probably paid for, whose sound was not saved, and that `fetch_audio_result` may get it. After a failed fetch, it means only that you can fetch the task again.

The same field is in `recent_runs`. There it is `false` as soon as the sound has been saved, by the run itself or by a later `fetch_audio_result`. The plugin works this out when it reads the run journal; the record of the first run is not rewritten. A saved sound can still be fetched again, into a second file.

If you interrupt a call, its result cannot reach Claude any more. The plugin stops Codex and records the run, so ask for `get_status` and look at `recent_runs`:

- `cancelled` means that the run was stopped without saving a file.
- `unknown` means that the run is still going, or that it ended without a record. In the second case, the file may have been saved all the same, so look for it first.
- A `0` in `generation_calls` means that no generation had been seen when the run was stopped. One that was just being made cannot be excluded. `null` means that nobody knows.
- A call that was interrupted before Codex started leaves no entry.

### The run journal and its limits

The plugin records each run in the file `runs.jsonl` in its data directory. `get_status` and `fetch_audio_result` depend on this file. The data directory is `plugins/data/gpt-audio-kpk-plugins/` inside Claude's configuration directory, which is normally `.claude` in your home directory.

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
- Codex's read-only sandbox, an empty private directory as the working directory, and two options that tell Codex to ignore `AGENTS.md` files in parent directories
- a check of the event stream after the run: the number of generation calls, their arguments, and any other Sound call. If something does not match, no file is saved

Tool calls outside of Sound are not blocked. As far as the server can see them, it reports them with the warning `OTHER_TOOL_ACTIVITY`.

What goes in and out:

- The plugin sends only text to Codex: the instruction sheet with the description, the length, and the seed, or with the task ID for a fetch. The plugin sends no file of your project. The description never appears on a command line.
- The server downloads the audio itself, over HTTPS and only from `oaiusercontent.com` and its subdomains. It follows no redirects and accepts at most 128 MiB. The size has to match what the Sound tool stated, and the file has to be a valid WAV file.
- The plugin does not read Codex's login files. It runs `codex login status` and keeps only the kind of login. It removes `CODEX_API_KEY` from the environment of Codex, so that Codex uses the login that was checked.

Files:

- A file is saved only inside a workspace root that Claude Desktop Code has approved. Absolute output paths and paths that lead outside are refused, also through links and junctions.
- An existing file is never overwritten, not even if it appears while Codex is running.
- Another process with the same permissions that swaps a directory at the moment of saving is outside of this boundary.

Records:

- The log and the run journal hold no descriptions, paths, download links, or account data. For each run, the journal has the time, the tool, the length, the seed, a SHA-256 hash of the description, the task ID, the counts, the outcome, and the size and hash of the file.
- Results hold no download links.
- `codex_message` gives the reason for a failure. If the requested Sound call failed, it is the text of the Sound tool. If the run failed, the plugin knows a few messages of Codex CLI 0.180.0, for example that the usage limit has been reached or that the model is at capacity. It gives them in fixed words, if possible with the time to try again or the HTTP status. In all other cases it is `null`, also if another version of the CLI words its message differently. It is never something that Codex's model wrote. It is cut to 1000 characters and stripped of links. Treat it as untrusted text; it may repeat your description.

## What the plugin cannot prevent

- **Codex can read your files.** It is a general agent that runs with your rights. During a run, it can read any file that you can read, and what it reads goes to OpenAI. The read-only sandbox covers shell commands only. Apps that you connected to ChatGPT, MCP servers that are configured in Codex, and web search are outside of it.
- **A description can misuse this.** The description is the only text that a caller can add to Codex's instructions. That is why you are shown it for approval, and why invisible characters are refused. Read it before you approve a call.
- **`OTHER_TOOL_ACTIVITY` cannot be complete.** It means that the server saw Codex use something beside the Sound tool, or that Codex reported a step that the server does not know. But in every run, Codex takes script steps to find the Sound tool and to read its description. In the event stream, these steps look the same whether they are harmless or not, so they are not reported. If this warning is missing, that proves nothing.
- **Only your approval limits paid generations.** Keep the approval prompt for `generate_audio`. If you allow the tool permanently, nothing else limits paid generations.
- **Your environment and your Codex settings apply to the run.** It receives your environment variables, all but `CODEX_API_KEY`. Codex's own user-level configuration and instructions apply as well. There may also be project instructions in parent directories. The plugin tells Codex to ignore them; whether that works has not been verified.
- **A killed server cannot stop Codex.** If the server process is killed outright, a Codex run that is under way may still finish a paid generation. Check `get_status` afterwards.
- **The data directory is trusted.** Anyone who can write to it can make `fetch_audio_result` start a Codex run for a task ID of their choosing. This asks for no generation, and only the ID reaches Codex.
- **Node can log download links.** With `NODE_DEBUG=fetch` set, Node prints them to the log.

## Troubleshooting

A failed result starts with the error code and a fixed sentence, for example `CODEX_FAILED: Codex did not complete the run`. The sentences are quoted below. In `recent_runs`, the code is the `outcome`. A call that was refused before Codex starts has no entry there.

- **`CODEX_NOT_FOUND`** (`The Codex CLI was not found; install it, or check the codex_path option`): install the Codex CLI, or fill in `codex_path` if it is not on the PATH that Claude sees. This is also the answer if looking for Codex takes more than 20 seconds, for example because a network drive on the PATH does not answer.
- **`CODEX_LOGIN_REQUIRED`** (`Codex must be signed in with a ChatGPT account`): sign in to Codex with ChatGPT, not with an API key. This is also the answer if `codex login status` could not be read.
- **`CONFIG_INVALID`** has three causes. The call generated nothing in any of them, and a sound that you wanted to fetch is not lost.
  - The sentence names Codex or `codex_path`: Codex cannot be started from the given or found path. Correct `codex_path`.
  - `The plugin data directory is not writable` or `The run journal could not be read`: repair the [data directory](#the-run-journal-and-its-limits) or its file `runs.jsonl`.
  - `The output location is not writable or its file system does not support hard links`: the plugin cannot save there, or the drive stopped answering while the server tried this out, which it does for at most 20 seconds. The checks of the path before that have no time limit, so a drive that does not answer can also keep the call waiting. Make the folder writable, or use a project on another drive. Calling again helps only once the cause is gone.
- **`invalid_settings` is not empty:** Claude Code passed a value that is not an absolute path. `GPT_AUDIO_WORKSPACE_ROOT` is the project directory, `GPT_AUDIO_PLUGIN_DATA` the data directory. You do not set these yourself; restart Claude Desktop.
- **`journal_readable: false`:** the run journal could not be read. The empty `recent_runs` does not mean that nothing ran or that nothing was charged. The file is `runs.jsonl` in the [data directory](#the-run-journal-and-its-limits).
- **`INVALID_INPUT`** (`Audio tool input is invalid` or `Output filename extension must be .wav`): an input breaks one of the rules under [Tools](#tools). Codex was not started.
- **`PATH_OUTSIDE_WORKSPACE`** (the sentence says what is wrong with the path): the output path leads outside of the project or contains something that is not allowed. This can also happen after the generation was paid for, if the target or a folder on the way to it changed during the run. If `recoverable` is `true`, fetch the sound to another path.
- **`OUTPUT_EXISTS`** (`Output path already exists`): choose another path. If the file appeared while Codex was running, the generation has been paid for: fetch it to another path.
- **`WORKSPACE_ROOT_REQUIRED`** (`No approved workspace root is configured` or `Multiple workspace roots require an explicit approved selector`): open a project and enable the plugin for it. If there are several approved roots, the call has to name one as `workspace_root`. If a project is open and there is still no root, the plugin could not read the list. Try once more, because the next call may read it again. If that does not help, restart Claude Desktop. If the project was closed during a run, the generation may have been paid for: look at `recoverable`.
- **`RATE_LIMITED`** (`Too many audio requests are already queued`): 8 calls are already waiting. This one was not started.
- **`INTERNAL_ERROR`** (for example `An unexpected error occurred` or `Output file could not be published`): something unforeseen went wrong. This can happen after the generation was paid for, for example because the disk is full or the folder can no longer be written to. Look at `generation_calls`, `task_id`, and `recoverable`, and remove the cause. Then fetch the sound, into the same project or into one on another drive.
- **`SOUND_TOOL_NOT_CALLED`** (`Codex finished without making the requested Sound tool call`): the account may not offer the Sound tool. If `generation_calls` is `null`, Codex called another Sound tool instead.
- **`CODEX_FAILED`** (`Codex did not complete the run`) and **`TIMEOUT`** (`Codex did not finish within the time limit and was stopped`): look at `generation_calls` and `recoverable` before you decide what to do. `codex_message` may give the reason.
- **`GENERATION_FAILED`** (`The Sound tool call did not complete successfully`): the Sound tool refused the call or did not finish it. `codex_message` may give the reason.
- **`OUTPUT_MISSING`** (`The Sound tool result did not include the expected audio file`): the result had no usable file, or it was the result of another task.
- **Codex did something other than it was asked to.** No file was saved. If `recoverable` is `true`, the requested sound can still be fetched.
  - `GENERATION_COUNT_MISMATCH` (`Codex made a generation call that was not requested or could not be counted, so no audio was published`): a call cannot be counted if the server does not know the spelling of the tool's name. `generation_calls` is then the number of the other generation calls, or `null` if there was none.
  - `REQUEST_MISMATCH` (`The generation call did not match the request exactly, so no audio was published`)
  - `UNEXPECTED_SOUND_CALL` (`Codex made a Sound tool call that was not requested, so no audio was published`)
  - `UNEXPECTED_AGENT_ACTIVITY` (`Codex used other agents, so its generation calls could not be counted and no audio was published`)
- **`DOWNLOAD_FAILED`** (`The generated audio could not be downloaded`): the sound was generated. Check the network or the proxy, then fetch it.
- **`INVALID_AUDIO`** (`The downloaded file is not a supported WAV file`): the sound was generated, but the plugin cannot use the file. Fetching it again probably costs a Codex run and fails in the same way: in the one direct trial, the fetched file was byte for byte the same as the first one.
- **`TASK_NOT_RECOVERABLE`** (`This task is not recorded as one whose audio can be fetched again`): the run journal does not have this task, or the run was not exactly the one generation that was requested. It may also be too old: see [the limits of the journal](#the-run-journal-and-its-limits).
- **An empty file named `.gpt-audio-<hex>.tmp` in the output folder or in a folder above it:** left over from the check whether files can be saved there. If the call was cancelled or the drive did not answer, the server still removes it once the drive answers; if the server was ended first, it stays. A file of this name that is not empty is left over from saving a sound. You can delete either one when no call is running.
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

Live generation verified on 2026-12-27: one generation and one fetch through the installed plugin, on Windows with Codex CLI 0.180.0.

What that run showed:

- The plugin was installed with Claude Code's plugin installer, and a small test client started its prebuilt server. `generate_audio` was called once, for a sound of 1 second. The server saw one generation call and saved a WAV file of 1.0 second (48 kHz, 16 bits, stereo, peak -7.6 dBFS). There were no warnings.
- `fetch_audio_result` was then called once for the same task. The server saw no generation call and saved a second file with the same bytes.
- In a Claude Code session, `get_status` of the installed plugin answered through Claude Code itself.

What was tested, on Windows with Node.js 26 only:

- The tests of this repository, the package validation, and `claude plugin validate` passed. A test that is meant for other systems was skipped.
- The tests cover the three tools, the event check, the download from a local test server, the WAV check, saving, the run journal, time limits, and cancellation. Where a test needs Codex, a fake one stands in. If such a test starts the server as a process of its own, it uses the source code, not the prebuilt bundle.
- In these tests, the prebuilt server was started only without Codex: it listed its tools and answered `get_status`, and Claude Code connected to it (`npm run test:host`).

What was tried with the real Codex CLI 0.180.0, directly and not through this plugin:

- One generation and one fetch, during the design. The sound was 1 second long. The event check was developed from these two runs.
- One run that generated nothing, on 2026-12-27. Codex accepted the two options that tell it to ignore project instructions. The live generation above ran with these options, so the Sound tool works with them. Whether they have their effect has not been verified.

Not run so far:

- a generation that Claude Code's model starts by itself; the live run used a test client
- Node.js 20, the declared minimum, or any other version than 26
- macOS and Linux
- a real drive without hard links, or one that stops answering; the tests only imitate them
- a Codex CLI that npm installed as a `.cmd` launcher; only fake launchers were tested
- a network that needs a proxy
- Codex CLI versions other than 0.180.0

Not known, because it has not been observed:

- whether several generation calls inside one script of Codex each appear in the event stream. If they do not, `generation_calls` is too low
- how a sound of more than 90 seconds turns out, although `seconds` accepts up to 180
- what the Sound tool answers when a generation has to wait in a queue. The plugin reads a format that is assumed
- how Codex passes on the reason for a failed Sound call or a failed run. The plugin reads the form that Codex's published event types describe
- what Codex reports when it is rate-limited

## License

MIT © 2026 KPK. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
