# Coding Bridge for Antigravity

Bridges native Claude, Grok, Cursor Agent CLI, and Devin CLI OAuth, Anthropic-compatible APIs, and custom endpoints into Antigravity and `/swarm` via a zero-dependency local MCP server. API providers use isolated Claude subprocesses; OAuth providers use their respective official CLI login.

## Setup (Hot-Reloaded, Zero Restart)
Edit `~/.config/coding-bridge.env` (mode `0600`) and fill in any providers you want to enable. See `../../coding-bridge.env.example` for Global, Mainland China, and custom provider examples.

## Grok OAuth

Install the `grok` CLI and run `grok login` (or `grok login --device-auth` on a headless machine). `grok-oauth` is enabled automatically when installed and logged in. The aliases `grok-build` and `xai-oauth` select this provider; `grok` remains an alias for the API-key provider `xai`. Set `GROK_BIN` in the server environment to override binary discovery. The installer pins the detected path.

The hot-reloaded env file accepts `GROK_OAUTH_ENABLED=false` to opt out, `GROK_OAUTH_MODEL` to override the CLI default, `GROK_OAUTH_MODEL_EFFORT` or `GROK_OAUTH_EFFORT` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), and `GROK_OAUTH_ROLE`. Grok subprocesses clear `XAI_API_KEY` and `GROK_API_KEY` so OAuth is used. Status uses `grok models` without API keys.

Grok edit mode auto-approves actions; accept-edits uses `acceptEdits`. Readonly and review use Grok's read-only sandbox and read/search/list tools, with web search disabled. Since terminal access is disabled, the bridge supplies the requested Git diff to reviews; only uncommitted reviews include non-ignored untracked file contents. Grok sessions can be resumed with `coding_agent_reply`; `ephemeral: true` is unsupported and rejected.

## Cursor Agent CLI OAuth

Install the official Cursor Agent CLI (`cursor-agent` / `agent`) and run `cursor-agent login` (or `agent login`). `cursor-oauth` is enabled automatically when installed and logged in (`cursor-agent status`). The aliases `cursor`, `cursor-agent`, and `cursor-cli` select this provider. Set `CURSOR_BIN` (or `CURSOR_AGENT_BIN`) in the server environment to override binary discovery; `install.sh` pins the detected path.

The hot-reloaded env file accepts `CURSOR_OAUTH_ENABLED=false` to opt out, `CURSOR_OAUTH_MODEL` (or `CURSOR_AGENT_MODEL`) to set a default model slug, and `CURSOR_OAUTH_ROLE`. Cursor CLI encodes reasoning effort inside the `--model` slug (e.g. `claude-opus-4-8[effort=high]` or `gpt-6.2-sol-high`); `coding_bridge_status` surfaces discovered slugs from `cursor-agent models` in `available_models` so a single Cursor subscription can route different model families to separate workers and cross-model `@verifier` reviews via per-call `model` overrides. Cursor subprocesses clear `CURSOR_API_KEY` and `GROK_BUILD_API_KEY` so subscription OAuth is always used.

Cursor edit mode runs with `--workspace <cwd> --trust --force`; `accept-edits` adds `--sandbox enabled`; `readonly` and `review` run with `--workspace <cwd> --trust --mode plan` (with the bridge supplying the requested Git diff inline for reviews). Prompts are sent via `stdin` to avoid OS `argv` length limits. Sessions resume via `--resume <session_id>`; `ephemeral: true` is unsupported and rejected.

## Devin CLI OAuth

Install the official `devin` CLI (Cognition's Devin CLI) and run `devin auth login` (or start `devin` interactively once). `devin-oauth` is enabled automatically when the `devin` binary is found (`~/.local/bin/devin`, `PATH`, or `DEVIN_BIN`; the installers pin the detected path) and `devin auth status` reports `Logged in`. The aliases `devin` and `devin-cli` select this provider (worker `@devin-oauth-worker`). It is best at agentic coding with SWE-family and frontier model families, repo-scale refactors, and independent review. No API key is used.

The hot-reloaded env file accepts `DEVIN_OAUTH_ENABLED=false` to opt out, `DEVIN_OAUTH_MODEL` (a model family or variant slug such as `swe-2-1-high`), `DEVIN_OAUTH_ROLE`, and `DEVIN_OAUTH_RESPECT_WORKSPACE_TRUST=false` (explicit opt-in only; see below). `coding_bridge_status` surfaces `devin_bin`, `devin_version`, `oauth_status` (email/tier/plan), and `available_models` (families from `devin models`). Reasoning effort is encoded in the model slug, so the generic `effort` argument is ignored (the result carries an `effort_note`). Devin subprocesses clear `DEVIN_API_KEY`, `DEVIN_ORG_ID`, `DEVIN_PERMISSION_MODE`, `WINDSURF_API_KEY`, and `CODEIUM_API_KEY` so credentials always come from `devin auth login`.

The bridge runs `devin -p --prompt-file <0600 tmpfile> --permission-mode <MODE> --export <tmpfile>` with the target directory as cwd (the prompt goes through a temp file that is deleted afterwards, so large diffs never hit `argv` limits). `edit` maps to `dangerous` (auto-approves all tools; use only in isolated `workspace: "share"` copies), `accept-edits` to `accept-edits`, and `readonly`/`review` to `normal` (in non-interactive mode, tool calls that need confirmation — writes, shell, web — are auto-rejected; reads are allowed). Reviews get the requested Git diff inline (only uncommitted reviews include non-ignored untracked file contents). `devin` has no web-search-disable flag, so non-readonly runs receive a "do not use web search/fetch" instruction unless `allow_web_search: true`. The `session_id` and usage come from the exported ATIF JSON; `coding_agent_reply` resumes with `--resume`. `ephemeral: true` is unsupported and rejected.

`devin -p` refuses untrusted directories (for example fresh swarm worktrees) and the bridge returns a clear error. Run `devin` interactively in that directory once to trust it, or explicitly opt in with `DEVIN_OAUTH_RESPECT_WORKSPACE_TRUST=false`.

## Tools Provided
- `coding_bridge_status` — Auto-discover built-in and custom providers, inspect Claude/Grok/Cursor/Devin OAuth status and Cursor/Devin `available_models`, run first-time Anthropic `/v1/messages` handshake verification (cached by config fingerprint), and inspect `default_model` / `default_effort`
- `coding_agent_start` — Launch an asynchronous background job (`action`: `run`, `reply`, `review`) on any ready provider and return `job_id` immediately without blocking the coordinator turn
- `coding_agent_jobs` — Non-blocking status & result inspection for a specific `job_id` or list of recent jobs
- `coding_agent_log` — Non-blocking live stdout, stderr, or parsed output log reader for a `job_id`
- `coding_agent_cancel` — Non-blocking graceful or forced cancellation of a running `job_id` (idempotent on finished jobs)
- `coding_agent_run` — Synchronously run a task on a provider with current verified readiness (use inside isolated `/swarm` workers/subagents; returns `session_id`)
- `coding_agent_reply` — Synchronously resume an existing `session_id` with the same verified identity
- `coding_agent_review` — Synchronously run strict read-only cross-model code review for Swarm `@verifier`


## Readiness and review coverage

API workers need positive readiness evidence before run, reply or review. Authorize a check with `coding-bridge status --args '{"verify_new":true}'`. CLI status requires explicit `verify_new: true` or `force_verify: true` to send a Messages probe. Verification requires HTTP `2xx` and a JSON response with `type: "message"` or a `content` array. Use JSON booleans for probe controls. Start a fresh session after changing credentials or accounts.

Successful API probes expire after 12 hours and failed probes after 20 seconds. Use `force_verify` to refresh. Pipe `{"verify_new":false}` to `coding-bridge status` to skip new API probes. Use `--stdin` for delayed input.

Only `api_key` uses `claude --bare`. Bearer mode sets `ANTHROPIC_AUTH_TOKEN` and an empty `ANTHROPIC_API_KEY`. Bearer and Claude OAuth use strict MCP configuration and empty setting sources without `--bare`. Use a separate sandbox for untrusted code.

Complete reviews split large text diffs at file boundaries into at most 16 requests of 80,000 bytes each. For binary changes, larger files or failed partitions, inspect the full change locally before accepting it.

### Session identity

OAuth replies require a fresh account check. A generic login message or an unlabelled model list cannot identify the account. When the initial run reports `resumable: false`, start a new run. Same-account OAuth token rotation is supported. API sessions remain bound to the original credential.
