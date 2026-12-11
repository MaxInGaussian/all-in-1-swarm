/**
 * Configuration loader and workspace path guard for all-in-1-swarm Feishu bridge.
 * Zero npm dependencies — Node.js >= 20 built-ins only.
 */

import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export const CLI_TIMEOUT_MS = 120_000;
export const KILL_GRACE_MS = 30_000;
export const DEFAULT_READY_TIMEOUT_MS = 120_000;
export const BRIDGE_VERSION = "0.1.0";

export const DEFAULT_ENV_FILE = join(homedir(), ".config", "feishu-bridge.env");
export const DEFAULT_STATE_DIR = join(
  homedir(),
  ".local",
  "share",
  "all-in-1-swarm",
  "feishu-bridge"
);
// Standalone `agy` CLI stores conversations & brain under ~/.gemini/antigravity-cli by default.
export const DEFAULT_AGY_HOME = join(homedir(), ".gemini", "antigravity-cli");

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{4,128}$/;
const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{4,128}$/;
const DURATION_RE = /^\d+(?:ms|s|m|h)$/;
const VALID_STREAM_MODES = new Set(["skip", "compact", "full"]);
const VALID_BUSY_POLICIES = new Set(["queue", "reject"]);
const VALID_AGY_MODES = new Set(["", "accept-edits", "auto", "plan"]);
const VALID_EFFORTS = new Set(["", "none", "low", "medium", "high", "xhigh", "max"]);

/**
 * Parse a .env file cleanly without mutating process.env.
 */
export function parseEnvContent(raw) {
  const result = {};
  if (typeof raw !== "string") return result;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const stripped = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Z0-9_]+$/i.test(key)) continue;
    let value = stripped.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIdx = value.search(/\s+#/);
      if (commentIdx >= 0) value = value.slice(0, commentIdx).trim();
    }
    result[key] = value;
  }
  return result;
}

export function parseCsvList(value) {
  if (!value || typeof value !== "string") return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseBool(value, defaultValue) {
  if (value === undefined || value === null || value === "") return defaultValue;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return defaultValue;
}

export function parsePositiveInt(
  value,
  defaultValue,
  { min = 1, max = Number.MAX_SAFE_INTEGER } = {}
) {
  if (value === undefined || value === null || value === "") return defaultValue;
  const parsed = Number.parseInt(String(value).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return defaultValue;
  return parsed;
}

export function expandTilde(inputPath, homeDir = homedir()) {
  if (!inputPath || typeof inputPath !== "string") return "";
  if (inputPath === "~") return homeDir;
  if (inputPath.startsWith("~/")) return join(homeDir, inputPath.slice(2));
  return inputPath;
}

export function canonicalizeDirectory(
  inputPath,
  { homeDir = homedir(), baseDir = process.cwd() } = {}
) {
  const expanded = expandTilde(String(inputPath || "").trim(), homeDir);
  if (!expanded) {
    throw new Error("Workspace path must not be empty.");
  }
  const abs = isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
  if (!existsSync(abs)) {
    throw new Error(`Workspace path does not exist: ${expanded}`);
  }
  const real = realpathSync(abs);
  const st = statSync(real);
  if (!st.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${expanded}`);
  }
  return real;
}

/**
 * Verify that `requestedPath` resolves via realpath to a directory inside one of `allowedRoots`.
 * If `allowedRoots` is empty, remote workspace overrides are strictly disabled.
 */
export function resolveAllowedWorkspace(
  requestedPath,
  {
    allowedWorkspaces = [],
    defaultCwd = process.cwd(),
    homeDir = homedir(),
    rootsAlreadyCanonical = false,
  } = {}
) {
  if (!Array.isArray(allowedWorkspaces) || allowedWorkspaces.length === 0) {
    return {
      ok: false,
      error:
        "Remote workspace switching is disabled because FEISHU_ALLOWED_WORKSPACES is not configured.",
    };
  }

  let realTarget;
  try {
    realTarget = canonicalizeDirectory(requestedPath, { homeDir, baseDir: defaultCwd });
  } catch (err) {
    return { ok: false, error: err.message };
  }

  for (const root of allowedWorkspaces) {
    let realRoot;
    if (rootsAlreadyCanonical) {
      realRoot = root;
    } else {
      try {
        realRoot = canonicalizeDirectory(root, { homeDir, baseDir: defaultCwd });
      } catch {
        continue;
      }
    }
    const rel = relative(realRoot, realTarget);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      return { ok: true, path: realTarget, matchedRoot: realRoot };
    }
  }

  return {
    ok: false,
    error: "Requested workspace is outside FEISHU_ALLOWED_WORKSPACES.",
  };
}

/**
 * Revalidate a workspace path right before spawning `agy`, comparing strictly against
 * the startup-canonicalized `config.defaultCwd` and `config.allowedWorkspaces` roots.
 */
export function revalidateWorkspaceForSpawn(targetPath, config) {
  let realTarget;
  try {
    realTarget = canonicalizeDirectory(targetPath, {
      homeDir: config.homeDir,
      baseDir: config.defaultCwd,
    });
  } catch (err) {
    return { ok: false, error: err.message };
  }

  if (realTarget === config.defaultCwd) {
    return { ok: true, path: realTarget };
  }

  if (!config.allowedWorkspaces.length) {
    return {
      ok: false,
      error: "Workspace does not match defaultCwd and FEISHU_ALLOWED_WORKSPACES is not configured.",
    };
  }

  return resolveAllowedWorkspace(realTarget, {
    allowedWorkspaces: config.allowedWorkspaces,
    defaultCwd: config.defaultCwd,
    homeDir: config.homeDir,
    rootsAlreadyCanonical: true,
  });
}

export function loadConfig({
  env = process.env,
  envFile,
  homeDir = homedir(),
  cwd = process.cwd(),
  requireAllowlist = true,
} = {}) {
  const warnings = [];
  const errors = [];

  const resolvedEnvFile = expandTilde(
    envFile || env.FEISHU_BRIDGE_ENV || join(homeDir, ".config", "feishu-bridge.env"),
    homeDir
  );

  let fileEnv = {};
  if (resolvedEnvFile && existsSync(resolvedEnvFile)) {
    try {
      const lst = lstatSync(resolvedEnvFile);
      if (lst.isSymbolicLink()) {
        errors.push(
          `Config file ${resolvedEnvFile} must be a regular file, not a symlink.`
        );
      } else {
        const mode = lst.mode & 0o777;
        if ((mode & 0o077) !== 0) {
          const msg = `Config file ${resolvedEnvFile} has permissive mode 0${mode.toString(8)}; run: chmod 600 ${resolvedEnvFile}`;
          if (requireAllowlist) {
            errors.push(msg);
          } else {
            warnings.push(msg);
          }
        }
        fileEnv = parseEnvContent(readFileSync(resolvedEnvFile, "utf8"));
      }
    } catch (err) {
      errors.push(`Failed to read env file ${resolvedEnvFile}: ${err.message}`);
    }
  }

  const merged = { ...fileEnv };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) merged[k] = v;
  }

  if (parseBool(merged.FEISHU_ALLOW_ALL, false)) {
    errors.push(
      "FEISHU_ALLOW_ALL is not supported for security reasons; configure FEISHU_ALLOWED_OPEN_IDS instead."
    );
  }

  const allowedOpenIds = parseCsvList(merged.FEISHU_ALLOWED_OPEN_IDS);
  const allowedChatIds = parseCsvList(merged.FEISHU_ALLOWED_CHAT_IDS);
  const allowGroups = parseBool(merged.FEISHU_ALLOW_GROUPS, false);
  const botOpenId = (merged.FEISHU_BOT_OPEN_ID || "").trim();

  for (const id of allowedOpenIds) {
    if (!OPEN_ID_RE.test(id)) {
      errors.push(`Invalid open_id in FEISHU_ALLOWED_OPEN_IDS: "${id}" (expected ou_...)`);
    }
  }
  for (const id of allowedChatIds) {
    if (!CHAT_ID_RE.test(id)) {
      errors.push(`Invalid chat_id in FEISHU_ALLOWED_CHAT_IDS: "${id}" (expected oc_...)`);
    }
  }
  if (botOpenId && !OPEN_ID_RE.test(botOpenId)) {
    errors.push(`Invalid FEISHU_BOT_OPEN_ID: "${botOpenId}" (expected ou_...)`);
  }

  if (requireAllowlist && allowedOpenIds.length === 0) {
    errors.push(
      "FEISHU_ALLOWED_OPEN_IDS is required (fail-closed). Add at least one authorized Feishu open_id (ou_...)."
    );
  }
  if (allowGroups && allowedChatIds.length === 0) {
    errors.push(
      "FEISHU_ALLOW_GROUPS=true requires FEISHU_ALLOWED_CHAT_IDS with at least one authorized group chat_id (oc_...)."
    );
  }
  if (allowGroups && !botOpenId) {
    errors.push(
      "FEISHU_ALLOW_GROUPS=true requires FEISHU_BOT_OPEN_ID (ou_...) so group @bot mentions are verified fail-closed."
    );
  }

  let defaultCwd;
  const rawDefaultCwd = (merged.FEISHU_DEFAULT_CWD || "").trim() || cwd;
  try {
    defaultCwd = canonicalizeDirectory(rawDefaultCwd, { homeDir, baseDir: cwd });
  } catch (err) {
    errors.push(`Invalid FEISHU_DEFAULT_CWD: ${err.message}`);
    defaultCwd = existsSync(cwd) ? realpathSync(cwd) : resolve(cwd);
  }

  const rawAllowedWorkspaces = parseCsvList(merged.FEISHU_ALLOWED_WORKSPACES);
  const allowedWorkspaces = [];
  for (const ws of rawAllowedWorkspaces) {
    try {
      allowedWorkspaces.push(canonicalizeDirectory(ws, { homeDir, baseDir: defaultCwd }));
    } catch (err) {
      errors.push(`Invalid entry in FEISHU_ALLOWED_WORKSPACES: ${err.message}`);
    }
  }

  const agyMode = (merged.FEISHU_AGY_MODE || "").trim();
  if (!VALID_AGY_MODES.has(agyMode)) {
    errors.push(
      `Invalid FEISHU_AGY_MODE: "${agyMode}" (expected empty, accept-edits, auto, or plan).`
    );
  }

  const agyEffort = (merged.FEISHU_AGY_EFFORT || "").trim();
  if (!VALID_EFFORTS.has(agyEffort)) {
    errors.push(
      `Invalid FEISHU_AGY_EFFORT: "${agyEffort}" (expected low, medium, high, xhigh, or max).`
    );
  }

  const agyPrintTimeout = (merged.FEISHU_AGY_PRINT_TIMEOUT || "0s").trim();
  if (!DURATION_RE.test(agyPrintTimeout)) {
    errors.push(
      `Invalid FEISHU_AGY_PRINT_TIMEOUT: "${agyPrintTimeout}" (expected duration like 0s, 3600s, or 30m).`
    );
  }

  const streamBriefsRaw = (merged.FEISHU_STREAM_BRIEFS || "compact").trim().toLowerCase();
  const streamBriefs = VALID_STREAM_MODES.has(streamBriefsRaw) ? streamBriefsRaw : "compact";
  if (!VALID_STREAM_MODES.has(streamBriefsRaw)) {
    warnings.push(`Invalid FEISHU_STREAM_BRIEFS="${streamBriefsRaw}"; falling back to "compact".`);
  }

  const groupStreamBriefsRaw = (merged.FEISHU_GROUP_STREAM_BRIEFS || "skip").trim().toLowerCase();
  const groupStreamBriefs = VALID_STREAM_MODES.has(groupStreamBriefsRaw)
    ? groupStreamBriefsRaw
    : "skip";

  const busyPolicyRaw = (merged.FEISHU_BUSY_POLICY || "queue").trim().toLowerCase();
  const busyPolicy = VALID_BUSY_POLICIES.has(busyPolicyRaw) ? busyPolicyRaw : "queue";

  const defaultStateDir = join(homeDir, ".local", "share", "all-in-1-swarm", "feishu-bridge");
  const stateDir = expandTilde(merged.FEISHU_STATE_DIR || defaultStateDir, homeDir);
  const defaultEvolveStateDir = join(
    homeDir,
    ".local",
    "share",
    "all-in-1-swarm",
    "evolve"
  );
  const rawEvolveStateDir = (
    merged.FEISHU_EVOLVE_STATE_DIR ||
    merged.EVOLVE_STATE_DIR ||
    ""
  ).trim();
  const evolveStateDirExplicit = Boolean(rawEvolveStateDir);
  const evolveStateDir = resolve(expandTilde(rawEvolveStateDir || defaultEvolveStateDir, homeDir));
  const defaultAgyHome = join(homeDir, ".gemini", "antigravity-cli");
  const agyHomeExplicit = Boolean((merged.AGY_HOME || "").trim());
  const agyHome = expandTilde(merged.AGY_HOME || defaultAgyHome, homeDir);
  if (agyHomeExplicit && resolve(agyHome) !== resolve(defaultAgyHome)) {
    warnings.push(
      `Custom AGY_HOME="${agyHome}" only redirects bridge discovery/watching; standalone \`agy\` reads $HOME/.gemini/antigravity-cli unless HOME is also isolated.`
    );
  }

  // Precedence for binaries: explicit env/file AGY_BIN|LARK_BIN > install.sh pinned fallback > bare name.
  const larkBin =
    (merged.LARK_BIN || "").trim() ||
    (merged.FEISHU_DEFAULT_LARK_BIN || "").trim() ||
    "lark-cli";
  const agyBin =
    (merged.AGY_BIN || "").trim() ||
    (merged.FEISHU_DEFAULT_AGY_BIN || "").trim() ||
    "agy";

  return {
    envFile: resolvedEnvFile,
    homeDir,
    stateDir,
    evolveStateDir,
    evolveStateDirExplicit,
    agyHome,
    agyHomeExplicit,
    botProfile: (merged.FEISHU_BOT_PROFILE || "default").trim() || "default",
    larkBin,
    agyBin,
    allowedOpenIds,
    allowedChatIds,
    allowGroups,
    botOpenId,
    defaultCwd,
    allowedWorkspaces,
    agyMode,
    agyModel: (merged.FEISHU_AGY_MODEL || "").trim(),
    agyEffort,
    agyPrintTimeout,
    agyDangerouslySkipPermissions: parseBool(
      merged.FEISHU_AGY_DANGEROUSLY_SKIP_PERMISSIONS,
      false
    ),
    autoSwarmPrefix: parseBool(merged.FEISHU_AUTO_SWARM_PREFIX, true),
    replyInThread: parseBool(merged.FEISHU_REPLY_IN_THREAD, true),
    streamBriefs,
    groupStreamBriefs,
    streamSteps: parseBool(merged.FEISHU_STREAM_STEPS, true),
    busyPolicy,
    armedTtlMs: parsePositiveInt(merged.FEISHU_ARMED_TTL_MS, 10 * 60 * 1000, {
      min: 10_000,
      max: 24 * 60 * 60 * 1000,
    }),
    pickerTtlMs: parsePositiveInt(merged.FEISHU_PICKER_TTL_MS, 10 * 60 * 1000, {
      min: 10_000,
      max: 24 * 60 * 60 * 1000,
    }),
    cardPatchIntervalMs: parsePositiveInt(merged.FEISHU_CARD_PATCH_INTERVAL_MS, 1600, {
      min: 500,
      max: 30_000,
    }),
    maxCardBytes: parsePositiveInt(merged.FEISHU_MAX_CARD_BYTES, 24576, {
      min: 4096,
      max: 28672,
    }),
    boardPollIntervalMs: parsePositiveInt(merged.FEISHU_BOARD_POLL_MS, 500, {
      min: 100,
      max: 10_000,
    }),
    evolvePollIntervalMs: parsePositiveInt(merged.FEISHU_EVOLVE_POLL_MS, 1000, {
      min: 200,
      max: 30_000,
    }),
    postTurnWatchMs: parsePositiveInt(merged.FEISHU_POST_TURN_WATCH_MS, 6 * 60 * 60 * 1000, {
      min: 0,
      max: 24 * 60 * 60 * 1000,
    }),
    watchdogIntervalMs: parsePositiveInt(merged.FEISHU_WATCHDOG_MS, 60_000, {
      min: 5_000,
      max: 600_000,
    }),
    readyTimeoutMs: parsePositiveInt(merged.FEISHU_READY_TIMEOUT_MS, DEFAULT_READY_TIMEOUT_MS, {
      min: 2_000,
      max: 15 * 60 * 1000,
    }),
    maxPromptBytes: parsePositiveInt(merged.FEISHU_MAX_PROMPT_BYTES, 64 * 1024, {
      min: 1024,
      max: 128 * 1024,
    }),
    dedupRetentionMs: parsePositiveInt(merged.FEISHU_DEDUP_RETENTION_MS, 48 * 60 * 60 * 1000, {
      min: 60_000,
      max: 14 * 24 * 60 * 60 * 1000,
    }),
    warnings,
    errors,
  };
}
