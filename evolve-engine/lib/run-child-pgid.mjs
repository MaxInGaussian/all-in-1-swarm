import fs from "node:fs";
import path from "node:path";
import { createHmac } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { canonical } from "./canonical.mjs";
import { processStart, withLock } from "./store.mjs";

const spec = JSON.parse(fs.readFileSync(0, "utf8"));
const {
  executable, argv, cwd, env, input, maxBuffer, timeoutMs, cancelFile, pidFile, leaseFile, pidMeta, coordinatorKey,
  _testHoldBeforeGateMs,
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
let child = null;
let deferSigterm = false;
let deferredSigterm = false;

process.on("SIGTERM", () => {
  if (deferSigterm) {
    deferredSigterm = true;
    return;
  }
  cancelled = true;
  if (child?.pid) {
    killTree();
  } else {
    if (pidFile) { try { fs.unlinkSync(pidFile); } catch { /* ignore */ } }
    emitOnce({
      errorCode: "ECANCELLED",
      status: null,
      signal: "SIGTERM",
      cancelled: true,
      preSpawnCancelled: true,
      stdoutB64: "",
      stderrB64: "",
    });
    process.exit(0);
  }
});

function writeSignedPidRecord(body) {
  if (!pidFile) return;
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
  if (!pidFile || !child?.pid) return;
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

function isCancelledNow() {
  return Boolean(cancelFile && (fs.existsSync(cancelFile) || !fs.existsSync(path.dirname(cancelFile))));
}

function isLeaseSupersededNow() {
  if (!leaseFile || !pidMeta?.leaseNonce) return false;
  try {
    const current = JSON.parse(fs.readFileSync(leaseFile, "utf8"));
    return !(
      current &&
      !current.released &&
      current.generation === pidMeta.leaseGeneration &&
      current.nonce === pidMeta.leaseNonce
    );
  } catch {
    return true;
  }
}

// Global lock ordering matches recoverOwnedJobLease(): lease.lock -> <pidFile>.lock (zero deadlock possible!).
function withLaunchLocks(fn) {
  const runWithPidLock = () => (pidFile ? withLock(`${pidFile}.lock`, fn, { waitMs: 3000 }) : fn());
  if (leaseFile) {
    const leaseLockFile = path.join(path.dirname(leaseFile), "lease.lock");
    return withLock(leaseLockFile, runWithPidLock, { waitMs: 3000 });
  }
  return runWithPidLock();
}

function abortGatedChild() {
  if (child?.stdio?.[3]) {
    try { child.stdio[3].destroy(); } catch { /* ignore */ }
  }
  if (child?.pid) {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* ignore */ }
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  }
  if (pidFile) { try { fs.unlinkSync(pidFile); } catch { /* ignore */ } }
}

// Pass-16 M2+M3+C1: validate lease + cancelFile under lease.lock -> <pidFile>.lock, spawn a POSIX fd-3 exec gate
// so executable CANNOT run until phase:"child" with non-null originalLeaderStart is durably published!
let preSpawnResult = null;
try {
  withLaunchLocks(() => {
    deferSigterm = true;
    try {
      if (deferredSigterm || isCancelledNow() || isLeaseSupersededNow()) {
        if (pidFile) { try { fs.unlinkSync(pidFile); } catch { /* ignore */ } }
        preSpawnResult = {
          errorCode: "ECANCELLED",
          status: null,
          signal: deferredSigterm ? "SIGTERM" : null,
          cancelled: true,
          preSpawnCancelled: true,
          stdoutB64: "",
          stderrB64: "",
        };
        return;
      }
      writeWrapperPidRecord();
      if (pidFile) {
        // Spawn POSIX /bin/sh fd-3 gate: blocks on fd 3 until wrapper writes "GO\n"; if wrapper dies before
        // publishing phase:"child" + originalLeaderStart, OS closes fd 3 (EOF) and gate exits without exec'ing!
        child = spawn(
          "/bin/sh",
          ["-c", 'IFS= read -r g <&3 && [ "$g" = GO ] && exec 3<&- && exec "$@"', "_", executable, ...argv],
          {
            cwd,
            env,
            detached: true,
            stdio: ["pipe", "pipe", "pipe", "pipe"],
          }
        );
        if (!child.pid) {
          throw new Error("Failed to spawn gated child process");
        }
        child.stdio[3]?.on("error", () => {});
        if (Number.isSafeInteger(_testHoldBeforeGateMs) && _testHoldBeforeGateMs > 0) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(_testHoldBeforeGateMs, 5000));
        }
        originalLeaderStart = processStart(child.pid);
        if (typeof originalLeaderStart !== "string" || !originalLeaderStart) {
          throw new Error("Unable to establish positive child process start identity");
        }
        writePidRecord();
        // Final check BEFORE releasing fd-3 gate: if cancelled or lease superseded, abort gate so executable never runs!
        if (deferredSigterm || isCancelledNow() || isLeaseSupersededNow()) {
          abortGatedChild();
          preSpawnResult = {
            errorCode: "ECANCELLED",
            status: null,
            signal: deferredSigterm ? "SIGTERM" : null,
            cancelled: true,
            preSpawnCancelled: true,
            stdoutB64: "",
            stderrB64: "",
          };
          return;
        }
        child.stdio[3].end("GO\n");
      } else {
        child = spawn(executable, argv, {
          cwd,
          env,
          detached: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
        originalLeaderStart = child.pid ? processStart(child.pid) : null;
      }
    } catch (err) {
      abortGatedChild();
      preSpawnResult = {
        errorCode: "PID_TRACKING_FAILED",
        status: null,
        signal: null,
        cancelled: false,
        preSpawnCancelled: true,
        stdoutB64: "",
        stderrB64: Buffer.from(String(err?.message || "PID publication failed")).toString("base64"),
      };
    } finally {
      deferSigterm = false;
    }
  });
} catch (err) {
  abortGatedChild();
  preSpawnResult = {
    errorCode: "PID_TRACKING_FAILED",
    status: null,
    signal: null,
    cancelled: false,
    preSpawnCancelled: true,
    stdoutB64: "",
    stderrB64: Buffer.from(String(err?.message || "PID lock failed")).toString("base64"),
  };
}

if (preSpawnResult) {
  emitOnce(preSpawnResult);
  process.exit(0);
}

if (deferredSigterm || isCancelledNow()) {
  cancelled = true;
  killTree();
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

function snapshotPgidMembers(pgid) {
  try {
    const out = execFileSync("ps", ["-o", "pid=", "-g", String(pgid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const pids = String(out)
      .trim()
      .split("\n")
      .map(s => Number(s.trim()))
      .filter(n => Number.isSafeInteger(n) && n > 0 && n !== pgid);
    const members = [];
    for (const memberPid of pids) {
      const start = processStart(memberPid);
      if (typeof start === "string" && start) {
        members.push({ pid: memberPid, start });
      }
    }
    return members;
  } catch {
    return [];
  }
}

child.on("close", (status, signal) => {
  cleanupTimers();
  if (killing && child.pid) {
    // Reap any surviving descendants still in the detached process group.
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* ignore */ }
  }
  // Retain pidFile (recording leaderExitedAtMs + exact surviving descendant identities) if any descendant survives.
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
      const members = snapshotPgidMembers(child.pid);
      try { writePidRecord({ leaderExitedAtMs: Date.now(), members }); } catch { /* retain prior child record */ }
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
