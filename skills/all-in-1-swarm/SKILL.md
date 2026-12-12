---
name: all-in-1-swarm
description: >-
  Drop-in multi-model replacement for /swarm that orchestrates a native
  Antigravity Swarm coordinator together with OpenAI Codex (ChatGPT OAuth),
  Anthropic Claude (native `claude login` OAuth & API), xAI Grok (native
  `grok login` OAuth via the official `grok` CLI, plus the `xai` API),
  Cursor Agent CLI (`cursor-agent login` OAuth exposing multiple model
  families under one Cursor subscription), Devin CLI (`devin auth login`
  OAuth via the official `devin` CLI), GLM-5.4, MiniMax-M4, DeepSeek,
  Kimi, Qwen, OpenRouter, and any custom `<PREFIX>_*` Anthropic-compatible
  provider, keeping Web Search on native Antigravity (Google Search) and
  prioritizing codex_generate_image for raster images.
---

# Multi-model engineering

Use native Swarm coordination for ordinary work. Inventory available tools once, then assign independent tasks with explicit acceptance checks. Report unavailable workers and remaining uncertainty. The coordinator owns integration, tests and the final answer.

1. Follow [capabilities](references/capability-policy.md) for preflight and session permissions.
2. Choose workers under [routing policy](references/routing-policy.md). Use [worker protocol](references/worker-protocol.md) for every handoff.
3. For ordinary repository edits use [branch and review workflow](references/routing-and-briefs.md). For scored discovery use [Evolve](../all-in-1-swarm-evolve/SKILL.md). For bounded refinement use [Optimize](../all-in-1-swarm-optimize/SKILL.md).
