import { validateCwd, clampTimeoutSec, runProcess } from "./process.mjs";
import { normalizeEffort, resolveProviderConfig } from "./config.mjs";
import { buildProviderEnv } from "../providers/anthropic-compatible.mjs";
import { buildBaseClaudeArgs, parseClaudeJsonOutput, formatClaudeResult, appendModePermissionArgs } from "../providers/claude.mjs";
import { resolveClaudeBin } from "./capabilities.mjs";
import { runGrok } from "../providers/grok.mjs";
import { runCursor } from "../providers/cursor.mjs";
import { runDevin } from "../providers/devin.mjs";
import { assertProviderReady } from "./diagnostics.mjs";

export function normalizeMode(mode = "readonly") {
  if (mode === "read-only") return "readonly";
  if (!["edit", "readonly", "accept-edits"].includes(mode)) throw new Error("INVALID_MODE");
  return mode;
}

export async function handleAgentRun(input,verifiedConfig) {
  const mode = normalizeMode(input.mode);
  const cfg = verifiedConfig ?? resolveProviderConfig(input.provider);
  if(!verifiedConfig) await assertProviderReady(cfg);

  const cwd = validateCwd(input.cwd);
  if (!input.prompt || typeof input.prompt !== "string" || !input.prompt.trim()) {
    throw new Error("`prompt` is required.");
  }

  const model =
    typeof input.model === "string" && input.model.trim()
      ? input.model.trim()
      : cfg.defaultModel;
  const effort = normalizeEffort(input.effort, cfg.provider) || cfg.defaultEffort || "";

  const ephemeral = input.ephemeral === true;
  const timeoutSec = clampTimeoutSec(input.timeout_seconds);

  if (cfg.provider === "grok-oauth") {
    if (ephemeral) throw new Error("Grok CLI does not support ephemeral sessions; omit ephemeral or use another provider.");
    return runGrok({ cfg, cwd, prompt: input.prompt, model, effort, mode, timeoutSec, allowWebSearch: input.allow_web_search === true });
  }
  if (cfg.provider === "cursor-oauth") {
    if (ephemeral) throw new Error("Cursor CLI does not support ephemeral sessions; omit ephemeral or use another provider.");
    return runCursor({ cfg, cwd, prompt: input.prompt, model, effort, mode, timeoutSec });
  }
  if (cfg.provider === "devin-oauth") {
    if (ephemeral) throw new Error("Devin CLI does not support ephemeral sessions; omit ephemeral or use another provider.");
    return runDevin({ cfg, cwd, prompt: input.prompt, model, effort, mode, timeoutSec, allowWebSearch: input.allow_web_search === true });
  }

  const args = buildBaseClaudeArgs({
    authMode: cfg.authMode,
    model,
    effort,
    ephemeral,
  });
  appendModePermissionArgs(args, mode, {
    allowWebSearch: input.allow_web_search === true,
  });

  const proc = await runProcess(resolveClaudeBin(), args, {
    cwd,
    env: buildProviderEnv({
      authMode: cfg.authMode,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model,
      timeoutSec,
    }),
    stdinText: input.prompt,
    timeoutSec,
  });

  const parsed = parseClaudeJsonOutput(proc.stdout);
  return formatClaudeResult({
    proc,
    parsed,
    provider: cfg.provider,
    authMode: cfg.authMode,
    model,
    effort,
    baseUrl: cfg.baseUrl,
    cwd,
  });
}

export async function handleAgentReply(input,verifiedConfig) {
  const mode = normalizeMode(input.mode ?? "readonly");
  const cfg = verifiedConfig ?? resolveProviderConfig(input.provider);
  if(!verifiedConfig) await assertProviderReady(cfg);

  const cwd = validateCwd(input.cwd);
  if (
    !input.session_id ||
    typeof input.session_id !== "string" ||
    !input.session_id.trim()
  ) {
    throw new Error("`session_id` is required.");
  }
  if (!input.prompt || typeof input.prompt !== "string" || !input.prompt.trim()) {
    throw new Error("`prompt` is required.");
  }

  const model =
    typeof input.model === "string" && input.model.trim()
      ? input.model.trim()
      : cfg.defaultModel;
  const effort = normalizeEffort(input.effort, cfg.provider) || cfg.defaultEffort || "";

  const timeoutSec = clampTimeoutSec(input.timeout_seconds);
  const sessionId = input.session_id.trim();

  if (cfg.provider === "grok-oauth") {
    return runGrok({ cfg, cwd, prompt: input.prompt, model, effort, mode, timeoutSec, sessionId, allowWebSearch: input.allow_web_search === true });
  }
  if (cfg.provider === "cursor-oauth") {
    return runCursor({ cfg, cwd, prompt: input.prompt, model, effort, mode, timeoutSec, sessionId });
  }
  if (cfg.provider === "devin-oauth") {
    return runDevin({ cfg, cwd, prompt: input.prompt, model, effort, mode, timeoutSec, sessionId, allowWebSearch: input.allow_web_search === true });
  }

  const args = buildBaseClaudeArgs({
    authMode: cfg.authMode,
    model,
    effort,
    ephemeral: false,
    resumeSessionId: sessionId,
  });
  appendModePermissionArgs(args, mode, {
    allowWebSearch: input.allow_web_search === true,
  });

  const proc = await runProcess(resolveClaudeBin(), args, {
    cwd,
    env: buildProviderEnv({
      authMode: cfg.authMode,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model,
      timeoutSec,
    }),
    stdinText: input.prompt,
    timeoutSec,
  });

  const parsed = parseClaudeJsonOutput(proc.stdout);
  return formatClaudeResult({
    proc,
    parsed,
    provider: cfg.provider,
    authMode: cfg.authMode,
    model,
    effort,
    baseUrl: cfg.baseUrl,
    cwd,
    fallbackSessionId: sessionId,
  });
}
