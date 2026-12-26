---
description: Check the GPT Audio plugin's Codex CLI setup without generating sound
---

Call get_status exactly once. Do not call any other tool, and do not run Codex yourself.

If get_status is unavailable or fails, stop and say so. Otherwise report the fields it returned without guessing. If Codex was not found or is not signed in with ChatGPT, tell the user to install it or to sign in; do not do it for them.

Conclude with: No sound was generated and no Codex model session was started.
