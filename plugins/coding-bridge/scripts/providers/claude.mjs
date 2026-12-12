import { homedir } from "node:os";
import { PROBE_TIMEOUT_SEC, truncateText, runProcess } from "../lib/process.mjs";
import { buildBasePathEnv } from "../lib/capabilities.mjs";

export async function checkClaudeOAuthStatus(claudeBin) {
  const env = { ...process.env, PATH: buildBasePathEnv(), NO_COLOR: "1" };
  delete env.ANTHROPIC_BASE_URL;
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;

  const res = await runProcess(claudeBin, ["auth", "status"], {
    cwd: homedir(),
    env,
    timeoutSec: PROBE_TIMEOUT_SEC,
  });

  if (res.exitCode !== 0) {
    return {
      logged_in: false,
      error: (res.stderr || res.stdout).trim() || "claude auth status failed",
    };
  }
  try {
    const parsed = JSON.parse(res.stdout.trim());
    return {
      logged_in: parsed.loggedIn === true,
      auth_method: parsed.authMethod || null,
      api_provider: parsed.apiProvider || null,
      subscription_type: parsed.subscriptionType || null,
      email: parsed.email || null,
      account_id: parsed.accountId ?? parsed.account_id ?? null,
      user_id: parsed.userId ?? parsed.user_id ?? null,
      login_expires_at: parsed.loginExpiresAt || null,
    };
  } catch {
    const raw = res.stdout.trim();
    return {
      logged_in: /^(?:logged\s+in\b|true$)/i.test(raw),
      raw_status: truncateText(raw, 400),
    };
  }
}

export function buildBaseClaudeArgs({ authMode, model, effort, ephemeral, resumeSessionId }) {
  const args = [];
  if (authMode === "api_key") {
    // Maximum isolation: skips keychain/OAuth, hooks, plugins, LSP, CLAUDE.md
    args.push("--bare");
  } else {
    // `oauth` (needs keychain/OAuth) and `bearer` (needs ANTHROPIC_AUTH_TOKEN):
    // isolate from user MCP servers, slash commands, and settings files without --bare.
    args.push(
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--setting-sources",
      ""
    );
  }

  args.push("-p", "--output-format", "json");
  if (resumeSessionId) {
    args.push("--resume", resumeSessionId);
  }
  if (model) {
    args.push("--model", model);
  }
  if (effort) {
    args.push("--effort", effort);
  }
  if (ephemeral) {
    args.push("--no-session-persistence");
  }
  return args;
}

export function parseClaudeJsonOutput(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const l = line.trim();
      if (!l.startsWith("{")) continue;
      try {
        return JSON.parse(l);
      } catch {}
    }
    return null;
  }
}

export function formatClaudeResult({
  proc,
  parsed,
  provider,
  authMode,
  model,
  effort,
  baseUrl,
  cwd,
  fallbackSessionId,
}) {
  const isClaudeError = Boolean(parsed?.is_error);
  const ok = !proc.timedOut && proc.exitCode === 0 && !isClaudeError && typeof parsed?.result === "string" && Boolean(parsed.result.trim());
  const finalMessage =
    typeof parsed?.result === "string"
      ? parsed.result.trim()
      : "";

  const payload = {
    ok,
    provider,
    auth_mode: authMode,
    model: model || "(claude-cli-default)",
    effort: effort || null,
    base_url: baseUrl,
    cwd,
    session_id: parsed?.session_id || fallbackSessionId || null,
    exit_code: proc.exitCode,
    timed_out: proc.timedOut,
    num_turns: parsed?.num_turns ?? null,
    duration_ms: parsed?.duration_ms ?? null,
    final_message: truncateText(finalMessage),
    usage: parsed?.usage || null,
  };

  if (!ok) {
    const errParts = [];
    if (!finalMessage) errParts.push(proc.stdout.trim() ? "INVALID_VENDOR_RESPONSE" : "EMPTY_RESULT");
    if (isClaudeError && parsed?.result) errParts.push(String(parsed.result));
    if (proc.stderr.trim()) errParts.push(truncateText(proc.stderr.trim(), 4000));
    if (errParts.length > 0) {
      payload.errors = errParts;
    }
  }

  return {
    isError: !ok,
    text: JSON.stringify(payload, null, 2),
  };
}

export function appendModePermissionArgs(args, mode, { allowWebSearch = false } = {}) {
  if (mode === "readonly") {
    args.push(
      "--permission-mode",
      "dontAsk",
      "--allowedTools",
      "Read",
      "Grep",
      "Glob",
      "Bash(git status*)",
      "Bash(git diff*)",
      "Bash(git show*)",
      "Bash(git log*)",
      "--disallowedTools",
      "Edit",
      "Write",
      "NotebookEdit",
      "WebSearch",
      "WebFetch"
    );
  } else if (mode === "accept-edits") {
    args.push("--permission-mode", "acceptEdits", "--permission-prompts", "none");
    if (!allowWebSearch) {
      args.push("--disallowedTools", "WebSearch", "WebFetch");
    }
  } else {
    args.push(
      "--permission-mode",
      "bypassPermissions",
      "--allow-dangerously-skip-permissions"
    );
    if (!allowWebSearch) {
      args.push("--disallowedTools", "WebSearch", "WebFetch");
    }
  }
}
