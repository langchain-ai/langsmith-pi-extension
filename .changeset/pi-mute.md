---
"@langchain/langsmith-pi-extension": minor
---

Add `/langsmith-tracing mute` and a `defaultMuted` setting so traces can keep timing and usage without prompt, tool or reply content. A broken `.pi/langsmith.json` now mutes tracing and turns it off instead of being skipped.
