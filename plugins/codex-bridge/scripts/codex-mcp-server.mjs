#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio server bridging Antigravity (and /swarm workers)
 * to the local OpenAI Codex CLI authenticated via ChatGPT OAuth (`codex login`).
 */

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const SERVER_INFO = {
  name: "codex-bridge",
  version: "1.1.0",
};

const IS_CLI_MODE = process.argv[2] === "--cli";
const DEFAULT_MCP_TIMEOUT_SEC = 6 * 60 * 60;
const MAX_MCP_TIMEOUT_SEC = 24 * 60 * 60;
const DEFAULT_CLI_TIMEOUT_SEC = 0; // 0 = no timeout in --cli mode
// Node schedules delays above its signed 32-bit timer limit after just 1 ms.
const MAX_TIMER_MS = 2_147_483_647;
const PROBE_TIMEOUT_SEC = 120;
const KILL_GRACE_MS = 30_000;
const TIMEOUT_SCHEMA = {
  type: "number",
  default: DEFAULT_MCP_TIMEOUT_SEC,
  description: `Worker timeout in seconds. MCP defaults to ${DEFAULT_MCP_TIMEOUT_SEC} (also for 0) and clamps positive values to 10–${MAX_MCP_TIMEOUT_SEC}. CLI defaults to 0 (unlimited) and clamps positive values to 10–${Math.floor(MAX_TIMER_MS / 1000)}.`,
};
const MAX_MESSAGE_CHARS = 32000;

function isExecutableFile(candidate) {
  try {
    accessSync(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return !statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function candidateBinNames(baseName) {
  if (process.platform !== "win32" || /\.(cmd|exe|bat)$/i.test(baseName)) {
    return [baseName];
  }
  return [`${baseName}.cmd`, `${baseName}.exe`, `${baseName}.bat`, baseName];
}

function findExecutableInDirs(names, dirs) {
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

function buildBasePathEnv() {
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

function buildEnv() {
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

function resolveCodexBin() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  const dirs = [
    ...(process.platform !== "win32" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
    join(homedir(), ".npm-global", "bin"),
    join(homedir(), ".local", "bin"),
    ...buildBasePathEnv().split(delimiter).filter(Boolean),
  ];
  return findExecutableInDirs(["codex"], dirs) || "codex";
}

function validateCwd(cwd) {
  if (!cwd || typeof cwd !== "string") {
    throw new Error("`cwd` is required and must be an absolute directory path.");
  }
  if (!isAbsolute(cwd)) {
    throw new Error(`\`cwd\` must be an absolute path, got: ${cwd}`);
  }
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    throw new Error(`\`cwd\` does not exist or is not a directory: ${cwd}`);
  }
  return cwd;
}

function clampTimeoutSec(val, { cliMode = IS_CLI_MODE } = {}) {
  const defaultSec = cliMode ? DEFAULT_CLI_TIMEOUT_SEC : DEFAULT_MCP_TIMEOUT_SEC;
  if (val === undefined || val === null) {
    return defaultSec;
  }
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    return defaultSec;
  }
  if (val === 0) {
    return cliMode ? 0 : DEFAULT_MCP_TIMEOUT_SEC;
  }
  const clampedMin = Math.max(10, Math.floor(val));
  return Math.min(clampedMin, cliMode ? Math.floor(MAX_TIMER_MS / 1000) : MAX_MCP_TIMEOUT_SEC);
}

function truncateText(str, maxChars = MAX_MESSAGE_CHARS) {
  if (!str || str.length <= maxChars) return str || "";
  const half = Math.floor(maxChars / 2) - 40;
  return `${str.slice(0, half)}\n\n...[truncated ${str.length - maxChars} chars]...\n\n${str.slice(-half)}`;
}

function quoteWindowsCmdArg(arg) {
  const s = String(arg);
  if (/[\r\n\0]/.test(s)) {
    throw new Error("Windows .cmd/.bat invocation cannot pass newline or NUL characters in CLI arguments.");
  }
  const escaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

function terminateChildProcess(child, force = false) {
  if (process.platform === "win32" && child.pid) {
    try {
      const killer = spawn(
        "taskkill",
        ["/PID", String(child.pid), "/T", ...(force ? ["/F"] : [])],
        { stdio: "ignore", windowsHide: true }
      );
      killer.unref();
    } catch {}
    return;
  }
  try {
    child.kill(force ? "SIGKILL" : "SIGTERM");
  } catch {}
}

function runProcess(bin, args, { cwd, stdinText, timeoutSec }) {
  return new Promise((resolve) => {
    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    let spawnBin = bin;
    let spawnArgs = args;
    const spawnOpts = {
      cwd,
      env: buildEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      ...(process.platform === "win32" ? { windowsHide: true } : {}),
    };

    if (isWinBatch) {
      try {
        const cmdLine = `"${[quoteWindowsCmdArg(bin), ...args.map(quoteWindowsCmdArg)].join(" ")}"`;
        spawnBin = process.env.ComSpec || "cmd.exe";
        spawnArgs = ["/d", "/s", "/c", cmdLine];
        spawnOpts.windowsVerbatimArguments = true;
      } catch (err) {
        resolve({
          exitCode: -1,
          stdout: "",
          stderr: `Process spawn error: ${err.message}`,
          timedOut: false,
        });
        return;
      }
    }

    const child = spawn(spawnBin, spawnArgs, spawnOpts);

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killTimer;

    const timer =
      typeof timeoutSec === "number" && timeoutSec > 0
        ? setTimeout(() => {
            timedOut = true;
            terminateChildProcess(child, false);
            killTimer = setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) {
                terminateChildProcess(child, true);
              }
            }, KILL_GRACE_MS).unref();
          }, timeoutSec * 1000)
        : null;

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({
        exitCode: -1,
        stdout,
        stderr: `${stderr}\nProcess spawn error: ${err.message}`.trim(),
        timedOut,
      });
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({
        exitCode: code ?? (signal ? -1 : 0),
        signal: signal || null,
        stdout,
        stderr,
        timedOut,
      });
    });

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(stdinText, "utf8");
    }
    child.stdin.end();
  });
}

function parseCodexJsonl(stdout) {
  let threadId = null;
  const agentMessages = [];
  const commands = [];
  const filesChanged = [];
  const errors = [];
  let usage = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }

    if (evt.type === "thread.started" && evt.thread_id) {
      threadId = evt.thread_id;
    } else if (evt.type === "turn.completed" && evt.usage) {
      usage = evt.usage;
    } else if (evt.type === "error" || evt.type === "turn.failed") {
      errors.push(evt.message || evt.error?.message || JSON.stringify(evt));
    } else if (evt.type === "item.completed" && evt.item) {
      const item = evt.item;
      if (item.type === "agent_message" && typeof item.text === "string") {
        agentMessages.push(item.text);
      } else if (item.type === "command_execution") {
        commands.push({
          command: item.command || "",
          exit_code: item.exit_code ?? null,
          status: item.status || "",
        });
      } else if (item.type === "file_change" && Array.isArray(item.changes)) {
        for (const ch of item.changes) {
          filesChanged.push(`${ch.kind || "edit"}: ${ch.path || ""}`);
        }
      }
    }
  }

  return { threadId, agentMessages, commands, filesChanged, errors, usage };
}

function formatCodexResult({ parsed, lastMessageFile, proc, cwd }) {
  let finalMessage = "";
  if (lastMessageFile && existsSync(lastMessageFile)) {
    try {
      finalMessage = readFileSync(lastMessageFile, "utf8").trim();
    } catch {}
  }
  if (!finalMessage && parsed.agentMessages.length > 0) {
    finalMessage = parsed.agentMessages[parsed.agentMessages.length - 1].trim();
  }

  const stderrLines = proc.stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.includes("failed to refresh available models"));

  const ok = !proc.timedOut && proc.exitCode === 0 && parsed.errors.length === 0;

  const payload = {
    ok,
    cwd,
    thread_id: parsed.threadId,
    exit_code: proc.exitCode,
    timed_out: proc.timedOut,
    final_message: truncateText(finalMessage),
    commands_run: parsed.commands.slice(-20),
    files_changed: [...new Set(parsed.filesChanged)].slice(0, 100),
    usage: parsed.usage,
  };

  if (parsed.errors.length > 0) {
    payload.errors = parsed.errors;
  }
  if (!ok && stderrLines.length > 0) {
    payload.stderr_tail = truncateText(stderrLines.slice(-25).join("\n"), 4000);
  }
  if (!ok && !finalMessage && proc.stdout.trim()) {
    payload.raw_stdout_tail = truncateText(proc.stdout.trim(), 4000);
  }

  return {
    isError: !ok,
    text: JSON.stringify(payload, null, 2),
  };
}

const VALID_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];

function appendCommonModelArgs(args, { model, reasoning_effort }) {
  if (model && typeof model === "string" && model.trim()) {
    args.push("-m", model.trim());
  }
  if (reasoning_effort && VALID_REASONING_EFFORTS.includes(reasoning_effort)) {
    args.push("-c", `model_reasoning_effort="${reasoning_effort}"`);
  }
}

function resolveImageInputs(images, cwd) {
  if (images === undefined || images === null) return [];
  if (!Array.isArray(images)) {
    throw new Error("`images` / `reference_images` must be an array of file paths.");
  }
  const resolved = [];
  for (const rawPath of images) {
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      throw new Error("Each image path must be a non-empty string.");
    }
    const trimmed = rawPath.trim();
    const absPath = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new Error(`Image file does not exist or is not a file: ${absPath}`);
    }
    resolved.push(absPath);
  }
  return resolved;
}

function appendImageArgs(args, resolvedImages) {
  for (const imgPath of resolvedImages) {
    args.push("-i", imgPath);
  }
}

async function probeImageInfo(filePath) {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    return { exists: false };
  }
  const info = {
    exists: true,
    file_size_bytes: statSync(filePath).size,
    width: null,
    height: null,
    format: null,
    has_alpha: null,
  };

  // Fast PNG IHDR fallback if sips is unavailable
  try {
    const buf = readFileSync(filePath);
    if (
      buf.length >= 26 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      info.format = "png";
      info.width = buf.readUInt32BE(16);
      info.height = buf.readUInt32BE(20);
      const colorType = buf[25];
      info.has_alpha = colorType === 4 || colorType === 6;
    }
  } catch {}

  if (existsSync("/usr/bin/sips")) {
    const res = await runProcess(
      "/usr/bin/sips",
      ["-g", "pixelWidth", "-g", "pixelHeight", "-g", "format", "-g", "hasAlpha", filePath],
      { cwd: dirname(filePath), timeoutSec: PROBE_TIMEOUT_SEC }
    );
    if (res.exitCode === 0) {
      const w = res.stdout.match(/pixelWidth:\s*(\d+)/);
      const h = res.stdout.match(/pixelHeight:\s*(\d+)/);
      const fmt = res.stdout.match(/format:\s*(\S+)/);
      const alpha = res.stdout.match(/hasAlpha:\s*(yes|no)/i);
      if (w) info.width = Number(w[1]);
      if (h) info.height = Number(h[1]);
      if (fmt) info.format = fmt[1];
      if (alpha) info.has_alpha = alpha[1].toLowerCase() === "yes";
    }
  }

  return info;
}

function readCachedCodexModels() {
  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  const cachePath = join(codexHome, "models_cache.json");
  if (!existsSync(cachePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(cachePath, "utf8"));
    const models = Array.isArray(raw?.models) ? raw.models : [];
    return models
      .filter((m) => m && m.visibility === "list" && m.slug)
      .map((m) => ({
        slug: m.slug,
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

async function handleCodexStatus() {
  const bin = resolveCodexBin();
  const [ver, login] = await Promise.all([
    runProcess(bin, ["--version"], { cwd: homedir(), timeoutSec: PROBE_TIMEOUT_SEC }),
    runProcess(bin, ["login", "status"], { cwd: homedir(), timeoutSec: PROBE_TIMEOUT_SEC }),
  ]);

  const statusText = (login.stdout || login.stderr).trim();
  const loggedIn =
    ver.exitCode === 0 &&
    login.exitCode === 0 &&
    /logged in/i.test(statusText) &&
    !/not logged in/i.test(statusText);

  return {
    isError: ver.exitCode !== 0,
    text: JSON.stringify(
      {
        codex_bin: bin,
        version: ver.stdout.trim() || ver.stderr.trim(),
        logged_in: loggedIn,
        login_status: statusText,
        available_models: readCachedCodexModels(),
      },
      null,
      2
    ),
  };
}

async function handleCodexRun(input) {
  const cwd = validateCwd(input.cwd);
  if (!input.prompt || typeof input.prompt !== "string" || !input.prompt.trim()) {
    throw new Error("`prompt` is required.");
  }

  const sandbox = ["workspace-write", "read-only", "danger-full-access"].includes(
    input.sandbox
  )
    ? input.sandbox
    : "workspace-write";
  const skipGitRepoCheck = input.skip_git_repo_check !== false;
  const ephemeral = input.ephemeral === true;
  const timeoutSec = clampTimeoutSec(input.timeout_seconds);
  const resolvedImages = resolveImageInputs(input.images, cwd);

  const tmpDir = mkdtempSync(join(tmpdir(), "codex-mcp-"));
  const lastMsgPath = join(tmpDir, "last-message.txt");

  try {
    const args = [
      "-a",
      "never",
      "exec",
      "--json",
      "-C",
      cwd,
      "-s",
      sandbox,
    ];
    // Place -i flags before -o so clap never treats positional `-` as an image path.
    appendImageArgs(args, resolvedImages);
    args.push("-o", lastMsgPath);
    if (skipGitRepoCheck) args.push("--skip-git-repo-check");
    if (ephemeral) args.push("--ephemeral");
    appendCommonModelArgs(args, input);
    args.push("-");

    const proc = await runProcess(resolveCodexBin(), args, {
      cwd,
      stdinText: input.prompt,
      timeoutSec,
    });
    const parsed = parseCodexJsonl(proc.stdout);
    return formatCodexResult({ parsed, lastMessageFile: lastMsgPath, proc, cwd });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function handleCodexReply(input) {
  const cwd = validateCwd(input.cwd);
  if (!input.thread_id || typeof input.thread_id !== "string" || !input.thread_id.trim()) {
    throw new Error("`thread_id` is required.");
  }
  if (!input.prompt || typeof input.prompt !== "string" || !input.prompt.trim()) {
    throw new Error("`prompt` is required.");
  }

  const skipGitRepoCheck = input.skip_git_repo_check !== false;
  const timeoutSec = clampTimeoutSec(input.timeout_seconds);
  const resolvedImages = resolveImageInputs(input.images, cwd);

  const tmpDir = mkdtempSync(join(tmpdir(), "codex-mcp-"));
  const lastMsgPath = join(tmpDir, "last-message.txt");

  try {
    const args = [
      "-a",
      "never",
      "exec",
      "resume",
      "--json",
    ];
    appendImageArgs(args, resolvedImages);
    args.push("-o", lastMsgPath);
    if (skipGitRepoCheck) args.push("--skip-git-repo-check");
    appendCommonModelArgs(args, input);
    args.push(input.thread_id.trim(), "-");

    const proc = await runProcess(resolveCodexBin(), args, {
      cwd,
      stdinText: input.prompt,
      timeoutSec,
    });
    const parsed = parseCodexJsonl(proc.stdout);
    if (!parsed.threadId) parsed.threadId = input.thread_id.trim();
    return formatCodexResult({ parsed, lastMessageFile: lastMsgPath, proc, cwd });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function handleCodexGenerateImage(input) {
  const cwd = validateCwd(input.cwd);
  if (!input.prompt || typeof input.prompt !== "string" || !input.prompt.trim()) {
    throw new Error("`prompt` is required.");
  }
  if (!input.output_path || typeof input.output_path !== "string" || !input.output_path.trim()) {
    throw new Error("`output_path` is required.");
  }

  const resolvedOutput = isAbsolute(input.output_path.trim())
    ? input.output_path.trim()
    : resolve(cwd, input.output_path.trim());

  const overwrite = input.overwrite !== false;
  if (!overwrite && existsSync(resolvedOutput)) {
    throw new Error(
      `Destination file already exists and overwrite=false: ${resolvedOutput}`
    );
  }

  mkdirSync(dirname(resolvedOutput), { recursive: true });

  const resolvedRefs = resolveImageInputs(input.reference_images, cwd);
  const size =
    typeof input.size === "string" && input.size.trim() ? input.size.trim() : "auto";
  const transparent = input.transparent === true;
  const timeoutSec = clampTimeoutSec(input.timeout_seconds);
  const reasoningEffort =
    input.reasoning_effort && VALID_REASONING_EFFORTS.includes(input.reasoning_effort)
      ? input.reasoning_effort
      : "low";

  const instructionLines = [
    "Generate or edit an image using ONLY your built-in `image_gen` tool (ChatGPT OAuth mode; NEVER fall back to scripts/image_gen.py or ask for OPENAI_API_KEY).",
    "",
    `Image prompt: ${input.prompt.trim()}`,
    `Target size: ${size}`,
    `Transparent background: ${transparent ? "YES — request a transparent background and preserve the alpha channel in the final saved file." : "No (standard opaque image unless specified in the prompt)."}`,
    resolvedRefs.length > 0
      ? `Reference images attached (${resolvedRefs.length}): ${resolvedRefs.join(", ")}. Follow them as visual reference / edit source according to the prompt.`
      : "Reference images: none.",
    "",
    `Save requirement: Copy the final generated image from $CODEX_HOME/generated_images/... directly to \`${resolvedOutput}\` (${overwrite ? "overwrite if it already exists" : "do not overwrite existing files"}). Keep the generated image intact without unrequested downscaling. After copying, verify the file exists and reply concisely with the saved path and dimensions.`,
  ];

  const tmpDir = mkdtempSync(join(tmpdir(), "codex-mcp-"));
  const lastMsgPath = join(tmpDir, "last-message.txt");

  try {
    const args = [
      "-a",
      "never",
      "exec",
      "--json",
      "-C",
      cwd,
      "-s",
      "workspace-write",
    ];
    appendImageArgs(args, resolvedRefs);
    args.push("-o", lastMsgPath, "--skip-git-repo-check");
    appendCommonModelArgs(args, {
      model: input.model,
      reasoning_effort: reasoningEffort,
    });
    args.push("-");

    const proc = await runProcess(resolveCodexBin(), args, {
      cwd,
      stdinText: instructionLines.join("\n"),
      timeoutSec,
    });
    const parsed = parseCodexJsonl(proc.stdout);
    const base = formatCodexResult({ parsed, lastMessageFile: lastMsgPath, proc, cwd });
    const payload = JSON.parse(base.text);
    const imgInfo = await probeImageInfo(resolvedOutput);

    const ok = Boolean(payload.ok && imgInfo.exists && (imgInfo.file_size_bytes || 0) > 0);
    const enriched = {
      ok,
      output_path: resolvedOutput,
      ...imgInfo,
      reference_images: resolvedRefs,
      thread_id: payload.thread_id,
      exit_code: payload.exit_code,
      timed_out: payload.timed_out,
      final_message: payload.final_message,
      usage: payload.usage,
    };

    if (!imgInfo.exists) {
      enriched.errors = [
        ...(payload.errors || []),
        `Expected generated image was not found at ${resolvedOutput}.`,
      ];
    } else if (payload.errors) {
      enriched.errors = payload.errors;
    }
    if (!ok && payload.stderr_tail) {
      enriched.stderr_tail = payload.stderr_tail;
    }

    return {
      isError: !ok,
      text: JSON.stringify(enriched, null, 2),
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function handleCodexReview(input) {
  const cwd = validateCwd(input.cwd);
  const target = ["uncommitted", "base", "commit"].includes(input.target)
    ? input.target
    : "uncommitted";
  const timeoutSec = clampTimeoutSec(input.timeout_seconds);
  const customPrompt =
    typeof input.prompt === "string" && input.prompt.trim()
      ? input.prompt.trim()
      : null;

  const tmpDir = mkdtempSync(join(tmpdir(), "codex-mcp-"));
  const lastMsgPath = join(tmpDir, "last-message.txt");

  try {
    // Note: `codex exec review` does not allow combining a custom [PROMPT]
    // with --uncommitted/--base/--commit in some CLI versions, so if customPrompt
    // is given alongside a target we run a read-only `codex exec` review prompt
    // that inspects the requested git diff directly.
    if (customPrompt) {
      let scopeHint = "Review all uncommitted changes (`git status` and `git diff`).";
      if (target === "base" && input.base_branch) {
        scopeHint = `Review all changes against base branch \`${input.base_branch}\` (\`git diff ${input.base_branch}...HEAD\`).`;
      } else if (target === "commit" && input.commit_sha) {
        scopeHint = `Review commit \`${input.commit_sha}\` (\`git show ${input.commit_sha}\`).`;
      }
      const reviewPrompt = [
        "You are an independent, rigorous code reviewer. Do not modify any files.",
        scopeHint,
        "",
        "Additional review focus:",
        customPrompt,
        "",
        "Report concrete findings grouped by severity (Critical / Major / Minor) with file paths and line numbers, or explicitly state LGTM if no issues are found.",
      ].join("\n");

      const args = [
        "-a",
        "never",
        "exec",
        "--json",
        "-C",
        cwd,
        "-s",
        "read-only",
        "--ephemeral",
        "--skip-git-repo-check",
        "-o",
        lastMsgPath,
      ];
      appendCommonModelArgs(args, input);
      args.push("-");

      const proc = await runProcess(resolveCodexBin(), args, {
        cwd,
        stdinText: reviewPrompt,
        timeoutSec,
      });
      const parsed = parseCodexJsonl(proc.stdout);
      return formatCodexResult({ parsed, lastMessageFile: lastMsgPath, proc, cwd });
    }

    const args = ["-a", "never", "exec", "review", "--json", "--ephemeral", "-o", lastMsgPath];
    if (target === "uncommitted") {
      args.push("--uncommitted");
    } else if (target === "base") {
      if (!input.base_branch) {
        throw new Error("`base_branch` is required when `target` is 'base'.");
      }
      args.push("--base", input.base_branch);
    } else if (target === "commit") {
      if (!input.commit_sha) {
        throw new Error("`commit_sha` is required when `target` is 'commit'.");
      }
      args.push("--commit", input.commit_sha);
    }
    appendCommonModelArgs(args, input);

    const proc = await runProcess(resolveCodexBin(), args, {
      cwd,
      timeoutSec,
    });
    const parsed = parseCodexJsonl(proc.stdout);
    return formatCodexResult({ parsed, lastMessageFile: lastMsgPath, proc, cwd });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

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
      "Run a new OpenAI Codex coding/research task using the local ChatGPT OAuth session (`codex exec`). Returns a `thread_id` so follow-up fixes can continue in the same Codex session via `codex_reply`.",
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
          default: "workspace-write",
          description:
            "Codex sandbox mode. Use 'workspace-write' for coding workers and 'read-only' for investigators/reviewers.",
        },
        model: {
          type: "string",
          description:
            "Optional Codex model override (omit to use the user's configured default in ~/.codex/config.toml).",
        },
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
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
      "Continue an existing Codex thread returned by `codex_run` or `codex_generate_image` (e.g., to fix issues reported by a Swarm @verifier or refine a generated image without losing context).",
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
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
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
      "Generate or edit a raster image using Codex CLI's built-in `image_gen` tool (ChatGPT OAuth, no OPENAI_API_KEY needed), save it to `output_path`, and return verified file dimensions, size, alpha info, and `thread_id` for iterative refinement.",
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
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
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
      "Run an independent read-only code review with OpenAI Codex (ideal for Swarm @verifier cross-model auditing).",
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
        reasoning_effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
          description: "Optional Codex reasoning effort override.",
        },
        timeout_seconds: TIMEOUT_SCHEMA,
      },
      required: ["cwd"],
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
  if (toolName === "codex_status" || toolName === "status") {
    return handleCodexStatus();
  }
  if (toolName === "codex_run" || toolName === "run") {
    return handleCodexRun(args);
  }
  if (toolName === "codex_reply" || toolName === "reply") {
    return handleCodexReply(args);
  }
  if (
    toolName === "codex_generate_image" ||
    toolName === "generate-image" ||
    toolName === "generate_image"
  ) {
    return handleCodexGenerateImage(args);
  }
  if (toolName === "codex_review" || toolName === "review") {
    return handleCodexReview(args);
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

async function runCliMode(cliArgs) {
  const toolName = cliArgs[0];
  if (!toolName || toolName === "--help" || toolName === "-h") {
    process.stdout.write(
      [
        "Usage: codex-bridge <status|run|reply|generate-image|review> [--args '<json>' | --args-file <path> | stdin JSON]",
        "Also accepts full MCP tool names: codex_status, codex_run, codex_reply, codex_generate_image, codex_review.",
      ].join("\n") + "\n"
    );
    process.exit(0);
  }

  let rawJson = "";
  const argsIdx = cliArgs.indexOf("--args");
  const fileIdx = cliArgs.indexOf("--args-file");
  const isNoArgTool = toolName === "codex_status" || toolName === "status";
  if (argsIdx !== -1 && cliArgs[argsIdx + 1] !== undefined) {
    rawJson = cliArgs[argsIdx + 1];
  } else if (fileIdx !== -1 && cliArgs[fileIdx + 1]) {
    rawJson = readFileSync(cliArgs[fileIdx + 1], "utf8");
  } else if (!isNoArgTool && !process.stdin.isTTY) {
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
    } catch (err) {
      process.stdout.write(
        JSON.stringify({ ok: false, error: `Invalid JSON arguments: ${err.message}` }, null, 2) + "\n"
      );
      process.exit(1);
    }
  }

  try {
    const res = await dispatchTool(toolName, parsedArgs);
    if (!res) {
      process.stdout.write(
        JSON.stringify({ ok: false, error: `Unknown tool: ${toolName}` }, null, 2) + "\n"
      );
      process.exit(1);
    }
    process.stdout.write(`${res.text}\n`);
    process.exit(res.isError ? 1 : 0);
  } catch (err) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: err.message || String(err) }, null, 2) + "\n"
    );
    process.exit(1);
  }
}

if (process.argv[2] === "--cli") {
  runCliMode(process.argv.slice(3)).catch((err) => {
    process.stdout.write(
      JSON.stringify({ ok: false, error: err.message || String(err) }, null, 2) + "\n"
    );
    process.exit(1);
  });
} else {
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  let inFlight = 0;
  let stdinEnded = false;

  function maybeExit() {
    if (stdinEnded && inFlight === 0) {
      process.exit(0);
    }
  }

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
    inFlight++;
    handleRequest(msg)
      .catch((err) => {
        process.stderr.write(`[codex-bridge] unhandled error: ${err.stack || err}\n`);
      })
      .finally(() => {
        inFlight--;
        maybeExit();
      });
  });

  rl.on("close", () => {
    stdinEnded = true;
    maybeExit();
  });
}
