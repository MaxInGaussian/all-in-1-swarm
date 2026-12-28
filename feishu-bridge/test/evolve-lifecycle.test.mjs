import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { FeishuBridge } from "../lib/bridge.mjs";
import {
  buildDashboardCard,
  buildEvolveAlertCard,
  buildEvolveRoundCard,
  buildEvolveRunPickerCard,
  buildEvolveStartCard,
  buildEvolveSummaryCardWithMeta,
  measurePatchEnvelopeBytes,
} from "../lib/cards.mjs";
import { loadConfig } from "../lib/config.mjs";
import {
  canonicalJson,
  computeEvolveProjectDir,
  engineHash,
  EvolveWatcher,
  readEvolveRunPublic,
} from "../lib/evolve-watcher.mjs";
import { StateStore } from "../lib/state.mjs";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function makeFakeLark() {
  const sent = [];
  const patched = [];
  const replies = [];
  const markdowns = [];
  let seq = 1;
  return {
    sent,
    patched,
    replies,
    markdowns,
    async sendCard({ chatId, card, idempotencyKey }) {
      const id = `om_card_${seq++}`;
      sent.push({ id, chatId, card, idempotencyKey });
      return { messageId: id };
    },
    async patchCard({ messageId, card }) {
      patched.push({ messageId, card });
      return { ok: true };
    },
    async replyCard({ messageId, card, replyInThread, idempotencyKey }) {
      const id = `om_reply_${seq++}`;
      replies.push({ id, messageId, card, replyInThread, idempotencyKey });
      return { messageId: id };
    },
    async sendMarkdown({ chatId, markdown, idempotencyKey }) {
      const id = `om_md_${seq++}`;
      markdowns.push({ id, chatId, markdown, idempotencyKey });
      return { messageId: id };
    },
  };
}

/**
 * Create a realistic, cryptographically valid public evolve-engine run directory on disk.
 */
function writeMockEvolveRun({
  evolveStateDir,
  repo,
  runId,
  mode = "evolve",
  goal = "Improve parser throughput without breaking schema",
  phase = "ACTIVE",
  reason = null,
  rev = 0,
  baselineScalar = 500_000,
  rounds = [],
  tickets = {},
  history = null,
  ledger = [],
  lessons = [],
  finalistArtifact = null,
  finalistFiles = [{ path: "src/parser.mjs" }],
  finalistHypothesis = "Vectorize token scanning loop and cache regex tables",
  forgeManifest = false,
  pendingApplyJournal = false,
  splitStreak = 0,
  usage = { evalCalls: 4, dispatches: 2, money: 1000, activeMs: 12_000 },
  limits = { rounds: 6, attempts: 12, evalCalls: 40, dispatches: 20, money: 50_000, activeMs: 600_000, currency: "USD" },
}) {
  const loc = computeEvolveProjectDir(evolveStateDir, repo);
  assert.ok(loc, "computeEvolveProjectDir should succeed");
  const runDir = join(loc.projectDir, runId);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });

  const contractHash = engineHash("contract", { runId, mode, goal });
  const baselineArtifact = engineHash("artifact", ["baseline", runId]);
  const baselineSnap = engineHash("snapshot", ["baseline", runId]);

  const config = {
    version: 1,
    runId,
    repo: loc.realRepo,
    repoHash: loc.repoHash,
    mode,
    goal,
    baseline: baselineSnap,
    contractHash,
    evaluation: {
      tier: "deterministic",
      coords: [
        { id: "combined", source: "combined", field: "combined_score", direction: "max", low: "0", high: "1", hardFloor: null },
        { id: "throughput", source: "metric", field: "ops_sec", direction: "max", low: "0", high: "1000", hardFloor: null },
      ],
      hiddenPrivateRef: engineHash("hidden", { secret: "DO_NOT_LEAK_REF" }),
    },
    release: {
      endpoint: "throughput",
      minimumGain: 10_000,
      floors: {},
      publicTarget: null,
      hiddenPlanHash: engineHash("release-plan", { secret: "DO_NOT_LEAK_PLAN" }),
    },
    limits,
  };

  // Write a sentinel private file that MUST NEVER be read or leaked
  mkdirSync(join(runDir, "private"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(runDir, "private", "inputs.json"),
    JSON.stringify({ secretHoldoutCase: "TOP_SECRET_HOLDOUT_42", coordinatorKey: "deadbeef".repeat(8) }),
    "utf8"
  );

  const hist = history || {
    [baselineArtifact]: {
      artifact: baselineArtifact,
      snapshot: baselineSnap,
      ticket: null,
      parents: [],
      round: 0,
      bundle: null,
      eval: null,
      vector: { combined: baselineScalar, throughput: baselineScalar },
      scalar: baselineScalar,
      units: [],
      changedBytes: 0,
      status: "ADMITTED",
    },
  };

  let bundleHash = "";
  if (finalistArtifact && hist[finalistArtifact]) {
    const fRec = hist[finalistArtifact];
    const manifestBody = {
      version: 1,
      artifact: fRec.artifact,
      baseline: baselineSnap,
      snapshot: fRec.snapshot,
      contract: contractHash,
      ticket: fRec.ticket,
      hypothesis: finalistHypothesis,
      files: finalistFiles.map((f) => ({ path: f.path, before: baselineSnap, after: fRec.snapshot })),
      members: [],
    };
    bundleHash = engineHash("bundle", manifestBody);
    fRec.bundle = bundleHash;
    const bundleDir = join(runDir, "bundles", bundleHash);
    mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
    const manifestToWrite = forgeManifest
      ? { ...manifestBody, hypothesis: "FORGED_HYPOTHESIS", content_sha256: bundleHash }
      : { ...manifestBody, content_sha256: bundleHash };
    writeFileSync(join(bundleDir, "manifest.json"), canonicalJson(manifestToWrite), "utf8");
  }

  if (pendingApplyJournal) {
    mkdirSync(join(runDir, "transactions"), { recursive: true, mode: 0o700 });
    writeFileSync(join(runDir, "transactions", "apply.json"), JSON.stringify({ artifact: finalistArtifact }), "utf8");
  }

  const admitted = Object.values(hist)
    .filter((c) => c.status === "ADMITTED")
    .map((c) => c.artifact);

  const state = {
    version: 1,
    config: contractHash,
    rev,
    phase,
    reason,
    round: rounds.length,
    nextAttempt: Object.keys(tickets).length,
    activeTicket: null,
    tickets,
    history: hist,
    archive: {
      baseline: baselineArtifact,
      admitted,
      front: admitted,
      winners: {},
      islands: [],
    },
    rounds,
    ledger,
    lessons,
    usage,
    reserved: { evalCalls: 0, dispatches: 0, money: 0, activeMs: 0 },
    splitStreak,
    finalist: finalistArtifact,
    hiddenReceipt: engineHash("hidden-receipt", { secret: "DO_NOT_LEAK_RECEIPT" }),
    applied: phase === "APPLIED" ? { artifact: finalistArtifact, bundle: bundleHash } : null,
  };

  writeFileSync(join(runDir, "config.json"), canonicalJson(config), "utf8");
  writeFileSync(join(runDir, "state.json"), canonicalJson(state), "utf8");

  return { runDir, baselineArtifact, bundleHash, contractHash };
}

test("EvolveWatcher enforces public-only reads, real manifest verification, symlink guard, rev rollback, and crash-safe dedup", async () => {
  const root = makeTempDir("evo-watch-");
  const repo = join(root, "repo");
  const evolveStateDir = join(root, "evolve-state");
  mkdirSync(repo, { recursive: true });

  try {
    const runId = "evo-verify-1";
    const t1Id = engineHash("ticket", ["t1"]);
    const c1Art = engineHash("artifact", ["c1"]);
    const c1Snap = engineHash("snapshot", ["c1"]);
    const baseArt = engineHash("artifact", ["baseline", runId]);
    const baseSnap = engineHash("snapshot", ["baseline", runId]);

    const hist = {
      [baseArt]: {
        artifact: baseArt,
        snapshot: baseSnap,
        ticket: null,
        round: 0,
        vector: { combined: 500_000, throughput: 500_000 },
        scalar: 500_000,
        units: [],
        changedBytes: 0,
        status: "ADMITTED",
      },
      [c1Art]: {
        artifact: c1Art,
        snapshot: c1Snap,
        ticket: t1Id,
        round: 0,
        vector: { combined: 720_000, throughput: 760_000 },
        scalar: 720_000,
        units: ["parser.mjs"],
        changedBytes: 240,
        status: "ADMITTED",
      },
    };
    const tickets = {
      [t1Id]: {
        id: t1Id,
        ordinal: 0,
        round: 0,
        status: "ADMITTED",
        hypothesis: "Replace regex loop with charCode switch",
        artifact: c1Art,
      },
    };
    const rounds = [
      { number: 0, tickets: [t1Id], best: 720_000, hv: 680_000, material: true, split: false },
    ];

    // 1. Forged manifest must fail verification
    writeMockEvolveRun({
      evolveStateDir,
      repo,
      runId,
      phase: "RELEASE_READY",
      rev: 3,
      history: JSON.parse(JSON.stringify(hist)),
      tickets,
      rounds,
      finalistArtifact: c1Art,
      forgeManifest: true,
    });
    const forgedRead = readEvolveRunPublic(evolveStateDir, repo, runId);
    assert.equal(forgedRead.ok, true);
    assert.equal(forgedRead.snapshot.finalist.manifestVerified, false);
    assert.equal(forgedRead.snapshot.finalist.contentSha256, "");
    // Ensure zero private / host path leakage in projected snapshot
    const serializedSnap = JSON.stringify(forgedRead.snapshot);
    assert.ok(!serializedSnap.includes("TOP_SECRET_HOLDOUT_42"));
    assert.ok(!serializedSnap.includes("DO_NOT_LEAK"));
    assert.ok(!serializedSnap.includes(evolveStateDir));
    assert.ok(!serializedSnap.includes(repo));

    // 2. Valid manifest passes verification
    const { bundleHash, runDir } = writeMockEvolveRun({
      evolveStateDir,
      repo,
      runId,
      phase: "RELEASE_READY",
      rev: 4,
      history: JSON.parse(JSON.stringify(hist)),
      tickets,
      rounds,
      finalistArtifact: c1Art,
      forgeManifest: false,
    });
    const validRead = readEvolveRunPublic(evolveStateDir, repo, runId);
    assert.equal(validRead.ok, true);
    assert.equal(validRead.snapshot.finalist.manifestVerified, true);
    assert.equal(validRead.snapshot.finalist.contentSha256, bundleHash);
    assert.deepEqual(validRead.snapshot.finalist.files, [{ path: "src/parser.mjs" }]);

    // 3. EvolveWatcher delivery failure holds watermark, retries, and restart does not duplicate!
    let failFirstRound = true;
    const delivered = [];
    let savedWm = null;
    const watcher1 = new EvolveWatcher({
      evolveStateDir,
      repo,
      runId,
      pollIntervalMs: 50,
      onMilestone: async (m) => {
        if (m.kind === "round" && failFirstRound) {
          failFirstRound = false;
          throw new Error("Simulated Feishu 429");
        }
        delivered.push(m.kind);
      },
      onWatermark: (wm) => {
        savedWm = wm;
      },
    });
    await watcher1.flush({ ignoreBackoff: true });
    // Baseline succeeded, round threw -> finish must NOT have fired yet
    assert.deepEqual(delivered, ["baseline"]);
    assert.equal(savedWm.baselineNotified, true);
    assert.equal(savedWm.lastRoundNotified, 0);

    // Retry flush delivers both round and finish (atomic closeRound -> completeRelease!)
    await watcher1.flush({ ignoreBackoff: true });
    assert.deepEqual(delivered, ["baseline", "round", "finish"]);
    assert.equal(savedWm.lastRoundNotified, 1);
    assert.equal(savedWm.lastPhaseNotified, "RELEASE_READY");
    await watcher1.stop();

    // 4. Restarted watcher with persisted watermark emits ZERO duplicate cards
    const dupDelivered = [];
    const watcher2 = new EvolveWatcher({
      evolveStateDir,
      repo,
      runId,
      initialWatermark: savedWm,
      pollIntervalMs: 50,
      onMilestone: async (m) => {
        dupDelivered.push(m.kind);
      },
    });
    await watcher2.flush({ ignoreBackoff: true });
    assert.deepEqual(dupDelivered, []);

    // 5. Rev rollback triggers onError and preserves watermark
    writeMockEvolveRun({
      evolveStateDir,
      repo,
      runId,
      phase: "ACTIVE",
      rev: 1, // rollback from 4 -> 1!
      history: JSON.parse(JSON.stringify(hist)),
      tickets,
      rounds,
    });
    const errors = [];
    watcher2.onError = (err) => errors.push(err.message);
    await watcher2.flush({ ignoreBackoff: true });
    assert.ok(errors.some((e) => /rev rollback/i.test(e)));
    await watcher2.stop();

    // 6. Symlinked state.json is rejected
    const outsideFile = join(root, "evil.json");
    writeFileSync(outsideFile, "{}", "utf8");
    rmSync(join(runDir, "state.json"));
    symlinkSync(outsideFile, join(runDir, "state.json"));
    const symlinkRead = readEvolveRunPublic(evolveStateDir, repo, runId);
    assert.equal(symlinkRead.ok, false);
    assert.match(symlinkRead.integrityError, /symlink|non-regular/i);

    // 7. v2 runs are accepted cleanly while config/state version mismatches fail closed
    const v2RunId = "evo-v2-compat-01";
    const { runDir: v2Dir } = writeMockEvolveRun({
      evolveStateDir,
      repo,
      runId: v2RunId,
      phase: "ACTIVE",
      rev: 1,
      history: JSON.parse(JSON.stringify(hist)),
      tickets: {},
      rounds: [],
    });
    const cfgV2 = JSON.parse(readFileSync(join(v2Dir, "config.json"), "utf8"));
    const stV2 = JSON.parse(readFileSync(join(v2Dir, "state.json"), "utf8"));
    cfgV2.version = 2;
    stV2.version = 2;
    writeFileSync(join(v2Dir, "config.json"), canonicalJson(cfgV2), "utf8");
    writeFileSync(join(v2Dir, "state.json"), canonicalJson(stV2), "utf8");
    const v2Read = readEvolveRunPublic(evolveStateDir, repo, v2RunId);
    assert.equal(v2Read.ok, true);
    stV2.version = 1;
    writeFileSync(join(v2Dir, "state.json"), canonicalJson(stV2), "utf8");
    const mismatchRead = readEvolveRunPublic(evolveStateDir, repo, v2RunId);
    assert.equal(mismatchRead.ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Evolve Card 2.0 builders strictly obey <= 24KB & <= 3 tags and protect full 64-char digest + apply command at 4096B", () => {
  const fullSha = "a1b2c3d4".repeat(8);
  const manyFiles = Array.from({ length: 40 }, (_, i) => ({ path: `src/module_${i}/very_long_component_name_${i}.mjs` }));
  const snap = {
    runId: "evo-budget-test-01",
    mode: "evolve",
    goal: "Optimize " + "parser throughput ".repeat(40),
    repoLabel: "demo-repo",
    phase: "RELEASE_READY",
    reason: "ROUND_LIMIT",
    completedRounds: 4,
    maxRounds: 6,
    attempts: 8,
    maxAttempts: 12,
    tier: "deterministic",
    endpoint: "throughput",
    combinedId: "combined",
    baseline: {
      artifact: "0".repeat(64),
      admitted: true,
      scalar: 500_000,
      endpointScore: 450_000,
      objectives: [
        { id: "combined", q: 500_000, display: "50.00/100" },
        { id: "throughput", q: 450_000, display: "45.00/100" },
      ],
    },
    best: {
      tag: "C4",
      scalar: 845_000,
      endpointScore: 880_000,
      hv: 790_000,
      objectives: [
        { id: "combined", q: 845_000, display: "84.50/100" },
        { id: "throughput", q: 880_000, display: "88.00/100" },
      ],
    },
    frontierCount: 3,
    frontierTags: ["C2", "C4"],
    totalAdmitted: 4,
    rounds: [
      { number: 1, best: 600_000, prevBest: 500_000, deltaFromPrev: 100_000, deltaFromBaseline: 100_000, hv: 550_000, material: true, split: false, admittedCount: 1, rejectedCount: 1, vetoedCount: 0, topAdmitted: { artifact: "1".repeat(64), scalar: 600_000, hypothesis: "Fast path " + "x".repeat(300), units: ["a.mjs"] }, vetoReasons: [] },
      { number: 2, best: 720_000, prevBest: 600_000, deltaFromPrev: 120_000, deltaFromBaseline: 220_000, hv: 660_000, material: true, split: false, admittedCount: 1, rejectedCount: 0, vetoedCount: 0, topAdmitted: { artifact: "2".repeat(64), scalar: 720_000, hypothesis: "Inline lexer", units: ["b.mjs"] }, vetoReasons: [] },
      { number: 3, best: 720_000, prevBest: 720_000, deltaFromPrev: 0, deltaFromBaseline: 220_000, hv: 660_000, material: false, split: true, admittedCount: 0, rejectedCount: 1, vetoedCount: 1, topAdmitted: null, vetoReasons: ["INV_SCHEMA: preserve field order"] },
      {
        number: 4, best: 845_000, prevBest: 720_000, deltaFromPrev: 125_000, deltaFromBaseline: 345_000, hv: 790_000, material: true, split: false, admittedCount: 2, rejectedCount: 0, vetoedCount: 0,
        topAdmitted: { artifact: "4".repeat(64), tag: "C4", scalar: 845_000, hypothesis: "Zero-copy buffer slicing", units: ["c.mjs"] },
        ticketDetails: [
          {
            ticket: "t4a", ordinal: 6, proposer: "gpt-6.2-sol", intent: "exploit", parentTag: "C2", candidateTag: "C4",
            parentScalar: 720_000, scalar: 845_000, deltaParent: 125_000, status: "ADMITTED", reason: null,
            objectives: [{ id: "combined", q: 845_000, display: "84.50/100" }, { id: "throughput", q: 880_000, display: "88.00/100" }],
            researchCount: 1, votes: [{ seat: 0, verdict: "PASS" }],
          },
          {
            ticket: "t4b", ordinal: 7, proposer: "glm-5.4", intent: "explore", parentTag: "C2", candidateTag: "C5",
            parentScalar: 720_000, scalar: null, deltaParent: null, status: "REJECTED", reason: "MINIBATCH_NO_GAIN",
            objectives: [], researchCount: 0, votes: [],
          },
        ],
        vetoReasons: [],
      },
    ],
    disputedRules: ["INV_SCHEMA"],
    splitStreak: 2,
    missingEvidence: 1,
    usage: { evalCalls: 28, dispatches: 14, money: 12_000, activeMs: 120_000 },
    limits: { rounds: 6, attempts: 12, evalCalls: 40, dispatches: 20, money: 50_000, activeMs: 600_000, currency: "USD" },
    budgetPct: 82,
    finalist: {
      artifact: "4".repeat(64),
      scalar: 845_000,
      endpointScore: 880_000,
      changedBytes: 1420,
      units: ["c.mjs"],
      hypothesis: "Zero-copy buffer slicing " + "detail ".repeat(80),
      bundle: fullSha,
      manifestVerified: true,
      contentSha256: fullSha,
      files: manyFiles,
    },
    topLessons: [
      { kind: "gain", unit: "c.mjs", signal: "throughput", action: "Zero-copy buffer slicing avoided GC churn" },
    ],
  };

  const roundCardJson = JSON.stringify(buildEvolveRoundCard(snap, { missedCount: 2 }));
  assert.match(roundCardJson, /Step Scores \(GEPA\)/);
  assert.match(roundCardJson, /C2→C4/);
  assert.match(roundCardJson, /MINIBATCH_NO_GAIN/);
  assert.match(roundCardJson, /🔍1/);
  const startCardJson = JSON.stringify(buildEvolveStartCard(snap));
  assert.match(startCardJson, /50\.00\/100/);

  for (const card of [
    buildEvolveStartCard(snap),
    buildEvolveRoundCard(snap, { missedCount: 2 }),
    buildEvolveAlertCard(snap, { alertType: "PAUSED_DEADLOCK" }),
    buildEvolveAlertCard(snap, { alertType: "WAITING_VERIFIER" }),
    buildEvolveAlertCard(snap, { alertType: "BUDGET_80" }),
    buildEvolveRunPickerCard([snap, { ...snap, runId: "evo-budget-test-02" }]),
  ]) {
    assert.ok(measurePatchEnvelopeBytes(card) <= 24_576);
    assert.ok((card.header.text_tag_list || []).length <= 3);
  }

  // Tight 4096B summary card MUST still preserve full 64-char content_sha256, runId, and apply command!
  const tight = buildEvolveSummaryCardWithMeta(snap, { maxCardBytes: 4096 });
  assert.ok(measurePatchEnvelopeBytes(tight.card) <= 4096);
  assert.ok((tight.card.header.text_tag_list || []).length <= 3);
  assert.equal(tight.pathsTruncated, true);
  const tightStr = JSON.stringify(tight.card);
  assert.ok(tightStr.includes(fullSha), "full 64-char content_sha256 must be preserved");
  assert.ok(tightStr.includes("/all-in-1-swarm-evolve apply --run evo-budget-test-01"), "standalone apply command must be preserved");
});

test("FeishuBridge full evolve lifecycle: interview -> baseline -> rounds -> summary & best pick -> status/apply/deadlock/group isolation", async () => {
  const root = makeTempDir("evo-e2e-");
  const repo = join(root, "repo");
  const stateDir = join(root, "bridge-state");
  const evolveStateDir = join(root, "evolve-state");
  const agyHome = join(root, "agy-home");
  mkdirSync(repo, { recursive: true });
  mkdirSync(agyHome, { recursive: true });

  const config = loadConfig({
    env: {
      FEISHU_ALLOWED_OPEN_IDS: "ou_owner1",
      FEISHU_ALLOW_GROUPS: "true",
      FEISHU_ALLOWED_CHAT_IDS: "oc_dm0001,oc_grp0001",
      FEISHU_BOT_OPEN_ID: "ou_bot999",
      FEISHU_DEFAULT_CWD: repo,
      FEISHU_STATE_DIR: stateDir,
      EVOLVE_STATE_DIR: evolveStateDir,
      AGY_HOME: agyHome,
      FEISHU_EVOLVE_POLL_MS: "200",
      FEISHU_CARD_PATCH_INTERVAL_MS: "500",
      FEISHU_POST_TURN_WATCH_MS: "500",
    },
    homeDir: root,
    cwd: repo,
  });
  assert.deepEqual(config.errors, []);

  const lark = makeFakeLark();
  const capturedTurns = [];
  let reservedRunId = "";
  let finalBundleHash = "";

  const bridge = new FeishuBridge(config, {
    larkClient: lark,
    includeCliTitles: false,
    runAgyTurnImpl: async ({ prompt, conversationId, env, onInit }) => {
      capturedTurns.push({
        prompt,
        conversationId,
        evolveStateDirEnv: env.EVOLVE_STATE_DIR,
        noApplyRecoveryEnv: env.EVOLVE_FEISHU_NO_APPLY_RECOVERY,
        blockApplyEnv: env.EVOLVE_FEISHU_BLOCK_APPLY,
        approvedBundleEnv: env.EVOLVE_FEISHU_APPROVED_BUNDLE,
      });
      const cid = conversationId || "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      onInit?.({ conversationId: cid });

      // Turn 1: Interview prompt (no state.json written yet)
      if (capturedTurns.length === 1) {
        const m = prompt.match(/--run\s+([A-Za-z0-9_.-]+)/);
        assert.ok(m, "Pre-reserved --run ID must be injected into initial prompt");
        reservedRunId = m[1];
        return {
          conversationId: cid,
          status: "SUCCESS",
          response: "1. Confirm mutable file (`src/parser.mjs`)?\n2. Confirm target metric (`ops_sec`)?",
          durationSeconds: 1,
        };
      }

      // Turn 2: Plain-text interview reply -> init + Round 1 + Round 2 + RELEASE_READY!
      if (capturedTurns.length === 2) {
        assert.equal(conversationId, cid, "Interview reply must continue the exact same conversation");
        const baseArt = engineHash("artifact", ["baseline", reservedRunId]);
        const baseSnap = engineHash("snapshot", ["baseline", reservedRunId]);
        const t1 = engineHash("ticket", ["t1"]);
        const c1 = engineHash("artifact", ["c1"]);
        const c1Snap = engineHash("snapshot", ["c1"]);
        const hist = {
          [baseArt]: { artifact: baseArt, snapshot: baseSnap, ticket: null, round: 0, vector: { combined: 500_000, throughput: 500_000 }, scalar: 500_000, units: [], changedBytes: 0, status: "ADMITTED" },
        };

        // Baseline frozen (rev 0)
        writeMockEvolveRun({ evolveStateDir, repo, runId: reservedRunId, phase: "ACTIVE", rev: 0, history: JSON.parse(JSON.stringify(hist)) });
        await new Promise((r) => setTimeout(r, 260));

        // Round 1 closes (rev 2)
        hist[c1] = { artifact: c1, snapshot: c1Snap, ticket: t1, round: 0, vector: { combined: 780_000, throughput: 820_000 }, scalar: 780_000, units: ["src/parser.mjs"], changedBytes: 180, status: "ADMITTED" };
        const tickets = { [t1]: { id: t1, ordinal: 0, round: 0, status: "ADMITTED", hypothesis: "Fast charCode tokenizer", artifact: c1 } };
        const rounds = [{ number: 0, tickets: [t1], best: 780_000, hv: 750_000, material: true, split: false }];
        const { bundleHash } = writeMockEvolveRun({
          evolveStateDir,
          repo,
          runId: reservedRunId,
          phase: "RELEASE_READY",
          reason: "PUBLIC_TARGET",
          rev: 2,
          history: hist,
          tickets,
          rounds,
          finalistArtifact: c1,
          finalistFiles: [{ path: "src/parser.mjs" }],
        });
        finalBundleHash = bundleHash;
        await new Promise((r) => setTimeout(r, 260));

        return {
          conversationId: cid,
          status: "SUCCESS",
          response: "Evolution run reached RELEASE_READY. Review the Best Pick card below.",
          durationSeconds: 3,
        };
      }

      // Turn 3: apply command
      return {
        conversationId: cid,
        status: "SUCCESS",
        response: "Please confirm applying bundle.",
        durationSeconds: 1,
      };
    },
  });

  try {
    // Turn 1: Start evolve in DM
    await bridge.handleIncomingEvent({
      message_id: "m_evo_1",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: "/all-in-1-swarm-evolve Improve parser throughput",
    });
    const run1 = bridge.activeRuns.get("default:oc_dm0001:ou_owner1");
    if (run1?.completionPromise) await run1.completionPromise;

    assert.ok(reservedRunId.startsWith("evo-"));
    assert.equal(capturedTurns[0].evolveStateDirEnv, evolveStateDir);
    // Final card of Turn 1 should be orange ACTION NEEDED (waiting_input) for interview!
    const turn1Final = lark.sent[lark.sent.length - 1];
    assert.equal(turn1Final.card.header.template, "orange");
    assert.match(JSON.stringify(turn1Final.card), /ACTION NEEDED/);

    // Turn 2: Plain-text interview reply
    const sentBeforeTurn2 = lark.sent.length;
    await bridge.handleIncomingEvent({
      message_id: "m_evo_2",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: "1. Yes src/parser.mjs 2. Yes ops_sec",
    });
    const run2 = bridge.activeRuns.get("default:oc_dm0001:ou_owner1");
    if (run2?.completionPromise) await run2.completionPromise;

    const turn2Cards = lark.sent.slice(sentBeforeTurn2).map((s) => s.card);
    const titles = turn2Cards.map((c) => c.header.title.content);
    assert.ok(titles.some((t) => t.includes("Baseline Frozen")), `Expected Baseline Frozen card, got: ${titles}`);
    assert.ok(titles.some((t) => t.includes("Round 1/6")), `Expected Round 1/6 card, got: ${titles}`);
    // Final Summary & Best Pick card MUST be the VERY LAST card (right above mobile keyboard!)
    const lastCard = turn2Cards[turn2Cards.length - 1];
    assert.match(lastCard.header.title.content, /RELEASE READY/);
    const lastCardStr = JSON.stringify(lastCard);
    assert.ok(lastCardStr.includes(finalBundleHash), "Best Pick must show full 64-char content_sha256");
    assert.ok(lastCardStr.includes("src/parser.mjs"), "Best Pick must list changed file path");
    assert.ok(lastCardStr.includes(`/all-in-1-swarm-evolve apply --run ${reservedRunId}`), "Must show explicit apply command");

    // Instant `status` without --run uses active run tracking with ZERO agy spawn!
    const turnsBeforeStatus = capturedTurns.length;
    const cardsBeforeStatus = lark.sent.length;
    await bridge.handleIncomingEvent({
      message_id: "m_evo_3",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: "/all-in-1-swarm-evolve status",
    });
    assert.equal(capturedTurns.length, turnsBeforeStatus, "status must not spawn agy");
    assert.equal(lark.sent.length, cardsBeforeStatus + 1);
    assert.match(lark.sent[lark.sent.length - 1].card.header.title.content, /RELEASE READY/);

    // Cross-scope isolation: group chat cannot access DM's owned runId
    const cardsBeforeGrp = lark.sent.length;
    await bridge.handleIncomingEvent({
      message_id: "m_grp_1",
      chat_id: "oc_grp0001",
      chat_type: "group",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: `@_user_1 /all-in-1-swarm-evolve status --run ${reservedRunId}`,
      mentions: [{ id: "ou_bot999", key: "@_user_1", name: "Bot" }],
    });
    assert.equal(lark.sent.length, cardsBeforeGrp + 1);
    assert.match(lark.sent[lark.sent.length - 1].card.header.title.content, /Run Not Accessible/);

    // Mode mismatch check: optimize resume against evolve run is rejected cleanly
    const cardsBeforeMismatch = lark.sent.length;
    await bridge.handleIncomingEvent({
      message_id: "m_evo_4",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: `/all-in-1-swarm-optimize resume --run ${reservedRunId}`,
    });
    assert.equal(lark.sent.length, cardsBeforeMismatch + 1);
    assert.match(lark.sent[lark.sent.length - 1].card.header.title.content, /Mode Mismatch/);

    // Interrupted apply.json guard blocks silent `resume`!
    mkdirSync(join(computeEvolveProjectDir(evolveStateDir, repo).projectDir, reservedRunId, "transactions"), { recursive: true });
    writeFileSync(
      join(computeEvolveProjectDir(evolveStateDir, repo).projectDir, reservedRunId, "transactions", "apply.json"),
      JSON.stringify({ artifact: "abc" }),
      "utf8"
    );
    const cardsBeforeResumeGuard = lark.sent.length;
    await bridge.handleIncomingEvent({
      message_id: "m_evo_5",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: "/all-in-1-swarm-evolve resume",
    });
    assert.equal(lark.sent.length, cardsBeforeResumeGuard + 1);
    assert.match(lark.sent[lark.sent.length - 1].card.header.title.content, /Interrupted Apply Recovery Required/);

    // `apply` without --run auto-injects --run <reservedRunId> and binds verified bundle digest
    await bridge.handleIncomingEvent({
      message_id: "m_evo_6",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: "/all-in-1-swarm-evolve apply",
    });
    const run3 = bridge.activeRuns.get("default:oc_dm0001:ou_owner1");
    if (run3?.completionPromise) await run3.completionPromise;
    assert.ok(capturedTurns[2].prompt.startsWith(`/all-in-1-swarm-evolve apply --run ${reservedRunId}`));
    assert.ok(capturedTurns[2].prompt.includes(finalBundleHash), "apply prompt must bind verified bundle digest");
    // Engine-level env guards: non-apply turns block apply; apply turn binds exact approved digest!
    assert.equal(capturedTurns[0].noApplyRecoveryEnv, "1");
    assert.equal(capturedTurns[0].blockApplyEnv, "1");
    assert.equal(capturedTurns[2].noApplyRecoveryEnv, "1");
    assert.equal(capturedTurns[2].blockApplyEnv, "0");
    assert.equal(capturedTurns[2].approvedBundleEnv, finalBundleHash);

    // Non-existent `--run typo-999` must NOT say Interview In Progress, mutate StateStore, or spawn agy!
    const turnsBeforeTypo = capturedTurns.length;
    const cardsBeforeTypo = lark.sent.length;
    await bridge.handleIncomingEvent({
      message_id: "m_evo_typo_1",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: "/all-in-1-swarm-evolve status --run typo-999",
    });
    assert.match(lark.sent[lark.sent.length - 1].card.header.title.content, /No Evolution Run Found/);
    await bridge.handleIncomingEvent({
      message_id: "m_evo_typo_2",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: "/all-in-1-swarm-evolve apply --run typo-999",
    });
    assert.match(lark.sent[lark.sent.length - 1].card.header.title.content, /Evolution Run Not Found/);
    assert.equal(capturedTurns.length, turnsBeforeTypo);
    assert.equal(bridge.state.getEvolveRun("typo-999"), null);
    assert.equal(lark.sent.length, cardsBeforeTypo + 2);

    // Restart persistence: StateStore retains activeEvolveRunId & evolveWatermarks
    const reloaded = new StateStore(stateDir);
    assert.equal(reloaded.getScope("default:oc_dm0001:ou_owner1").activeEvolveRunId, reservedRunId);
    const wm = reloaded.getEvolveWatermark("default:oc_dm0001:ou_owner1", reservedRunId);
    assert.equal(wm.baselineNotified, true);
    assert.equal(wm.lastRoundNotified, 1);
    assert.equal(wm.lastPhaseNotified, "RELEASE_READY");
  } finally {
    await bridge.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("FeishuBridge rejects busy `evolve stop` immediately and includes durable stop/resume hints on standalone `/stop`", async () => {
  const root = makeTempDir("evo-stop-");
  const repo = join(root, "repo");
  const stateDir = join(root, "bridge-state");
  const evolveStateDir = join(root, "evolve-state");
  const agyHome = join(root, "agy-home");
  mkdirSync(repo, { recursive: true });
  mkdirSync(agyHome, { recursive: true });

  const config = loadConfig({
    env: {
      FEISHU_ALLOWED_OPEN_IDS: "ou_owner1",
      FEISHU_DEFAULT_CWD: repo,
      FEISHU_STATE_DIR: stateDir,
      EVOLVE_STATE_DIR: evolveStateDir,
      AGY_HOME: agyHome,
      FEISHU_EVOLVE_POLL_MS: "200",
    },
    homeDir: root,
    cwd: repo,
  });

  const lark = makeFakeLark();
  let releaseTurn = null;
  let startedResolve = null;
  const startedPromise = new Promise((r) => {
    startedResolve = r;
  });

  const bridge = new FeishuBridge(config, {
    larkClient: lark,
    includeCliTitles: false,
    runAgyTurnImpl: async ({ prompt, signal, onInit }) => {
      onInit?.({ conversationId: "11111111-2222-3333-4444-555555555555" });
      const m = prompt.match(/--run\s+([A-Za-z0-9_.-]+)/);
      writeMockEvolveRun({ evolveStateDir, repo, runId: m[1], phase: "ACTIVE", rev: 0 });
      startedResolve();
      await new Promise((resolve) => {
        releaseTurn = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return {
        conversationId: "11111111-2222-3333-4444-555555555555",
        status: signal.aborted ? "STOPPED" : "SUCCESS",
        aborted: signal.aborted,
        response: "",
        durationSeconds: 1,
      };
    },
  });

  try {
    const startP = bridge.handleIncomingEvent({
      message_id: "m_stop_1",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: "/all-in-1-swarm-evolve Improve latency",
    });
    await startedPromise;

    // Sending `/all-in-1-swarm-evolve stop` while busy must reply immediately with orange notice!
    const beforeBusyStop = lark.sent.length;
    await bridge.handleIncomingEvent({
      message_id: "m_stop_2",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: "/all-in-1-swarm-evolve stop",
    });
    assert.ok(lark.sent.length > beforeBusyStop);
    const busyNotice = lark.sent[lark.sent.length - 1];
    assert.match(busyNotice.card.header.title.content, /Active Turn Running/);

    // Standalone `/stop` aborts turn and includes copyable durable stop/resume hints!
    const beforeStop = lark.sent.length;
    await bridge.handleIncomingEvent({
      message_id: "m_stop_3",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: "/stop",
    });
    const stopNotice = lark.sent.slice(beforeStop).find((s) => s.card.header.title.content.includes("Stopping Active Turn"));
    assert.ok(stopNotice, "Expected Stopping Active Turn notice");
    const stopBody = JSON.stringify(stopNotice.card);
    assert.match(stopBody, /\/all-in-1-swarm-evolve stop --run evo-/);
    assert.match(stopBody, /\/all-in-1-swarm-evolve resume --run evo-/);

    await startP;
    if (releaseTurn) releaseTurn();
  } finally {
    await bridge.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("EvolveWatcher emits second STOPPED card after STOPPED -> ACTIVE -> STOPPED and summary card hides apply on forged manifest", async () => {
  const root = makeTempDir("evo-stop-resume-");
  const repo = join(root, "repo");
  const evolveStateDir = join(root, "evolve-state");
  mkdirSync(repo, { recursive: true });

  try {
    const runId = "evo-re-stop-1";
    const delivered = [];
    writeMockEvolveRun({ evolveStateDir, repo, runId, phase: "STOPPED", rev: 1 });

    const watcher = new EvolveWatcher({
      evolveStateDir,
      repo,
      runId,
      pollIntervalMs: 50,
      onMilestone: async (m) => {
        delivered.push(`${m.kind}:${m.phase || ""}`);
      },
    });
    await watcher.flush({ ignoreBackoff: true });
    assert.deepEqual(delivered, ["baseline:", "finish:STOPPED"]);

    // Resume to ACTIVE (clears lastPhaseNotified)
    writeMockEvolveRun({ evolveStateDir, repo, runId, phase: "ACTIVE", rev: 2 });
    await watcher.flush({ ignoreBackoff: true });
    assert.equal(watcher.getWatermark().lastPhaseNotified, "");

    // Second STOPPED must emit a second finish:STOPPED card!
    writeMockEvolveRun({ evolveStateDir, repo, runId, phase: "STOPPED", rev: 3 });
    await watcher.flush({ ignoreBackoff: true });
    assert.deepEqual(delivered, ["baseline:", "finish:STOPPED", "finish:STOPPED"]);
    await watcher.stop();

    // Summary card must NOT offer apply when manifestVerified is false
    const forgedSummary = buildEvolveSummaryCardWithMeta({
      runId: "evo-forged",
      mode: "evolve",
      repoLabel: "repo",
      phase: "RELEASE_READY",
      completedRounds: 1,
      maxRounds: 4,
      baseline: { scalar: 500_000, endpointScore: 500_000 },
      best: { scalar: 700_000, endpointScore: 700_000 },
      finalist: {
        artifact: "a".repeat(64),
        scalar: 700_000,
        endpointScore: 700_000,
        bundle: "b".repeat(64),
        manifestVerified: false,
        contentSha256: "",
        files: [],
      },
      usage: {},
      limits: {},
    });
    assert.ok(!JSON.stringify(forgedSummary.card).includes("apply --run evo-forged"));
    assert.match(JSON.stringify(forgedSummary.card), /failed verification/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Armed `/new --cwd` is honored by `/all-in-1-swarm-evolve` and WAITING_VERIFIER re-emits on planEpoch increment", async () => {
  const root = makeTempDir("evo-armed-epoch-");
  const repoA = join(root, "repo-a");
  const repoB = join(root, "repo-b");
  const stateDir = join(root, "bridge-state");
  const evolveStateDir = join(root, "evolve-state");
  const agyHome = join(root, "agy-home");
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  mkdirSync(agyHome, { recursive: true });

  const config = loadConfig({
    env: {
      FEISHU_ALLOWED_OPEN_IDS: "ou_owner1",
      FEISHU_DEFAULT_CWD: repoA,
      FEISHU_ALLOWED_WORKSPACES: root,
      FEISHU_STATE_DIR: stateDir,
      EVOLVE_STATE_DIR: evolveStateDir,
      AGY_HOME: agyHome,
    },
    homeDir: root,
    cwd: repoA,
  });

  const lark = makeFakeLark();
  let launchedCwd = "";
  const bridge = new FeishuBridge(config, {
    larkClient: lark,
    includeCliTitles: false,
    runAgyTurnImpl: async ({ cwd, onInit }) => {
      launchedCwd = cwd;
      onInit?.({ conversationId: "22222222-3333-4444-5555-666666666666" });
      return { conversationId: "22222222-3333-4444-5555-666666666666", status: "SUCCESS", response: "ok", durationSeconds: 1 };
    },
  });

  try {
    // Arm scope with `/new --cwd repoB`
    await bridge.handleIncomingEvent({
      message_id: "m_arm_1",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: `/new --cwd ${repoB}`,
    });
    // Follow up with `/all-in-1-swarm-evolve` -> must launch in repoB!
    await bridge.handleIncomingEvent({
      message_id: "m_arm_2",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: "/all-in-1-swarm-evolve Optimize parser",
    });
    const r = bridge.activeRuns.get("default:oc_dm0001:ou_owner1");
    if (r?.completionPromise) await r.completionPromise;
    assert.equal(launchedCwd, repoB);

    // WAITING_VERIFIER alert must re-emit when planEpoch increments on the same ticket/seat!
    const runId = "evo-epoch-alert";
    const tId = engineHash("ticket", ["t-epoch"]);
    const alerts = [];
    const writeEpochState = (rev, planEpoch) => {
      const { runDir } = writeMockEvolveRun({
        evolveStateDir,
        repo: repoA,
        runId,
        phase: "WAITING_VERIFIER",
        rev,
        tickets: {
          [tId]: { id: tId, ordinal: 0, round: 0, status: "VERIFYING", planEpoch, panel: ["rev-1"], hypothesis: "h" },
        },
      });
      const st = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8"));
      st.activeTicket = tId;
      writeFileSync(join(runDir, "state.json"), canonicalJson(st), "utf8");
    };
    writeEpochState(1, 1);
    const watcher = new EvolveWatcher({
      evolveStateDir,
      repo: repoA,
      runId,
      pollIntervalMs: 50,
      onMilestone: async (m) => {
        if (m.kind === "alert") alerts.push(m.key);
      },
    });
    await watcher.flush({ ignoreBackoff: true });
    assert.equal(alerts.length, 1);
    writeEpochState(2, 2);
    await watcher.flush({ ignoreBackoff: true });
    assert.equal(alerts.length, 2);
    assert.notEqual(alerts[0], alerts[1]);
    await watcher.stop();

    // Blind `apply` before RELEASE_READY card was shown must preview first without spawning agy,
    // and second `apply` must execute with EVOLVE_FEISHU_BLOCK_APPLY=0 + EVOLVE_FEISHU_APPROVED_BUNDLE!
    const blindRunId = "evo-blind-apply";
    const bt1 = engineHash("ticket", ["bt1"]);
    const bc1 = engineHash("artifact", ["bc1"]);
    const bc1Snap = engineHash("snapshot", ["bc1"]);
    const bBaseArt = engineHash("artifact", ["baseline", blindRunId]);
    const bBaseSnap = engineHash("snapshot", ["baseline", blindRunId]);
    const { bundleHash: blindBundle } = writeMockEvolveRun({
      evolveStateDir,
      repo: repoB,
      runId: blindRunId,
      phase: "RELEASE_READY",
      rev: 2,
      history: {
        [bBaseArt]: { artifact: bBaseArt, snapshot: bBaseSnap, ticket: null, round: 0, vector: { combined: 500_000, throughput: 500_000 }, scalar: 500_000, units: [], changedBytes: 0, status: "ADMITTED" },
        [bc1]: { artifact: bc1, snapshot: bc1Snap, ticket: bt1, round: 0, vector: { combined: 800_000, throughput: 800_000 }, scalar: 800_000, units: ["a.mjs"], changedBytes: 42, status: "ADMITTED" },
      },
      tickets: { [bt1]: { id: bt1, ordinal: 0, round: 0, status: "ADMITTED", hypothesis: "faster", artifact: bc1 } },
      rounds: [{ number: 0, tickets: [bt1], best: 800_000, hv: 750_000, material: true, split: false }],
      finalistArtifact: bc1,
    });
    let applyInvocations = 0;
    let lastApplyEnv = null;
    bridge.runAgyTurnImpl = async ({ env, onInit }) => {
      applyInvocations += 1;
      lastApplyEnv = env;
      onInit?.({ conversationId: "33333333-4444-5555-6666-777777777777" });
      return { conversationId: "33333333-4444-5555-6666-777777777777", status: "SUCCESS", response: "applied", durationSeconds: 1 };
    };
    const beforePreview = lark.sent.length;
    await bridge.handleIncomingEvent({
      message_id: "m_blind_1",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: `/all-in-1-swarm-evolve apply --run ${blindRunId}`,
    });
    assert.equal(applyInvocations, 0, "First blind apply must preview Best Pick card without spawning agy");
    assert.equal(lark.sent.length, beforePreview + 1);
    assert.ok(JSON.stringify(lark.sent[lark.sent.length - 1].card).includes(blindBundle));

    await bridge.handleIncomingEvent({
      message_id: "m_blind_2",
      chat_id: "oc_dm0001",
      chat_type: "p2p",
      sender_id: "ou_owner1",
      sender_type: "user",
      message_type: "text",
      content: `/all-in-1-swarm-evolve apply --run ${blindRunId}`,
    });
    const rApply = bridge.activeRuns.get("default:oc_dm0001:ou_owner1");
    if (rApply?.completionPromise) await rApply.completionPromise;
    assert.equal(applyInvocations, 1, "Second apply after preview must execute");
    assert.equal(lastApplyEnv.EVOLVE_FEISHU_BLOCK_APPLY, "0");
    assert.equal(lastApplyEnv.EVOLVE_FEISHU_APPROVED_BUNDLE, blindBundle);

    // StateStore monotonicity + strict <= 500 cap on evolveRuns
    bridge.state.updateEvolveWatermark("default:oc_dm0001:ou_owner1", blindRunId, { lastRev: 9 });
    bridge.state.updateEvolveWatermark("default:oc_dm0001:ou_owner1", blindRunId, { lastRev: 7 });
    assert.equal(
      bridge.state.getEvolveWatermark("default:oc_dm0001:ou_owner1", blindRunId).lastRev,
      9,
      "lastRev must never regress"
    );
    const capStore = new StateStore(join(root, "cap-state"));
    for (let i = 0; i < 505; i += 1) {
      capStore.registerEvolveRun(`evo-cap-${i}`, {
        ownerScopeKey: "default:oc_dm0001:ou_owner1",
        pendingInit: false,
        status: "stopped",
      });
    }
    assert.ok(Object.keys(capStore.data.evolveRuns).length <= 500, "settled evolveRuns must prune to <= 500");
    assert.equal(capStore.hasEvolveRunsOverflowed(), true);

    const activeCapStore = new StateStore(join(root, "active-cap-state"));
    for (let i = 0; i < 500; i += 1) {
      activeCapStore.registerEvolveRun(`evo-act-${i}`, {
        ownerScopeKey: `default:oc_dm${i}:ou_owner1`,
        pendingInit: true,
        status: "active",
      });
    }
    assert.equal(activeCapStore.canAcceptNewEvolveRun("evo-act-500"), false);
  } finally {
    await bridge.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("EvolveWatcher streams pre-init live_progress.json (including child-repo runs) and buildDashboardCard renders structured pipeline steps", async () => {
  const root = makeTempDir("evolve-live-prog-");
  const parentDir = join(root, "Projects");
  const childRepo = join(parentDir, "hdw-v2-baseline");
  const evolveStateDir = join(root, "evolve-state");
  mkdirSync(childRepo, { recursive: true });
  mkdirSync(evolveStateDir, { recursive: true });

  try {
    const runId = "evo-init-live01";
    const childLoc = computeEvolveProjectDir(evolveStateDir, childRepo);
    const runDir = join(childLoc.projectDir, runId);
    mkdirSync(runDir, { recursive: true });

    const contractHash = "c".repeat(64);
    const config = {
      version: 2,
      runId,
      repo: childLoc.realRepo,
      mode: "evolve",
      goal: "Improve novel craft and adaptive interviews",
      contractHash,
      baseline: "b".repeat(64),
      evaluation: {
        tier: "deterministic",
        coords: [{ id: "combined_score", source: "combined", field: "combined_score", low: "0", high: "100", direction: "max" }],
      },
      release: { endpoint: "combined_score" },
      limits: { rounds: 16, attempts: 32, evalCalls: 260, dispatches: 320, money: 60000, activeMs: 4000000000, currency: "USD" },
    };
    writeFileSync(join(runDir, "config.json"), JSON.stringify(config));

    const nowMs = Date.now();
    const liveProgress = {
      version: 1,
      runId,
      mode: "evolve",
      stageGroup: "init",
      phase: "INITIALIZING",
      round: 0,
      maxRounds: 16,
      updatedAtMs: nowMs,
      headline: "Full Public Validation",
      currentStepId: "baseline_validation",
      currentDetail: "1 validation case(s) · qingshen_blind_10ch",
      currentStartedAtMs: nowMs - 75_000,
      steps: [
        { id: "freeze_baseline", label: "Freeze Baseline Snapshot", status: "done", durationMs: 420, detail: "65 files frozen" },
        { id: "baseline_screen", label: "Guard & Anchor Screen", status: "done", durationMs: 185_000, detail: "PASS · 56.33/100" },
        { id: "baseline_validation", label: "Full Public Validation", status: "in_progress", startedAtMs: nowMs - 75_000, detail: "1 validation case(s)" },
        { id: "baseline_ready", label: "Publish Baseline C0", status: "pending", detail: "" },
      ],
      activeProposers: [],
      lastScoreLine: "",
    };
    writeFileSync(join(runDir, "live_progress.json"), JSON.stringify(liveProgress));

    // Notice state.json does NOT exist yet, AND we pass parentDir (not childRepo)!
    const res = readEvolveRunPublic(evolveStateDir, parentDir, runId);
    assert.equal(res.ok, true);
    assert.equal(res.pending, false);
    assert.equal(res.snapshot.phase, "INITIALIZING");
    assert.equal(res.snapshot.repoLabel, "hdw-v2-baseline");
    assert.equal(res.snapshot.liveProgress.steps.length, 4);
    assert.equal(res.snapshot.liveProgress.currentStepId, "baseline_validation");

    // EvolveWatcher must fire onSnapshot for INITIALIZING progress WITHOUT prematurely firing baseline milestone!
    const seenSnaps = [];
    const seenMilestones = [];
    const watcher = new EvolveWatcher({
      evolveStateDir,
      repo: parentDir,
      runId,
      pollIntervalMs: 50,
      onSnapshot: (s) => seenSnaps.push(s),
      onMilestone: (m) => seenMilestones.push(m.kind),
    });
    await watcher.flush({ ignoreBackoff: true });
    assert.equal(seenSnaps.length, 1);
    assert.equal(seenSnaps[0].phase, "INITIALIZING");
    assert.deepEqual(seenMilestones, []);
    await watcher.stop();

    // Render structured Live Dashboard Card and verify pipeline panel content & Card 2.0 byte budget
    const dashCard = buildDashboardCard({
      status: "running",
      title: "Evolve: hdw-v2-baseline · 冲击 90+ 分",
      conversationId: "12345678-1234-1234-1234-1234567890ab",
      cwd: childRepo,
      elapsedSec: 260,
      nowMs,
      evolve: res.snapshot,
    });
    assert.ok(measurePatchEnvelopeBytes(dashCard) <= 24_576);
    assert.ok((dashCard.header?.text_tag_list?.length || 0) <= 3);
    const jsonStr = JSON.stringify(dashCard);
    assert.match(jsonStr, /Evolve Pipeline/);
    assert.match(jsonStr, /Freeze Baseline Snapshot/);
    assert.match(jsonStr, /Guard & Anchor Screen/);
    assert.match(jsonStr, /Full Public Validation/);
    assert.match(jsonStr, /1m 15s/);
    assert.match(jsonStr, /Publish Baseline C0/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("B2 canonical child ownership and sibling collisions protect reads, previews and watermarks",async t=>{
  const root=makeTempDir("owned-runs-"),repo=join(root,"Projects"),evolveStateDir=join(root,"state");
  const child=join(repo,"a"), sibling=join(repo,"b"), runId="same";
  for(const dir of [child,sibling]) mkdirSync(dir,{recursive:true});
  const config=loadConfig({env:{FEISHU_ALLOWED_OPEN_IDS:"ou_owner1",FEISHU_DEFAULT_CWD:repo,
    FEISHU_STATE_DIR:join(root,"bridge"),EVOLVE_STATE_DIR:evolveStateDir,AGY_HOME:root},homeDir:root,cwd:repo});
  const lark=makeFakeLark();
  let spawned=0;
  const bridge=new FeishuBridge(config,{larkClient:lark,runAgyTurnImpl:async()=>{spawned++;}});
  t.after(async()=>{await bridge.stop();rmSync(root,{recursive:true,force:true});});
  const owner="default:oc_chat_a:ou_owner1", other="default:oc_chat_b:ou_owner1";
  writeMockEvolveRun({evolveStateDir,repo:child,runId,goal:"SECRET_SENTINEL"});
  bridge.state.registerEvolveRun(runId,{repo:child,ownerScopeKey:owner,mode:"evolve",status:"active"});
  bridge.state.updateEvolveWatermark(owner,runId,{lastRev:20,lastVerifiedPreviewBundle:"owner-only"},child);
  const send=async action=>{
    await bridge.handleIncomingEvent({chat_id:"oc_chat_b",chat_type:"p2p",message_id:"m"+lark.sent.length,
      sender_id:"ou_owner1",sender_type:"user",message_type:"text",content:"/evolve "+action+" --run same"});
    return JSON.stringify(lark.sent.at(-1)?.card);
  };
  for(const action of ["status","log","report","why","budget","apply","stop","resume"]) {
    assert.match(await send(action),/Run Not Accessible/);
  }
  writeMockEvolveRun({evolveStateDir,repo:sibling,runId});
  assert.equal(readEvolveRunPublic(evolveStateDir,repo,runId).integrityError,"AMBIGUOUS_REPOSITORY");
  assert.match(await send("status"),/Multiple repositories/);
  assert.equal(spawned,0);
  assert.doesNotMatch(JSON.stringify(lark.sent),/SECRET_SENTINEL/);
  assert.equal(bridge.state.getEvolveMinRev(other,runId,sibling),-1);
  assert.equal(bridge.state.getEvolveMinRev(owner,runId,child),20);
});

test("B3 group dashboard and final output disclose no agent or repository strings",async()=>{
  const {groupSnapshot,buildFinalCardWithMeta}=await import("../lib/cards.mjs");
  const marker="PRIVATE_REPO/secret-file.js";
  const data={group:true,title:marker,goal:{title:marker},cwd:marker,permissionPrompt:marker,
    members:{a:{name:marker}},latestEntry:{text:marker},activity:{title:marker},note:marker,
    response:marker.repeat(3000),error:marker,usage:{summary:marker}};
  const snap={mode:"evolve",goal:marker,repoLabel:marker,rounds:[],finalist:{files:[marker],hypothesis:marker}};
  const dashboard=buildDashboardCard({...data,evolve:snap});
  const final=buildFinalCardWithMeta(data);
  assert.equal(final.responseTruncated,false);
  assert.doesNotMatch(JSON.stringify([dashboard,final,groupSnapshot(snap)]),/PRIVATE_REPO|secret-file/);
  assert.deepEqual(groupSnapshot(snap,true).finalist.files,[marker]);
});

test("M11–13 endpoint units, canonical duplicate owner, parallel veto seats and command pickers",async t=>{
  const {evolutionDetail}=await import("../lib/cards.mjs");
  const {buildCandidateTags,verifierAlerts}=await import("../lib/evolve-watcher.mjs");
  const tickets={late:{artifact:"x",ordinal:0},first:{artifact:"x",ordinal:1}};
  assert.equal(buildCandidateTags({},tickets,{x:{ticket:"first"}}).get("x"),"C2");
  const coord={direction:"min",low:"0",high:"1000"};
  const snap={metric:"latency",endpoint:"latency",combinedId:"other",scoreCoord:coord,endpointCoord:coord,
    mode:"evolve",runId:"foo",phase:"WAITING_VERIFIER",missingEvidence:0,
    baseline:{scalar:1000,endpointScore:600000},best:{tag:"C2",scalar:2000,endpointScore:700000},
    usage:{money:3},limits:{money:10,currency:"CNY"},rounds:[{number:1,best:700000,prevBest:600000}]};
  assert.match(evolutionDetail(snap,"why"),/seat 0/);
  snap.projection={reserved:{},byProvider:{worker:{money:3,dispatches:2}}};
  assert.match(evolutionDetail(snap,"budget"),/worker · 3 CNY · 2 dispatches/);
  assert.match(evolutionDetail(snap,"report"),/latency 300.00/);
  const round=JSON.stringify(buildEvolveRoundCard(snap));
  for(const value of ["400.00","300.00","-100.00"]) assert.ok(round.includes(value),round);
  for(const action of ["log","why","budget","report"])
    assert.ok(JSON.stringify(buildEvolveRunPickerCard([snap],{action})).includes(action+" --run foo"));
  const root=makeTempDir("parallel-vote-");
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const repo=join(root,"repo"),evolveStateDir=join(root,"state"),runId="parallel";
  mkdirSync(repo);
  const make=id=>({id,status:"VERIFYING",planEpoch:1,panel:["a","b"],bundle:"b",blindPanel:true});
  writeMockEvolveRun({repo,evolveStateDir,runId,tickets:{a:make("a"),b:make("b")},
    ledger:[{ticket:"a",bundle:"b",planEpoch:1,seat:0,verdict:"VETO"}]});
  const file=join(computeEvolveProjectDir(evolveStateDir,repo).projectDir,runId,"state.json");
  const state=JSON.parse(readFileSync(file));
  state.activeTickets=["a","b"];
  writeFileSync(file,JSON.stringify(state));
  const live=readEvolveRunPublic(evolveStateDir,repo,runId).snapshot;
  const alerts=verifierAlerts(live);
  assert.deepEqual(alerts.map(a=>a.seat),[1,0]);
  assert.match(evolutionDetail(live,"why"),/a seat 1 veto recorded.*b seat 0/);
  assert.notEqual(alerts[0].key,alerts[1].key);
});

test("B3 group turn suppresses sensitive agent output including overflow",async t=>{
  const root=makeTempDir("group-turn-"), repo=join(root,"SECRET_REPOSITORY");
  mkdirSync(repo);
  const config=loadConfig({env:{FEISHU_ALLOWED_OPEN_IDS:"ou_owner1",FEISHU_ALLOW_GROUPS:"true",
    FEISHU_ALLOWED_CHAT_IDS:"oc_grp0001",FEISHU_BOT_OPEN_ID:"ou_bot999",FEISHU_DEFAULT_CWD:repo,
    FEISHU_STATE_DIR:join(root,"state"),AGY_HOME:root},homeDir:root,cwd:repo});
  const lark=makeFakeLark(), secret=join(repo,"secret-file.js");
  let turns=0;
  const bridge=new FeishuBridge(config,{larkClient:lark,includeCliTitles:false,
    runAgyTurnImpl:async({onInit})=>{
      turns++;
      const conversationId="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      onInit?.({conversationId});
      return {conversationId,status:"SUCCESS",response:secret.repeat(2000),durationSeconds:1};
    }});
  t.after(async()=>{await bridge.stop();rmSync(root,{recursive:true,force:true});});
  await bridge.handleIncomingEvent({message_id:"m_grp_new",chat_id:"oc_grp0001",chat_type:"group",
    sender_id:"ou_owner1",sender_type:"user",message_type:"text",content:"@_user_1 /new Fix "+secret,
    mentions:[{id:"ou_bot999",key:"@_user_1",name:"Bot"}]});
  await Promise.all([...bridge.activeRuns.values()].map(run=>run.completionPromise));
  assert.equal(turns,1);
  assert.match(JSON.stringify(lark.sent),/Review the full response locally/);
  assert.equal(lark.markdowns.length,0);
  assert.doesNotMatch(JSON.stringify(lark),/SECRET_REPOSITORY|secret-file/);
});

test("M10 M11 M13 distinguish unavailable data, zero, unsigned runs and log tail selection",async t=>{
  const {evolutionDetail,buildFinalCardWithMeta}=await import("../lib/cards.mjs");
  const root=makeTempDir("legacy-ux-"),repo=join(root,"repo"),evolveStateDir=join(root,"state"),runId="unsigned";
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(repo);
  writeMockEvolveRun({repo,evolveStateDir,runId,baselineScalar:600000});
  const dir=join(computeEvolveProjectDir(evolveStateDir,repo).projectDir,runId);
  function revise(name,update) {
    const file=join(dir,name+".json"), value=JSON.parse(readFileSync(file));
    update(value);
    writeFileSync(file,canonicalJson(value));
  }
  revise("config",config=>{
    config.version=3;
    config.evaluation.coords[1].direction="min";
  });
  revise("state",state=>{
    state.version=3;
    state.usage.money=0;
    delete state.usage.activeMs;
  });
  const snap=readEvolveRunPublic(evolveStateDir,repo,runId).snapshot;
  assert.ok(snap.inspectOnly);
  assert.equal(snap.best.scalar,null);
  assert.equal(snap.best.endpointScore,null);
  const report=evolutionDetail(snap,"report");
  assert.match(report,/Inspect-only.*throughput unavailable/is);
  const budget=evolutionDetail(snap,"budget");
  assert.match(budget,/money  +0 used \+ unavailable reserved/);
  assert.match(budget,/activeMs  +unavailable used/);
  assert.match(evolutionDetail(snap,"log"),/log unavailable/);
  const picker=JSON.stringify(buildEvolveRunPickerCard([snap],{action:"log",tail:17}));
  assert.match(picker,/log --run unsigned --tail 17/);
  for(const card of [picker,JSON.stringify(buildEvolveStartCard(snap)),JSON.stringify(buildEvolveRoundCard(snap)),
      JSON.stringify(buildEvolveSummaryCardWithMeta(snap).card)]) {
    assert.match(card,/unavailable/);
    assert.doesNotMatch(card,/1000\.00|NaN/);
  }
  const waiting=JSON.stringify(buildFinalCardWithMeta({group:true,status:"waiting_input",response:"secret-file.js"}));
  assert.match(waiting,/direct message/);
  assert.doesNotMatch(waiting,/secret-file|Reply in plain text/);
});

test("Group interviews require a direct message before creating a run",async t=>{
  const root=makeTempDir("private-interview-");
  const config=loadConfig({env:{FEISHU_ALLOWED_OPEN_IDS:"ou_owner1",FEISHU_ALLOW_GROUPS:"true",
    FEISHU_ALLOWED_CHAT_IDS:"oc_grp0001",FEISHU_BOT_OPEN_ID:"ou_bot999",FEISHU_DEFAULT_CWD:root,
    FEISHU_STATE_DIR:join(root,"state"),AGY_HOME:root},homeDir:root,cwd:root});
  const lark=makeFakeLark();
  let turns=0;
  const bridge=new FeishuBridge(config,{larkClient:lark,runAgyTurnImpl:async()=>{turns++;}});
  t.after(async()=>{await bridge.stop();rmSync(root,{recursive:true,force:true});});
  for(const command of ["evolve","optimize"]) {
    await bridge.handleIncomingEvent({message_id:"m_"+command,chat_id:"oc_grp0001",chat_type:"group",
      sender_id:"ou_owner1",sender_type:"user",message_type:"text",content:"@_user_1 /"+command+" improve secret-file.js",
      mentions:[{id:"ou_bot999",key:"@_user_1",name:"Bot"}]});
    assert.match(JSON.stringify(lark.sent.at(-1)),/direct message/);
  }
  assert.equal(turns,0);
  assert.doesNotMatch(JSON.stringify(lark),/secret-file/);
});

test("inspection replies use the resolved run and mode even across aliases",async t=>{
  const root=makeTempDir("resolved-mode-"), repo=join(root,"repo"), evolveStateDir=join(root,"runs");
  mkdirSync(repo);
  const config=loadConfig({env:{FEISHU_ALLOWED_OPEN_IDS:"ou_owner1",FEISHU_DEFAULT_CWD:repo,
    FEISHU_STATE_DIR:join(root,"bridge"),EVOLVE_STATE_DIR:evolveStateDir,AGY_HOME:root},homeDir:root,cwd:repo});
  const lark=makeFakeLark();
  const bridge=new FeishuBridge(config,{larkClient:lark,runAgyTurnImpl:async()=>assert.fail("inspection dispatched work")});
  t.after(async()=>{await bridge.stop();rmSync(root,{recursive:true,force:true});});
  const runId="optim-demo";
  writeMockEvolveRun({evolveStateDir,repo,runId,mode:"optimize"});
  bridge.state.registerEvolveRun(runId,{repo,ownerScopeKey:"default:oc_chat_a:ou_owner1",mode:"optimize",status:"active"});
  for(const action of ["budget","log","why","report"]) {
    await bridge.handleIncomingEvent({chat_id:"oc_chat_a",chat_type:"p2p",message_id:"m_"+action,
      sender_id:"ou_owner1",sender_type:"user",message_type:"text",content:"/evolve "+action+" --run "+runId});
    const title=lark.sent.at(-1).card.header.title.content;
    assert.match(title,new RegExp("all-in-1-swarm-optimize "+action+".*optim-demo"));
  }
});

test("minimized metrics use physical direction and exclude an ineligible initial best",t=>{
  const root=makeTempDir("min-baseline-"),repo=join(root,"repo"),evolveStateDir=join(root,"state"),runId="min";
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(repo);
  writeMockEvolveRun({repo,evolveStateDir,runId,baselineScalar:600000,
    rounds:[{number:0,tickets:[],best:830000,incumbent:"first"}]});
  const dir=join(computeEvolveProjectDir(evolveStateDir,repo).projectDir,runId);
  for(const name of ["config","state"]) {
    const file=join(dir,name+".json"), value=JSON.parse(readFileSync(file));
    value.version=3;
    if(name==="config") {
      value.evaluation.coords[1].direction="min";
      value.release.floors.throughput=700000;
    }
    writeFileSync(file,canonicalJson(value));
  }
  const snap=readEvolveRunPublic(evolveStateDir,repo,runId).snapshot;
  assert.equal(snap.rounds[0].prevBest,null);
  assert.equal(snap.rounds[0].deltaFromPrev,null);
  assert.match(JSON.stringify(buildEvolveRoundCard(snap)),/unavailable/);
  snap.rounds[0].prevBest=600000;
  assert.match(JSON.stringify(buildEvolveRoundCard(snap)),/▼ -230.00/);
  snap.rounds[0].prevBest=930000;
  assert.match(JSON.stringify(buildEvolveRoundCard(snap)),/▲ \+100.00/);
});

test("Evolve and Optimize Rolecast recalls preserve run reservation while management commands skip reserving a run",async t=>{
  const root=makeTempDir("evolve-rolecast-"),repo=join(root,"repo"),evolveStateDir=join(root,"runs");
  mkdirSync(repo);
  const config=loadConfig({env:{FEISHU_ALLOWED_OPEN_IDS:"ou_owner1",FEISHU_DEFAULT_CWD:repo,
    FEISHU_STATE_DIR:join(root,"bridge"),EVOLVE_STATE_DIR:evolveStateDir,AGY_HOME:root},homeDir:root,cwd:repo});
  const lark=makeFakeLark();
  const captured=[];
  const bridge=new FeishuBridge(config,{
    larkClient:lark,
    runAgyTurnImpl:async({prompt,onInit})=>{
      captured.push(prompt);
      const cid=`00000000-0000-4000-8000-00000000000${captured.length}`;
      onInit?.({conversationId:cid});
      return {conversationId:cid,status:"SUCCESS",response:"ok",durationSeconds:1};
    },
  });
  t.after(async()=>{await bridge.stop();rmSync(root,{recursive:true,force:true});});

  // 1. Management commands (`:list-rolecast`, `:edit-rolecast`, `:rolecasts`) must NOT reserve an evolve run.
  for (const [idx, cmdText] of [
    [1, "/all-in-1-swarm:optimize:rolecasts"],
    [2, "/all-in-1-swarm:evolve:list-rolecast"],
    [3, "/all-in-1-swarm:evolve:edit-rolecast 2 bump slots to 3"],
  ]) {
    await bridge.handleIncomingEvent({
      message_id:`m_rc_mgmt_${idx}`,chat_id:"oc_dm_rc",chat_type:"p2p",sender_id:"ou_owner1",
      sender_type:"user",message_type:"text",content:cmdText,
    });
    const r=bridge.activeRuns.get("default:oc_dm_rc:ou_owner1");
    if(r?.completionPromise) await r.completionPromise;
    assert.equal(captured.length,idx);
    assert.equal(captured[idx-1],cmdText);
    assert.equal(Object.keys(bridge.state.data.evolveRuns).length,0);
  }

  // 2. Execution recall `/all-in-1-swarm:evolve:2 Raise rubric accuracy` MUST reserve a run ID and forward `--rolecast 2`.
  await bridge.handleIncomingEvent({
    message_id:"m_rc_run",chat_id:"oc_dm_rc",chat_type:"p2p",sender_id:"ou_owner1",
    sender_type:"user",message_type:"text",content:"/all-in-1-swarm:evolve:2 Raise rubric accuracy",
  });
  const execRun=bridge.activeRuns.get("default:oc_dm_rc:ou_owner1");
  if(execRun?.completionPromise) await execRun.completionPromise;
  assert.equal(captured.length,4);
  assert.match(captured[3],/^\/all-in-1-swarm-evolve --rolecast 2 Raise rubric accuracy\b/);
  assert.match(captured[3],/all-in-1-swarm rolecast get 2 --scope evolve --json/);
  assert.match(captured[3],/--run evo-/);
  assert.equal(Object.keys(bridge.state.data.evolveRuns).length,1);
});
