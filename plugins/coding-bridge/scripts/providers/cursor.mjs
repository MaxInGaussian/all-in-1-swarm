import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { PROBE_TIMEOUT_SEC, truncateText, runProcess } from "../lib/process.mjs";
import { parseClaudeJsonOutput } from "./claude.mjs";
import { resolveCursorBin, buildCursorEnv, stripAnsi } from "../lib/capabilities.mjs";

export async function checkCursorOAuthStatus(cursorBin) {
  const instructions = "Run `cursor-agent login` (or `agent login`).";
  if (!cursorBin) return { logged_in: false, status: "not_installed", instructions };
  const res = await runProcess(cursorBin, ["status"], {
    cwd: homedir(),
    env: buildCursorEnv(),
    timeoutSec: PROBE_TIMEOUT_SEC,
  });
  if (res.exitCode === -1 && /Process spawn error/.test(res.stderr)) {
    return { logged_in: false, status: "not_installed", instructions, error: res.stderr.trim() };
  }
  const combined = stripAnsi(`${res.stdout}\n${res.stderr}`).trim();
  const explicitlyLoggedOut =
    /\bnot\s+logged\s+in\b|\bnot\s+authenticated\b|\bunauthenticated\b|\bauthentication\s+required\b|\bplease\s+log\s*in\b/i.test(
      combined
    );
  if (explicitlyLoggedOut) {
    return {
      logged_in: false,
      status: "not_logged_in",
      instructions,
      ...(combined ? { raw_status: truncateText(combined, 400) } : {}),
    };
  }
  if (res.exitCode !== 0 || res.timedOut) {
    return {
      logged_in: false,
      status: "check_failed",
      instructions,
      error: combined || "cursor-agent status failed",
    };
  }
  try {
    const parsed = JSON.parse(stripAnsi(res.stdout).trim());
    if (parsed && typeof parsed === "object") {
      const loggedIn = Boolean(parsed.loggedIn ?? parsed.logged_in ?? parsed.authenticated);
      return {
        logged_in: loggedIn,
        status: loggedIn ? "verified" : "not_logged_in",
        account_id: parsed.accountId ?? parsed.account_id ?? parsed.userId ?? parsed.user_id ?? null,
        ...(parsed.email ? { email: parsed.email } : {}),
        ...(!loggedIn ? { instructions } : {}),
      };
    }
  } catch {}

  const loggedIn = /\blogged\s+in\b|\bauthenticated\b/i.test(combined);
  if (!loggedIn) {
    return {
      logged_in: false,
      status: "check_failed",
      instructions,
      error: combined
        ? `Unrecognized status output (ensure binary is Cursor Agent CLI): ${truncateText(combined, 300)}`
        : "Empty status output from cursor-agent status",
    };
  }
  const emailMatch = combined.match(/\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/i);
  return {
    logged_in: true,
    status: "verified",
    ...(emailMatch ? { email: emailMatch[1] } : {}),
    raw_status: truncateText(combined, 400),
  };
}

export async function listCursorModels(cursorBin) {
  if (!cursorBin) return [];
  const res = await runProcess(cursorBin, ["models"], {
    cwd: homedir(),
    env: buildCursorEnv(),
    timeoutSec: PROBE_TIMEOUT_SEC,
  });
  if (res.exitCode !== 0 || res.timedOut) return [];
  const clean = stripAnsi(res.stdout);
  const models = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^available\s+models\b/i.test(line) || /^loading\b/i.test(line)) continue;
    const m = line.match(/^([a-zA-Z0-9][a-zA-Z0-9._:/\[\]=+-]*)\s+-\s+/);
    if (m && !models.includes(m[1])) {
      models.push(m[1]);
    }
  }
  return models;
}

export async function runCursor({ cfg, cwd, prompt, model, effort, mode, timeoutSec, sessionId, hooks = {} }) {
  const cursorBin = resolveCursorBin();
  if (!cursorBin) {
    throw new Error("Cursor Agent CLI (`cursor-agent` / `agent`) is not installed.");
  }
  const args = ["-p", "--output-format", "json", "--workspace", cwd, "--trust"];
  if (model) args.push("--model", model);
  if (sessionId) args.push("--resume", sessionId);
  if (mode === "readonly") {
    args.push("--mode", "plan");
  } else if (mode === "accept-edits") {
    args.push("--force", "--sandbox", "enabled");
  } else {
    args.push("--force");
  }

  const proc = await runProcess(cursorBin, args, {
    cwd,
    env: buildCursorEnv(),
    stdinText: prompt,
    timeoutSec,
    onSpawn: hooks.onSpawn,
    onStdout: hooks.onStdout,
    onStderr: hooks.onStderr,
    signal: hooks.signal,
  });

  const parsed = parseClaudeJsonOutput(proc.stdout);
  const isCursorError =
    Boolean(parsed?.is_error) ||
    parsed?.type === "error" ||
    parsed?.subtype === "error";
  const hasValidResult = Boolean(parsed && typeof parsed.result === "string" && parsed.result.trim());
  const ok = !proc.cancelled && !proc.timedOut && proc.exitCode === 0 && !isCursorError && hasValidResult;

  const payload = {
    ok,
    provider: cfg.provider,
    auth_mode: "oauth",
    model: model || "(cursor-cli-default)",
    effort: null,
    ...(effort
      ? {
          effort_note:
            "Cursor CLI encodes reasoning effort inside the --model slug (e.g. 'claude-opus-4-8[effort=high]' or 'gpt-6.2-sol-high'); standalone effort parameter was ignored.",
        }
      : {}),
    base_url: null,
    cwd,
    session_id: parsed?.session_id || sessionId || null,
    request_id: parsed?.request_id || null,
    exit_code: proc.exitCode,
    timed_out: proc.timed_out ?? proc.timedOut,
    ...(proc.cancelled ? { cancelled: true } : {}),
    duration_ms: parsed?.duration_ms ?? null,
    duration_api_ms: parsed?.duration_api_ms ?? null,
    final_message: truncateText(hasValidResult ? parsed.result.trim() : ""),
    usage: parsed?.usage || null,
  };

  if (!ok) {
    const errParts = [];
    if (isCursorError) {
      const msg = parsed?.result || parsed?.message || parsed?.error;
      if (msg) errParts.push(truncateText(String(msg), 4000));
    }
    if (proc.stderr.trim()) {
      errParts.push(truncateText(proc.stderr.trim(), 4000));
    }
    if (errParts.length === 0) {
      const reason = hasValidResult
        ? `Cursor process failed (exit code ${proc.exitCode}${proc.timedOut ? ", timed out" : ""})`
        : `Unexpected Cursor JSON output (exit code ${proc.exitCode})`;
      const output = proc.stdout.trim();
      errParts.push(output ? `${reason}: ${truncateText(output, 4000)}` : reason);
    }
    payload.errors = errParts;
  }

  return { isError: !ok, text: JSON.stringify(payload, null, 2) };
}
