import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export function maskKey(key) {
  if (!key) return "(missing)";
  if (key.length <= 8) return "****";
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

export function isExecutableFile(candidate) {
  try {
    accessSync(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return !statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

export function candidateBinNames(baseName) {
  if (process.platform !== "win32" || /\.(cmd|exe|bat)$/i.test(baseName)) {
    return [baseName];
  }
  return [`${baseName}.cmd`, `${baseName}.exe`, `${baseName}.bat`, baseName];
}

export function findExecutableInDirs(names, dirs) {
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

export function resolveClaudeBin() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const dirs = [
    ...(process.platform !== "win32" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
    join(homedir(), ".local", "bin"),
    join(homedir(), ".npm-global", "bin"),
    ...buildBasePathEnv().split(delimiter).filter(Boolean),
  ];
  return findExecutableInDirs(["claude"], dirs) || "claude";
}

export function resolveGrokBin() {
  if (process.env.GROK_BIN) return process.env.GROK_BIN;
  const dirs = [
    join(homedir(), ".grok", "bin"),
    join(homedir(), ".local", "bin"),
    ...buildBasePathEnv().split(delimiter).filter(Boolean),
  ];
  return findExecutableInDirs(["grok"], dirs);
}

export function resolveCursorBin() {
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

export function resolveDevinBin() {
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

export function deleteEnvKeys(env, keys) {
  if (process.platform !== "win32") {
    for (const key of keys) delete env[key];
    return;
  }
  const targets = new Set(keys.map((k) => k.toLowerCase()));
  for (const key of Object.keys(env)) {
    if (targets.has(key.toLowerCase())) delete env[key];
  }
}

export function mergeEnvWithPath(baseEnv, pathValue, extra = {}) {
  const env = { ...baseEnv };
  if (process.platform === "win32") {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path") delete env[key];
    }
  }
  env.PATH = pathValue;
  return { ...env, ...extra };
}

export function buildGrokEnv() {
  const env = mergeEnvWithPath(process.env, buildBasePathEnv(), { NO_COLOR: "1" });
  deleteEnvKeys(env, ["XAI_API_KEY", "GROK_API_KEY", "XAI_BASE_URL", "GROK_BASE_URL"]);
  return env;
}

export function buildCursorEnv() {
  const env = mergeEnvWithPath(process.env, buildBasePathEnv(), { NO_COLOR: "1" });
  deleteEnvKeys(env, ["CURSOR_API_KEY", "GROK_BUILD_API_KEY"]);
  return env;
}

export function buildDevinEnv() {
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

export function stripAnsi(text) {
  return String(text || "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

export function buildBasePathEnv() {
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
