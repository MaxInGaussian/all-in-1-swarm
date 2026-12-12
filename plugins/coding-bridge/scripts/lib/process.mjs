import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { mergeEnvWithPath, buildBasePathEnv } from "./capabilities.mjs";

export const IS_CLI_MODE = Boolean(process.argv[2]);
export const DEFAULT_MCP_TIMEOUT_SEC = 6 * 60 * 60;
export const MAX_MCP_TIMEOUT_SEC = 24 * 60 * 60;
export const DEFAULT_CLI_TIMEOUT_SEC = 0; // 0 = no timeout in --cli mode
// Node schedules delays above its signed 32-bit timer limit after just 1 ms.
export const MAX_TIMER_MS = 2_147_483_647;
export const PROBE_TIMEOUT_SEC = 8;
export const KILL_GRACE_MS = 30_000;
export const TIMEOUT_SCHEMA = {
  type: "number",
  default: DEFAULT_MCP_TIMEOUT_SEC,
  description: `Worker timeout in seconds. MCP defaults to ${DEFAULT_MCP_TIMEOUT_SEC} (also for 0) and clamps positive values to 10–${MAX_MCP_TIMEOUT_SEC}. CLI defaults to 0 (unlimited) and clamps positive values to 10–${Math.floor(MAX_TIMER_MS / 1000)}.`,
};
export const MAX_MESSAGE_CHARS = 32000;
export function validateCwd(cwd) {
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

export function clampTimeoutSec(val, { cliMode = IS_CLI_MODE } = {}) {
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

export function truncateText(str, maxChars = MAX_MESSAGE_CHARS) {
  if (!str || str.length <= maxChars) return str || "";
  const half = Math.floor(maxChars / 2) - 40;
  return `${str.slice(0, half)}\n\n...[truncated ${str.length - maxChars} chars]...\n\n${str.slice(-half)}`;
}

export function quoteWindowsCmdArg(arg) {
  const s = String(arg);
  if (/[\r\n\0]/.test(s)) {
    throw new Error("Windows .cmd/.bat invocation cannot pass newline or NUL characters in CLI arguments.");
  }
  const escaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

export function terminateChildProcess(child, force = false) {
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
    if (child.pid) process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
  } catch {}
}

export function runProcess(bin, args, { cwd, env, stdinText, timeoutSec }) {
  return new Promise((resolve) => {
    const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    let spawnBin = bin;
    let spawnArgs = args;
    const spawnOpts = {
      cwd,
      env: env || mergeEnvWithPath(process.env, buildBasePathEnv(), { NO_COLOR: "1" }),
      detached: process.platform !== "win32",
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
              if (process.platform !== "win32" || child.exitCode === null && child.signalCode === null) {
                terminateChildProcess(child, true);
              }
            }, KILL_GRACE_MS).unref();
          }, timeoutSec * 1000)
        : null;

    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8").on("data", chunk => {
      if (stdout.length + chunk.length > 8_388_608) {
        stderr = "OUTPUT_LIMIT";
        terminateChildProcess(child, true);
      } else stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", chunk => {
      stderr = (stderr + chunk).slice(-65536);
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
      if (timedOut && process.platform !== "win32") terminateChildProcess(child,true);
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
