import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { PROBE_TIMEOUT_SEC, truncateText, runProcess } from "../lib/process.mjs";
import { parseClaudeJsonOutput } from "./claude.mjs";
import { resolveGrokBin, buildGrokEnv } from "../lib/capabilities.mjs";

function deniesLogin(info) {
  return [info,info?.auth,info?.session,info?.account,info?.user].some(record=>{
    if(!record || typeof record!=="object") return false;
    for(const [key,value] of Object.entries(record)) {
      const field=key.toLowerCase().replaceAll("_","");
      if(/^(?:is)?(?:loggedin|signedin|authenticated|authorized)$/.test(field) &&
          value!==true && value!==1 && value!=="true") return true;
      if(field==="auth" && value===false) return true;
      if(["status","authstatus","loginstatus"].includes(field) &&
          /^(?:unauthenticated|unauthorized|not authenticated|not logged in|logged out|signed out|expired)$/i
            .test(String(value).replace(/[_-]/g," "))) return true;
    }
    return false;
  });
}

export async function checkGrokOAuthStatus(grokBin) {
  const instructions = "Run `grok login` or `grok login --device-auth`.";
  if (!grokBin) return { logged_in: false, status: "not_installed", instructions };
  const res = await runProcess(grokBin, ["models"], {
    cwd: homedir(), env: buildGrokEnv(), timeoutSec: PROBE_TIMEOUT_SEC,
  });
  if (res.exitCode === -1 && /Process spawn error/.test(res.stderr)) {
    return { logged_in: false, status: "not_installed", instructions, error: res.stderr.trim() };
  }
  if (res.exitCode !== 0 || res.timedOut) {
    return { logged_in: false, status: "check_failed", instructions,
      error: (res.stderr || res.stdout).trim() || "grok models failed" };
  }
  const loggedIn = Boolean(res.stdout.trim()) && !/not (?:authenticated|logged in)|logged out|please log in/i.test(res.stdout + res.stderr);
  // A model list proves availability only. Accept explicit account fields
  // from structured output, never the model names or a generic login banner.
  let principal={};
  try {
    const info=JSON.parse(res.stdout);
    if(deniesLogin(info)) return {logged_in:false,status:"not_logged_in",instructions};
    principal={
      account_id:info.account_id ?? info.accountId ?? info.account?.id ?? null,
      user_id:info.user_id ?? info.userId ?? info.user?.id ?? null,
      email:info.email ?? info.account?.email ?? info.user?.email ?? null,
    };
  } catch { /* Plain text model listings cannot bind a session. */ }
  return { logged_in: loggedIn, status: loggedIn ? "verified" : "not_logged_in",
    ...(loggedIn ? principal : {}),
    ...(!loggedIn ? { instructions } : {}) };
}

export async function runGrok({ cfg, cwd, prompt, model, effort, mode, timeoutSec, sessionId, allowWebSearch = false, hooks = {} }) {
  const args = ["-p", prompt, "--output-format", "json", "--cwd", cwd];
  if (model) args.push("-m", model);
  if (effort) args.push("--reasoning-effort", effort);
  if (sessionId) args.push("-r", sessionId);
  if (mode === "readonly") {
    args.push("--sandbox", "read-only", "--permission-mode", "plan", "--tools", "read_file,grep,list_dir", "--disable-web-search");
  } else {
    if (mode === "accept-edits") args.push("--permission-mode", "acceptEdits");
    else args.push("--always-approve");
    if (!allowWebSearch) args.push("--disable-web-search");
  }
  const proc = await runProcess(resolveGrokBin(), args, {
    cwd,
    env: buildGrokEnv(),
    timeoutSec,
    onSpawn: hooks.onSpawn,
    onStdout: hooks.onStdout,
    onStderr: hooks.onStderr,
    signal: hooks.signal,
  });
  const parsed = parseClaudeJsonOutput(proc.stdout);
  const ok = !proc.cancelled && !proc.timedOut && proc.exitCode === 0 && parsed && parsed.type !== "error" && typeof parsed.text === "string" && parsed.text.trim().length > 0;
  const payload = {
    ok: Boolean(ok), provider: cfg.provider, auth_mode: "oauth", model: model || "(grok-cli-default)",
    effort: effort || null, base_url: null, cwd, session_id: parsed?.sessionId || sessionId || null,
    request_id: parsed?.requestId || null, stop_reason: parsed?.stopReason || null,
    exit_code: proc.exitCode, timed_out: proc.timedOut,
    ...(proc.cancelled ? { cancelled: true } : {}),
    final_message: truncateText(typeof parsed?.text === "string" ? parsed.text.trim() : ""),
  };
  if (!ok) {
    payload.errors = [parsed?.message, proc.stderr.trim()]
      .filter(Boolean).map((v) => truncateText(String(v), 4000));
    if (payload.errors.length === 0) {
      const reason = typeof parsed?.text === "string"
        ? `Grok process failed (exit code ${proc.exitCode}${proc.timedOut ? ", timed out" : ""})`
        : `Unexpected Grok JSON output (exit code ${proc.exitCode})`;
      const output = proc.stdout.trim();
      payload.errors.push(output ? `${reason}: ${truncateText(output, 4000)}` : reason);
    }
  }
  return { isError: !ok, text: JSON.stringify(payload, null, 2) };
}
