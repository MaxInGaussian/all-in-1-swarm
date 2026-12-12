import fs from "node:fs";
import path from "node:path";
import { createHmac } from "node:crypto";
import { spawn } from "node:child_process";
import { canonical } from "./canonical.mjs";
import { processStart } from "./store.mjs";

const spec = JSON.parse(fs.readFileSync(0, "utf8"));
const {
  executable, argv, cwd, env, input, maxBuffer, timeoutMs, cancelFile, pidFile, pidMeta, coordinatorKey,
} = spec;

let stdoutBufs = [];
let stderrBufs = [];
let stdoutBytes = 0;
let stderrBytes = 0;
let overBuffer = false;
let timedOut = false;
let cancelled = false;
let killing = false;
let hardTimer = null;
let settled = false;

const createdAtMs = Date.now();
const maxEndAtMs = createdAtMs + (Number.isSafeInteger(timeoutMs) ? timeoutMs : 60000) + 5000;
const wrapperPid = process.pid;
const wrapperStart = processStart(wrapperPid);
let originalLeaderStart = null;

function writeSignedPidRecord(body) {
  if (!pidFile) return;
  try {
    const record = coordinatorKey
      ? {
          ...body,
          mac: createHmac("sha256", Buffer.from(coordinatorKey, "hex"))
            .update(canonical(["job-pid-v1", body]))
            .digest("hex"),
        }
      : body;
    const tmp = `${pidFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, canonical(record), { mode: 0o600 });
    fs.renameSync(tmp, pidFile);
  } catch {
    // best-effort pid tracking
  }
}

function writeWrapperPidRecord() {
  if (!pidFile) return;
  writeSignedPidRecord({
    phase: "wrapper",
    pid: wrapperPid,
    pgid: wrapperPid,
    start: wrapperStart,
    wrapperPid,
    wrapperStart,
    createdAtMs,
    maxEndAtMs,
    ...(pidMeta ?? {}),
  });
}

function writePidRecord(extra = {}) {
  if (!pidFile || !child.pid) return;
  writeSignedPidRecord({
    phase: "child",
    pid: child.pid,
    pgid: child.pid,
    start: originalLeaderStart,
    wrapperPid,
    wrapperStart,
    createdAtMs,
    maxEndAtMs,
    ...(pidMeta ?? {}),
    ...extra,
  });
}

function emitOnce(payload) {
  if (settled) return;
  settled = true;
  process.stdout.write(JSON.stringify(payload));
}

// Pass-14 M2: publish durable authenticated wrapper ownership BEFORE checking cancelFile & spawn()!
writeWrapperPidRecord();

// Check cancelFile (and fail closed if job dir disappeared) synchronously BEFORE spawning (Pass-12 M1 / Pass-14 M2).
if (cancelFile && (fs.existsSync(cancelFile) || !fs.existsSync(path.dirname(cancelFile)))) {
  if (pidFile) { try { fs.unlinkSync(pidFile); } catch { /* ignore */ } }
  emitOnce({
    errorCode: "ECANCELLED",
    status: null,
    signal: null,
    cancelled: true,
    preSpawnCancelled: true,
    stdoutB64: "",
    stderrB64: "",
  });
  process.exit(0);
}

const child = spawn(executable, argv, {
  cwd,
  env,
  detached: true,
  stdio: ["pipe", "pipe", "pipe"],
});

// Capture original leader start identity ONCE at spawn so post-exit record updates never overwrite it.
originalLeaderStart = child.pid ? processStart(child.pid) : null;
writePidRecord();

function killTree() {
  if (killing || !child.pid) return;
  killing = true;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
  }
  // Keep SIGKILL timer ref'd until child closes so surviving grandchildren cannot escape if pipes close early.
  hardTimer = setTimeout(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }
  }, 150);
}

child.stdout.on("data", chunk => {
  stdoutBytes += chunk.length;
  if (stdoutBytes > maxBuffer) {
    overBuffer = true;
    killTree();
    return;
  }
  stdoutBufs.push(chunk);
});

child.stderr.on("data", chunk => {
  stderrBytes += chunk.length;
  if (stderrBytes > maxBuffer) {
    overBuffer = true;
    killTree();
    return;
  }
  stderrBufs.push(chunk);
});

child.stdin.on("error", () => {});
if (typeof input === "string") {
  child.stdin.write(input);
}
child.stdin.end();

const timer = setTimeout(() => {
  timedOut = true;
  killTree();
}, timeoutMs);
timer.unref();

const poller = cancelFile ? setInterval(() => {
  if (fs.existsSync(cancelFile)) {
    cancelled = true;
    killTree();
  }
}, 50) : null;
if (poller) poller.unref();

function cleanupTimers() {
  clearTimeout(timer);
  if (hardTimer) {
    clearTimeout(hardTimer);
    hardTimer = null;
  }
  if (poller) clearInterval(poller);
}

child.on("error", err => {
  cleanupTimers();
  if (pidFile) { try { fs.unlinkSync(pidFile); } catch { /* ignore */ } }
  emitOnce({
    errorCode: err.code || "SPAWN_ERROR",
    status: null,
    signal: null,
    cancelled,
    stdoutB64: Buffer.concat(stdoutBufs).toString("base64"),
    stderrB64: Buffer.concat(stderrBufs).toString("base64"),
  });
});

child.on("close", (status, signal) => {
  cleanupTimers();
  if (killing && child.pid) {
    // Reap any surviving descendants still in the detached process group.
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* ignore */ }
  }
  // Retain pidFile (recording leaderExitedAtMs) if any descendant process is still alive in -child.pid.
  let pgidStillAlive = false;
  if (child.pid) {
    try {
      process.kill(-child.pid, 0);
      pgidStillAlive = true;
    } catch (err) {
      pgidStillAlive = err?.code === "EPERM";
    }
  }
  if (pidFile) {
    if (pgidStillAlive) {
      writePidRecord({ leaderExitedAtMs: Date.now() });
    } else {
      try { fs.unlinkSync(pidFile); } catch { /* ignore */ }
    }
  }
  const errorCode = cancelled ? "ECANCELLED" : timedOut ? "ETIMEDOUT" : overBuffer ? "ENOBUFS" : null;
  emitOnce({
    errorCode,
    status,
    signal,
    cancelled,
    preSpawnCancelled: false,
    stdoutB64: Buffer.concat(stdoutBufs).toString("base64"),
    stderrB64: Buffer.concat(stderrBufs).toString("base64"),
  });
});
