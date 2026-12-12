/**
 * Atomic 0600 JSON state store + race-free single-instance PID lockfile + message_id dedup.
 * Zero npm dependencies — Node.js >= 20 built-ins only.
 */

import { realpathSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const STATE_VERSION = 1;
const MAX_DEDUP_ENTRIES = 10_000;
const MAX_PICKERS_PER_SCOPE = 5;
const MAX_KNOWN_PICKER_IDS = 500;
const MAX_EVOLVE_WATERMARKS = 500;
const MAX_EVOLVE_RUNS = 500;

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function ensurePrivateDir(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // Best-effort on filesystems that ignore POSIX chmod.
  }
}

function fsyncDirBestEffort(dirPath) {
  let fd;
  try {
    fd = openSync(dirPath, "r");
    fsyncSync(fd);
  } catch {
    // Some platforms/filesystems do not support fsync on directories.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function atomicWriteJsonPrivate(filePath, data) {
  const dir = dirname(filePath);
  ensurePrivateDir(dir);
  const tmpPath = join(dir, `.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const payload = JSON.stringify(data, null, 2) + "\n";
  let fd;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeFileSync(fd, payload, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // ignore
    }
    fsyncDirBestEffort(dir);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Race-free single-instance lockfile for the bridge state directory.
 * Writes PID + nonce to a private temp file first, fsyncs, then atomically hard-links
 * `bridge.lock` via `linkSync` so another process never sees an empty lockfile.
 */
export class InstanceLock {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.lockPath = join(stateDir, "bridge.lock");
    this.reclaimDir = join(stateDir, ".bridge.lock.reclaim");
    this.token = `${process.pid}:${randomBytes(8).toString("hex")}`;
    this.acquired = false;
  }

  #tryAcquireReclaimMutex() {
    const ownerPath = join(this.reclaimDir, "owner.json");
    const writeOwner = () => {
      const ofd = openSync(ownerPath, "wx", 0o600);
      try {
        writeFileSync(ofd, JSON.stringify({ pid: process.pid, token: this.token }) + "\n", "utf8");
        fsyncSync(ofd);
      } finally {
        closeSync(ofd);
      }
    };

    try {
      mkdirSync(this.reclaimDir, 0o700);
      try {
        writeOwner();
      } catch {
        // best-effort metadata inside exclusively created mutex dir
      }
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      // Only reclaim mutex if its owner PID is confirmed dead, using atomic renameSync so
      // two concurrent reclaimers can NEVER delete each other's newly created mutex!
      try {
        let ownerInfo = null;
        try {
          ownerInfo = JSON.parse(readFileSync(ownerPath, "utf8"));
        } catch {
          ownerInfo = null;
        }
        if (ownerInfo?.pid && isProcessAlive(ownerInfo.pid)) {
          return false;
        }
        const st = statSync(this.reclaimDir);
        if (!ownerInfo?.pid && Date.now() - st.mtimeMs < 5_000) {
          return false;
        }

        const deadDir = join(
          this.stateDir,
          `.bridge.lock.reclaim.dead.${process.pid}.${randomBytes(4).toString("hex")}`
        );
        // Atomic rename: only ONE reclaimer succeeds; any concurrent racer gets ENOENT.
        renameSync(this.reclaimDir, deadDir);
        try {
          try {
            unlinkSync(join(deadDir, "owner.json"));
          } catch {
            // ignore
          }
          rmdirSync(deadDir);
        } catch {
          // ignore cleanup failure on dead dir
        }

        mkdirSync(this.reclaimDir, 0o700);
        try {
          writeOwner();
        } catch {
          // ignore
        }
        return true;
      } catch {
        return false;
      }
    }
  }

  #releaseReclaimMutex() {
    const ownerPath = join(this.reclaimDir, "owner.json");
    try {
      const ownerInfo = JSON.parse(readFileSync(ownerPath, "utf8"));
      if (ownerInfo?.token !== this.token || ownerInfo?.pid !== process.pid) {
        return;
      }
    } catch {
      return;
    }
    try {
      unlinkSync(ownerPath);
    } catch {
      // ignore
    }
    try {
      rmdirSync(this.reclaimDir);
    } catch {
      // ignore
    }
  }

  acquire() {
    ensurePrivateDir(this.stateDir);
    const tmpPath = join(
      this.stateDir,
      `.lock.${process.pid}.${randomBytes(6).toString("hex")}`
    );
    const payload =
      JSON.stringify({
        pid: process.pid,
        token: this.token,
        startedAt: new Date().toISOString(),
      }) + "\n";

    let fd;
    try {
      fd = openSync(tmpPath, "wx", 0o600);
      writeFileSync(fd, payload, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;

      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          linkSync(tmpPath, this.lockPath);
          fsyncDirBestEffort(this.stateDir);
          this.acquired = true;
          return;
        } catch (err) {
          if (err?.code !== "EEXIST") throw err;

          let existing = null;
          try {
            existing = JSON.parse(readFileSync(this.lockPath, "utf8"));
          } catch {
            existing = null;
          }

          if (existing?.pid && isProcessAlive(existing.pid)) {
            throw new Error(
              `Another all-in-1-swarm-feishu instance is already running (PID ${existing.pid}, lock: ${this.lockPath}).`
            );
          }

          // Serialize stale-lock reclamation via atomic mkdir.
          if (!this.#tryAcquireReclaimMutex()) {
            continue;
          }
          try {
            let recheck = null;
            let lockMissing = false;
            try {
              recheck = JSON.parse(readFileSync(this.lockPath, "utf8"));
            } catch (readErr) {
              if (readErr?.code === "ENOENT") {
                lockMissing = true;
              } else {
                recheck = null;
              }
            }

            // If bridge.lock disappeared before we read it, NEVER call unlinkSync (a fast-path
            // starter could create a fresh live lock in the meantime); just try linkSync directly!
            if (!lockMissing) {
              if (recheck?.pid && isProcessAlive(recheck.pid)) {
                throw new Error(
                  `Another all-in-1-swarm-feishu instance is already running (PID ${recheck.pid}, lock: ${this.lockPath}).`
                );
              }
              try {
                unlinkSync(this.lockPath);
              } catch (unlinkErr) {
                if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
              }
            }

            try {
              linkSync(tmpPath, this.lockPath);
              fsyncDirBestEffort(this.stateDir);
              this.acquired = true;
              return;
            } catch (linkErr) {
              if (linkErr?.code !== "EEXIST") throw linkErr;
              // Another starter won the fast path; loop to check if it's alive.
            }
          } finally {
            this.#releaseReclaimMutex();
          }
        }
      }
      throw new Error(`Unable to acquire bridge lock at ${this.lockPath}.`);
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }

  release() {
    if (!this.acquired) return;
    this.acquired = false;
    try {
      const parsed = JSON.parse(readFileSync(this.lockPath, "utf8"));
      if (parsed?.token === this.token && parsed?.pid === process.pid) {
        unlinkSync(this.lockPath);
        fsyncDirBestEffort(this.stateDir);
      }
    } catch {
      // ignore
    }
  }
}

export class StateStore {
  constructor(
    stateDir,
    {
      dedupRetentionMs = 48 * 60 * 60 * 1000,
      now = () => Date.now(),
      recoverOnLoad = false,
    } = {}
  ) {
    this.stateDir = stateDir;
    this.statePath = join(stateDir, "state.json");
    this.dedupRetentionMs = dedupRetentionMs;
    this.now = now;
    this.data = this.#load();
    if (recoverOnLoad) {
      this.recoverInterrupted();
    }
  }

  #emptyState() {
    return {
      version: STATE_VERSION,
      dedup: {},
      chats: {},
      scopes: {},
      sessions: {},
      evolveRuns: {},
      evolveRunsOverflowed: false,
      evolveWatermarks: {},
    };
  }

  #load() {
    if (!existsSync(this.statePath)) {
      return this.#emptyState();
    }
    let raw;
    try {
      raw = readFileSync(this.statePath, "utf8");
    } catch (err) {
      throw new Error(
        `Failed to read bridge state file ${this.statePath}: ${err.message}. Refusing to overwrite existing state.`
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `Corrupt JSON in bridge state file ${this.statePath}: ${err.message}. Back up or remove it manually before restarting.`
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error(
        `Invalid root structure in bridge state file ${this.statePath}. Back up or remove it manually before restarting.`
      );
    }
    for (const key of ["dedup", "chats", "scopes", "sessions", "evolveRuns", "evolveWatermarks"]) {
      if (parsed[key] !== undefined && !isPlainObject(parsed[key])) {
        throw new Error(
          `Corrupt field "${key}" in bridge state file ${this.statePath} (expected object). Back up or remove it manually before restarting.`
        );
      }
    }
    const evolveRuns = parsed.evolveRuns ? parsed.evolveRuns : {};
    const evolveWatermarks = parsed.evolveWatermarks ? parsed.evolveWatermarks : {};
    // Backfill monotonic lastRev onto evolveRuns from evolveWatermarks for upgraded state files.
    for (const wm of Object.values(evolveWatermarks)) {
      if (wm && typeof wm.runId === "string" && typeof wm.lastRev === "number" && evolveRuns[wm.runId]) {
        const rec = evolveRuns[wm.runId];
        rec.lastRev = Math.max(typeof rec.lastRev === "number" ? rec.lastRev : -1, wm.lastRev);
      }
    }
    return {
      version: STATE_VERSION,
      dedup: parsed.dedup ? parsed.dedup : {},
      chats: parsed.chats ? parsed.chats : {},
      scopes: parsed.scopes ? parsed.scopes : {},
      sessions: parsed.sessions ? parsed.sessions : {},
      evolveRuns,
      evolveRunsOverflowed: Boolean(parsed.evolveRunsOverflowed),
      evolveWatermarks,
    };
  }

  /**
   * Call ONLY after InstanceLock.acquire(). Re-reads state.json from disk first so we
   * never overwrite state flushed by a previous dying instance, then marks interrupted claims.
   */
  reloadAndRecover() {
    ensurePrivateDir(this.stateDir);
    this.data = this.#load();
    this.recoverInterrupted();
  }

  recoverInterrupted() {
    ensurePrivateDir(this.stateDir);
    let dirty = false;
    for (const entry of Object.values(this.data.dedup)) {
      if (entry && entry.status === "received") {
        entry.status = "interrupted";
        dirty = true;
      }
    }
    for (const session of Object.values(this.data.sessions)) {
      if (session && session.status === "running") {
        session.status = "idle";
        dirty = true;
      }
    }
    if (this.#pruneDedup(this.data)) dirty = true;
    if (dirty || existsSync(this.statePath)) {
      atomicWriteJsonPrivate(this.statePath, this.data);
    }
  }

  #pruneDedup(state = this.data) {
    const cutoff = this.now() - this.dedupRetentionMs;
    let changed = false;
    for (const [id, meta] of Object.entries(state.dedup)) {
      if (!meta || typeof meta.ts !== "number" || meta.ts < cutoff) {
        delete state.dedup[id];
        changed = true;
      }
    }
    const remaining = Object.entries(state.dedup);
    if (remaining.length > MAX_DEDUP_ENTRIES) {
      remaining.sort((a, b) => (a[1]?.ts || 0) - (b[1]?.ts || 0));
      const dropCount = remaining.length - MAX_DEDUP_ENTRIES;
      for (let i = 0; i < dropCount; i += 1) {
        delete state.dedup[remaining[i][0]];
      }
      changed = true;
    }
    return changed;
  }

  save() {
    this.#pruneDedup();
    atomicWriteJsonPrivate(this.statePath, this.data);
  }

  /**
   * Atomically claim a message_id before side effects.
   */
  claimMessage(messageId, chatId) {
    if (!messageId) return false;
    this.#pruneDedup();
    if (this.data.dedup[messageId]) {
      return false;
    }
    this.data.dedup[messageId] = {
      status: "received",
      ts: this.now(),
      chatId: chatId || "",
    };
    this.save();
    return true;
  }

  completeMessage(messageId, status = "done") {
    if (!messageId || !this.data.dedup[messageId]) return;
    this.data.dedup[messageId].status = status;
    this.data.dedup[messageId].completedAt = this.now();
    this.save();
  }

  getChatMeta(chatId) {
    if (!this.data.chats[chatId]) {
      this.data.chats[chatId] = {
        threadSupported: true,
        lastActiveAt: this.now(),
      };
    }
    return this.data.chats[chatId];
  }

  setChatThreadSupported(chatId, supported) {
    const meta = this.getChatMeta(chatId);
    meta.threadSupported = Boolean(supported);
    meta.lastActiveAt = this.now();
    this.save();
  }

  getScope(scopeKey, defaultCwd = "") {
    if (!this.data.scopes[scopeKey]) {
      this.data.scopes[scopeKey] = {
        activeConversationId: "",
        armedUntil: 0,
        armedCwd: "",
        activeCwd: defaultCwd,
        activeModel: "",
        activeEffort: null,
        activeEvolveRunId: "",
        activeEvolveMode: "",
        activeEvolveRepo: "",
        pickers: {},
        knownPickerIds: [],
        knownPickerIdsOverflowed: false,
        lastPickerMessageId: "",
      };
    }
    const scope = this.data.scopes[scopeKey];
    if (!Array.isArray(scope.knownPickerIds)) {
      scope.knownPickerIds = [];
    }
    if (typeof scope.activeModel !== "string") scope.activeModel = "";
    if (scope.activeEffort !== null && typeof scope.activeEffort !== "string") scope.activeEffort = null;
    if (typeof scope.activeEvolveRunId !== "string") scope.activeEvolveRunId = "";
    if (typeof scope.activeEvolveMode !== "string") scope.activeEvolveMode = "";
    if (typeof scope.activeEvolveRepo !== "string") scope.activeEvolveRepo = "";
    return scope;
  }

  armScope(scopeKey, { ttlMs, cwd = "", defaultCwd = "" }) {
    const scope = this.getScope(scopeKey, defaultCwd);
    scope.armedUntil = this.now() + ttlMs;
    scope.armedCwd = cwd || scope.activeCwd || defaultCwd;
    this.save();
    return scope;
  }

  isScopeArmed(scopeKey) {
    const scope = this.data.scopes[scopeKey];
    if (!scope || !scope.armedUntil) return false;
    return this.now() <= scope.armedUntil;
  }

  clearArmed(scopeKey) {
    const scope = this.data.scopes[scopeKey];
    if (!scope) return;
    scope.armedUntil = 0;
    scope.armedCwd = "";
    this.save();
  }

  setScopeActiveSession(scopeKey, conversationId, cwd = "") {
    const scope = this.getScope(scopeKey, cwd);
    scope.activeConversationId = conversationId || "";
    scope.armedUntil = 0;
    scope.armedCwd = "";
    if (cwd) scope.activeCwd = cwd;
    this.save();
    return scope;
  }

  /**
   * Atomically update BOTH scope active session AND session ownership/metadata in a single save().
   */
  attachSessionAtomic(scopeKey, conversationId, cwd, sessionPatch = {}) {
    const scope = this.getScope(scopeKey, cwd);
    scope.activeConversationId = conversationId || "";
    scope.armedUntil = 0;
    scope.armedCwd = "";
    if (cwd) scope.activeCwd = cwd;

    let session = null;
    if (conversationId) {
      const existing = this.data.sessions[conversationId] || {
        conversationId,
        title: "",
        cwd: "",
        scopeKey: "",
        ownerScopeKey: "",
        ownerOpenId: "",
        ownerChatType: "",
        createdAt: this.now(),
        updatedAt: this.now(),
        status: "idle",
        dashboardMessageId: "",
        dashboardCreatedAt: 0,
        boardWatermark: { dev: 0, ino: 0, offset: 0, lastSeq: 0 },
        lastSummary: "",
      };
      session = {
        ...existing,
        ...sessionPatch,
        conversationId,
        cwd: cwd || sessionPatch.cwd || existing.cwd || "",
        scopeKey,
        ownerScopeKey: existing.ownerScopeKey || sessionPatch.ownerScopeKey || scopeKey,
        ownerOpenId: existing.ownerOpenId || sessionPatch.ownerOpenId || "",
        ownerChatType: existing.ownerChatType || sessionPatch.ownerChatType || "",
        updatedAt: this.now(),
      };
      this.data.sessions[conversationId] = session;
    }

    this.save();
    return { scope, session };
  }

  clearScopeActiveSession(scopeKey) {
    const scope = this.getScope(scopeKey);
    scope.activeConversationId = "";
    this.save();
  }

  setScopeCwd(scopeKey, cwd) {
    const scope = this.getScope(scopeKey, cwd);
    scope.activeCwd = cwd;
    if (this.isScopeArmed(scopeKey)) {
      scope.armedCwd = cwd;
    }
    if (scope.activeConversationId && this.data.sessions[scope.activeConversationId]) {
      this.data.sessions[scope.activeConversationId].cwd = cwd;
      this.data.sessions[scope.activeConversationId].updatedAt = this.now();
    }
    this.save();
    return scope;
  }

  setScopeModel(scopeKey, { model, effort } = {}) {
    const scope = this.getScope(scopeKey);
    if (model !== undefined) {
      scope.activeModel = typeof model === "string" ? model.trim() : "";
    }
    if (effort !== undefined) {
      scope.activeEffort = effort === null ? null : String(effort).trim();
    }
    this.save();
    return scope;
  }

  resetScopeModel(scopeKey) {
    const scope = this.getScope(scopeKey);
    scope.activeModel = "";
    scope.activeEffort = null;
    this.save();
    return scope;
  }

  clearLastPicker(scopeKey) {
    const scope = this.getScope(scopeKey);
    scope.lastPickerMessageId = "";
    this.save();
  }

  savePickerSnapshot(scopeKey, { messageId, nonce, items }) {
    const scope = this.getScope(scopeKey);
    const key = messageId || `picker_${nonce}`;
    scope.pickers = scope.pickers || {};
    scope.pickers[key] = {
      nonce,
      messageId: key,
      createdAt: this.now(),
      items: items.map((item) => ({
        conversationId: item.conversationId,
        title: item.title || "",
        cwd: item.cwd || "",
        isSwarm: Boolean(item.isSwarm),
        resumable: item.resumable !== false,
      })),
    };
    scope.lastPickerMessageId = key;
    if (!scope.knownPickerIds.includes(key)) {
      scope.knownPickerIds.push(key);
      if (scope.knownPickerIds.length > MAX_KNOWN_PICKER_IDS) {
        scope.knownPickerIds = scope.knownPickerIds.slice(-MAX_KNOWN_PICKER_IDS);
        scope.knownPickerIdsOverflowed = true;
      }
    }

    const sortedKeys = Object.keys(scope.pickers).sort(
      (a, b) => (scope.pickers[b]?.createdAt || 0) - (scope.pickers[a]?.createdAt || 0)
    );
    for (const staleKey of sortedKeys.slice(MAX_PICKERS_PER_SCOPE)) {
      delete scope.pickers[staleKey];
    }
    this.save();
  }

  /**
   * Resolve a `/resume N` snapshot.
   * - Pass 1 checks ALL `[replyToMessageId, rootId]` against active `scope.pickers`.
   * - Pass 2 returns `{ evicted: true }` if a replied ID is in `knownPickerIds` (up to 500 tracked)
   *   OR if `knownPickerIds` overflowed and `replyToMessageId` was explicitly targeted.
   * - Otherwise falls back to `lastPickerMessageId` (so unrelated replies never false-evict!).
   */
  resolvePickerSnapshot(scopeKey, { replyToMessageId = "", rootId = "", ttlMs }) {
    const scope = this.data.scopes[scopeKey];
    if (!scope || !scope.pickers) return null;
    const knownIds = Array.isArray(scope.knownPickerIds) ? scope.knownPickerIds : [];

    const replyKeys = [replyToMessageId, rootId].filter(Boolean);
    for (const replyKey of replyKeys) {
      if (scope.pickers[replyKey]) {
        const snap = scope.pickers[replyKey];
        if (this.now() - snap.createdAt <= ttlMs) {
          return { snapshot: snap, matchedByReply: true };
        }
        return { snapshot: snap, expired: true, matchedByReply: true };
      }
    }
    for (const replyKey of replyKeys) {
      if (knownIds.includes(replyKey)) {
        return { evicted: true, matchedByReply: true };
      }
    }
    if (replyToMessageId && scope.knownPickerIdsOverflowed) {
      return { evicted: true, matchedByReply: true };
    }

    // Fallback to newest picker snapshot when not replying to a specific picker card.
    const latestKey = scope.lastPickerMessageId;
    if (!latestKey || !scope.pickers[latestKey]) {
      return null;
    }
    const snap = scope.pickers[latestKey];
    if (this.now() - snap.createdAt <= ttlMs) {
      return { snapshot: snap, matchedByReply: false };
    }
    return { snapshot: snap, expired: true, matchedByReply: false };
  }

  getSession(conversationId) {
    if (!conversationId) return null;
    return this.data.sessions[conversationId] || null;
  }

  upsertSession(conversationId, patch) {
    if (!conversationId) return null;
    const existing = this.data.sessions[conversationId] || {
      conversationId,
      title: "",
      cwd: "",
      scopeKey: "",
      ownerScopeKey: "",
      ownerOpenId: "",
      ownerChatType: "",
      createdAt: this.now(),
      updatedAt: this.now(),
      status: "idle",
      dashboardMessageId: "",
      dashboardCreatedAt: 0,
      boardWatermark: { dev: 0, ino: 0, offset: 0, lastSeq: 0 },
      lastSummary: "",
    };
    const next = {
      ...existing,
      ...patch,
      conversationId,
      ownerScopeKey: existing.ownerScopeKey || patch.ownerScopeKey || patch.scopeKey || "",
      ownerOpenId: existing.ownerOpenId || patch.ownerOpenId || "",
      ownerChatType: existing.ownerChatType || patch.ownerChatType || "",
      updatedAt: this.now(),
    };
    this.data.sessions[conversationId] = next;
    this.save();
    return next;
  }

  updateBoardWatermark(conversationId, watermark) {
    if (!conversationId) return;
    const session = this.getSession(conversationId);
    if (!session) return;
    session.boardWatermark = {
      dev: watermark.dev || 0,
      ino: watermark.ino || 0,
      offset: watermark.offset || 0,
      lastSeq: watermark.lastSeq || 0,
    };
    session.updatedAt = this.now();
    this.save();
  }

  listTrackedSessions() {
    return Object.values(this.data.sessions).sort(
      (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)
    );
  }

  evolveRunKey(runId,repo) {
    try { repo=realpathSync(repo); } catch {}
    return createHash("sha256").update(JSON.stringify(["run",[repo,runId]])).digest("hex");
  }

  #runKey(runId,repo="") {
    if (!repo) {
      const matching=Object.entries(this.data.evolveRuns).filter(([,v])=>v?.runId===runId);
      return matching.length===1 ? matching[0][0] : matching.length ? "" : runId;
    }
    try { repo=realpathSync(repo); } catch {}
    const key=this.evolveRunKey(runId,repo);
    const legacy=this.data.evolveRuns[runId];
    if (legacy?.runId===runId) {
      if (legacy.repo && this.evolveRunKey(runId,legacy.repo)===key) return runId;
    }
    return key;
  }

  #scopeRepo(scopeKey,runId) {
    const scope=this.data.scopes[scopeKey];
    return scope?.activeEvolveRunId===runId ? scope.activeEvolveRepo : "";
  }

  #evolveWatermarkKey(scopeKey, runId, repo = "") {
    const key=this.#runKey(runId,repo || this.#scopeRepo(scopeKey,runId));
    const old=scopeKey+":"+runId;
    if(this.data.evolveWatermarks[old] && old!==scopeKey+":"+key &&
        this.data.evolveWatermarks[old].runKey===key) {
      this.data.evolveWatermarks[scopeKey+":"+key] ??= this.data.evolveWatermarks[old];
      delete this.data.evolveWatermarks[old];
    }
    return scopeKey+":"+key;
  }

  #getActiveScopeRunIds() {
    const activeRunIds = new Set();
    for (const scope of Object.values(this.data.scopes)) {
      if (scope?.activeEvolveRunId) activeRunIds.add(scope.activeEvolveRunId);
    }
    return activeRunIds;
  }

  #isProtectedEvolveRun(rec, activeRunIds = null) {
    if (!rec) return false;
    if (rec.pendingInit || rec.status === "active") return true;
    if (rec.status === "release_ready" && activeRunIds?.has(rec.runId)) return true;
    return false;
  }

  #backfillRunRevFromWatermark(wm) {
    if (!wm || typeof wm.runId !== "string" || typeof wm.lastRev !== "number") return;
    const rec = this.data.evolveRuns[wm.runKey ?? this.#runKey(wm.runId)];
    if (rec) {
      rec.lastRev = Math.max(typeof rec.lastRev === "number" ? rec.lastRev : -1, wm.lastRev);
    }
  }

  #pruneEvolveRecords(protectedRunIds = null) {
    const activeRunIds = new Set(protectedRunIds || []);
    for (const scope of Object.values(this.data.scopes)) {
      if (scope?.activeEvolveRunId) activeRunIds.add(scope.activeEvolveRunId);
    }

    const wmEntries = Object.entries(this.data.evolveWatermarks);
    if (wmEntries.length > MAX_EVOLVE_WATERMARKS) {
      let wmOver = wmEntries.length - MAX_EVOLVE_WATERMARKS;
      const evictable = wmEntries
        .filter(([, wm]) => {
          if (!wm) return true;
          if (wm.pendingDelivery) return false;
          if (wm.runId && activeRunIds.has(wm.runId)) return false;
          return true;
        })
        .sort((a, b) => (a[1]?.updatedAt || 0) - (b[1]?.updatedAt || 0));
      for (const [k, wm] of evictable) {
        if (wmOver <= 0) break;
        this.#backfillRunRevFromWatermark(wm);
        delete this.data.evolveWatermarks[k];
        wmOver -= 1;
      }
      if (wmOver > 0) {
        const oldestWm = Object.entries(this.data.evolveWatermarks)
          .filter(([, wm]) => !(wm?.runId && protectedRunIds?.has(wm.runId)))
          .sort((a, b) => (a[1]?.updatedAt || 0) - (b[1]?.updatedAt || 0));
        for (const [k, wm] of oldestWm) {
          if (wmOver <= 0) break;
          this.#backfillRunRevFromWatermark(wm);
          delete this.data.evolveWatermarks[k];
          wmOver -= 1;
        }
      }
    }

    const runEntries = Object.entries(this.data.evolveRuns);
    if (runEntries.length > MAX_EVOLVE_RUNS) {
      let over = runEntries.length - MAX_EVOLVE_RUNS;
      let dropped = 0;
      // Pass 1: Evict settled/stopped runs that are not referenced by any scope pointer.
      const settledUnscoped = runEntries
        .filter(([runId, rec]) => {
          if (!rec) return true;
          if (protectedRunIds?.has(rec.runId)) return false;
          if (activeRunIds.has(rec.runId)) return false;
          return !this.#isProtectedEvolveRun(rec, activeRunIds);
        })
        .sort((a, b) => (a[1]?.updatedAt || 0) - (b[1]?.updatedAt || 0));
      for (const [runId] of settledUnscoped) {
        if (over <= 0) break;
        delete this.data.evolveRuns[runId];
        over -= 1;
        dropped += 1;
      }
      // Pass 2: Evict settled/stopped runs even if referenced by a scope pointer,
      // while NEVER evicting any `pendingInit`, `status === "active"`, or scoped `release_ready` run!
      if (over > 0) {
        const settledAny = Object.entries(this.data.evolveRuns)
          .filter(([runId, rec]) => {
            if (!rec) return true;
            if (protectedRunIds?.has(rec.runId)) return false;
            return !this.#isProtectedEvolveRun(rec, activeRunIds);
          })
          .sort((a, b) => (a[1]?.updatedAt || 0) - (b[1]?.updatedAt || 0));
        for (const [runId] of settledAny) {
          if (over <= 0) break;
          delete this.data.evolveRuns[runId];
          over -= 1;
          dropped += 1;
        }
      }
      if (dropped > 0) {
        this.data.evolveRunsOverflowed = true;
      }
    }
  }

  canAcceptNewEvolveRun(runId, { reservedCount = 0, repo = "" } = {}) {
    const activeRunIds = this.#getActiveScopeRunIds();
    const existing = runId ? this.data.evolveRuns[this.#runKey(runId,repo)] : null;
    if (existing && this.#isProtectedEvolveRun(existing, activeRunIds)) {
      return true;
    }
    let protectedCount = 0;
    for (const rec of Object.values(this.data.evolveRuns)) {
      if (this.#isProtectedEvolveRun(rec, activeRunIds)) {
        protectedCount += 1;
      }
    }
    return protectedCount + Math.max(0, Number(reservedCount) || 0) < MAX_EVOLVE_RUNS;
  }

  updateExistingEvolveRun(runId, patch = {}) {
    if (!runId || !this.data.evolveRuns[this.#runKey(runId,patch.repo)]) return null;
    const existing = this.data.evolveRuns[this.#runKey(runId,patch.repo)];
    const next = {
      ...existing,
      ...patch,
      runId,
      ownerScopeKey: existing.ownerScopeKey,
      ownerOpenId: existing.ownerOpenId,
      ownerChatType: existing.ownerChatType,
      updatedAt: this.now(),
    };
    this.data.evolveRuns[this.#runKey(runId,patch.repo)] = next;
    this.save();
    return next;
  }

  pruneEvolveRecordsNow() {
    this.#pruneEvolveRecords();
    this.save();
  }

  hasEvolveRunsOverflowed() {
    return Boolean(this.data.evolveRunsOverflowed);
  }

  deleteEvolveRun(runId) {
    if (!runId || !this.data.evolveRuns[this.#runKey(runId,"")]) return;
    delete this.data.evolveRuns[this.#runKey(runId,"")];
    this.save();
  }

  restoreEvolveRun(runId, record) {
    if (!runId) return;
    if (!record) {
      delete this.data.evolveRuns[this.#runKey(runId,record?.repo)];
    } else {
      this.data.evolveRuns[this.#runKey(runId,record?.repo)] = { ...record };
    }
    this.save();
  }

  registerEvolveRun(runId, patch = {}, { prune = true } = {}) {
    if (!runId) return null;
    const existing = this.data.evolveRuns[this.#runKey(runId,patch.repo)] || {
      runId,
      mode: "evolve",
      ownerScopeKey: "",
      ownerOpenId: "",
      ownerChatType: "",
      repo: "",
      conversationId: "",
      status: "active",
      pendingInit: true,
      stoppedByUser: false,
      createdAt: this.now(),
      updatedAt: this.now(),
    };
    const next = {
      ...existing,
      ...patch,
      runId,
      ownerScopeKey: existing.ownerScopeKey || patch.ownerScopeKey || "",
      ownerOpenId: existing.ownerOpenId || patch.ownerOpenId || "",
      ownerChatType: existing.ownerChatType || patch.ownerChatType || "",
      repo: patch.repo || existing.repo || "",
      updatedAt: this.now(),
    };
    this.data.evolveRuns[this.#runKey(runId,patch.repo)] = next;
    if (prune) {
      this.#pruneEvolveRecords(new Set([runId]));
    }
    this.save();
    return next;
  }

  /**
   * Atomically commit a new evolve run reservation + scope pointer + session reset in ONE save(),
   * protecting `runId` from Pass-3 cap eviction and rolling back in-memory mutations if save() throws.
   */
  commitEvolveReservationAtomic(
    scopeKey,
    runId,
    runPatch = {},
    { clearSession = true, checkCapacity = true } = {}
  ) {
    if (!scopeKey || !runId) return null;
    if (checkCapacity && !this.canAcceptNewEvolveRun(runId,{repo:runPatch.repo})) {
      throw new Error("Active evolve run capacity reached (500/500).");
    }
    const prevScopeSnapshot = this.data.scopes[scopeKey]
      ? JSON.parse(JSON.stringify(this.data.scopes[scopeKey]))
      : null;
    const prevRunsSnapshot = JSON.parse(JSON.stringify(this.data.evolveRuns));
    const prevWatermarksSnapshot = JSON.parse(JSON.stringify(this.data.evolveWatermarks));
    const prevOverflowed = Boolean(this.data.evolveRunsOverflowed);

    try {
      const scope = this.getScope(scopeKey);
      if (clearSession) {
        scope.activeConversationId = "";
        scope.armedUntil = 0;
        scope.armedCwd = "";
        scope.lastPickerMessageId = "";
      }
      scope.activeEvolveRunId = runId;
      scope.activeEvolveMode = runPatch.mode || "evolve";
      scope.activeEvolveRepo = runPatch.repo || "";

      const existing = this.data.evolveRuns[this.#runKey(runId,runPatch.repo)] || {
        runId,
        mode: "evolve",
        ownerScopeKey: "",
        ownerOpenId: "",
        ownerChatType: "",
        repo: "",
        conversationId: "",
        status: "active",
        pendingInit: true,
        stoppedByUser: false,
        createdAt: this.now(),
        updatedAt: this.now(),
      };
      const next = {
        ...existing,
        ...runPatch,
        runId,
        ownerScopeKey: existing.ownerScopeKey || runPatch.ownerScopeKey || scopeKey,
        ownerOpenId: existing.ownerOpenId || runPatch.ownerOpenId || "",
        ownerChatType: existing.ownerChatType || runPatch.ownerChatType || "",
        repo: runPatch.repo || existing.repo || "",
        updatedAt: this.now(),
      };
      this.data.evolveRuns[this.#runKey(runId,runPatch.repo)] = next;
      this.#pruneEvolveRecords(new Set([runId]));
      this.save();
      return next;
    } catch (err) {
      if (prevScopeSnapshot) {
        this.data.scopes[scopeKey] = prevScopeSnapshot;
      } else {
        delete this.data.scopes[scopeKey];
      }
      this.data.evolveRuns = prevRunsSnapshot;
      this.data.evolveWatermarks = prevWatermarksSnapshot;
      this.data.evolveRunsOverflowed = prevOverflowed;
      throw err;
    }
  }

  hasUnboundEvolveOwner(runId) {
    const legacy=this.data.evolveRuns[runId];
    return Boolean(legacy?.runId===runId && !legacy.repo && legacy.ownerScopeKey);
  }

  getEvolveRun(runId,repo="") {
    if (!runId) return null;
    return this.data.evolveRuns[this.#runKey(runId,repo)] || null;
  }

  listEvolveRunsForScope(scopeKey) {
    return Object.values(this.data.evolveRuns)
      .filter((r) => r && r.ownerScopeKey === scopeKey)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  setScopeActiveEvolve(scopeKey, { runId = "", mode = "", repo = "" } = {}) {
    const scope = this.getScope(scopeKey);
    scope.activeEvolveRunId = runId;
    scope.activeEvolveMode = mode;
    scope.activeEvolveRepo = repo;
    this.save();
    return scope;
  }

  clearScopeActiveEvolve(scopeKey) {
    const scope = this.getScope(scopeKey);
    scope.activeEvolveRunId = "";
    scope.activeEvolveMode = "";
    scope.activeEvolveRepo = "";
    this.save();
  }

  getEvolveWatermark(scopeKey, runId, repo = "") {
    if (!scopeKey || !runId) return null;
    const key = this.#evolveWatermarkKey(scopeKey, runId, repo);
    const wm = this.data.evolveWatermarks[key];
    if (!wm) return null;
    return {
      runId: wm.runId || runId,
      scopeKey: wm.scopeKey || scopeKey,
      lastRev: typeof wm.lastRev === "number" ? wm.lastRev : -1,
      baselineNotified: Boolean(wm.baselineNotified),
      lastRoundNotified: Number(wm.lastRoundNotified) || 0,
      lastPhaseNotified: wm.lastPhaseNotified || "",
      lastVerifiedPreviewBundle: typeof wm.lastVerifiedPreviewBundle === "string" ? wm.lastVerifiedPreviewBundle : "",
      lastVerifiedPreviewBundleAt: Number(wm.lastVerifiedPreviewBundleAt) || 0,
      lastAppliedNotified: Boolean(wm.lastAppliedNotified),
      alertsNotified: Array.isArray(wm.alertsNotified) ? [...wm.alertsNotified] : [],
      pendingDelivery: wm.pendingDelivery || null,
      updatedAt: wm.updatedAt || 0,
    };
  }

  updateEvolveWatermark(scopeKey, runId, patch = {}, repo = "") {
    if (!scopeKey || !runId) return null;
    const key = this.#evolveWatermarkKey(scopeKey, runId, repo);
    const existing = this.getEvolveWatermark(scopeKey, runId, repo) || {
      runId,
      scopeKey,
      lastRev: -1,
      baselineNotified: false,
      lastRoundNotified: 0,
      lastPhaseNotified: "",
      lastVerifiedPreviewBundle: "",
      lastVerifiedPreviewBundleAt: 0,
      lastAppliedNotified: false,
      alertsNotified: [],
      pendingDelivery: null,
      updatedAt: this.now(),
    };
    const existingRun = this.data.evolveRuns[this.#runKey(runId,repo || this.#scopeRepo(scopeKey,runId))];
    const runLastRev = typeof existingRun?.lastRev === "number" ? existingRun.lastRev : -1;
    const nextLastRev = Math.max(
      existing.lastRev,
      runLastRev,
      typeof patch.lastRev === "number" ? patch.lastRev : -1
    );
    const next = {
      ...existing,
      ...patch,
      runId,
      scopeKey,
      runKey:this.#runKey(runId,repo || this.#scopeRepo(scopeKey,runId)),
      lastRev: nextLastRev,
      alertsNotified: Array.isArray(patch.alertsNotified)
        ? patch.alertsNotified.slice(-64)
        : existing.alertsNotified,
      updatedAt: this.now(),
    };
    this.data.evolveWatermarks[key] = next;
    if (existingRun && nextLastRev > runLastRev) {
      existingRun.lastRev = nextLastRev;
    }
    this.#pruneEvolveRecords(new Set([runId]));
    this.save();
    return next;
  }

  getEvolveMinRev(scopeKey, runId, repo = "") {
    if (!runId) return -1;
    const wm = scopeKey ? this.getEvolveWatermark(scopeKey, runId, repo) : null;
    const rec = this.getEvolveRun(runId,repo || this.#scopeRepo(scopeKey,runId));
    const wmRev = typeof wm?.lastRev === "number" ? wm.lastRev : -1;
    const recRev = typeof rec?.lastRev === "number" ? rec.lastRev : -1;
    return Math.max(wmRev, recRev);
  }
}
