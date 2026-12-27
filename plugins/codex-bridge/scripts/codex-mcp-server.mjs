#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio server bridging Antigravity (and /swarm workers)
 * to the local OpenAI Codex CLI authenticated via ChatGPT OAuth (`codex login`).
 */

import { inSession } from "./lib/sessions.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { TIMEOUT_SCHEMA } from "./lib/process.mjs";
import { handleCodexStatus } from "./lib/diagnostics.mjs";
import { VALID_REASONING_EFFORTS, handleCodexRun, handleCodexReply, handleCodexGenerateImage, handleCodexReview } from "./lib/requests.mjs";
import { handleCodexStart, handleCodexJobs, handleCodexLog, handleCodexCancel } from "./lib/jobs.mjs";

const SERVER_INFO = {
  name: "codex-bridge",
  version: "1.2.0",
};

const TOOLS = [
  {
    name: "codex_status",
    description:
      "Check local OpenAI Codex CLI availability, version, and ChatGPT OAuth login status.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "codex_run",
    description:
      "Synchronously run a new OpenAI Codex coding/research task using the local ChatGPT OAuth session (`codex exec`), blocking until exit. Reserve for CLI calls (`~/.local/bin/codex-bridge run` inside isolated `/swarm` workers, since native `/swarm` workers do not have MCP tools) or MCP-enabled background subagents; from the main coordinator turn prefer non-blocking `codex_start` + `codex_jobs`/`codex_log`/`codex_cancel` so follow-up user messages are never blocked. Use `thread_id` with `codex_reply` for follow-ups when login identity can be verified. A response with resumable=false requires a new run.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description:
            "Clear, self-contained task instructions for Codex, including owned files, constraints, and verification commands.",
        },
        cwd: {
          type: "string",
          description:
            "Absolute path to the repository or Swarm worker working copy directory.",
        },
        sandbox: {
          type: "string",
          enum: ["workspace-write", "read-only", "danger-full-access"],
          default: "read-only",
          description:
            "Codex sandbox mode. Use 'workspace-write' for coding workers and 'read-only' for investigators/reviewers.",
        },
        model: {
          type: "string",
          description:
            "Optional Codex model override (omit to use the user's configured default in ~/.codex/config.toml).",
        },
        speed: { type: "string", enum: ["fast","standard"] },
        allow_web_search: { type: "boolean" },
        strict_config: { type: "boolean" },
        profile: { type: "string" },
        output_schema: { type: "string" },
        reasoning_effort: {
          type: "string",
          enum: VALID_REASONING_EFFORTS,
          description: "Optional Codex reasoning effort override.",
        },
        skip_git_repo_check: {
          type: "boolean",
          default: true,
          description: "Allow running outside a Git repository (default true).",
        },
        ephemeral: {
          type: "boolean",
          default: false,
          description:
            "If true, do not persist the Codex thread (disables `codex_reply`). Default false.",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional image file paths (absolute or relative to `cwd`) attached via `codex exec -i` for visual inspection, reference, or editing.",
        },
        timeout_seconds: TIMEOUT_SCHEMA,
      },
      required: ["prompt", "cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_reply",
    description:
      "Synchronously continue an existing Codex thread returned by `codex_run` or `codex_generate_image`, blocking until exit. From the main coordinator turn prefer `codex_start` with `action: 'reply'`, or delegate to an isolated `/swarm` worker using CLI `~/.local/bin/codex-bridge reply` (native `/swarm` workers do not have MCP tools).",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: {
          type: "string",
          description: "The `thread_id` returned by a previous `codex_run` or `codex_generate_image` call.",
        },
        prompt: {
          type: "string",
          description: "Follow-up instructions or verifier feedback for Codex.",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the same workspace directory.",
        },
        model: {
          type: "string",
          description: "Optional Codex model override.",
        },
        speed: { type: "string", enum: ["fast","standard"] },
        allow_web_search: { type: "boolean" },
        strict_config: { type: "boolean" },
        profile: { type: "string" },
        sandbox: { type: "string", enum: ["workspace-write","read-only","danger-full-access"] },
        reasoning_effort: {
          type: "string",
          enum: VALID_REASONING_EFFORTS,
          description: "Optional Codex reasoning effort override.",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional image file paths (absolute or relative to `cwd`) attached via `codex exec resume -i`.",
        },
        timeout_seconds: TIMEOUT_SCHEMA,
      },
      required: ["thread_id", "prompt", "cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_generate_image",
    description:
      "Synchronously generate or edit a raster image using Codex CLI's built-in `image_gen` tool (ChatGPT OAuth, no OPENAI_API_KEY needed), blocking until exit. From the main coordinator turn prefer `codex_start` with `action: 'generate_image'`, or delegate to an isolated `/swarm` worker using CLI `~/.local/bin/codex-bridge generate-image` (native `/swarm` workers do not have MCP tools).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description:
            "Detailed visual description or image-editing instructions.",
        },
        cwd: {
          type: "string",
          description:
            "Absolute path to the workspace or Swarm worker directory.",
        },
        output_path: {
          type: "string",
          description:
            "Destination path for the saved image (absolute or relative to `cwd`, e.g. 'assets/hero.png'). Parent directories are created automatically.",
        },
        size: {
          type: "string",
          default: "auto",
          description:
            "Target image size (e.g. '1024x1024', '1536x1024', '1024x1536', '2048x2048', '2048x1152', '3840x2160', '2160x3840', or 'auto').",
        },
        transparent: {
          type: "boolean",
          default: false,
          description:
            "If true, request a transparent background and preserve alpha channel.",
        },
        reference_images: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional reference or source image paths (absolute or relative to `cwd`) passed via `-i` for style consistency or editing.",
        },
        overwrite: {
          type: "boolean",
          default: true,
          description:
            "Allow overwriting `output_path` if it already exists (default true).",
        },
        model: {
          type: "string",
          description: "Optional Codex model override.",
        },
        speed: { type: "string", enum: ["fast","standard"] },
        allow_web_search: { type: "boolean" },
        strict_config: { type: "boolean" },
        profile: { type: "string" },
        output_schema: { type: "string" },
        reasoning_effort: {
          type: "string",
          enum: VALID_REASONING_EFFORTS,
          default: "low",
          description:
            "Optional Codex reasoning effort override (defaults to 'low' for fast image generation).",
        },
        timeout_seconds: TIMEOUT_SCHEMA,
      },
      required: ["prompt", "cwd", "output_path"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_review",
    description:
      "Synchronously run an independent read-only code review with OpenAI Codex, blocking until exit. Inside an isolated `/swarm` worker use CLI `~/.local/bin/codex-bridge review` (native `/swarm` workers do not have MCP tools); from the main coordinator turn prefer `codex_start` with `action: 'review'`.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the Git repository or working copy.",
        },
        target: {
          type: "string",
          enum: ["uncommitted", "base", "commit"],
          default: "uncommitted",
          description: "Diff scope to review.",
        },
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
            "Optional custom review instructions (e.g., adversarial security/concurrency review).",
        },
        model: {
          type: "string",
          description: "Optional Codex model override.",
        },
        speed: { type: "string", enum: ["fast","standard"] },
        allow_web_search: { type: "boolean" },
        strict_config: { type: "boolean" },
        profile: { type: "string" },
        dry_run: { type: "boolean" },
        reasoning_effort: {
          type: "string",
          enum: VALID_REASONING_EFFORTS,
          description: "Optional Codex reasoning effort override.",
        },
        timeout_seconds: TIMEOUT_SCHEMA,
      },
      required: ["cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_start",
    description:
      "Launch an asynchronous background Codex job (`action`: 'run', 'reply', 'review', or 'generate_image') and return `job_id` immediately without blocking the coordinator turn. Inspect status/results with `codex_jobs`, stream progress with `codex_log`, and stop with `codex_cancel`.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["run", "reply", "review", "generate_image", "generate-image"],
          default: "run",
          description: "Codex operation to execute in the background (default 'run').",
        },
        prompt: {
          type: "string",
          description: "Task instructions, reply follow-up, image prompt, or optional custom review focus.",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the repository or Swarm worker working copy directory.",
        },
        thread_id: {
          type: "string",
          description: "Existing `thread_id` (required when `action` is 'reply').",
        },
        sandbox: {
          type: "string",
          enum: ["workspace-write", "read-only", "danger-full-access"],
          description: "Codex sandbox mode ('read-only' default for run/review; 'workspace-write' for coding or generate_image).",
        },
        model: { type: "string", description: "Optional Codex model override." },
        speed: { type: "string", enum: ["fast", "standard"] },
        allow_web_search: { type: "boolean" },
        strict_config: { type: "boolean" },
        profile: { type: "string" },
        output_schema: { type: "string" },
        reasoning_effort: {
          type: "string",
          enum: VALID_REASONING_EFFORTS,
          description: "Optional Codex reasoning effort override.",
        },
        skip_git_repo_check: { type: "boolean", default: true },
        ephemeral: { type: "boolean", default: false },
        images: { type: "array", items: { type: "string" } },
        output_path: {
          type: "string",
          description: "Destination image path (required when `action` is 'generate_image').",
        },
        size: { type: "string", default: "auto" },
        transparent: { type: "boolean", default: false },
        reference_images: { type: "array", items: { type: "string" } },
        overwrite: { type: "boolean", default: true },
        target: {
          type: "string",
          enum: ["uncommitted", "base", "commit"],
          default: "uncommitted",
          description: "Diff scope when `action` is 'review'.",
        },
        base_branch: { type: "string" },
        commit_sha: { type: "string" },
        timeout_seconds: TIMEOUT_SCHEMA,
      },
      required: ["cwd"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_jobs",
    description:
      "Non-blocking inspection of background Codex jobs started via `codex_start`. Pass `job_id` to inspect a specific job (including its final `result` once finished), or omit `job_id` to list recent jobs.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Optional job ID returned by `codex_start` to inspect a single job.",
        },
        status: {
          type: "string",
          enum: ["all", "running", "cancelling", "completed", "failed", "cancelled", "timed_out"],
          default: "all",
          description: "Filter when listing jobs.",
        },
        include_result: {
          type: "boolean",
          description: "Include full finished result payload (default true when `job_id` is given, false when listing).",
        },
        limit: {
          type: "number",
          default: 50,
          description: "Maximum jobs to return when listing (1–200).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "codex_log",
    description:
      "Read live or final stdout, stderr, or parsed JSONL progress events from a background Codex job without blocking.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Job ID returned by `codex_start`.",
        },
        stream: {
          type: "string",
          enum: ["combined", "stdout", "stderr", "events"],
          default: "combined",
          description: "Log view to return (default 'combined').",
        },
        offset: {
          type: "number",
          description: "Optional byte offset (for stdout/stderr) or event index (for events) for incremental reads.",
        },
        tail_lines: {
          type: "number",
          default: 100,
          description: "Number of trailing lines/events when `offset` is omitted (1–2000).",
        },
        max_chars: {
          type: "number",
          default: 16000,
          description: "Maximum characters returned (256–64000).",
        },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_cancel",
    description:
      "Cancel a running background Codex job cleanly without blocking. Safe and idempotent on already-finished jobs.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Job ID returned by `codex_start`.",
        },
        force: {
          type: "boolean",
          default: false,
          description: "If true, immediately force-terminate the underlying process tree instead of waiting for graceful shutdown.",
        },
        reason: {
          type: "string",
          description: "Optional reason recorded in job metadata.",
        },
      },
      required: ["job_id"],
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
  if(args.dry_run!==undefined && (typeof args.dry_run!=="boolean" ||
      !["review","run","codex_run","codex_review"].includes(toolName))) throw Error("UNSUPPORTED_DRY_RUN");
  if (toolName === "codex_status" || toolName === "status") {
    return handleCodexStatus();
  }
  if (toolName === "codex_run" || toolName === "run") {
    return inSession(args, false, handleCodexRun);
  }
  if (toolName === "codex_reply" || toolName === "reply") {
    return inSession(args, true, handleCodexReply);
  }
  if (
    toolName === "codex_generate_image" ||
    toolName === "generate-image" ||
    toolName === "generate_image"
  ) {
    if (args.sandbox !== undefined && args.sandbox !== "workspace-write") throw new Error("INVALID_SANDBOX");
    return inSession({...args,sandbox:"workspace-write"},false,handleCodexGenerateImage);
  }
  if (toolName === "codex_review" || toolName === "review") {
    return handleCodexReview(args);
  }
  if (toolName === "codex_start" || toolName === "start") {
    return handleCodexStart(args);
  }
  if (toolName === "codex_jobs" || toolName === "jobs") {
    return handleCodexJobs(args);
  }
  if (toolName === "codex_log" || toolName === "log") {
    return handleCodexLog(args);
  }
  if (toolName === "codex_cancel" || toolName === "cancel") {
    return handleCodexCancel(args);
  }
  return null;
}

async function handleRequest(msg) {
  const { id, method, params } = msg;

  // Notifications have no id; never send a response.
  if (id === undefined || id === null) {
    return;
  }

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
      const args = params?.arguments || {};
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

function parseCliFlags(toolName, args) {
  const sources=["--args","--args-file"];
  const options=new Map([
    ["status",[...sources,"--brief","--json"]],
    ["doctor",["--offline","--json"]],
    ["models",["--model","--json"]],
    ["run",[...sources,"--dry-run"]],
    ["review",[...sources,"--dry-run"]],
    ["reply",sources],
    ["generate-image",sources],
    ["generate_image",sources],
    ["start",sources],
    ["jobs",sources],
    ["log",sources],
    ["cancel",sources],
  ]);
  const allowed=options.get(toolName);
  if(!allowed) throw Error("Unknown tool: "+toolName);
  const flags=new Map();
  for(let i=0;i<args.length;i++) {
    const flag=args[i];
    if(!allowed.includes(flag) || flags.has(flag)) throw Error("Unsupported or repeated option "+flag);
    if(sources.includes(flag) || flag==="--model") {
      const value=args[++i];
      if(!value?.trim() || value.startsWith("-")) throw Error("Missing value for "+flag);
      flags.set(flag,value);
    } else flags.set(flag,true);
  }
  if(flags.has("--args") && flags.has("--args-file")) throw Error("Choose --args or --args-file");
  if(flags.has("--brief") && (flags.has("--json") || flags.has("--args") || flags.has("--args-file"))) throw Error("Choose --brief or --json");
  return flags;
}

function readOptionalStdin(timeoutMs) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", finish);
      process.stdin.off("error", finish);
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onData = (chunk) => chunks.push(chunk);
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.on("data", onData);
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    process.stdin.resume();
  });
}

async function runCliMode(cliArgs) {
  const toolName = TOOLS.some(t=>t.name===cliArgs[0]) ? cliArgs[0].slice("codex_".length) : cliArgs[0];
  if (!toolName || toolName === "--help" || toolName === "-h") {
    if(cliArgs.length>1) throw Error("Unsupported arguments after help");
    process.stdout.write(
      [
        "Usage: codex-bridge <status [--brief|--json]|doctor [--offline] [--json]|models [--model ID] [--json]>",
        "       codex-bridge <run [--dry-run]|reply|generate-image|review [--dry-run]|start|jobs|log|cancel> [--args '<json>' | --args-file <path> | stdin JSON]",
        "Also accepts full MCP tool names: codex_status, codex_run, codex_reply, codex_generate_image, codex_review, codex_start, codex_jobs, codex_log, codex_cancel.",
      ].join("\n") + "\n"
    );
    return void (process.exitCode = 0);
  }

  const flags=parseCliFlags(toolName,cliArgs.slice(1));
  if (toolName === "models" || toolName === "doctor" || flags.has("--brief")) {
    const { resolveCodexBin, catalog, readCachedCodexModels, isExecutableFile } = await import("./lib/capabilities.mjs");
    const models = toolName === "models" ? await catalog() : readCachedCodexModels();
    const model = flags.get("--model");
    const bin = resolveCodexBin();
    if(toolName==="doctor" && !isExecutableFile(bin)) {
      const recovery="Install Codex or correct CODEX_BIN, then run all-in-1-swarm refresh-binaries";
      console.log(flags.has("--json") ? JSON.stringify({ok:false,bin,error:"CODEX_BIN_UNAVAILABLE",recovery}) :
        "Codex executable unavailable at "+bin+". "+recovery);
      process.exitCode=1;
      return;
    }
    console.log(toolName === "models" ? JSON.stringify(models.filter(m => !model || m.slug === model)) :
      flags.has("--json") ? JSON.stringify({bin,models:models.length,offline:true}) :
      "Codex  "+bin+"  |  "+models.length+" cached models  |  offline");
    return;
  }
  let rawJson = "";
  if (flags.has("--args")) {
    rawJson = flags.get("--args");
  } else if (flags.has("--args-file")) {
    rawJson = readFileSync(flags.get("--args-file"), "utf8");
    if(!rawJson.trim()) throw Error("Expected JSON in --args-file");
  } else if (toolName === "jobs" && !process.stdin.isTTY) {
    rawJson = await readOptionalStdin(200);
  } else if (toolName!=="status" && !process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
    }
    rawJson = Buffer.concat(chunks).toString("utf8");
  }

  let parsedArgs = {};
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

  try {
    if (flags.has("--dry-run")) parsedArgs.dry_run = true;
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
        process.stderr.write(`[codex-bridge] unhandled error: ${err.stack || err}\n`);
      });
  });
}
