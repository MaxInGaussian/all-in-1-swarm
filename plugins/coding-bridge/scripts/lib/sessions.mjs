import { configFingerprint,readProbeCache } from "./cache.mjs";
import { assertProviderReady } from "./diagnostics.mjs";
import { resolveProviderConfig } from "./config.mjs";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";

const root = join(process.env.PLUGIN_DATA || join(homedir(), ".local","state"), "coding-bridge","sessions");
const file = id => join(root,createHash("sha256").update(id).digest("hex")+".json");

function fingerprint(input) {
  const cfg=resolveProviderConfig(input.provider);
  const files=[join(homedir(),".claude","settings.json"),join(input.cwd,".claude","settings.json"),
    join(input.cwd,".claude","settings.local.json")];
  const account=cfg.authMode==="oauth" ? readProbeCache()[cfg.provider]?.result : null;
  const defaults=[configFingerprint(cfg),account?.email,account?.account_id,account?.user_id,
    account?.auth_method,account?.api_provider,cfg.provider,cfg.defaultModel,cfg.defaultEffort,cfg.baseUrl,cfg.authMode,
    process.env.ANTHROPIC_MODEL,process.env.CLAUDE_CODE_EFFORT_LEVEL];
  const hash=createHash("sha256").update(JSON.stringify(defaults));
  for (const file of files) {
    hash.update(file);
    try { hash.update(readFileSync(file)); }
    catch(error) { if (error.code!=="ENOENT") throw error; }
  }
  return hash.digest("hex");
}

export async function inSession(input, reply, invoke) {
  const idKey = "session_id";
  const key = "mode";
  const ranks = ["readonly","accept-edits","edit"];
  if (input.mode === "read-only") input.mode = "readonly";
  const id = input[idKey]?.trim();
  if (!reply && input[idKey] !== undefined) throw new Error("USE_REPLY");
  if (reply && !id) throw new Error("UNKNOWN_SESSION");
  if (input[key] !== undefined && !ranks.includes(input[key])) throw new Error("INVALID_"+key.toUpperCase());
  if (input.allow_web_search !== undefined && typeof input.allow_web_search !== "boolean") throw new Error("INVALID_WEB_POLICY");
  if (input.cwd != null) {
    if (!isAbsolute(input.cwd)) throw new Error("ABSOLUTE_CWD_REQUIRED");
    input.cwd=realpathSync(input.cwd);
  }
  if (reply) {
    if (input.output_schema !== undefined) throw new Error("RESUME_SCHEMA_UNSUPPORTED");
    let saved;
    try { saved = JSON.parse(readFileSync(file(id),"utf8")); } catch { throw new Error("UNKNOWN_SESSION"); }
    for (const [field,value] of Object.entries(saved)) {
      if (field==="fingerprint") continue;
      const requested = input[field] === undefined ? value : input[field];
      if (field === key ? ranks.indexOf(requested) > ranks.indexOf(value) :
          field === "allow_web_search" ? requested && !value : requested !== value)
        throw new Error("SESSION_MISMATCH " + field);
      input[field] = requested;
    }
    const cfg=resolveProviderConfig(input.provider);
    if(cfg.authMode==="oauth") await assertProviderReady(cfg);
    if (!saved.fingerprint || fingerprint(input)!==saved.fingerprint) throw Error("SESSION_MISMATCH defaults");
    input[idKey] = id;
  }
  if (!input.cwd) throw new Error("ABSOLUTE_CWD_REQUIRED");
  const cfg=resolveProviderConfig(input.provider);
  if(!reply && cfg.authMode==="oauth") await assertProviderReady(cfg);
  const identity=fingerprint(input);
  const result = await invoke(input);
  if (result.isError || input.ephemeral || input.dry_run) return result;
  const payload = JSON.parse(result.text);
  const session = payload[idKey] || id;
  if (session) {
    const saved = {fingerprint:identity,cwd:input.cwd, [key]:input[key] ?? ranks[0],
      allow_web_search:input.allow_web_search ?? false, model:input.model ?? payload.model ?? null,
      provider:input.provider ?? payload.provider,effort:input.effort ?? payload.effort ?? null};
    if (saved.model?.startsWith("(")) saved.model = null;
    mkdirSync(root,{recursive:true,mode:0o700});
    // Resuming never changes the original permission ceiling.
    if (!reply || session !== id) {
      try { writeFileSync(file(session), JSON.stringify(saved), {mode:0o600,flag:"wx"}); }
      catch (error) {
        if (error.code !== "EEXIST" || readFileSync(file(session),"utf8") !== JSON.stringify(saved))
          throw new Error("SESSION_CONFLICT");
      }
    }
  }
  return result;
}
