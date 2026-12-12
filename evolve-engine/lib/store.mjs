import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EngineError, canonical, hash, isHash, parseJSON, requireThat, sha256, sorted } from "./canonical.mjs";
import { BUDGET_KEYS, budgetAdd, validateConfig, zeroBudget } from "./contract.mjs";
import { capture, localPath, materialize, relativePath, snapshotHash, walk } from "./snapshot.mjs";

const nonce = () => randomBytes(16).toString("hex");
const exists = file => fs.existsSync(file);
const mkdir = directory => fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const read = file => parseJSON(fs.readFileSync(file));

export function syncDir(directory) {
  const fd = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function atomicWrite(file, data, mode = 0o600) {
  const directory = path.dirname(file);
  mkdir(directory);
  const temporary = path.join(directory, `.write-${nonce()}`);
  try {
    const fd = fs.openSync(temporary, "wx", mode);
    try {
      fs.writeFileSync(fd, data);
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
    syncDir(directory);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
export const writeJSON = (file, value) => atomicWrite(file, canonical(value));

export function processStart(pid) {
  try {
    // Linux start ticks distinguish even immediate PID reuse.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return "proc:" + stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    try {
      return "ps:" + execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim();
    } catch {
      return null;
    }
  }
}

export function ownerHasExited(owner) {
  if (owner?.host !== os.hostname() || !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0 || (owner.start !== null && typeof owner.start !== "string")) return false;
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    return error.code === "ESRCH";
  }
  // Restricted systems can deny process start-time queries. Reclaim only on ESRCH there.
  const current = owner.start && processStart(owner.pid);
  return current && current !== owner.start;
}

export function withLock(directory, callback, { waitMs = 0 } = {}) {
  mkdir(path.dirname(directory));
  const owner = { host: os.hostname(), pid: process.pid, start: processStart(process.pid), nonce: nonce() };
  const deadline = waitMs > 0 ? Date.now() + waitMs : 0;
  const create = () => {
    fs.mkdirSync(directory, { mode: 0o700 });
    writeJSON(path.join(directory, "owner.json"), owner);
    syncDir(path.dirname(directory));
  };
  const acquire = () => {
    try {
      create();
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const recovery = directory + ".recovery";
      try {
        fs.mkdirSync(recovery, { mode: 0o700 });
      } catch (failure) {
        if (failure.code !== "EEXIST") throw failure;
        throw new EngineError("BUSY", "Lock recovery ownership is already held", 3);
      }
      try {
        let previous;
        try {
          previous = read(path.join(directory, "owner.json"));
        } catch (readErr) {
          // A writer can finish or still be creating owner.json between mkdir failing and recovery.
          if (!exists(directory)) return acquire();
          if (readErr?.code === "ENOENT" && deadline > Date.now()) {
            throw new EngineError("BUSY", "Lock owner metadata is being initialized", 3);
          }
          throw new EngineError("LOCK_RECOVERY_REQUIRED", "Lock ownership is ambiguous", 3);
        }
        if (!ownerHasExited(previous)) throw new EngineError("BUSY", "A writer owns this run or its identity cannot be disproved", 3);
        fs.rmSync(directory, { recursive: true });
        try {
          create();
        } catch (failure) {
          if (failure.code === "EEXIST") throw new EngineError("BUSY", undefined, 3);
          throw failure;
        }
      } finally {
        fs.rmdirSync(recovery);
      }
    }
  };
  for (;;) {
    try {
      acquire();
      break;
    } catch (error) {
      if (error instanceof EngineError && error.code === "BUSY" && deadline > Date.now()) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
        continue;
      }
      throw error;
    }
  }
  try {
    return callback();
  } finally {
    const ownerFile = path.join(directory, "owner.json");
    if (exists(ownerFile) && read(ownerFile).nonce === owner.nonce) {
      fs.rmSync(directory, { recursive: true });
      syncDir(path.dirname(directory));
    }
  }
}

export class Store {
  constructor(directory) {
    this.directory = directory;
  }

  file(...parts) {
    return path.join(this.directory, ...parts);
  }

  config() {
    return validateConfig(read(this.file("config.json")));
  }

  inputs() {
    return read(this.file("private", "inputs.json"));
  }

  state() {
    return read(this.file("state.json"));
  }

  put(bytes) {
    const id = sha256(bytes);
    const location = this.file("objects", id);
    if (!exists(location)) atomicWrite(location, bytes);
    else this.blob(id);
    return id;
  }

  blob(id) {
    requireThat(isHash(id), "INVALID_OBJECT", undefined, 3);
    let bytes;
    try {
      bytes = fs.readFileSync(this.file("objects", id));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      throw new EngineError("MISSING_OBJECT", id, 3);
    }
    requireThat(sha256(bytes) === id, "CORRUPT_OBJECT", id, 3);
    return bytes;
  }

  putJSON(value) {
    return this.put(Buffer.from(canonical(value)));
  }

  json(id) {
    return parseJSON(this.blob(id));
  }

  putSnapshot(entries, blobs = new Map()) {
    for (const bytes of blobs.values()) this.put(bytes);
    const digest = snapshotHash(entries);
    const file = this.file("transactions", `snapshot-${digest}.json`);
    if (!exists(file)) writeJSON(file, entries);
    return digest;
  }

  snapshot(id) {
    requireThat(isHash(id), "INVALID_SNAPSHOT", undefined, 3);
    const entries = read(this.file("transactions", `snapshot-${id}.json`));
    requireThat(snapshotHash(entries) === id, "CORRUPT_SNAPSHOT", id, 3);
    return entries;
  }

  receipt(value, isPrivate = false) {
    const bytes = Buffer.from(canonical(value));
    const id = sha256(bytes);
    const file = this.file(isPrivate ? "private" : "receipts", `${id}.json`);
    if (!exists(file)) atomicWrite(file, bytes);
    else this.readReceipt(id, isPrivate);
    return id;
  }

  readReceipt(id, isPrivate = false) {
    requireThat(isHash(id), "INVALID_RECEIPT", undefined, 3);
    const bytes = fs.readFileSync(this.file(isPrivate ? "private" : "receipts", `${id}.json`));
    requireThat(sha256(bytes) === id, "CORRUPT_RECEIPT", id, 3);
    return parseJSON(bytes);
  }

  publicBundle(manifest, entries) {
    const members = sorted(entries.keys()).map(file => ({
      path: relativePath(file), bytes: entries.get(file).length, sha256: sha256(entries.get(file)),
    }));
    const body = { ...manifest, members };
    const id = hash("bundle", body);
    const target = this.file("bundles", id);
    if (!exists(target)) {
      mkdir(path.dirname(target));
      const temporary = fs.mkdtempSync(this.file("bundles", ".bundle-"));
      try {
        for (const file of members) atomicWrite(path.join(temporary, file.path), entries.get(file.path), 0o444);
        atomicWrite(path.join(temporary, "manifest.json"), canonical({ ...body, content_sha256: id }), 0o444);
        syncDir(temporary);
        fs.renameSync(temporary, target);
        syncDir(path.dirname(target));
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    }
    this.bundle(id);
    return id;
  }

  bundle(id) {
    requireThat(isHash(id), "INVALID_BUNDLE", undefined, 3);
    const directory = this.file("bundles", id);
    const files = walk(directory);
    const manifest = read(localPath(directory, "manifest.json"));
    const { content_sha256, ...body } = manifest;
    requireThat(content_sha256 === id && hash("bundle", body) === id, "BUNDLE_MISMATCH", id, 3);
    requireThat(canonical(files) === canonical(sorted(["manifest.json", ...manifest.members.map(x => x.path)])),
      "BUNDLE_MEMBERS_MISMATCH", id, 3);
    for (const member of manifest.members) {
      const bytes = fs.readFileSync(localPath(directory, member.path));
      requireThat(bytes.length === member.bytes && sha256(bytes) === member.sha256, "BUNDLE_MEMBER_MISMATCH", member.path, 3);
    }
    return { directory, manifest };
  }

  workspace(id, snapshot) {
    requireThat(/^[a-f0-9]{64}$/.test(id), "INVALID_TICKET");
    const directory = this.workerDirectory();
    const root = path.join(directory, `workspace-${id}`);
    if (!exists(root)) {
      mkdir(directory);
      const temporary = fs.mkdtempSync(path.join(directory, ".workspace-"));
      try {
        materialize(temporary, this.snapshot(snapshot), digest => this.blob(digest));
        fs.renameSync(temporary, root);
        syncDir(path.dirname(root));
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    }
    return root;
  }

  workerDirectory() {
    return this.directory.split(path.sep).slice(0, -2).join(path.sep) + ".workspaces" +
      path.sep + path.basename(path.dirname(this.directory)) + path.sep + path.basename(this.directory);
  }

  verifyState(config, state) {
    requireThat([1, 2].includes(state.version) && state.version === config.version && state.config === config.contractHash,
      "STATE_DRIFT", undefined, 3);
    for (const candidate of Object.values(state.history)) {
      for (const entry of this.snapshot(candidate.snapshot)) this.blob(entry[3]);
      if (candidate.bundle) this.bundle(candidate.bundle);
      if (candidate.eval) this.readReceipt(candidate.eval);
    }
    for (const vote of state.ledger) this.readReceipt(vote.receipt);
    for (const replay of state.replays) this.readReceipt(replay.evaluation);
    if (state.hiddenReceipt) this.readReceipt(state.hiddenReceipt, true);
  }

  mutate(requestId, input, transition) {
    let waitMs = 0;
    try {
      if (this.config()?.evaluationPolicy) waitMs = 3000;
    } catch {
      waitMs = 0;
    }
    return withLock(this.file("transactions", "writer.lock"), () => {
      const config = this.config();
      const state = this.state();
      this.verifyState(config, state);
      const inputHash = hash("request", input);
      const cached = Object.hasOwn(state.requests, requestId) ? state.requests[requestId] : null;
      if (cached) {
        requireThat(cached.inputHash === inputHash, "CONFLICT", "Request ID reused with different input", 3);
        return this.json(cached.resultHash);
      }
      const reqPtrFile = this.file("transactions", "jobs", `req-${hash("job-request", requestId)}.json`);
      if (exists(reqPtrFile)) {
        const ptr = read(reqPtrFile);
        const planFile = this.file("transactions", "jobs", ptr.jobId, "plan.json");
        let owned = false;
        if (exists(planFile)) {
          const p = read(planFile);
          if (p.kind === "release") {
            owned = state.phase === "FINALIZING" && state.releaseJob?.jobId === p.id;
          } else {
            const tk = state.tickets?.[p.ticketId];
            owned = p.kind === "replay"
              ? tk?.status === "VERIFYING" && tk?.replayJobs?.[String(p.seat)]?.jobId === p.id
              : tk?.status === "EVALUATING" && tk?.activeJob === p.id;
          }
        }
        if (owned) {
          requireThat(ptr.inputHash === inputHash, "CONFLICT", "Request ID reused with different input while job is in flight", 3);
          throw new EngineError("BUSY", "Request ID is currently reserved by an in-flight evaluation job", 3);
        }
        fs.rmSync(reqPtrFile, { force: true });
      }
      const transaction = new Transaction(this, state, requestId, inputHash);
      transaction.reconcile();
      const response = transition(config, state, transaction);
      state.requests[requestId] = { inputHash, resultHash: this.putJSON(response) };
      state.rev++;
      writeJSON(this.file("state.json"), state);
      transaction.clean();
      return response;
    }, { waitMs });
  }
}

export class Transaction {
  constructor(store, state, requestId, inputHash) {
    Object.assign(this, { store, state, requestId, inputHash });
    this.directory = store.file("transactions", "operations");
    mkdir(this.directory);
    this.current = [];
    this.cache = new Map();
  }

  reconcile() {
    for (const file of sorted(fs.readdirSync(this.directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name)))) {
      const location = path.join(this.directory, file);
      const operation = read(location);
      if (operation.rev < this.state.rev) {
        fs.unlinkSync(location);
        continue;
      }
      requireThat(operation.rev === this.state.rev, "OPERATION_REVISION_DRIFT", undefined, 3);
      if (operation.request === this.requestId) {
        requireThat(operation.inputHash === this.inputHash, "CONFLICT", undefined, 3);
        continue;
      }
      this.charge(operation.actual ?? operation.need);
      this.current.push(location);
      const ticket = operation.ticket && this.state.tickets[operation.ticket];
      if (ticket && this.state.activeTicket === ticket.id) {
        ticket.status = "INCOMPLETE";
        ticket.reason = "INTERRUPTED_OPERATION";
        this.state.activeTicket = null;
        this.release(ticket.reservation);
        ticket.reservation = zeroBudget();
        for (const dispatch of this.state.dispatches.filter(d => d.ticket === ticket.id && d.status === "pending")) {
          dispatch.status = "infra";
        }
        if (this.state.phase === "WAITING_VERIFIER") this.state.phase = "ACTIVE";
      }
      if (operation.private && this.state.phase === "FINALIZING") {
        this.state.phase = "NO_RELEASE";
        this.state.reason = "INTERRUPTED_HIDDEN_RELEASE";
      }
    }
  }

  charge(amount) {
    this.state.usage = budgetAdd(this.state.usage, amount);
    this.state.clock.activeMs = this.state.usage.activeMs;
  }

  release(amount) {
    for (const key of BUDGET_KEYS) {
      requireThat(this.state.reserved[key] >= (amount[key] ?? 0), "RESERVATION_DRIFT", undefined, 3);
      this.state.reserved[key] -= amount[key] ?? 0;
    }
  }

  run(id, need, ticket, isPrivate, execute) {
    const key = hash("operation", [this.state.config, this.requestId, id]);
    const file = path.join(this.directory, `${key}.json`);
    const initial = { rev: this.state.rev, request: this.requestId, inputHash: this.inputHash, ticket,
      private: isPrivate, need, actual: null, receipt: null, started: Date.now() };
    let operation;
    if (exists(file)) {
      operation = read(file);
      requireThat(operation.inputHash === this.inputHash && canonical(operation.need) === canonical(need), "CONFLICT", undefined, 3);
      if (!operation.receipt) {
        const result = { error: "INTERRUPTED_OPERATION" };
        operation.actual = need;
        operation.receipt = this.store.receipt(result, isPrivate);
        writeJSON(file, operation);
      }
    } else {
      writeJSON(file, initial);
      const { result, actual } = execute();
      operation = { ...initial, actual, receipt: this.store.receipt(result, isPrivate) };
      writeJSON(file, operation);
    }
    this.charge(operation.actual);
    this.state.clock.observedUtcMs = Math.max(this.state.clock.observedUtcMs, operation.started);
    this.current.push(file);
    return { result: this.store.readReceipt(operation.receipt, isPrivate), receipt: operation.receipt };
  }

  clean() {
    for (const [file, receipt] of this.cache) writeJSON(file, receipt);
    for (const file of new Set(this.current)) fs.rmSync(file, { force: true });
    syncDir(this.directory);
  }
}

/** Durable journal before the first per-file rename. Re-entry accepts only before/after bytes. */
export function recoverApply(store, config, candidate, manifest, optional) {
  const file = store.file("transactions", "apply.json");
  const projectLock = path.join(os.tmpdir(), `swarm-apply-${config.repoHash}.lock`);
  return withLock(projectLock, () => {
    let journal;
    const existed = exists(file);
    if (existed) {
      journal = read(file);
      requireThat(journal.artifact === candidate.artifact && journal.bundle === candidate.bundle, "APPLY_CONFLICT", undefined, 3);
    } else {
      const current = capture(config.repo, config.inventory, { optional });
      requireThat(current.hash === config.baseline, "BASELINE_DRIFT", undefined, 3);
      journal = { artifact: candidate.artifact, bundle: candidate.bundle, before: config.baseline,
        after: candidate.snapshot, paths: manifest.files };
      writeJSON(file, journal);
    }
    function currentVersion(delta) {
      const target = localPath(config.repo, delta.path);
      const current = capture(config.repo, [delta.path], { optional: [delta.path] }).entries[0];
      return { target, digest: current?.[3] ?? null, mode: current?.[1] ?? null };
    }
    const isBefore = (current, delta) => current.digest === delta.before && current.mode === delta.modeBefore;
    const isAfter = (current, delta) => current.digest === delta.after && current.mode === delta.modeAfter;
    for (const delta of journal.paths) {
      const current = currentVersion(delta);
      requireThat(isBefore(current, delta) || isAfter(current, delta), "APPLY_CONFLICT", delta.path, 3);
    }
    const changing = new Set(journal.paths.map(delta => delta.path));
    const unchanged = config.inventory.filter(relative => !changing.has(relative));
    requireThat(capture(config.repo, unchanged, { optional }).hash ===
      snapshotHash(store.snapshot(config.baseline).filter(([relative]) => !changing.has(relative))),
    existed ? "APPLY_CONFLICT" : "BASELINE_DRIFT", undefined, 3);
    for (const delta of journal.paths) {
      const current = currentVersion(delta);
      if (isAfter(current, delta)) continue;
      requireThat(isBefore(current, delta), "APPLY_CONFLICT", delta.path, 3);
      if (delta.after === null) {
        fs.unlinkSync(current.target);
        syncDir(path.dirname(current.target));
      } else atomicWrite(current.target, store.blob(delta.after), delta.modeAfter);
    }
    requireThat(capture(config.repo, config.inventory, { optional }).hash === candidate.snapshot, "APPLY_CONFLICT", undefined, 3);
    return { artifact: candidate.artifact, bundle: candidate.bundle, before: config.baseline,
      after: candidate.snapshot, journal: store.putJSON(journal) };
  });
}
