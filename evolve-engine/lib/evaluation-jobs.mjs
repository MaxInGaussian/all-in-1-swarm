import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  EngineError, canonical, hash, isHash, isRecord, parseJSON, requireThat, sorted,
} from "./canonical.mjs";
import { budgetAdd, zeroBudget } from "./contract.mjs";
import { atomicWrite, ownerHasExited, processStart, syncDir, writeJSON } from "./store.mjs";

const exists = file => fs.existsSync(file);
const read = file => parseJSON(fs.readFileSync(file));
const mkdir = directory => fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const nonce = () => randomBytes(16).toString("hex");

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
  return store.file("transactions", "jobs");
}

export function jobDir(store, jobId) {
  return path.join(jobsRoot(store), jobId);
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

export function makeLease() {
  return {
    host: os.hostname(),
    pid: process.pid,
    start: processStart(process.pid),
    nonce: nonce(),
    startedAtMs: Date.now(),
  };
}

export function readRequestPointer(store, requestId) {
  const file = requestPointerPath(store, requestId);
  return exists(file) ? read(file) : null;
}

export function readJobPlan(store, jobId, coordinatorKey = null) {
  const file = path.join(jobDir(store, jobId), "plan.json");
  if (!exists(file)) return null;
  const raw = read(file);
  if (coordinatorKey) return verifyJobRecord(coordinatorKey, "job-plan-v1", raw);
  const { mac: _mac, ...body } = raw;
  return body;
}

export function readJobLease(store, jobId) {
  const file = path.join(jobDir(store, jobId), "lease.json");
  return exists(file) ? read(file) : null;
}

export function writeJobLease(store, jobId, lease = makeLease()) {
  const dir = jobDir(store, jobId);
  mkdir(dir);
  writeJSON(path.join(dir, "lease.json"), lease);
  return lease;
}

export function isJobCancelled(store, jobId) {
  return exists(jobCancelPath(store, jobId));
}

export function terminateJobChild(store, jobId) {
  const pidFile = jobChildPidPath(store, jobId);
  if (!exists(pidFile)) return;
  try {
    const info = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    const pgid = info?.pgid;
    if (Number.isSafeInteger(pgid) && pgid > 0) {
      try { process.kill(-pgid, "SIGTERM"); } catch { /* ignore */ }
      try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
    }
  } catch {
    // ignore unreadable pid marker
  }
}

export function markJobCancelled(store, jobId, reason = "USER_STOP") {
  const dir = jobDir(store, jobId);
  if (!exists(dir)) return false;
  writeJSON(jobCancelPath(store, jobId), {
    jobId,
    reason,
    cancelledAtMs: Date.now(),
  });
  terminateJobChild(store, jobId);
  return true;
}

export function readJobCompleted(store, jobId, coordinatorKey = null, expectedPlan = null) {
  const file = path.join(jobDir(store, jobId), "completed.json");
  if (!exists(file)) return null;
  const raw = read(file);
  const body = coordinatorKey ? verifyJobRecord(coordinatorKey, "job-completed-v1", raw) : raw;
  if (expectedPlan) {
    requireThat(
      body.jobId === expectedPlan.id &&
      body.kind === expectedPlan.kind &&
      body.fencingToken === expectedPlan.fencingToken &&
      body.requestId === expectedPlan.requestId &&
      body.inputHash === expectedPlan.inputHash,
      "CORRUPT_JOB_RECORD",
      "Completed job record does not match authenticated job plan",
      3
    );
  }
  return body;
}

export function writeJobCompleted(store, jobId, data, coordinatorKey) {
  const dir = jobDir(store, jobId);
  mkdir(dir);
  const mac = signJobRecord(coordinatorKey, "job-completed-v1", data);
  writeJSON(path.join(dir, "completed.json"), { ...data, mac });
}

export function stateOwnsJob(state, plan) {
  if (!state || !plan) return false;
  if (plan.kind === "release") {
    return state.phase === "FINALIZING" &&
      state.releaseJob?.jobId === plan.id &&
      state.releaseJob?.fencingToken === plan.fencingToken;
  }
  const ticket = state.tickets?.[plan.ticketId];
  if (!ticket) return false;
  if (plan.kind === "replay") {
    const entry = ticket.replayJobs?.[String(plan.seat)];
    return ticket.status === "VERIFYING" &&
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
  const lease = writeJobLease(store, plan.id);
  writeJSON(requestPointerPath(store, requestId), {
    requestId,
    inputHash,
    jobId: plan.id,
    kind: plan.kind,
  });
  return { plan, lease };
}

export function claimExistingJob(store, state, requestId, inputHash, coordinatorKey) {
  const ptr = readRequestPointer(store, requestId);
  if (!ptr) return null;
  let plan = null;
  try {
    plan = readJobPlan(store, ptr.jobId, coordinatorKey);
  } catch {
    plan = null;
  }
  if (!plan || !stateOwnsJob(state, plan)) {
    // Uncommitted orphan job created before state.json committed — clean up safely.
    cleanupJob(store, ptr.jobId, requestId, []);
    return null;
  }
  requireThat(ptr.inputHash === inputHash, "CONFLICT", "Request ID reused with different input", 3);
  const lease = readJobLease(store, ptr.jobId);
  if (lease && !ownerHasExited(lease)) {
    throw new EngineError("BUSY", "Evaluation job is already running for this request", 3);
  }
  const nextLease = writeJobLease(store, ptr.jobId);
  return { plan, lease: nextLease, recovered: true };
}

export function checkInFlightRequestReservation(store, state, requestId, inputHash, coordinatorKey = null) {
  const ptr = readRequestPointer(store, requestId);
  if (!ptr) return;
  let plan = null;
  try {
    plan = readJobPlan(store, ptr.jobId, coordinatorKey);
  } catch {
    plan = null;
  }
  if (!plan || !stateOwnsJob(state, plan)) {
    cleanupJob(store, ptr.jobId, requestId, []);
    return;
  }
  requireThat(ptr.inputHash === inputHash, "CONFLICT", "Request ID is already reserved by an in-flight job with different input", 3);
  throw new EngineError("BUSY", "Request ID is currently reserved by an in-flight evaluation job", 3);
}

export function listJobOperations(store, jobId, coordinatorKey = null, expectedPlan = null) {
  const resultsDir = path.join(jobDir(store, jobId), "results");
  if (!exists(resultsDir)) return [];
  const files = sorted(fs.readdirSync(resultsDir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)));
  return files.map(name => {
    const file = path.join(resultsDir, name);
    const raw = read(file);
    const operation = coordinatorKey ? verifyJobRecord(coordinatorKey, "job-op-v1", raw) : raw;
    if (expectedPlan) {
      requireThat(
        operation.jobId === expectedPlan.id &&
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

export function totalJobActuals(store, jobId, coordinatorKey = null, expectedPlan = null) {
  let total = zeroBudget();
  let observedUtcMs = 0;
  for (const { operation } of listJobOperations(store, jobId, coordinatorKey, expectedPlan)) {
    const amount = operation.actual ?? operation.need ?? zeroBudget();
    total = budgetAdd(total, amount);
    if (Number.isSafeInteger(operation.started)) {
      observedUtcMs = Math.max(observedUtcMs, operation.started);
    }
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
  for (const [file, receipt] of cacheEntries) {
    writeJSON(file, receipt);
  }
  const dir = jobDir(store, jobId);
  if (exists(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (requestId) {
    const ptr = requestPointerPath(store, requestId);
    fs.rmSync(ptr, { force: true });
  }
  if (exists(jobsRoot(store))) {
    syncDir(jobsRoot(store));
  }
}

/**
 * Job-scoped transaction adapter executed OUTSIDE writer.lock.
 * Writes authenticated per-invocation operation markers under transactions/jobs/<jobId>/results/
 * so crashes never double-charge or rerun completed invocations.
 */
export class JobExecutor {
  constructor(store, plan, coordinatorKey) {
    this.store = store;
    this.plan = plan;
    this.coordinatorKey = coordinatorKey;
    this.resultsDir = path.join(jobDir(store, plan.id), "results");
    mkdir(this.resultsDir);
    this.cache = new Map();
    this.operations = [];
    this.cancelFile = jobCancelPath(store, plan.id);
    this.pidFile = jobChildPidPath(store, plan.id);
  }

  run(id, need, ticket, isPrivate, execute) {
    if (isJobCancelled(this.store, this.plan.id)) {
      const result = { error: "INTERRUPTED_OPERATION" };
      const receipt = this.store.receipt(result, isPrivate);
      return { result, receipt };
    }
    const key = hash("job-operation", [this.plan.contractHash, this.plan.id, id]);
    const file = path.join(this.resultsDir, `${key}.json`);
    const writeSigned = body => {
      const mac = signJobRecord(this.coordinatorKey, "job-op-v1", body);
      writeJSON(file, { ...body, mac });
    };
    const initial = {
      jobId: this.plan.id,
      request: this.plan.requestId,
      inputHash: this.plan.inputHash,
      ticket,
      private: isPrivate,
      need,
      actual: null,
      receipt: null,
      started: Date.now(),
    };
    let operation;
    if (exists(file)) {
      operation = verifyJobRecord(this.coordinatorKey, "job-op-v1", read(file));
      requireThat(
        operation.jobId === this.plan.id &&
        operation.inputHash === this.plan.inputHash &&
        canonical(operation.need) === canonical(need),
        "CONFLICT",
        undefined,
        3
      );
      if (!operation.receipt) {
        const result = { error: "INTERRUPTED_OPERATION" };
        operation.actual = need;
        operation.receipt = this.store.receipt(result, isPrivate);
        writeSigned(operation);
      }
    } else {
      writeSigned(initial);
      const { result, actual } = execute();
      operation = {
        ...initial,
        actual,
        receipt: this.store.receipt(result, isPrivate),
        finished: Date.now(),
      };
      writeSigned(operation);
    }
    this.operations.push(key);
    return {
      result: this.store.readReceipt(operation.receipt, isPrivate),
      receipt: operation.receipt,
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
  const file = path.join(jobDir(store, jobId), "lease.json");
  if (!exists(file)) return;
  atomicWrite(file, canonical({ ...lease, heartbeatAtMs: Date.now() }));
}
