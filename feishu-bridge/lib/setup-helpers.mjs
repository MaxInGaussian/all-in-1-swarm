/**
 * Pure helper utilities and CLI subcommands for `setup_feishu.sh`.
 * Zero npm dependencies — Node.js >= 20 built-ins only.
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnvContent } from "./config.mjs";

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]+$/;
const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]+$/;

export const HEADLESS_MCP_ALLOW_RULES = Object.freeze([
  "mcp(codex-bridge_codex/*)",
  "mcp(coding-bridge_models/*)",
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeJsonParse(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Some CLIs print notices before/after JSON; try extracting the outermost object.
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function isValidOpenId(value) {
  return OPEN_ID_RE.test(String(value || "").trim());
}

export function isValidChatId(value) {
  return CHAT_ID_RE.test(String(value || "").trim());
}

/**
 * Combines `lark-cli whoami` and `lark-cli auth status` JSON into a normalized state.
 */
export function parseLarkAuthState(whoamiRaw, authStatusRaw) {
  const whoami = typeof whoamiRaw === "string" ? safeJsonParse(whoamiRaw) : whoamiRaw;
  const auth = typeof authStatusRaw === "string" ? safeJsonParse(authStatusRaw) : authStatusRaw;

  const appId = String(auth?.appId || whoami?.appId || auth?.app_id || whoami?.app_id || "").trim();
  const brand = String(auth?.brand || whoami?.brand || "feishu").trim();
  const whoamiIdentity = String(whoami?.identity || auth?.identity || "").trim();

  const botInfo = auth?.identities?.bot;
  const userInfo = auth?.identities?.user;

  const botReady = Boolean(
    botInfo?.available === true ||
      botInfo?.status === "ready" ||
      (whoamiIdentity === "bot" && (whoami?.available === true || whoami?.tokenStatus === "ready"))
  );

  const userReady = Boolean(
    userInfo?.available === true ||
      userInfo?.status === "ready" ||
      (whoamiIdentity === "user" && (whoami?.available === true || whoami?.tokenStatus === "ready"))
  );

  return {
    hasApp: Boolean(appId),
    appId,
    brand,
    whoamiIdentity,
    botReady,
    userReady,
  };
}

/**
 * Extracts user open_id and display info from `lark-cli contact +get-user --as user`.
 */
export function extractUserOpenId(contactRaw) {
  const payload = typeof contactRaw === "string" ? safeJsonParse(contactRaw) : contactRaw;
  if (!payload || typeof payload !== "object") {
    return { ok: false, openId: "", name: "", email: "" };
  }

  const candidates = [
    payload?.data?.user,
    payload?.data?.user_info,
    payload?.data,
    payload?.user,
    payload,
  ].filter((obj) => obj && typeof obj === "object");

  for (const obj of candidates) {
    const openId = String(obj.open_id || obj.openId || "").trim();
    if (isValidOpenId(openId)) {
      const name = String(obj.name || obj.en_name || obj.nickname || "").trim();
      const email = String(obj.email || obj.enterprise_email || "").trim();
      return { ok: true, openId, name, email };
    }
  }

  return { ok: false, openId: "", name: "", email: "" };
}

/**
 * Extracts bot open_id and app_name from `lark-cli api GET /open-apis/bot/v3/info --as bot`.
 */
export function extractBotInfo(botInfoRaw) {
  const payload = typeof botInfoRaw === "string" ? safeJsonParse(botInfoRaw) : botInfoRaw;
  if (!payload || typeof payload !== "object") {
    return { ok: false, botOpenId: "", appName: "" };
  }

  const candidates = [payload?.data?.bot, payload?.data, payload?.bot, payload].filter(
    (obj) => obj && typeof obj === "object"
  );

  for (const obj of candidates) {
    const botOpenId = String(obj.open_id || obj.openId || "").trim();
    const appName = String(obj.app_name || obj.appName || obj.name || "").trim();
    if (isValidOpenId(botOpenId) || appName) {
      return {
        ok: isValidOpenId(botOpenId),
        botOpenId: isValidOpenId(botOpenId) ? botOpenId : "",
        appName,
      };
    }
  }

  return { ok: false, botOpenId: "", appName: "" };
}

/**
 * Extracts visible chats from `lark-cli im +chat-list --as bot`.
 */
export function extractChatList(chatListRaw) {
  const payload = typeof chatListRaw === "string" ? safeJsonParse(chatListRaw) : chatListRaw;
  if (!payload || typeof payload !== "object") return [];

  const lists = [
    payload?.data?.items,
    payload?.data?.chats,
    payload?.items,
    payload?.chats,
  ];
  const rawItems = lists.find((l) => Array.isArray(l)) || [];
  const seen = new Set();
  const chats = [];
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const chatId = String(item.chat_id || item.chatId || "").trim();
    if (!isValidChatId(chatId) || seen.has(chatId)) continue;
    seen.add(chatId);
    const name = String(item.name || item.chat_name || "(unnamed chat)").trim();
    chats.push({ chatId, name });
  }
  return chats;
}

/**
 * Formats a `.env` value safely, quoting when whitespace, `#`, or quotes are present.
 */
export function formatEnvValue(value) {
  const str = String(value ?? "");
  if (/[\r\n\0]/.test(str)) {
    throw new Error("Environment values must not contain newlines or NUL bytes.");
  }
  if (str === "") return "";
  if (/[\s#"'`\\$]/.test(str)) {
    const escaped = str.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return str;
}

/**
 * Merges updated key-value pairs into an existing `.env` file (or template),
 * updating existing active or commented lines in place and preserving custom keys.
 * A value of `""` clears/comments out optional keys cleanly.
 */
export function mergeEnvContent(existingText, updates) {
  const entries = Object.entries(updates || {});
  const remaining = new Map(entries);
  const lines = String(existingText || "").split(/\r?\n/);

  // Pass 1: replace active assignments first.
  const activeKeyLine = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && remaining.has(m[1])) {
      activeKeyLine.set(m[1], i);
    }
  }

  for (const [key, idx] of activeKeyLine.entries()) {
    const val = remaining.get(key);
    remaining.delete(key);
    if (val === "" || val === null || val === undefined) {
      lines[idx] = `# ${key}=`;
    } else {
      lines[idx] = `${key}=${formatEnvValue(val)}`;
    }
  }

  // Pass 2: uncomment template lines (`# KEY=...`) for keys not already active.
  for (let i = 0; i < lines.length && remaining.size > 0; i += 1) {
    const m = lines[i].match(/^\s*#\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && remaining.has(m[1])) {
      const key = m[1];
      const val = remaining.get(key);
      remaining.delete(key);
      if (val === "" || val === null || val === undefined) {
        lines[i] = `# ${key}=`;
      } else {
        lines[i] = `${key}=${formatEnvValue(val)}`;
      }
    }
  }

  // Pass 3: append any remaining non-empty keys at the bottom.
  const extras = [];
  for (const [key, val] of remaining.entries()) {
    if (val === "" || val === null || val === undefined) continue;
    extras.push(`${key}=${formatEnvValue(val)}`);
  }

  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (extras.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(...extras);
  }
  return lines.join("\n") + "\n";
}

/**
 * Reads an existing `.env` file safely (rejecting symlinks).
 */
export function readExistingEnvFile(envPath) {
  const resolved = resolve(envPath);
  if (!existsSync(resolved)) return {};
  const st = lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to read symlinked config file: ${resolved}`);
  }
  if (!st.isFile()) {
    throw new Error(`Expected regular file at ${resolved}`);
  }
  return parseEnvContent(readFileSync(resolved, "utf8"));
}

/**
 * Atomically writes the merged `.env` file with `0700` parent dir and `0600` file permissions.
 * Refuses symlinks so secrets/config cannot be redirected.
 */
export function writeEnvFileAtomic(envPath, updates, { templatePath = "" } = {}) {
  const resolved = resolve(envPath);
  const parentDir = dirname(resolved);

  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  } else if (lstatSync(parentDir).isSymbolicLink()) {
    throw new Error(`Refusing to write inside symlinked directory: ${parentDir}`);
  }

  let baseContent = "";
  if (existsSync(resolved)) {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked config file: ${resolved}`);
    }
    if (!st.isFile()) {
      throw new Error(`Expected regular file at ${resolved}`);
    }
    baseContent = readFileSync(resolved, "utf8");
  } else if (templatePath && existsSync(templatePath)) {
    baseContent = readFileSync(templatePath, "utf8");
  }

  const nextContent = mergeEnvContent(baseContent, updates);
  const tmpPath = `${resolved}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;

  let fd = -1;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeSync(fd, nextContent, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, resolved);
    chmodSync(resolved, 0o600);
  } catch (err) {
    if (fd !== -1) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }

  return resolved;
}

/**
 * Merges the headless `agy` CLI permission policy (Plan 1) into an existing
 * `~/.gemini/antigravity-cli/settings.json` object while preserving all other
 * user settings and existing `permissions.allow` / `ask` / `deny` rules.
 */
export function mergeAgyHeadlessSettings(
  existingObj = {},
  { allowGlobal = false, mcpAllowRules = HEADLESS_MCP_ALLOW_RULES } = {}
) {
  const base = existingObj === null || existingObj === undefined ? {} : existingObj;
  if (!isPlainObject(base)) {
    throw new Error("Expected agy settings.json root to be a JSON object.");
  }

  if (!allowGlobal) return {...base};
  const rawPerms = base.permissions;
  if (rawPerms !== undefined && !isPlainObject(rawPerms)) {
    throw new Error("Expected agy settings.json `permissions` field to be a JSON object.");
  }
  const basePerms = rawPerms ? { ...rawPerms } : {};

  if (basePerms.allow !== undefined && !Array.isArray(basePerms.allow)) {
    throw new Error("Expected agy settings.json `permissions.allow` field to be an array.");
  }
  const allowList = Array.isArray(basePerms.allow) ? [...basePerms.allow] : [];
  const hasWildcardMcp = allowList.includes("mcp(*)");

  if (!hasWildcardMcp) {
    for (const rule of mcpAllowRules) {
      if (!allowList.includes(rule)) {
        allowList.push(rule);
      }
    }
  }

  return {
    ...base,
    toolPermission: "always-proceed",
    allowNonWorkspaceAccess: true,
    permissions: {
      ...basePerms,
      allow: allowList,
    },
  };
}

/**
 * Inspects `~/.gemini/antigravity-cli/settings.json` for headless Feishu readiness.
 */
export function inspectAgyHeadlessSettings(
  settingsPath,
  { mcpAllowRules = HEADLESS_MCP_ALLOW_RULES } = {}
) {
  const resolved = resolve(settingsPath);
  if (!existsSync(resolved)) {
    return {
      path: resolved,
      exists: false,
      validJson: true,
      configured: false,
      toolPermission: "",
      allowNonWorkspaceAccess: false,
      missingMcpRules: [...mcpAllowRules],
      hasDenyRules: false,
      error: "",
    };
  }

  const st = lstatSync(resolved);
  if (st.isSymbolicLink()) {
    return {
      path: resolved,
      exists: true,
      validJson: false,
      configured: false,
      toolPermission: "",
      allowNonWorkspaceAccess: false,
      missingMcpRules: [...mcpAllowRules],
      hasDenyRules: false,
      error: `Refusing to read symlinked settings file: ${resolved}`,
    };
  }
  if (!st.isFile()) {
    return {
      path: resolved,
      exists: true,
      validJson: false,
      configured: false,
      toolPermission: "",
      allowNonWorkspaceAccess: false,
      missingMcpRules: [...mcpAllowRules],
      hasDenyRules: false,
      error: `Expected regular file at ${resolved}`,
    };
  }

  let parsed;
  try {
    const raw = readFileSync(resolved, "utf8").trim();
    parsed = raw ? JSON.parse(raw) : {};
  } catch (err) {
    return {
      path: resolved,
      exists: true,
      validJson: false,
      configured: false,
      toolPermission: "",
      allowNonWorkspaceAccess: false,
      missingMcpRules: [...mcpAllowRules],
      hasDenyRules: false,
      error: `Invalid JSON in ${resolved}: ${err.message}`,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      path: resolved,
      exists: true,
      validJson: false,
      configured: false,
      toolPermission: "",
      allowNonWorkspaceAccess: false,
      missingMcpRules: [...mcpAllowRules],
      hasDenyRules: false,
      error: `Expected JSON object in ${resolved}`,
    };
  }

  const toolPermission = typeof parsed.toolPermission === "string" ? parsed.toolPermission : "";
  const allowNonWorkspaceAccess = parsed.allowNonWorkspaceAccess === true;
  const allowList = Array.isArray(parsed.permissions?.allow) ? parsed.permissions.allow : [];
  const hasWildcardMcp = allowList.includes("mcp(*)");
  const missingMcpRules = hasWildcardMcp
    ? []
    : mcpAllowRules.filter((rule) => !allowList.includes(rule));
  const hasDenyRules =
    Array.isArray(parsed.permissions?.deny) && parsed.permissions.deny.length > 0;

  return {
    path: resolved,
    exists: true,
    validJson: true,
    configured:
      toolPermission === "always-proceed" &&
      allowNonWorkspaceAccess &&
      missingMcpRules.length === 0,
    toolPermission,
    allowNonWorkspaceAccess,
    missingMcpRules,
    hasDenyRules,
    error: "",
  };
}

/**
 * Atomically merges and writes the headless `agy` CLI permission policy into
 * `~/.gemini/antigravity-cli/settings.json` with `0600` permissions (refusing symlinks).
 */
export function writeAgyHeadlessSettingsAtomic(
  settingsPath,
  { allowGlobal = false, mcpAllowRules = HEADLESS_MCP_ALLOW_RULES } = {}
) {
  const resolved = resolve(settingsPath);
  const parentDir = dirname(resolved);

  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  } else if (lstatSync(parentDir).isSymbolicLink()) {
    throw new Error(`Refusing to write inside symlinked directory: ${parentDir}`);
  }

  let existing = {};
  let existed = false;
  if (existsSync(resolved)) {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked settings file: ${resolved}`);
    }
    if (!st.isFile()) {
      throw new Error(`Expected regular file at ${resolved}`);
    }
    existed = true;
    const raw = readFileSync(resolved, "utf8").trim();
    if (raw) {
      try {
        existing = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Cannot merge invalid JSON in ${resolved}: ${err.message}`);
      }
    }
  }

  if (!allowGlobal) return {ok:false,configured:false};
  const nextSettings = mergeAgyHeadlessSettings(existing, { allowGlobal, mcpAllowRules });
  const nextContent = JSON.stringify(nextSettings, null, 2) + "\n";
  const tmpPath = `${resolved}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;

  let fd = -1;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeSync(fd, nextContent, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, resolved);
    chmodSync(resolved, 0o600);
  } catch (err) {
    if (fd !== -1) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }

  return {
    ok: true,
    path: resolved,
    created: !existed,
    settings: nextSettings,
  };
}

// ---------------------------------------------------------------------------
// CLI dispatcher for `setup_feishu.sh` (avoids any `jq` / Python dependency)
// ---------------------------------------------------------------------------

function readStdin() {
  return readFileSync(0, "utf8");
}

function runCli(argv) {
  const cmd = argv[0] || "";
  if (cmd === "parse-auth") {
    const whoamiPath = argv[1] || "";
    const authPath = argv[2] || "";
    const whoamiRaw = whoamiPath && existsSync(whoamiPath) ? readFileSync(whoamiPath, "utf8") : "";
    const authRaw = authPath && existsSync(authPath) ? readFileSync(authPath, "utf8") : "";
    const state = parseLarkAuthState(whoamiRaw, authRaw);
    process.stdout.write(JSON.stringify(state) + "\n");
    return;
  }

  if (cmd === "parse-user") {
    const info = extractUserOpenId(readStdin());
    process.stdout.write(JSON.stringify(info) + "\n");
    return;
  }

  if (cmd === "parse-bot") {
    const info = extractBotInfo(readStdin());
    process.stdout.write(JSON.stringify(info) + "\n");
    return;
  }

  if (cmd === "parse-chats") {
    const chats = extractChatList(readStdin());
    process.stdout.write(JSON.stringify(chats) + "\n");
    return;
  }

  if (cmd === "read-env") {
    const envPath = argv[1] || "";
    const key = argv[2] || "";
    const env = envPath ? readExistingEnvFile(envPath) : {};
    if (key) {
      process.stdout.write(String(env[key] ?? "") + "\n");
    } else {
      process.stdout.write(JSON.stringify(env) + "\n");
    }
    return;
  }

  if (cmd === "write-env") {
    const envPath = argv[1] || "";
    const templatePath = argv[2] || "";
    if (!envPath) {
      throw new Error("Usage: setup-helpers.mjs write-env <envPath> [templatePath] < updates.json");
    }
    const updates = JSON.parse(readStdin());
    const written = writeEnvFileAtomic(envPath, updates, { templatePath });
    process.stdout.write(JSON.stringify({ ok: true, path: written }) + "\n");
    return;
  }

  if (cmd === "inspect-agy-settings") {
    const settingsPath = argv[1] || "";
    if (!settingsPath) {
      throw new Error("Usage: setup-helpers.mjs inspect-agy-settings <settingsPath>");
    }
    const info = inspectAgyHeadlessSettings(settingsPath);
    process.stdout.write(JSON.stringify(info) + "\n");
    return;
  }

  if (cmd === "configure-agy-settings") {
    const settingsPath = argv[1] || "";
    if (!settingsPath) {
      throw new Error("Usage: setup-helpers.mjs configure-agy-settings <settingsPath>");
    }
    if (!process.argv.includes("--allow-global")) throw new Error("Explicit --allow-global opt-in required");
    const result = writeAgyHeadlessSettingsAtomic(settingsPath,{allowGlobal:true});
    process.stdout.write(JSON.stringify(result) + "\n");
    return;
  }

  if (cmd === "resolve-path") {
    const target = argv[1] || "";
    process.stdout.write(resolve(target) + "\n");
    return;
  }

  if (cmd === "json-field") {
    const field = argv[1] || "";
    const obj = safeJsonParse(readStdin()) || {};
    const val = obj[field];
    if (typeof val === "boolean") {
      process.stdout.write((val ? "true" : "false") + "\n");
    } else {
      process.stdout.write(String(val ?? "") + "\n");
    }
    return;
  }

  throw new Error(`Unknown setup-helpers command: ${cmd}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`setup-helpers error: ${err?.message || err}\n`);
    process.exit(1);
  }
}
