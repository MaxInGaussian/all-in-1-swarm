/**
 * Public-only, symlink-safe, crash-safe watcher for `evolve-engine` durable runs:
 *   ${evolveStateDir}/<repoHash>/<runId>/
 *     - config.json
 *     - state.json
 *     - bundles/<content_sha256>/manifest.json
 *
 * Security & correctness guarantees:
 * - NEVER reads `private/` (hidden holdout splits, coordinatorKey, or hidden receipts).
 * - NEVER exposes absolute host paths (`config.repo`, `evolveStateDir`) in projected snapshots.
 * - Verifies finalist bundle `manifest.json` by recomputing `hash("bundle", body)` and
 *   matching `version`, `contract`, `artifact`, `ticket`, and `snapshot` against `state.history[state.finalist]`.
 * - Single-flight serialized drain loop; watermark advances ONLY after `onMilestone` succeeds.
 * - Detects `rev` rollback or malformed JSON as an integrity error without corrupting cursor.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  watch,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { isSafeRunId } from "./commands.mjs";

const HASH_RE = /^[a-f0-9]{64}$/;
export const VALID_EVOLVE_MODES = new Set(["evolve", "optimize"]);
export const TERMINAL_EVOLVE_PHASES = new Set([
  "RELEASE_READY",
  "NO_RELEASE",
  "NO_FINALIST",
  "STOPPED",
  "APPLIED",
]);
export const VALID_EVOLVE_PHASES = new Set([
  "ACTIVE",
  "WAITING_VERIFIER",
  "PAUSED_DEADLOCK",
  "FINALIZING",
  ...TERMINAL_EVOLVE_PHASES,
]);
export const PAUSED_OR_TERMINAL_EVOLVE_PHASES = new Set([
  ...TERMINAL_EVOLVE_PHASES,
  "PAUSED_DEADLOCK",
]);

function isHash(v) {
  return typeof v === "string" && HASH_RE.test(v);
}

function compareUtf8(a, b) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/**
 * Canonical JSON matching `evolve-engine/lib/canonical.mjs`.
 */
export function canonicalJson(value) {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    if (/[\uD800-\uDFFF]/u.test(value)) {
      throw new Error("Invalid lone surrogate in canonical string");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort(compareUtf8);
    return `{${keys.map((k) => `${canonicalJson(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  throw new Error("Unsupported value for canonical JSON");
}

export function engineHash(tag, value) {
  return createHash("sha256").update(canonicalJson([tag, value])).digest("hex");
}

function resolveNearestExisting(targetPath) {
  const abs = resolve(targetPath);
  const tail = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  const realBase = existsSync(cur) ? realpathSync(cur) : cur;
  return tail.length ? join(realBase, ...tail) : realBase;
}

export function isPathInside(parentPath, childPath) {
  const rel = relative(parentPath, childPath);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Compute `<evolveStateDir>/<repoHash>` matching `evolve-engine/lib/machine.mjs:locate()`.
 * Returns null if `repo` cannot be canonicalized or `evolveStateDir` overlaps `repo`.
 */
export function computeEvolveProjectDir(evolveStateDir, repo) {
  if (!evolveStateDir || !repo) return null;
  let realRepo;
  try {
    realRepo = realpathSync(repo);
    if (!statSync(realRepo).isDirectory()) return null;
  } catch {
    return null;
  }
  let realStateRoot;
  try {
    realStateRoot = resolveNearestExisting(evolveStateDir);
  } catch {
    return null;
  }
  if (isPathInside(realRepo, realStateRoot) || isPathInside(realStateRoot, realRepo)) {
    return null;
  }
  const repoHash = engineHash("repo", realRepo);
  return {
    realRepo,
    realStateRoot,
    repoHash,
    projectDir: join(realStateRoot, repoHash),
  };
}

/**
 * Symlink-safe, O_NOFOLLOW | O_NONBLOCK fd-verified regular-file JSON reader contained within
 * an already-validated `realRoot`. Verifies every intermediate path segment is non-symlinked,
 * rejects FIFOs/devices via fstatSync(fd) first, and confirms (dev, ino) matches the expected
 * non-symlinked path to prevent TOCTOU swaps.
 */
function readRegularJsonSafe(realRoot, expectedRelPath) {
  const segments = expectedRelPath.split(/[/\\]/).filter(Boolean);
  let cursor = realRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = join(cursor, segments[i]);
    const segStat = lstatSync(cursor);
    if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
      throw new Error("Refusing symlinked directory segment inside run directory");
    }
  }
  const targetPath = join(realRoot, expectedRelPath);
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = openSync(targetPath, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error("Refusing to read non-regular file");
    }
    const pathStat = lstatSync(targetPath);
    if (pathStat.isSymbolicLink() || !pathStat.isFile() || pathStat.ino !== st.ino || pathStat.dev !== st.dev) {
      throw new Error("Refusing TOCTOU-swapped or symlinked file");
    }
    const realFile = realpathSync(targetPath);
    if (!isPathInside(realRoot, realFile) || realFile !== targetPath) {
      throw new Error("File escapes allowed root directory");
    }
    const raw = readFileSync(fd, "utf8");
    return JSON.parse(raw);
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

/**
 * Compute disputed rules across the last 2 rounds matching `evolve-engine/lib/verify.mjs:splitRound()`.
 */
function computeDisputedRules(state) {
  const rounds = Array.isArray(state?.rounds) ? state.rounds : [];
  const ledger = Array.isArray(state?.ledger) ? state.ledger : [];
  const rules = new Set();

  for (const round of rounds.slice(-2)) {
    const ticketSet = new Set(Array.isArray(round?.tickets) ? round.tickets : []);
    const byKey = new Map();
    for (const vote of ledger) {
      if (!vote || !ticketSet.has(vote.ticket)) continue;
      const key = `${vote.bundle}:${vote.planEpoch}`;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(vote);
    }
    for (const votes of byKey.values()) {
      const hasPass = votes.some((v) => v.verdict === "PASS");
      const hardVetoes = votes.filter((v) => v.verdict === "VETO");
      if (hasPass && hardVetoes.length > 0) {
        for (const v of hardVetoes) {
          for (const f of Array.isArray(v.findings) ? v.findings : []) {
            if (f?.kind === "hard" && typeof f.rule === "string" && f.rule) {
              rules.add(f.rule);
            }
          }
        }
      }
    }
  }
  return [...rules].sort(compareUtf8);
}

/**
 * Verify a public finalist bundle manifest by recomputing `hash("bundle", body)` and
 * matching identity fields against `config` and `state.history[state.finalist]`.
 */
function readVerifiedBundleManifest(realRunDir, bundleHash, config, candidate) {
  if (!isHash(bundleHash) || !candidate) return null;
  const relManifest = join("bundles", bundleHash, "manifest.json");
  const manifestPath = join(realRunDir, relManifest);
  if (!existsSync(manifestPath)) return null;
  try {
    const manifest = readRegularJsonSafe(realRunDir, relManifest);
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      return { verified: false, error: "INVALID_MANIFEST" };
    }
    const { content_sha256, ...body } = manifest;
    if (content_sha256 !== bundleHash) {
      return { verified: false, error: "BUNDLE_HASH_MISMATCH" };
    }
    if (engineHash("bundle", body) !== bundleHash) {
      return { verified: false, error: "BUNDLE_DIGEST_MISMATCH" };
    }
    if (
      manifest.version !== 1 ||
      manifest.contract !== config.contractHash ||
      manifest.baseline !== config.baseline ||
      manifest.artifact !== candidate.artifact ||
      manifest.snapshot !== candidate.snapshot ||
      !candidate.ticket ||
      manifest.ticket !== candidate.ticket
    ) {
      return { verified: false, error: "BUNDLE_IDENTITY_MISMATCH" };
    }
    const files = Array.isArray(manifest.files)
      ? manifest.files
          .map((f) => ({ path: typeof f?.path === "string" ? f.path : "" }))
          .filter((f) => f.path && !isAbsolute(f.path) && !f.path.split(/[/\\]/).includes(".."))
      : [];
    return {
      verified: true,
      contentSha256: bundleHash,
      hypothesis: typeof manifest.hypothesis === "string" ? manifest.hypothesis : "",
      files,
    };
  } catch {
    return { verified: false, error: "MANIFEST_READ_ERROR" };
  }
}

function computeBudgetPct(usage = {}, limits = {}) {
  const ratios = [];
  if (limits.evalCalls > 0) ratios.push((usage.evalCalls || 0) / limits.evalCalls);
  if (limits.dispatches > 0) ratios.push((usage.dispatches || 0) / limits.dispatches);
  if (limits.activeMs > 0) ratios.push((usage.activeMs || 0) / limits.activeMs);
  if (limits.money > 0) ratios.push((usage.money || 0) / limits.money);
  if (ratios.length === 0) return 0;
  return Math.min(100, Math.round(Math.max(...ratios) * 100));
}

/**
 * Read public-only projection of an evolve-engine run.
 * Returns `{ ok, pending, integrityError, snapshot }`.
 */
export function readEvolveRunPublic(evolveStateDir, repo, runId) {
  if (!isSafeRunId(runId)) {
    return { ok: false, pending: false, integrityError: "INVALID_RUN_ID", snapshot: null };
  }
  const loc = computeEvolveProjectDir(evolveStateDir, repo);
  if (!loc) {
    return { ok: false, pending: false, integrityError: "UNSAFE_STATE_DIRECTORY", snapshot: null };
  }

  if (!existsSync(loc.projectDir)) {
    return { ok: false, pending: true, integrityError: null, snapshot: null };
  }
  let realProjectDir;
  try {
    const projLst = lstatSync(loc.projectDir);
    if (projLst.isSymbolicLink() || !projLst.isDirectory()) {
      return { ok: false, pending: false, integrityError: "UNSAFE_PROJECT_DIRECTORY", snapshot: null };
    }
    const realStateRoot = realpathSync(loc.realStateRoot);
    realProjectDir = realpathSync(loc.projectDir);
    if (realProjectDir !== join(realStateRoot, loc.repoHash)) {
      return { ok: false, pending: false, integrityError: "UNSAFE_PROJECT_DIRECTORY", snapshot: null };
    }
  } catch {
    return { ok: false, pending: false, integrityError: "UNSAFE_PROJECT_DIRECTORY", snapshot: null };
  }

  const runDir = join(realProjectDir, runId);
  if (!existsSync(runDir)) {
    return { ok: false, pending: true, integrityError: null, snapshot: null };
  }

  let realRunDir;
  try {
    const runLst = lstatSync(runDir);
    if (runLst.isSymbolicLink() || !runLst.isDirectory()) {
      return { ok: false, pending: false, integrityError: "UNSAFE_RUN_DIRECTORY", snapshot: null };
    }
    realRunDir = realpathSync(runDir);
    if (realRunDir !== join(realProjectDir, runId)) {
      return { ok: false, pending: false, integrityError: "UNSAFE_RUN_DIRECTORY", snapshot: null };
    }
  } catch {
    return { ok: false, pending: true, integrityError: null, snapshot: null };
  }

  const configPath = join(realRunDir, "config.json");
  const statePath = join(realRunDir, "state.json");
  if (!existsSync(configPath) || !existsSync(statePath)) {
    return { ok: false, pending: true, integrityError: null, snapshot: null };
  }

  let config;
  let state;
  let stateMtimeMs = 0;
  try {
    config = readRegularJsonSafe(realRunDir, "config.json");
    state = readRegularJsonSafe(realRunDir, "state.json");
    stateMtimeMs = statSync(statePath).mtimeMs || 0;
  } catch (err) {
    const code = err?.code || "";
    const reason =
      code === "ELOOP" || /symlink|non-regular/i.test(err?.message || "")
        ? "Refusing to read symlinked or non-regular run state file."
        : "Run state JSON is unreadable or malformed.";
    return {
      ok: false,
      pending: false,
      integrityError: reason,
      snapshot: null,
    };
  }

  if (
    !config ||
    typeof config !== "object" ||
    !state ||
    typeof state !== "object" ||
    ![1, 2].includes(config.version) ||
    state.version !== config.version ||
    config.runId !== runId ||
    config.repo !== loc.realRepo ||
    !VALID_EVOLVE_MODES.has(config.mode) ||
    !VALID_EVOLVE_PHASES.has(state.phase) ||
    !isHash(config.contractHash) ||
    state.config !== config.contractHash ||
    !Number.isSafeInteger(state.rev) ||
    state.rev < 0
  ) {
    return {
      ok: false,
      pending: false,
      integrityError: "Run state failed identity or contract validation.",
      snapshot: null,
    };
  }

  const coords = Array.isArray(config.evaluation?.coords) ? config.evaluation.coords : [];
  const combinedCoord = coords.find((c) => c?.source === "combined")?.id || "combined";
  const endpoint = config.release?.endpoint || combinedCoord;

  const history = state.history && typeof state.history === "object" ? state.history : {};
  const tickets = state.tickets && typeof state.tickets === "object" ? state.tickets : {};
  const archive = state.archive && typeof state.archive === "object" ? state.archive : {};
  const ledger = Array.isArray(state.ledger) ? state.ledger : [];
  const rawRounds = Array.isArray(state.rounds) ? state.rounds : [];

  const baselineArtifact = archive.baseline || "";
  const baselineRec = baselineArtifact ? history[baselineArtifact] || null : null;
  const baselineScalar = Number.isFinite(baselineRec?.scalar) ? baselineRec.scalar : 0;
  const baselineEndpoint = Number.isFinite(baselineRec?.vector?.[endpoint])
    ? baselineRec.vector[endpoint]
    : baselineScalar;

  const admittedIds = Array.isArray(archive.admitted) ? archive.admitted : [];
  let bestScalar = baselineScalar;
  let bestEndpoint = baselineEndpoint;
  for (const id of admittedIds) {
    const rec = history[id];
    if (!rec) continue;
    if (Number.isFinite(rec.scalar) && rec.scalar > bestScalar) bestScalar = rec.scalar;
    const ep = rec.vector?.[endpoint];
    if (Number.isFinite(ep) && ep > bestEndpoint) bestEndpoint = ep;
  }

  const rounds = [];
  let prevBest = baselineScalar;
  for (const r of rawRounds) {
    const rBest = Number.isFinite(r?.best) ? r.best : prevBest;
    const rTicketIds = Array.isArray(r?.tickets) ? r.tickets : [];
    let admittedCount = 0;
    let rejectedCount = 0;
    let vetoedCount = 0;
    let incompleteCount = 0;
    let topAdmitted = null;
    const vetoReasons = [];

    for (const tid of rTicketIds) {
      const t = tickets[tid];
      if (!t) continue;
      if (t.status === "ADMITTED") {
        admittedCount += 1;
        const cand = t.artifact ? history[t.artifact] : null;
        if (cand && (!topAdmitted || (cand.scalar ?? -1) > (topAdmitted.scalar ?? -1))) {
          topAdmitted = {
            artifact: cand.artifact,
            scalar: Number.isFinite(cand.scalar) ? cand.scalar : 0,
            endpointScore: Number.isFinite(cand.vector?.[endpoint])
              ? cand.vector[endpoint]
              : Number.isFinite(cand.scalar)
                ? cand.scalar
                : 0,
            hypothesis: String(t.hypothesis || "").trim(),
            units: Array.isArray(cand.units) ? cand.units : [],
            changedBytes: Number(cand.changedBytes) || 0,
          };
        }
      } else if (t.status === "REJECTED") {
        rejectedCount += 1;
        if (t.reason === "HARD_VETO") {
          vetoedCount += 1;
          for (const v of ledger) {
            if (v?.ticket === tid && v.verdict === "VETO") {
              for (const f of Array.isArray(v.findings) ? v.findings : []) {
                if (f?.kind === "hard" && f.rule) {
                  vetoReasons.push(
                    f.remedy ? `${f.rule}: ${String(f.remedy).slice(0, 120)}` : String(f.rule)
                  );
                }
              }
            }
          }
        }
      } else if (t.status === "INCOMPLETE" || t.status === "CANCELLED") {
        incompleteCount += 1;
      }
    }

    const displayNumber = (Number.isInteger(r?.number) ? r.number : rounds.length) + 1;
    rounds.push({
      number: displayNumber,
      rawNumber: Number.isInteger(r?.number) ? r.number : rounds.length,
      best: rBest,
      prevBest,
      deltaFromPrev: rBest - prevBest,
      deltaFromBaseline: rBest - baselineScalar,
      hv: Number.isFinite(r?.hv) ? r.hv : 0,
      material: Boolean(r?.material),
      split: Boolean(r?.split),
      ticketCount: rTicketIds.length,
      admittedCount,
      rejectedCount,
      vetoedCount,
      incompleteCount,
      topAdmitted,
      vetoReasons: [...new Set(vetoReasons)].slice(0, 3),
    });
    prevBest = rBest;
  }

  const activeTicketRaw = state.activeTicket ? tickets[state.activeTicket] || null : null;
  const activeTicket = activeTicketRaw
    ? {
        id: activeTicketRaw.id,
        ordinal: activeTicketRaw.ordinal,
        status: activeTicketRaw.status,
        target: activeTicketRaw.target || "",
        hypothesis: String(activeTicketRaw.hypothesis || "").trim(),
        tier: activeTicketRaw.tier || "",
        planEpoch: Number(activeTicketRaw.planEpoch) || 0,
        panelSize: Array.isArray(activeTicketRaw.panel) ? activeTicketRaw.panel.length : 0,
        reason: activeTicketRaw.reason || null,
      }
    : null;

  let missingEvidence = null;
  if (activeTicketRaw?.status === "VERIFYING") {
    const panel = Array.isArray(activeTicketRaw.panel) ? activeTicketRaw.panel : [];
    if (panel.length === 0) {
      missingEvidence = "verifier-panel";
    } else {
      let nextSeat = null;
      for (let s = 0; s < panel.length; s += 1) {
        const passed = ledger.some(
          (v) =>
            v?.ticket === activeTicketRaw.id &&
            v.bundle === activeTicketRaw.bundle &&
            v.planEpoch === activeTicketRaw.planEpoch &&
            v.seat === s &&
            v.verdict === "PASS"
        );
        if (!passed) {
          nextSeat = s;
          break;
        }
      }
      missingEvidence = nextSeat;
    }
  }

  const disputedRules =
    (Number(state.splitStreak) || 0) >= 2 || state.phase === "PAUSED_DEADLOCK"
      ? computeDisputedRules(state)
      : [];

  let finalist = null;
  if (state.finalist && history[state.finalist]) {
    const fRec = history[state.finalist];
    const fTicket = fRec.ticket ? tickets[fRec.ticket] || null : null;
    const manifest = fRec.bundle
      ? readVerifiedBundleManifest(realRunDir, fRec.bundle, config, fRec)
      : null;
    finalist = {
      artifact: fRec.artifact,
      scalar: Number.isFinite(fRec.scalar) ? fRec.scalar : 0,
      endpointScore: Number.isFinite(fRec.vector?.[endpoint])
        ? fRec.vector[endpoint]
        : Number.isFinite(fRec.scalar)
          ? fRec.scalar
          : 0,
      deltaScalar: (Number.isFinite(fRec.scalar) ? fRec.scalar : 0) - baselineScalar,
      deltaEndpoint:
        (Number.isFinite(fRec.vector?.[endpoint])
          ? fRec.vector[endpoint]
          : Number.isFinite(fRec.scalar)
            ? fRec.scalar
            : 0) - baselineEndpoint,
      changedBytes: Number(fRec.changedBytes) || 0,
      units: Array.isArray(fRec.units) ? fRec.units : [],
      hypothesis: String(manifest?.hypothesis || fTicket?.hypothesis || "").trim(),
      bundle: fRec.bundle || "",
      manifestVerified: Boolean(manifest?.verified),
      manifestError: manifest && !manifest.verified ? manifest.error : "",
      contentSha256: manifest?.verified ? manifest.contentSha256 : "",
      files: manifest?.verified ? manifest.files : [],
    };
  }

  const rawLessons = Array.isArray(state.lessons) ? state.lessons : [];
  const topLessons = rawLessons
    .filter((l) => l && (l.kind === "gain" || l.kind === "veto") && typeof l.action === "string")
    .slice(0, 3)
    .map((l) => ({
      kind: l.kind,
      unit: String(l.unit || ""),
      signal: String(l.signal || ""),
      action: String(l.action || "").trim(),
    }));

  const usage = {
    evalCalls: Number(state.usage?.evalCalls) || 0,
    dispatches: Number(state.usage?.dispatches) || 0,
    money: Number(state.usage?.money) || 0,
    activeMs: Number(state.usage?.activeMs) || 0,
  };
  const limits = {
    rounds: Number(config.limits?.rounds) || 0,
    attempts: Number(config.limits?.attempts) || 0,
    evalCalls: Number(config.limits?.evalCalls) || 0,
    dispatches: Number(config.limits?.dispatches) || 0,
    money: Number(config.limits?.money) || 0,
    activeMs: Number(config.limits?.activeMs) || 0,
    currency: String(config.limits?.currency || "USD"),
  };

  let hasPendingApplyJournal = false;
  try {
    lstatSync(join(runDir, "transactions", "apply.json"));
    hasPendingApplyJournal = true;
  } catch (err) {
    hasPendingApplyJournal = err?.code !== "ENOENT";
  }

  const totalAdmitted = Math.max(0, admittedIds.length - (baselineArtifact ? 1 : 0));
  const totalTickets = Object.values(tickets).length;
  const totalVetoed = Object.values(tickets).filter((t) => t?.reason === "HARD_VETO").length;

  const snapshot = {
    runId: config.runId,
    mode: config.mode,
    goal: String(config.goal || ""),
    repoLabel: basename(loc.realRepo),
    contractHash: config.contractHash,
    phase: state.phase,
    reason: state.reason || null,
    rev: state.rev,
    stateMtimeMs,
    round: Number(state.round) || 0,
    completedRounds: rounds.length,
    maxRounds: limits.rounds,
    attempts: Number(state.nextAttempt) || 0,
    maxAttempts: limits.attempts,
    tier: String(config.evaluation?.tier || "deterministic"),
    endpoint,
    combinedId: combinedCoord,
    baseline: {
      artifact: baselineArtifact,
      admitted: baselineRec?.status === "ADMITTED",
      scalar: baselineScalar,
      endpointScore: baselineEndpoint,
    },
    best: {
      scalar: bestScalar,
      endpointScore: bestEndpoint,
      hv: rounds.length > 0 ? rounds[rounds.length - 1].hv : 0,
    },
    frontierCount: Array.isArray(archive.front) ? archive.front.length : 0,
    totalAdmitted,
    totalTickets,
    totalVetoed,
    rounds,
    activeTicket,
    missingEvidence,
    disputedRules,
    splitStreak: Number(state.splitStreak) || 0,
    usage,
    limits,
    budgetPct: computeBudgetPct(usage, limits),
    finalist,
    topLessons,
    applied: state.applied
      ? {
          artifact: state.applied.artifact || "",
          bundle: state.applied.bundle || "",
          changedPaths: finalist?.files?.map((f) => f.path) || [],
        }
      : null,
    hasPendingApplyJournal,
  };

  return { ok: true, pending: false, integrityError: null, snapshot };
}

/**
 * Discover all valid public runs for `repo` under `evolveStateDir`, newest first.
 */
export function discoverEvolveRuns(evolveStateDir, repo) {
  const loc = computeEvolveProjectDir(evolveStateDir, repo);
  if (!loc || !existsSync(loc.projectDir)) return [];
  let names;
  try {
    names = readdirSync(loc.projectDir);
  } catch {
    return [];
  }
  const results = [];
  for (const name of names) {
    if (!isSafeRunId(name)) continue;
    const res = readEvolveRunPublic(evolveStateDir, repo, name);
    if (res.ok && res.snapshot) {
      results.push(res.snapshot);
    }
  }
  results.sort((a, b) => (b.stateMtimeMs || 0) - (a.stateMtimeMs || 0));
  return results;
}

export class EvolveWatcher {
  constructor({
    evolveStateDir,
    repo,
    runId,
    initialWatermark = null,
    pollIntervalMs = 1000,
    allowFinishDelivery = true,
    getMinRev = null,
    now = () => Date.now(),
    onSnapshot = () => {},
    onMilestone = () => {},
    onWatermark = () => {},
    onDrainComplete = () => {},
    onError = () => {},
  }) {
    this.evolveStateDir = evolveStateDir;
    this.repo = repo;
    this.runId = runId;
    this.pollIntervalMs = pollIntervalMs;
    this.allowFinishDelivery = Boolean(allowFinishDelivery);
    this.getMinRev = typeof getMinRev === "function" ? getMinRev : null;
    this.now = now;
    this.onSnapshot = onSnapshot;
    this.onMilestone = onMilestone;
    this.onWatermark = onWatermark;
    this.onDrainComplete = onDrainComplete;
    this.onError = onError;

    const loc = computeEvolveProjectDir(evolveStateDir, repo);
    this.projectDir = loc?.projectDir || "";
    this.runDir = this.projectDir && isSafeRunId(runId) ? join(this.projectDir, runId) : "";

    this.watermark = {
      runId,
      lastRev: typeof initialWatermark?.lastRev === "number" ? initialWatermark.lastRev : -1,
      baselineNotified: Boolean(initialWatermark?.baselineNotified),
      lastRoundNotified: Number(initialWatermark?.lastRoundNotified) || 0,
      lastPhaseNotified: initialWatermark?.lastPhaseNotified || "",
      lastVerifiedPreviewBundle: initialWatermark?.lastVerifiedPreviewBundle || "",
      lastVerifiedPreviewBundleAt: Number(initialWatermark?.lastVerifiedPreviewBundleAt) || 0,
      lastAppliedNotified: Boolean(initialWatermark?.lastAppliedNotified),
      alertsNotified: Array.isArray(initialWatermark?.alertsNotified)
        ? [...initialWatermark.alertsNotified]
        : [],
      pendingDelivery: initialWatermark?.pendingDelivery || null,
    };

    this.lastGoodSnapshot = null;
    this.lastSeenSig = "";
    this.running = false;
    this.aborted = false;
    this.fsWatcher = null;
    this.pollTimer = null;
    this.drainChain = Promise.resolve();
    this.drainPending = false;
    this.draining = false;
    this.consecutiveDeliveryFailures = 0;
    this.deliveryBackoffUntil = 0;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.#tryAttachFsWatch();
    this.pollTimer = setInterval(() => {
      if (!this.running) return;
      if (!this.fsWatcher) this.#tryAttachFsWatch();
      this.scheduleDrain();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
    this.scheduleDrain();
  }

  #tryAttachFsWatch() {
    if (this.fsWatcher || !this.running || !this.runDir) return;
    if (!existsSync(this.runDir)) return;
    try {
      this.fsWatcher = watch(this.runDir, { persistent: false }, () => {
        if (this.running) this.scheduleDrain();
      });
      this.fsWatcher.on("error", () => {
        this.#closeFsWatch();
      });
    } catch {
      this.#closeFsWatch();
    }
  }

  #closeFsWatch() {
    if (!this.fsWatcher) return;
    try {
      this.fsWatcher.close();
    } catch {
      // ignore
    }
    this.fsWatcher = null;
  }

  scheduleDrain() {
    if (!this.running) return;
    if (this.draining) {
      this.drainPending = true;
      return;
    }
    this.draining = true;
    this.drainChain = this.drainChain
      .catch(() => {})
      .then(() => this.#drainLoop())
      .finally(() => {
        this.draining = false;
        if (this.drainPending && this.running) {
          this.drainPending = false;
          this.scheduleDrain();
        }
      });
  }

  flush({ ignoreBackoff = true } = {}) {
    const p = this.drainChain
      .catch(() => {})
      .then(() => this.#drainLoop({ ignoreBackoff }));
    this.drainChain = p.catch(() => {});
    return p;
  }

  async stop({ abort = false } = {}) {
    this.running = false;
    if (abort) this.aborted = true;
    this.drainPending = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.#closeFsWatch();
    try {
      await this.drainChain;
    } catch {
      // ignore
    }
  }

  setAllowFinishDelivery(allow) {
    this.allowFinishDelivery = Boolean(allow);
  }

  getSnapshot() {
    return this.lastGoodSnapshot;
  }

  getWatermark() {
    return {
      ...this.watermark,
      alertsNotified: [...this.watermark.alertsNotified],
    };
  }

  hasPendingUndelivered() {
    return this.consecutiveDeliveryFailures > 0 || Boolean(this.watermark.pendingDelivery);
  }

  async #drainLoop({ ignoreBackoff = false } = {}) {
    try {
      await this.#drainOnce({ ignoreBackoff });
    } catch (err) {
      this.onError(err);
    }
  }

  async #drainOnce({ ignoreBackoff = false } = {}) {
    if (this.aborted || !this.runDir) return;
    if (!this.fsWatcher && this.running && existsSync(this.runDir)) {
      this.#tryAttachFsWatch();
    }

    const res = readEvolveRunPublic(this.evolveStateDir, this.repo, this.runId);
    if (res.pending) {
      await this.#notifyDrainComplete(null, true);
      return;
    }
    if (!res.ok || !res.snapshot) {
      this.onError(new Error(res.integrityError || "Invalid evolve run state"));
      return;
    }

    const snap = res.snapshot;
    // Detect rev rollback against BOTH local watermark AND persisted StateStore floor!
    const persistedMinRev = this.getMinRev ? Number(this.getMinRev()) : -1;
    const minRev = Math.max(this.watermark.lastRev, Number.isFinite(persistedMinRev) ? persistedMinRev : -1);
    if (minRev >= 0 && snap.rev < minRev) {
      this.onError(
        new Error(
          `Evolve state rev rollback detected for ${this.runId} (saw rev ${snap.rev} < floor ${minRev}).`
        )
      );
      return;
    }

    this.lastGoodSnapshot = snap;
    // Clear terminal phase watermark if a resumed run returns to a non-terminal phase (e.g. STOPPED -> ACTIVE -> STOPPED).
    if (!TERMINAL_EVOLVE_PHASES.has(snap.phase) && this.watermark.lastPhaseNotified) {
      this.watermark.lastPhaseNotified = "";
      this.#emitWatermark();
    }
    const sig = `${snap.rev}:${snap.phase}:${snap.completedRounds}:${snap.activeTicket?.id || ""}:${snap.activeTicket?.status || ""}`;
    if (sig !== this.lastSeenSig) {
      this.lastSeenSig = sig;
      try {
        await this.onSnapshot(snap);
      } catch (err) {
        this.onError(err);
      }
    }

    if (!ignoreBackoff && Date.now() < this.deliveryBackoffUntil) {
      return;
    }

    const milestones = this.#computeMilestones(snap);
    for (const m of milestones) {
      if (this.aborted) return;
      if (m.kind === "finish" && !this.allowFinishDelivery) {
        // Defer terminal finish card delivery until the caller enables it (e.g. after turn final card).
        break;
      }

      // Persist pending delivery intent before sending so crash recovery knows it was in-flight.
      this.watermark.pendingDelivery = { kind: m.kind, key: m.key };
      this.#emitWatermark();

      try {
        await this.onMilestone(m, snap);
        if (this.aborted) return;
        this.consecutiveDeliveryFailures = 0;
        this.deliveryBackoffUntil = 0;
        this.#commitMilestone(m, snap);
        this.watermark.pendingDelivery = null;
        this.#emitWatermark();
      } catch (err) {
        if (this.aborted) return;
        this.consecutiveDeliveryFailures += 1;
        const backoffMs = Math.min(
          15_000,
          this.pollIntervalMs * 2 ** Math.min(this.consecutiveDeliveryFailures - 1, 5)
        );
        this.deliveryBackoffUntil = Date.now() + backoffMs;
        this.onError(err);
        return;
      }
    }

    if (snap.rev > this.watermark.lastRev) {
      this.watermark.lastRev = snap.rev;
      this.#emitWatermark();
    }

    await this.#notifyDrainComplete(snap, false);
  }

  #computeMilestones(snap) {
    const out = [];
    const wm = this.watermark;

    // 1. Baseline frozen milestone
    if (!wm.baselineNotified && snap.baseline.admitted) {
      out.push({
        kind: "baseline",
        key: "baseline",
      });
    }

    // 2. Per-round score progression milestone (coalesce multiple missed rounds into 1 catch-up card)
    if (snap.completedRounds > wm.lastRoundNotified) {
      const missedCount = snap.completedRounds - wm.lastRoundNotified;
      const latestRound = snap.rounds[snap.rounds.length - 1];
      out.push({
        kind: "round",
        key: `r${snap.completedRounds}`,
        roundNumber: latestRound?.number || snap.completedRounds,
        completedRounds: snap.completedRounds,
        missedCount,
      });
    }

    // 3. Action-needed alerts (PAUSED_DEADLOCK, WAITING_VERIFIER, or 80% budget warning)
    if (snap.phase === "PAUSED_DEADLOCK") {
      const alertKey = `PAUSED_DEADLOCK:${snap.completedRounds}:${snap.disputedRules.join(",")}`;
      if (!wm.alertsNotified.includes(alertKey)) {
        out.push({
          kind: "alert",
          alertType: "PAUSED_DEADLOCK",
          key: alertKey,
        });
      }
    } else if (snap.phase === "WAITING_VERIFIER") {
      const alertKey = `WAITING_VERIFIER:${snap.activeTicket?.id || "none"}:${snap.activeTicket?.planEpoch ?? 0}:${snap.missingEvidence ?? "panel"}`;
      if (!wm.alertsNotified.includes(alertKey)) {
        out.push({
          kind: "alert",
          alertType: "WAITING_VERIFIER",
          key: alertKey,
        });
      }
    } else if (snap.phase === "ACTIVE" && snap.budgetPct >= 80) {
      const alertKey = `BUDGET_80`;
      if (!wm.alertsNotified.includes(alertKey)) {
        out.push({
          kind: "alert",
          alertType: "BUDGET_80",
          key: alertKey,
        });
      }
    }

    // 4. Terminal / finish summary milestone
    if (TERMINAL_EVOLVE_PHASES.has(snap.phase)) {
      if (snap.phase === "APPLIED") {
        if (!wm.lastAppliedNotified) {
          out.push({
            kind: "finish",
            phase: "APPLIED",
            key: `finish:APPLIED:${snap.rev}`,
          });
        }
      } else if (wm.lastPhaseNotified !== snap.phase) {
        out.push({
          kind: "finish",
          phase: snap.phase,
          key: `finish:${snap.phase}:${snap.rev}`,
        });
      }
    }

    return out;
  }

  #commitMilestone(m, snap) {
    if (m.kind === "baseline") {
      this.watermark.baselineNotified = true;
    } else if (m.kind === "round") {
      this.watermark.lastRoundNotified = Math.max(
        this.watermark.lastRoundNotified,
        m.completedRounds
      );
    } else if (m.kind === "alert") {
      if (!this.watermark.alertsNotified.includes(m.key)) {
        this.watermark.alertsNotified.push(m.key);
        if (this.watermark.alertsNotified.length > 64) {
          this.watermark.alertsNotified = this.watermark.alertsNotified.slice(-64);
        }
      }
    } else if (m.kind === "finish") {
      this.watermark.lastPhaseNotified = m.phase;
      if (m.phase === "RELEASE_READY" && snap.finalist?.manifestVerified && snap.finalist?.contentSha256) {
        this.watermark.lastVerifiedPreviewBundle = snap.finalist.contentSha256;
        this.watermark.lastVerifiedPreviewBundleAt = this.now();
      }
      if (m.phase === "APPLIED") {
        this.watermark.lastAppliedNotified = true;
      }
    }
    if (snap.rev > this.watermark.lastRev) {
      this.watermark.lastRev = snap.rev;
    }
  }

  #emitWatermark() {
    this.onWatermark(this.getWatermark());
  }

  async #notifyDrainComplete(snapshot, pendingInit) {
    if (this.aborted) return;
    try {
      await this.onDrainComplete({
        snapshot,
        pendingInit,
        hasPendingUndelivered: this.hasPendingUndelivered(),
      });
    } catch (err) {
      this.onError(err);
    }
  }
}
