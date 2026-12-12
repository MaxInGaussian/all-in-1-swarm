import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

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

export function buildBasePathEnv() {
  const extraPaths =
    process.platform === "win32"
      ? [
          join(homedir(), ".local", "bin"),
          join(homedir(), ".npm-global", "bin"),
          ...(process.env.APPDATA ? [join(process.env.APPDATA, "npm")] : []),
        ]
      : [
          "/opt/homebrew/bin",
          "/usr/local/bin",
          join(homedir(), ".local", "bin"),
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

export function buildEnv() {
  const env = { ...process.env };
  if (process.platform === "win32") {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path") delete env[key];
    }
  }
  env.PATH = buildBasePathEnv();
  env.NO_COLOR = "1";
  return env;
}

export function resolveCodexBin() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  const dirs = buildBasePathEnv().split(delimiter).filter(Boolean);
  return findExecutableInDirs(["codex"], dirs) || "codex";
}

export function readCachedCodexModels() {
  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  const cachePath = join(codexHome, "models_cache.json");
  if (!existsSync(cachePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(cachePath, "utf8"));
    const models = Array.isArray(raw?.models) ? raw.models : [];
    return models
      .filter((m) => m && m.visibility !== "hide" && m.slug)
      .map((m) => ({
        slug: m.slug, additional_speed_tiers:m.additional_speed_tiers ?? [], service_tiers:m.service_tiers ?? [],
        display_name: m.display_name || m.slug,
        default_reasoning_level: m.default_reasoning_level || null,
        supported_reasoning_efforts: Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((r) => r.effort).filter(Boolean)
          : [],
      }));
  } catch {
    return [];
  }
}

export async function catalog() {
  const {runProcess} = await import("./process.mjs");
  const res = await runProcess(resolveCodexBin(),["debug","models","--bundled"],{cwd:homedir(),timeoutSec:4});
  try {
    if (res.exitCode !== 0) throw new Error();
    const data = JSON.parse(res.stdout);
    return (data.models ?? data).map(m => ({...m, supported_reasoning_efforts:
      (m.supported_reasoning_levels ?? m.supported_reasoning_efforts ?? []).map(x => x.effort ?? x)}));
  } catch { return readCachedCodexModels(); }
}

export function binaries() {
  return [...new Set([resolveCodexBin(), ...buildBasePathEnv().split(delimiter)
    .map(dir => findExecutableInDirs(["codex"],[dir])).filter(Boolean)])];
}
