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

// Requests share a single process-wide pool. Register queued work before
// waiting for capacity so a second caller joins even a not-yet-started probe.
const flights=new Map(), queue=[];
let running=0;
export function sharedProbe(key,probe) {
  if(flights.has(key)) return flights.get(key);
  const slot=new Promise(resolve=>{
    if(running<4) { running++; resolve(); }
    else queue.push(resolve);
  });
  const work=slot.then(probe).finally(()=>{
    flights.delete(key);
    if(queue.length) queue.shift()();
    else running--;
  });
  flights.set(key,work);
  return work;
}

export async function cachedProbe(key,fingerprint,probe,ttl,ok,force=false) {
  const existing=readProbeCache()[key];
  if(!force && fresh(existing,fingerprint)) return existing.result;
  return sharedProbe(key+":"+fingerprint,async()=>{
    const result=await probe();
    // Merge with the latest records, including other providers which
    // completed while this job was waiting for the network.
    const cache=readProbeCache();
    cache[key]={fingerprint,result,expires:Date.now()+(ok(result)?ttl:20000)};
    writeProbeCache(cache);
    return result;
  });
}

export function fresh(entry, fingerprint) {
  return entry?.fingerprint === fingerprint && entry.expires > Date.now();
}
