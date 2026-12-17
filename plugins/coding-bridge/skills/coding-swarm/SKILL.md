---
name: coding-swarm
description: Delegate coding, long-context analysis, or independent code review to Claude OAuth (`claude login`), Grok OAuth (`grok login`), Cursor Agent CLI OAuth (`cursor-agent login`), Devin CLI OAuth (`devin auth login`), Anthropic API, xAI Grok, GLM-5.4, MiniMax-M4, DeepSeek, Kimi, Qwen, OpenRouter, and any custom Anthropic-compatible `<PREFIX>_*` provider via the coding-bridge MCP tools—especially inside /swarm and /all-in-1-swarm workflows.
---

# Coding bridge

Use `coding_bridge_status`, `coding_agent_start`, `coding_agent_jobs`, `coding_agent_log`, and `coding_agent_cancel` for non-blocking background execution, and `coding_agent_run`, `coding_agent_reply`, and `coding_agent_review` for synchronous execution inside isolated workers.

## Non-blocking Coordinator Guardrail

Never invoke blocking `coding_agent_run`, `coding_agent_reply`, or `coding_agent_review` directly inside the main coordinator turn. Blocking MCP calls keep the Antigravity turn open until the child CLI exits and defer follow-up user messages.

From the main coordinator turn, always choose one of:
1. Delegate to an isolated `/swarm` worker or background subagent (`invoke_subagent`) which may call `coding_agent_run`/`coding_agent_reply`/`coding_agent_review` in its own context.
2. Launch asynchronously with `coding_agent_start` (returns `job_id` immediately), finish or yield the turn so user messages remain responsive, and use `coding_agent_jobs`, `coding_agent_log`, and `coding_agent_cancel` to check status, stream progress, collect final results, or abort (use native timers/reactive wakeup rather than tight polling loops).

Use `readonly` for inspection. `accept-edits` and `edit` grant additional permissions. Pin immutable ranges for review and check `complete`. Follow the installed `all-in-1-swarm` skill and its references for routing, session binding and quota. Do not commit in `workspaceSeed`.
