import { createHash } from "node:crypto";
import { renameSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getCacheFilePath } from "./config.mjs";

export function configFingerprint(cfg) {
  return createHash("sha256")
    .update(JSON.stringify([3, cfg.provider,cfg.authMode,cfg.baseUrl,cfg.defaultModel,cfg.apiKey,cfg.cliVersion,
      cfg.authMode==="oauth" ? [process.env.CLAUDE_CODE_OAUTH_TOKEN,process.env.CLAUDE_CONFIG_DIR,
        process.env.GROK_API_KEY,process.env.CURSOR_API_KEY,process.env.DEVIN_API_KEY] : null]))
    .digest("hex")
    .slice(0, 16);
}

export function readProbeCache() {
  const path = getCacheFilePath();
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function writeProbeCache(cache) {
  const path = getCacheFilePath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    const stage=path+"."+process.pid+"."+Date.now();
    writeFileSync(stage, JSON.stringify(cache,null,2), {mode:0o600,flag:"wx"});
    renameSync(stage,path);
  } catch (err) {
    process.stderr.write(`[coding-bridge] failed to write probe cache: ${err.message}\n`);
  }
}

export async function boundedMap(items, fn, width = 4) {
  const values = [];
  let next = 0;
  await Promise.all(Array.from({length:Math.min(width,items.length)}, async () => {
    while (next < items.length) {
      const i = next++;
      values[i] = await fn(items[i]);
    }
  }));
  return values;
}

export function fresh(entry, fingerprint) {
  return entry?.fingerprint === fingerprint && entry.expires > Date.now();
}
