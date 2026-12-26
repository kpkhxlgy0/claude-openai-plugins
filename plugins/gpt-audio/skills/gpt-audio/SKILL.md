---
name: gpt-audio
description: Use when the user explicitly asks to generate a sound effect, ambience, or instrumental audio file with the Codex Sound tool.
---

# GPT Audio

- Every generation spends the user's ChatGPT Sound allowance, and the remaining allowance is not visible.
- Before calling the generation tool, state how many generations you will run, how many seconds each one is, what each is for, and where each file will be saved, then wait for the user to approve those specific generations.
- If a call fails, stop. Do not retry, and do not call again later on your own.
- If the tools are unavailable, stop and say so. Do not fall back to Bash, scripts, running codex directly, or hand-written JSON-RPC.
