---
name: codex-swarm
description: Delegate coding, investigation, or independent code review to the local ChatGPT-OAuth OpenAI Codex CLI via the codex-bridge MCP tools—especially inside /swarm workflows.
---

# Codex bridge

Use MCP `codex_status`, `codex_start`, `codex_jobs`, `codex_log`, and `codex_cancel` for non-blocking execution from the coordinator turn, and the CLI launcher `~/.local/bin/codex-bridge` (`run`, `reply`, `generate-image`, `review`) inside isolated `/swarm` workers (native `/swarm` workers do not have MCP tools).

## Non-blocking Coordinator Guardrail

Never invoke blocking `codex_run`, `codex_reply`, `codex_generate_image`, or `codex_review` directly inside the main coordinator turn. Blocking MCP calls keep the Antigravity turn open until `codex exec` exits and defer follow-up user messages.

From the main coordinator turn, always choose one of:
1. Delegate to an isolated `/swarm` worker (`swarm(action="add")`), instructing it in the brief to invoke the installed CLI launcher `~/.local/bin/codex-bridge` (or `codex-bridge` on PATH / `%USERPROFILE%\.local\bin\codex-bridge.cmd` on Windows) via `run_command` with stdin JSON or `--args-file <path>` (`run`, `reply`, `review`, `generate-image`). Native `/swarm` workers do **not** have `codex_run` / `codex_reply` / `codex_review` MCP tools in their toolset, so never brief a Swarm worker to call MCP tools and never let its lightweight shell model substitute for Codex/GPT Astra.
2. Delegate to a background subagent with MCP enabled, or launch asynchronously from the coordinator turn with MCP `codex_start` (returns `job_id` immediately), finish or yield the turn so user messages remain responsive, and use `codex_jobs`, `codex_log`, and `codex_cancel` to check status, stream progress, collect final results, or abort (use native timers/reactive wakeup rather than tight polling loops).

Example inside a `/swarm` worker (`run_command`):
```sh
cat <<'EOF' | ~/.local/bin/codex-bridge run
{"cwd":"/abs/path","model":"gpt-6.3-astra","reasoning_effort":"high","sandbox":"read-only","prompt":"<task>"}
EOF
```

Select `sandbox: "read-only"` for review. Use `models --model` before requesting `persistent` effort or `fast` speed. Output schemas are for initial runs only. Follow the installed `all-in-1-swarm` skill and its references for routing, session binding and quota. Do not commit in `workspaceSeed`.
