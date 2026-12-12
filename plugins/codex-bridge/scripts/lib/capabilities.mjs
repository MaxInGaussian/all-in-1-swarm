import { createHash,randomUUID } from "node:crypto";
import { mkdirSync,renameSync,writeFileSync,realpathSync,accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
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

const names = list => Array.isArray(list) ? list.map(x=>typeof x==="string" ? x : x?.effort ?? x?.id)
  .filter(x=>typeof x==="string" && x.length<=80) : [];

export function visibleModels(models) {
  return models.filter(m=>typeof m?.slug==="string" && m.slug && !m.hidden &&
    [undefined,null,"list","visible","show"].includes(m.visibility)).map(m=>({
    slug:m.slug, display_name:typeof m.display_name==="string" ? m.display_name.slice(0,128) : m.slug,
    default_reasoning_level:typeof m.default_reasoning_level==="string" ? m.default_reasoning_level : null,
    supported_reasoning_efforts:names(m.supported_reasoning_levels ?? m.supported_reasoning_efforts),
    additional_speed_tiers:names(m.additional_speed_tiers), service_tiers:names(m.service_tiers),
    is_default:m.is_default===true,
  }));
}

export function readCachedCodexModels() {
  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  const cachePath = join(codexHome, "models_cache.json");
  if (!existsSync(cachePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(cachePath, "utf8"));
    const models = Array.isArray(raw?.models) ? raw.models : [];
    return visibleModels(models);
  } catch {
    return [];
  }
}

// Cache only projected metadata. Invalidate on executable replacement or
// version change, including version changes behind a stable launcher.
const pending=new Map();
export async function catalog(versionProbe) {
  const {runProcess}=await import("./process.mjs");
  const bin=resolveCodexBin();
  const options={cwd:homedir(),timeoutSec:4};
  let key;
  try {
    const file=realpathSync(bin);
    const {dev,ino,mtimeMs,ctimeMs,size}=statSync(file);
    const version=await (versionProbe ?? runProcess(bin,["--version"],options));
    const value=(version.stdout || version.stderr).trim();
    if(version.exitCode!==0 || !value) return readCachedCodexModels();
    key=createHash("sha256").update(JSON.stringify([file,dev,ino,mtimeMs,ctimeMs,size,value])).digest("hex");
  } catch { return readCachedCodexModels(); }
  if(pending.has(key)) return pending.get(key);
  async function load() {
    const root=join(process.env.PLUGIN_DATA || join(homedir(),".local","state"),"codex-bridge");
    const file=join(root,"bundled-models.json");
    try {
      const saved=JSON.parse(readFileSync(file,"utf8"));
      if(saved.key===key && saved.expires>Date.now()) return visibleModels(saved.models);
    } catch { /* No usable cache. */ }
    const res=await runProcess(bin,["debug","models","--bundled"],options);
    try {
      if(res.exitCode!==0) throw Error();
      const data=JSON.parse(res.stdout);
      const models=visibleModels(data.models ?? data);
      if(models.length) {
        try {
          mkdirSync(root,{recursive:true,mode:0o700});
          const tmp=file+"."+randomUUID();
          writeFileSync(tmp,JSON.stringify({key,models,expires:Date.now()+12*3600000}),{flag:"wx",mode:0o600});
          renameSync(tmp,file);
        } catch { /* Cache is optional. */ }
      }
      return models;
    } catch { return readCachedCodexModels(); }
  }
  pending.set(key,load());
  try { return await pending.get(key); } finally { pending.delete(key); }
}

export function binaries() {
  return [...new Set([resolveCodexBin(), ...buildBasePathEnv().split(delimiter)
    .map(dir => findExecutableInDirs(["codex"],[dir])).filter(Boolean)])];
}
