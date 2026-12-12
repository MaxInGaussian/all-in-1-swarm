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

function readRegularTextSafe(realRoot, expectedRelPath, maxBytes = 65536) {
  const targetPath = join(realRoot, expectedRelPath);
  if (!existsSync(targetPath)) return "";
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = openSync(targetPath, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) return "";
    const pathStat = lstatSync(targetPath);
    if (pathStat.isSymbolicLink() || !pathStat.isFile() || pathStat.ino !== st.ino || pathStat.dev !== st.dev) {
      return "";
    }
    const realFile = realpathSync(targetPath);
    if (!isPathInside(realRoot, realFile) || realFile !== targetPath) return "";
    const raw = readFileSync(fd, "utf8");
    return raw.length > maxBytes ? raw.slice(-maxBytes) : raw;
  } catch {
    return "";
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

function readLiveProgressSafe(realRoot) {
  if (!existsSync(join(realRoot, "live_progress.json"))) return null;
  try {
    const raw = readRegularJsonSafe(realRoot, "live_progress.json");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const steps = Array.isArray(raw.steps)
      ? raw.steps.slice(0, 8).map((s) => ({
          id: String(s?.id || ""),
          label: String(s?.label || ""),
          status: String(s?.status || "pending"),
          startedAtMs: Number.isFinite(s?.startedAtMs) ? s.startedAtMs : 0,
          durationMs: Number.isFinite(s?.durationMs) ? s.durationMs : null,
          detail: String(s?.detail || ""),
        }))
      : [];
    const activeProposers = Array.isArray(raw.activeProposers)
      ? raw.activeProposers.slice(0, 6).map((p) => ({
          ticket: String(p?.ticket || ""),
          ordinal: Number(p?.ordinal) || 0,
          proposer: String(p?.proposer || ""),
          intent: String(p?.intent || ""),
          status: String(p?.status || ""),
          substep: String(p?.substep || ""),
        }))
      : [];
    return {
      stageGroup: String(raw.stageGroup || "round"),
      phase: String(raw.phase || "ACTIVE"),
      round: Number(raw.round) || 0,
      maxRounds: Number(raw.maxRounds) || 0,
      updatedAtMs: Number(raw.updatedAtMs) || 0,
      headline: String(raw.headline || ""),
      currentStepId: String(raw.currentStepId || ""),
      currentDetail: String(raw.currentDetail || ""),
      currentStartedAtMs: Number(raw.currentStartedAtMs) || 0,
      steps,
      activeProposers,
      lastScoreLine: String(raw.lastScoreLine || ""),
    };
  } catch {
    return null;
  }
}

function formatCoordScale(q, coord) {
  if (!Number.isFinite(q)) return "n/a";
  const lo = Number(coord?.low);
  const hi = Number(coord?.high);
  if (!coord || !Number.isFinite(lo) || !Number.isFinite(hi) || hi === lo) {
    return (q / 1_000_000).toFixed(3);
  }
  const frac = q / 1_000_000;
  const val = coord.direction === "min" ? hi - frac * (hi - lo) : lo + frac * (hi - lo);
  if(lo===0 && hi===1) return val.toFixed(3);
  const hiLabel = Number.isInteger(hi) ? String(hi) : hi.toFixed(1);
  return `${val.toFixed(2)}/${hiLabel}`;
}

function projectObjectives(coords, vector) {
  if (!vector || typeof vector !== "object" || !Array.isArray(coords)) return [];
  const out = [];
  for (const coord of coords) {
    const q = vector[coord.id];
    if (!Number.isFinite(q)) continue;
    out.push({ id: coord.id, q, display: formatCoordScale(q, coord) });
  }
  return out;
}

export function buildCandidateTags(archive, tickets, history) {
  const tags = new Map();
  if (archive?.baseline) tags.set(archive.baseline, "C0");
  for(const [id,rec] of Object.entries(history ?? {})) {
    const original=tickets?.[rec.ticket];
    if (tags.has(id)) continue;
    if (Number.isSafeInteger(rec.displaySeq) && rec.displaySeq > 0) tags.set(id, "C"+rec.displaySeq);
    else if (Number.isInteger(original?.ordinal)) tags.set(id,"C"+(original.ordinal+1));
  }
  const ordered = Object.values(tickets || {}).sort((a, b) => (a?.ordinal || 0) - (b?.ordinal || 0));
  for (const t of ordered) {
    for(const id of [t?.original,t?.artifact]) if(id && !tags.has(id)) tags.set(id,"C"+(t.ordinal+1));
  }
  return tags;
}

function proposerLabelFor(state, ticket) {
  const dispatches = Array.isArray(state?.dispatches) ? state.dispatches : [];
  const readiness = Array.isArray(state?.readiness) ? state.readiness : [];
  const d = dispatches.find((item) => item?.ticket === ticket?.id && item?.arm === ticket?.arm);
  const arm = d
    ? readiness.find((r) => r?.epoch === d.epoch)?.arms?.find((a) => a?.id === d.arm)
    : null;
  if (!arm) return "";
  return arm.model || arm.principal || arm.provider || "";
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
export function readEvolveRunPublic(evolveStateDir, repo, runId, {exact=false}={}) {
  if (!isSafeRunId(runId)) {
    return { ok: false, pending: false, integrityError: "INVALID_RUN_ID", snapshot: null };
  }
  const loc = computeEvolveProjectDir(evolveStateDir, repo);
  if (!loc) {
    return { ok: false, pending: false, integrityError: "UNSAFE_STATE_DIRECTORY", snapshot: null };
  }

  let realProjectDir = "";
  let realRunDir = "";
  let expectedConfigRepo = loc.realRepo;
  const realStateRoot = existsSync(loc.realStateRoot) ? realpathSync(loc.realStateRoot) : loc.realStateRoot;

  if (existsSync(loc.projectDir)) {
    try {
      const projLst = lstatSync(loc.projectDir);
      if (projLst.isSymbolicLink() || !projLst.isDirectory()) {
        return { ok: false, pending: false, integrityError: "UNSAFE_PROJECT_DIRECTORY", snapshot: null };
      }
      realProjectDir = realpathSync(loc.projectDir);
      if (realProjectDir !== join(realStateRoot, loc.repoHash)) {
        return { ok: false, pending: false, integrityError: "UNSAFE_PROJECT_DIRECTORY", snapshot: null };
      }
    } catch {
      return { ok: false, pending: false, integrityError: "UNSAFE_PROJECT_DIRECTORY", snapshot: null };
    }
    const candidateRunDir = join(realProjectDir, runId);
    if (existsSync(candidateRunDir)) {
      try {
        const runLst = lstatSync(candidateRunDir);
        if (runLst.isSymbolicLink() || !runLst.isDirectory()) {
          return { ok: false, pending: false, integrityError: "UNSAFE_RUN_DIRECTORY", snapshot: null };
        }
        realRunDir = realpathSync(candidateRunDir);
        if (realRunDir !== join(realProjectDir, runId)) {
          return { ok: false, pending: false, integrityError: "UNSAFE_RUN_DIRECTORY", snapshot: null };
        }
      } catch {
        return { ok: false, pending: true, integrityError: null, snapshot: null };
      }
    }
  }

  // Fallback for runs initialized in a child repo (e.g. session cwd `/Projects`, engine `--repo /Projects/subrepo`):
  // safely scan non-symlinked `<stateRoot>/<64-hex>/<runId>` where `config.repo` is strictly inside `loc.realRepo`.
  if (!exact && !realRunDir && existsSync(realStateRoot)) {
    try {
      for (const entry of readdirSync(realStateRoot)) {
        if (!isHash(entry)) continue;
        const projPath = join(realStateRoot, entry);
        const projLst = lstatSync(projPath);
        if (projLst.isSymbolicLink() || !projLst.isDirectory()) continue;
        const candRun = join(projPath, runId);
        if (!existsSync(candRun)) continue;
        const runLst = lstatSync(candRun);
        if (runLst.isSymbolicLink() || !runLst.isDirectory()) continue;
        const resolvedCand = realpathSync(candRun);
        if (resolvedCand !== join(realpathSync(projPath), runId)) continue;
        if (!existsSync(join(resolvedCand, "config.json"))) continue;
        try {
          const cfg = readRegularJsonSafe(resolvedCand, "config.json");
          if (
            cfg &&
            cfg.runId === runId &&
            typeof cfg.repo === "string" &&
            realpathSync(cfg.repo)===cfg.repo && isPathInside(loc.realRepo, cfg.repo) &&
            engineHash("repo", cfg.repo) === entry
          ) {
            if(realRunDir) return {ok:false,pending:false,integrityError:"AMBIGUOUS_REPOSITORY",snapshot:null};
            realRunDir = resolvedCand;
            expectedConfigRepo = cfg.repo;
          }
        } catch {
          // ignore unreadable sibling
        }
      }
    } catch {
      return {ok:false,pending:false,integrityError:"UNSAFE_DISCOVERY",snapshot:null};
    }
  }

  if (!realRunDir) {
    return { ok: false, pending: true, integrityError: null, snapshot: null };
  }
  const runDir = realRunDir;

  const configPath = join(realRunDir, "config.json");
  const statePath = join(realRunDir, "state.json");
  if (!existsSync(configPath)) {
    return { ok: false, pending: true, integrityError: null, snapshot: null };
  }

  // Pre-init live progress: `config.json` and `live_progress.json` exist while `init` evaluates baseline
  // (before `state.json` is committed). Surface a safe public INITIALIZING snapshot for live cards!
  if (!existsSync(statePath)) {
    const liveProgress = readLiveProgressSafe(realRunDir);
    if (!liveProgress) {
      return { ok: false, pending: true, integrityError: null, snapshot: null };
    }
    let initConfig;
    try {
      initConfig = readRegularJsonSafe(realRunDir, "config.json");
    } catch {
      return { ok: false, pending: true, integrityError: null, snapshot: null };
    }
    if (
      !initConfig ||
      typeof initConfig !== "object" ||
      ![1, 2, 3].includes(initConfig.version) ||
      initConfig.runId !== runId ||
      initConfig.repo !== expectedConfigRepo ||
      !VALID_EVOLVE_MODES.has(initConfig.mode) ||
      !isHash(initConfig.contractHash)
    ) {
      return { ok: false, pending: true, integrityError: null, snapshot: null };
    }
    const coords = Array.isArray(initConfig.evaluation?.coords) ? initConfig.evaluation.coords : [];
    const combinedCoord = coords.find((c) => c?.source === "combined")?.id || "combined";
    const endpoint = initConfig.release?.endpoint || combinedCoord;
    const limits = {
      rounds: Number(initConfig.limits?.rounds) || 0,
      attempts: Number(initConfig.limits?.attempts) || 0,
      evalCalls: Number(initConfig.limits?.evalCalls) || 0,
      dispatches: Number(initConfig.limits?.dispatches) || 0,
      money: Number(initConfig.limits?.money) || 0,
      activeMs: Number(initConfig.limits?.activeMs) || 0,
      currency: String(initConfig.limits?.currency || "USD"),
    };
    return {
      ok: true,
      pending: false,
      integrityError: null,
      resolvedRepo:expectedConfigRepo,
      snapshot: {
        runId: initConfig.runId,
        mode: initConfig.mode,
        goal: String(initConfig.goal || ""),
        repoLabel: basename(expectedConfigRepo),
        contractHash: initConfig.contractHash,
        phase: "INITIALIZING",
        reason: null,
        rev: -1,
        stateMtimeMs: liveProgress.updatedAtMs || 0,
        round: 0,
        completedRounds: 0,
        maxRounds: limits.rounds,
        attempts: 0,
        maxAttempts: limits.attempts,
        tier: String(initConfig.evaluation?.tier || "deterministic"),
        endpoint,
        combinedId: combinedCoord,
        baseline: { artifact: "", admitted: false, scalar: 0, endpointScore: 0, objectives: [] },
        best: { artifact: "", tag: "C0", scalar: 0, endpointScore: 0, objectives: [], hv: 0 },
        frontierCount: 0,
        frontierTags: [],
        totalAdmitted: 0,
        totalTickets: 0,
        totalVetoed: 0,
        rounds: [],
        activeTicket: null,
        activeTickets: [],
        recentGepaLines: [],
        liveProgress,
        missingEvidence: null,
        disputedRules: [],
        splitStreak: 0,
        usage: { evalCalls: 0, dispatches: 0, money: 0, activeMs: 0 },
        limits,
        budgetPct: 0,
        finalist: null,
        topLessons: [],
        applied: null,
        hasPendingApplyJournal: false,
      },
    };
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
    ![1, 2, 3].includes(config.version) ||
    state.version !== config.version ||
    config.runId !== runId ||
    config.repo !== expectedConfigRepo ||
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

  const runKey = engineHash("run",[config.repo,runId]);
  let projection = null;
  const inspectOnly=config.version===3 && !state.authentication;
  if (state.projectionHash || config.version === 3 && !inspectOnly) {
    try {
      projection = readRegularJsonSafe(realRunDir,"projection.json");
      if (projection.schema_version !== 3 || projection.rev !== state.rev || projection.runKey !== runKey ||
          projection.contract !== config.contractHash || projection.runId !== runId || projection.mode !== config.mode ||
          projection.endpoint !== config.release?.endpoint || projection.phase !== state.phase || !Array.isArray(projection.active) ||
          projection.active.some(t=>state.tickets?.[t.id]?.status!==t.status) || engineHash("projection",projection) !== state.projectionHash)
        throw new Error();
    } catch {
      return {ok:false,pending:false,integrityError:"Public projection is missing or stale.",snapshot:null};
    }
  }
  if (projection) {
    // Keep legacy round detail and independent finalist verification in the bridge.
    const {phase,reason,round,usage,finalist,attempts,active,limits} = projection;
    state = {...state, phase, reason, round, usage, finalist, nextAttempt:attempts ?? state.nextAttempt,
      activeTickets:active.map(t=>t.id),activeTicket:active[0]?.id ?? null};
    config = {...config,limits};
  }
  const coords = Array.isArray(config.evaluation?.coords) ? config.evaluation.coords : [];
  const combinedCoord = coords.find((c) => c?.source === "combined")?.id || "combined";
  const endpoint = config.release?.endpoint || combinedCoord;

  const history = state.history && typeof state.history === "object" ? state.history : {};
  const tickets = state.tickets && typeof state.tickets === "object" ? state.tickets : {};
  const archive = state.archive && typeof state.archive === "object" ? state.archive : {};
  const ledger = Array.isArray(state.ledger) ? state.ledger : [];
  const rawRounds = Array.isArray(state.rounds) ? state.rounds : [];

  const baselineArtifact = projection?.baseline ?? archive.baseline ?? "";
  const baselineRec = baselineArtifact ? history[baselineArtifact] || null : null;
  const baselineScalar = Number.isFinite(baselineRec?.scalar) ? baselineRec.scalar : 0;
  const baselineEndpoint = Number.isFinite(baselineRec?.vector?.[endpoint])
    ? baselineRec.vector[endpoint]
    : baselineScalar;

  const admittedIds = Array.isArray(archive.admitted) ? archive.admitted : [];
  const candidateTags = buildCandidateTags(archive, tickets, history);
  const dispatches = Array.isArray(state.dispatches) ? state.dispatches : [];
  // Legacy scoreboards always rank by combined scalar, including older
  // projections that selected by endpoint. V3 requires a verified projection.
  const bestRec = config.version>=3 ? projection?.candidate : admittedIds.map(id=>history[id])
    .filter(x=>Number.isFinite(x?.scalar)).sort((a,b)=>b.scalar-a.scalar)[0] ?? baselineRec;
  const bestScalar = bestRec?.scalar ?? null;
  const bestEndpoint = bestRec?.vector?.[endpoint] ?? bestScalar;
  const metric=config.version>=3 ? endpoint : combinedCoord;
  const baselineScore=config.version>=3 ? baselineEndpoint : baselineScalar;

  const rounds = [];
  // v3 keeps the measured baseline even when it fails a release floor.
  // Older snapshots may lack the archive's release-candidate index.
  const eligibleBaseline=config.version<3 || (Array.isArray(archive.releaseCandidates)
    ? archive.releaseCandidates.includes(baselineArtifact)
    : baselineRec?.correct!==false && coords.every(({id,hardFloor})=>
      Number.isSafeInteger(baselineRec?.vector?.[id]) &&
      baselineRec.vector[id]>=Math.max(hardFloor ?? 0,config.release?.floors?.[id] ?? 0)));
  let prevBest = eligibleBaseline ? baselineScore : null;
  for (const r of rawRounds) {
    const rBest = config.version>=3 && !r.incumbent ? null : Number.isFinite(r?.best) ? r.best : prevBest;
    const rTicketIds = Array.isArray(r?.tickets) ? r.tickets : [];
    let admittedCount = 0;
    let rejectedCount = 0;
    let vetoedCount = 0;
    let incompleteCount = 0;
    let topAdmitted = null;
    const vetoReasons = [];
    const ticketDetails = [];

    for (const tid of rTicketIds) {
      const t = tickets[tid];
      if (!t) continue;
      const cand = t.artifact ? history[t.artifact] : null;
      const parentId = Array.isArray(t.parents) && t.parents.length ? t.parents[0] : baselineArtifact;
      const parentRec = parentId ? history[parentId] || baselineRec : baselineRec;
      const parentScalar=parentRec?.vector?.[metric] ?? parentRec?.scalar ?? baselineScore;
      const candScalar=cand?.vector?.[metric] ?? cand?.scalar ?? null;
      const researchIds = new Set([
        ...(t.researchDispatch ? [t.researchDispatch] : []),
        ...(Array.isArray(t.researchDispatches) ? t.researchDispatches : []),
      ]);
      const researchCount = dispatches.filter((d) => researchIds.has(d?.id) && Boolean(d?.card)).length;
      const ticketVotes = ledger
        .filter((v) => v?.ticket === tid)
        .map((v) => ({ seat: v.seat, verdict: v.verdict }));
      ticketDetails.push({
        ticket: tid,
        ordinal: Number(t.ordinal) || 0,
        proposer: proposerLabelFor(state, t),
        intent: String(t.intent || (t.ancestor ? "combine" : "evolve")),
        parentTag: candidateTags.get(parentId) || "C0",
        candidateTag: t.artifact ? candidateTags.get(t.artifact) || t.artifact.slice(0, 6) : "—",
        parentScalar,
        scalar: candScalar,
        deltaParent: candScalar !== null ? candScalar - parentScalar : null,
        status: t.status || "UNKNOWN",
        reason: t.reason || null,
        objectives: cand?.vector ? projectObjectives(coords, cand.vector) : [],
        researchCount,
        votes: ticketVotes,
      });
      if (t.status === "ADMITTED") {
        admittedCount += 1;
        if (cand && (!topAdmitted || (candScalar ?? -1) > (topAdmitted.scalar ?? -1))) {
          topAdmitted = {
            artifact: cand.artifact,
            tag: candidateTags.get(cand.artifact) || cand.artifact.slice(0, 8),
            scalar: candScalar ?? 0,
            endpointScore: Number.isFinite(cand.vector?.[endpoint])
              ? cand.vector[endpoint]
              : Number.isFinite(cand.scalar)
                ? cand.scalar
                : 0,
            objectives: cand.vector ? projectObjectives(coords, cand.vector) : [],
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
      deltaFromPrev: rBest==null || prevBest==null ? null : rBest - prevBest,
      deltaFromBaseline: rBest==null ? null : rBest - baselineScore,
      hv: Number.isFinite(r?.hv) ? r.hv : 0,
      material: Boolean(r?.material),
      split: Boolean(r?.split),
      ticketCount: rTicketIds.length,
      admittedCount,
      rejectedCount,
      vetoedCount,
      incompleteCount,
      topAdmitted,
      ticketDetails,
      vetoReasons: [...new Set(vetoReasons)].slice(0, 3),
    });
    prevBest = rBest;
  }

  const activeIds = Array.isArray(state.activeTickets) && state.activeTickets.length
    ? state.activeTickets.filter((id) => Boolean(tickets[id]))
    : state.activeTicket && tickets[state.activeTicket]
      ? [state.activeTicket]
      : [];
  const activeTicketRaw = activeIds.length ? tickets[activeIds[0]] || null : null;
  const activeTickets = activeIds.map((id) => {
    const t = tickets[id];
    return {
      id: t.id,
      ordinal: t.ordinal,
      status: t.status,
      proposer: proposerLabelFor(state, t),
      intent: String(t.intent || ""),
      target: t.target || "",
    };
  });
  const recentGepaLines = readRegularTextSafe(realRunDir, "progress.log")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-4);
  const liveProgress = readLiveProgressSafe(realRunDir);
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

  for(const item of activeTickets) {
    const ticket=tickets[item.id];
    if(ticket.status!=="VERIFYING") continue;
    const votes=ledger.filter(v=>v.ticket===item.id && v.bundle===ticket.bundle && v.planEpoch===ticket.planEpoch);
    const next=(ticket.panel ?? []).findIndex((_,seat)=>!votes.some(v=>v.seat===seat &&
      (v.verdict==="PASS" || ticket.blindPanel && v.verdict==="VETO")));
    item.planEpoch=ticket.planEpoch;
    item.missingEvidence=!ticket.panel?.length ? "verifier-panel" : next<0 ? null : next;
    item.vetoed=votes.some(v=>v.verdict==="VETO");
  }
  const missingEvidence=activeTickets.find(t=>t.status==="VERIFYING")?.missingEvidence ?? null;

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
    evalCalls: state.usage?.evalCalls ?? null,
    dispatches: state.usage?.dispatches ?? null,
    money: state.usage?.money ?? null,
    activeMs: state.usage?.activeMs ?? null,
  };
  const limits = {
    rounds: config.limits?.rounds ?? null,
    attempts: config.limits?.attempts ?? null,
    evalCalls: config.limits?.evalCalls ?? null,
    dispatches: config.limits?.dispatches ?? null,
    money: config.limits?.money ?? null,
    activeMs: config.limits?.activeMs ?? null,
    currency: config.limits?.currency ?? null,
  };

  let hasPendingApplyJournal = false;
  try {
    lstatSync(join(runDir, "transactions", "apply.json"));
    hasPendingApplyJournal = true;
  } catch (err) {
    hasPendingApplyJournal = err?.code !== "ENOENT";
  }

  const totalAdmitted = Math.max(0, (projection?.admitted ?? admittedIds.length) - (baselineArtifact ? 1 : 0));
  const totalTickets = projection?.tickets ?? Object.values(tickets).length;
  const totalVetoed = projection?.vetoed ?? Object.values(tickets).filter((t) => t?.reason === "HARD_VETO").length;

  const snapshot = {
    runKey, projection, metric, scoreCoord:coords.find(c=>c.id===metric),
    endpointCoord:coords.find(c=>c.id===endpoint),
    runId: config.runId,
    mode: config.mode,
    goal: String(config.goal || ""),
    repoLabel: basename(expectedConfigRepo),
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
      eligible:eligibleBaseline,
      admitted: baselineRec?.status === "ADMITTED",
      scalar: baselineScalar,
      endpointScore: baselineEndpoint,
      objectives: baselineRec?.vector ? projectObjectives(coords, baselineRec.vector) : [],
    },
    inspectOnly,
    warning:inspectOnly ? "Inspect-only. Unsigned v3 snapshot. Preserve it and start a new run." : "",
    best: {
      artifact: bestRec?.artifact ?? "",
      tag: bestRec?.tag ?? candidateTags.get(bestRec?.artifact) ?? "—",
      scalar: bestScalar,
      endpointScore: bestEndpoint,
      objectives: bestRec?.vector ? projectObjectives(coords, bestRec.vector) : [],
      hv: projection?.hv ?? (rounds.length > 0 ? rounds[rounds.length - 1].hv : null),
    },
    frontierCount: projection?.frontier?.length ?? archive.front?.length ?? 0,
    frontierTags: projection?.frontier ? projection.frontier.map(x=>x.tag) : Array.isArray(archive.front)
      ? archive.front.map((id) => candidateTags.get(id) || id.slice(0, 6))
      : [],
    totalAdmitted,
    totalTickets,
    totalVetoed,
    rounds,
    activeTicket,
    activeTickets,
    recentGepaLines,
    liveProgress,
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

  return { ok: true, pending: false, integrityError: null, resolvedRepo:expectedConfigRepo, snapshot };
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
    const res = readEvolveRunPublic(evolveStateDir, repo, name, {exact:true});
    if (res.ok && res.snapshot) {
      results.push(res.snapshot);
    }
  }
  results.sort((a, b) => (b.stateMtimeMs || 0) - (a.stateMtimeMs || 0));
  return results;
}

export function verifierAlerts(snap) {
  const waiting=snap.activeTickets?.filter(t=>t.status==="VERIFYING") ?? [];
  return (waiting.length ? waiting : [snap.activeTicket ?? {}]).map(t=>({
    kind:"alert",alertType:"WAITING_VERIFIER",ticket:t.id,seat:t.missingEvidence ?? snap.missingEvidence,
    key:["WAITING_VERIFIER",t.id || "none",t.planEpoch ?? 0,t.missingEvidence ?? snap.missingEvidence ?? "panel"].join(":")
  }));
}

export class EvolveWatcher {
  constructor({
    evolveStateDir,
    repo,
    runId,
    exact = false,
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
    this.exact = exact;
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

    const res = readEvolveRunPublic(this.evolveStateDir, this.repo, this.runId,{exact:this.exact});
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
    if (snap.phase !== "INITIALIZING" && minRev >= 0 && snap.rev < minRev) {
      this.onError(
        new Error(
          `Evolve state rev rollback detected for ${this.runId} (saw rev ${snap.rev} < floor ${minRev}).`
        )
      );
      return;
    }

    this.lastGoodSnapshot = snap;
    // Clear terminal phase watermark if a resumed run returns to a non-terminal phase (e.g. STOPPED -> ACTIVE -> STOPPED).
    if (snap.phase !== "INITIALIZING" && !TERMINAL_EVOLVE_PHASES.has(snap.phase) && this.watermark.lastPhaseNotified) {
      this.watermark.lastPhaseNotified = "";
      this.#emitWatermark();
    }
    const sig = `${snap.rev}:${snap.phase}:${snap.completedRounds}:${snap.activeTicket?.id || ""}:${snap.activeTicket?.status || ""}:${snap.liveProgress?.updatedAtMs || 0}:${snap.liveProgress?.currentStepId || ""}:${snap.liveProgress?.currentDetail || ""}`;
    if (sig !== this.lastSeenSig) {
      this.lastSeenSig = sig;
      try {
        await this.onSnapshot(snap);
      } catch (err) {
        this.onError(err);
      }
    }

    if (snap.phase === "INITIALIZING") {
      await this.#notifyDrainComplete(snap, false);
      return;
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
      for(const item of verifierAlerts(snap)) if(!wm.alertsNotified.includes(item.key)) out.push(item);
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
