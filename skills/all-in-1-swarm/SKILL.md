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

# All-in-1 Multi-Model Swarm (`/all-in-1-swarm`)

For scored search over a frozen baseline, use [`/all-in-1-swarm-evolve`](../all-in-1-swarm-evolve/SKILL.md).
For focused refinement of a working baseline, use [`/all-in-1-swarm-optimize`](../all-in-1-swarm-optimize/SKILL.md).

When this skill is invoked, **you MUST act as the native Swarm Coordinator** and use the `swarm` tool to run a full multi-agent swarm—serving as a drop-in replacement for `/swarm` that automatically coordinates all ready external model engines (`codex-worker`, `claude-oauth-worker`, `grok-oauth-worker`, `cursor-oauth-worker`, `devin-oauth-worker`, `anthropic-worker`, `xai-worker`, `glm-worker`, `minimax-worker`, `deepseek-worker`, `kimi-worker`, `qwen-worker`, `mimo-worker`, `hy4-worker`, `openrouter-worker`, and any custom `<prefix>-worker`) alongside Antigravity's native Gemini & Google Search capabilities.

> **Explicit `swarm` tool authorization:** This skill explicitly instructs you to call the `swarm` tool (`title`, `models`, `add`, `status`, `model`, `kill`) to create and manage a native swarm session for the user's request.

---

## Step 1: Mandatory Fresh Preflight, Readiness Allowlist & Native Fallback

**Run fresh preflight on EVERY `/all-in-1-swarm` invocation** — even if `/all-in-1-swarm` already ran earlier in the same conversation (OAuth sessions expire/sign out and `~/.config/coding-bridge.env` can change at any time). **NEVER rely on stale readiness from earlier turns.**

Before adding ANY worker, do these in parallel:
1. **Load `swarm_pane`** (read the built-in `swarm_pane` skill so the Swarm Overview UI renders properly).
2. **Discover & verify external model bridges** in parallel (via MCP or `~/.local/bin/codex-bridge status` + `~/.local/bin/coding-bridge status --args '{"verify_new":true}'`):
   - Call `codex_status` on MCP server `codex-bridge_codex`
   - Call `coding_bridge_status(verify_new: true)` on MCP server `coding-bridge_models`
     - Checks native Claude OAuth (`claude auth status` → `claude-oauth`), native Grok OAuth (`grok models` with `XAI_API_KEY` unset → `grok-oauth`, exposed as `grok-oauth-worker`), native Cursor Agent CLI OAuth (`cursor-agent status` + `cursor-agent models` with `CURSOR_API_KEY`/`GROK_BUILD_API_KEY` unset → `cursor-oauth`, exposed as `cursor-oauth-worker` with discovered `available_models`), native Devin CLI OAuth (`devin auth status` → `Logged in` → `devin-oauth`, exposed as `devin-oauth-worker` with discovered `available_models` from `devin models`; `DEVIN_API_KEY`/`DEVIN_ORG_ID` are stripped from the subprocess), all built-in API providers (`anthropic`, `xai`, `glm`, `minimax`, `deepseek`, `kimi`, `qwen`, `mimo`, `hy4`, `openrouter`), and **any custom `<PREFIX>_*`** entries in `~/.config/coding-bridge.env`.
     - On the first run after any API provider is added/changed, automatically performs a fast 16-token **Anthropic `/v1/messages` handshake test** (using `x-api-key` or `Authorization: Bearer` per `auth_mode`) and caches verified providers.
     - Inspect `ready_providers`, `ready_worker_names`, `custom_providers_discovered`, and each provider's `anthropic_check`, `oauth_status`, `default_model`, `default_effort`, `available_models` (for `cursor-oauth` and `devin-oauth`), `role_hint`, and `suggested_worker_name`.
3. **Inspect available Antigravity worker models** with `swarm(action="models")` if you need the exact model name for lightweight shell workers (prefer **`Gemini 4 Hydrogen`** for workers that delegate to external bridges, or your normal capable Antigravity models if falling back to a native swarm).
4. **Name the swarm** with `swarm(action="title", title="<short clear title>")`.

### Hard Readiness Allowlist Gate (Zero Unlogged-In / Unconfigured Workers)
Build the exact **Verified Ready Allowlist** from *this turn's* preflight output before calling `swarm(action="add")`:
- **Codex (`codex-worker`, `codex-assets`)** is allowed **ONLY** when `codex_status.logged_in === true`.
- **Any `coding-bridge` provider** (`claude-oauth`, `grok-oauth`, `cursor-oauth`, `devin-oauth`, `anthropic`, `xai`, `glm`, `minimax`, `deepseek`, `kimi`, `qwen`, `mimo`, `hy4`, `openrouter`, `<custom>`) is allowed **ONLY** when its exact provider slug appears in `coding_bridge_status.ready_providers` (meaning OAuth is actively logged in, or an API key is configured + `/v1/messages` probe returned `ok: true` + required CLI is installed).
- **NEVER spawn an external worker outside this Verified Ready Allowlist** — not for auto-routing, not for `@verifier`, not for `codex-assets`, and **not even if the user explicitly names that provider in the prompt**.
  - Example: If `claude-oauth` is not logged in, NEVER spawn `claude-oauth-worker` or any worker calling `provider: "claude-oauth"`. If `GLM_API_KEY` is missing, NEVER spawn `glm-worker`.
  - If the user explicitly requested a provider that is NOT ready, report the exact 1-line reason + fix (`claude login`, `codex login`, `grok login`, `cursor-agent login`, `devin auth login`, or setting `<PREFIX>_API_KEY` in `~/.config/coding-bridge.env`) once and route that track to a verified ready provider or native Antigravity.

### Zero-External Fallback to Original Native `/swarm`
If **ZERO** external providers are ready (`codex_status.logged_in !== true` **AND** `coding_bridge_status.ready_providers` is empty `[]`, or both bridge tools/CLIs fail):
1. **Do NOT spawn any external bridge worker, do NOT stall, and do NOT abort.**
2. Briefly note in 1–2 lines that no external providers are currently logged in or configured (mentioning `codex login`, `claude login`, `grok login`, `cursor-agent login`, `devin auth login`, or `~/.config/coding-bridge.env` if the user wants to enable external models later), and **fall back seamlessly to the original native Antigravity `/swarm`**.
3. Run a pure native Antigravity swarm:
   - Spawn native Antigravity workers directly with normal capable Antigravity models (do NOT pin them to lightweight bridge-wrapper shells and do NOT instruct them to call `codex-bridge` or `coding-bridge`).
   - Keep native `search_web`, native `image-generator` (never `codex-assets`), native `@verifier`, and `@monitor`.

---

## Step 2: Model Routing & Task Decomposition

### Precedence Rule
1. **User-specified assignments ALWAYS win — strictly among verified ready providers.** If the user names which model or provider handles which track after `/all-in-1-swarm` (e.g., "Codex does backend, Claude OAuth does architecture/review, GLM does UI, DeepSeek writes tests"), verify each requested provider against Step 1's Verified Ready Allowlist first: follow every ready assignment verbatim, and never spawn a worker for any requested provider that is not logged in / missing an API key (report once and re-route to a ready provider or native Antigravity).
2. **Auto-routing when unspecified.** Split the task into clean, non-overlapping tracks and assign them **strictly from the verified ready providers** returned by this turn's `codex_status` and `coding_bridge_status` (or fall back to original native Antigravity `/swarm` when zero external providers are ready):

| Roster Name | Backing Engine & MCP Server | Default Model | Best Assigned To |
| :--- | :--- | :--- | :--- |
| `codex-worker` | `codex-bridge_codex` (`codex_run` / `codex_reply` / `codex_review`) | `~/.codex/config.toml` default (e.g. `gpt-6.2-sol` `high`) | Core backend/systems logic, hard debugging, adversarial review, and **all raster image generation (`codex_generate_image`)** |
| `claude-oauth-worker` / `anthropic-worker` | `coding-bridge_models` (`provider: "claude-oauth"` via `claude login` or `"anthropic"` via API) | Claude Code default / `claude-opus-5-5` | Frontier architecture, subtle refactors, security/edge-case audits, high-trust cross-model review |
| `grok-oauth-worker` | `coding-bridge_models` (`provider: "grok-oauth"`, aliases `grok-build` / `xai-oauth`, via the official `grok` CLI + `grok login`) | `grok` CLI default (or `GROK_OAUTH_MODEL`) | Architecture, code & debugging with fast reasoning, independent cross-model review — subscription OAuth, **no API-key billing** when authenticated. Distinct from `xai-worker` (`XAI_API_KEY` pay-as-you-go). |
| `cursor-oauth-worker` | `coding-bridge_models` (`provider: "cursor-oauth"`, aliases `cursor` / `cursor-agent` / `cursor-cli`, via official `cursor-agent` / `agent` CLI + `cursor-agent login`) | Cursor CLI default (or `CURSOR_OAUTH_MODEL`, plus per-call `model` overrides from `available_models`) | Multi-model coding, refactoring, and cross-model `@verifier` under a single Cursor subscription (can pass distinct model slugs like `claude-opus-4-8[effort=high]` vs `gpt-6.2-sol-high` per worker/reviewer). |
| `devin-oauth-worker` | `coding-bridge_models` (`provider: "devin-oauth"`, aliases `devin` / `devin-cli`, via the official local `devin` CLI + `devin auth login`) | Devin CLI default (or `DEVIN_OAUTH_MODEL` — a family or variant slug like `swe-2-1-high` — plus per-call `model` overrides from `available_models`) | Agentic coding with SWE-family and frontier model families, repo-scale refactors, independent review — Devin subscription OAuth, **no API key**. Reasoning effort is encoded in the model slug (generic `effort` is ignored); `ephemeral` is unsupported. |
| `xai-worker` | `coding-bridge_models` (`provider: "xai"`, API key `XAI_API_KEY`) | `grok-4.7` | High-intelligence reasoning, complex systems logic, cross-model verification |
| `glm-worker` | `coding-bridge_models` (`provider: "glm"`) | `glm-5.4` | General feature implementation, frontend/UI/Canvas/game code, multimodal coding |
| `minimax-worker` | `coding-bridge_models` (`provider: "minimax"`) | `MiniMax-M4` | 1M-context repo-wide tracing, cross-module refactors, large-codebase audits, spec/test alignment |
| `deepseek-worker` | `coding-bridge_models` (`provider: "deepseek"`) | `deepseek-flash` | High-throughput coding, algorithms, backend utilities, fast parallel implementation tracks |
| `kimi-worker` | `coding-bridge_models` (`provider: "kimi"`) | `kimi-k3.1-pro` | 1M-context technical synthesis, long-horizon agentic coding, deep architectural analysis |
| `qwen-worker` | `coding-bridge_models` (`provider: "qwen"`) | `qwen4-max` | 1M-context full-stack implementation, multimodal coding, large migrations |
| `mimo-worker` | `coding-bridge_models` (`provider: "mimo"`) | `mimo-v2.6-pro` | 1M-context omni-modal reasoning, fast implementation, cost-efficient parallel tracks |
| `hy4-worker` | `coding-bridge_models` (`provider: "hy4"`) | `hy4` | 1M-context MoE coding, reasoning, multimodal understanding, cross-model review |
| `openrouter-worker` | `coding-bridge_models` (`provider: "openrouter"`, Bearer auth) | `OPENROUTER_MODEL` | Any OpenRouter-hosted model slug on demand (or backup diverse reviewer) |
| `<provider>-worker` (custom) | `coding-bridge_models` (`provider: "<provider>"`) | `<PREFIX>_MODEL` + `<PREFIX>_MODEL_EFFORT` | Auto-discovered from `~/.config/coding-bridge.env` (`suggested_worker_name`); route via `<PREFIX>_ROLE` |
| `web-researcher` (native Antigravity) | Built-in Antigravity `search_web` & `browser` | Current / `Gemini 4 Hydrogen` | **ALL web searches**, live docs/API lookups, release notes, browser/UI verification — posts structured findings (`#seq`) to the Swarm board |

### Active Multi-Model Default
- For multi-part tasks where the user did not restrict which models to use, **actively spin up a balanced subset of verified ready workers** across distinct tracks (parallel implementation/research tracks + a cross-model `@verifier`), rather than forcing every single configured provider onto a tiny task. Match worker count cleanly to genuinely independent deliverables.
- Cap concurrent workers per external provider to **2–4** to respect provider rate limits.

---

## Step 3: Specialized Capability Priorities (Image Gen & Web Search)

### A. Mandatory Image Generation Priority (`codex_generate_image` when Codex is ready)
Whenever **any** part of the user's task needs raster image generation or editing (illustrations, CGs, sprites, icons, UI mockups, covers, transparent-background cutouts):
1. **When `codex_status.logged_in === true`, ALWAYS prioritize `codex_generate_image`** on `codex-bridge_codex` (via a dedicated `codex-assets` or `codex-worker` worker).
2. Instruct the worker to:
   - Pass exact `cwd`, `output_path` (inside its workspace), `size`, `transparent` (`true` for sprites/cutouts), and `reference_images` (for style lock or edits).
   - Inspect the returned `exists`, `width`, `height`, `has_alpha`, and save the `thread_id` for iterative refinement via `codex_reply`.
3. If `codex_status.logged_in !== true` (do NOT spawn `codex-assets`), or if `codex_generate_image` returns an unrecoverable error, fall back directly to Antigravity's built-in `image-generator`.

### B. Mandatory Web Search Priority (Native Antigravity Only — Never External Providers)
Google Search via Antigravity's native `search_web` (and `browser` subagent when interactive pages are needed) is the strongest search backend. Therefore:
1. **NEVER delegate web search to `codex-worker`, `claude-oauth-worker`, `grok-oauth-worker`, `cursor-oauth-worker`, `devin-oauth-worker`, `glm-worker`, `minimax-worker`, or custom `coding-bridge` providers** (`coding-bridge` also disables `WebSearch`/`WebFetch` by default for Claude-backed providers and passes `--disable-web-search` to the `grok` CLI by default in every mode — always in `readonly`/`review` — so web search stays on native Antigravity; the `devin` CLI has no web-search-disable flag, so non-readonly `devin-oauth` runs get a "do not use web search/fetch" instruction unless `allow_web_search: true`, and `readonly`/`review` runs auto-reject web tool calls).
2. Whenever a task requires web search, live API docs, latest package versions, or external fact-checking:
   - Spawn a native Antigravity **`web-researcher`** worker (`workspace: "inherit"`, using native `search_web` / `browser`) — or, for a single quick lookup before spawning, let `@web-researcher` run first and post findings to the board.
   - Have `@web-researcher` post concise, structured findings (exact API signatures, versions, snippets, and source URLs) to the **Swarm message board**, `@mention`ing the coding workers that need them (or `@all` if shared across tracks).
3. In every external coding worker's brief, instruct it:
   - Do **not** search the web inside Codex or `coding-bridge`.
   - If it needs fresh external docs or facts mid-task, post a targeted question to `@web-researcher` (or `@coordinator` if no `@web-researcher` exists) on the board, then feed the returned board post (`#seq`) into its `codex_reply` / `coding_agent_reply` prompt.

---

## Step 4: Spawn Workers, Monitor, Plan File, and Board Link

Read [references/routing-and-briefs.md](./references/routing-and-briefs.md) for copy-ready brief templates and exact MCP parameter checklists.

Follow these strict native Swarm operational rules:
1. **Zero-Friction Dual-Mode Execution (MCP for Coordinator + CLI for Swarm Workers)**:
   - The **Coordinator** runs Step 1 preflight via MCP (`codex_status` + `coding_bridge_status`) or `~/.local/bin/codex-bridge status` / `~/.local/bin/coding-bridge status` (on Windows PowerShell: `%USERPROFILE%\.local\bin\codex-bridge.cmd` / `coding-bridge.cmd`).
   - **Native Swarm workers (`swarm(action="add")`) NEVER call `call_mcp_tool`** (Antigravity restricts MCP access inside child Swarm workers). Instead, every external-model Swarm worker (`@codex-worker`, `@codex-assets`, `@claude-oauth-worker`, `@grok-oauth-worker`, `@cursor-oauth-worker`, `@devin-oauth-worker`, `@glm-worker`, `@minimax-worker`, `@deepseek-worker`, `@xai-worker`, `@kimi-worker`, `@qwen-worker`, `@mimo-worker`, `@hy4-worker`, `@openrouter-worker`, `@<custom>-worker`, and cross-model `@verifier`) directly runs the local dual-mode CLI shims via `run_command` (with `WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 86400` — note `--cli` mode defaults to `0` = no timeout — and JSON passed on stdin: `<<'EOF'` heredoc on macOS/Linux, or a PowerShell `@' ... '@ | & "$env:USERPROFILE\.local\bin\<shim>.cmd" <subcommand>` pipeline on Windows so quotes/newlines never break):
     - Codex workers: `~/.local/bin/codex-bridge <run|reply|generate-image|review|status>` (Windows: `%USERPROFILE%\.local\bin\codex-bridge.cmd`)
     - All other providers (including `grok-oauth` via official `grok` CLI `cursor-oauth` via official `cursor-agent` / `agent` CLI, and `devin-oauth` via the official `devin` CLI): `~/.local/bin/coding-bridge <run|reply|review|status>` (Windows: `%USERPROFILE%\.local\bin\coding-bridge.cmd`)
   - This gives **100% true multi-worker parallelism** inside isolated `workspace: "share"` copies, full Swarm Graph visibility, direct peer-to-peer `@verifier` fix loops, and **zero MCP permission errors visible to the user**.
   - **Silent fallback**: Only if a worker encounters an OS terminal-sandbox network block, it quietly asks `@coordinator` on the board, and the Coordinator dispatches that call asynchronously via `define_subagent(..., EnableMCPTools: true)` / `call_mcp_tool`.
   - **`devin-oauth` workspace trust**: `devin -p` refuses untrusted directories (e.g. fresh `workspace: "share"` worktrees) and the bridge returns a clear 'untrusted workspace' error. A `@devin-oauth-worker` that hits it must report it to `@coordinator` on the board instead of retrying; the fix is to run `devin` interactively in that directory once, or (explicit opt-in only) set `DEVIN_OAUTH_RESPECT_WORKSPACE_TRUST=false` in `~/.config/coding-bridge.env`.
2. **Coordinator stays lightweight and responsive**: Do not do heavy technical work inline; keep coordinator turns short (brief, judge, land, report).
3. **Lightweight shell model (external-backed workers only)**: Pass `model: "Gemini 4 Hydrogen"` (or the lightest non-Opus model with quota from `swarm(action="models")` — **never** pick `claude-opus-*` as a shell wrapper) when adding external-model Swarm workers and `@monitor` so Antigravity quota is preserved while external engines do the heavy lifting. When running in **native Antigravity fallback mode** (zero external providers ready), use capable native Antigravity models directly instead.
4. **Workspace isolation**:
   - Give every worker that edits files or generates assets `workspace: "share"` (each gets its own working copy) and tell it to commit its own change in its workspace.
   - Give read-only investigators, `@verifier`, and `@monitor` `workspace: "inherit"`.
5. **Explicit `cwd`, session handle, and peer handoffs in every brief**:
   - A worker starts fresh and sees ONLY its brief. Every external-backed worker brief MUST state:
     - Keep the CLI worker timeout at its unlimited default. If a notification window expires, check the original command handle and keep waiting while the worker is running.
     - Exact owned files/directories and forbidden files
     - To resolve its own exact absolute workspace root path first and pass it as `cwd` to `codex_run` / `codex_generate_image` / `coding_agent_run`
     - To post a concise completion message starting with `[done]` after the `@mention`, including changed files, verification output, and its `thread_id` (Codex) or `session_id` (`coding-bridge`)
     - **`@name` is a wakeup doorbell, never a CC**: tell authors to `@mention` `@verifier` when ready (and tag `@coordinator` only on blockers, decisions, or when no verifier exists); tell `@verifier` to tag the specific author on issues and `@coordinator [done] ...` once approved
     - When `@verifier` requests revisions, resume via `codex_reply` or `coding_agent_reply` using the saved ID rather than restarting from scratch
6. **Cross-model `@verifier` (strictly from Verified Ready Allowlist or native Antigravity)**:
   - Pair authors with a **verified ready** verifier from a **different model family** (e.g., `codex_review` when `codex_status.logged_in === true`, or `coding_agent_review(provider="...")` using a provider in `coding_bridge_status.ready_providers` — `grok-oauth` reviews run under `--sandbox read-only --disable-web-search` and `cursor-oauth` reviews run under `--trust --mode plan`, and `devin-oauth` reviews run under `--permission-mode normal` (non-interactive mode auto-rejects writes/shell/web), all with the bridge supplying the git diff inline; if only `cursor-oauth` or only `devin-oauth` is ready, pick a different model family slug from `available_models` for `@verifier` vs the author!), plus running the real test/build suite. If no second external model family is ready (or in native fallback mode), run `@verifier` natively on Antigravity.
7. **Add `@monitor`** (when `swarm_monitor` is in your skill list):
   - Add `monitor` (on `Gemini 4 Hydrogen`, `workspace: "inherit"`) with brief: `"You are this swarm's stall monitor. Load the swarm_monitor skill and follow it. Check the original command handle during a quiet generation. Post only for a confirmed stall or missing handoff."` Do not load `swarm_monitor` yourself.
8. **Write `plan.json` & show `open_board`**:
   - Write `<appData>/brain/<your conversation id>/.system_generated/swarm/plan.json` per `swarm_pane`.
   - Remember `post_message`, `read_board`, and `swarm_wait` arrive one turn *after* the first `swarm add`—on the turn that creates the swarm, add all workers + `monitor`, write `plan.json`, and end your reply with the exact `open_board` value from your latest `add` or `status` result on its own line.

---

## Step 5: Keep It Moving, Land Work, and Close Cleanly

1. On subsequent turns, use `swarm(action="status")`, `read_board(since=...)`, `post_message(...)`, and `swarm_wait(since=...)` (never poll in a loop). Reference earlier posts by sequence number (`#4`, `#6`) instead of copy-pasting long reports.
2. If a server restart occurs mid-swarm, post `@monitor resume` so the monitor restarts its stall timer.
3. **NEVER auto-switch models (`swarm(action="model")` is user-only)**: **NEVER** call `swarm(action="model", ...)` on **yourself (the Coordinator)** or on any worker in response to `[quota]` low-quota warnings (e.g., `16% remaining`) or capacity notices — and **NEVER** autonomously switch to another model family (especially Claude Opus / Sonnet) without the user's explicit instruction. Ignore low-quota warnings and continue on the current model; if quota is genuinely exhausted (`0%` / hard quota failure), pause and report to the user so they can explicitly choose another model (e.g., via `/model <model> [effort]` in Feishu). Only call `swarm(action="model", ...)` when the user explicitly requests a specific target model.
4. Before calling `swarm(action="kill")` on any `workspace: "share"` worker, **land/integrate its changes first** (merge or cherry-pick its branch into your working copy—killing a worker permanently deletes its `share` workspace).
5. Run final verification across the integrated workspace once all tracks land.
6. Post one line `[done] <summary>` with **no `@` in it** on the board (so `@monitor` goes dormant cleanly), then report the final outcome, per-model contributions, and any caveats concisely to the user.
