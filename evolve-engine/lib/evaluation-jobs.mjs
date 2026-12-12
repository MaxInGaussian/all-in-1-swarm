import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  EngineError, canonical, hash, isHash, isRecord, parseJSON, requireThat, sorted,
} from "./canonical.mjs";
import { budgetAdd, zeroBudget } from "./contract.mjs";
import { atomicWrite, ownerHasExited, processStart, syncDir, withLock, writeJSON } from "./store.mjs";

const exists = file => fs.existsSync(file);
const read = file => parseJSON(fs.readFileSync(file));
const mkdir = directory => fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const nonce = () => randomBytes(16).toString("hex");
const sleepMs = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function signJobRecord(coordinatorKey, tag, body) {
  return createHmac("sha256", Buffer.from(coordinatorKey, "hex"))
    .update(canonical([tag, body]))
    .digest("hex");
}

export function verifyJobRecord(coordinatorKey, tag, recordObj, code = "CORRUPT_JOB_RECORD") {
  requireThat(isRecord(recordObj) && isHash(recordObj.mac), code, "Missing or invalid job MAC", 3);
  const { mac, ...body } = recordObj;
  const expected = signJobRecord(coordinatorKey, tag, body);
  requireThat(
    timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(expected, "hex")),
    code,
    "Job record authentication failed",
    3
  );
  return body;
}

export function jobsRoot(store) {
  return path.resolve(store.file("transactions", "jobs"));
}

export function assertSafeJobId(store, jobId) {
  requireThat(isHash(jobId), "CORRUPT_JOB_RECORD", "Invalid jobId format", 3);
  const root = jobsRoot(store);
  const dir = path.resolve(root, jobId);
  requireThat(path.dirname(dir) === root, "CORRUPT_JOB_RECORD", "Job path escapes jobs root", 3);
  return dir;
}

export function jobDir(store, jobId) {
  return assertSafeJobId(store, jobId);
}

export function requestPointerPath(store, requestId) {
  return path.join(jobsRoot(store), `req-${hash("job-request", requestId)}.json`);
}

export function jobCancelPath(store, jobId) {
  return path.join(jobDir(store, jobId), "cancel.json");
}

export function jobChildPidPath(store, jobId) {
  return path.join(jobDir(store, jobId), "child.pid");
}

export function jobPidsDir(store, jobId) {
  return path.join(jobDir(store, jobId), "pids");
}

export function jobLeaseLockPath(store, jobId) {
  return path.join(jobDir(store, jobId), "lease.lock");
}

export function planRefHash(plan) {
  return hash("job-plan-ref-v1", plan);
}

export function makeLease(generation = 1) {
  return {
    host: os.hostname(),
    pid: process.pid,
    start: processStart(process.pid),
    nonce: nonce(),
    generation,
    startedAtMs: Date.now(),
  };
}

export function readRequestPointer(store, requestId) {
  const file = requestPointerPath(store, requestId);
  if (!exists(file)) return null;
  let ptr;
  try {
    ptr = read(file);
  } catch {
    throw new EngineError("CORRUPT_JOB_RECORD", "Malformed job request pointer", 3);
  }
  requireThat(
    isRecord(ptr) && isHash(ptr.jobId) && typeof ptr.requestId === "string" && isHash(ptr.inputHash),
    "CORRUPT_JOB_RECORD",
    "Invalid job request pointer fields",
    3
  );
  return ptr;
}

export function readJobPlan(store, jobId, coordinatorKey = null) {
  const file = path.join(jobDir(store, jobId), "plan.json");
  if (!exists(file)) return null;
  let raw;
  try {
    raw = read(file);
  } catch {
    throw new EngineError("CORRUPT_JOB_RECORD", "Malformed job plan JSON", 3);
  }
  if (coordinatorKey) return verifyJobRecord(coordinatorKey, "job-plan-v1", raw);
  const { mac: _mac, ...body } = raw;
  return body;
}

export function readJobLease(store, jobId) {
  const file = path.join(jobDir(store, jobId), "lease.json");
  if (!exists(file)) return null;
  try {
    return read(file);
  } catch {
    throw new EngineError("CORRUPT_JOB_RECORD", "Malformed job lease JSON", 3);
  }
}

function withJobLeaseLock(store, jobId, fn) {
  const dir = jobDir(store, jobId);
  mkdir(dir);
  return withLock(jobLeaseLockPath(store, jobId), fn, { waitMs: 3000 });
}

export function writeJobLease(store, jobId, lease = null) {
  return withJobLeaseLock(store, jobId, () => {
    let nextGen = 1;
    try {
      const prev = readJobLease(store, jobId);
      if (prev && Number.isSafeInteger(prev.generation)) nextGen = prev.generation + 1;
    } catch {
      nextGen = 1;
    }
    const next = lease ?? makeLease(nextGen);
    writeJSON(path.join(jobDir(store, jobId), "lease.json"), next);
    return next;
  });
}

export function assertActiveLease(store, jobId, expectedLease) {
  if (!expectedLease?.nonce) return;
  const current = readJobLease(store, jobId);
  requireThat(
    current && current.nonce === expectedLease.nonce && current.generation === expectedLease.generation,
    "STALE_LEASE",
    "Evaluation job lease was superseded by recovery",
    3
  );
}

export function isJobCancelled(store, jobId) {
  return exists(jobCancelPath(store, jobId));
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function pgidAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function evaluatePgidMembers(info, psOutput = null, leaderStart = undefined, memberStartFn = processStart) {
  // Detached groups spawned by run-child-pgid.mjs strictly have pid === pgid; reject inconsistent records (M1).
  if (
    !Number.isSafeInteger(info?.pgid) || info.pgid <= 0 ||
    !Number.isSafeInteger(info?.pid) || info.pid !== info.pgid
  ) {
    return "mismatch";
  }
  // Positive process start identity is MANDATORY for every child PID record (Pass-16 C1).
  if (typeof info.start !== "string" || !info.start) {
    return "unknown";
  }
  // Both run-child-pgid.mjs and store.mjs use the identical processStart() identity helper.
  const cur = leaderStart !== undefined ? leaderStart : memberStartFn(info.pid);
  if (cur !== null) {
    // If leaderExitedAtMs was already recorded, a live pid === pgid is a replacement leader, not our original leader!
    if (Number.isSafeInteger(info.leaderExitedAtMs)) return "mismatch";
    return cur === info.start ? "match" : "mismatch";
  }
  // Pass-17 C1: Leader exited — NEVER fall back to heuristic timeout-window matching!
  // Positive group ownership requires exact recorded descendant (pid, start) identities in info.members!
  if (!Array.isArray(info.members) || info.members.length === 0) {
    return "unknown";
  }
  const recorded = new Map();
  for (const entry of info.members) {
    if (
      !isRecord(entry) ||
      !Number.isSafeInteger(entry.pid) || entry.pid <= 0 || entry.pid === info.pgid ||
      typeof entry.start !== "string" || !entry.start
    ) {
      return "unknown";
    }
    recorded.set(entry.pid, entry.start);
  }
  let out = psOutput;
  if (out === null) {
    try {
      out = execFileSync("ps", ["-o", "pid=", "-g", String(info.pgid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return "unknown";
    }
  }
  const livePids = String(out).trim().split("\n").map(line => line.trim()).filter(Boolean);
  if (!livePids.length) return "unknown";
  let matchedCount = 0;
  for (const rawPid of livePids) {
    if (!/^\d+$/.test(rawPid)) return "unknown";
    const memberPid = Number(rawPid);
    // Replacement leader with pid === pgid after original leader exited can NEVER match!
    if (memberPid === info.pgid) return "unknown";
    const expectedStart = recorded.get(memberPid);
    if (!expectedStart) return "unknown";
    const actualStart = memberStartFn(memberPid);
    if (actualStart === null) return "unknown";
    if (actualStart !== expectedStart) return "mismatch";
    matchedCount++;
  }
  return matchedCount > 0 ? "match" : "unknown";
}

function listJobPidFiles(store, jobId) {
  const files = [];
  const legacy = jobChildPidPath(store, jobId);
  if (exists(legacy)) files.push(legacy);
  const pidsDir = jobPidsDir(store, jobId);
  if (exists(pidsDir)) {
    for (const name of sorted(fs.readdirSync(pidsDir))) {
      if (name.endsWith(".pid")) files.push(path.join(pidsDir, name));
    }
  }
  return files;
}

function terminateOnePidFileUnlocked(store, pidFile, jobId, coordinatorKey, contractHash, lease) {
  if (!exists(pidFile)) return true;
  // Require canonical pids/<64-hex>.pid filename inside job's pids/ directory; reject legacy/renamed files without signaling.
  const expectedPidsDir = path.resolve(jobPidsDir(store, jobId));
  const resolvedPidFile = path.resolve(pidFile);
  const base = path.basename(resolvedPidFile);
  const opMatch = /^([a-f0-9]{64})\.pid$/.exec(base);
  if (path.dirname(resolvedPidFile) !== expectedPidsDir || !opMatch) {
    return false;
  }
  let raw;
  try {
    raw = read(pidFile);
  } catch {
    return false;
  }
  // Authenticate PID record via HMAC-SHA256 bound to jobId, contractHash-derived opKey, invocationId, and lease (M1).
  let info;
  try {
    info = verifyJobRecord(coordinatorKey, "job-pid-v1", raw);
  } catch {
    // Unauthenticated or tampered PID record: NEVER signal process group; retain evidence and block recovery!
    return false;
  }
  if (
    info.jobId !== jobId ||
    !isHash(info.invocationId) ||
    !Number.isSafeInteger(info.leaseGeneration) || info.leaseGeneration < 1 ||
    typeof info.leaseNonce !== "string" || info.leaseNonce.length < 16
  ) {
    // Cross-job or malformed PID record: NEVER signal process group; retain evidence!
    return false;
  }
  const expectedOpKey = hash("job-operation", [contractHash, jobId, info.invocationId]);
  if (info.opKey !== expectedOpKey || opMatch[1] !== expectedOpKey) {
    // Cross-contract or cross-op substituted PID record: NEVER signal process group; retain evidence!
    return false;
  }
  // Validate PID record lease binding against the job's trusted lease.json; refuse to signal if absent/corrupt/stale!
  if (
    !isRecord(lease) ||
    !Number.isSafeInteger(lease.generation) || lease.generation < 1 ||
    typeof lease.nonce !== "string" || lease.nonce.length < 16 ||
    info.leaseGeneration !== lease.generation ||
    info.leaseNonce !== lease.nonce
  ) {
    return false;
  }
  // Pass-14/15 M2: handle durable authenticated wrapper ownership records written before spawn().
  if (info.phase === "wrapper") {
    const wpid = info.wrapperPid ?? info.pid;
    const wstart = info.wrapperStart ?? info.start;
    if (!Number.isSafeInteger(wpid) || wpid <= 0 || typeof wstart !== "string" || !wstart) {
      return false;
    }
    const finalizeOrFollowChild = () => {
      try {
        if (exists(pidFile)) {
          const latest = verifyJobRecord(coordinatorKey, "job-pid-v1", read(pidFile));
          if (latest.phase === "child") {
            return terminateOnePidFileUnlocked(store, pidFile, jobId, coordinatorKey, contractHash, lease);
          }
        }
      } catch {
        return false;
      }
      fs.rmSync(pidFile, { force: true });
      return true;
    };
    if (!pidAlive(wpid)) return finalizeOrFollowChild();
    const curStart = processStart(wpid);
    if (curStart === null) {
      if (!pidAlive(wpid)) return finalizeOrFollowChild();
      // Evidence unavailable while wrapper PID is alive: retain evidence and fail closed without signaling!
      return false;
    }
    if (curStart !== wstart) {
      // Confirmed unrelated PID reuse: safe to drop stale marker without signaling.
      return finalizeOrFollowChild();
    }
    try { process.kill(wpid, "SIGTERM"); } catch { /* ignore */ }
    const deadline = Date.now() + 200;
    while (Date.now() < deadline && pidAlive(wpid)) {
      sleepMs(20);
    }
    if (pidAlive(wpid)) {
      try { process.kill(wpid, "SIGKILL"); } catch { /* ignore */ }
      const killDeadline = Date.now() + 1500;
      while (Date.now() < killDeadline && pidAlive(wpid)) {
        sleepMs(20);
      }
    }
    if (pidAlive(wpid)) return false;
    return finalizeOrFollowChild();
  }
  const pgid = info?.pgid;
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return false;
  if (!pgidAlive(pgid)) {
    fs.rmSync(pidFile, { force: true });
    return true;
  }
  const verdict = evaluatePgidMembers(info);
  if (verdict === "mismatch") {
    // Confirmed unrelated process group (PID/PGID reused); safe to drop stale marker without signaling.
    fs.rmSync(pidFile, { force: true });
    return true;
  }
  if (verdict === "unknown") {
    // Evidence unavailable while -pgid is still alive: retain pid file and block recovery rather than pretending gone!
    return false;
  }
  try { process.kill(-pgid, "SIGTERM"); } catch { /* ignore */ }
  const deadline = Date.now() + 200;
  while (Date.now() < deadline && pgidAlive(pgid)) {
    sleepMs(20);
  }
  if (pgidAlive(pgid)) {
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
    const killDeadline = Date.now() + 1500;
    while (Date.now() < killDeadline && pgidAlive(pgid)) {
      sleepMs(20);
    }
  }
  const gone = !pgidAlive(pgid);
  if (gone) fs.rmSync(pidFile, { force: true });
  return gone;
}

function terminateOnePidFile(store, pidFile, jobId, coordinatorKey, contractHash, lease) {
  if (!exists(pidFile)) return true;
  const expectedPidsDir = path.resolve(jobPidsDir(store, jobId));
  const resolvedPidFile = path.resolve(pidFile);
  const base = path.basename(resolvedPidFile);
  const opMatch = /^([a-f0-9]{64})\.pid$/.exec(base);
  if (path.dirname(resolvedPidFile) !== expectedPidsDir || !opMatch) {
    return false;
  }
  // Synchronize with run-child-pgid.mjs's atomic wrapper->child publication under <pidFile>.lock (Pass-15 M2).
  try {
    return withLock(`${resolvedPidFile}.lock`, () =>
      terminateOnePidFileUnlocked(store, resolvedPidFile, jobId, coordinatorKey, contractHash, lease),
    { waitMs: 3000 });
  } catch {
    return false;
  }
}

export function terminateJobChild(store, jobId, coordinatorKey = null, expectedLease = undefined) {
  const pidFiles = listJobPidFiles(store, jobId);
  if (pidFiles.length === 0) return true;
  const key = coordinatorKey ?? store.inputs().coordinatorKey;
  const contractHash = store.config().contractHash;
  let lease = expectedLease;
  if (lease === undefined) {
    try {
      lease = readJobLease(store, jobId);
    } catch {
      lease = null;
    }
  }
  let allGone = true;
  for (const pidFile of pidFiles) {
    if (!terminateOnePidFile(store, pidFile, jobId, key, contractHash, lease)) allGone = false;
  }
  return allGone;
}

export function markJobCancelled(store, jobId, reason = "USER_STOP") {
  const dir = jobDir(store, jobId);
  if (!exists(dir)) return false;
  writeJSON(jobCancelPath(store, jobId), {
    jobId,
    reason,
    cancelledAtMs: Date.now(),
  });
  return terminateJobChild(store, jobId);
}

export function readJobCompleted(store, jobId, coordinatorKey = null, expectedPlan = null, expectedLease = null) {
  const file = path.join(jobDir(store, jobId), "completed.json");
  if (!exists(file)) return null;
  let raw;
  try {
    raw = read(file);
  } catch {
    throw new EngineError("CORRUPT_JOB_RECORD", "Malformed completed job JSON", 3);
  }
  const body = coordinatorKey ? verifyJobRecord(coordinatorKey, "job-completed-v1", raw) : raw;
  if (expectedPlan) {
    requireThat(
      body.jobId === expectedPlan.id &&
      body.kind === expectedPlan.kind &&
      body.fencingToken === expectedPlan.fencingToken &&
      body.requestId === expectedPlan.requestId &&
      body.inputHash === expectedPlan.inputHash &&
      body.planHash === planRefHash(expectedPlan) &&
      Array.isArray(body.operations) &&
      body.operations.every(isHash) &&
      isRecord(body.actualTotal) &&
      Number.isSafeInteger(body.leaseGeneration) &&
      body.leaseGeneration >= 1 &&
      typeof body.leaseNonce === "string" &&
      body.leaseNonce.length >= 16,
      "CORRUPT_JOB_RECORD",
      "Completed job record does not match authenticated job plan or op manifest",
      3
    );
  }
  if (expectedLease) {
    requireThat(
      body.leaseGeneration <= expectedLease.generation &&
      (body.leaseGeneration < expectedLease.generation || body.leaseNonce === expectedLease.nonce),
      "STALE_LEASE",
      "Completed job record belongs to an invalid or future lease",
      3
    );
  }
  return body;
}

export function writeJobCompleted(store, jobId, data, coordinatorKey, expectedLease = null) {
  return withJobLeaseLock(store, jobId, () => {
    assertActiveLease(store, jobId, expectedLease);
    const payload = {
      ...data,
      leaseGeneration: expectedLease?.generation ?? 1,
      leaseNonce: expectedLease?.nonce ?? nonce(),
    };
    const mac = signJobRecord(coordinatorKey, "job-completed-v1", payload);
    writeJSON(path.join(jobDir(store, jobId), "completed.json"), { ...payload, mac });
    return payload;
  });
}

export function stateReferencesJobId(state, jobId) {
  if (!state || !isHash(jobId)) return false;
  if (state.releaseJob?.jobId === jobId) return true;
  if (state.pendingCancelSettlements?.[jobId]) return true;
  for (const ticket of Object.values(state.tickets ?? {})) {
    if (ticket?.activeJob === jobId) return true;
    for (const entry of Object.values(ticket?.replayJobs ?? {})) {
      if (entry?.jobId === jobId) return true;
    }
  }
  return false;
}

export function stateOwnsJob(state, plan) {
  if (!state || !plan) return false;
  if (plan.kind === "release") {
    return state.phase === "FINALIZING" &&
      state.finalist === plan.finalist &&
      state.releaseJob?.jobId === plan.id &&
      state.releaseJob?.fencingToken === plan.fencingToken;
  }
  const ticket = state.tickets?.[plan.ticketId];
  if (!ticket) return false;
  if (plan.kind === "replay") {
    const entry = ticket.replayJobs?.[String(plan.seat)];
    return ticket.status === "VERIFYING" &&
      ticket.bundle === plan.bundle &&
      ticket.planEpoch === plan.ticketEpoch &&
      entry?.jobId === plan.id &&
      entry?.fencingToken === plan.fencingToken;
  }
  return ticket.status === "EVALUATING" &&
    ticket.activeJob === plan.id &&
    ticket.fencingToken === plan.fencingToken;
}

export function createJobRecord(store, plan, requestId, inputHash, coordinatorKey) {
  const dir = jobDir(store, plan.id);
  mkdir(path.join(dir, "results"));
  const mac = signJobRecord(coordinatorKey, "job-plan-v1", plan);
  writeJSON(path.join(dir, "plan.json"), { ...plan, mac });
  const lease = writeJobLease(store, plan.id, makeLease(1));
  writeJSON(requestPointerPath(store, requestId), {
    requestId,
    inputHash,
    jobId: plan.id,
    kind: plan.kind,
  });
  return { plan, lease };
}

export function releaseJobLease(store, jobId, expectedLease) {
  if (!expectedLease?.nonce || !exists(jobDir(store, jobId))) return;
  return withJobLeaseLock(store, jobId, () => {
    const current = readJobLease(store, jobId);
    if (!current || current.nonce !== expectedLease.nonce || current.generation !== expectedLease.generation) return;
    writeJSON(path.join(jobDir(store, jobId), "lease.json"), {
      ...current,
      released: true,
      releasedAtMs: Date.now(),
    });
  });
}

export function recoverOwnedJobLease(store, jobId, coordinatorKey = null, expectedPlan = null) {
  return withJobLeaseLock(store, jobId, () => {
    const lease = readJobLease(store, jobId);
    if (lease && !lease.released && !ownerHasExited(lease)) {
      throw new EngineError("BUSY", "Evaluation job is already running", 3);
    }
    const childStopped = terminateJobChild(store, jobId, coordinatorKey, lease);
    requireThat(childStopped, "BUSY", "Prior evaluation child process is still exiting", 3);
    // Pass-22/24/26 M1: createJobRecord() always creates real results/ dir; after stopping any orphaned child,
    // validate real results/ dir AND existing operation entries (rejecting missing/symlinked results/ or
    // renamed/tampered op files like .bak) before issuing a new lease!
    assertResultsDirExists(path.join(jobDir(store, jobId), "results"));
    listJobOperations(store, jobId, coordinatorKey, expectedPlan);
    const nextGen = (lease && Number.isSafeInteger(lease.generation)) ? lease.generation + 1 : 1;
    const next = makeLease(nextGen);
    writeJSON(path.join(jobDir(store, jobId), "lease.json"), next);
    return next;
  });
}

function hasJobArtifacts(store, jobId) {
  const dir = jobDir(store, jobId);
  if (exists(path.join(dir, "completed.json"))) return true;
  const resultsDir = path.join(dir, "results");
  let st;
  try {
    st = fs.lstatSync(resultsDir);
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    return true;
  }
  if (!st.isDirectory()) return true;
  try {
    return fs.readdirSync(resultsDir).length > 0;
  } catch {
    return true;
  }
}

export function claimExistingJob(store, state, requestId, inputHash, coordinatorKey) {
  const ptr = readRequestPointer(store, requestId);
  if (!ptr) return null;
  requireThat(ptr.requestId === requestId, "CORRUPT_JOB_RECORD", "Request pointer requestId mismatch", 3);
  const dir = assertSafeJobId(store, ptr.jobId);
  const planFile = path.join(dir, "plan.json");
  const expectedContractHash = store.config().contractHash;
  if (!exists(planFile)) {
    // Never delete if state references this jobId, partial artifacts exist, or inputHash conflicts — preserve evidence!
    requireThat(
      !stateReferencesJobId(state, ptr.jobId) && !hasJobArtifacts(store, ptr.jobId),
      "CORRUPT_JOB_RECORD",
      "Missing plan.json for referenced or populated job directory",
      3
    );
    requireThat(ptr.inputHash === inputHash, "CONFLICT", "Request ID reused with different input", 3);
    requireThat(
      cleanupJob(store, ptr.jobId, requestId, []),
      "BUSY",
      "Prior evaluation child process is still exiting",
      3
    );
    return null;
  }
  // Never swallow MAC/parse failures and ALWAYS verify strict requestId/inputHash/contractHash binding BEFORE cleanup (M2)!
  const plan = readJobPlan(store, ptr.jobId, coordinatorKey);
  requireThat(
    plan.id === ptr.jobId &&
    plan.requestId === requestId &&
    plan.contractHash === expectedContractHash &&
    plan.inputHash === ptr.inputHash,
    "CORRUPT_JOB_RECORD",
    "Job plan does not match pointer jobId, requestId, inputHash, or contractHash",
    3
  );
  requireThat(plan.inputHash === inputHash, "CONFLICT", "Request ID reused with different input", 3);
  if (!stateOwnsJob(state, plan)) {
    // Pass-16 M1: never delete a cancelled job dir while pendingCancelSettlements still awaits budget refund!
    requireThat(
      !state.pendingCancelSettlements?.[ptr.jobId],
      "BUSY",
      "Cancelled job is awaiting budget settlement",
      3
    );
    requireThat(
      !stateReferencesJobId(state, ptr.jobId),
      "CORRUPT_JOB_RECORD",
      "State references jobId whose authenticated plan does not match ownership",
      3
    );
    requireThat(
      cleanupJob(store, ptr.jobId, requestId, []),
      "BUSY",
      "Prior evaluation child process is still exiting",
      3
    );
    return null;
  }
  const nextLease = recoverOwnedJobLease(store, ptr.jobId, coordinatorKey, plan);
  return { plan, lease: nextLease, recovered: true };
}

export function checkInFlightRequestReservation(store, state, requestId, inputHash, coordinatorKey) {
  const ptr = readRequestPointer(store, requestId);
  if (!ptr) return;
  requireThat(ptr.requestId === requestId, "CORRUPT_JOB_RECORD", "Request pointer requestId mismatch", 3);
  const dir = assertSafeJobId(store, ptr.jobId);
  const planFile = path.join(dir, "plan.json");
  const expectedContractHash = store.config().contractHash;
  if (!exists(planFile)) {
    requireThat(
      !stateReferencesJobId(state, ptr.jobId) && !hasJobArtifacts(store, ptr.jobId),
      "CORRUPT_JOB_RECORD",
      "Missing plan.json for referenced or populated job directory",
      3
    );
    requireThat(ptr.inputHash === inputHash, "CONFLICT", "Request ID reused with different input", 3);
    requireThat(
      cleanupJob(store, ptr.jobId, requestId, []),
      "BUSY",
      "Prior evaluation child process is still exiting",
      3
    );
    return;
  }
  const plan = readJobPlan(store, ptr.jobId, coordinatorKey);
  requireThat(
    plan.id === ptr.jobId &&
    plan.requestId === requestId &&
    plan.contractHash === expectedContractHash &&
    plan.inputHash === ptr.inputHash,
    "CORRUPT_JOB_RECORD",
    "Job plan does not match pointer jobId, requestId, inputHash, or contractHash",
    3
  );
  requireThat(
    plan.inputHash === inputHash,
    "CONFLICT",
    "Request ID is already reserved by an in-flight or residual job with different input",
    3
  );
  if (!stateOwnsJob(state, plan)) {
    // Pass-16 M1: never delete a cancelled job dir while pendingCancelSettlements still awaits budget refund!
    requireThat(
      !state.pendingCancelSettlements?.[ptr.jobId],
      "BUSY",
      "Cancelled job is awaiting budget settlement",
      3
    );
    requireThat(
      !stateReferencesJobId(state, ptr.jobId),
      "CORRUPT_JOB_RECORD",
      "State references jobId whose authenticated plan does not match ownership",
      3
    );
    requireThat(
      cleanupJob(store, ptr.jobId, requestId, []),
      "BUSY",
      "Prior evaluation child process is still exiting",
      3
    );
    return;
  }
  throw new EngineError("BUSY", "Request ID is currently reserved by an in-flight evaluation job", 3);
}

export function listJobOperations(store, jobId, coordinatorKey = null, expectedPlan = null) {
  const resultsDir = path.join(jobDir(store, jobId), "results");
  // Pass-24 M1: require real non-symlink results/ directory (never return [] when missing or symlinked).
  assertResultsDirExists(resultsDir);
  let entries;
  try {
    entries = fs.readdirSync(resultsDir);
  } catch (err) {
    if (err && ["ENOENT", "ENOTDIR", "EISDIR"].includes(err.code)) {
      throw new EngineError("CORRUPT_JOB_RECORD", "Job results directory missing or invalid", 3);
    }
    throw err;
  }
  // Pass-25 M1: fail closed on any unexpected entry in results/ (e.g. renamed <hash>.json.bak);
  // permit only regular <64-hex>.json op records and legitimate atomic-write .tmp-<pid>-<32-hex> temp files.
  const files = [];
  for (const name of sorted(entries)) {
    const entryPath = path.join(resultsDir, name);
    let st;
    try {
      st = fs.lstatSync(entryPath);
    } catch {
      throw new EngineError("CORRUPT_JOB_RECORD", "Job results entry missing or unreadable", 3);
    }
    if (/^[a-f0-9]{64}\.json$/.test(name)) {
      requireThat(st.isFile(), "CORRUPT_JOB_RECORD", "Job operation record is not a regular file", 3);
      files.push(name);
    } else if (/^\.tmp-\d+-[a-f0-9]{32}$/.test(name)) {
      requireThat(st.isFile(), "CORRUPT_JOB_RECORD", "Job results temp entry is not a regular file", 3);
    } else {
      throw new EngineError("CORRUPT_JOB_RECORD", `Unexpected entry in job results directory: ${name}`, 3);
    }
  }
  const expectedPlanHash = expectedPlan ? planRefHash(expectedPlan) : null;
  const seenInvocations = new Set();
  return files.map(name => {
    const fileKey = name.slice(0, 64);
    const file = path.join(resultsDir, name);
    let raw;
    try {
      raw = read(file);
    } catch {
      throw new EngineError("CORRUPT_JOB_RECORD", "Malformed job operation JSON", 3);
    }
    const operation = coordinatorKey ? verifyJobRecord(coordinatorKey, "job-op-v1", raw) : raw;
    requireThat(
      operation.opKey === fileKey && isHash(operation.invocationId),
      "CORRUPT_JOB_RECORD",
      "Job operation filename or invocationId mismatch",
      3
    );
    requireThat(
      !seenInvocations.has(operation.invocationId),
      "CORRUPT_JOB_RECORD",
      "Duplicate job operation invocationId detected",
      3
    );
    seenInvocations.add(operation.invocationId);
    if (expectedPlan) {
      const expectedOpKey = hash("job-operation", [expectedPlan.contractHash, expectedPlan.id, operation.invocationId]);
      requireThat(
        operation.opKey === expectedOpKey &&
        operation.jobId === expectedPlan.id &&
        operation.planHash === expectedPlanHash &&
        operation.request === expectedPlan.requestId &&
        operation.inputHash === expectedPlan.inputHash,
        "CORRUPT_JOB_RECORD",
        "Job operation record does not match authenticated job plan",
        3
      );
    }
    if (operation.receipt) {
      store.readReceipt(operation.receipt, Boolean(operation.private));
    }
    return { file, operation };
  });
}

export function totalJobActuals(store, jobId, coordinatorKey = null, expectedPlan = null, expectedCompleted = null) {
  const ops = listJobOperations(store, jobId, coordinatorKey, expectedPlan);
  if (expectedCompleted) {
    const actualKeys = sorted(ops.map(item => item.operation.opKey));
    const expectedKeys = sorted(expectedCompleted.operations ?? []);
    requireThat(
      canonical(actualKeys) === canonical(expectedKeys),
      "CORRUPT_JOB_RECORD",
      "Job operation directory does not match authenticated completed op manifest",
      3
    );
  }
  let total = zeroBudget();
  let observedUtcMs = 0;
  for (const { operation } of ops) {
    const amount = operation.actual ?? operation.need ?? zeroBudget();
    total = budgetAdd(total, amount);
    if (Number.isSafeInteger(operation.started)) {
      observedUtcMs = Math.max(observedUtcMs, operation.started);
    }
  }
  if (expectedCompleted?.actualTotal) {
    requireThat(
      canonical(total) === canonical(expectedCompleted.actualTotal),
      "CORRUPT_JOB_RECORD",
      "Job operation totals do not match authenticated completed totals",
      3
    );
  }
  return { total, observedUtcMs };
}

export function validateCacheEntries(store, config, cacheEntries, validateReceiptFn) {
  const txDir = path.resolve(store.file("transactions"));
  const verified = [];
  for (const entry of cacheEntries ?? []) {
    requireThat(Array.isArray(entry) && entry.length === 2, "CORRUPT_JOB_RECORD", "Invalid cache entry shape", 3);
    const [file, receipt] = entry;
    requireThat(typeof file === "string" && isHash(receipt), "CORRUPT_JOB_RECORD", "Invalid cache entry fields", 3);
    const resolved = path.resolve(file);
    const base = path.basename(resolved);
    const match = /^cache-([a-f0-9]{64})\.json$/.exec(base);
    requireThat(path.dirname(resolved) === txDir && match, "CORRUPT_JOB_RECORD", "Unsafe cache entry path", 3);
    validateReceiptFn(store, config, match[1], receipt);
    verified.push([resolved, receipt]);
  }
  return verified;
}

export function cleanupJob(store, jobId, requestId = null, cacheEntries = []) {
  const dir = assertSafeJobId(store, jobId);
  for (const [file, receipt] of cacheEntries) {
    writeJSON(file, receipt);
  }
  let fullyCleaned = true;
  if (exists(dir)) {
    // Pass-13 M1: if this job was cancelled while a worker still holds an active unreleased lease (e.g., reconstructing
    // its workspace before any child PID exists), preserve cancel.json, lease.json, plan.json, pids/, and request pointer!
    if (isJobCancelled(store, jobId)) {
      let lease = null;
      try { lease = readJobLease(store, jobId); } catch { lease = null; }
      if (lease && !lease.released && !ownerHasExited(lease)) {
        return false;
      }
    }
    const childrenGone = terminateJobChild(store, jobId);
    if (childrenGone) {
      fs.rmSync(dir, { recursive: true, force: true });
    } else {
      // Preserve unresolved PID evidence alongside lease.json, plan.json, cancel.json, and request pointer so
      // cancellation stays enforced and subsequent recovery/cleanup can reap cleanly once the PGID resolves!
      fullyCleaned = false;
      for (const name of ["completed.json", "results"]) {
        fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      }
    }
  }
  if (requestId && fullyCleaned) {
    const ptr = requestPointerPath(store, requestId);
    fs.rmSync(ptr, { force: true });
  }
  if (exists(jobsRoot(store))) {
    syncDir(jobsRoot(store));
  }
  return fullyCleaned;
}

/**
 * Job-scoped transaction adapter executed OUTSIDE writer.lock.
 * Writes authenticated per-invocation operation markers under transactions/jobs/<jobId>/results/
 * atomically fenced by lease.lock + invocationId + opKey + planHash + active lease.
 */
function assertResultsDirExists(resultsDir) {
  let st;
  try {
    st = fs.lstatSync(resultsDir);
  } catch {
    throw new EngineError("CORRUPT_JOB_RECORD", "Missing results directory for evaluation job", 3);
  }
  requireThat(st.isDirectory(), "CORRUPT_JOB_RECORD", "Invalid results directory for evaluation job", 3);
}

function writeExistingDirAtomic(file, payload) {
  const dir = path.dirname(file);
  assertResultsDirExists(dir);
  const tmp = path.join(dir, `.tmp-${process.pid}-${nonce()}`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, canonical(payload));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
    syncDir(dir);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    if (err instanceof EngineError) throw err;
    if (err && ["ENOENT", "ENOTDIR", "EISDIR"].includes(err.code)) {
      throw new EngineError("CORRUPT_JOB_RECORD", "Job results directory missing or invalid during write", 3);
    }
    throw err;
  }
}

export class JobExecutor {
  constructor(store, plan, coordinatorKey, lease = null) {
    this.store = store;
    this.plan = plan;
    this.planHash = planRefHash(plan);
    this.coordinatorKey = coordinatorKey;
    this.lease = lease;
    this.resultsDir = path.join(jobDir(store, plan.id), "results");
    this.pidsDir = jobPidsDir(store, plan.id);
    // Pass-22/26 M1: never silently recreate a missing results/ directory on a recovered job (lease.generation > 1),
    // and validate all existing operation records in results/ BEFORE any recovered execution begins!
    if (lease && Number.isSafeInteger(lease.generation) && lease.generation > 1) {
      assertResultsDirExists(this.resultsDir);
    } else {
      mkdir(this.resultsDir);
      assertResultsDirExists(this.resultsDir);
    }
    listJobOperations(this.store, this.plan.id, this.coordinatorKey, this.plan);
    mkdir(this.pidsDir);
    this.cache = new Map();
    this.operations = [];
    this.operationAmounts = new Map();
    this.cancelFile = jobCancelPath(store, plan.id);
    this.pidFile = jobChildPidPath(store, plan.id);
    this.leaseFile = path.join(jobDir(store, plan.id), "lease.json");
  }

  pidFileFor(invocationId) {
    const opKey = hash("job-operation", [this.plan.contractHash, this.plan.id, invocationId]);
    return path.join(this.pidsDir, `${opKey}.pid`);
  }

  pidMetaFor(invocationId) {
    const opKey = hash("job-operation", [this.plan.contractHash, this.plan.id, invocationId]);
    return {
      jobId: this.plan.id,
      opKey,
      invocationId,
      leaseGeneration: this.lease?.generation ?? 1,
      leaseNonce: this.lease?.nonce ?? null,
    };
  }

  operationManifest() {
    assertResultsDirExists(this.resultsDir);
    // Reconcile against all authentic ops on disk so even ops from a prior crashed attempt are included in the manifest.
    const onDisk = listJobOperations(this.store, this.plan.id, this.coordinatorKey, this.plan);
    const keys = sorted(new Set([...this.operations, ...onDisk.map(x => x.operation.opKey)]));
    let total = zeroBudget();
    for (const { operation } of onDisk) {
      total = budgetAdd(total, operation.actual ?? operation.need ?? zeroBudget());
    }
    return { operations: keys, total };
  }

  run(id, need, ticket, isPrivate, execute) {
    assertActiveLease(this.store, this.plan.id, this.lease);
    if (isJobCancelled(this.store, this.plan.id)) {
      const result = { error: "INTERRUPTED_OPERATION" };
      const receipt = this.store.receipt(result, isPrivate);
      return { result, receipt, recovered: false, interrupted: true };
    }
    // Pass-23/26 M1: validate results/ dir AND existing operation entries at op access before reading/executing!
    assertResultsDirExists(this.resultsDir);
    listJobOperations(this.store, this.plan.id, this.coordinatorKey, this.plan);
    const opKey = hash("job-operation", [this.plan.contractHash, this.plan.id, id]);
    const file = path.join(this.resultsDir, `${opKey}.json`);
    const writeSignedAtomic = body => withJobLeaseLock(this.store, this.plan.id, () => {
      assertActiveLease(this.store, this.plan.id, this.lease);
      const mac = signJobRecord(this.coordinatorKey, "job-op-v1", body);
      writeExistingDirAtomic(file, { ...body, mac });
    });
    const initial = {
      opKey,
      invocationId: id,
      planHash: this.planHash,
      jobId: this.plan.id,
      request: this.plan.requestId,
      inputHash: this.plan.inputHash,
      leaseGeneration: this.lease?.generation ?? 1,
      leaseNonce: this.lease?.nonce ?? null,
      ticket,
      private: isPrivate,
      need,
      actual: null,
      receipt: null,
      started: Date.now(),
    };
    let operation;
    let recovered = false;
    if (exists(file)) {
      let rawOp;
      try {
        const st = fs.lstatSync(file);
        requireThat(st.isFile(), "CORRUPT_JOB_RECORD", "Job operation record is not a regular file", 3);
        rawOp = read(file);
      } catch (err) {
        if (err instanceof EngineError && err.code === "CORRUPT_JOB_RECORD") throw err;
        throw new EngineError("CORRUPT_JOB_RECORD", "Job operation record missing or malformed during read", 3);
      }
      operation = verifyJobRecord(this.coordinatorKey, "job-op-v1", rawOp);
      requireThat(
        operation.opKey === opKey &&
        operation.invocationId === id &&
        operation.jobId === this.plan.id &&
        operation.planHash === this.planHash &&
        operation.request === this.plan.requestId &&
        operation.inputHash === this.plan.inputHash &&
        canonical(operation.need) === canonical(need),
        "CORRUPT_JOB_RECORD",
        "Existing job operation record does not match authenticated plan",
        3
      );
      recovered = true;
      if (!operation.receipt) {
        const result = { error: "INTERRUPTED_OPERATION" };
        operation.actual = need;
        operation.receipt = this.store.receipt(result, isPrivate);
        operation.leaseGeneration = this.lease?.generation ?? operation.leaseGeneration ?? 1;
        operation.leaseNonce = this.lease?.nonce ?? operation.leaseNonce ?? null;
        writeSignedAtomic(operation);
      }
    } else {
      writeSignedAtomic(initial);
      const { result, actual } = execute();
      operation = {
        ...initial,
        actual,
        receipt: this.store.receipt(result, isPrivate),
        finished: Date.now(),
      };
      writeSignedAtomic(operation);
    }
    this.operations.push(opKey);
    this.operationAmounts.set(opKey, operation.actual ?? operation.need ?? zeroBudget());
    return {
      result: this.store.readReceipt(operation.receipt, isPrivate),
      receipt: operation.receipt,
      recovered,
    };
  }
}

export function jobIdFor(config, requestId, inputHash, ticket, candidate, kind = "submit", extra = null) {
  return hash("evaluation-job-v1", [
    config.contractHash,
    kind,
    requestId,
    inputHash,
    ticket?.id ?? null,
    ticket?.planEpoch ?? 0,
    ticket?.evalRetries ?? 0,
    candidate?.artifact ?? null,
    candidate?.snapshot ?? null,
    extra,
  ]);
}

export function fencingTokenFor(jobId, generation, rev) {
  return hash("fence-v1", [jobId, generation, rev]);
}

export function writeJobHeartbeat(store, jobId, lease) {
  return withJobLeaseLock(store, jobId, () => {
    const file = path.join(jobDir(store, jobId), "lease.json");
    if (!exists(file)) return;
    assertActiveLease(store, jobId, lease);
    atomicWrite(file, canonical({ ...lease, heartbeatAtMs: Date.now() }));
  });
}
