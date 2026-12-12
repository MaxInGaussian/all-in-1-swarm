#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio server bridging Antigravity (and /swarm workers) to:
 *   - Anthropic native OAuth (`claude login` -> `claude-oauth`)
 *   - xAI Grok native OAuth (`grok login` -> `grok-oauth`)
 *   - Cursor Agent CLI native OAuth (`cursor-agent login` -> `cursor-oauth`)
 *   - Devin CLI native OAuth (`devin auth login` -> `devin-oauth`)
 *   - Anthropic API (`anthropic`)
 *   - Artificial Analysis Top non-Big-3 providers with native Anthropic endpoints:
 *       xAI (`xai`), Z.ai/Zhipu (`glm`), MiniMax (`minimax`),
 *       DeepSeek (`deepseek`), Moonshot AI (`kimi`), Alibaba Cloud (`qwen`),
 *       Xiaomi MiMo (`mimo`), Tencent Hunyuan 4 (`hy4`)
 *   - OpenRouter (`openrouter`, Bearer auth mode)
 *   - Any custom `<PREFIX>_*` Anthropic-compatible provider auto-discovered from
 *     ~/.config/coding-bridge.env (`_BASE_URL`, `_API_KEY`, `_MODEL`, `_MODEL_EFFORT`,
 *     optional `_AUTH_MODE=api_key|bearer`, `_ROLE`).
 */

import { inSession } from "./lib/sessions.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { TIMEOUT_SCHEMA } from "./lib/process.mjs";
import { VALID_EFFORTS } from "./lib/config.mjs";
import { handleBridgeStatus,validateProbeControls } from "./lib/diagnostics.mjs";
import { handleAgentRun, handleAgentReply } from "./lib/requests.mjs";
import { handleAgentReview } from "./lib/review.mjs";

const SERVER_INFO = {
  name: "coding-bridge",
  version: "1.6.0",
};

const TOOLS = [
  {
    name: "coding_bridge_status",
    description:
      "Hot-discover all 14 built-in providers (`claude-oauth` via `claude login`, `grok-oauth` via `grok login`, `cursor-oauth` via `cursor-agent login`, `devin-oauth` via `devin auth login`, `anthropic`, `xai`, `glm`, `minimax`, `deepseek`, `kimi`, `qwen`, `mimo`, `hy4`, `openrouter`) plus any custom `<PREFIX>_*` Anthropic-compatible providers from ~/.config/coding-bridge.env. On first sight of any newly configured/changed API provider (when `verify_new` is true, default), runs a fast 16-token Anthropic `/v1/messages` handshake probe and caches verified providers.",
    inputSchema: {
      type: "object",
      properties: {
        verify_new: {
          type: "boolean",
          default: true,
          description:
            "If true (default), probe enabled, configured API providers with new or expired evidence. Success is cached for 12 hours and failure for 20 seconds.",
        },
        force_verify: {
          type: "boolean",
          default: false,
          description:
            "If true, bypass the probe cache and re-verify all configured API providers against their Anthropic `/v1/messages` endpoint.",
        },
        ping: {
          type: "boolean",
          default: false,
          description:
            "If true, also measure raw HTTPS reachability/latency for enabled, configured API providers only.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "coding_agent_run",
    description:
      "Run a coding or research task using any ready built-in provider (`'claude-oauth'`, `'grok-oauth'`, `'cursor-oauth'`, `'devin-oauth'`, `'anthropic'`, `'xai'`, `'glm'`, `'minimax'`, `'deepseek'`, `'kimi'`, `'qwen'`, `'mimo'`, `'hy4'`, `'openrouter'`) or any custom `<PREFIX>_*` provider discovered from ~/.config/coding-bridge.env via `grok -p` for Grok OAuth, `cursor-agent -p` for Cursor OAuth, `devin -p` for Devin OAuth, or isolated `claude -p` for other providers. Use `session_id` for `coding_agent_reply` only when the response does not mark the session non-resumable.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          description:
            "Target provider slug (built-in: 'claude-oauth', 'grok-oauth', 'cursor-oauth', 'devin-oauth', 'anthropic', 'xai', 'glm', 'minimax', 'deepseek', 'kimi', 'qwen', 'mimo', 'hy4', 'openrouter'; aliases include 'cursor'/'cursor-agent' and 'devin'/'devin-cli'; or any custom prefix defined in ~/.config/coding-bridge.env). Call `coding_bridge_status` to list ready providers.",
        },
        prompt: {
          type: "string",
          description:
            "Clear, self-contained task instructions including owned files, constraints, and verification commands.",
        },
        cwd: {
          type: "string",
          description:
            "Absolute path to the repository or Swarm worker working copy directory.",
        },
        mode: {
          type: "string",
          enum: ["edit", "read-only", "readonly", "accept-edits"],
          default: "readonly",
          description:
            "Execution permission mode: 'edit' (full non-interactive coding + tests), 'readonly' (read/search/git-diff only), or 'accept-edits' (file edits only, no shell).",
        },
        model: {
          type: "string",
          description:
            "Optional model override (defaults to the provider's `<PREFIX>_MODEL`, or the respective CLI default for OAuth providers).",
        },
        effort: {
          type: "string",
          enum: ["none", "minimal", ...VALID_EFFORTS],
          description:
            "Optional reasoning effort override (low, medium, high, xhigh, max; Grok also supports none and minimal; Cursor and Devin encode effort in the model slug and ignore this). Defaults to `<PREFIX>_MODEL_EFFORT` if set in ~/.config/coding-bridge.env.",
        },
        ephemeral: {
          type: "boolean",
          default: false,
          description:
            "If true, do not persist the session (disables `coding_agent_reply`). Unsupported by grok-oauth, cursor-oauth, and devin-oauth. Default false.",
        },
        allow_web_search: {
          type: "boolean",
          default: false,
          description:
            "Keep false (default) so web search stays on Antigravity's native Google Search via Swarm board messages instead of external providers. Set true only if explicitly requested.",
        },
        timeout_seconds: TIMEOUT_SCHEMA,
      },
      required: ["provider", "prompt", "cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "coding_agent_reply",
    description:
      "Continue an existing session returned by `coding_agent_run` on the same provider (built-in or custom) without losing context.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          description: "Same provider slug used in the original `coding_agent_run` call.",
        },
        session_id: {
          type: "string",
          description: "The `session_id` returned by `coding_agent_run`.",
        },
        prompt: {
          type: "string",
          description: "Follow-up instructions or verifier feedback.",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the same workspace directory.",
        },
        mode: {
          type: "string",
          enum: ["edit", "read-only", "readonly", "accept-edits"],
          description: "Inherits the session mode. Only narrower permissions are accepted.",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        effort: {
          type: "string",
          enum: ["none", "minimal", ...VALID_EFFORTS],
          description:
            "Optional reasoning effort override (low, medium, high, xhigh, max; Grok also supports none and minimal; Cursor and Devin encode effort in the model slug and ignore this). Defaults to `<PREFIX>_MODEL_EFFORT` if set.",
        },
        allow_web_search: {
          type: "boolean",
          default: false,
          description:
            "Keep false (default) so web search stays on Antigravity's native Google Search.",
        },
        timeout_seconds: TIMEOUT_SCHEMA,
      },
      required: ["provider", "session_id", "prompt", "cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "coding_agent_review",
    description:
      "Run an independent read-only code review using any ready built-in or custom provider (ideal for Swarm @verifier cross-model auditing).",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          description:
            "Reviewer provider slug (e.g. 'claude-oauth', 'grok-oauth', 'cursor-oauth', 'devin-oauth', 'anthropic', 'xai', 'glm', 'minimax', 'deepseek', 'kimi', 'qwen', 'mimo', 'hy4', 'openrouter', or any custom provider).",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the Git repository or working copy.",
        },
        target: {
          type: "string",
          enum: ["uncommitted", "base", "commit", "range"],
        },
        base_sha: { type: "string" },
        head_sha: { type: "string" },
        expected_diff_sha256: { type: "string" },
        require_complete: { type: "boolean" },
        base_branch: {
          type: "string",
          description: "Base branch name (required when target is 'base').",
        },
        commit_sha: {
          type: "string",
          description: "Commit SHA (required when target is 'commit').",
        },
        prompt: {
          type: "string",
          description:
            "Optional custom review instructions (e.g., security, concurrency, or edge cases).",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        effort: {
          type: "string",
          enum: ["none", "minimal", ...VALID_EFFORTS],
          description:
            "Optional reasoning effort override (low, medium, high, xhigh, max; Grok also supports none and minimal; Cursor and Devin encode effort in the model slug and ignore this). Defaults to `<PREFIX>_MODEL_EFFORT` if set.",
        },
        timeout_seconds: TIMEOUT_SCHEMA,
      },
      required: ["provider", "cwd"],
      additionalProperties: false,
    },
  },
];

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

async function dispatchTool(toolName, args) {
  if(Object.hasOwn(args,"dry_run")) throw Error("Unsupported option dry_run");
  if (toolName === "coding_bridge_status" || toolName === "status") {
    return handleBridgeStatus(args);
  }
  if (toolName === "coding_agent_run" || toolName === "run") {
    return inSession(args, false, handleAgentRun);
  }
  if (toolName === "coding_agent_reply" || toolName === "reply") {
    return inSession(args, true, handleAgentReply);
  }
  if (toolName === "coding_agent_review" || toolName === "review") {
    return handleAgentReview(args);
  }
  return null;
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      const requestedVersion = params?.protocolVersion;
      const protocolVersion =
        typeof requestedVersion === "string" && requestedVersion.startsWith("202")
          ? requestedVersion
          : "2025-03-26";
      sendResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const args = Object.hasOwn(params ?? {},"arguments") ? params.arguments : {};
      if (!args || typeof args!=="object" || Array.isArray(args)) {
        sendError(id,-32602,"Tool arguments must be a JSON object");
        return;
      }
      const res = await dispatchTool(toolName, args);
      if (!res) {
        sendError(id, -32601, `Unknown tool: ${toolName}`);
        return;
      }

      sendResult(id, {
        content: [{ type: "text", text: res.text }],
        isError: Boolean(res.isError),
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === "tools/call") {
      sendResult(id, {
        content: [{ type: "text", text: `Error: ${err.message}` }],
        isError: true,
      });
    } else {
      sendError(id, -32603, err.message || "Internal error");
    }
  }
}

async function readOptionalStdin(timeoutMs) {
  return new Promise((resolve,reject) => {
    const chunks = [];
    let gotData = false;
    let settled = false;

    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onEnd);
      process.stdin.pause();
      if(error) return reject(error);
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const onData = (chunk) => {
      gotData = true;
      chunks.push(chunk);
    };

    const onEnd = (err) => finish(err);

    const timer = setTimeout(() => {
      finish(gotData ? Error("Incomplete JSON on stdin") : null);
    }, timeoutMs);

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onEnd);
    process.stdin.resume();
  });
}

async function runCliMode(cliArgs) {
  const toolName = cliArgs[0];
  if (!toolName || toolName === "--help" || toolName === "-h") {
    if(cliArgs.length>1) throw Error("Unsupported arguments after help");
    process.stdout.write(
      [
        "Usage: coding-bridge <status [--brief|--json] [--stdin]|doctor [--offline]|run|reply|review> [--args '<json>' | --args-file <path> | stdin JSON]",
        "Also accepts full MCP tool names: coding_bridge_status, coding_agent_run, coding_agent_reply, coding_agent_review.",
      ].join("\n") + "\n"
    );
    return void (process.exitCode = 0);
  }

  let rawJson = "";
  const status=["coding_bridge_status","status"].includes(toolName);
  const isOptionalArgsTool=status || toolName==="doctor";
  const sources=["--args","--args-file","--stdin"];
  const allowed=new Set(toolName==="doctor" ? ["--offline","--json"] :
    status ? [...sources,"--offline","--brief","--json"] : sources);
  const flags=new Map();
  for(let i=1;i<cliArgs.length;i++) {
    const flag=cliArgs[i];
    if(!allowed.has(flag) || flags.has(flag)) throw Error("Unsupported or repeated option "+flag);
    if(flag==="--args" || flag==="--args-file") {
      const value=cliArgs[++i];
      if(!value?.trim() || value.startsWith("--")) throw Error("Missing value for "+flag);
      flags.set(flag,value);
    } else flags.set(flag,true);
  }
  if(sources.filter(k=>flags.has(k)).length>1)
    throw Error("Provide one JSON input via --args, --args-file or stdin");
  if(flags.has("--brief") && flags.has("--json")) throw Error("Choose --brief or --json");
  if (flags.has("--args")) {
    rawJson = flags.get("--args");
  } else if (flags.has("--args-file")) {
    rawJson = readFileSync(flags.get("--args-file"), "utf8");
    if(!rawJson.trim()) throw Error("Expected JSON in --args-file");
  } else if (!process.stdin.isTTY && toolName!=="doctor") {
    if (isOptionalArgsTool) {
      rawJson = await readOptionalStdin(flags.has("--stdin") ? 5000 : flags.has("--brief") ? 5 : 500);
    } else {
      const chunks = [];
      for await (const chunk of process.stdin) {
        chunks.push(chunk);
      }
      rawJson = Buffer.concat(chunks).toString("utf8");
    }
  }

  if(flags.has("--stdin") && !rawJson.trim()) throw Error("Expected JSON on stdin");
  // A quiet pipe never authorizes probes, even if its writer is late.
  let parsedArgs = isOptionalArgsTool ? {verify_new:false} : {};
  if (rawJson.trim()) {
    try {
      parsedArgs = JSON.parse(rawJson);
      if (!parsedArgs || typeof parsedArgs !== "object" || Array.isArray(parsedArgs)) throw Error("Expected object");
    } catch (err) {
      process.stdout.write(
        JSON.stringify({ ok: false, error: `Invalid JSON arguments: ${err.message}` }, null, 2) + "\n"
      );
      return void (process.exitCode = 1);
    }
  }

  if(isOptionalArgsTool) {
    validateProbeControls(parsedArgs);
    parsedArgs.verify_new ??= false;
  }
  if (toolName === "doctor" || status && (flags.has("--brief") || flags.has("--offline"))) {
    const { discoverAllProviders } = await import("./lib/config.mjs");
    const providers = [...discoverAllProviders().values()].map(c => [c.provider,
      c.disabledByConfig ? "BLOCKED" : c.configured ? "CONFIGURED" : "UNKNOWN"]);
    console.log(flags.has("--json") ? JSON.stringify(Object.fromEntries(providers)) :
      providers.map(row => row.join("  ")).join("\n"));
    return;
  }
  try {
    const res = await dispatchTool(toolName, parsedArgs);
    if (!res) {
      process.stdout.write(
        JSON.stringify({ ok: false, error: `Unknown tool: ${toolName}` }, null, 2) + "\n"
      );
      return void (process.exitCode = 1);
    }
    process.stdout.write(`${res.text}\n`);
    return void (process.exitCode = res.isError ? 1 : 0);
  } catch (err) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: err.message || String(err) }, null, 2) + "\n"
    );
    return void (process.exitCode = 1);
  }
}

if (process.argv[2]) {
  runCliMode(process.argv.slice(process.argv[2] === "--cli" ? 3 : 2)).catch((err) => {
    process.stdout.write(
      JSON.stringify({ ok: false, error: err.message || String(err) }, null, 2) + "\n"
    );
    return void (process.exitCode = 1);
  });
} else {
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  // Natural shutdown lets pending requests and stdout writes drain.
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      sendError(null, -32700, `Parse error: ${err.message}`);
      return;
    }
    handleRequest(msg)
      .catch((err) => {
        process.stderr.write(`[coding-bridge] unhandled error: ${err.stack || err}\n`);
      });
  });
}
