# Worker Protocol

Provide the goal, workspace, writable units, frozen inputs, checks, ceiling and required evidence. Keep one session per assignment. Bind replies to provider, model, effort, working directory, web policy and original permissions. Start a fresh blind session for every verifier. Keep credentials, coordinator keys, private cases and other votes out of briefs. Report failures and partial coverage explicitly. Keep the main coordinator turn non-blocking: dispatch external CLI work via isolated `/swarm` workers, background subagents, or async `codex_start` / `coding_agent_start` jobs (`*_jobs`, `*_log`, `*_cancel`), never blocking `*_run` / `*_reply` / `*_review` directly in the coordinator turn.

## Invoking External Bridges Inside Native `/swarm` Workers

Native Antigravity `/swarm` workers (`swarm(action="add")`) do **not** have MCP tools (`codex_run`, `coding_agent_run`, `call_mcp_tool`) in their toolset. Always instruct external-bridge Swarm workers in their brief to run the installed CLI launchers via `run_command` using stdin JSON or `--args-file <path>` (never `--help` on subcommands, and never silently falling back to the worker's own lightweight shell model):

- **Codex / GPT Astra (`codex-bridge`)** — launcher `~/.local/bin/codex-bridge` (`codex-bridge` on PATH, or `%USERPROFILE%\.local\bin\codex-bridge.cmd` on Windows); subcommands `run`, `reply`, `review`, `generate-image`:
  - Map Rolecast `mode` → Codex `sandbox` (`readonly` → `"read-only"`, `edit`/`accept-edits` → `"workspace-write"`), and Rolecast `effort` → `reasoning_effort`.
  ```sh
  cat <<'EOF' | ~/.local/bin/codex-bridge run
  {
    "cwd": "/abs/path/to/workspace",
    "model": "gpt-6.3-astra",
    "reasoning_effort": "high",
    "sandbox": "read-only",
    "prompt": "<self-contained instructions>"
  }
  EOF
  ```
  - For complex prompts with quotes/newlines, write a JSON file outside tracked repo files (or in scratch) and run `~/.local/bin/codex-bridge run --args-file /abs/path/to/req.json`. Report the returned `thread_id` back to `@coordinator`.

- **Coding Bridge (`coding-bridge`: Claude, Grok, Cursor, Devin, GLM, MiniMax, DeepSeek, Kimi, Qwen, OpenRouter, custom)** — launcher `~/.local/bin/coding-bridge` (`coding-bridge` on PATH, or `%USERPROFILE%\.local\bin\coding-bridge.cmd` on Windows); subcommands `run`, `reply`, `review`:
  - Uses `provider`, `mode` (`"readonly"`, `"accept-edits"`, or `"edit"`), optional `model`, `effort`, and `session_id` (for `reply`).
  ```sh
  cat <<'EOF' | ~/.local/bin/coding-bridge run
  {
    "provider": "claude-oauth",
    "cwd": "/abs/path/to/workspace",
    "mode": "readonly",
    "effort": "high",
    "prompt": "<self-contained instructions>"
  }
  EOF
  ```
  - Report the returned `session_id` back to `@coordinator`. If `run_command` backgrounds a long external run, end the worker turn and wait for reactive wakeup instead of polling.
