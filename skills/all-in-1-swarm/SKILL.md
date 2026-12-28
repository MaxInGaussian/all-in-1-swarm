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
  prioritizing codex_generate_image for raster images. Unified sub-feature
  entrypoints: /all-in-1-swarm:evolve, /all-in-1-swarm:optimize,
  /all-in-1-swarm:allocate-rolecast, /all-in-1-swarm:list-rolecast,
  /all-in-1-swarm:edit-rolecast, /all-in-1-swarm:deallocate-rolecast,
  /all-in-1-swarm:rolecasts, and /all-in-1-swarm:<N> / /all-in-1-swarm:rolecast<N>.
---

# All-in-1 Multi-Model Swarm (`/all-in-1-swarm`)

## Unified `/all-in-1-swarm:<subcommand>` Routing

*(Optional whitespace before/after `:` — such as `/all-in-1-swarm :list-rolecast`, `/all-in-1-swarm :2 <task>`, or `/all-in-1-swarm :evolve <goal>` inserted by Antigravity slash autocomplete — is equivalent to `/all-in-1-swarm:<subcommand>`.)*

- `/all-in-1-swarm:evolve` *(legacy alias `/all-in-1-swarm-evolve`; supports Rolecasts `:evolve:allocate-rolecast`, `:evolve:list-rolecast`, `:evolve:edit-rolecast`, `:evolve:rolecasts`, `:evolve:<N> <goal>`, `:evolve --rolecast <N|alias> <goal>`)* → follow [Evolve](../all-in-1-swarm-evolve/SKILL.md) for scored discovery over a frozen baseline.
- `/all-in-1-swarm:optimize` *(legacy alias `/all-in-1-swarm-optimize`; supports Rolecasts `:optimize:allocate-rolecast`, `:optimize:list-rolecast`, `:optimize:edit-rolecast`, `:optimize:rolecasts`, `:optimize:<N> <goal>`, `:optimize --rolecast <N|alias> <goal>`)* → follow [Optimize](../all-in-1-swarm-optimize/SKILL.md) for bounded refinement of a working baseline.
- `/all-in-1-swarm:allocate-rolecast`, `/all-in-1-swarm:list-rolecast`, `/all-in-1-swarm:edit-rolecast`, `/all-in-1-swarm:deallocate-rolecast`, `/all-in-1-swarm:rolecasts`, `/all-in-1-swarm:<N>` / `/all-in-1-swarm:rolecast<N>` → follow [Rolecast protocol](references/rolecast-protocol.md).

> **Explicit `swarm` tool authorization:** When `/all-in-1-swarm` is invoked for any implementation, review, research, or multi-stage task (including Rolecast recalls `/all-in-1-swarm:<N>` or `/all-in-1-swarm:rolecast<N>`), **you MUST act as the native Antigravity Swarm Coordinator** and explicitly call the `swarm` tool (`title`, `models`, `add`, `status`, `kill`) to run a native Swarm session with the **Swarm UI Overview & Message Board**. Skip starting a Swarm session only for pure Rolecast management queries (`list-rolecast`, `edit-rolecast`, `rolecasts`, `deallocate-rolecast`, `allocate-rolecast` without a task, or empty-task Rolecast inspection).

## Step 1: Mandatory Fresh Preflight & Swarm UI Setup

Run these in parallel on every task invocation (never reuse stale readiness from earlier turns):

1. **Load `swarm_pane`**: read the built-in `swarm_pane` skill so the Swarm UI Overview renders properly.
2. **Inventory ready engines** per [capabilities](references/capability-policy.md): call `codex_status`, `coding_bridge_status(verify_new: true)`, and `swarm(action="models")` (or CLI equivalents). Build the **Verified Ready Allowlist** from this turn's results only; report unavailable workers and never spawn unready providers.
3. **Name the swarm**: call `swarm(action="title", title="<short clear title>")`.

## Step 2: Spawn Swarm Workers, `@monitor`, `plan.json`, and `open_board`

Choose workers under [routing policy](references/routing-policy.md) and [worker protocol](references/worker-protocol.md) (or the user's explicit division / recalled Rolecast):

1. **Non-blocking coordinator rule:** Never invoke blocking `codex_run`, `codex_reply`, `codex_generate_image`, `codex_review`, `coding_agent_run`, `coding_agent_reply`, or `coding_agent_review` directly in the main coordinator turn. Delegate external model work to isolated Swarm workers (`swarm(action="add")`) — or, when running a single standalone background job outside Swarm, use non-blocking `codex_start` / `coding_agent_start` (`*_jobs`, `*_log`, `*_cancel`).
2. **External-bridge Swarm workers MUST use the CLI launchers, NOT MCP tools:** Native Antigravity Swarm workers (`swarm(action="add")`) do **not** receive MCP tools (`codex_run`, `codex_reply`, `codex_review`, `coding_agent_run`, `coding_agent_reply`, `coding_agent_review`, `call_mcp_tool`) in their toolset; they only have shell/file/board tools. Therefore, **every brief for a `codex-bridge` or `coding-bridge` Swarm worker MUST instruct the worker to invoke the installed CLI launcher via `run_command`** (stdin JSON heredoc or `--args-file <path>`, NEVER MCP tool names):
   - Codex / GPT Astra: `~/.local/bin/codex-bridge run` (or `reply` / `review` / `generate-image`; `codex-bridge` on PATH or `%USERPROFILE%\.local\bin\codex-bridge.cmd` on Windows) with JSON `{ "cwd": "...", "model": "...", "reasoning_effort": "...", "sandbox": "read-only"|"workspace-write", "prompt": "..." }` (plus `thread_id` for `reply`).
   - Coding Bridge (Claude, Grok, Cursor, Devin, GLM, MiniMax, DeepSeek, Kimi, Qwen, OpenRouter, custom): `~/.local/bin/coding-bridge run` (or `reply` / `review`) with JSON `{ "provider": "...", "cwd": "...", "mode": "readonly"|"accept-edits"|"edit", "model": "...", "effort": "...", "prompt": "..." }` (plus `session_id` for `reply`).
   - **Never allow silent shell-model substitution:** explicitly forbid the worker's shell model (`Gemini 4 Hydrogen`) from doing the external model's task itself if it cannot find an MCP tool — it must call the CLI launcher or escalate to `@coordinator`.
3. **Worker shell models & workspace isolation:**
   - For external-bridge workers (`codex-worker`, `claude-oauth-worker`, `grok-oauth-worker`, `cursor-oauth-worker`, `devin-oauth-worker`, `glm-worker`, etc.) and `@monitor`, pass a lightweight shell model (`Gemini 4 Hydrogen`, or the lightest non-Opus model with quota from `swarm(action="models")`). For native Antigravity roles (or native fallback when zero external providers are ready), pass the requested/capable native model (e.g. `Gemini 4 Neon (High)`).
   - Give workers that edit files or generate assets `workspace: "share"` (isolated working copy) and instruct them to commit in their workspace (except engine `workspaceSeed` tickets, where commits are forbidden). Give read-only investigators, reviewers, `@verifier`, and `@monitor` `workspace: "inherit"`.
   - Every brief must be self-contained: exact `cwd`, owned/forbidden files, exact CLI bridge invocation & JSON fields for external engines, acceptance checks, session ID reporting (`thread_id` / `session_id`), and `@name` handoff target.
4. **Add `@monitor`** (when `swarm_monitor` is available): spawn `monitor` (`Gemini 4 Hydrogen`, `workspace: "inherit"`) with brief `"You are this swarm's stall monitor. Load the swarm_monitor skill and follow it. Check the original command handle during a quiet generation. Post only for a confirmed stall or missing handoff."` Do not load `swarm_monitor` yourself.
5. **Write `plan.json` & emit `open_board`:**
   - Write `<appDataDir>/brain/<conversation-id>/.system_generated/swarm/plan.json` per `swarm_pane`, grouping tracks or Rolecast stages/lanes cleanly so the Swarm UI reflects every worker's role.
   - End the swarm-creation turn with the exact `open_board` value from your latest `swarm(action="add")` or `swarm(action="status")` response on its own line.

## Step 3: Coordinate on the Board, Land Work, and Close Cleanly

1. On subsequent turns, coordinate via `swarm(action="status")`, `read_board(since=...)`, `post_message(...)`, and `swarm_wait(since=...)` (never poll in a loop).
2. **NEVER auto-switch models (`swarm(action="model")` is user-only):** never call `swarm(action="model", ...)` in response to low-quota warnings; only switch when the user explicitly asks.
3. For ordinary repository edits follow [branch and review workflow](references/routing-and-briefs.md). Land/integrate `workspace: "share"` changes **before** calling `swarm(action="kill")` (killing permanently deletes a `share` workspace).
4. Run final verification across the integrated workspace, post one line `[done] <summary>` with **no `@` in it** on the board so `@monitor` goes dormant cleanly, then report the final answer, per-model contributions, and any caveats.

## Step 4: Rolecast Division Memory, Auto-Picker & Auto-Save UX

Follow the [Rolecast protocol](references/rolecast-protocol.md) for `/all-in-1-swarm:allocate-rolecast`, `list-rolecast`, `edit-rolecast`, `deallocate-rolecast`, `rolecasts`, `rolecast<N>`, `:<N>`, aliases, plain-task Rolecast selection, and intentional natural-language divisions:

1. **Plain `/all-in-1-swarm <task>` (no explicit Rolecast recall and no new worker division in this message):**
   - If a Rolecast was already used or allocated earlier in **this same conversation session**, automatically reuse that same-session Rolecast (refresh recency with `all-in-1-swarm rolecast use <slot> --json`) without re-asking.
   - Otherwise, run `all-in-1-swarm rolecast recent --scope swarm --limit 3 --json`. If `total > 0`: on interactive Antigravity desktop, ask via `ask_question` (in the user's input language) which Rolecast to apply — putting the **most recently used Rolecast first as `(Recommended)`**, followed by up to 2 more recent Rolecasts (top 3 MRU) and an auto-route option. On Feishu/headless sessions (never calling `ask_question`), default to the most recently used Rolecast and note how to switch. If `total === 0`, proceed directly with automatic routing.
2. **Recalled / selected Rolecasts:** always record usage via `all-in-1-swarm rolecast use <slot> --json` and execute through the native Swarm + Swarm UI workflow above.
3. **Explicit allocations & intentional new natural-language divisions:** save explicit allocations immediately. For intentional natural-language divisions with a task, execute them through the native Swarm + Swarm UI workflow first, then run `all-in-1-swarm rolecast match --json` to suppress duplicates and offer to save new divisions in the user's input language (via `ask_question` on interactive Antigravity desktop; appended to the final reply on Feishu/headless sessions, saving only after explicit follow-up confirmation).
