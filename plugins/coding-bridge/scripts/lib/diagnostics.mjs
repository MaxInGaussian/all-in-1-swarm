import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROBE_TIMEOUT_SEC, runProcess } from "./process.mjs";
import { BUILTIN_PROVIDERS, getEnvFilePath, discoverAllProviders } from "./config.mjs";
import { fresh, boundedMap, configFingerprint, readProbeCache, writeProbeCache } from "./cache.mjs";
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

function dispatchFingerprint(cfg,bin) {
  const stat=bin && statSync(bin,{throwIfNoEntry:false});
  return configFingerprint({...cfg,cliVersion:[bin,stat?.mtimeMs,stat?.size]});
}

export function validateProbeControls(input) {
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
  let cacheDirty = false;
  async function cached(key, fingerprint, probe, ttl, ok) {
    if (fresh(cache[key],fingerprint)) return cache[key].result;
    const result = await probe();
    cache[key] = {fingerprint,result,expires:Date.now()+(ok(result) ? ttl : 20000)};
    cacheDirty = true;
    return result;
  }
  async function inspect([slug, bin, auth, env, list]) {
    const cfg = allProviders.get(slug);
    const enabled = cfg && !cfg.disabledByConfig;
    const missing = {exitCode:-1,stdout:"",stderr:""};
    if (!bin || (!enabled && !(slug === "claude-oauth" && [...allProviders.values()].some(c => c.authMode !== "oauth" && c.configured))))
      return [missing,{logged_in:false},[]];
    const version = await runProcess(bin,["--version"],{cwd:homedir(),env:env?.(),timeoutSec:PROBE_TIMEOUT_SEC});
    if (!enabled || version.exitCode !== 0) return [version,{logged_in:false},[]];
    const fp = configFingerprint({...cfg,cliVersion:[bin,version.stdout,version.stderr]});
    const status = await cached(slug,fp,()=>auth(bin),45000,x=>x.logged_in);
    cache[slug].dispatch=dispatchFingerprint(cfg,bin);
    const models = list && status.logged_in ? await cached(slug+"-models",fp,()=>list(bin),1800000,x=>x.length) : [];
    return [version,status,models];
  }
  const [[ver,oauthStatus],[grokVer,grokStatus],[cursorVer,cursorStatus,cursorModels],
    [devinVer,devinStatus,devinModels]] = await boundedMap([
      ["claude-oauth",claudeBin,checkClaudeOAuthStatus],
      ["grok-oauth",grokBin,checkGrokOAuthStatus,buildGrokEnv],
      ["cursor-oauth",cursorBin,checkCursorOAuthStatus,buildCursorEnv,listCursorModels],
      ["devin-oauth",devinBin,checkDevinOAuthStatus,buildDevinEnv,listDevinModels],
    ],inspect);
  const doPing = input?.ping === true;
  const verifyNew = input?.verify_new !== false;
  const claudeAvailable = ver.exitCode === 0;
  const grokAvailable = grokVer?.exitCode === 0;
  const cursorAvailable = cursorVer?.exitCode === 0;
  const devinAvailable = devinVer?.exitCode === 0;
  const entries = [...allProviders.values()];
  const results = await boundedMap(entries,async (cfg) => {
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
        ping = await pingEndpoint(cfg.baseUrl);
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
        const fp = configFingerprint({...cfg,cliVersion:[claudeBin,ver.stdout,ver.stderr]});
        const cachedEntry = cache[cfg.provider];
        if (!forceVerify && fresh(cachedEntry,fp)) {
          anthropicCheck = {
            ...cachedEntry.result,
            cached: true,
          };
        } else if (verifyNew || forceVerify) {
          const probe = await probeAnthropicEndpoint(cfg);
          anthropicCheck = { ...probe, cached: false };
          cache[cfg.provider] = {fingerprint:fp,result:probe,dispatch:dispatchFingerprint(cfg,claudeBin),expires:Date.now()+(probe.ok ? 43200000 : 20000)};
          cacheDirty = true;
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
    });

  if (cacheDirty) {
    writeProbeCache(cache);
  }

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

export async function assertProviderReady(cfg) {
  if (cfg.disabledByConfig) throw new Error("PROVIDER_DISABLED");
  const [bin,auth] = ({
    "grok-oauth":[resolveGrokBin,checkGrokOAuthStatus],
    "cursor-oauth":[resolveCursorBin,checkCursorOAuthStatus],
    "devin-oauth":[resolveDevinBin,checkDevinOAuthStatus],
  })[cfg.provider] ?? [resolveClaudeBin,checkClaudeOAuthStatus];
  const path=bin(), dispatch=dispatchFingerprint(cfg,path);
  const cache=readProbeCache(), entry=cache[cfg.provider];
  if (entry?.dispatch===dispatch && entry.expires>Date.now()) {
    const result=entry.result;
    if(result.http_status===429) throw Error("PROVIDER_LIMITED");
    if((cfg.authMode==="oauth" ? result.logged_in : result.ok)!==true) throw Error("PROVIDER_BLOCKED");
    return;
  }
  if(cfg.authMode==="oauth") {
    const result=await auth(path);
    cache[cfg.provider]={dispatch,result,expires:Date.now()+(result.logged_in?45000:20000)};
    writeProbeCache(cache);
    if(result.logged_in!==true) throw Error("PROVIDER_BLOCKED "+(result.status ?? "not logged in"));
    return;
  }

  if (!cfg.configured) {
    throw new Error(
      `Provider "${cfg.provider}" (${cfg.envPrefix}) is missing required config fields: ${cfg.missingFields.join(", ")}. Update ${cfg.envFile} (hot-reloaded on next call, no restart needed).`
    );
  }
  throw Error('PROVIDER_UNVERIFIED. Run coding-bridge status --args \'{"verify_new":true}\' before dispatch.');
}
