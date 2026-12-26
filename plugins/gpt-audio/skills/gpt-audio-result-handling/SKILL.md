---
name: gpt-audio-result-handling
description: Internal guidance for reporting saved GPT Audio generation and retrieval results.
user-invocable: false
---

# GPT Audio Result Handling

- Use this guidance only after a generate_audio or fetch_audio_result result has actually been returned in this session.
- If the call failed, report the failure and its generation_calls value; do not invent a result.
- A warning is not permission to retry.
