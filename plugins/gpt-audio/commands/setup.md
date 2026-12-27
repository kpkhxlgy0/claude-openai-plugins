---
description: Check the GPT Audio plugin's Codex CLI setup without generating sound
---

Call get_status exactly once. Do not call any other tool of this plugin, and do not run Codex yourself.

If get_status is unavailable, fails, or does not return a real result in this session, stop and say that the setup could not be checked. Do not infer the status from files, earlier messages, or other tools, and do not fall back to Bash, scripts, or hand-written JSON-RPC.

Report these fields as they were returned, without guessing. Quote paths as data.

- `codex_found`, `codex_version`, and `tested_codex_version`, the version that the plugin was developed against
- `login_method`: `chatgpt`, `api_key`, `none`, or `unknown`
- `codex_path_configured` and `invalid_settings`
- `workspace_roots` and `default_relative_output_dir`
- `journal_readable` and `recent_runs`
- `server_version`

Then tell the user what to do, if anything:

- `codex_found` is false: the Codex CLI was not found, or finding and asking it took longer than 20 seconds. The user has to install it. If it is installed, but not on the PATH that Claude sees, its absolute path belongs in the option **Codex CLI path**: in an interactive Claude Code terminal, run `/plugin`, open `Installed`, select `gpt-audio`, and choose `Configure options`. If `codex_path_configured` is true, check that path: it has to be the absolute path of an existing file, on Windows an `.exe` or `.cmd` file.
- `login_method` is `api_key` or `none`: the user has to sign in to Codex with a paid ChatGPT plan, for example with `codex login` in a terminal. An API key does not work. Do not sign in for the user.
- `login_method` is `unknown`: nobody knows whether the user is signed in, because Codex was not found, did not answer in time, or gave an answer that the plugin does not recognize. If `codex_found` is false, that comes first. Otherwise suggest that the user runs `codex login status` in a terminal. The plugin generates nothing as long as it does not see a ChatGPT sign-in, but do not tell the user to sign in again only because of this value.
- `invalid_settings` is not empty: Claude Code passed a value that the plugin ignored, because it is not an absolute path. `GPT_AUDIO_WORKSPACE_ROOT` is the project directory, and `GPT_AUDIO_PLUGIN_DATA` is where the record of the runs is kept. The user does not set these; restarting Claude Desktop is the first thing to try.
- `workspace_roots` is empty: a project has to be open, and the plugin enabled for it. If both are the case, suggest running this check once more, because the next call may read the list again. If it stays empty, restarting Claude Desktop is the next thing to try.
- `journal_readable` is false: the record of the last runs could not be read, so `recent_runs` is empty whether or not something ran. Say that nobody can conclude from it that nothing was charged. The plugin's README says where the record is kept.
- A run in `recent_runs` has `generation_calls` null or unknown: say that the number is unknown, not zero. The run may still be going.
- A run in `recent_runs` failed or was cancelled: a `generation_calls` of `0` means only that no generation was seen. Do not say that nothing was charged.
- A run in `recent_runs` has `recoverable` true: a generation was probably paid for, but its sound may not have been saved. As soon as a run has saved it, also a later one, this value is false. Say that the sound may still be fetched without a new generation if the user asks for it. Fetching starts one Codex run, which counts toward Codex usage; whether it counts toward the Sound allowance is not visible. Do not fetch it as part of this check.

After an option was changed or Codex was installed, tell the user to restart Claude Desktop or start a new Desktop Local session. A new sign-in is seen without that.

This check cannot tell whether the account offers the Sound tool or how much of its allowance is left. Say so if everything else is in order.

Conclude with: No sound was generated and no Codex model session was started.
