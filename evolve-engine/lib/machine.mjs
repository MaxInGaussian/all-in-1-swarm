import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  EngineError, SCALE, canonical, compare, fromQ, hash, isHash, isId, isNatural, isRecord, parseJSON, record,
  requireThat, sorted, weightedDraw,
} from "./canonical.mjs";
import {
  BUDGET_KEYS, ambiguity, budgetAdd, budgetSub, combinedId, crystallize, fits, fullCalls, product,
  readiness, validateInputs, zeroBudget,
} from "./contract.mjs";
import {
  artifactHash, capture, entriesByPath, materialize, outsideRepo,
} from "./snapshot.mjs";
import { inspectChanges, mergeFile, optionalFiles, unitContents } from "./scope.mjs";
import { fingerprints, preNovelty, smallEdit } from "./novelty.mjs";
import {
  admit, admissionRoute, classifyAdmissionRoute, distill, eligiblePairs, emptyArchive, endpointIncumbent,
  envelope, finalist, parentProbabilities, paretoTarget, progress, rebuild, scratchpad,
} from "./archive.mjs";
import { assignCredit, chooseOperators, reward } from "./bandit.mjs";
import {
  evaluateBaseline, evaluateCandidate, evaluateRelease, evaluationContext, validateRunners,
  verifyBundleSnapshot, verifyEvaluation,
} from "./evaluate.mjs";
import {
  authenticateDispatch, currentVotes, expectedSeat, panelBudget, researchCard, reviewBrief, selectPanel,
  splitRound, validateVote, verifierOperation,
} from "./verify.mjs";
import { Store, Transaction, atomicWrite, recoverApply, withLock, writeJSON } from "./store.mjs";

const finished = new Set(["RELEASE_READY", "NO_RELEASE", "NO_FINALIST", "APPLIED"]);
const terminalTicket = new Set(["ADMITTED", "REJECTED", "INCOMPLETE", "CANCELLED"]);
const exists = file => fs.existsSync(file);
const read = file => parseJSON(fs.readFileSync(file));
const mkdir = directory => fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const requestId = input => {
  requireThat(isRecord(input) && isId(input.requestId) && input.requestId.length <= 200, "INVALID_REQUEST_ID");
  return input.requestId;
};

export const defaultStateRoot = () => {
  const envDir = (process.env.EVOLVE_STATE_DIR || "").trim();
  if (envDir) {
    const expanded = envDir === "~" ? os.homedir() : envDir.startsWith("~/") ? path.join(os.homedir(), envDir.slice(2)) : envDir;
    return path.resolve(expanded);
  }
  return path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "all-in-1-swarm-evolve");
};

function locate(repo, stateDir) {
  const directory = fs.realpathSync(repo);
  requireThat(fs.statSync(directory).isDirectory(), "INVALID_REPOSITORY");
  const root = outsideRepo(directory, stateDir ?? defaultStateRoot());
  const workerRoot = outsideRepo(directory, root + ".workspaces");
  const project = path.join(root, hash("repo", directory));
  requireThat(outsideRepo(directory, project) === project && path.relative(root, workerRoot) !== "",
    "UNSAFE_STATE_DIRECTORY");
  return { repo: directory, root, project };
}

function runStore(project, run) {
  requireThat(isId(run) && run.length <= 128 && !run.includes(":"), "INVALID_RUN_ID");
  const directory = path.join(project, run);
  requireThat(!exists(directory) || fs.realpathSync(directory) === directory, "UNSAFE_STATE_DIRECTORY", undefined, 3);
  return new Store(directory);
}

export function openRun({ repo = process.cwd(), stateDir, run } = {}) {
  const location = locate(repo, stateDir);
  if (run !== undefined) {
    const store = runStore(location.project, run);
    requireThat(exists(store.file("state.json")), "RUN_NOT_FOUND", run, 3);
    requireThat(store.config().repo === location.repo, "REPOSITORY_MISMATCH", undefined, 3);
    return store;
  }
  const available = exists(location.project) ? sorted(fs.readdirSync(location.project))
    .filter(id => isId(id) && !id.includes(":") && exists(path.join(location.project, id, "state.json"))) : [];
  const matching = available.map(id => runStore(location.project, id)).filter(store => store.config().repo === location.repo);
  const active = matching.filter(store => !finished.has(store.state().phase));
  if (active.length === 1) return active[0];
  if (!active.length && matching.length === 1) return matching[0];
  const ids = matching.map(store => path.basename(store.directory));
  requireThat(!ids.length, "AMBIGUOUS_RUN", "Specify a run ID", 3, { runs: ids });
  throw new EngineError("RUN_NOT_FOUND", undefined, 3);
}

function candidateRecord(artifact, snapshot, ticket = null, units = [], changedBytes = 0) {
  return { artifact, snapshot, ticket: ticket?.id ?? null, parents: ticket?.parents ?? [],
    ancestor: ticket?.ancestor ?? null, repairOf: ticket?.repairOf ?? null, round: ticket?.round ?? 0,
    island: ticket?.island ?? 0, bundle: null, eval: null, anchor: {}, vector: {}, scalar: null,
    units, changedBytes, status: "PENDING" };
}

function initialState(config, ready, baseline) {
  return { version: config.version, config: config.contractHash, rev: 0, phase: "ACTIVE", reason: null,
    round: 0, nextAttempt: 0, readyEpoch: ready.epoch, readiness: [ready], activeTicket: null,
    tickets: record(), history: record([[baseline.artifact, baseline]]), archive: emptyArchive(baseline.artifact, config),
    dispatches: [], ledger: [], replays: [], lessons: [], rounds: [], usage: zeroBudget(),
    reserved: { ...config.limits.hiddenReserve }, lastCheckpoint: { round: 0, best: 0, hv: 0 },
    splitStreak: 0, repairUsed: [], finalist: null, hiddenReceipt: null, applied: null, requests: record(),
    clock: { activeMs: 0, activeSinceUtcMs: null, observedUtcMs: 0 } };
}

export function init(options, input) {
  const id = requestId(input);
  requireThat(options?.repo && isRecord(input.config), "INVALID_INIT");
  const gate = ambiguity(input.config.interview);
  requireThat(gate.passed, "INTERVIEW_REQUIRED", "Resolve the crystallization checklist", 2, gate);
  const location = locate(options.repo, options.stateDir);
  const digest = hash("request", ["init", input]);
  const requested = options.run ?? input.config.runId;
  if (requested !== undefined) runStore(location.project, requested);
  const index = path.join(location.project, `.init-${hash("init-request", id)}.json`);
  return withLock(path.join(location.project, "init.lock"), () => {
    let bootstrap = exists(index) ? read(index) : null;
    requireThat(!bootstrap || bootstrap.input === digest && (!requested || bootstrap.run === requested), "CONFLICT", undefined, 3);
    if (!bootstrap) {
      const run = requested ?? randomBytes(16).toString("hex");
      bootstrap = { run, input: digest, seed: input.config.seed ?? randomBytes(32).toString("hex") };
    }
    const store = runStore(location.project, bootstrap.run);
    if (exists(store.file("state.json"))) {
      const cached = store.state().requests[id];
      requireThat(cached?.inputHash === digest, "CONFLICT", "Run ID already exists", 3);
      return store.json(cached.resultHash);
    }
    const ready = readiness(input.preflight, 1);
    const privateInputs = input.config.inputs ?? input.inputs;
    const optional = optionalFiles(input.config.scope);
    const frozen = capture(location.repo, input.config.inventory, { optional });
    const config = crystallize({ ...input.config, seed: bootstrap.seed }, {
      repo: location.repo, baseline: frozen.hash, ready, runId: bootstrap.run,
    });
    validateInputs(config, privateInputs);
    validateRunners(location.repo, config, privateInputs);
    unitContents(config.scope, frozen.entries, digest => frozen.blobs.get(digest), { baseline: true });
    if (exists(store.file("config.json"))) {
      requireThat(exists(index) && store.config().contractHash === config.contractHash &&
        canonical(store.inputs()) === canonical(privateInputs), "INIT_BASELINE_DRIFT", undefined, 3);
    } else {
      writeJSON(index, bootstrap);
      writeJSON(store.file("private", "inputs.json"), privateInputs);
      writeJSON(store.file("config.json"), config);
    }
    store.putSnapshot(frozen.entries, frozen.blobs);
    const baselineDir = store.file("baseline");
    if (!exists(baselineDir)) {
      const temporary = fs.mkdtempSync(store.file(".baseline-"));
      try {
        materialize(temporary, frozen.entries, digest => store.blob(digest));
        fs.renameSync(temporary, baselineDir);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    }
    const baseline = candidateRecord(artifactHash(config.baseline, config.baseline), config.baseline);
    const state = initialState(config, ready, baseline);
    const tx = new Transaction(store, state, id, digest);
    const evaluation = evaluateBaseline(evaluationContext(store, config, privateInputs, tx), baseline);
    requireThat(evaluation.decision === "PASS" && evaluation.correct, evaluation.decision,
      "Baseline did not produce complete, passing public evidence", 4);
    saveEvaluation(store, baseline, evaluation);
    baseline.status = "ADMITTED";
    rebuild(state.archive, state.history, config);
    state.lastCheckpoint = { round: 0, ...progress(state.archive, state.history, config) };
    const response = { run: config.runId, baseline: config.baseline, contract: config.contractHash, phase: state.phase };
    state.requests[id] = { inputHash: digest, resultHash: store.putJSON(response) };
    writeJSON(store.file("state.json"), state);
    tx.clean();
    return response;
  });
}

const latest = state => state.readiness.at(-1);
const ticketArm = (state, ticket) => {
  const dispatch = state.dispatches.find(item => item.ticket === ticket.id && item.arm === ticket.arm);
  return state.readiness.find(item => item.epoch === dispatch.epoch).arms.find(item => item.id === dispatch.arm);
};
const reviewers = (state, ticket) => {
  const available = state.readiness.find(item => item.epoch === ticket.planEpoch)?.reviewers ?? [];
  return ticket.panel.map(id => available.find(item => item.principal === id));
};
const available = (config, state) => record(BUDGET_KEYS.map(key =>
  [key, Math.max(0, config.limits[key] - state.usage[key] - state.reserved[key])]));
const armNeed = arm => ({ dispatches: 1, money: arm.maxMoney, activeMs: arm.maxMs });
const addNeeds = needs => needs.reduce(budgetAdd, zeroBudget());
const calls = (number, runner) => ({ evalCalls: number, activeMs: product(number, runner.timeoutMs) });
const publicNeed = config => calls(4 + fullCalls(config.evaluation), config.evaluation.runner);
const hiddenContext = (config, state) => ({
  evalCalls: config.limits.hiddenReserve.evalCalls, dispatches: config.limits.hiddenReserve.dispatches,
  money: config.limits.hiddenReserve.money, activeMs: config.limits.hiddenReserve.activeMs,
});
const track = (state, ticket, amount) => {
  state.reserved = budgetAdd(state.reserved, amount);
  ticket.reservation = budgetAdd(ticket.reservation, amount);
};
function release(tx, ticket, amount = ticket.reservation) {
  tx.release(amount);
  ticket.reservation = budgetSub(ticket.reservation, amount);
}
const historySorted = state => Object.values(state.history).sort((a, b) => compare(a.artifact, b.artifact));
const roundTickets = state => Object.values(state.tickets).filter(ticket => ticket.round === state.round)
  .sort((a, b) => a.ordinal - b.ordinal);
const baselineOf = state => state.history[state.archive.baseline];
const primaryOf = (state, ticket) => ticket.parents.map(id => state.history[id])
  .sort((a, b) => b.scalar - a.scalar || compare(a.artifact, b.artifact))[0];

function hardStop(config, state) {
  if (state.usage.activeMs >= config.limits.activeMs) return "WALL_LIMIT";
  if (config.limits.money > 0 && state.usage.money >= config.limits.money) return "MONEY_LIMIT";
  return null;
}

function stopReason(config, state) {
  const hard = hardStop(config, state);
  if (hard) return hard;
  if (state.splitStreak >= 2) return "SPLIT_GENERATIONS";
  const { best } = progress(state.archive, state.history, config);
  if (config.release.publicTarget !== null && best >= config.release.publicTarget &&
      state.archive.admitted.length > 1) return "PUBLIC_TARGET";
  if (state.nextAttempt >= config.limits.attempts) return "ATTEMPT_LIMIT";
  if (state.rounds.length >= config.limits.rounds) return "ROUND_LIMIT";
  const remaining = available(config, state);
  if (remaining.evalCalls < publicNeed(config).evalCalls) return "EVALUATOR_LIMIT";
  if (remaining.dispatches < 1) return "DISPATCH_LIMIT";
  if (state.rounds.length >= config.profile.minRounds &&
      state.rounds.length - state.lastCheckpoint.round >= config.profile.patience) return "STAGNATION";
  return null;
}

function unitMap(store, config, snapshot) {
  return unitContents(config.scope, store.snapshot(snapshot), id => store.blob(id));
}

function unionSnapshot(store, config, pair) {
  const [left, right] = pair.parentSnapshots;
  const basis = entriesByPath(store.snapshot(pair.ancestorSnapshot));
  const versions = [left, right].map(snapshot => entriesByPath(store.snapshot(snapshot)));
  const entries = new Map(basis);
  for (const file of sorted(new Set(config.scope.filter(x => pair.units.flat().includes(x.id)).map(x => x.path)))) {
    const old = basis.get(file);
    const next = versions.map(version => version.get(file));
    const units = config.scope.filter(x => x.path === file);
    const sides = pair.units.map(ids => ids.some(id => units.some(unit => unit.id === id)));
    if (sides.every(Boolean)) {
      const data = mergeFile(units, store.blob(old[3]), store.blob(next[0][3]), store.blob(next[1][3]), ...pair.units);
      entries.set(file, [file, old[1], data.length, store.put(data)]);
    } else {
      const row = next[sides.indexOf(true)];
      if (row) entries.set(file, row);
      else entries.delete(file);
    }
  }
  return store.putSnapshot([...entries.values()].sort(([a], [b]) => compare(a, b)));
}

function pairFacts(store, config, state, ancestor, parents) {
  const basis = unitMap(store, config, state.history[ancestor].snapshot);
  return parents.map(id => {
    const branch = unitMap(store, config, state.history[id].snapshot);
    return [...basis].filter(([key, bytes]) => !bytes.equals(branch.get(key))).map(([key]) => key);
  });
}

function startingPoint(store, config, state, ticket) {
  if (!ticket.ancestor) return { snapshot: primaryOf(state, ticket).snapshot, permitted: null };
  const units = pairFacts(store, config, state, ticket.ancestor, ticket.parents);
  const snapshot = unionSnapshot(store, config, { units, ancestorSnapshot: state.history[ticket.ancestor].snapshot,
    parentSnapshots: ticket.parents.map(id => state.history[id].snapshot) });
  return { snapshot, permitted: sorted(new Set(units.flat())) };
}

function bestPair(store, config, state) {
  const pairs = eligiblePairs(state.archive, state.history, config,
    (a, b) => pairFacts(store, config, state, a.artifact, [b.artifact])[0]);
  for (const { parents, ancestor, units } of pairs) {
    try {
      const snapshot = unionSnapshot(store, config, { units, ancestorSnapshot: state.history[ancestor].snapshot,
        parentSnapshots: parents.map(id => state.history[id].snapshot) });
      const newModes = store.inputs().newModes;
      inspectChanges(config.scope, store.snapshot(config.baseline), store.snapshot(snapshot), id => store.blob(id),
        { newModes, patch: false });
      return { parents, ancestor };
    } catch (error) {
      if (!(error instanceof EngineError) || error.exit === 3) throw error;
    }
  }
  return null;
}

function fundedPlan(config, state, author, room, initial = zeroBudget()) {
  const timeout = config.evaluation.verifierRunner.timeoutMs;
  if (!fits(initial, room)) return null;
  const possible = selectPanel(latest(state).reviewers, author);
  if (!possible.panel.length) return { ...possible, need: initial };
  const allowed = selectPanel(latest(state).reviewers, author,
    panel => fits(budgetAdd(initial, panelBudget(panel, timeout)), room));
  return allowed.panel.length ? { ...allowed, need: budgetAdd(initial, panelBudget(allowed.panel, timeout)) } : null;
}

function dispatch(state, ticket, arm) {
  const item = { id: hash("dispatch", [ticket.id, arm.id]), ticket: ticket.id, ordinal: ticket.ordinal,
    arm: arm.id, epoch: state.readyEpoch, status: "pending", reward: null, ms: 0, money: 0, card: null };
  state.dispatches.push(item);
  return item;
}

function nonmaterialRoundStreak(state) {
  let streak = 0;
  for (let i = state.rounds.length - 1; i >= 0; i--) {
    const round = state.rounds[i];
    // Any material round (including a material repair-only round) resets the streak.
    if (round.material) break;
    // Non-material repair-only rounds do not inflate the streak.
    const hasNonRepair = (round.tickets ?? []).some(id => !state.tickets[id]?.repairOf);
    if (!hasNonRepair) continue;
    streak++;
  }
  return streak;
}

function compactPublicEvidence(store, parents) {
  return parents.map(parent => {
    if (!parent.eval) return { artifact: parent.artifact, evidence: [] };
    const value = store.readReceipt(parent.eval);
    const dedup = new Map();
    for (const id of (value.receipts ?? [])) {
      const observation = store.readReceipt(id);
      for (const item of (observation.results ?? []).flatMap(row => row.asi ?? [])) {
        const key = canonical([item.unit, item.diagnosticCode, item.suggestedAction, item.caseId ?? null, item.judge ?? null]);
        const existing = dedup.get(key);
        if (existing) {
          existing.count++;
          if (!existing.receipts.includes(id)) existing.receipts.push(id);
        } else {
          dedup.set(key, {
            artifact: parent.artifact,
            unit: item.unit,
            diagnosticCode: item.diagnosticCode,
            suggestedAction: item.suggestedAction,
            ...(item.caseId !== undefined ? { caseId: item.caseId } : {}),
            ...(item.judge !== undefined ? { judge: item.judge } : {}),
            receipts: [id],
            count: 1,
          });
        }
      }
    }
    const evidence = [...dedup.values()]
      .sort((a, b) => b.count - a.count || compare(a.unit, b.unit) ||
        compare(a.diagnosticCode, b.diagnosticCode) || compare(a.suggestedAction, b.suggestedAction))
      .slice(0, 12)
      .map(entry => ({ ...entry, receipts: entry.receipts.slice(-3) }));
    return { artifact: parent.artifact, evidence };
  });
}

function buildParentComparison(state, config, parent) {
  if (!parent || parent.artifact === state.archive.baseline) return null;
  const baseline = baselineOf(state);
  const referenceId = parent.parents?.[0] ?? state.archive.baseline;
  const reference = state.history[referenceId] ?? baseline;
  if (!reference?.vector || !parent.vector) return null;
  const endpoint = config.release.endpoint;
  const deltas = config.evaluation.coords
    .filter(coord => Number.isSafeInteger(parent.vector[coord.id]) && Number.isSafeInteger(reference.vector[coord.id]))
    .map(coord => ({ id: coord.id, delta: parent.vector[coord.id] - reference.vector[coord.id] }));
  const gains = deltas.filter(item => item.delta > 0).sort((a, b) => b.delta - a.delta || compare(a.id, b.id));
  const losses = deltas.filter(item => item.delta < 0).sort((a, b) => a.delta - b.delta || compare(a.id, b.id));
  return {
    parent: parent.artifact,
    comparedTo: reference.artifact,
    endpointDelta: Number.isSafeInteger(parent.vector[endpoint]) && Number.isSafeInteger(reference.vector[endpoint])
      ? parent.vector[endpoint] - reference.vector[endpoint] : null,
    largestGain: gains[0] ?? null,
    largestLoss: losses[0] ?? null,
    parentUnits: parent.parentUnits ?? parent.units,
    parentPatchBytes: parent.parentPatchBytes ?? parent.changedBytes,
  };
}

function protectedMetricsFor(config, parent, target) {
  return sorted(config.evaluation.coords
    .filter(coord => coord.id !== target && (coord.source === "metric" || coord.hardFloor !== null ||
      Object.hasOwn(config.release.floors, coord.id)))
    .map(coord => coord.id));
}

function proposalBrief(store, config, state, ticket) {
  const { snapshot, permitted } = startingPoint(store, config, state, ticket);
  const arm = ticketArm(state, ticket);
  const repair = ticket.repairOf ? state.history[ticket.repairOf] : null;
  const prior = state.dispatches.find(item => item.id === ticket.researchDispatch);
  const proposer = state.dispatches.find(item => item.ticket === ticket.id && item.arm === ticket.arm);
  const parents = ticket.parents.map(id => state.history[id]);
  const primary = primaryOf(state, ticket);
  const focus = permitted ?? sorted(new Set(parents.flatMap(parent =>
    config.version === 2 ? (parent.parentUnits ?? parent.units) : parent.units)));
  const isV2 = config.version === 2;
  const incumbent = isV2 ? endpointIncumbent(state.archive, state.history, config) : null;
  const distillRecommended = isV2 && ticket.intent === "exploit" &&
    primary.changedBytes > config.profile.exploitMaxPatchBytes;
  return {
    ticket: { ...ticket },
    workspaceSeed: store.workspace(ticket.id, snapshot),
    brief: { goal: config.goal, arm, operation: proposer.id, target: ticket.target, parents: ticket.parents,
      ancestor: ticket.ancestor, startingSnapshot: snapshot, scope: config.scope.filter(unit => !permitted || permitted.includes(unit.id)),
      invariants: config.evaluation.invariants, lessons: scratchpad(state.lessons, focus),
      publicEvidence: isV2 ? compactPublicEvidence(store, parents) : parents.map(parent => parent.eval ? { artifact: parent.artifact,
        evidence: publicContext(store, parent.eval) } : { artifact: parent.artifact, evidence: [] }),
      repair: repair ? { artifact: repair.artifact, bundle: repair.bundle,
        findings: state.ledger.filter(vote => vote.bundle === repair.bundle && vote.verdict === "VETO")
          .flatMap(vote => vote.findings.filter(item => item.kind === "hard")) } : null,
      research: prior?.card ? store.json(prior.card) : null,
      ...(isV2 ? {
        parentId: primary.artifact,
        intent: ticket.intent,
        editBudget: ticket.editBudget,
        protectedMetrics: ticket.protectedCoords ?? [],
        endpointIncumbent: {
          artifact: incumbent.artifact,
          scalar: incumbent.scalar,
          endpointScore: incumbent.vector[config.release.endpoint],
        },
        parentComparison: buildParentComparison(state, config, primary),
        distillRecommended,
        distillGuidance: distillRecommended
          ? "Parent has accumulated a large cumulative diff vs baseline; prefer consolidating or pruning redundant text/code within your parent-relative edit budget while preserving protected metrics."
          : null,
      } : {}) },
    researchTask: prior?.status === "pending" ? { operation: prior.id,
      arm: state.readiness.find(x => x.epoch === prior.epoch).arms.find(x => x.id === prior.arm),
      bottleneck: ticket.target } : null,
  };
}

function selectTransition(store, config, state, tx) {
  if (state.activeTicket) {
    const ticket = state.tickets[state.activeTicket];
    return ticket.status === "SELECTED" && state.phase === "ACTIVE" ? proposalBrief(store, config, state, ticket) :
      ticketResult(ticket, { seat: expectedSeat(state, ticket), phase: state.phase });
  }
  requireThat(state.phase === "ACTIVE", "RUN_NOT_ACTIVE", state.phase, 3);
  const current = roundTickets(state);
  const pending = current.find(ticket => ticket.status === "REPAIRABLE");
  const remaining = available(config, state);
  const arms = latest(state).arms;
  const natural = stopReason(config, state);
  if (natural && (!pending || !["DISPATCH_LIMIT", "EVALUATOR_LIMIT"].includes(natural))) {
    return { phase: state.phase, reason: natural, closeRound: true };
  }
  if (!pending && current.filter(ticket => !ticket.repairOf).length >= config.profile.slots) {
    return { phase: state.phase, reason: "ROUND_FULL", closeRound: true };
  }
  const affordable = batch => fundedPlan(config, state, batch[0], remaining,
    addNeeds([publicNeed(config), ...batch.map(armNeed)])) !== null;
  let choice = null;
  if (pending) {
    const prior = ticketArm(state, pending);
    const arm = arms.find(arm => arm.id === prior.id && affordable([arm])) ??
      arms.find(arm => arm.role === prior.role && affordable([arm]));
    if (arm) choice = { arm, research: null, pair: null };
    else {
      pending.status = "REJECTED";
      pending.reason = "REPAIR_UNAVAILABLE";
    }
  }
  const repairing = Boolean(choice);
  const isV2 = config.version === 2;
  const incumbent = isV2 ? endpointIncumbent(state.archive, state.history, config) : null;
  let forceExploit = false;
  if (!choice && isV2) {
    const streak = nonmaterialRoundStreak(state);
    const alreadyExploitedIncumbent = current.some(ticket =>
      !ticket.repairOf && ticket.parents[0] === incumbent.artifact &&
      (ticket.intent === "exploit" || ticket.target === config.release.endpoint));
    const stagnationExploit = streak >= config.profile.stagnationExploitRounds && !alreadyExploitedIncumbent;
    if (stagnationExploit) {
      forceExploit = true;
    } else if (config.mode === "optimize") {
      const upcomingId = hash("ticket", [config.contractHash, state.nextAttempt]);
      const exploreFrac = fromQ(config.profile.exploreFraction);
      const draw = exploreFrac === 0n ? "exploit" : exploreFrac >= SCALE ? "explore" :
        weightedDraw({ explore: exploreFrac, exploit: SCALE - exploreFrac }, config.seed, upcomingId, "intent");
      forceExploit = draw === "exploit";
    }
  }
  if (!choice) {
    const historicalArms = state.readiness.flatMap(ready => ready.arms);
    choice = chooseOperators({ arms, historicalArms, dispatches: state.dispatches, tickets: state.tickets,
      rounds: state.rounds, ordinal: state.nextAttempt, round: state.round, profile: config.profile,
      pair: bestPair(store, config, state), affordable, version: config.version, forceExploit });
  }
  if (!choice) return { phase: state.phase, reason: arms.some(arm => !["research", "combine"].includes(arm.role))
    ? "UNFUNDED_PATH" : "NO_READY_PROPOSER", closeRound: arms.some(arm => !["research", "combine"].includes(arm.role)) };
  const { arm, research, pair } = choice;
  const plan = fundedPlan(config, state, arm, remaining, addNeeds([publicNeed(config), armNeed(arm),
    ...(research ? [armNeed(research)] : [])]));
  const ordinal = state.nextAttempt++;
  const id = hash("ticket", [config.contractHash, ordinal]);
  const island = repairing ? pending.island : ordinal % config.profile.islands;
  const intent = isV2
    ? (repairing ? pending.intent : pair ? "combine" : arm.role === "reflective_diff" ? "exploit" : "explore")
    : null;
  const parents = repairing ? pending.parents : pair?.parents ??
    (isV2 && forceExploit ? [incumbent.artifact] :
      [weightedDraw(parentProbabilities(state.archive, state.history, config, island), config.seed, id, "parent")]);
  const parent = state.history[parents[0]];
  const target = repairing ? pending.target : isV2 && forceExploit ? config.release.endpoint :
    arm.role === "pareto_explore" ? paretoTarget(state.archive, state.history, config, parent) : combinedId(config);
  const ticket = { id, ordinal, round: state.round, island, root: repairing ? pending.root : id,
    repairOf: repairing ? pending.artifact : null, parents, ancestor: repairing ? pending.ancestor : pair?.ancestor ?? null,
    arm: arm.id, researchDispatch: null, status: "SELECTED", hypothesis: "", target, artifact: null,
    bundle: null, planEpoch: state.readyEpoch, tier: plan.tier, panel: plan.panel.map(x => x.principal),
    reservation: zeroBudget(), reason: null,
    ...(isV2 ? {
      intent,
      editBudget: repairing ? pending.editBudget : intent === "exploit" && arm.role === "reflective_diff"
        ? { maxUnits: config.profile.exploitMaxUnits, maxPatchBytes: config.profile.exploitMaxPatchBytes } : null,
      endpointIncumbent: incumbent.artifact,
      protectedCoords: repairing ? (pending.protectedCoords ?? []) : protectedMetricsFor(config, parent, target),
      evalRetries: 0,
    } : {}) };
  track(state, ticket, plan.need);
  if (repairing) {
    state.repairUsed.push(ticket.root);
    pending.status = "REJECTED";
  }
  if (pair) state.archive.usedPairs.push(pair.parents);
  for (const parent of new Set(parents)) state.archive.offspring[parent] = (state.archive.offspring[parent] ?? 0) + 1;
  if (research) ticket.researchDispatch = dispatch(state, ticket, research).id;
  dispatch(state, ticket, arm);
  state.tickets[id] = ticket;
  state.activeTicket = id;
  return proposalBrief(store, config, state, ticket);
}

export function selectTicket(store, input) {
  return store.mutate(requestId(input), ["select", input],
    (config, state, tx) => selectTransition(store, config, state, tx));
}

function settle(tx, state, ticket, item, arm, receipt, response) {
  requireThat(item?.status === "pending", "CONFLICT", "Dispatch is already settled", 3);
  Object.assign(item, authenticateDispatch(tx.store.inputs().coordinatorKey, receipt, {
    operation: item.id, worker: arm, response,
  }));
  release(tx, ticket, armNeed(arm));
  tx.charge({ dispatches: 1, money: item.money, activeMs: item.ms });
}

function credit(config, state, ticket, candidate, status = null) {
  const proposer = state.dispatches.find(d => d.ticket === ticket.id && d.arm === ticket.arm);
  const researcher = state.dispatches.find(d => d.id === ticket.researchDispatch);
  const evaluated = ticket.artifact ? state.history[ticket.artifact] : null;
  const infraIncomplete = status === "INCOMPLETE" && (
    !evaluated || !Number.isSafeInteger(evaluated.scalar) ||
    /^(?:EVALUATOR_|RUNNER_|PROVIDER_|INTERRUPTED|INVALID_(?:JSON|EVALUATOR|RUBRIC)|MISSING_)/.test(ticket.reason ?? "")
  );
  if (config.version === 2 && infraIncomplete) {
    if (proposer) proposer.reward = null;
    if (researcher) researcher.reward = null;
    return;
  }
  const scored = status === "ADMITTED" ? candidate :
    (config.version === 2 && status === "INCOMPLETE" && !infraIncomplete ? evaluated : null);
  const amount = reward(scored, ticket.parents.map(id => state.history[id]), baselineOf(state), config);
  const shares = assignCredit(amount, Boolean(researcher?.card));
  if (proposer && ["ok", "invalid"].includes(proposer.status)) proposer.reward = shares.proposer;
  if (researcher && ["ok", "invalid"].includes(researcher.status)) researcher.reward = shares.research;
}

function finish(config, state, tx, ticket, status, reason, candidate = null, extra = {}) {
  release(tx, ticket);
  ticket.status = status;
  ticket.reason = reason;
  if (candidate) candidate.status = status;
  credit(config, state, ticket, status === "ADMITTED" ? candidate : null, status);
  state.activeTicket = null;
  if (state.phase === "WAITING_VERIFIER") state.phase = "ACTIVE";
  return ticketResult(ticket, extra);
}

function ticketResult(ticket, extra = {}) {
  return { ticket: ticket.id, status: ticket.status, artifact: ticket.artifact, bundle: ticket.bundle,
    reason: ticket.reason, panel: ticket.panel, planEpoch: ticket.planEpoch, tier: ticket.tier, ...extra };
}

function saveEvaluation(store, candidate, evaluation) {
  candidate.eval = store.receipt(evaluation);
  candidate.anchor = evaluation.anchor;
  candidate.vector = evaluation.vector;
  candidate.scalar = evaluation.scalar;
}

function publicContext(store, receipt) {
  const value = store.readReceipt(receipt);
  return (value.receipts ?? []).flatMap(id => {
    const observation = store.readReceipt(id);
    return (observation.results ?? []).flatMap(item => item.asi);
  });
}

function published(store, config, state, ticket, candidate, evaluation, inspection, asi) {
  const entries = new Map([["diff.patch", Buffer.from(inspection.patch)], ["eval.json", Buffer.from(canonical(evaluation))]]);
  const publicASI = [];
  if (asi.length) {
    publicASI.push(store.putJSON(asi));
    entries.set("asi/diagnostics.json", Buffer.from(canonical(asi)));
  }
  for (const delta of inspection.files) if (delta.after) entries.set(`files/${delta.path}`, store.blob(delta.after));
  return store.publicBundle({ version: 1, artifact: candidate.artifact, baseline: config.baseline,
    snapshot: candidate.snapshot, contract: config.contractHash, environment: config.environment,
    ticket: ticket.id, parents: ticket.parents, ancestor: ticket.ancestor, repairOf: ticket.repairOf,
    arm: ticket.arm, hypothesis: ticket.hypothesis,
    researchCard: state.dispatches.find(item => item.id === ticket.researchDispatch)?.card ?? null,
    files: inspection.files, eval: candidate.eval, publicASI }, entries);
}

function candidateGuard(store, config, state, ticket, workspace) {
  const start = startingPoint(store, config, state, ticket);
  const imported = capture(workspace, config.inventory, { optional: optionalFiles(config.scope), strict: true });
  store.putSnapshot(imported.entries, imported.blobs);
  const candidate = candidateRecord(artifactHash(config.baseline, imported.hash), imported.hash, ticket);
  ticket.artifact = candidate.artifact;
  if (imported.hash === start.snapshot && !ticket.ancestor ||
      ticket.parents.some(id => state.history[id].snapshot === imported.hash) ||
      candidate.artifact === ticket.repairOf) return { candidate, reason: candidate.artifact === ticket.repairOf
    ? "REPAIR_IDENTICAL" : "ANCESTOR_NO_OP" };
  try {
    const opts = { newModes: store.inputs().newModes };
    const parentInspection = inspectChanges(config.scope, store.snapshot(start.snapshot), imported.entries, id => store.blob(id),
      { ...opts, permitted: start.permitted, patch: config.version === 2 });
    if (config.version === 2) {
      candidate.parentUnits = parentInspection.units;
      candidate.parentChangedBytes = parentInspection.changedBytes;
      candidate.parentPatchBytes = Buffer.byteLength(parentInspection.patch ?? "");
      if (ticket.editBudget) {
        requireThat(candidate.parentUnits.length <= ticket.editBudget.maxUnits, "PARENT_UNIT_LIMIT");
        requireThat(candidate.parentPatchBytes <= ticket.editBudget.maxPatchBytes, "PARENT_DIFF_LIMIT");
      }
    }
    const inspection = inspectChanges(config.scope, store.snapshot(config.baseline), imported.entries, id => store.blob(id), opts);
    candidate.units = inspection.units;
    candidate.changedBytes = inspection.changedBytes;
    requireThat(Buffer.byteLength(inspection.patch) <= config.limits.diffBytes, "DIFF_LIMIT");
    const units = unitMap(store, config, imported.hash);
    return { candidate, inspection, start, units };
  } catch (error) {
    if (!(error instanceof EngineError)) throw error;
    return { candidate, reason: error.code };
  }
}

export function submit(store, input) {
  return store.mutate(requestId(input), ["submit", input], (config, state, tx) => {
    const ticket = state.tickets[input.ticket];
    requireThat(ticket && ticket.id === state.activeTicket && ticket.status === "SELECTED" && state.phase === "ACTIVE",
      "UNEXPECTED_TICKET", undefined, 3);
    const arm = ticketArm(state, ticket);
    const researcher = state.dispatches.find(item => item.id === ticket.researchDispatch);
    if (Object.hasOwn(input, "card")) {
      requireThat(researcher, "UNEXPECTED_RESEARCH", undefined, 3);
      const worker = state.readiness.find(x => x.epoch === researcher.epoch).arms.find(x => x.id === researcher.arm);
      settle(tx, state, ticket, researcher, worker, input.dispatchReceipt, { card: input.card });
      const card = researcher.status === "ok" ? researchCard(input.card) : null;
      if (card) researcher.card = store.putJSON(card);
      else if (researcher.status !== "infra") {
        researcher.status = "invalid";
        researcher.reward = 0;
      }
      return { ticket: ticket.id, researchReceipt: researcher.card, ...proposalBrief(store, config, state, ticket) };
    }
    requireThat(!researcher || researcher.status !== "pending", "RESEARCH_NOT_FROZEN", undefined, 3);
    requireThat((input.researchReceipt ?? null) === (researcher?.card ?? null), "RESEARCH_RECEIPT_MISMATCH", undefined, 3);
    requireThat(typeof input.hypothesis === "string" && Buffer.byteLength(input.hypothesis) <= 4096 &&
      (input.workspace === null || typeof input.workspace === "string"), "INVALID_SUBMISSION");
    const proposer = state.dispatches.find(item => item.ticket === ticket.id && item.arm === ticket.arm);
    settle(tx, state, ticket, proposer, arm, input.dispatchReceipt, { workspace: input.workspace, hypothesis: input.hypothesis,
      researchReceipt: input.researchReceipt ?? null });
    ticket.hypothesis = input.hypothesis;
    if (proposer.status !== "ok") return finish(config, state, tx, ticket,
      proposer.status === "infra" ? "INCOMPLETE" : "REJECTED", proposer.status === "infra" ? "PROVIDER_FAILURE" : "INVALID_PROPOSAL");
    let guarded;
    try {
      const assigned = store.workspace(ticket.id, startingPoint(store, config, state, ticket).snapshot);
      requireThat(input.workspace === assigned && fs.realpathSync(input.workspace) === assigned, "WORKSPACE_MISMATCH", undefined, 3);
      guarded = candidateGuard(store, config, state, ticket, assigned);
    } catch (error) {
      if (!(error instanceof EngineError) && !error.code) throw error;
      store.receipt({ ticket: ticket.id, stage: "guard", decision: error.code });
      return finish(config, state, tx, ticket, "REJECTED", error.code);
    }
    const { candidate, inspection, start, units, reason } = guarded;
    const prior = state.history[candidate.artifact];
    if (reason || prior) {
      if (!prior) {
        state.history[candidate.artifact] = candidate;
        candidate.eval = store.receipt({ ticket: ticket.id, stage: "guard", decision: reason });
      }
      return finish(config, state, tx, ticket, "REJECTED", reason ?? "EXACT_DUPLICATE", prior ? null : candidate);
    }
    const parent = primaryOf(state, ticket);
    const baselineUnits = unitMap(store, config, config.baseline);
    const previous = historySorted(state).filter(item => item.scalar !== null || Object.keys(item.anchor).length)
      .map(item => ({ artifact: item.artifact, anchor: item.anchor, fingerprint: fingerprints(unitMap(store, config, item.snapshot), baselineUnits) }));
    const starting = unitMap(store, config, start.snapshot);
    const changed = [...units].filter(([id, bytes]) => !starting.get(id).equals(bytes)).map(([id]) => id);
    const small = smallEdit(units, starting, changed);
    const novelty = preNovelty(fingerprints(units, baselineUnits), previous, config.profile, ticket.ordinal, small);
    state.history[candidate.artifact] = candidate;
    if (!novelty.allowed) {
      candidate.eval = store.receipt({ ticket: ticket.id, stage: "novelty", decision: "STRUCTURAL_DUPLICATE" });
      return finish(config, state, tx, ticket, "REJECTED", "STRUCTURAL_DUPLICATE", candidate);
    }
    const control = [baselineOf(state), ...ticket.parents.map(id => state.history[id])]
      .sort((a, b) => b.vector[ticket.target] - a.vector[ticket.target] || compare(a.artifact, b.artifact))[0];
    ticket.status = "EVALUATING";
    const context = evaluationContext(store, config, store.inputs(), tx, ticket.id);
    const { evaluation, asi } = evaluateCandidate(context, candidate, parent, control, ticket, novelty, small);
    release(tx, ticket, publicNeed(config));
    const route = evaluation.decision === "PASS"
      ? classifyAdmissionRoute(state.archive, state.history, config, candidateWith(candidate, evaluation), parent)
      : "none";
    if (evaluation.decision === "PASS" && route === "none") {
      evaluation.decision = "NO_ADMISSION_ROUTE";
    }
    if (config.version === 2) {
      candidate.admissionRoute = evaluation.decision === "PASS" ? route : "none";
      candidate.evalFailure = evaluation.failure ?? null;
    }
    saveEvaluation(store, candidate, evaluation);
    if (evaluation.decision !== "PASS") {
      const incomplete = /^(EVALUATOR_|RUNNER_|INTERRUPTED|INVALID_(?:JSON|EVALUATOR|RUBRIC)|MISSING_)/.test(evaluation.decision);
      const extra = config.version === 2 && evaluation.failure ? { failure: evaluation.failure } : {};
      return finish(config, state, tx, ticket, incomplete ? "INCOMPLETE" : "REJECTED", evaluation.decision, candidate, extra);
    }
    ticket.bundle = published(store, config, state, ticket, candidate, evaluation, inspection, asi);
    candidate.bundle = ticket.bundle;
    ticket.status = "VERIFYING";
    candidate.status = "VERIFYING";
    if (!ticket.panel.length) {
      state.phase = "WAITING_VERIFIER";
      ticket.reason = "WAITING_VERIFIER";
    }
    return ticketResult(ticket, { seat: ticket.panel.length ? 0 : null });
  });
}

export function retryEval(store, input) {
  return store.mutate(requestId(input), ["retry-eval", input], (config, state, tx) => {
    requireThat(config.version === 2, "RETRY_UNSUPPORTED_VERSION", undefined, 3);
    requireThat(state.phase === "ACTIVE" && !state.activeTicket, "RUN_NOT_ACTIVE", state.phase, 3);
    const ticket = state.tickets[input.ticket];
    requireThat(ticket && ticket.round === state.round && ticket.status === "INCOMPLETE" &&
      /^EVALUATOR_/.test(ticket.reason ?? ""), "UNEXPECTED_TICKET", undefined, 3);
    const retries = ticket.evalRetries ?? 0;
    requireThat(retries < config.profile.maxEvalRetries, "EVAL_RETRY_EXHAUSTED", undefined, 3);
    const candidate = state.history[ticket.artifact];
    requireThat(candidate && !candidate.bundle, "UNEXPECTED_TICKET", undefined, 3);
    const arm = ticketArm(state, ticket);
    const plan = fundedPlan(config, state, arm, available(config, state), publicNeed(config));
    requireThat(plan !== null, "UNFUNDED_PATH", undefined, 5);
    ticket.evalRetries = retries + 1;
    ticket.planEpoch = state.readyEpoch;
    ticket.tier = plan.tier;
    ticket.panel = plan.panel.map(item => item.principal);
    ticket.reason = null;
    ticket.status = "EVALUATING";
    candidate.status = "PENDING";
    state.activeTicket = ticket.id;
    track(state, ticket, plan.need);
    const start = startingPoint(store, config, state, ticket);
    const baselineUnits = unitMap(store, config, config.baseline);
    const units = unitMap(store, config, candidate.snapshot);
    const starting = unitMap(store, config, start.snapshot);
    const changed = [...units].filter(([id, bytes]) => !starting.get(id).equals(bytes)).map(([id]) => id);
    const small = smallEdit(units, starting, changed);
    const previous = historySorted(state)
      .filter(item => item.artifact !== candidate.artifact && (item.scalar !== null || Object.keys(item.anchor).length))
      .map(item => ({ artifact: item.artifact, anchor: item.anchor, fingerprint: fingerprints(unitMap(store, config, item.snapshot), baselineUnits) }));
    const novelty = preNovelty(fingerprints(units, baselineUnits), previous, config.profile, ticket.ordinal, small);
    const parent = primaryOf(state, ticket);
    const control = [baselineOf(state), ...ticket.parents.map(id => state.history[id])]
      .sort((a, b) => b.vector[ticket.target] - a.vector[ticket.target] || compare(a.artifact, b.artifact))[0];
    const inspection = inspectChanges(config.scope, store.snapshot(config.baseline), store.snapshot(candidate.snapshot),
      id => store.blob(id), { newModes: store.inputs().newModes });
    const context = evaluationContext(store, config, store.inputs(), tx, ticket.id);
    const { evaluation, asi } = evaluateCandidate(context, candidate, parent, control, ticket, novelty, small, `retry-${ticket.evalRetries}`);
    release(tx, ticket, publicNeed(config));
    const route = evaluation.decision === "PASS"
      ? classifyAdmissionRoute(state.archive, state.history, config, candidateWith(candidate, evaluation), parent)
      : "none";
    if (evaluation.decision === "PASS" && route === "none") evaluation.decision = "NO_ADMISSION_ROUTE";
    candidate.admissionRoute = evaluation.decision === "PASS" ? route : "none";
    candidate.evalFailure = evaluation.failure ?? null;
    saveEvaluation(store, candidate, evaluation);
    if (evaluation.decision !== "PASS") {
      const incomplete = /^(EVALUATOR_|RUNNER_|INTERRUPTED|INVALID_(?:JSON|EVALUATOR|RUBRIC)|MISSING_)/.test(evaluation.decision);
      const extra = { evalRetries: ticket.evalRetries, ...(evaluation.failure ? { failure: evaluation.failure } : {}) };
      return finish(config, state, tx, ticket, incomplete ? "INCOMPLETE" : "REJECTED", evaluation.decision, candidate, extra);
    }
    ticket.bundle = published(store, config, state, ticket, candidate, evaluation, inspection, asi);
    candidate.bundle = ticket.bundle;
    ticket.status = "VERIFYING";
    candidate.status = "VERIFYING";
    if (!ticket.panel.length) {
      state.phase = "WAITING_VERIFIER";
      ticket.reason = "WAITING_VERIFIER";
    }
    return ticketResult(ticket, { seat: ticket.panel.length ? 0 : null, evalRetries: ticket.evalRetries });
  });
}

function candidateWith(candidate, evaluation) {
  return { ...candidate, vector: evaluation.vector, scalar: evaluation.scalar };
}

function readonlyEvidence(store, bundle, receipt) {
  const source = store.bundle(bundle);
  const root = path.join(store.workerDirectory(), `evidence-${bundle}-${receipt}`);
  const directory = path.join(root, "bundle");
  const receiptPath = path.join(root, "replay.json");
  for (const relative of ["manifest.json", ...source.manifest.members.map(member => member.path)]) {
    atomicWrite(path.join(directory, relative), fs.readFileSync(path.join(source.directory, relative)), 0o444);
  }
  atomicWrite(receiptPath, canonical(store.readReceipt(receipt)), 0o444);
  return { evidenceDir: directory, receiptPath };
}

export function verifyEval(store, input) {
  return store.mutate(requestId(input), ["verify-eval", input], (config, state, tx) => {
    const ticket = verifyingTicket(state, input);
    const candidate = state.history[ticket.artifact];
    let found = state.replays.find(item => item.ticket === ticket.id && item.bundle === ticket.bundle &&
      item.planEpoch === ticket.planEpoch && item.seat === input.seat);
    if (!found) {
      const context = evaluationContext(store, config, store.inputs(), tx, ticket.id);
      const verifierRunner = config.evaluation.verifierRunner;
      const need = calls(1, verifierRunner);
      requireThat(fits(need, ticket.reservation), "REPLAY_RESERVATION_EXHAUSTED", undefined, 5);
      const response = verifyEvaluation(context, candidate, ticket.bundle, ticket.planEpoch, input.seat);
      release(tx, ticket, need);
      const replay = { ticket: ticket.id, bundle: ticket.bundle, planEpoch: ticket.planEpoch, seat: input.seat,
        runner: hash("runner", verifierRunner), environment: config.environment,
        evaluation: response.execution, passed: response.passed };
      const receipt = store.receipt({ ...replay, error: response.error });
      found = { ...replay, evaluation: receipt };
      state.replays.push(found);
      if (!response.passed) {
        state.phase = "WAITING_VERIFIER";
        ticket.reason = response.error;
      }
    }
    const receipt = found.evaluation;
    const retry = currentVotes(state, ticket).filter(vote => vote.seat === input.seat && vote.verdict === "INCOMPLETE").length;
    return { receipt, passed: found.passed, ...readonlyEvidence(store, ticket.bundle, receipt),
      brief: reviewBrief(ticket.bundle, input.seat, receipt), operation: verifierOperation(ticket, input.seat, retry),
      reviewer: reviewers(state, ticket)[input.seat], reason: store.readReceipt(receipt).error };
  });
}

function verifyingTicket(state, input, forVote = false) {
  const ticket = state.tickets[input.ticket];
  requireThat(ticket && ticket.bundle === input.bundle && ticket.planEpoch === input.planEpoch &&
    isNatural(input.seat) && input.seat < ticket.panel.length, "STALE_VERIFICATION", undefined, 3);
  const existing = currentVotes(state, ticket).filter(vote => vote.seat === input.seat);
  requireThat(!forVote || !existing.some(vote => vote.verdict !== "INCOMPLETE"), "CONFLICT", "Seat already voted", 3);
  requireThat(state.activeTicket === ticket.id && ticket.status === "VERIFYING" &&
    ["ACTIVE", "WAITING_VERIFIER"].includes(state.phase) && expectedSeat(state, ticket) === input.seat &&
    existing.length < 2, "UNEXPECTED_VERIFIER_SEAT", undefined, 3);
  return ticket;
}

function repairFunded(config, state, original) {
  const room = available(config, state);
  const author = ticketArm(state, original);
  return latest(state).arms.some(arm => (arm.id === author.id || arm.role === author.role) &&
    fundedPlan(config, state, arm, room, addNeeds([publicNeed(config), armNeed(arm)])));
}

export function vote(store, input) {
  return store.mutate(requestId(input), ["vote", input], (config, state, tx) => {
    const ticket = verifyingTicket(state, input, true);
    const replay = state.replays.find(item => item.ticket === ticket.id && item.bundle === ticket.bundle &&
      item.planEpoch === ticket.planEpoch && item.seat === input.seat && item.evaluation === input.receipt);
    requireThat(replay?.passed, "REPLAY_REQUIRED", undefined, 4);
    const previous = currentVotes(state, ticket).filter(item => item.seat === input.seat);
    const reviewer = reviewers(state, ticket)[input.seat];
    const operation = verifierOperation(ticket, input.seat, previous.length);
    const payload = { ticket: input.ticket, bundle: input.bundle, planEpoch: input.planEpoch, seat: input.seat,
      receipt: input.receipt, verdict: input.verdict, findings: input.findings };
    const receipt = authenticateDispatch(store.inputs().coordinatorKey, input.dispatchReceipt, {
      operation, worker: reviewer, response: payload,
    });
    release(tx, ticket, armNeed(reviewer));
    tx.charge({ dispatches: 1, activeMs: receipt.ms, money: receipt.money });
    const decision = validateVote(receipt.status === "ok" ? input.verdict : "INCOMPLETE",
      receipt.status === "ok" ? input.findings : [], config, input.receipt);
    const event = { ticket: ticket.id, bundle: ticket.bundle, planEpoch: ticket.planEpoch, seat: input.seat,
      principal: reviewer.principal, receipt: input.receipt, ...decision, seq: state.ledger.length };
    state.ledger.push(event);
    store.receipt({ vote: event, dispatch: input.dispatchReceipt }, true);
    const candidate = state.history[ticket.artifact];
    if (decision.verdict === "INCOMPLETE") {
      const reason = previous.length ? "WAITING_VERIFIER" : "VERIFIER_RETRY";
      ticket.reason = reason;
      if (previous.length) state.phase = "WAITING_VERIFIER";
      return ticketResult(ticket, { seat: input.seat, phase: state.phase });
    }
    if (decision.verdict === "VETO") {
      const result = finish(config, state, tx, ticket, "REJECTED", "HARD_VETO", candidate);
      if (!ticket.repairOf && !state.repairUsed.includes(ticket.root) && !stopReason(config, state) &&
          repairFunded(config, state, ticket)) {
        ticket.status = "REPAIRABLE";
        return ticketResult(ticket);
      }
      return result;
    }
    const next = expectedSeat(state, ticket);
    if (next !== null) return ticketResult(ticket, { seat: next, reason: null });
    requireThat(!state.ledger.some(item => item.bundle === ticket.bundle && item.verdict === "VETO"),
      "BUNDLE_VETOED", undefined, 3);
    if (hardStop(config, state)) return finish(config, state, tx, ticket, "INCOMPLETE", hardStop(config, state), candidate);
    admit(state.archive, state.history, config, candidate);
    return finish(config, state, tx, ticket, "ADMITTED", null, candidate);
  });
}

function lessonsFrom(store, config, state) {
  const events = [];
  const isV2 = config.version === 2;
  for (const ticket of Object.values(state.tickets).sort((a, b) => a.ordinal - b.ordinal)) {
    const child = state.history[ticket.artifact];
    if (!child || child.ticket !== ticket.id || !child.eval) continue;
    const editedUnits = isV2 ? (child.parentUnits ?? child.units) : child.units;
    const unit = isV2
      ? (editedUnits.length === 1 ? editedUnits[0] : "joint")
      : (child.units[0] ?? config.scope[0].id);
    const attribution = isV2 ? (editedUnits.length === 1 ? "single" : "joint") : undefined;
    for (const item of publicContext(store, child.eval)) {
      if (!config.scope.some(x => x.id === item.unit)) continue;
      events.push({ kind: "failure", unit: item.unit, signal: item.diagnosticCode, action: item.suggestedAction,
        evidence: child.eval, round: child.round, impact: 0, ...(isV2 ? { attribution: "single" } : {}) });
    }
    for (const vote of state.ledger.filter(item => item.ticket === ticket.id && item.verdict === "VETO")) {
      for (const finding of vote.findings.filter(item => item.kind === "hard")) {
        const findingUnit = finding.unit ?? unit;
        const findingAttr = isV2 ? (finding.unit ? "single" : attribution) : undefined;
        events.push({ kind: "veto", unit: findingUnit, signal: finding.rule, action: finding.remedy,
          evidence: vote.receipt, round: child.round, impact: 1000000,
          ...(findingAttr !== undefined ? { attribution: findingAttr } : {}) });
      }
    }
    if (ticket.status !== "ADMITTED") continue;
    const ceiling = envelope(ticket.parents.map(id => state.history[id]), baselineOf(state), config.evaluation.coords);
    const [signal, impact] = Object.entries(child.vector).map(([id, q]) => [id, q - ceiling[id]])
      .sort((a, b) => b[1] - a[1] || compare(a[0], b[0]))[0];
    if (impact <= 0) continue;
    events.push({ kind: "gain", unit, signal, action: ticket.hypothesis, evidence: child.eval, round: child.round, impact,
      ...(attribution !== undefined ? { attribution } : {}) });
    const card = state.dispatches.find(item => item.id === ticket.researchDispatch)?.card;
    if (card) events.push({ kind: "research", unit, signal, action: store.json(card).hypothesis,
      evidence: card, round: child.round, impact, ...(attribution !== undefined ? { attribution } : {}) });
  }
  return distill(events);
}

function hasFundedPath(config, state) {
  const room = available(config, state);
  return latest(state).arms.filter(arm => !["research", "combine"].includes(arm.role))
    .some(arm => fundedPlan(config, state, arm, room, addNeeds([publicNeed(config), armNeed(arm)])));
}

function freezeFinalist(config, state, tx, reason) {
  state.reason = reason;
  const candidate = finalist(state.archive, state.history, config);
  if (!candidate) {
    state.phase = "NO_FINALIST";
    tx.release(hiddenContext(config, state));
  } else {
    state.phase = "FINALIZING";
    state.finalist = candidate.artifact;
  }
}

function completeRelease(store, originalId) {
  const id = hash("finalize-request", originalId);
  return store.mutate(id, ["finalize", originalId], (config, state, tx) => {
    if (state.phase !== "FINALIZING") {
      if (state.phase === "NO_RELEASE" && fits(hiddenContext(config, state), state.reserved)) {
        tx.release(hiddenContext(config, state));
      }
      return statusOf(config, state);
    }
    const candidate = state.history[state.finalist];
    requireThat(candidate?.status === "ADMITTED" && candidate.bundle, "FINALIST_DRIFT", undefined, 3);
    verifyBundleSnapshot(store, config, candidate.bundle);
    const hidden = hiddenContext(config, state);
    const room = record(BUDGET_KEYS.map(key => [key, Math.max(0, config.limits[key] - state.usage[key])]));
    if (!fits(hidden, room)) {
      tx.release(hidden);
      state.phase = "NO_RELEASE";
      state.reason = "RELEASE_BUDGET_EXHAUSTED";
      return statusOf(config, state);
    }
    const result = evaluateRelease(evaluationContext(store, config, store.inputs(), tx), candidate, baselineOf(state));
    state.hiddenReceipt = store.receipt({ version: 1, bundle: candidate.bundle, finalist: candidate.artifact,
      contract: config.contractHash, evaluation: result, passed: result.decision === "PASS" && result.correct }, true);
    tx.release(hidden);
    state.phase = result.decision === "PASS" && result.correct ? "RELEASE_READY" : "NO_RELEASE";
    if (state.phase === "NO_RELEASE") state.reason = result.decision === "EVALUATOR_BOUNDARY_UNAVAILABLE"
      ? result.decision : "HIDDEN_RELEASE_FAILED";
    return statusOf(config, state);
  });
}

export function closeRound(store, input) {
  const id = requestId(input);
  const result = store.mutate(id, ["close-round", input], (config, state, tx) => {
    if (state.phase === "FINALIZING") return statusOf(config, state);
    requireThat(state.phase === "ACTIVE", "RUN_NOT_ACTIVE", state.phase, 3);
    requireThat(!state.activeTicket, "ROUND_UNRESOLVED", undefined, 3);
    const tickets = roundTickets(state);
    const reason = stopReason(config, state);
    const funded = hasFundedPath(config, state);
    for (const ticket of tickets.filter(item => item.status === "REPAIRABLE")) {
      requireThat(reason || !repairFunded(config, state, ticket), "ROUND_UNRESOLVED", "A repair is still available", 3);
      ticket.status = "REJECTED";
    }
    requireThat(tickets.every(ticket => terminalTicket.has(ticket.status)), "ROUND_UNRESOLVED", undefined, 3);
    const full = tickets.filter(ticket => !ticket.repairOf).length >= config.profile.slots;
    const ready = latest(state).arms.some(arm => !["research", "combine"].includes(arm.role));
    requireThat(full || reason || ready && !funded, "ROUND_HAS_AVAILABLE_SLOTS", undefined, 3);
    if (tickets.length) {
      const number = state.rounds.length + 1;
      rebuild(state.archive, state.history, config, number % config.profile.migration === 0);
      state.lessons = lessonsFrom(store, config, state);
      const summary = progress(state.archive, state.history, config);
      const material = summary.best > state.lastCheckpoint.best &&
        summary.best - state.lastCheckpoint.best >= config.profile.scoreProgress ||
        summary.hv > state.lastCheckpoint.hv && summary.hv - state.lastCheckpoint.hv >= config.profile.hvProgress;
      if (material) state.lastCheckpoint = { round: number, ...summary };
      const ids = tickets.map(ticket => ticket.id);
      const split = splitRound(state.ledger, ids).length > 0;
      state.splitStreak = split ? state.splitStreak + 1 : 0;
      state.rounds.push({ number: state.round, tickets: ids, ...summary, material, split });
      state.round++;
    }
    const stop = stopReason(config, state) ?? (ready && !funded ? "UNFUNDED_PATH" : null);
    if (stop === "SPLIT_GENERATIONS") {
      state.phase = "PAUSED_DEADLOCK";
      state.reason = stop;
    } else if (stop) freezeFinalist(config, state, tx, stop);
    return statusOf(config, state);
  });
  return result.phase === "FINALIZING" ? completeRelease(store, id) : result;
}

function cancelOutstanding(config, state, tx, ticket) {
  for (const item of state.dispatches.filter(item => item.ticket === ticket.id && item.status === "pending")) {
    const arm = state.readiness.find(ready => ready.epoch === item.epoch).arms.find(arm => arm.id === item.arm);
    // A selected researcher runs first. If it is unfinished, its child could not have begun.
    const research = state.dispatches.find(dispatch => dispatch.id === ticket.researchDispatch);
    const charge = !research || item.id === research.id || research.status !== "pending" && research.id !== item.id;
    if (charge) {
      const { dispatches, activeMs, money } = armNeed(arm);
      item.ms = activeMs;
      item.money = money;
      tx.charge({ dispatches, activeMs, money });
    }
    item.status = "infra";
    if (research?.id === item.id) break;
  }
  for (const item of state.dispatches.filter(item => item.ticket === ticket.id && item.status === "pending")) item.status = "infra";
  finish(config, state, tx, ticket, "CANCELLED", "USER_STOP");
}

export function stop(store, input) {
  return store.mutate(requestId(input), ["stop", input], (config, state, tx) => {
    if (finished.has(state.phase)) return statusOf(config, state);
    requireThat(state.phase !== "FINALIZING", "RELEASE_FINALIZING", undefined, 3);
    const ticket = state.tickets[state.activeTicket];
    if (ticket?.status === "SELECTED") cancelOutstanding(config, state, tx, ticket);
    state.reason = state.phase === "PAUSED_DEADLOCK" ? "SPLIT_GENERATIONS" : "USER_STOP";
    state.phase = "STOPPED";
    return statusOf(config, state);
  });
}

function refreshPanel(config, state, tx, ticket) {
  const nextReady = latest(state);
  const seat = expectedSeat(state, ticket);
  const old = reviewers(state, ticket);
  const available = old.length && seat !== null && old.slice(seat).every(worker => nextReady.reviewers.some(item =>
    item.principal === worker.principal && item.family === worker.family && item.model === worker.model && item.transport === worker.transport));
  const replay = state.replays.find(item => item.ticket === ticket.id && item.planEpoch === ticket.planEpoch && item.seat === seat);
  if (available) {
    const retries = currentVotes(state, ticket).filter(item => item.seat === seat && item.verdict === "INCOMPLETE").length;
    state.phase = retries >= 2 || replay && !replay.passed ? "WAITING_VERIFIER" : "ACTIVE";
    return;
  }
  release(tx, ticket);
  const plan = fundedPlan(config, state, ticketArm(state, ticket), availableBudget(config, state));
  ticket.planEpoch = nextReady.epoch;
  ticket.panel = plan?.panel.map(item => item.principal) ?? [];
  ticket.tier = plan?.tier ?? selectPanel(nextReady.reviewers, ticketArm(state, ticket)).tier;
  state.phase = ticket.panel.length ? "ACTIVE" : "WAITING_VERIFIER";
  ticket.reason = ticket.panel.length ? null : "WAITING_VERIFIER";
  if (plan) track(state, ticket, plan.need);
}

const availableBudget = available;

function adjudicate(store, config, state, value) {
  requireThat(isRecord(value), "ADJUDICATION_REQUIRED", "Record the disputed rule clarification", 3);
  requireThat(value.contract === config.contractHash, "NEW_RUN", "Changed contracts require initialization", 3);
  const disputed = disputedRules(state);
  requireThat(typeof value.clarification === "string" && value.clarification.trim() &&
    Array.isArray(value.rules) && value.rules.length === disputed.length &&
    canonical(sorted(value.rules)) === canonical(disputed), "INVALID_ADJUDICATION", undefined, 3);
  const digest = store.putJSON(value);
  writeJSON(store.file("transactions", `adjudication-${state.rev}.json`), { evidence: digest, rules: disputed });
  state.splitStreak = 0;
}

export function resume(store, input) {
  const id = requestId(input);
  const result = store.mutate(id, ["resume", input], (config, state, tx) => {
    if (state.phase === "RELEASE_READY" && exists(store.file("transactions", "apply.json"))) {
      requireThat(
        input.noApplyRecovery !== true && process.env.EVOLVE_FEISHU_NO_APPLY_RECOVERY !== "1",
        "APPLY_RECOVERY_REQUIRED",
        "Explicit apply confirmation is required to recover an interrupted apply",
        3
      );
      return applyTransition(store, config, state);
    }
    if (finished.has(state.phase) || state.phase === "FINALIZING") return statusOf(config, state);
    const wasDeadlocked = state.phase === "PAUSED_DEADLOCK" || state.reason === "SPLIT_GENERATIONS";
    if (wasDeadlocked) adjudicate(store, config, state, input.adjudication);
    requireThat(input.adjudication == null || input.adjudication.contract === config.contractHash, "NEW_RUN", undefined, 3);
    const ready = readiness(input.preflight, state.readyEpoch + 1);
    state.readyEpoch = ready.epoch;
    state.readiness.push(ready);
    state.phase = "ACTIVE";
    state.reason = null;
    const ticket = state.tickets[state.activeTicket];
    if (ticket?.status === "VERIFYING") refreshPanel(config, state, tx, ticket);
    else if (ticket?.status === "SELECTED" && !ready.arms.some(item => item.id === ticket.arm &&
        item.principal === ticketArm(state, ticket).principal)) cancelOutstanding(config, state, tx, ticket);
    return statusOf(config, state);
  });
  return result.phase === "FINALIZING" ? completeRelease(store, id) : result;
}

function disputedRules(state) {
  return sorted(new Set(state.rounds.slice(-2).flatMap(round => splitRound(state.ledger, round.tickets))));
}

function statusOf(config, state) {
  const ticket = state.tickets[state.activeTicket];
  return { run: config.runId, contract: config.contractHash, mode: config.mode, phase: state.phase,
    reason: state.reason, round: state.round, attempts: state.nextAttempt, ...progress(state.archive, state.history, config),
    frontierCount: state.archive.front.length, currentTicket: ticket?.id ?? null, tier: ticket?.tier ?? null,
    missingEvidence: ticket?.status === "VERIFYING" ? ticket.panel.length ? expectedSeat(state, ticket) : "verifier-panel" : null,
    disputedRules: state.splitStreak >= 2 ? disputedRules(state) : [], usage: state.usage, remaining: available(config, state),
    reserved: state.reserved, release: { phase: state.phase, bundle: state.history[state.finalist]?.bundle ?? null },
  };
}

export function status(store) {
  return statusOf(store.config(), store.state());
}

export function exportReport(store) {
  const config = store.config();
  const state = store.state();
  const { archive } = state;
  const byProvider = record();
  for (const dispatch of state.dispatches) {
    const arm = state.readiness.find(ready => ready.epoch === dispatch.epoch).arms.find(item => item.id === dispatch.arm);
    const entry = byProvider[arm.provider] ?? { dispatches: 0, money: 0, activeMs: 0 };
    entry.dispatches += Number(dispatch.status !== "pending");
    entry.money += dispatch.money;
    entry.activeMs += dispatch.ms;
    byProvider[arm.provider] = entry;
  }
  const endpoint = config.release.endpoint;
  const currentIncumbent = endpointIncumbent(archive, state.history, config);
  let runningIncumbent = baselineOf(state);
  const orderedTickets = Object.values(state.tickets).sort((a, b) => a.ordinal - b.ordinal);
  const enrichedTickets = [];
  const ticketSummary = [];
  for (const ticket of orderedTickets) {
    const arm = ticketArm(state, ticket);
    const intent = ticket.intent ?? (ticket.ancestor ? "combine" : arm?.role === "reflective_diff" ? "exploit" : "explore");
    const selectedParent = ticket.parents.length ? primaryOf(state, ticket).artifact : null;
    const incumbentId = ticket.endpointIncumbent ?? runningIncumbent.artifact;
    const candidate = ticket.artifact ? state.history[ticket.artifact] : null;
    const parent = selectedParent ? state.history[selectedParent] : null;
    const endpointDelta = candidate?.vector && Number.isSafeInteger(candidate.vector[endpoint]) &&
      parent?.vector && Number.isSafeInteger(parent.vector[endpoint])
      ? candidate.vector[endpoint] - parent.vector[endpoint] : null;
    const route = candidate?.admissionRoute ?? (
      ticket.status === "ADMITTED"
        ? (endpointDelta !== null && endpointDelta > 0 ? "scalar_gain" : "pareto_frontier")
        : ["REJECTED", "INCOMPLETE", "CANCELLED"].includes(ticket.status) ? "none" : "unknown"
    );
    let archiveContribution = "none";
    if (ticket.status === "ADMITTED" && candidate?.vector && Number.isSafeInteger(candidate.vector[endpoint])) {
      if (candidate.vector[endpoint] > runningIncumbent.vector[endpoint]) {
        archiveContribution = "endpoint_gain";
        runningIncumbent = candidate;
      } else if (route === "cell_new" || route === "cell_better") {
        archiveContribution = "cell_improvement";
      } else {
        archiveContribution = "pareto_specialist";
      }
    }
    const derived = {
      intent,
      selectedParent,
      endpointIncumbent: incumbentId,
      endpointDelta,
      archiveContribution,
      admissionRoute: route,
    };
    enrichedTickets.push({ ...ticket, ...derived });
    ticketSummary.push({
      ticket: ticket.id,
      ordinal: ticket.ordinal,
      round: ticket.round,
      status: ticket.status,
      reason: ticket.reason,
      arm: ticket.arm,
      ...derived,
      parentUnits: candidate?.parentUnits ?? null,
      parentPatchBytes: candidate?.parentPatchBytes ?? null,
      evalRetries: ticket.evalRetries ?? 0,
      evalFailure: candidate?.evalFailure ?? null,
    });
  }
  return { ...statusOf(config, state), profile: config.profile, baseline: baselineOf(state),
    endpointIncumbent: {
      artifact: currentIncumbent.artifact,
      scalar: currentIncumbent.scalar,
      endpointScore: currentIncumbent.vector[endpoint],
    },
    finalist: state.history[state.finalist] ?? null, frontier: archive.front.map(id => state.history[id]),
    islands: archive.islands, lineage: historySorted(state), rounds: state.rounds,
    tickets: enrichedTickets, ticketSummary,
    votes: state.ledger, replays: state.replays, lessons: state.lessons, dispatches: state.dispatches, byProvider,
    repairs: state.repairUsed, applied: state.applied,
    hidden: state.hiddenReceipt ? { passed: store.readReceipt(state.hiddenReceipt, true).passed } : null };
}

function applyTransition(store, config, state, requested = null) {
  const finalist = state.history[state.finalist];
  requireThat(["RELEASE_READY", "APPLIED"].includes(state.phase) && finalist?.status === "ADMITTED" &&
    finalist.bundle && (!requested || requested === finalist.bundle) && state.hiddenReceipt,
  "RELEASE_NOT_READY", undefined, 3);
  const { manifest } = verifyBundleSnapshot(store, config, finalist.bundle);
  const sealed = store.readReceipt(state.hiddenReceipt, true);
  requireThat(sealed.passed && sealed.bundle === finalist.bundle && sealed.finalist === finalist.artifact &&
    sealed.contract === config.contractHash && sealed.evaluation.decision === "PASS" &&
    sealed.evaluation.artifact === finalist.artifact, "RELEASE_RECEIPT_MISMATCH", undefined, 3);
  if (state.phase !== "APPLIED") {
    state.applied = recoverApply(store, config, finalist, manifest, optionalFiles(config.scope));
    state.phase = "APPLIED";
    state.reason = null;
  }
  return { phase: "APPLIED", artifact: finalist.artifact, changedPaths: manifest.files.map(delta => delta.path) };
}

export function apply(store, input) {
  requireThat(isHash(input?.bundle), "INVALID_BUNDLE");
  requireThat(
    process.env.EVOLVE_FEISHU_BLOCK_APPLY !== "1",
    "APPLY_CONFIRMATION_REQUIRED",
    "Explicit Feishu apply confirmation is required before applying a bundle",
    3
  );
  const approvedBundle = (process.env.EVOLVE_FEISHU_APPROVED_BUNDLE || "").trim();
  if (approvedBundle) {
    requireThat(
      input.bundle === approvedBundle,
      "BUNDLE_APPROVAL_MISMATCH",
      "Requested bundle does not match the approved Feishu confirmation digest",
      3
    );
  }
  return store.mutate(requestId(input), ["apply", input], (config, state) => applyTransition(store, config, state, input.bundle));
}

export { recoverApply };
