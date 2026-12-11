# Routing & Worker Brief Templates for `all-in-1-swarm`

Use these templates when calling `swarm(action="add", ...)` so every external-backed worker calls the right MCP tool, passes its exact `cwd`, and preserves its session handle for iterative fixes.

---

## 1. MCP Tool Quick Reference

| Role | MCP Server | Tools | Key Parameters |
| :--- | :--- | :--- | :--- |
| **Codex Coding / Research** | `codex-bridge_codex` | `codex_status`, `codex_run`, `codex_reply` | `cwd` (abs path), `prompt`, `sandbox` (`workspace-write` \| `read-only`), optional `model`, `reasoning_effort` (`low`..`ultra`), `images` (`string[]`) |
| **Codex Image Generation (Priority)** | `codex-bridge_codex` | `codex_generate_image`, `codex_reply` | `cwd` (abs path), `output_path`, `prompt`, `size` (`1024x1024`, `1536x1024`, `1024x1536`, `2048x2048`, `auto`), `transparent` (`bool`), `reference_images` (`string[]`), optional `reasoning_effort` (default `low`) |
| **Codex Code Review** | `codex-bridge_codex` | `codex_review` | `cwd`, `target` (`uncommitted` \| `base` \| `commit`), optional `base_branch`, `commit_sha`, `prompt`, `model`, `reasoning_effort` |
| **Claude Native OAuth / Anthropic API** | `coding-bridge_models` | `coding_bridge_status`, `coding_agent_run`, `coding_agent_reply`, `coding_agent_review` | `provider: "claude-oauth"` (`claude login` subscription) or `"anthropic"` (`ANTHROPIC_API_KEY`), `cwd`, `prompt`, `mode`, optional `model`, `effort` (`low`..`max`). `WebSearch`/`WebFetch` disabled by default. |
| **Grok Native OAuth (official `grok` CLI — `grok login`)** | `coding-bridge_models` | `coding_bridge_status`, `coding_agent_run`, `coding_agent_reply`, `coding_agent_review` | `provider: "grok-oauth"` (aliases `"grok-build"`, `"xai-oauth"`) → worker `grok-oauth-worker`, `cwd`, `prompt`, `mode`, optional `model` (`GROK_OAUTH_MODEL`, e.g. `grok-4.6`; else `grok` CLI default), `effort` (`none`\|`minimal`\|`low`\|`medium`\|`high`\|`xhigh`\|`max`). Runs `grok -p <prompt> --output-format json --cwd <PATH>` directly (no API key; `XAI_API_KEY`/`GROK_API_KEY` stripped). `readonly`/`review`: `--sandbox read-only --permission-mode plan --tools "read_file,grep,list_dir" --disable-web-search`, bridge supplies the git diff. `--disable-web-search` by default in every mode. `ephemeral: true` is unsupported. |
| **Cursor Agent CLI Native OAuth (official `cursor-agent` / `agent` CLI — `cursor-agent login`)** | `coding-bridge_models` | `coding_bridge_status`, `coding_agent_run`, `coding_agent_reply`, `coding_agent_review` | `provider: "cursor-oauth"` (aliases `"cursor"`, `"cursor-agent"`, `"cursor-cli"`) → worker `cursor-oauth-worker`, `cwd`, `prompt`, `mode`, optional `model` (`CURSOR_OAUTH_MODEL` or per-call slug from `available_models`, e.g. `claude-opus-4-8[effort=high]` or `gpt-6.2-sol-high`; effort is encoded in the model slug). Runs `cursor-agent -p --output-format json --workspace <PATH> --trust` with prompt via `stdin` (no API key; `CURSOR_API_KEY`/`GROK_BUILD_API_KEY` stripped). `edit`: `--force`; `accept-edits`: `--force --sandbox enabled`; `readonly`/`review`: `--mode plan` (bridge supplies git diff inline for reviews). Resumes via `--resume <session_id>`. `ephemeral: true` is unsupported. |
| **Devin CLI Native OAuth (official `devin` CLI — `devin auth login`)** | `coding-bridge_models` | `coding_bridge_status`, `coding_agent_run`, `coding_agent_reply`, `coding_agent_review` | `provider: "devin-oauth"` (aliases `"devin"`, `"devin-cli"`) → worker `devin-oauth-worker`, `cwd`, `prompt`, `mode`, optional `model` (`DEVIN_OAUTH_MODEL` or per-call family/variant slug from `available_models`, e.g. `swe-2-1-high`; reasoning effort is encoded in the model slug, so the generic `effort` is ignored and returns `effort_note`). Runs `devin -p --prompt-file <0600 tmpfile> --permission-mode <MODE> --export <tmpfile>` with cwd = target (no API key; `DEVIN_API_KEY`/`DEVIN_ORG_ID`/`DEVIN_PERMISSION_MODE`/`WINDSURF_API_KEY`/`CODEIUM_API_KEY` stripped). `edit`: `dangerous` (isolated `workspace: "share"` copies only); `accept-edits`: `accept-edits`; `readonly`/`review`: `normal` (non-interactive mode auto-rejects writes/shell/web; bridge supplies git diff inline for reviews, untracked contents excluded). Resumes via `--resume <session_id>`. No web-search-disable flag: non-readonly runs get a "do not use web search/fetch" instruction unless `allow_web_search: true`. `ephemeral: true` is unsupported. |
| **Built-In Labs (xAI, GLM, MiniMax, DeepSeek, Kimi, Qwen, MiMo, Hy4) & OpenRouter** | `coding-bridge_models` | `coding_bridge_status(verify_new: true)`, `coding_agent_run`, `coding_agent_reply`, `coding_agent_review` | `provider`: `"xai"` (`XAI_API_KEY` pay-as-you-go; alias `grok`) \| `"glm"` \| `"minimax"` \| `"deepseek"` \| `"kimi"` \| `"qwen"` \| `"mimo"` \| `"hy4"` \| `"openrouter"` (Bearer auth), `cwd`, `prompt`, `mode`, optional `model`, `effort` (`<PREFIX>_MODEL_EFFORT`). `WebSearch`/`WebFetch` disabled by default. |
| **Custom Anthropic Provider (`<PREFIX>_*`)** | `coding-bridge_models` | `coding_bridge_status(verify_new: true)`, `coding_agent_run`, `coding_agent_reply`, `coding_agent_review` | `provider: "<slug>"` (auto-discovered from `~/.config/coding-bridge.env`), `cwd`, `prompt`, `mode`, optional `model` (`<PREFIX>_MODEL`), `effort` (`<PREFIX>_MODEL_EFFORT`), optional `<PREFIX>_AUTH_MODE=api_key\|bearer`. `WebSearch`/`WebFetch` disabled by default. |
| **Web Search & Live Docs (Priority)** | Native Antigravity (`@web-researcher`) | `search_web`, `browser` subagent | Runs on native Antigravity (Google Search); posts structured findings + URLs to the Swarm board (`#seq`) for external coding workers to consume. |

**`grok-oauth` vs `xai` — same Grok family, different billing.** `grok-oauth` (`@grok-oauth-worker`) = your xAI/SuperGrok **subscription** through the official `grok` (`grok-build`) CLI's built-in OAuth (`grok login` → `~/.grok/auth.json`; `grok logout` clears it) — no API key, no API-key billing. `xai` (`@xai-worker`) = `XAI_API_KEY` **pay-as-you-go** API via `https://api.x.ai` through the Claude-compatible bridge. The alias `grok` still selects `xai`; use `grok-build` or `xai-oauth` for the OAuth provider. Both can be configured side by side in the same swarm. Readiness comes from `coding_bridge_status` (`grok models` run with `XAI_API_KEY` unset); `GROK_OAUTH_ENABLED=false` opts out, and `GROK_BIN` (bridge server environment; pinned by `install.sh`) overrides binary discovery.

---

## 2. Copy-Ready Worker Brief Templates (Dual-Mode CLI — Zero MCP Permission Errors)

> **Important:** Native Swarm workers (`swarm(action="add")`) invoke `~/.local/bin/codex-bridge` and `~/.local/bin/coding-bridge` via `run_command` (with `<<'EOF'` JSON stdin heredoc on macOS/Linux and `NotificationTimeoutSeconds: 86400`; `--cli` mode defaults to `0` = no timeout) rather than `call_mcp_tool`. On **Windows PowerShell**, invoke the `.cmd` shims with a single-quoted here-string piped to stdin (avoiding PowerShell 5.1 quote-stripping on `--args`):
> ```powershell
> @'
> {"provider":"cursor-oauth","cwd":"<ABS_CWD>","mode":"edit","prompt":"<task spec>"}
> '@ | & "$env:USERPROFILE\.local\bin\coding-bridge.cmd" run
> ```
> Include the wait policy in each brief. Leave CLI execution unlimited and keep following the original command handle if its notification window expires. Check its exit status before retrying.

### A. `codex-worker` (Coding / Debugging)
```text
You are @codex-worker, backed by OpenAI Codex via `~/.local/bin/codex-bridge` (do NOT call MCP tools; run the local CLI via `run_command`).
1. Own ONLY: <owned files/directories>. Do NOT edit: <forbidden files>.
2. First resolve your exact absolute workspace root path (`pwd`), then invoke `~/.local/bin/codex-bridge run` via `run_command` (set `WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 86400`) passing JSON on stdin:
   ```bash
   ~/.local/bin/codex-bridge run <<'EOF'
   {"cwd":"<ABS_CWD>","sandbox":"workspace-write","prompt":"<full task spec + acceptance criteria + verification command. Do NOT run web searches; ask @web-researcher on the board if you need external docs>"}
   EOF
   ```
   (Optionally add `"model"` / `"reasoning_effort"` / `"images"` fields.)
3. Verify the build/tests pass and commit your changes in your workspace.
4. Post a concise report on the board as `@verifier [done] <summary>` (tag `@coordinator` only if blocked or no verifier exists) with:
   - changed files summary & branch/commit info
   - verification output
   - `thread_id` returned by `codex-bridge run`
5. If @verifier requests fixes, run `~/.local/bin/codex-bridge reply` with `{"thread_id":"<THREAD_ID>","cwd":"<ABS_CWD>","prompt":"<verifier feedback>"}`.
```

### B. `codex-assets` (Image Generation / Editing — Priority Engine)
```text
You are @codex-assets, responsible for generating/editing raster image assets via `~/.local/bin/codex-bridge generate-image` (do NOT call MCP tools; run the local CLI via `run_command`).
1. Own ONLY: <asset output directory>.
2. Resolve your exact absolute workspace root path (`pwd`).
3. For each requested asset, invoke via `run_command` (`WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 86400`):
   ```bash
   ~/.local/bin/codex-bridge generate-image <<'EOF'
   {"cwd":"<ABS_CWD>","output_path":"<rel/path.png>","size":"2048x1152","transparent":false,"prompt":"<crisp art direction prompt>"}
   EOF
   ```
   (Add `"reference_images":["..."]` when style-locking or editing.)
4. Confirm `ok: true`, `exists: true`, actual `width x height`, and `has_alpha` match requirements. If adjustments are needed, refine via `~/.local/bin/codex-bridge reply` using the returned `thread_id`.
5. Post the asset table (path, dimensions, alpha, `thread_id`) as `@verifier [done] <summary>` (tag `@coordinator` only if blocked or no verifier exists).
```

### C. `coding-bridge` Provider Worker (`claude-oauth`, `grok-oauth`, `cursor-oauth`, `devin-oauth`, `anthropic`, `xai`, `glm`, `minimax`, `deepseek`, `kimi`, `qwen`, `mimo`, `hy4`, `openrouter`, or `<custom>`)

> For `provider: "grok-oauth"` (aliases `grok-build` / `xai-oauth`; worker `@grok-oauth-worker`) the shim drives the official `grok` (`grok-build`) CLI via `grok -p ... --output-format json` — subscription OAuth from `grok login`, no API key. Use `"mode":"readonly"` for `--sandbox read-only --disable-web-search` audits; `"edit"` maps to `--always-approve` and `"accept-edits"` to `--permission-mode acceptEdits`. Resume with the returned `session_id` (`grok -r`); do **not** pass `ephemeral: true` (unsupported for this provider).
>
> For `provider: "cursor-oauth"` (aliases `cursor` / `cursor-agent` / `cursor-cli`; worker `@cursor-oauth-worker`) the shim drives the official `cursor-agent` (`agent`) CLI via `cursor-agent -p --output-format json --workspace <ABS_CWD> --trust` with prompt over `stdin` — subscription OAuth from `cursor-agent login`, with `CURSOR_API_KEY`/`GROK_BUILD_API_KEY` stripped. Pass `"model"` (from `coding_bridge_status.providers["cursor-oauth"].available_models`, e.g. `"claude-opus-4-8[effort=high]"` or `"gpt-6.2-sol-high"`) to pick both model family and effort; use `"mode":"edit"` (`--force`), `"mode":"accept-edits"` (`--force --sandbox enabled`), or `"mode":"readonly"` (`--mode plan`). Resume with `--resume <session_id>`; do **not** pass `ephemeral: true`.
>
> For `provider: "devin-oauth"` (aliases `devin` / `devin-cli`; worker `@devin-oauth-worker`) the shim drives the official local `devin` CLI via `devin -p --prompt-file <tmpfile> --permission-mode <MODE> --export <tmpfile>` with cwd = target (prompt goes through a `0600` temp file that is deleted afterwards, so large diffs never hit `argv` limits) — Devin subscription OAuth from `devin auth login`, with `DEVIN_API_KEY`/`DEVIN_ORG_ID` and related overrides stripped. Pass `"model"` (a family or variant slug from `coding_bridge_status.providers["devin-oauth"].available_models`, e.g. `"swe-2-1-high"`) to pick model and reasoning effort; the generic `effort` is ignored. Use `"mode":"edit"` (`dangerous`, only inside isolated `workspace: "share"` copies), `"mode":"accept-edits"`, or `"mode":"readonly"` (`normal`; writes/shell/web auto-rejected). Resume with the returned `session_id` (`--resume`); do **not** pass `ephemeral: true`. `devin -p` refuses untrusted directories (e.g. fresh `workspace: "share"` worktrees): if you get an 'untrusted workspace' error, do **not** retry — report it to `@coordinator` on the board (fix: run `devin` interactively in that directory once, or explicit opt-in `DEVIN_OAUTH_RESPECT_WORKSPACE_TRUST=false`).

```text
You are @<worker_name>, backed by provider `<provider>` via `~/.local/bin/coding-bridge` (do NOT call MCP tools; run the local CLI via `run_command`).
1. Own ONLY: <owned files/directories>. Do NOT edit: <forbidden files>.
2. Resolve your exact absolute workspace root path (`pwd`), then invoke via `run_command` (`WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 86400`):
   ```bash
   ~/.local/bin/coding-bridge run <<'EOF'
   {"provider":"<provider>","cwd":"<ABS_CWD>","mode":"edit","prompt":"<full task spec + acceptance criteria + verification command. Do NOT run web searches; ask @web-researcher on the board if you need external docs>"}
   EOF
   ```
   (Use `"mode":"readonly"` for audit/research; optionally include `"model"` or `"effort"` to override `~/.config/coding-bridge.env` defaults — for `grok-oauth` these are `GROK_OAUTH_MODEL` / `GROK_OAUTH_MODEL_EFFORT`; for `devin-oauth` only `DEVIN_OAUTH_MODEL` applies because effort is encoded in the model slug.)
3. Post a concise report on the board as `@verifier [done] <summary>` (tag `@coordinator` only if blocked or no verifier exists) with:
   - changed files / findings summary & branch/commit info
   - verification output
   - `session_id` returned by `coding-bridge run`
4. If @verifier requests fixes, run `~/.local/bin/coding-bridge reply` with `{"provider":"<provider>","session_id":"<SESSION_ID>","cwd":"<ABS_CWD>","prompt":"<verifier feedback>"}`.
```

### D. `@web-researcher` (Native Antigravity Google Search — Always Used for Web Lookups)
```text
You are @web-researcher, running natively on Antigravity (`workspace: "inherit"`). You own ALL web searches, live documentation lookups, and external fact-checking for this swarm using Antigravity's native `search_web` (Google Search) and `browser` tools. Never edit repository files.
1. Research: <initial external docs / APIs / version checks needed>.
2. Post concise, structured findings (exact API signatures, versions, gotchas, code snippets, and source URLs) to the Swarm board tagging `@<target-workers>` (or `@all` if shared by every track).
3. Stay ready to answer follow-up web lookup questions from coding workers on the board, replying directly to the asking worker with your findings.
```

### E. Cross-Model `@verifier`
```text
You are @verifier. Audit all worker deliverables independently without modifying implementation files.
1. Wait for implementation workers to report on the board.
2. Run a cross-model read-only diff review via local CLI (`run_command`, `WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 86400`). If the notification expires, follow the existing command handle until it exits:
   - Audit coding-bridge tracks via `~/.local/bin/codex-bridge review <<'EOF'\n{"cwd":"<ABS_CWD>","target":"uncommitted"}\nEOF`, and/or
   - Audit Codex tracks via `~/.local/bin/coding-bridge review <<'EOF'\n{"provider":"<provider>","cwd":"<ABS_CWD>","target":"uncommitted"}\nEOF`.
3. Run the real build/test suite in the target workspace(s) and visually inspect generated image assets via `read_file` if any.
4. If issues are found, post concrete file:line findings directly to the owning worker so they fix it via `codex-bridge reply` / `coding-bridge reply`. Once clean, post `@coordinator [done] <summary>`.
```

### F. `@monitor`
```text
You are @monitor, the swarm stall monitor. Load the `swarm_monitor` skill and follow it. Check the original command handle during a quiet generation. Post only for a confirmed stall or missing handoff.
```

---

## 3. Auto-Routing Heuristics (When User Doesn't Specify Models)

- **Full-stack / Game / Multi-module Feature**:
  - `codex-worker` → core logic / state machine / backend / critical algorithms
  - `grok-oauth-worker` → architecture/code/debug tracks that benefit from fast Grok reasoning, or an independent cross-model reviewer (subscription OAuth — no API-key billing once `grok login` is done)
  - `cursor-oauth-worker` → multi-model tracks under a single Cursor subscription (can dispatch distinct model families via per-call `"model"` overrides from `available_models`, e.g. Claude for architecture/coding and GPT/Grok for cross-model `@verifier`)
  - `devin-oauth-worker` → agentic coding and repo-scale refactor tracks using SWE-family or frontier model families (Devin subscription OAuth — no API key once `devin auth login` is done), or an independent cross-model reviewer
  - `glm-worker` → UI / frontend / Canvas / gameplay scripts / styling
  - `minimax-worker` → cross-module integration, data/schema consistency, docs/tests, or repo-wide refactor
  - Custom `<provider>-worker` → matched against `<PREFIX>_ROLE` or assigned an independent parallel track / verifier slot
  - `codex-assets` (when visuals are needed) → all raster image generation via `codex_generate_image`
  - `@verifier` → cross-model diff audit + full test run
- **Repo-Wide Investigation / Bug Hunt**:
  - `minimax-worker` (`mode: "readonly"`) → wide-context architecture & dependency tracing
  - `codex-worker` (`sandbox: "read-only"`) → deep root-cause / concurrency / edge-case analysis
  - `grok-oauth-worker` (`mode: "readonly"` → `--sandbox read-only --disable-web-search`) → architecture/code audit and independent review without API-key billing
  - `cursor-oauth-worker` (`mode: "readonly"` → `--trust --mode plan`) → multi-model read-only codebase audit and independent review via Cursor subscription
  - `devin-oauth-worker` (`mode: "readonly"` → `--permission-mode normal`, writes/shell/web auto-rejected) → read-only codebase audit and independent review via Devin subscription
  - `glm-worker` (`mode: "readonly"`) → UI / API / config surface audit
- **Degraded Mode & Zero-External Fallback (Missing Key / Failed Anthropic Probe / OAuth Not Logged In)**:
  - Always run fresh `codex_status` and `coding_bridge_status(verify_new: true)` on **every** `/all-in-1-swarm` invocation (never trust earlier-turn memory).
  - Strictly allowlist external workers to `codex_status.logged_in === true` and `coding_bridge_status.ready_providers` (`anthropic_check.ok === true`). Never spawn a worker for an unlogged-in OAuth provider (`claude-oauth`, `grok-oauth`, `cursor-oauth`, `devin-oauth`, `codex`) or a provider missing its API key (e.g. `glm` without `GLM_API_KEY`).
  - If **zero** external providers are ready, report briefly in 1–2 lines and fall back seamlessly to the original native Antigravity `/swarm` (native Antigravity workers, native `search_web` / `image-generator`, native `@verifier`, and `@monitor`).
