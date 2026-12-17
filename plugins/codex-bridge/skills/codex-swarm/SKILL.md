---
name: codex-swarm
description: Delegate coding, investigation, or independent code review to the local ChatGPT-OAuth OpenAI Codex CLI via the codex-bridge MCP tools—especially inside /swarm workflows.
---

# Codex bridge

Use `codex_status`, `codex_start`, `codex_jobs`, `codex_log`, and `codex_cancel` for non-blocking background execution, and `codex_run`, `codex_reply`, `codex_generate_image`, and `codex_review` for synchronous execution inside isolated workers.

## Non-blocking Coordinator Guardrail

Never invoke blocking `codex_run`, `codex_reply`, `codex_generate_image`, or `codex_review` directly inside the main coordinator turn. Blocking MCP calls keep the Antigravity turn open until `codex exec` exits and defer follow-up user messages.

From the main coordinator turn, always choose one of:
1. Delegate to an isolated `/swarm` worker or background subagent (`invoke_subagent`) which may call `codex_run`/`codex_reply`/`codex_review` in its own context.
2. Launch asynchronously with `codex_start` (returns `job_id` immediately), finish or yield the turn so user messages remain responsive, and use `codex_jobs`, `codex_log`, and `codex_cancel` to check status, stream progress, collect final results, or abort (use native timers/reactive wakeup rather than tight polling loops).

Select `sandbox: "read-only"` for review. Use `models --model` before requesting `persistent` effort or `fast` speed. Output schemas are for initial runs only. Follow the installed `all-in-1-swarm` skill and its references for routing, session binding and quota. Do not commit in `workspaceSeed`.
