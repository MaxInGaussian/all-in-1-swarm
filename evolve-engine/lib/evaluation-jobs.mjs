import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  EngineError, canonical, hash, parseJSON, requireThat, sorted,
} from "./canonical.mjs";
import { budgetAdd, zeroBudget } from "./contract.mjs";
import { atomicWrite, ownerHasExited, processStart, syncDir, writeJSON } from "./store.mjs";

const exists = file => fs.existsSync(file);
const read = file => parseJSON(fs.readFileSync(file));
const mkdir = directory => fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const nonce = () => randomBytes(16).toString("hex");

export function jobsRoot(store) {
  return store.file("transactions", "jobs");
}

export function jobDir(store, jobId) {
  return path.join(jobsRoot(store), jobId);
}

export function requestPointerPath(store, requestId) {
  return path.join(jobsRoot(store), `req-${hash("job-request", requestId)}.json`);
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

export function readJobPlan(store, jobId) {
  const file = path.join(jobDir(store, jobId), "plan.json");
  return exists(file) ? read(file) : null;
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
  return exists(path.join(jobDir(store, jobId), "cancel.json"));
}

export function markJobCancelled(store, jobId, reason = "USER_STOP") {
  const dir = jobDir(store, jobId);
  if (!exists(dir)) return false;
  writeJSON(path.join(dir, "cancel.json"), {
    jobId,
    reason,
    cancelledAtMs: Date.now(),
  });
  return true;
}

export function readJobCompleted(store, jobId) {
  const file = path.join(jobDir(store, jobId), "completed.json");
  return exists(file) ? read(file) : null;
}

export function writeJobCompleted(store, jobId, data) {
  const dir = jobDir(store, jobId);
  mkdir(dir);
  writeJSON(path.join(dir, "completed.json"), data);
}

export function createJobRecord(store, plan, requestId, inputHash) {
  const dir = jobDir(store, plan.id);
  mkdir(path.join(dir, "results"));
  writeJSON(path.join(dir, "plan.json"), plan);
  const lease = writeJobLease(store, plan.id);
  writeJSON(requestPointerPath(store, requestId), {
    requestId,
    inputHash,
    jobId: plan.id,
    kind: plan.kind,
  });
  return { plan, lease };
}

export function claimExistingJob(store, requestId, inputHash) {
  const ptr = readRequestPointer(store, requestId);
  if (!ptr) return null;
  requireThat(ptr.inputHash === inputHash, "CONFLICT", "Request ID reused with different input", 3);
  const plan = readJobPlan(store, ptr.jobId);
  if (!plan) return null;
  const lease = readJobLease(store, ptr.jobId);
  if (lease && !ownerHasExited(lease)) {
    throw new EngineError("BUSY", "Evaluation job is already running for this request", 3);
  }
  const nextLease = writeJobLease(store, ptr.jobId);
  return { plan, lease: nextLease, recovered: true };
}

export function listJobOperations(store, jobId) {
  const resultsDir = path.join(jobDir(store, jobId), "results");
  if (!exists(resultsDir)) return [];
  const files = sorted(fs.readdirSync(resultsDir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)));
  return files.map(name => ({
    file: path.join(resultsDir, name),
    operation: read(path.join(resultsDir, name)),
  }));
}

export function totalJobActuals(store, jobId) {
  let total = zeroBudget();
  let observedUtcMs = 0;
  for (const { operation } of listJobOperations(store, jobId)) {
    const amount = operation.actual ?? operation.need ?? zeroBudget();
    total = budgetAdd(total, amount);
    if (Number.isSafeInteger(operation.started)) {
      observedUtcMs = Math.max(observedUtcMs, operation.started);
    }
  }
  return { total, observedUtcMs };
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
 * Writes durable per-invocation operation markers under transactions/jobs/<jobId>/results/
 * so crashes never double-charge or rerun completed invocations.
 */
export class JobExecutor {
  constructor(store, plan) {
    this.store = store;
    this.plan = plan;
    this.resultsDir = path.join(jobDir(store, plan.id), "results");
    mkdir(this.resultsDir);
    this.cache = new Map();
    this.operations = [];
  }

  run(id, need, ticket, isPrivate, execute) {
    if (isJobCancelled(this.store, this.plan.id)) {
      const result = { error: "INTERRUPTED_OPERATION" };
      const receipt = this.store.receipt(result, isPrivate);
      return { result, receipt };
    }
    const key = hash("job-operation", [this.plan.contractHash, this.plan.id, id]);
    const file = path.join(this.resultsDir, `${key}.json`);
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
      operation = read(file);
      requireThat(
        operation.inputHash === this.plan.inputHash && canonical(operation.need) === canonical(need),
        "CONFLICT",
        undefined,
        3
      );
      if (!operation.receipt) {
        const result = { error: "INTERRUPTED_OPERATION" };
        operation.actual = need;
        operation.receipt = this.store.receipt(result, isPrivate);
        writeJSON(file, operation);
      }
    } else {
      writeJSON(file, initial);
      const { result, actual } = execute();
      operation = {
        ...initial,
        actual,
        receipt: this.store.receipt(result, isPrivate),
        finished: Date.now(),
      };
      writeJSON(file, operation);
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
    ticket.id,
    ticket.planEpoch,
    ticket.evalRetries ?? 0,
    candidate.artifact,
    candidate.snapshot,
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
