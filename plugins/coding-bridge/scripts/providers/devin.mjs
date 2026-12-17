import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PROBE_TIMEOUT_SEC, truncateText, runProcess } from "../lib/process.mjs";
import { getEnvFilePath, parseDotEnvFile, pickConfigValue } from "../lib/config.mjs";
import { resolveDevinBin, buildDevinEnv, stripAnsi } from "../lib/capabilities.mjs";

export async function checkDevinOAuthStatus(devinBin) {
  const instructions = "Run `devin auth login` (or start `devin` interactively once to sign in).";
  if (!devinBin) return { logged_in: false, status: "not_installed", instructions };
  const res = await runProcess(devinBin, ["auth", "status"], {
    cwd: homedir(),
    env: buildDevinEnv(),
    timeoutSec: PROBE_TIMEOUT_SEC,
  });
  if (res.exitCode === -1 && /Process spawn error/.test(res.stderr)) {
    return { logged_in: false, status: "not_installed", instructions, error: res.stderr.trim() };
  }
  const combined = stripAnsi(`${res.stdout}\n${res.stderr}`).trim();
  const explicitlyLoggedOut =
    /\bnot\s+(?:logged|signed)\s+in\b|\bnot\s+authenticated\b|\blogged\s+out\b|\bno\s+credentials\b|\bplease\s+(?:log|sign)\s*in\b/i.test(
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
      error: combined || "devin auth status failed",
    };
  }
  if (!/^\s*Logged in\b/im.test(combined)) {
    return {
      logged_in: false,
      status: "check_failed",
      instructions,
      error: combined
        ? `Unrecognized status output (ensure binary is the Devin CLI): ${truncateText(combined, 300)}`
        : "Empty status output from devin auth status",
    };
  }
  const field = (label) => {
    const m = combined.match(new RegExp(`^\\s*${label}:\\s*(.+?)\\s*$`, "im"));
    return m ? m[1] : null;
  };
  const email = field("Email");
  const tier = field("Tier");
  const plan = field("Plan");
  return {
    logged_in: true,
    status: "verified",
    ...(email ? { email } : {}),
    ...(tier ? { tier } : {}),
    ...(plan ? { plan } : {}),
  };
}

export async function listDevinModels(devinBin) {
  if (!devinBin) return [];
  const res = await runProcess(devinBin, ["models"], {
    cwd: homedir(),
    env: buildDevinEnv(),
    timeoutSec: PROBE_TIMEOUT_SEC,
  });
  if (res.exitCode !== 0 || res.timedOut) return [];
  const families = [];
  for (const rawLine of stripAnsi(res.stdout).split(/\r?\n/)) {
    // Family headers are unindented: "SWE-2.1 (swe-2.1)"; variant rows are indented.
    const m = rawLine.match(/^\S.*?\s+\(([a-z0-9][a-z0-9._-]*)\)\s*$/i);
    if (m && !families.includes(m[1])) families.push(m[1]);
  }
  return families;
}

export const devinTmpDirs = new Set();
export function cleanupDevinTmpDirs() {
  for (const dir of devinTmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
  devinTmpDirs.clear();
}
process.on("exit", cleanupDevinTmpDirs);
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(sig, () => {
    cleanupDevinTmpDirs();
    process.exit(code);
  });
}

export async function runDevin({ cfg, cwd, prompt, model, effort, mode, timeoutSec, sessionId, allowWebSearch = false, hooks = {} }) {
  const devinBin = resolveDevinBin();
  if (!devinBin) {
    throw new Error("Devin CLI (`devin`) is not installed.");
  }

  // The Devin CLI has no --disable-web-search switch, so non-readonly runs get an explicit
  // instruction (readonly runs already reject web/shell tool calls in non-interactive mode).
  const finalPrompt =
    mode !== "readonly" && !allowWebSearch
      ? `Constraint: do not use web search or web fetch tools; work only from the local repository.\n\n${prompt}`
      : prompt;

  const tmpDir = mkdtempSync(join(tmpdir(), "coding-bridge-devin-"));
  devinTmpDirs.add(tmpDir);
  const promptFile = join(tmpDir, "prompt.txt");
  const exportFile = join(tmpDir, "session.json");
  try {
    // --prompt-file keeps large review diffs out of argv (no E2BIG / process-list leakage).
    writeFileSync(promptFile, finalPrompt, { encoding: "utf8", mode: 0o600 });
    const permissionMode =
      mode === "readonly" ? "normal" : mode === "accept-edits" ? "accept-edits" : "dangerous";
    const args = ["-p", "--prompt-file", promptFile, "--permission-mode", permissionMode, "--export", exportFile];
    if (model) args.push("--model", model);
    if (sessionId) args.push("--resume", sessionId);
    // Opt-in only: the Devin CLI refuses unattended runs in directories you have not trusted.
    // Leave this unset to keep the CLI's workspace-trust protection; set
    // DEVIN_OAUTH_RESPECT_WORKSPACE_TRUST=false in coding-bridge.env to accept the risk for
    // ephemeral worktrees (this is Devin's documented CI switch).
    const trustRaw = pickConfigValue(
      ["DEVIN_OAUTH_RESPECT_WORKSPACE_TRUST"],
      parseDotEnvFile(getEnvFilePath())
    ).toLowerCase();
    if (["false", "0", "no", "off"].includes(trustRaw)) {
      args.push("--respect-workspace-trust", "false");
    }

    const proc = await runProcess(devinBin, args, {
      cwd,
      env: buildDevinEnv(),
      timeoutSec,
      onSpawn: hooks.onSpawn,
      onStdout: hooks.onStdout,
      onStderr: hooks.onStderr,
      signal: hooks.signal,
    });

    let exported = null;
    try {
      if (existsSync(exportFile)) exported = JSON.parse(readFileSync(exportFile, "utf8"));
    } catch {}

    const finalMessage = proc.stdout.trim();
    const stderrText = stripAnsi(proc.stderr)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^Conversation exported:/i.test(l));
    const untrusted = proc.exitCode !== 0 && /untrusted workspace/i.test(`${proc.stdout}\n${proc.stderr}`);
    const ok = !proc.cancelled && !proc.timedOut && proc.exitCode === 0 && !untrusted && finalMessage.length > 0;

    const metrics = exported?.final_metrics || null;
    const payload = {
      ok,
      provider: cfg.provider,
      auth_mode: "oauth",
      model: model || exported?.agent?.model_name || "(devin-cli-default)",
      effort: null,
      ...(effort
        ? {
            effort_note:
              "Devin CLI encodes reasoning effort inside the --model variant slug (e.g. 'swe-2-1-high'; list with `devin models`); standalone effort parameter was ignored.",
          }
        : {}),
      base_url: null,
      cwd,
      session_id: exported?.session_id || sessionId || null,
      request_id: null,
      exit_code: proc.exitCode,
      timed_out: proc.timedOut,
      ...(proc.cancelled ? { cancelled: true } : {}),
      final_message: truncateText(finalMessage),
      usage: metrics
        ? {
            prompt_tokens: metrics.total_prompt_tokens ?? null,
            completion_tokens: metrics.total_completion_tokens ?? null,
            cached_tokens: metrics.total_cached_tokens ?? null,
            steps: metrics.total_steps ?? null,
          }
        : null,
    };
    const warnings = ok ? stderrText.map((l) => truncateText(l, 1000)).slice(0, 10) : [];
    if (ok && !exported?.session_id && !sessionId) {
      warnings.push(
        "Devin did not export a session id for this run; coding_agent_reply cannot resume it (start a new run instead)."
      );
    }
    if (warnings.length > 0) payload.warnings = warnings;

    if (!ok) {
      const errParts = [];
      if (untrusted) {
        errParts.push(
          `Devin CLI refused to run unattended in an untrusted workspace (${cwd}). Run \`devin\` interactively in that directory once to trust it, or explicitly opt in with DEVIN_OAUTH_RESPECT_WORKSPACE_TRUST=false in ${getEnvFilePath()} (accepts the CLI's workspace-trust risk).`
        );
      } else {
        if (stderrText.length > 0) errParts.push(truncateText(stderrText.join("\n"), 4000));
        if (errParts.length === 0) {
          const reason = `Devin process failed (exit code ${proc.exitCode}${proc.timedOut ? ", timed out" : ""})`;
          errParts.push(finalMessage ? `${reason}: ${truncateText(finalMessage, 4000)}` : `${reason}: empty output`);
        }
      }
      payload.errors = errParts;
    }

    return { isError: !ok, text: JSON.stringify(payload, null, 2) };
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
    devinTmpDirs.delete(tmpDir);
  }
}
