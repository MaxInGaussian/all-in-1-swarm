#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio server bridging Antigravity (and /swarm workers) to:
 *   - Anthropic native OAuth (`claude login` -> `claude-oauth`)
 *   - xAI Grok native OAuth (`grok login` -> `grok-oauth`)
 *   - Cursor Agent CLI native OAuth (`cursor-agent login` -> `cursor-oauth`)
 *   - Devin CLI native OAuth (`devin auth login` -> `devin-oauth`)
 *   - Anthropic API (`anthropic`)
 *   - Artificial Analysis Top non-Big-3 providers with native Anthropic endpoints:
 *       xAI (`xai`), Z.ai/Zhipu (`glm`), MiniMax (`minimax`),
 *       DeepSeek (`deepseek`), Moonshot AI (`kimi`), Alibaba Cloud (`qwen`),
 *       Xiaomi MiMo (`mimo`), Tencent Hunyuan 4 (`hy4`)
 *   - OpenRouter (`openrouter`, Bearer auth mode)
 *   - Any custom `<PREFIX>_*` Anthropic-compatible provider auto-discovered from
 *     ~/.config/coding-bridge.env (`_BASE_URL`, `_API_KEY`, `_MODEL`, `_MODEL_EFFORT`,
 *     optional `_AUTH_MODE=api_key|bearer`, `_ROLE`).
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";

const SERVER_INFO = {
  name: "coding-bridge",
  version: "1.6.0",
};

const IS_CLI_MODE = process.argv[2] === "--cli";
const DEFAULT_MCP_TIMEOUT_SEC = 6 * 60 * 60;
const MAX_MCP_TIMEOUT_SEC = 24 * 60 * 60;
const DEFAULT_CLI_TIMEOUT_SEC = 0; // 0 = no timeout in --cli mode
// Node schedules delays above its signed 32-bit timer limit after just 1 ms.
const MAX_TIMER_MS = 2_147_483_647;
const PROBE_TIMEOUT_SEC = 120;
const KILL_GRACE_MS = 30_000;
const TIMEOUT_SCHEMA = {
  type: "number",
  default: DEFAULT_MCP_TIMEOUT_SEC,
  description: `Worker timeout in seconds. MCP defaults to ${DEFAULT_MCP_TIMEOUT_SEC} (also for 0) and clamps positive values to 10–${MAX_MCP_TIMEOUT_SEC}. CLI defaults to 0 (unlimited) and clamps positive values to 10–${Math.floor(MAX_TIMER_MS / 1000)}.`,
};
const MAX_MESSAGE_CHARS = 32000;
const VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const DEFAULT_ENV_FILE = join(homedir(), ".config", "coding-bridge.env");
const LEGACY_ENV_FILE = join(homedir(), ".config", "cn-coding-bridge.env");
const DEFAULT_CACHE_FILE = join(
  process.env.PLUGIN_DATA ||
    join(homedir(), ".gemini", "antigravity", "plugin_data", "coding-bridge"),
  "probe-cache.json"
);

const PROVIDER_ALIASES = {
  claude: "claude-oauth",
  "anthropic-oauth": "claude-oauth",
  "claude-api": "anthropic",
  grok: "xai",
  "grok-build": "grok-oauth",
  "xai-oauth": "grok-oauth",
  cursor: "cursor-oauth",
  "cursor-agent": "cursor-oauth",
  "cursor-cli": "cursor-oauth",
  devin: "devin-oauth",
  "devin-cli": "devin-oauth",
  zai: "glm",
  zhipu: "glm",
  moonshot: "kimi",
  alibaba: "qwen",
  dashscope: "qwen",
  xiaomi: "mimo",
  hunyuan: "hy4",
  tencent: "hy4",
  or: "openrouter",
};

const BUILTIN_PROVIDERS = {
  "claude-oauth": {
    prefix: "CLAUDE_OAUTH",
    label: "Anthropic Claude (Native OAuth via `claude login`)",
    authMode: "oauth",
    defaultBaseUrl: "https://api.anthropic.com",
    defaultModel: "", // Empty = let user's Claude Code default apply (or set CLAUDE_OAUTH_MODEL=opus|sonnet)
    defaultEffort: "",
    defaultRole:
      "Frontier software engineering, architecture, subtle refactors, and high-trust code review via Claude subscription",
    enabledEnvKeys: ["CLAUDE_OAUTH_ENABLED"],
    baseUrlEnvKeys: [],
    apiKeyEnvKeys: [],
    modelEnvKeys: ["CLAUDE_OAUTH_MODEL"],
    effortEnvKeys: ["CLAUDE_OAUTH_MODEL_EFFORT", "CLAUDE_OAUTH_EFFORT"],
    roleEnvKeys: ["CLAUDE_OAUTH_ROLE", "CLAUDE_OAUTH_DESCRIPTION"],
  },
  "grok-oauth": {
    prefix: "GROK_OAUTH",
    label: "xAI Grok (Native OAuth via `grok login`)",
    authMode: "oauth",
    defaultBaseUrl: "",
    defaultModel: "",
    defaultEffort: "",
    defaultRole: "Software engineering, reasoning, and independent review via Grok OAuth",
    enabledEnvKeys: ["GROK_OAUTH_ENABLED"],
    modelEnvKeys: ["GROK_OAUTH_MODEL"],
    effortEnvKeys: ["GROK_OAUTH_MODEL_EFFORT", "GROK_OAUTH_EFFORT"],
    roleEnvKeys: ["GROK_OAUTH_ROLE"],
  },
  "cursor-oauth": {
    prefix: "CURSOR_OAUTH",
    label: "Cursor Agent CLI (Native OAuth via `cursor-agent login`)",
    authMode: "oauth",
    defaultBaseUrl: "",
    defaultModel: "", // Empty = let Cursor CLI default apply (or set CURSOR_OAUTH_MODEL=claude-opus-4-8[effort=high] | gpt-6.2-sol-high)
    defaultEffort: "",
    defaultRole:
      "Multi-model software engineering, refactoring, and cross-model code review via Cursor subscription (`cursor-agent` / `agent`)",
    enabledEnvKeys: ["CURSOR_OAUTH_ENABLED"],
    modelEnvKeys: ["CURSOR_OAUTH_MODEL", "CURSOR_AGENT_MODEL"],
    effortEnvKeys: [], // Cursor CLI encodes effort inside the --model slug
    roleEnvKeys: ["CURSOR_OAUTH_ROLE", "CURSOR_OAUTH_DESCRIPTION"],
  },
  "devin-oauth": {
    prefix: "DEVIN_OAUTH",
    label: "Devin CLI (Native OAuth via `devin auth login`)",
    authMode: "oauth",
    defaultBaseUrl: "",
    defaultModel: "", // Empty = let Devin CLI default apply (or set DEVIN_OAUTH_MODEL=swe-2-1-high | a family from `devin models`)
    defaultEffort: "",
    defaultRole:
      "Agentic software engineering, repo-scale refactors, and independent code review via Devin subscription (`devin` CLI; SWE and frontier model families)",
    enabledEnvKeys: ["DEVIN_OAUTH_ENABLED"],
    modelEnvKeys: ["DEVIN_OAUTH_MODEL"],
    effortEnvKeys: [], // Devin CLI encodes effort inside the --model variant slug (e.g. swe-2-1-high)
    roleEnvKeys: ["DEVIN_OAUTH_ROLE", "DEVIN_OAUTH_DESCRIPTION"],
  },
  anthropic: {
    prefix: "ANTHROPIC",
    label: "Anthropic API (Claude)",
    authMode: "api_key",
    defaultBaseUrl: "https://api.anthropic.com",
    defaultModel: "claude-opus-5-5",
    defaultEffort: "",
    defaultRole:
      "Frontier architecture, complex debugging, and deep code review via pay-as-you-go Anthropic API",
    baseUrlEnvKeys: ["ANTHROPIC_BRIDGE_BASE_URL", "CLAUDE_API_BASE_URL"],
    apiKeyEnvKeys: ["ANTHROPIC_BRIDGE_API_KEY", "CLAUDE_API_KEY", "ANTHROPIC_API_KEY"],
    modelEnvKeys: ["ANTHROPIC_BRIDGE_MODEL", "CLAUDE_API_MODEL", "ANTHROPIC_MODEL"],
    effortEnvKeys: [
      "ANTHROPIC_BRIDGE_MODEL_EFFORT",
      "CLAUDE_API_MODEL_EFFORT",
      "ANTHROPIC_MODEL_EFFORT",
      "ANTHROPIC_EFFORT",
    ],
    roleEnvKeys: ["ANTHROPIC_BRIDGE_ROLE", "ANTHROPIC_ROLE", "ANTHROPIC_DESCRIPTION"],
  },
  xai: {
    prefix: "XAI",
    label: "xAI (Grok)",
    authMode: "api_key",
    defaultBaseUrl: "https://api.x.ai",
    defaultModel: "grok-4.7",
    defaultEffort: "",
    defaultRole:
      "High-intelligence reasoning, systems problem-solving, and independent cross-model verification",
    baseUrlEnvKeys: ["XAI_BASE_URL", "GROK_BASE_URL"],
    apiKeyEnvKeys: ["XAI_API_KEY", "GROK_API_KEY"],
    modelEnvKeys: ["XAI_MODEL", "GROK_MODEL"],
    effortEnvKeys: ["XAI_MODEL_EFFORT", "XAI_EFFORT", "GROK_MODEL_EFFORT"],
    roleEnvKeys: ["XAI_ROLE", "GROK_ROLE", "XAI_DESCRIPTION"],
  },
  glm: {
    prefix: "GLM",
    label: "Z.ai / Zhipu (GLM-5.4)",
    authMode: "api_key",
    defaultBaseUrl: "https://api.z.ai/api/anthropic",
    defaultModel: "glm-5.4",
    defaultEffort: "",
    defaultRole:
      "General feature implementation, frontend/UI/Canvas/game code, multimodal coding",
    baseUrlEnvKeys: ["GLM_BASE_URL", "ZAI_BASE_URL"],
    apiKeyEnvKeys: ["GLM_API_KEY", "ZAI_API_KEY", "ZHIPU_API_KEY"],
    modelEnvKeys: ["GLM_MODEL"],
    effortEnvKeys: ["GLM_MODEL_EFFORT", "GLM_EFFORT"],
    roleEnvKeys: ["GLM_ROLE", "GLM_DESCRIPTION"],
  },
  minimax: {
    prefix: "MINIMAX",
    label: "MiniMax (MiniMax-M4)",
    authMode: "api_key",
    defaultBaseUrl: "https://api.minimax.io/anthropic",
    defaultModel: "MiniMax-M4",
    defaultEffort: "",
    defaultRole:
      "1M-context repo-wide tracing, cross-module refactors, audits, spec/test alignment",
    baseUrlEnvKeys: ["MINIMAX_BASE_URL"],
    apiKeyEnvKeys: ["MINIMAX_API_KEY"],
    modelEnvKeys: ["MINIMAX_MODEL"],
    effortEnvKeys: ["MINIMAX_MODEL_EFFORT", "MINIMAX_EFFORT"],
    roleEnvKeys: ["MINIMAX_ROLE", "MINIMAX_DESCRIPTION"],
  },
  deepseek: {
    prefix: "DEEPSEEK",
    label: "DeepSeek",
    authMode: "api_key",
    defaultBaseUrl: "https://api.deepseek.com/anthropic",
    defaultModel: "deepseek-flash",
    defaultEffort: "",
    defaultRole:
      "High-throughput coding, algorithms, backend services, and high price-performance parallel tracks",
    baseUrlEnvKeys: ["DEEPSEEK_BASE_URL"],
    apiKeyEnvKeys: ["DEEPSEEK_API_KEY"],
    modelEnvKeys: ["DEEPSEEK_MODEL"],
    effortEnvKeys: ["DEEPSEEK_MODEL_EFFORT", "DEEPSEEK_EFFORT"],
    roleEnvKeys: ["DEEPSEEK_ROLE", "DEEPSEEK_DESCRIPTION"],
  },
  kimi: {
    prefix: "KIMI",
    label: "Moonshot AI (Kimi)",
    authMode: "api_key",
    defaultBaseUrl: "https://api.moonshot.ai/anthropic",
    defaultModel: "kimi-k3.1-pro",
    defaultEffort: "",
    defaultRole:
      "1M-context deep technical research, long-horizon agentic coding, and architecture synthesis",
    baseUrlEnvKeys: ["KIMI_BASE_URL", "MOONSHOT_BASE_URL"],
    apiKeyEnvKeys: ["KIMI_API_KEY", "MOONSHOT_API_KEY"],
    modelEnvKeys: ["KIMI_MODEL", "MOONSHOT_MODEL"],
    effortEnvKeys: ["KIMI_MODEL_EFFORT", "KIMI_EFFORT", "MOONSHOT_MODEL_EFFORT"],
    roleEnvKeys: ["KIMI_ROLE", "MOONSHOT_ROLE", "KIMI_DESCRIPTION"],
  },
  qwen: {
    prefix: "QWEN",
    label: "Alibaba Cloud (Qwen)",
    authMode: "api_key",
    defaultBaseUrl: "https://dashscope-intl.aliyuncs.com/apps/anthropic",
    defaultModel: "qwen4-max",
    defaultEffort: "",
    defaultRole:
      "1M-context full-stack coding, multimodal reasoning, and large-scale code migrations",
    baseUrlEnvKeys: ["QWEN_BASE_URL", "DASHSCOPE_BASE_URL"],
    apiKeyEnvKeys: ["QWEN_API_KEY", "DASHSCOPE_API_KEY"],
    modelEnvKeys: ["QWEN_MODEL", "DASHSCOPE_MODEL"],
    effortEnvKeys: ["QWEN_MODEL_EFFORT", "QWEN_EFFORT", "DASHSCOPE_MODEL_EFFORT"],
    roleEnvKeys: ["QWEN_ROLE", "DASHSCOPE_ROLE", "QWEN_DESCRIPTION"],
  },
  mimo: {
    prefix: "MIMO",
    label: "Xiaomi MiMo (mimo-v2.6-pro)",
    authMode: "api_key",
    defaultBaseUrl: "https://api.xiaomimimo.com/anthropic",
    defaultModel: "mimo-v2.6-pro",
    defaultEffort: "",
    defaultRole:
      "1M-context omni-modal reasoning, fast coding implementation, and cost-efficient parallel tracks",
    baseUrlEnvKeys: ["MIMO_BASE_URL", "XIAOMI_MIMO_BASE_URL"],
    apiKeyEnvKeys: ["MIMO_API_KEY", "XIAOMI_MIMO_API_KEY"],
    modelEnvKeys: ["MIMO_MODEL", "XIAOMI_MIMO_MODEL"],
    effortEnvKeys: ["MIMO_MODEL_EFFORT", "MIMO_EFFORT"],
    roleEnvKeys: ["MIMO_ROLE", "MIMO_DESCRIPTION"],
  },
  hy4: {
    prefix: "HY4",
    label: "Tencent Hunyuan 4 (Hy4)",
    authMode: "api_key",
    defaultBaseUrl: "https://tokenhub.tencentmaas.com/plan/anthropic",
    defaultModel: "hy4",
    defaultEffort: "",
    defaultRole:
      "1M-context MoE coding, reasoning, multimodal understanding, and cross-model auditing",
    baseUrlEnvKeys: ["HY4_BASE_URL", "HUNYUAN_BASE_URL"],
    apiKeyEnvKeys: ["HY4_API_KEY", "HUNYUAN_API_KEY"],
    modelEnvKeys: ["HY4_MODEL", "HUNYUAN_MODEL"],
    effortEnvKeys: ["HY4_MODEL_EFFORT", "HY4_EFFORT", "HUNYUAN_MODEL_EFFORT"],
    roleEnvKeys: ["HY4_ROLE", "HUNYUAN_ROLE", "HY4_DESCRIPTION"],
  },
  openrouter: {
    prefix: "OPENROUTER",
    label: "OpenRouter (Multi-Model Anthropic Gateway)",
    authMode: "bearer",
    defaultBaseUrl: "https://openrouter.ai/api",
    defaultModel: "anthropic/claude-sonnet-5.5",
    defaultEffort: "",
    defaultRole:
      "Universal multi-model routing via OpenRouter (supports any OpenRouter model slug over Anthropic Messages API)",
    baseUrlEnvKeys: ["OPENROUTER_BASE_URL"],
    apiKeyEnvKeys: ["OPENROUTER_API_KEY"],
    modelEnvKeys: ["OPENROUTER_MODEL"],
    effortEnvKeys: ["OPENROUTER_MODEL_EFFORT", "OPENROUTER_EFFORT"],
    roleEnvKeys: ["OPENROUTER_ROLE", "OPENROUTER_DESCRIPTION"],
  },
};

// Built-in prefixes, their aliases, and unrelated system env namespaces
const RESERVED_PREFIXES = new Set([
  "CLAUDE_OAUTH",
  "GROK_OAUTH",
  "GROK_BUILD",
  "CURSOR_OAUTH",
  "CURSOR_AGENT",
  "CURSOR",
  "DEVIN_OAUTH",
  "DEVIN",
  "ANTHROPIC",
  "ANTHROPIC_BRIDGE",
  "CLAUDE_API",
  "CLAUDE",
  "XAI",
  "GROK",
  "GLM",
  "ZAI",
  "ZHIPU",
  "MINIMAX",
  "DEEPSEEK",
  "KIMI",
  "MOONSHOT",
  "QWEN",
  "DASHSCOPE",
  "MIMO",
  "XIAOMI_MIMO",
  "HY4",
  "HUNYUAN",
  "OPENROUTER",
  "OPENAI",
  "GEMINI",
  "GOOGLE",
  "CODEX",
  "CODING_BRIDGE",
  "CN_CODING_BRIDGE",
  "ANTIGRAVITY",
  "AGY",
]);

function getEnvFilePath() {
  if (process.env.CODING_BRIDGE_ENV) return process.env.CODING_BRIDGE_ENV;
  if (process.env.CN_CODING_BRIDGE_ENV) return process.env.CN_CODING_BRIDGE_ENV;
  if (existsSync(DEFAULT_ENV_FILE)) return DEFAULT_ENV_FILE;
  if (existsSync(LEGACY_ENV_FILE)) return LEGACY_ENV_FILE;
  return DEFAULT_ENV_FILE;
}

function getCacheFilePath() {
  return (
    process.env.CODING_BRIDGE_CACHE ||
    process.env.CN_CODING_BRIDGE_CACHE ||
    DEFAULT_CACHE_FILE
  );
}

function normalizeProviderSlug(raw) {
  const slug = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/^-+|-+$/g, "");
  return PROVIDER_ALIASES[slug] || slug;
}

function normalizeEffort(raw, provider = "") {
  if (typeof raw !== "string") return "";
  const val = raw.trim().toLowerCase();
  return (provider === "grok-oauth" ? ["none", "minimal", ...VALID_EFFORTS] : VALID_EFFORTS).includes(val) ? val : "";
}

function normalizeAuthMode(raw, fallback = "api_key") {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const val = raw.trim().toLowerCase();
  if (val === "bearer" || val === "auth_token" || val === "token") return "bearer";
  if (val === "oauth") return "oauth";
  if (val === "api_key" || val === "x-api-key" || val === "bare") return "api_key";
  return fallback;
}

function slugToWorkerName(slug) {
  let clean = String(slug || "")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/^-+|-+$/g, "");
  if (!clean || clean === "all" || clean === "coordinator") {
    clean = `custom-${clean || "model"}`;
  }
  if (!/^[a-z0-9]/.test(clean)) {
    clean = `m-${clean}`;
  }
  return `${clean.slice(0, 17).replace(/-+$/, "")}-worker`;
}

function parseDotEnvFile(filePath) {
  const vars = {};
  if (!existsSync(filePath)) return vars;
  try {
    const content = readFileSync(filePath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
      const eqIdx = cleaned.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = cleaned.slice(0, eqIdx).trim();
      let val = cleaned.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      } else {
        val = val.replace(/\s+#.*$/, "").trim();
      }
      if (key) vars[key] = val;
    }
  } catch (err) {
    process.stderr.write(`[coding-bridge] failed to read ${filePath}: ${err.message}\n`);
  }
  return vars;
}

function pickConfigValue(keys, fileVars, { fileOnlyKeys = [] } = {}) {
  for (const k of keys) {
    if (fileVars[k] && fileVars[k].trim()) return fileVars[k].trim();
  }
  for (const k of keys) {
    if (fileOnlyKeys.includes(k)) continue;
    if (process.env[k] && process.env[k].trim()) return process.env[k].trim();
  }
  return "";
}

function discoverAllProviders() {
  const envFile = getEnvFilePath();
  const fileVars = parseDotEnvFile(envFile);
  const providers = new Map();

  // 1. Built-in providers
  for (const [slug, spec] of Object.entries(BUILTIN_PROVIDERS)) {
    const rawEffort = pickConfigValue(spec.effortEnvKeys, fileVars) || spec.defaultEffort;
    const defaultEffort = normalizeEffort(rawEffort, slug);
    const effortWarning =
      rawEffort && !defaultEffort
        ? `Invalid ${spec.prefix}_MODEL_EFFORT="${rawEffort}" (expected one of: ${(slug === "grok-oauth" ? ["none", "minimal", ...VALID_EFFORTS] : VALID_EFFORTS).join(", ")})`
        : null;
    const roleHint = pickConfigValue(spec.roleEnvKeys, fileVars) || spec.defaultRole;

    if (spec.authMode === "oauth") {
      const enabledRaw = pickConfigValue(spec.enabledEnvKeys || [], fileVars).toLowerCase();
      const disabledByConfig = ["false", "0", "no", "off"].includes(enabledRaw);
      const defaultModel = pickConfigValue(spec.modelEnvKeys, fileVars) || spec.defaultModel;

      providers.set(slug, {
        provider: slug,
        envPrefix: spec.prefix,
        label: spec.label,
        authMode: "oauth",
        isCustom: false,
        envFile,
        baseUrl: spec.defaultBaseUrl,
        apiKey: "",
        defaultModel,
        defaultEffort,
        effortWarning,
        roleHint,
        disabledByConfig,
        configured: !disabledByConfig, // Actual OAuth login status is checked on use
        missingFields: [],
        suggestedWorkerName: `${slug}-worker`,
      });
      continue;
    }

    const baseUrl = pickConfigValue(spec.baseUrlEnvKeys, fileVars) || spec.defaultBaseUrl;
    const apiKey = pickConfigValue(spec.apiKeyEnvKeys, fileVars);
    const defaultModel = pickConfigValue(spec.modelEnvKeys, fileVars) || spec.defaultModel;
    const authModeRaw = pickConfigValue([`${spec.prefix}_AUTH_MODE`], fileVars);
    const authMode = normalizeAuthMode(authModeRaw, spec.authMode);

    const missing = [];
    if (!apiKey) missing.push(`${spec.prefix}_API_KEY`);
    if (!baseUrl) missing.push(`${spec.prefix}_BASE_URL`);
    if (!defaultModel) missing.push(`${spec.prefix}_MODEL`);

    providers.set(slug, {
      provider: slug,
      envPrefix: spec.prefix,
      label: spec.label,
      authMode,
      isCustom: false,
      envFile,
      baseUrl,
      apiKey,
      defaultModel,
      defaultEffort,
      effortWarning,
      roleHint,
      disabledByConfig: false,
      configured: missing.length === 0,
      missingFields: missing,
      suggestedWorkerName: slugToWorkerName(slug),
    });
  }

  // 2. Dynamically discovered custom prefixes from env file (and process.env when both BASE_URL + API_KEY exist)
  const customPrefixes = new Set();
  const keyPattern =
    /^([A-Z][A-Z0-9_]*)_(API_KEY|BASE_URL|MODEL_EFFORT|MODEL|EFFORT|AUTH_MODE|ROLE|DESCRIPTION)$/;

  for (const key of Object.keys(fileVars)) {
    const m = key.match(keyPattern);
    if (!m) continue;
    const prefix = m[1];
    if (RESERVED_PREFIXES.has(prefix)) continue;
    customPrefixes.add(prefix);
  }

  for (const key of Object.keys(process.env)) {
    const m = key.match(/^([A-Z][A-Z0-9_]*)_BASE_URL$/);
    if (!m) continue;
    const prefix = m[1];
    if (RESERVED_PREFIXES.has(prefix)) continue;
    if (process.env[`${prefix}_BASE_URL`] && process.env[`${prefix}_API_KEY`]) {
      customPrefixes.add(prefix);
    }
  }

  for (const prefix of [...customPrefixes].sort()) {
    const slug = normalizeProviderSlug(prefix);
    if (!slug || providers.has(slug)) continue;

    const baseUrl = pickConfigValue([`${prefix}_BASE_URL`], fileVars);
    const apiKey = pickConfigValue([`${prefix}_API_KEY`], fileVars);
    const defaultModel = pickConfigValue([`${prefix}_MODEL`], fileVars);
    const rawEffort = pickConfigValue(
      [`${prefix}_MODEL_EFFORT`, `${prefix}_EFFORT`],
      fileVars
    );
    const defaultEffort = normalizeEffort(rawEffort);
    const effortWarning =
      rawEffort && !defaultEffort
        ? `Invalid ${prefix}_MODEL_EFFORT="${rawEffort}" (expected one of: ${VALID_EFFORTS.join(", ")})`
        : null;
    const authMode = normalizeAuthMode(
      pickConfigValue([`${prefix}_AUTH_MODE`], fileVars),
      "api_key"
    );
    const roleHint =
      pickConfigValue([`${prefix}_ROLE`, `${prefix}_DESCRIPTION`], fileVars) ||
      `Custom Anthropic-compatible provider (${defaultModel || prefix})`;

    const missing = [];
    if (!baseUrl) missing.push(`${prefix}_BASE_URL`);
    if (!apiKey) missing.push(`${prefix}_API_KEY`);
    if (!defaultModel) missing.push(`${prefix}_MODEL`);

    providers.set(slug, {
      provider: slug,
      envPrefix: prefix,
      label: `${prefix} (${defaultModel || "unset model"})`,
      authMode,
      isCustom: true,
      envFile,
      baseUrl,
      apiKey,
      defaultModel,
      defaultEffort,
      effortWarning,
      roleHint,
      disabledByConfig: false,
      configured: missing.length === 0,
      missingFields: missing,
      suggestedWorkerName: slugToWorkerName(slug),
    });
  }

  return providers;
}

function resolveProviderConfig(rawProvider) {
  const slug = normalizeProviderSlug(rawProvider);
  const all = discoverAllProviders();
  const cfg = all.get(slug);
  if (!cfg) {
    const available = [...all.keys()].join(", ");
    throw new Error(
      `Unknown provider "${rawProvider}". Available providers: ${available}. To add a custom provider, define <PREFIX>_BASE_URL, <PREFIX>_API_KEY, and <PREFIX>_MODEL in ${getEnvFilePath()}.`
    );
  }
  return cfg;
}

function configFingerprint(cfg) {
  return createHash("sha256")
    .update(`${cfg.authMode}|${cfg.baseUrl}|${cfg.defaultModel}|${cfg.apiKey}`)
    .digest("hex")
    .slice(0, 16);
}

function readProbeCache() {
  const path = getCacheFilePath();
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeProbeCache(cache) {
  const path = getCacheFilePath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(cache, null, 2), { mode: 0o600 });
  } catch (err) {
    process.stderr.write(`[coding-bridge] failed to write probe cache: ${err.message}\n`);
  }
}

async function probeAnthropicEndpoint(cfg, { timeoutMs = PROBE_TIMEOUT_SEC * 1000 } = {}) {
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

async function checkClaudeOAuthStatus(claudeBin) {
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
      logged_in: Boolean(parsed.loggedIn),
      auth_method: parsed.authMethod || null,
      api_provider: parsed.apiProvider || null,
      subscription_type: parsed.subscriptionType || null,
      email: parsed.email || null,
      login_expires_at: parsed.loginExpiresAt || null,
    };
  } catch {
    const raw = res.stdout.trim();
    return {
      logged_in: /logged\s*in|true/i.test(raw),
      raw_status: truncateText(raw, 400),
    };
  }
}

function maskKey(key) {
  if (!key) return "(missing)";
  if (key.length <= 8) return "****";
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

function isExecutableFile(candidate) {
  try {
    accessSync(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return !statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function candidateBinNames(baseName) {
  if (process.platform !== "win32" || /\.(cmd|exe|bat)$/i.test(baseName)) {
    return [baseName];
  }
  return [`${baseName}.cmd`, `${baseName}.exe`, `${baseName}.bat`, baseName];
}

function findExecutableInDirs(names, dirs) {
  const seen = new Set();
  for (const name of names) {
    const fileNames = candidateBinNames(name);
    for (const dir of dirs) {
      if (!dir) continue;
      for (const fileName of fileNames) {
        const candidate = join(dir, fileName);
        if (seen.has(candidate)) continue;
        seen.add(candidate);
        if (isExecutableFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

function resolveClaudeBin() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const dirs = [
    ...(process.platform !== "win32" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
    join(homedir(), ".local", "bin"),
    join(homedir(), ".npm-global", "bin"),
    ...buildBasePathEnv().split(delimiter).filter(Boolean),
  ];
  return findExecutableInDirs(["claude"], dirs) || "claude";
}

function resolveGrokBin() {
  if (process.env.GROK_BIN) return process.env.GROK_BIN;
  const dirs = [
    join(homedir(), ".grok", "bin"),
    join(homedir(), ".local", "bin"),
    ...buildBasePathEnv().split(delimiter).filter(Boolean),
  ];
  return findExecutableInDirs(["grok"], dirs);
}

function resolveCursorBin() {
  if (process.env.CURSOR_BIN) return process.env.CURSOR_BIN;
  if (process.env.CURSOR_AGENT_BIN) return process.env.CURSOR_AGENT_BIN;
  const dirs = [
    join(homedir(), ".local", "bin"),
    join(homedir(), ".cursor", "bin"),
    ...(process.platform === "win32" && process.env.LOCALAPPDATA
      ? [
          join(process.env.LOCALAPPDATA, "cursor-agent"),
          join(process.env.LOCALAPPDATA, "Programs", "cursor-agent"),
        ]
      : []),
    ...buildBasePathEnv().split(delimiter).filter(Boolean),
  ];
  // Prefer `cursor-agent` over the more generic `agent` name across all directories.
  return findExecutableInDirs(["cursor-agent", "agent"], dirs);
}

function resolveDevinBin() {
  if (process.env.DEVIN_BIN) return process.env.DEVIN_BIN;
  const dirs = [
    join(homedir(), ".local", "bin"),
    ...(process.platform === "win32" && process.env.LOCALAPPDATA
      ? [join(process.env.LOCALAPPDATA, "devin"), join(process.env.LOCALAPPDATA, "Programs", "devin")]
      : []),
    ...buildBasePathEnv().split(delimiter).filter(Boolean),
  ];
  return findExecutableInDirs(["devin"], dirs);
}

function deleteEnvKeys(env, keys) {
  if (process.platform !== "win32") {
    for (const key of keys) delete env[key];
    return;
  }
  const targets = new Set(keys.map((k) => k.toLowerCase()));
  for (const key of Object.keys(env)) {
    if (targets.has(key.toLowerCase())) delete env[key];
  }
}

function mergeEnvWithPath(baseEnv, pathValue, extra = {}) {
  const env = { ...baseEnv };
  if (process.platform === "win32") {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path") delete env[key];
    }
  }
  env.PATH = pathValue;
  return { ...env, ...extra };
}

function buildGrokEnv() {
  const env = mergeEnvWithPath(process.env, buildBasePathEnv(), { NO_COLOR: "1" });
  deleteEnvKeys(env, ["XAI_API_KEY", "GROK_API_KEY", "XAI_BASE_URL", "GROK_BASE_URL"]);
  return env;
}

function buildCursorEnv() {
  const env = mergeEnvWithPath(process.env, buildBasePathEnv(), { NO_COLOR: "1" });
  deleteEnvKeys(env, ["CURSOR_API_KEY", "GROK_BUILD_API_KEY"]);
  return env;
}

function buildDevinEnv() {
  const env = mergeEnvWithPath(process.env, buildBasePathEnv(), { NO_COLOR: "1" });
  // Force the subscription OAuth session (`devin auth login`, credentials.toml) instead of
  // any API-key / org-token credentials that may be present in the parent environment.
  deleteEnvKeys(env, [
    "DEVIN_API_KEY",
    "DEVIN_ORG_ID",
    "DEVIN_PERMISSION_MODE",
    "WINDSURF_API_KEY",
    "CODEIUM_API_KEY",
  ]);
  return env;
}

async function checkGrokOAuthStatus(grokBin) {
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
  const loggedIn = !/You are not authenticated\./i.test(res.stdout);
  return { logged_in: loggedIn, status: loggedIn ? "verified" : "not_logged_in",
    ...(!loggedIn ? { instructions } : {}) };
}

function stripAnsi(text) {
  return String(text || "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

async function checkCursorOAuthStatus(cursorBin) {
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

async function listCursorModels(cursorBin) {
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

async function checkDevinOAuthStatus(devinBin) {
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

async function listDevinModels(devinBin) {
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

function buildBasePathEnv() {
  const extraPaths =
    process.platform === "win32"
      ? [
          join(homedir(), ".local", "bin"),
          join(homedir(), ".cursor", "bin"),
          join(homedir(), ".grok", "bin"),
          ...(process.env.APPDATA ? [join(process.env.APPDATA, "npm")] : []),
          ...(process.env.LOCALAPPDATA
            ? [
                join(process.env.LOCALAPPDATA, "cursor-agent"),
                join(process.env.LOCALAPPDATA, "Programs", "cursor-agent"),
              ]
            : []),
        ]
      : [
          "/opt/homebrew/bin",
          "/usr/local/bin",
          join(homedir(), ".local", "bin"),
          join(homedir(), ".cursor", "bin"),
          join(homedir(), ".grok", "bin"),
          join(homedir(), ".npm-global", "bin"),
          "/usr/bin",
          "/bin",
        ];
  const currentPath = process.env.PATH || process.env.Path || "";
  const parts = currentPath ? currentPath.split(delimiter).filter(Boolean) : [];
  const seen = new Set(
    process.platform === "win32" ? parts.map((p) => p.toLowerCase()) : parts
  );
  for (const p of extraPaths) {
    const key = process.platform === "win32" ? p.toLowerCase() : p;
    if (p && !seen.has(key)) {
      seen.add(key);
      parts.push(p);
    }
  }
  return parts.join(delimiter);
}

function buildProviderEnv({ authMode, baseUrl, apiKey, model, timeoutSec }) {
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

function buildBaseClaudeArgs({ authMode, model, effort, ephemeral, resumeSessionId }) {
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

function validateCwd(cwd) {
  if (!cwd || typeof cwd !== "string") {
    throw new Error("`cwd` is required and must be an absolute directory path.");
  }
  if (!isAbsolute(cwd)) {
    throw new Error(`\`cwd\` must be an absolute path, got: ${cwd}`);
  }
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    throw new Error(`\`cwd\` does not exist or is not a directory: ${cwd}`);
  }
  return cwd;
}

function clampTimeoutSec(val, { cliMode = IS_CLI_MODE } = {}) {
  const defaultSec = cliMode ? DEFAULT_CLI_TIMEOUT_SEC : DEFAULT_MCP_TIMEOUT_SEC;
  if (val === undefined || val === null) {
    return defaultSec;
  }
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    return defaultSec;
  }
  if (val === 0) {
    return cliMode ? 0 : DEFAULT_MCP_TIMEOUT_SEC;
  }
  const clampedMin = Math.max(10, Math.floor(val));
  return Math.min(clampedMin, cliMode ? Math.floor(MAX_TIMER_MS / 1000) : MAX_MCP_TIMEOUT_SEC);
}

function truncateText(str, maxChars = MAX_MESSAGE_CHARS) {
  if (!str || str.length <= maxChars) return str || "";
  const half = Math.floor(maxChars / 2) - 40;
  return `${str.slice(0, half)}\n\n...[truncated ${str.length - maxChars} chars]...\n\n${str.slice(-half)}`;
}

function quoteWindowsCmdArg(arg) {
  const s = String(arg);
  if (/[\r\n\0]/.test(s)) {
    throw new Error("Windows .cmd/.bat invocation cannot pass newline or NUL characters in CLI arguments.");
  }
  const escaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

function terminateChildProcess(child, force = false) {
  if (process.platform === "win32" && child.pid) {
    try {
      const killer = spawn(
        "taskkill",
        ["/PID", String(child.pid), "/T", ...(force ? ["/F"] : [])],
        { stdio: "ignore", windowsHide: true }
      );
      killer.unref();
    } catch {}
    return;
  }
  try {
    child.kill(force ? "SIGKILL" : "SIGTERM");
  } catch {}
}

function runProcess(bin, args, { cwd, env, stdinText, timeoutSec }) {
  return new Promise((resolve) => {
    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    let spawnBin = bin;
    let spawnArgs = args;
    const spawnOpts = {
      cwd,
      env: env || mergeEnvWithPath(process.env, buildBasePathEnv(), { NO_COLOR: "1" }),
      stdio: ["pipe", "pipe", "pipe"],
      ...(process.platform === "win32" ? { windowsHide: true } : {}),
    };

    if (isWinBatch) {
      try {
        const cmdLine = `"${[quoteWindowsCmdArg(bin), ...args.map(quoteWindowsCmdArg)].join(" ")}"`;
        spawnBin = process.env.ComSpec || "cmd.exe";
        spawnArgs = ["/d", "/s", "/c", cmdLine];
        spawnOpts.windowsVerbatimArguments = true;
      } catch (err) {
        resolve({
          exitCode: -1,
          stdout: "",
          stderr: `Process spawn error: ${err.message}`,
          timedOut: false,
        });
        return;
      }
    }

    const child = spawn(spawnBin, spawnArgs, spawnOpts);

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killTimer;

    const timer =
      typeof timeoutSec === "number" && timeoutSec > 0
        ? setTimeout(() => {
            timedOut = true;
            terminateChildProcess(child, false);
            killTimer = setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) {
                terminateChildProcess(child, true);
              }
            }, KILL_GRACE_MS).unref();
          }, timeoutSec * 1000)
        : null;

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({
        exitCode: -1,
        stdout,
        stderr: `${stderr}\nProcess spawn error: ${err.message}`.trim(),
        timedOut,
      });
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({
        exitCode: code ?? (signal ? -1 : 0),
        signal: signal || null,
        stdout,
        stderr,
        timedOut,
      });
    });

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(stdinText, "utf8");
    }
    child.stdin.end();
  });
}

function parseClaudeJsonOutput(stdout) {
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

function formatClaudeResult({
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
  const ok = !proc.timedOut && proc.exitCode === 0 && !isClaudeError;
  const finalMessage =
    typeof parsed?.result === "string"
      ? parsed.result.trim()
      : proc.stdout.trim();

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

function appendModePermissionArgs(args, mode, { allowWebSearch = false } = {}) {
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

async function runGrok({ cfg, cwd, prompt, model, effort, mode, timeoutSec, sessionId, allowWebSearch = false }) {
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
  const proc = await runProcess(resolveGrokBin(), args, { cwd, env: buildGrokEnv(), timeoutSec });
  const parsed = parseClaudeJsonOutput(proc.stdout);
  const ok = !proc.timedOut && proc.exitCode === 0 && parsed && parsed.type !== "error" && typeof parsed.text === "string";
  const payload = {
    ok: Boolean(ok), provider: cfg.provider, auth_mode: "oauth", model: model || "(grok-cli-default)",
    effort: effort || null, base_url: null, cwd, session_id: parsed?.sessionId || sessionId || null,
    request_id: parsed?.requestId || null, stop_reason: parsed?.stopReason || null,
    exit_code: proc.exitCode, timed_out: proc.timedOut,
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

async function runCursor({ cfg, cwd, prompt, model, effort, mode, timeoutSec, sessionId }) {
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
  });

  const parsed = parseClaudeJsonOutput(proc.stdout);
  const isCursorError =
    Boolean(parsed?.is_error) ||
    parsed?.type === "error" ||
    parsed?.subtype === "error";
  const hasValidResult = Boolean(parsed && typeof parsed.result === "string");
  const ok = !proc.timedOut && proc.exitCode === 0 && !isCursorError && hasValidResult;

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
    timed_out: proc.timedOut,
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

const devinTmpDirs = new Set();
function cleanupDevinTmpDirs() {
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

async function runDevin({ cfg, cwd, prompt, model, effort, mode, timeoutSec, sessionId, allowWebSearch = false }) {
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
    const ok = !proc.timedOut && proc.exitCode === 0 && !untrusted && finalMessage.length > 0;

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

async function pingEndpoint(baseUrl) {
  const targetUrl = `${baseUrl.replace(/\/+$/, "")}/v1/messages`;
  const start = Date.now();
  try {
    const resp = await fetch(targetUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_SEC * 1000),
    });
    try {
      await resp.body?.cancel();
    } catch {
      // Receiving headers already established reachability.
    }
    return {
      reachable: true,
      http_status: resp.status,
      latency_ms: Date.now() - start,
    };
  } catch (err) {
    return {
      reachable: false,
      error: err.message,
      latency_ms: Date.now() - start,
    };
  }
}

async function handleBridgeStatus(input) {
  const claudeBin = resolveClaudeBin();
  const grokBin = resolveGrokBin();
  const cursorBin = resolveCursorBin();
  const devinBin = resolveDevinBin();
  const devinDisabled = Boolean(discoverAllProviders().get("devin-oauth")?.disabledByConfig);
  const [ver, oauthStatus, grokVer, grokStatus, cursorVer, cursorStatus, devinVer, devinStatus] = await Promise.all([
    runProcess(claudeBin, ["--version"], { cwd: homedir(), timeoutSec: PROBE_TIMEOUT_SEC }),
    checkClaudeOAuthStatus(claudeBin),
    grokBin ? runProcess(grokBin, ["--version"], { cwd: homedir(), env: buildGrokEnv(), timeoutSec: PROBE_TIMEOUT_SEC }) : null,
    checkGrokOAuthStatus(grokBin),
    cursorBin ? runProcess(cursorBin, ["--version"], { cwd: homedir(), env: buildCursorEnv(), timeoutSec: PROBE_TIMEOUT_SEC }) : null,
    checkCursorOAuthStatus(cursorBin),
    devinBin && !devinDisabled
      ? runProcess(devinBin, ["--version"], { cwd: homedir(), env: buildDevinEnv(), timeoutSec: PROBE_TIMEOUT_SEC })
      : null,
    devinDisabled
      ? Promise.resolve({ logged_in: false, status: "disabled" })
      : checkDevinOAuthStatus(devinBin),
  ]);

  const allProviders = discoverAllProviders();
  const doPing = input?.ping === true;
  const verifyNew = input?.verify_new !== false;
  const forceVerify = input?.force_verify === true;
  const cache = readProbeCache();
  let cacheDirty = false;

  const claudeAvailable = ver.exitCode === 0;
  const grokAvailable = grokVer?.exitCode === 0;
  const cursorAvailable = cursorVer?.exitCode === 0;
  const devinAvailable = devinVer?.exitCode === 0;
  const cursorModels =
    cursorAvailable && cursorStatus.logged_in ? await listCursorModels(cursorBin) : [];
  const devinModels =
    devinAvailable && devinStatus.logged_in ? await listDevinModels(devinBin) : [];
  const entries = [...allProviders.values()];
  const results = await Promise.all(
    entries.map(async (cfg) => {
      if (cfg.authMode === "oauth") {
        const isGrok = cfg.provider === "grok-oauth";
        const isCursor = cfg.provider === "cursor-oauth";
        const isDevin = cfg.provider === "devin-oauth";
        const cliAvailable = isGrok
          ? grokAvailable
          : isCursor
            ? cursorAvailable
            : isDevin
              ? devinAvailable
              : claudeAvailable;
        const status = isGrok
          ? grokStatus
          : isCursor
            ? cursorStatus
            : isDevin
              ? devinStatus
              : oauthStatus;
        const isReady = cliAvailable && !cfg.disabledByConfig && Boolean(status.logged_in);
        const checkStatus = cfg.disabledByConfig
          ? "disabled"
          : !cliAvailable
            ? (isGrok ? "grok_cli_missing" : isCursor ? "cursor_cli_missing" : isDevin ? "devin_cli_missing" : "claude_cli_missing")
            : status.logged_in
              ? "verified"
              : (status.status || "not_logged_in");
        const defaultModelFallback = isGrok
          ? "(grok-cli-default)"
          : isCursor
            ? "(cursor-cli-default)"
            : isDevin
              ? "(devin-cli-default)"
              : "(claude-cli-default)";
        return [
          cfg.provider,
          {
            provider: cfg.provider,
            env_prefix: cfg.envPrefix,
            auth_mode: "oauth",
            is_custom: false,
            configured: isReady,
            disabled_by_config: cfg.disabledByConfig,
            base_url: cfg.baseUrl,
            default_model: cfg.defaultModel || defaultModelFallback,
            default_effort: cfg.defaultEffort || null,
            ...(cfg.effortWarning ? { effort_warning: cfg.effortWarning } : {}),
            ...(isCursor && cursorModels.length > 0 ? { available_models: cursorModels } : {}),
            ...(isDevin && devinModels.length > 0 ? { available_models: devinModels } : {}),
            role_hint: cfg.roleHint,
            suggested_worker_name: cfg.suggestedWorkerName,
            oauth_status: status,
            anthropic_check: {
              status: checkStatus,
              ok: isReady,
              auth_mode: "oauth",
            },
          },
        ];
      }

      let ping = null;
      if (doPing && cfg.baseUrl) {
        ping = await pingEndpoint(cfg.baseUrl);
      }

      let anthropicCheck;
      if (!cfg.configured) {
        anthropicCheck = {
          status: "not_configured",
          ok: false,
          missing_fields: cfg.missingFields,
        };
      } else if (!claudeAvailable) {
        anthropicCheck = {
          status: "claude_cli_missing",
          ok: false,
          error: "Claude CLI (`claude`) is required to run Anthropic-compatible providers.",
        };
      } else {
        const fp = configFingerprint(cfg);
        const cachedEntry = cache[cfg.provider];
        if (!forceVerify && cachedEntry && cachedEntry.fingerprint === fp) {
          anthropicCheck = {
            ...cachedEntry.result,
            cached: true,
          };
        } else if (verifyNew || forceVerify) {
          const probe = await probeAnthropicEndpoint(cfg);
          anthropicCheck = { ...probe, cached: false };
          if (probe.ok) {
            cache[cfg.provider] = { fingerprint: fp, result: probe };
            cacheDirty = true;
          }
        } else {
          anthropicCheck = {
            status: "unverified",
            ok: null,
            cached: false,
          };
        }
      }

      return [
        cfg.provider,
        {
          provider: cfg.provider,
          env_prefix: cfg.envPrefix,
          auth_mode: cfg.authMode,
          is_custom: cfg.isCustom,
          configured: cfg.configured,
          missing_fields: cfg.missingFields,
          api_key_preview: maskKey(cfg.apiKey),
          base_url: cfg.baseUrl || null,
          default_model: cfg.defaultModel || null,
          default_effort: cfg.defaultEffort || null,
          ...(cfg.effortWarning ? { effort_warning: cfg.effortWarning } : {}),
          role_hint: cfg.roleHint,
          suggested_worker_name: cfg.suggestedWorkerName,
          anthropic_check: anthropicCheck,
          ...(ping ? { ping } : {}),
        },
      ];
    })
  );

  if (cacheDirty) {
    writeProbeCache(cache);
  }

  const providersObj = Object.fromEntries(results);
  const readyEntries = results.filter(
    ([, p]) => p.configured && p.anthropic_check?.ok === true
  );
  const readyProviders = readyEntries.map(([slug]) => slug);
  const readyWorkerNames = readyEntries.map(([, p]) => p.suggested_worker_name);
  const unverifiedProviders = results
    .filter(([, p]) => p.configured && p.anthropic_check?.ok === null)
    .map(([slug]) => slug);
  const customProviders = results
    .filter(([, p]) => p.is_custom)
    .map(([slug]) => slug);

  return {
    isError: !claudeAvailable && !grokAvailable && !cursorAvailable && !devinAvailable,
    text: JSON.stringify(
      {
        devin_bin: devinAvailable ? devinBin : null,
        devin_version: devinAvailable ? (devinVer.stdout || devinVer.stderr).trim() : null,
        cursor_bin: cursorAvailable ? cursorBin : null,
        cursor_version: cursorAvailable ? (cursorVer.stdout || cursorVer.stderr).trim() : null,
        grok_bin: grokAvailable ? grokBin : null,
        grok_version: grokAvailable ? (grokVer.stdout || grokVer.stderr).trim() : null,
        claude_bin: claudeBin,
        claude_version: (ver.stdout || ver.stderr).trim(),
        env_file: getEnvFilePath(),
        env_file_exists: existsSync(getEnvFilePath()),
        ready_providers: readyProviders,
        ready_worker_names: readyWorkerNames,
        unverified_providers: unverifiedProviders,
        builtin_providers: Object.keys(BUILTIN_PROVIDERS),
        custom_providers_discovered: customProviders,
        providers: providersObj,
      },
      null,
      2
    ),
  };
}

async function assertProviderReady(cfg) {
  if (cfg.authMode === "oauth") {
    if (cfg.disabledByConfig) {
      throw new Error(
        `Provider "${cfg.provider}" is disabled via ${cfg.envPrefix}_ENABLED=false in ${cfg.envFile}.`
      );
    }
    if (cfg.provider === "grok-oauth") {
      const status = await checkGrokOAuthStatus(resolveGrokBin());
      if (!status.logged_in) throw new Error(`Grok OAuth ${status.status}. ${status.instructions}${status.error ? ` ${status.error}` : ""}`);
      return;
    }
    if (cfg.provider === "cursor-oauth") {
      const status = await checkCursorOAuthStatus(resolveCursorBin());
      if (!status.logged_in) throw new Error(`Cursor OAuth ${status.status}. ${status.instructions}${status.error ? ` ${status.error}` : ""}`);
      return;
    }
    if (cfg.provider === "devin-oauth") {
      const status = await checkDevinOAuthStatus(resolveDevinBin());
      if (!status.logged_in) throw new Error(`Devin OAuth ${status.status}. ${status.instructions}${status.error ? ` ${status.error}` : ""}`);
      return;
    }
    const status = await checkClaudeOAuthStatus(resolveClaudeBin());
    if (!status.logged_in) {
      throw new Error(
        `Claude Code is not signed in via OAuth. Run \`claude login\` first, or use \`provider: "anthropic"\` with an API key.`
      );
    }
    return;
  }

  if (!cfg.configured) {
    throw new Error(
      `Provider "${cfg.provider}" (${cfg.envPrefix}) is missing required config fields: ${cfg.missingFields.join(", ")}. Update ${cfg.envFile} (hot-reloaded on next call, no restart needed).`
    );
  }
}

async function handleAgentRun(input) {
  const cfg = resolveProviderConfig(input.provider);
  await assertProviderReady(cfg);

  const cwd = validateCwd(input.cwd);
  if (!input.prompt || typeof input.prompt !== "string" || !input.prompt.trim()) {
    throw new Error("`prompt` is required.");
  }

  const model =
    typeof input.model === "string" && input.model.trim()
      ? input.model.trim()
      : cfg.defaultModel;
  const effort = normalizeEffort(input.effort, cfg.provider) || cfg.defaultEffort || "";
  const mode = ["edit", "readonly", "accept-edits"].includes(input.mode)
    ? input.mode
    : "edit";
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

async function handleAgentReply(input) {
  const cfg = resolveProviderConfig(input.provider);
  await assertProviderReady(cfg);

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
  const mode = ["edit", "readonly", "accept-edits"].includes(input.mode)
    ? input.mode
    : "edit";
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

// Read-only sandboxed CLIs (Grok read-only allowlist, Cursor plan mode) may restrict
// terminal commands, so collect the requested Git changes before starting the reviewer.
async function collectReviewDiff(cwd, target, input, label = "Grok") {
  async function git(args) {
    const result = await runProcess("git", args, { cwd, timeoutSec: 300 });
    if (result.exitCode !== 0 || result.timedOut) {
      throw new Error(`Unable to prepare ${label} review: ${result.stderr.trim() || "git command failed"}`);
    }
    return result.stdout;
  }
  const diffFlags = ["--no-ext-diff", "--no-textconv"];
  let diff;
  if (target === "uncommitted") {
    const status = await git(["status", "--short"]);
    const unstaged = await git(["diff", ...diffFlags, "--"]);
    const staged = await git(["diff", "--cached", ...diffFlags, "--"]);
    diff = `Git status (untracked file contents are not included):\n${status}\nStaged diff:\n${staged}\nUnstaged diff:\n${unstaged}`;
  } else {
    const ref = target === "base" ? input.base_branch : input.commit_sha;
    const sha = (await git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
    diff = target === "base"
      ? await git(["diff", ...diffFlags, `${sha}...HEAD`, "--"])
      : await git(["show", "--format=fuller", ...diffFlags, sha, "--"]);
  }
  // Limit bytes, not characters: the diff is passed as a single argv entry.
  const maxBytes = 80000;
  const bytes = Buffer.from(diff, "utf8");
  if (bytes.length <= maxBytes) return diff;
  const notice = "\n[Git output truncated; narrow the review scope to inspect the omitted changes.]\n";
  const prefix = new TextDecoder().decode(bytes.subarray(0, maxBytes - Buffer.byteLength(notice)), { stream: true });
  return prefix + notice;
}

async function handleAgentReview(input) {
  const cfg = resolveProviderConfig(input.provider);
  await assertProviderReady(cfg);

  const cwd = validateCwd(input.cwd);
  const target = ["uncommitted", "base", "commit"].includes(input.target)
    ? input.target
    : "uncommitted";
  const model =
    typeof input.model === "string" && input.model.trim()
      ? input.model.trim()
      : cfg.defaultModel;
  const effort = normalizeEffort(input.effort, cfg.provider) || cfg.defaultEffort || "";
  const timeoutSec = clampTimeoutSec(input.timeout_seconds);

  let scopeHint =
    "Inspect all uncommitted changes using `git status` and `git diff`.";
  if (target === "base") {
    if (!input.base_branch) {
      throw new Error("`base_branch` is required when `target` is 'base'.");
    }
    scopeHint = `Inspect all changes against base branch \`${input.base_branch}\` using \`git diff ${input.base_branch}...HEAD\`.`;
  } else if (target === "commit") {
    if (!input.commit_sha) {
      throw new Error("`commit_sha` is required when `target` is 'commit'.");
    }
    scopeHint = `Inspect commit \`${input.commit_sha}\` using \`git show ${input.commit_sha}\`.`;
  }

  const reviewPrompt = [
    "You are an independent, rigorous code reviewer running in strict read-only mode. Do NOT modify any files.",
    scopeHint,
    input.prompt && input.prompt.trim()
      ? `\nAdditional review focus:\n${input.prompt.trim()}`
      : "",
    "",
    "Report concrete findings grouped by severity (Critical / Major / Minor) with file paths and line numbers, or explicitly state LGTM if no issues are found.",
  ]
    .filter(Boolean)
    .join("\n");

  if (cfg.provider === "grok-oauth") {
    // Leave room for the capped diff and wrapper under Linux's per-argument limit.
    if (Buffer.byteLength(reviewPrompt, "utf8") > 16000) {
      throw new Error("Grok review instructions exceed 16,000 bytes; shorten the review prompt.");
    }
    const diff = await collectReviewDiff(cwd, target, input, "Grok");
    const prompt = `${reviewPrompt}\n\nTerminal access is disabled. Review the supplied Git output below; do not attempt Git commands.\n\n${diff}`;
    return runGrok({ cfg, cwd, prompt, model, effort, mode: "readonly", timeoutSec });
  }
  if (cfg.provider === "cursor-oauth") {
    const diff = await collectReviewDiff(cwd, target, input, "Cursor");
    const prompt = `${reviewPrompt}\n\nReview the supplied Git output below (running in read-only plan mode; do not modify files).\n\n${diff}`;
    return runCursor({ cfg, cwd, prompt, model, effort, mode: "readonly", timeoutSec });
  }
  if (cfg.provider === "devin-oauth") {
    const diff = await collectReviewDiff(cwd, target, input, "Devin");
    const prompt = `${reviewPrompt}\n\nShell access is disabled in this read-only review. Review the supplied Git output below; do not attempt Git commands or file modifications.\n\n${diff}`;
    return runDevin({ cfg, cwd, prompt, model, effort, mode: "readonly", timeoutSec });
  }

  const args = buildBaseClaudeArgs({
    authMode: cfg.authMode,
    model,
    effort,
    ephemeral: true,
  });
  appendModePermissionArgs(args, "readonly", { allowWebSearch: false });

  const proc = await runProcess(resolveClaudeBin(), args, {
    cwd,
    env: buildProviderEnv({
      authMode: cfg.authMode,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model,
      timeoutSec,
    }),
    stdinText: reviewPrompt,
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

const TOOLS = [
  {
    name: "coding_bridge_status",
    description:
      "Hot-discover all 14 built-in providers (`claude-oauth` via `claude login`, `grok-oauth` via `grok login`, `cursor-oauth` via `cursor-agent login`, `devin-oauth` via `devin auth login`, `anthropic`, `xai`, `glm`, `minimax`, `deepseek`, `kimi`, `qwen`, `mimo`, `hy4`, `openrouter`) plus any custom `<PREFIX>_*` Anthropic-compatible providers from ~/.config/coding-bridge.env. On first sight of any newly configured/changed API provider (when `verify_new` is true, default), runs a fast 16-token Anthropic `/v1/messages` handshake probe and caches verified providers.",
    inputSchema: {
      type: "object",
      properties: {
        verify_new: {
          type: "boolean",
          default: true,
          description:
            "If true (default), run a fast Anthropic `/v1/messages` probe once for any newly configured or changed API provider not yet in cache.",
        },
        force_verify: {
          type: "boolean",
          default: false,
          description:
            "If true, bypass the probe cache and re-verify all configured API providers against their Anthropic `/v1/messages` endpoint.",
        },
        ping: {
          type: "boolean",
          default: false,
          description:
            "If true, also measure raw HTTPS reachability/latency even for unconfigured API providers.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "coding_agent_run",
    description:
      "Run a coding or research task using any ready built-in provider (`'claude-oauth'`, `'grok-oauth'`, `'cursor-oauth'`, `'devin-oauth'`, `'anthropic'`, `'xai'`, `'glm'`, `'minimax'`, `'deepseek'`, `'kimi'`, `'qwen'`, `'mimo'`, `'hy4'`, `'openrouter'`) or any custom `<PREFIX>_*` provider discovered from ~/.config/coding-bridge.env via `grok -p` for Grok OAuth, `cursor-agent -p` for Cursor OAuth, `devin -p` for Devin OAuth, or isolated `claude -p` for other providers. Returns a `session_id` for `coding_agent_reply`.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          description:
            "Target provider slug (built-in: 'claude-oauth', 'grok-oauth', 'cursor-oauth', 'devin-oauth', 'anthropic', 'xai', 'glm', 'minimax', 'deepseek', 'kimi', 'qwen', 'mimo', 'hy4', 'openrouter'; aliases include 'cursor'/'cursor-agent' and 'devin'/'devin-cli'; or any custom prefix defined in ~/.config/coding-bridge.env). Call `coding_bridge_status` to list ready providers.",
        },
        prompt: {
          type: "string",
          description:
            "Clear, self-contained task instructions including owned files, constraints, and verification commands.",
        },
        cwd: {
          type: "string",
          description:
            "Absolute path to the repository or Swarm worker working copy directory.",
        },
        mode: {
          type: "string",
          enum: ["edit", "readonly", "accept-edits"],
          default: "edit",
          description:
            "Execution permission mode: 'edit' (full non-interactive coding + tests), 'readonly' (read/search/git-diff only), or 'accept-edits' (file edits only, no shell).",
        },
        model: {
          type: "string",
          description:
            "Optional model override (defaults to the provider's `<PREFIX>_MODEL`, or the respective CLI default for OAuth providers).",
        },
        effort: {
          type: "string",
          enum: ["none", "minimal", ...VALID_EFFORTS],
          description:
            "Optional reasoning effort override (low, medium, high, xhigh, max; Grok also supports none and minimal; Cursor and Devin encode effort in the model slug and ignore this). Defaults to `<PREFIX>_MODEL_EFFORT` if set in ~/.config/coding-bridge.env.",
        },
        ephemeral: {
          type: "boolean",
          default: false,
          description:
            "If true, do not persist the session (disables `coding_agent_reply`). Unsupported by grok-oauth, cursor-oauth, and devin-oauth. Default false.",
        },
        allow_web_search: {
          type: "boolean",
          default: false,
          description:
            "Keep false (default) so web search stays on Antigravity's native Google Search via Swarm board messages instead of external providers. Set true only if explicitly requested.",
        },
        timeout_seconds: TIMEOUT_SCHEMA,
      },
      required: ["provider", "prompt", "cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "coding_agent_reply",
    description:
      "Continue an existing session returned by `coding_agent_run` on the same provider (built-in or custom) without losing context.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          description: "Same provider slug used in the original `coding_agent_run` call.",
        },
        session_id: {
          type: "string",
          description: "The `session_id` returned by `coding_agent_run`.",
        },
        prompt: {
          type: "string",
          description: "Follow-up instructions or verifier feedback.",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the same workspace directory.",
        },
        mode: {
          type: "string",
          enum: ["edit", "readonly", "accept-edits"],
          default: "edit",
          description: "Execution permission mode (default 'edit').",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        effort: {
          type: "string",
          enum: ["none", "minimal", ...VALID_EFFORTS],
          description:
            "Optional reasoning effort override (low, medium, high, xhigh, max; Grok also supports none and minimal; Cursor and Devin encode effort in the model slug and ignore this). Defaults to `<PREFIX>_MODEL_EFFORT` if set.",
        },
        allow_web_search: {
          type: "boolean",
          default: false,
          description:
            "Keep false (default) so web search stays on Antigravity's native Google Search.",
        },
        timeout_seconds: TIMEOUT_SCHEMA,
      },
      required: ["provider", "session_id", "prompt", "cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "coding_agent_review",
    description:
      "Run an independent read-only code review using any ready built-in or custom provider (ideal for Swarm @verifier cross-model auditing).",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          description:
            "Reviewer provider slug (e.g. 'claude-oauth', 'grok-oauth', 'cursor-oauth', 'devin-oauth', 'anthropic', 'xai', 'glm', 'minimax', 'deepseek', 'kimi', 'qwen', 'mimo', 'hy4', 'openrouter', or any custom provider).",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the Git repository or working copy.",
        },
        target: {
          type: "string",
          enum: ["uncommitted", "base", "commit"],
          default: "uncommitted",
          description: "Diff scope to review.",
        },
        base_branch: {
          type: "string",
          description: "Base branch name (required when target is 'base').",
        },
        commit_sha: {
          type: "string",
          description: "Commit SHA (required when target is 'commit').",
        },
        prompt: {
          type: "string",
          description:
            "Optional custom review instructions (e.g., security, concurrency, or edge cases).",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        effort: {
          type: "string",
          enum: ["none", "minimal", ...VALID_EFFORTS],
          description:
            "Optional reasoning effort override (low, medium, high, xhigh, max; Grok also supports none and minimal; Cursor and Devin encode effort in the model slug and ignore this). Defaults to `<PREFIX>_MODEL_EFFORT` if set.",
        },
        timeout_seconds: TIMEOUT_SCHEMA,
      },
      required: ["provider", "cwd"],
      additionalProperties: false,
    },
  },
];

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

async function dispatchTool(toolName, args) {
  if (toolName === "coding_bridge_status" || toolName === "status") {
    return handleBridgeStatus(args);
  }
  if (toolName === "coding_agent_run" || toolName === "run") {
    return handleAgentRun(args);
  }
  if (toolName === "coding_agent_reply" || toolName === "reply") {
    return handleAgentReply(args);
  }
  if (toolName === "coding_agent_review" || toolName === "review") {
    return handleAgentReview(args);
  }
  return null;
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      const requestedVersion = params?.protocolVersion;
      const protocolVersion =
        typeof requestedVersion === "string" && requestedVersion.startsWith("202")
          ? requestedVersion
          : "2025-03-26";
      sendResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const args = params?.arguments || {};
      const res = await dispatchTool(toolName, args);
      if (!res) {
        sendError(id, -32601, `Unknown tool: ${toolName}`);
        return;
      }

      sendResult(id, {
        content: [{ type: "text", text: res.text }],
        isError: Boolean(res.isError),
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === "tools/call") {
      sendResult(id, {
        content: [{ type: "text", text: `Error: ${err.message}` }],
        isError: true,
      });
    } else {
      sendError(id, -32603, err.message || "Internal error");
    }
  }
}

async function readOptionalStdin(firstByteTimeoutMs = 5_000) {
  return new Promise((resolve) => {
    const chunks = [];
    let gotData = false;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onEnd);
      if (!gotData) process.stdin.pause();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const onData = (chunk) => {
      gotData = true;
      clearTimeout(timer);
      chunks.push(chunk);
    };

    const onEnd = () => finish();

    const timer = setTimeout(() => {
      if (!gotData) finish();
    }, firstByteTimeoutMs);

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onEnd);
    process.stdin.resume();
  });
}

async function runCliMode(cliArgs) {
  const toolName = cliArgs[0];
  if (!toolName || toolName === "--help" || toolName === "-h") {
    process.stdout.write(
      [
        "Usage: coding-bridge <status|run|reply|review> [--args '<json>' | --args-file <path> | stdin JSON]",
        "Also accepts full MCP tool names: coding_bridge_status, coding_agent_run, coding_agent_reply, coding_agent_review.",
      ].join("\n") + "\n"
    );
    process.exit(0);
  }

  let rawJson = "";
  const argsIdx = cliArgs.indexOf("--args");
  const fileIdx = cliArgs.indexOf("--args-file");
  const isOptionalArgsTool = toolName === "coding_bridge_status" || toolName === "status";
  if (argsIdx !== -1 && cliArgs[argsIdx + 1] !== undefined) {
    rawJson = cliArgs[argsIdx + 1];
  } else if (fileIdx !== -1 && cliArgs[fileIdx + 1]) {
    rawJson = readFileSync(cliArgs[fileIdx + 1], "utf8");
  } else if (!process.stdin.isTTY) {
    if (isOptionalArgsTool) {
      rawJson = await readOptionalStdin();
    } else {
      const chunks = [];
      for await (const chunk of process.stdin) {
        chunks.push(chunk);
      }
      rawJson = Buffer.concat(chunks).toString("utf8");
    }
  }

  let parsedArgs = {};
  if (rawJson.trim()) {
    try {
      parsedArgs = JSON.parse(rawJson);
    } catch (err) {
      process.stdout.write(
        JSON.stringify({ ok: false, error: `Invalid JSON arguments: ${err.message}` }, null, 2) + "\n"
      );
      process.exit(1);
    }
  }

  try {
    const res = await dispatchTool(toolName, parsedArgs);
    if (!res) {
      process.stdout.write(
        JSON.stringify({ ok: false, error: `Unknown tool: ${toolName}` }, null, 2) + "\n"
      );
      process.exit(1);
    }
    process.stdout.write(`${res.text}\n`);
    process.exit(res.isError ? 1 : 0);
  } catch (err) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: err.message || String(err) }, null, 2) + "\n"
    );
    process.exit(1);
  }
}

if (process.argv[2] === "--cli") {
  runCliMode(process.argv.slice(3)).catch((err) => {
    process.stdout.write(
      JSON.stringify({ ok: false, error: err.message || String(err) }, null, 2) + "\n"
    );
    process.exit(1);
  });
} else {
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  let inFlight = 0;
  let stdinEnded = false;

  function maybeExit() {
    if (stdinEnded && inFlight === 0) {
      process.exit(0);
    }
  }

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      sendError(null, -32700, `Parse error: ${err.message}`);
      return;
    }
    inFlight++;
    handleRequest(msg)
      .catch((err) => {
        process.stderr.write(`[coding-bridge] unhandled error: ${err.stack || err}\n`);
      })
      .finally(() => {
        inFlight--;
        maybeExit();
      });
  });

  rl.on("close", () => {
    stdinEnded = true;
    maybeExit();
  });
}
