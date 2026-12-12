import { MAX_MCP_TIMEOUT_SEC, MAX_TIMER_MS, PROBE_TIMEOUT_SEC, truncateText } from "../lib/process.mjs";
import { getEnvFilePath, parseDotEnvFile, pickConfigValue } from "../lib/config.mjs";
import { deleteEnvKeys, mergeEnvWithPath, buildBasePathEnv } from "../lib/capabilities.mjs";

export async function probeAnthropicEndpoint(cfg, { timeoutMs = PROBE_TIMEOUT_SEC * 1000 } = {}) {
  const targetUrl = `${cfg.baseUrl.replace(/\/+$/, "")}/v1/messages`;
  const start = Date.now();
  const headers = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (cfg.authMode === "bearer") {
    headers["authorization"] = `Bearer ${cfg.apiKey}`;
  } else {
    headers["x-api-key"] = cfg.apiKey;
  }

  try {
    const resp = await fetch(targetUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: cfg.defaultModel,
        max_tokens: 16,
        messages: [{ role: "user", content: "Reply with OK" }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const rawText = await resp.text();
    const latencyMs = Date.now() - start;
    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch {}

    const looksLikeAnthropicMessage =
      resp.ok && json && (json.type === "message" || Array.isArray(json.content));

    if (looksLikeAnthropicMessage) {
      return {
        status: "verified",
        ok: true,
        auth_mode: cfg.authMode,
        http_status: resp.status,
        latency_ms: latencyMs,
        endpoint_tested: targetUrl,
        response_model: json.model || cfg.defaultModel,
        checked_at: new Date().toISOString(),
      };
    }

    const errMsg =
      json?.error?.message ||
      json?.message ||
      truncateText(rawText.trim(), 300) ||
      `HTTP ${resp.status}`;

    return {
      status: "failed",
      ok: false,
      auth_mode: cfg.authMode,
      http_status: resp.status,
      latency_ms: latencyMs,
      endpoint_tested: targetUrl,
      error: resp.ok
        ? `Endpoint returned HTTP ${resp.status} but payload is not a valid Anthropic Messages response (check that ${cfg.envPrefix}_BASE_URL points to an Anthropic-compatible endpoint, not OpenAI /v1).`
        : errMsg,
      checked_at: new Date().toISOString(),
    };
  } catch (err) {
    return {
      status: "failed",
      ok: false,
      auth_mode: cfg.authMode,
      http_status: null,
      latency_ms: Date.now() - start,
      endpoint_tested: targetUrl,
      error:
        err.name === "TimeoutError" || err.name === "AbortError"
          ? `Request timed out after ${timeoutMs}ms`
          : err.message,
      checked_at: new Date().toISOString(),
    };
  }
}

export function buildProviderEnv({ authMode, baseUrl, apiKey, model, timeoutSec }) {
  const rawTimeout = pickConfigValue(["API_TIMEOUT_MS"], parseDotEnvFile(getEnvFilePath()));
  const configuredMs = /^\d+$/.test(rawTimeout) ? Number(rawTimeout) : 0;
  const apiTimeoutMs = configuredMs > 0
    ? Math.min(configuredMs, MAX_TIMER_MS)
    : Math.max(MAX_MCP_TIMEOUT_SEC, timeoutSec) * 1000;
  const env = mergeEnvWithPath(process.env, buildBasePathEnv(), {
    NO_COLOR: "1",
    API_TIMEOUT_MS: String(apiTimeoutMs),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  });

  deleteEnvKeys(env, [
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
  ]);

  if (authMode === "oauth") {
    // Native `claude login` OAuth: clear any API key / custom base URL overrides
    // so Claude Code authenticates directly against first-party Anthropic OAuth.
    deleteEnvKeys(env, [
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "CLAUDE_CODE_SUBAGENT_MODEL",
    ]);
    return env;
  }

  env.ANTHROPIC_BASE_URL = baseUrl;
  env.ANTHROPIC_MODEL = model;
  env.ANTHROPIC_DEFAULT_HAIKU_MODEL = model;
  env.ANTHROPIC_DEFAULT_SONNET_MODEL = model;
  env.ANTHROPIC_DEFAULT_OPUS_MODEL = model;
  env.CLAUDE_CODE_SUBAGENT_MODEL = model;
  deleteEnvKeys(env, ["CLAUDE_CODE_OAUTH_TOKEN"]);

  if (authMode === "bearer") {
    // OpenRouter & Bearer-token Anthropic gateways:
    // ANTHROPIC_AUTH_TOKEN sends Authorization: Bearer; ANTHROPIC_API_KEY must be empty string.
    env.ANTHROPIC_AUTH_TOKEN = apiKey;
    env.ANTHROPIC_API_KEY = "";
  } else {
    // Standard Anthropic API / third-party x-api-key endpoints under `claude --bare`:
    env.ANTHROPIC_API_KEY = apiKey;
    deleteEnvKeys(env, ["ANTHROPIC_AUTH_TOKEN"]);
  }

  return env;
}
