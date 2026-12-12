import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROBE_TIMEOUT_SEC, runProcess } from "./process.mjs";
import { BUILTIN_PROVIDERS, getEnvFilePath, discoverAllProviders } from "./config.mjs";
import { fresh, sharedProbe, cachedProbe, configFingerprint, readProbeCache, writeProbeCache } from "./cache.mjs";
import { probeAnthropicEndpoint } from "../providers/anthropic-compatible.mjs";
import { checkClaudeOAuthStatus } from "../providers/claude.mjs";
import { maskKey, resolveClaudeBin, resolveGrokBin, resolveCursorBin, resolveDevinBin, buildGrokEnv, buildCursorEnv, buildDevinEnv } from "./capabilities.mjs";
import { checkGrokOAuthStatus } from "../providers/grok.mjs";
import { checkCursorOAuthStatus, listCursorModels } from "../providers/cursor.mjs";
import { checkDevinOAuthStatus, listDevinModels } from "../providers/devin.mjs";

export async function pingEndpoint(baseUrl) {
  const targetUrl = `${baseUrl.replace(/\/+$/, "")}/v1/messages`;
  const start = Date.now();
  try {
    const resp = await fetch(targetUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_SEC * 1000),
    });
    try {
      await resp.body?.cancel();
    } catch {
      // Receiving headers already established reachability.
    }
    return {
      reachable: true,
      http_status: resp.status,
      latency_ms: Date.now() - start,
    };
  } catch (err) {
    return {
      reachable: false,
      error: err.message,
      latency_ms: Date.now() - start,
    };
  }
}

function executableIdentity(bin) {
  const stat=bin && statSync(bin,{throwIfNoEntry:false});
  return [bin,stat?.mtimeMs,stat?.size];
}

function capability(cfg,bin,version) {
  return configFingerprint({...cfg,cliVersion:[...executableIdentity(bin),version.stdout,version.stderr]});
}

function readVersion(bin,env) {
  return sharedProbe("version:"+JSON.stringify(executableIdentity(bin)),()=>
    runProcess(bin,["--version"],{cwd:homedir(),env:env?.(),timeoutSec:PROBE_TIMEOUT_SEC}));
}

export function validateProbeControls(input) {
  if(!input || typeof input!=="object" || Array.isArray(input)) throw Error("Expected a JSON object");
  for(const key of Object.keys(input)) {
    if(!["verify_new","force_verify","ping"].includes(key) || typeof input[key]!=="boolean")
      throw Error("Invalid probe control "+key+". Use a JSON boolean.");
  }
}

export async function handleBridgeStatus(input={}) {
  validateProbeControls(input);
  const claudeBin = resolveClaudeBin();
  const grokBin = resolveGrokBin();
  const cursorBin = resolveCursorBin();
  const devinBin = resolveDevinBin();
  const allProviders = discoverAllProviders();
  const cache = readProbeCache();
  const forceVerify = input?.force_verify === true;
  if (forceVerify) {
    for (const key of Object.keys(cache)) delete cache[key];
    writeProbeCache(cache);
  }
  async function inspect([slug, bin, auth, env, list]) {
    const cfg = allProviders.get(slug);
    const enabled = cfg && !cfg.disabledByConfig;
    const missing = {exitCode:-1,stdout:"",stderr:""};
    if (!bin || (!enabled && !(slug === "claude-oauth" && [...allProviders.values()].some(c => c.authMode !== "oauth" && c.configured))))
      return [missing,{logged_in:false,status:!bin ? "not_installed" : "disabled"},[]];
    const version = await readVersion(bin,env);
    if (!enabled || version.exitCode !== 0)
      return [version,{logged_in:false,status:!enabled ? "disabled" : "not_installed"},[]];
    const fp = capability(cfg,bin,version);
    const status = await cachedProbe(slug,fp,()=>auth(bin),45000,x=>x.logged_in,forceVerify);
    const models = list && status.logged_in ? await cachedProbe(slug+"-models",fp,()=>list(bin),1800000,x=>x.length,forceVerify) : [];
    return [version,status,models];
  }
  const [[ver,oauthStatus],[grokVer,grokStatus],[cursorVer,cursorStatus,cursorModels],
    [devinVer,devinStatus,devinModels]] = await Promise.all([
      ["claude-oauth",claudeBin,checkClaudeOAuthStatus],
      ["grok-oauth",grokBin,checkGrokOAuthStatus,buildGrokEnv],
      ["cursor-oauth",cursorBin,checkCursorOAuthStatus,buildCursorEnv,listCursorModels],
      ["devin-oauth",devinBin,checkDevinOAuthStatus,buildDevinEnv,listDevinModels],
    ].map(inspect));
  const doPing = input?.ping === true;
  const verifyNew = input?.verify_new !== false;
  const claudeAvailable = ver.exitCode === 0;
  const grokAvailable = grokVer?.exitCode === 0;
  const cursorAvailable = cursorVer?.exitCode === 0;
  const devinAvailable = devinVer?.exitCode === 0;
  const entries = [...allProviders.values()];
  const results = await Promise.all(entries.map(async (cfg) => {
      if (cfg.authMode === "oauth") {
        const isGrok = cfg.provider === "grok-oauth";
        const isCursor = cfg.provider === "cursor-oauth";
        const isDevin = cfg.provider === "devin-oauth";
        const cliAvailable = isGrok
          ? grokAvailable
          : isCursor
            ? cursorAvailable
            : isDevin
              ? devinAvailable
              : claudeAvailable;
        const status = isGrok
          ? grokStatus
          : isCursor
            ? cursorStatus
            : isDevin
              ? devinStatus
              : oauthStatus;
        const isReady = cliAvailable && !cfg.disabledByConfig && Boolean(status.logged_in);
        const checkStatus = cfg.disabledByConfig
          ? "disabled"
          : !cliAvailable
            ? (isGrok ? "grok_cli_missing" : isCursor ? "cursor_cli_missing" : isDevin ? "devin_cli_missing" : "claude_cli_missing")
            : status.logged_in
              ? "verified"
              : (status.status || "not_logged_in");
        const defaultModelFallback = isGrok
          ? "(grok-cli-default)"
          : isCursor
            ? "(cursor-cli-default)"
            : isDevin
              ? "(devin-cli-default)"
              : "(claude-cli-default)";
        return [
          cfg.provider,
          {
            provider: cfg.provider,
            env_prefix: cfg.envPrefix,
            auth_mode: "oauth",
            is_custom: false,
            configured: isReady,
            disabled_by_config: cfg.disabledByConfig,
            base_url: cfg.baseUrl,
            default_model: cfg.defaultModel || defaultModelFallback,
            default_effort: cfg.defaultEffort || null,
            ...(cfg.effortWarning ? { effort_warning: cfg.effortWarning } : {}),
            ...(isCursor && cursorModels.length > 0 ? { available_models: cursorModels } : {}),
            ...(isDevin && devinModels.length > 0 ? { available_models: devinModels } : {}),
            role_hint: cfg.roleHint,
            suggested_worker_name: cfg.suggestedWorkerName,
            oauth_status: status,
            anthropic_check: {
              status: checkStatus,
              ok: isReady,
              auth_mode: "oauth",
            },
          },
        ];
      }

      let ping = null;
      if (doPing && cfg.baseUrl && cfg.configured && !cfg.disabledByConfig) {
        ping = await sharedProbe("ping:"+configFingerprint(cfg),()=>pingEndpoint(cfg.baseUrl));
      }

      let anthropicCheck;
      if (!cfg.configured || cfg.disabledByConfig) {
        anthropicCheck = {
          status: "not_configured",
          ok: false,
          missing_fields: cfg.missingFields,
        };
      } else if (!claudeAvailable) {
        anthropicCheck = {
          status: "claude_cli_missing",
          ok: false,
          error: "Claude CLI (`claude`) is required to run Anthropic-compatible providers.",
        };
      } else {
        const fp = capability(cfg,claudeBin,ver);
        const cachedEntry = cache[cfg.provider];
        if (!forceVerify && fresh(cachedEntry,fp)) {
          anthropicCheck = {
            ...cachedEntry.result,
            cached: true,
          };
        } else if (verifyNew || forceVerify) {
          const probe=await cachedProbe(cfg.provider,fp,()=>probeAnthropicEndpoint(cfg),
            43200000,x=>x.ok,forceVerify);
          anthropicCheck = { ...probe, cached: false };
        } else {
          anthropicCheck = {
            status: "unverified",
            ok: null,
            cached: false,
          };
        }
      }

      return [
        cfg.provider,
        {
          provider: cfg.provider,
          env_prefix: cfg.envPrefix,
          auth_mode: cfg.authMode,
          is_custom: cfg.isCustom,
          configured: cfg.configured,
          missing_fields: cfg.missingFields,
          api_key_preview: maskKey(cfg.apiKey),
          base_url: cfg.baseUrl || null,
          default_model: cfg.defaultModel || null,
          default_effort: cfg.defaultEffort || null,
          ...(cfg.effortWarning ? { effort_warning: cfg.effortWarning } : {}),
          role_hint: cfg.roleHint,
          suggested_worker_name: cfg.suggestedWorkerName,
          anthropic_check: anthropicCheck,
          ...(ping ? { ping } : {}),
        },
      ];
    }));

  for (const [slug,p] of results) {
    const check = p.anthropic_check;
    p.state = check.ok ? "READY" : check.http_status === 429 ? "LIMITED" :
      check.ok === false ? "BLOCKED" : cache[slug] ? "STALE" : p.configured ? "CONFIGURED" : "UNKNOWN";
    p.stages = [p.configured && "CONFIGURED", check.ok && "INSTALLED",
      p.oauth_status?.logged_in && "AUTHENTICATED",check.ok && "VERIFIED",p.state].filter(Boolean);
  }
  const providersObj = Object.fromEntries(results);
  const readyEntries = results.filter(
    ([, p]) => p.configured && p.anthropic_check?.ok === true
  );
  const readyProviders = readyEntries.map(([slug]) => slug);
  const readyWorkerNames = readyEntries.map(([, p]) => p.suggested_worker_name);
  const unverifiedProviders = results
    .filter(([, p]) => p.configured && p.anthropic_check?.ok === null)
    .map(([slug]) => slug);
  const customProviders = results
    .filter(([, p]) => p.is_custom)
    .map(([slug]) => slug);

  return {
    isError: !claudeAvailable && !grokAvailable && !cursorAvailable && !devinAvailable,
    text: JSON.stringify(
      {
        devin_bin: devinAvailable ? devinBin : null,
        devin_version: devinAvailable ? (devinVer.stdout || devinVer.stderr).trim() : null,
        cursor_bin: cursorAvailable ? cursorBin : null,
        cursor_version: cursorAvailable ? (cursorVer.stdout || cursorVer.stderr).trim() : null,
        grok_bin: grokAvailable ? grokBin : null,
        grok_version: grokAvailable ? (grokVer.stdout || grokVer.stderr).trim() : null,
        claude_bin: claudeBin,
        claude_version: (ver.stdout || ver.stderr).trim(),
        env_file: getEnvFilePath(),
        env_file_exists: existsSync(getEnvFilePath()),
        ready_providers: readyProviders,
        ready_worker_names: readyWorkerNames,
        unverified_providers: unverifiedProviders,
        builtin_providers: Object.keys(BUILTIN_PROVIDERS),
        custom_providers_discovered: customProviders,
        providers: providersObj,
      },
      null,
      2
    ),
  };
}

export async function assertProviderReady(cfg,{refreshAccount=false}={}) {
  if (cfg.disabledByConfig) throw new Error("PROVIDER_DISABLED");
  const [bin,auth,env] = ({
    "grok-oauth":[resolveGrokBin,checkGrokOAuthStatus,buildGrokEnv],
    "cursor-oauth":[resolveCursorBin,checkCursorOAuthStatus,buildCursorEnv],
    "devin-oauth":[resolveDevinBin,checkDevinOAuthStatus,buildDevinEnv],
  })[cfg.provider] ?? [resolveClaudeBin,checkClaudeOAuthStatus];
  const oauth=cfg.authMode==="oauth";
  const entry=readProbeCache()[cfg.provider];
  if(oauth || entry?.expires>Date.now()) {
    const path=bin();
    if(!path) throw Error("PROVIDER_BLOCKED missing CLI");
    const version=await readVersion(path,env);
    if(version.exitCode!==0) throw Error("PROVIDER_BLOCKED version check failed");
    const fp=capability(cfg,path,version);
    if(oauth) {
      // A preflight may have sampled the previous login before this request.
      // Share the concurrency bound, never the in-flight identity result.
      const status=refreshAccount
        ? await sharedProbe(Symbol("session identity"),()=>auth(path))
        : await cachedProbe(cfg.provider,fp,()=>auth(path),45000,x=>x.logged_in);
      if(!status.logged_in) throw Error("PROVIDER_BLOCKED "+(status.status ?? "not logged in"));
      return status;
    }
    const current=readProbeCache()[cfg.provider];
    if(!fresh(current,fp)) throw Error("PROVIDER_STALE. Verify this CLI version before dispatch.");
    if(current.result.http_status===429) throw Error("PROVIDER_LIMITED");
    if(current.result.ok!==true) throw Error("PROVIDER_BLOCKED");
    return current.result;
  }
  if (!cfg.configured) {
    throw new Error(
      `Provider "${cfg.provider}" (${cfg.envPrefix}) is missing required config fields: ${cfg.missingFields.join(", ")}. Update ${cfg.envFile} (hot-reloaded on next call, no restart needed).`
    );
  }
  throw Error('PROVIDER_UNVERIFIED. Run coding-bridge status --args \'{"verify_new":true}\' before dispatch.');
}
