# Security policy

## Supported versions

Security fixes target the latest tagged release and the `main` branch. Upgrade from older releases before checking whether an issue still reproduces.

## Architecture and credential handling

The bridges use a zero-proxy architecture. They run the official `codex`, `claude`, `grok` (`grok-build`), and `cursor-agent` (`agent`) CLIs as local subprocesses and rely on those CLIs' built-in OAuth flows (`codex login`, `claude login`, `grok login` / `grok login --device-auth`, `cursor-agent login`). There are zero third-party OAuth proxies and no token scraping. For API-key integrations, Claude Code and the coding bridge's compatibility checks connect directly to the configured provider endpoints.

**Grok OAuth (`grok-oauth`) isolation.** `coding-bridge` launches the official `grok` CLI with `XAI_API_KEY` and `GROK_API_KEY` removed from the subprocess environment, so authentication always comes from the CLI's own `~/.grok/auth.json` OAuth session and never falls back to pay-as-you-go API-key billing. Read-only and review modes additionally run `grok` under `--sandbox read-only` (OS-level Seatbelt/Landlock read-only filesystem confinement plus a network block for the sandboxed child process) with `--permission-mode plan`, a `read_file,grep,list_dir` tool allowlist, and `--disable-web-search`; because terminal access is disabled in that mode, the bridge supplies the requested git diff inline (untracked file contents are not included). Web search stays on Antigravity's native Google Search.

**Cursor Agent CLI OAuth (`cursor-oauth`) isolation.** `coding-bridge` launches the official `cursor-agent` (`agent`) CLI with `CURSOR_API_KEY` and `GROK_BUILD_API_KEY` removed from the subprocess environment so authentication always uses the local Cursor subscription OAuth session (`cursor-agent login`). Prompts are piped over `stdin` (never interpolated into a shell or subject to `argv` length limits), and `--workspace <cwd> --trust` scopes execution cleanly to the target workspace (including freshly created `workspace: "share"` Swarm copies). Read-only and review modes run with `--trust --mode plan` (no `--force`) with the bridge supplying the requested git diff inline; `accept-edits` adds `--sandbox enabled` alongside `--force`, and `edit` runs with `--trust --force` inside isolated `workspace: "share"` copies.

**Feishu IM bridge (`feishu-bridge`) isolation.** `all-in-1-swarm-feishu` communicates exclusively through the official local `lark-cli` (relying on `lark-cli`'s own authenticated bot session — no custom webhooks or token scraping) and spawns `agy` directly with argv arrays (`--print=<prompt>`, never interpolated into a shell). Authorization is **fail-closed**: startup requires `FEISHU_ALLOWED_OPEN_IDS`, group chats are disabled by default (and when enabled require `FEISHU_ALLOWED_CHAT_IDS`, `FEISHU_BOT_OPEN_ID`, and a structured `@bot` mention matching `FEISHU_BOT_OPEN_ID`), `/resume` isolates group sessions strictly to their originating scope, remote `/cwd` switching is disabled unless `FEISHU_ALLOWED_WORKSPACES` is explicitly set (enforced with `realpath` containment and revalidated right before spawn), and `--dangerously-skip-permissions` is off by default. Bridge configuration (`~/.config/feishu-bridge.env`) and state (`~/.local/share/all-in-1-swarm/feishu-bridge/state.json`) are stored locally at `0600` inside a `0700` directory, and startup rejects symlinks or group/world-readable `.env` files.

Credentials live only in `~/.config/coding-bridge.env` and `~/.config/feishu-bridge.env` — local-only files the installer sets to `0600` and preserves on reinstall — in per-subprocess environment variables, and in the official CLIs' own auth stores (`~/.codex/`, `~/.claude/`, `~/.grok/`, Cursor CLI auth store, `lark-cli` config). Keep them out of version control and redact credentials and personal paths from logs or status output before sharing.

## Report a vulnerability

Use [GitHub Security Advisories](https://github.com/MaxInGaussian/all-in-1-swarm/security/advisories/new) to report privately. If private reporting is unavailable, email the maintainer at [maxingaussian@gmail.com](mailto:maxingaussian@gmail.com). Keep vulnerability details out of public issues and pull requests while the report is being handled.

Include the affected version, the impact, and enough redacted detail to reproduce the issue.
