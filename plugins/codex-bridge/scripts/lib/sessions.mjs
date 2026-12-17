import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";

const root = join(process.env.PLUGIN_DATA || join(homedir(), ".local","state"), "codex-bridge","sessions");
const file = id => join(root,createHash("sha256").update(id).digest("hex")+".json");

function loginIdentity(home) {
  let data={};
  try {
    data=JSON.parse(readFileSync(join(home,"auth.json"),"utf8")) ?? {};
  } catch(error) {
    if(error.code!=="ENOENT") return null;
  }
  // A key in the environment can coexist with ChatGPT login. It may
  // invalidate an existing binding, but cannot establish one.
  const id=value=>typeof value==="string" && value.trim() ? value.trim() : null;
  const account=id(data.tokens?.account_id) ?? id(data.account_id);
  const mode=id(data.auth_mode)?.toLowerCase();
  const storedKey=id(data.OPENAI_API_KEY);
  if(mode==="apikey" || mode==="api_key") {
    if(!storedKey || account || data.tokens) return null;
  } else {
    // Older OAuth files store the account ID without an auth_mode.
    if(!account || (mode && mode!=="chatgpt" && mode!=="chatgptauthtokens") ||
        (!mode && storedKey)) return null;
  }
  const keys=[storedKey,id(process.env.OPENAI_API_KEY),id(process.env.CODEX_API_KEY)];
  return createHash("sha256").update(JSON.stringify(["session-v2",home,data.auth_mode,
    account,keys,process.env.OPENAI_ORG_ID,process.env.OPENAI_PROJECT_ID])).digest("hex");
}

function fingerprint(input) {
  const home=process.env.CODEX_HOME || join(homedir(),".codex");
  const files=[join(home,"config.toml"),
    join(input.cwd,".codex","config.toml")];
  const login=loginIdentity(home);
  if(!login) return null;
  const defaults=[login,process.env.CODEX_MODEL,process.env.CODEX_BIN,input.profile ?? null];
  const hash=createHash("sha256").update(JSON.stringify(defaults));
  for (const file of files) {
    hash.update(file);
    try { hash.update(readFileSync(file)); }
    catch(error) { if (error.code!=="ENOENT") throw error; }
  }
  return hash.digest("hex");
}

export function prepareSession(input, reply) {
  const idKey = "thread_id";
  const key = "sandbox";
  const ranks = ["read-only","workspace-write","danger-full-access"];
  const id = input[idKey]?.trim();
  if (!reply && input[idKey] !== undefined) throw new Error("USE_REPLY");
  if (reply && !id) throw new Error("UNKNOWN_SESSION");
  if (input[key] !== undefined && !ranks.includes(input[key])) throw new Error("INVALID_"+key.toUpperCase());
  if (input.allow_web_search !== undefined && typeof input.allow_web_search !== "boolean") throw new Error("INVALID_WEB_POLICY");
  if (input.cwd != null) {
    if (!isAbsolute(input.cwd)) throw new Error("ABSOLUTE_CWD_REQUIRED");
    input.cwd=realpathSync(input.cwd);
  }
  let saved;
  if (reply) {
    if (input.output_schema !== undefined) throw new Error("RESUME_SCHEMA_UNSUPPORTED");
    try { saved = JSON.parse(readFileSync(file(id),"utf8")); } catch { throw new Error("UNKNOWN_SESSION: Start a new run with a verifiable account."); }
    for (const [field,value] of Object.entries(saved)) {
      if (field==="fingerprint") continue;
      const requested = input[field] === undefined ? value : input[field];
      if (field === key ? ranks.indexOf(requested) > ranks.indexOf(value) :
          field === "allow_web_search" ? requested && !value : requested !== value)
        throw new Error("SESSION_MISMATCH " + field);
      input[field] = requested;
    }
    input[idKey] = id;
  }
  if (!input.cwd) throw new Error("ABSOLUTE_CWD_REQUIRED");
  const identity=input.dry_run ? null : fingerprint(input);
  if(reply && !identity) throw Error("SESSION_IDENTITY_UNAVAILABLE: Start a new run with a verifiable account.");
  if(reply && identity!==saved.fingerprint) throw Error("SESSION_MISMATCH defaults");
  return { id, identity };
}

export function commitSession(input, reply, { id, identity }, result) {
  const idKey = "thread_id";
  const key = "sandbox";
  const ranks = ["read-only","workspace-write","danger-full-access"];
  if (result.isError || input.ephemeral || input.dry_run) return result;
  const payload = JSON.parse(result.text);
  const session = payload[idKey] || id;
  if (session && !identity) {
    payload.resumable=false;
    payload.resume_error="SESSION_IDENTITY_UNAVAILABLE";
    return {...result,text:JSON.stringify(payload,null,2)};
  }
  if (session) {
    const saved = {fingerprint:identity,cwd:input.cwd, [key]:input[key] ?? ranks[0],
      allow_web_search:input.allow_web_search ?? false, model:input.model ?? payload.model ?? null,
      reasoning_effort:input.reasoning_effort ?? null,speed:input.speed ?? null,profile:input.profile ?? null,
      strict_config:input.strict_config ?? false};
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

export async function inSession(input, reply, invoke) {
  const prepared = prepareSession(input, reply);
  const result = await invoke(input);
  return commitSession(input, reply, prepared, result);
}
