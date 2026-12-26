# Changelog

All notable changes to this plugin are documented in this file.

## [0.1.0] - 2026-12-27

### Added

- First version of the plugin: a bundled local MCP server with the tools `get_status`, `generate_audio` and `fetch_audio_result`, which use the Sound tool of the local Codex CLI and save WAV files in the project.

### Verification

- The automated tests use a fake Codex CLI or none at all and generate no sound.
