import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const DEFAULT_ENV_FILE = join(homedir(), ".config", "coding-bridge.env");
export const LEGACY_ENV_FILE = join(homedir(), ".config", "cn-coding-bridge.env");
export const DEFAULT_CACHE_FILE = join(
  process.env.PLUGIN_DATA ||
    join(homedir(), ".gemini", "antigravity", "plugin_data", "coding-bridge"),
  "probe-cache.json"
);

export const PROVIDER_ALIASES = {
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

export const BUILTIN_PROVIDERS = {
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
export const RESERVED_PREFIXES = new Set([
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

export function getEnvFilePath() {
  if (process.env.CODING_BRIDGE_ENV) return process.env.CODING_BRIDGE_ENV;
  if (process.env.CN_CODING_BRIDGE_ENV) return process.env.CN_CODING_BRIDGE_ENV;
  if (existsSync(DEFAULT_ENV_FILE)) return DEFAULT_ENV_FILE;
  if (existsSync(LEGACY_ENV_FILE)) return LEGACY_ENV_FILE;
  return DEFAULT_ENV_FILE;
}

export function getCacheFilePath() {
  return (
    process.env.CODING_BRIDGE_CACHE ||
    process.env.CN_CODING_BRIDGE_CACHE ||
    DEFAULT_CACHE_FILE
  );
}

export function normalizeProviderSlug(raw) {
  const slug = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/^-+|-+$/g, "");
  return PROVIDER_ALIASES[slug] || slug;
}

export function normalizeEffort(raw, provider = "") {
  if (typeof raw !== "string") return "";
  const val = raw.trim().toLowerCase();
  return (provider === "grok-oauth" ? ["none", "minimal", ...VALID_EFFORTS] : VALID_EFFORTS).includes(val) ? val : "";
}

export function normalizeAuthMode(raw, fallback = "api_key") {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const val = raw.trim().toLowerCase();
  if (val === "bearer" || val === "auth_token" || val === "token") return "bearer";
  if (val === "oauth") return "oauth";
  if (val === "api_key" || val === "x-api-key" || val === "bare") return "api_key";
  return fallback;
}

export function slugToWorkerName(slug) {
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

export function parseDotEnvFile(filePath) {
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

export function pickConfigValue(keys, fileVars, { fileOnlyKeys = [] } = {}) {
  for (const k of keys) {
    if (fileVars[k] && fileVars[k].trim()) return fileVars[k].trim();
  }
  for (const k of keys) {
    if (fileOnlyKeys.includes(k)) continue;
    if (process.env[k] && process.env[k].trim()) return process.env[k].trim();
  }
  return "";
}

export function discoverAllProviders() {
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
      disabledByConfig: /^(?:false|no|0|off)$/i.test(pickConfigValue([spec.prefix+"_ENABLED"],fileVars)),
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
      disabledByConfig: /^(?:false|no|0|off)$/i.test(pickConfigValue([prefix+"_ENABLED"],fileVars)),
      configured: missing.length === 0,
      missingFields: missing,
      suggestedWorkerName: slugToWorkerName(slug),
    });
  }

  return providers;
}

export function resolveProviderConfig(rawProvider) {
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
