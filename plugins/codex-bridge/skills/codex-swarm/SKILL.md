---
name: codex-swarm
description: Delegate coding, investigation, or independent code review to the local ChatGPT-OAuth OpenAI Codex CLI via the codex-bridge MCP tools—especially inside /swarm workflows.
---

# Codex Bridge & Swarm Playbook

Use the `codex-bridge` MCP tools (`codex_status`, `codex_run`, `codex_reply`, `codex_review`) to delegate heavy coding, debugging, or cross-model review to the user's local OpenAI Codex CLI authenticated via ChatGPT OAuth.

MCP worker calls default to 6 hours. For a longer generation or tool session, pass `timeout_seconds` up to 86400 (24 hours). The local CLI shim defaults to unlimited worker execution.

## Available Tools

- `codex_status`: Verify Codex CLI binary, version, OAuth login status, and list available Codex model slugs + supported `reasoning_effort` levels from `~/.codex/models_cache.json`.
- `codex_run`: Start a new Codex task in a target `cwd` (`sandbox`: `"workspace-write"` for coding, `"read-only"` for research/review; supports explicit `model`, `reasoning_effort`, and `images` via `-i`). Returns a `thread_id`.
- `codex_reply`: Continue an existing Codex `thread_id` with follow-up feedback (preserves full Codex context; supports `images`, `model`, and `reasoning_effort`).
- `codex_generate_image`: Generate or edit a raster image using Codex's built-in `image_gen` tool (ChatGPT OAuth, no `OPENAI_API_KEY` needed), save it to `output_path`, and return verified `width`, `height`, `format`, `has_alpha`, `file_size_bytes`, and `thread_id` (supports `size`, `transparent`, and `reference_images`).
- `codex_review`: Run a read-only code review on `uncommitted`, `base` branch, or a specific `commit` SHA (supports custom adversarial review `prompt`, `model`, and `reasoning_effort`).

## Rules When Used Inside `/swarm`

### For the Swarm Coordinator
1. **Control both model layers explicitly**:
   - **Antigravity shell worker model**: Pin Codex-delegating workers to a fast, quota-friendly model (such as `Gemini 4 Hydrogen`) so Antigravity quota is conserved.
   - **Codex execution model & effort**: Call `codex_status` if you need to discover exact available Codex model slugs, then specify the desired `model` (e.g., `gpt-6.2-sol`, `gpt-6.2-astra`) and `reasoning_effort` (`low` / `medium` / `high` / `xhigh` / `max` / `ultra`) in each worker's brief so the worker passes them to `codex_run` / `codex_review`. Omit `model` to use the user's `~/.codex/config.toml` default.
2. **Isolate parallel editors**: Whenever 2+ Codex workers edit files concurrently, give each editing worker `workspace: "share"` so each gets its own working copy directory.
3. **Cap Codex concurrency**: Keep concurrent Codex-backed workers to **2–4 at a time** to avoid hitting ChatGPT OAuth short-term rate limits.
4. **State ownership explicitly in every brief**: Tell each Codex worker to use `codex_run` with its own absolute workspace path as `cwd`, specify which files it owns / must not touch, and require it to post the Codex `thread_id`, concise diff summary, and test results to the Swarm board.
5. **Cross-model verification**: Assign `@verifier` to run `codex_review` (read-only) with adversarial instructions—or have a Gemini/Claude verifier audit Codex workers' diffs and vice versa.

### For a Codex-Backed Swarm Worker
1. Determine your exact absolute workspace directory path first (never guess `cwd`).
2. Call `codex_run` with:
   - `cwd`: your exact workspace directory path
   - `sandbox`: `"workspace-write"` (coding) or `"read-only"` (investigation/review)
   - `prompt`: self-contained brief with owned files, forbidden files, acceptance criteria, and verification command(s)
3. Save the returned `thread_id`. If `@verifier` or the coordinator requests revisions, call `codex_reply` with that `thread_id` instead of starting from scratch.
4. Before reporting done on the Swarm board, keep your board post concise: include changed files, verification command results, and your `thread_id`—do not dump raw multi-thousand-line logs onto the board.
