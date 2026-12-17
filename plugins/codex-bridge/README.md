# Codex Bridge for Antigravity

Integrates your local OpenAI Codex CLI (authenticated via `codex login` / ChatGPT OAuth) with Antigravity and `/swarm` through a zero-dependency local MCP server.

## Prerequisites
- OpenAI Codex CLI installed (`/opt/homebrew/bin/codex`)
- Signed in with ChatGPT OAuth (`codex login`, verified via `codex login status`)

## Tools Provided
- `codex_status` — Verify local Codex CLI, OAuth status, and available models
- `codex_start` — Launch an asynchronous background Codex job (`action`: `run`, `reply`, `review`, `generate_image`) and return `job_id` immediately without blocking the coordinator turn
- `codex_jobs` — Non-blocking status & result inspection for a specific `job_id` or list of recent jobs
- `codex_log` — Non-blocking live stdout, stderr, or parsed JSONL event log reader for a `job_id`
- `codex_cancel` — Non-blocking graceful or forced cancellation of a running `job_id` (idempotent on finished jobs)
- `codex_run` — Synchronously start a Codex session in an explicit `cwd` (use inside isolated `/swarm` workers/subagents; supports `images` via `-i`, returns `thread_id`)
- `codex_reply` — Synchronously continue a verified same-account Codex `thread_id` (supports `images`, great for `@verifier` fix loops or iterative image edits)
- `codex_generate_image` — Synchronously generate or edit raster images via Codex's built-in `image_gen` tool (ChatGPT OAuth) with `size`, `transparent`, `reference_images`, and verified output dimensions/alpha
- `codex_review` — Synchronously run an independent read-only code review (supports custom adversarial prompts)

## Example `/swarm` Prompt
```text
/swarm Split the backend and frontend changes across two Codex workers (@codex-be and @codex-fe) running on Gemini 4 Hydrogen with shared workspaces, using the codex-swarm skill and codex_run. Add a @verifier that audits both diffs with codex_review and runs the test suite.
```

### Session identity

ChatGPT replies require a stable account ID. A generic login message or an ambient `OPENAI_API_KEY` cannot identify a keychain account. For API-key login, the local Codex authentication record must explicitly select key authentication and contain the credential. If identity is unavailable, a run can finish with `resumable: false`. Start a new run in that case. OAuth tokens may rotate under the same verified account.
