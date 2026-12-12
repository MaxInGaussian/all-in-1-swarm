import fs from "node:fs";
import { spawn } from "node:child_process";
import { processStart } from "./store.mjs";

const spec = JSON.parse(fs.readFileSync(0, "utf8"));
const {
  executable, argv, cwd, env, input, maxBuffer, timeoutMs, cancelFile, pidFile,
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

const child = spawn(executable, argv, {
  cwd,
  env,
  detached: true,
  stdio: ["pipe", "pipe", "pipe"],
});

if (pidFile && child.pid) {
  try {
    const start = processStart(child.pid);
    const tmp = `${pidFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({
      pid: child.pid,
      pgid: child.pid,
      start,
      createdAtMs: Date.now(),
    }), { mode: 0o600 });
    fs.renameSync(tmp, pidFile);
  } catch {
    // best-effort pid tracking
  }
}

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
  if (stderrBytes <= Math.max(maxBuffer, 65536)) {
    stderrBufs.push(chunk);
  }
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
  process.stdout.write(JSON.stringify({
    errorCode: err.code || "SPAWN_ERROR",
    status: null,
    signal: null,
    cancelled,
    stdoutB64: Buffer.concat(stdoutBufs).toString("base64"),
    stderrB64: Buffer.concat(stderrBufs).toString("base64"),
  }));
});

child.on("close", (status, signal) => {
  cleanupTimers();
  if (killing && child.pid) {
    // Reap any surviving descendants still in the detached process group.
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* ignore */ }
  }
  // Retain child.pid if any descendant process is still alive in -child.pid so recovery can track and reap it.
  let pgidStillAlive = false;
  if (child.pid) {
    try {
      process.kill(-child.pid, 0);
      pgidStillAlive = true;
    } catch (err) {
      pgidStillAlive = err?.code === "EPERM";
    }
  }
  if (pidFile && !pgidStillAlive) { try { fs.unlinkSync(pidFile); } catch { /* ignore */ } }
  const errorCode = cancelled ? "ECANCELLED" : timedOut ? "ETIMEDOUT" : overBuffer ? "ENOBUFS" : null;
  process.stdout.write(JSON.stringify({
    errorCode,
    status,
    signal,
    cancelled,
    stdoutB64: Buffer.concat(stdoutBufs).toString("base64"),
    stderrB64: Buffer.concat(stderrBufs).toString("base64"),
  }));
});
