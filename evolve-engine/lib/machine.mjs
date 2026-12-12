import { planCritique,validateCritique } from "./critique.mjs";
import { schedule,recordTrust,recomputeTrust,forecastGain,canIntegrate,escapeAllowance } from "./policy.mjs";
import { pairKey,pairState,mechanism } from "./crossover.mjs";
import { deriveRewards, POLICY_REVISION } from "./audit.mjs";
import { calibrationSample } from "./fidelity.mjs";
import { retrieve } from "./evidence.mjs";
import { mergeSamples } from "./descriptors.mjs";
import { armNeed, addNeeds, calls, publicNeed, unionNeed, track, release, fundPanel, fundProposal, duplicateReason } from "./planning.mjs";
import { workerBrief } from "./brief.mjs";
import { roster } from "./dispatch.mjs";
import { abandonReviews, activeTicketIds, syncActive, spending } from "./accounting.mjs";
import { observedGain, utility, selectIncumbent, isReleaseEligible } from "./objectives.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  EngineError, SCALE, canonical, compare, fromQ, hash, isHash, isId, isNatural, isRecord, parseJSON, record,
  requireThat, sorted, weightedDraw,
} from "./canonical.mjs";
import {
  BUDGET_KEYS, ambiguity, combinedId, crystallize, fits,
  eligibleProposer, readiness, validateFocus, validateInputs, zeroBudget,
} from "./contract.mjs";
import {
  artifactHash, capture, entriesByPath, materialize, outsideRepo,
} from "./snapshot.mjs";
import { inspectChanges, mergeFile, optionalFiles, unitContents } from "./scope.mjs";
import { fingerprints, preNovelty, smallEdit } from "./novelty.mjs";
import {
  admit, materialProgress, openingArchive, rewardReference, marginalContribution, qualificationRoute, distill, eligiblePairs, emptyArchive, endpointIncumbent,
  envelope, finalist, parentProbabilities, paretoTarget, progress, rebuild, scratchpad,
} from "./archive.mjs";
import { assignCredit, chooseOperators, reward } from "./bandit.mjs";
import {
  attributionBlock, evaluateBaseline, evaluateCandidate, evaluateRelease, evaluationContext, validateRunners,
  verifyBundleSnapshot, verifyEvaluation,
} from "./evaluate.mjs";
import {
  authenticateDispatch, currentVotes, expectedSeat, panelBudget, researchCard, reviewBrief, selectPanel,
  splitRound, validateVote, issueReview, verifierOperation,
} from "./verify.mjs";
import { Store, Transaction, atomicWrite, recoverApply, withLock, writeJSON } from "./store.mjs";
import {
  buildScoreSummary, createInitProgressTracker, formatCoordDelta, formatCoordValue, logEvent,
  objectiveBreakdown, paretoSnapshot, readRunLog, researchCardsForTicket, shortCandidateTag,
  writeRoundProgress,
} from "./logger.mjs";

const MAX_RESEARCH_PER_TICKET = 3;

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
  return path.join(process.env.ALL_IN_1_SWARM_DIR || path.join(os.homedir(), ".local", "share", "all-in-1-swarm"), "state", "evolve");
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
  return { version: config.version, ...(config.version===3 ? {schema_version:3,policyRevision:POLICY_REVISION} : {}), config: config.contractHash, rev: 0, phase: "ACTIVE", reason: null,
    round: 0, nextAttempt: 0, readyEpoch: ready.epoch, readiness: [ready], activeTicket: null,
    tickets: record(), history: record([[baseline.artifact, baseline]]), archive: emptyArchive(baseline.artifact, config),
    dispatches: [], ledger: [], replays: [], lessons: [], rounds: [], usage: zeroBudget(),
    reserved: { ...config.limits.hiddenReserve }, lastCheckpoint: { round: 0, best: 0, hv: 0 },
    splitStreak: 0, repairUsed: [], finalist: null, hiddenReceipt: null, applied: null, requests: record(),
    clock: { activeMs: 0, activeSinceUtcMs: null, observedUtcMs: 0 } };
}

export function compileInit(repo,input,{run,seed=input.config?.seed}={}) {
  requireThat(isRecord(input.config) && Array.isArray(input.config.scope) && isRecord(input.config.evaluation),
    "INVALID_INIT","See schema init");
  if (input.inputs && input.config.inputs)
    requireThat(canonical(input.inputs)===canonical(input.config.inputs),"CONFLICT","Two different private manifests");
  const ready = readiness(input.preflight, 1, input.config.schema_version ?? input.config.version);
  const privateInputs = input.config.inputs ?? input.inputs;
  const optional = optionalFiles(input.config.scope);
  const frozen = capture(repo, input.config.inventory, { optional, version:input.config.schema_version ?? input.config.version });
  const config = crystallize({ ...input.config, inputs:privateInputs, seed }, {
    repo, baseline: frozen.hash, ready, runId: run,
  });
  validateInputs(config, privateInputs);
  validateRunners(repo, config, privateInputs);
  unitContents(config.scope, frozen.entries, digest => frozen.blobs.get(digest), { baseline: true });
  return {config,ready,privateInputs,frozen};
}

function initContext(options,input) {
  const id = requestId(input);
  requireThat(options?.repo && isRecord(input.config), "INVALID_INIT");
  const gate = ambiguity(input.config.interview);
  requireThat(gate.passed, "INTERVIEW_REQUIRED", "Resolve the crystallization checklist", 2, gate);
  const location = locate(options.repo, options.stateDir);
  const digest = hash("request", ["init", input]);
  const requested = options.run ?? input.config.runId;
  if (requested !== undefined) runStore(location.project, requested);
  const index = path.join(location.project, `.init-${hash("init-request", id)}.json`);
  return {id,location,digest,requested,index};
}

export function planInit(options,input) {
  const {id,location,requested,index,digest}=initContext(options,input);
  const previous=exists(index) ? read(index) : null;
  requireThat(!previous || previous.input===digest && (!requested || previous.run===requested),"CONFLICT",undefined,3);
  const run=requested ?? previous?.run;
  if(run) {
    const store=runStore(location.project,run);
    if(exists(store.file("state.json"))) {
      requireThat(store.state().requests[id]?.inputHash===digest,"CONFLICT","Run ID already exists",3);
      store.inputs();
      store.verifyState(store.config(),store.state());
      return {config:store.config()};
    }
  }
  const plan=compileInit(location.repo,input,{run,seed:previous?.seed ?? input.config.seed});
  if(run) {
    const store=runStore(location.project,run);
    if(exists(store.file("config.json"))) requireThat(previous && store.config().contractHash===plan.config.contractHash,"CONFLICT",undefined,3);
  }
  return plan;
}

export function init(options,input) {
  const {id,location,digest,requested,index}=initContext(options,input);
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
      store.inputs();
      if (store.config().version===3) store.verifyState(store.config(),store.state());
      return store.json(cached.resultHash);
    }
    const {config,ready,privateInputs,frozen}=compileInit(location.repo,input,bootstrap);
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
    state.privateDigest=hash("private-inputs",privateInputs);
    const tx = new Transaction(store, state, id, digest);
    const initTracker = createInitProgressTracker(store, config);
    initTracker.complete("freeze_baseline", `${frozen.entries.length} files frozen`);
    const cCoord = combinedCoordOf(config);
    const cId = combinedId(config);
    const evaluation = evaluateBaseline(evaluationContext(store, config, privateInputs, tx), baseline, (stage, info) => {
      if (stage === "baseline_screen_start") {
        initTracker.start("baseline_screen", `${info.cases.length} anchor case(s) · ${info.cases.slice(0, 2).join(", ")}`);
      } else if (stage === "baseline_screen_fail") {
        initTracker.fail("baseline_screen", String(info.error || "FAILED"));
      } else if (stage === "baseline_screen_done") {
        const q = info.vector?.[cId];
        initTracker.complete("baseline_screen", Number.isSafeInteger(q) ? `PASS · ${formatCoordValue(q, cCoord)}` : "PASS");
      } else if (stage === "baseline_validation_start") {
        initTracker.start("baseline_validation", `${info.cases.length} validation case(s) · ${info.cases.slice(0, 2).join(", ")}`);
      } else if (stage === "baseline_validation_done") {
        const scorePart = Number.isSafeInteger(info.scalar) ? formatCoordValue(info.scalar, cCoord) : info.decision;
        if (info.decision === "PASS") initTracker.complete("baseline_validation", `PASS · ${scorePart}`);
        else initTracker.fail("baseline_validation", `${info.decision}`);
      }
    });
    requireThat(evaluation.decision === "PASS" && evaluation.correct, evaluation.decision,
      "Baseline did not produce complete, passing public evidence", 4);
    saveEvaluation(store, baseline, evaluation);
    baseline.status = "ADMITTED";
    rebuild(state.archive, state.history, config);
    state.lastCheckpoint = { round: 0, ...progress(state.archive, state.history, config) };
    const response = { run: config.runId, baseline: config.baseline, contract: config.contractHash, phase: state.phase };
    state.requests[id] = { inputHash: digest, resultHash: store.putJSON(response) };
    const baseInstances = extractReceiptInstances(store, evaluation.receipts?.slice(1) ?? []);
    const baseScores = buildScoreSummary(config, state, baseline, null, { validation: { instances: baseInstances } });
    const baseObjText = baseScores.objectives.length > 1
      ? ` · ${baseScores.objectives.filter(o => o.id !== cId).slice(0, 3).map(o => `${o.id}=${o.display}`).join(", ")}`
      : "";
    initTracker.finish(`Baseline C0: ${baseScores.validationDisplay}${baseObjText}`);
    logEvent(store, config, state, {
      event: "baseline_evaluated",
      round: 0,
      iteration: 0,
      artifact: baseline.artifact,
      status: "ADMITTED",
      scores: baseScores,
      pareto: paretoSnapshot(config, state),
    });
    store.commit(config,state);
    tx.clean();
    return response;
  });
}

const latest = state => {
  const ready=state.readiness.at(-1);
  if(state.version<3) return ready;
  const verified=x=>x.state==="READY";
  return {...ready,arms:ready.arms.filter(verified),reviewers:ready.reviewers.filter(verified)};
};
function ticketResearchIds(ticket) {
  const ids = [];
  if (ticket?.researchDispatch) ids.push(ticket.researchDispatch);
  for (const id of ticket?.researchDispatches ?? []) {
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}
function ticketResearchDispatches(state, ticket) {
  const ids = new Set(ticketResearchIds(ticket));
  return state.dispatches.filter(item => ids.has(item.id));
}
function extractReceiptInstances(store, receiptIds) {
  const out = record();
  for (const id of receiptIds ?? []) {
    try {
      const rec = store.readReceipt(id);
      for (const row of rec.results ?? []) {
        for (const [k, v] of Object.entries(row.instances ?? {})) {
          if (Number.isSafeInteger(v)) out[k] = v;
        }
      }
    } catch {
      // ignore unreadable receipts
    }
  }
  return Object.keys(out).length ? out : null;
}
const combinedCoordOf = config => config.evaluation.coords.find(c => c.id === combinedId(config));

function makeEvalProgressWriter(store, config, state, ticket, arm, candTag, cCoord, evalStarted) {
  const who = arm?.model || arm?.principal || "proposer";
  return (stage, info) => {
    if (stage === "guard_start") {
      writeRoundProgress(store, config, state, {
        currentStepId: "evaluate",
        stepStartedAtMs: evalStarted,
        headline: `Round ${state.round + 1}: Evaluating ${candTag} (${who}) — Guard Invariants`,
        evalSubstep: `${candTag} (${who}): [1/4] Guard invariants (${info.cases.length} anchor case)`,
      });
    } else if (stage === "parent_screen_start") {
      writeRoundProgress(store, config, state, {
        currentStepId: "evaluate",
        stepStartedAtMs: evalStarted,
        headline: `Round ${state.round + 1}: Evaluating ${candTag} (${who}) — Parent Minibatch`,
        evalSubstep: `${candTag} (${who}): [2/4] Parent reflection screen (${info.cases.length} case)`,
      });
    } else if (stage === "candidate_screen_start") {
      const pText = Number.isSafeInteger(info.parentScalar) ? ` (parent=${formatCoordValue(info.parentScalar, cCoord)})` : "";
      writeRoundProgress(store, config, state, {
        currentStepId: "evaluate",
        stepStartedAtMs: evalStarted,
        headline: `Round ${state.round + 1}: Evaluating ${candTag} (${who}) — Candidate Minibatch`,
        evalSubstep: `${candTag} (${who}): [3/4] Candidate reflection screen${pText}`,
      });
    } else if (stage === "validation_start") {
      const mb = info.minibatch;
      const mbPart = mb && Number.isSafeInteger(mb.parentScalar) && Number.isSafeInteger(mb.candidateScalar)
        ? `Subsample ${formatCoordValue(mb.parentScalar, cCoord)} -> ${formatCoordValue(mb.candidateScalar, cCoord)} (${formatCoordDelta(mb.candidateScalar - mb.parentScalar, cCoord)})`
        : "Subsample PASS";
      writeRoundProgress(store, config, state, {
        currentStepId: "evaluate",
        stepStartedAtMs: evalStarted,
        headline: `Round ${state.round + 1}: Evaluating ${candTag} (${who}) — Full Public Validation`,
        evalSubstep: `${candTag} (${who}): [4/4] Full validation (${mbPart})`,
      });
    }
  };
}
const ticketArm = (state, ticket) => {
  const dispatch = state.dispatches.findLast(item => item.ticket === ticket.id && item.arm === ticket.arm);
  return state.readiness.find(item => item.epoch === dispatch.epoch).arms.find(item => item.id === dispatch.arm);
};
const reviewers = (state, ticket) => {
  const available = state.readiness.find(item => item.epoch === ticket.planEpoch)?.reviewers ?? [];
  return ticket.panel.map(id => available.find(item => item.principal === id));
};
const available = (config, state) => record(BUDGET_KEYS.map(key =>
  [key, Math.max(0, config.limits[key] - state.usage[key] - state.reserved[key])]));
const hiddenContext = (config, state) => ({
  evalCalls: config.limits.hiddenReserve.evalCalls, dispatches: config.limits.hiddenReserve.dispatches,
  money: config.limits.hiddenReserve.money, activeMs: config.limits.hiddenReserve.activeMs,
});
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
  if (config.release.publicTarget !== null && best!=null && best >= config.release.publicTarget &&
      (config.version>=3 ? finalist(state.archive,state.history,config) : state.archive.admitted.length>1)) return "PUBLIC_TARGET";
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
  if((ticket.cross?.level ?? ticket.repairLevel)===3) return {snapshot:primaryOf(state,ticket).snapshot,permitted:sorted(new Set(units.flat()))};
  const snapshot = unionSnapshot(store, config, { units, ancestorSnapshot: state.history[ticket.ancestor].snapshot,
    parentSnapshots: ticket.parents.map(id => state.history[id].snapshot) });
  return { snapshot, permitted: sorted(new Set(units.flat())) };
}

export function bestPair(store, config, state, count=1) {
  const ready=latest(state);
  const room=available(config,state);
  const escape=config.version===3 && escapeAllowance(config,state,count)>0;
  if(config.version===3 && config.mode==="optimize" && !escape) return null;
  const pairs = eligiblePairs(state.archive, state.history, config,
    (a, b) => pairFacts(store, config, state, a.artifact, [b.artifact])[0]);
  for (const { parents, ancestor, units } of pairs) {
    const cross=config.version===3 ? mechanism({parents,ancestor},parents.map(id=>state.history[id]),units) : null;
    if(cross) {
      const sources=parents.map(id=>state.tickets[state.history[id].ticket]).filter(Boolean);
      cross.contributors=sorted(new Set([...cross.contributors,...sources.flatMap(t=>repairExclusions(state,t))]));
    }
    if(cross && !ready.arms.some(arm=>canIntegrate(state,arm,cross) &&
        fundProposal(config,ready.reviewers,arm,cross,room))) continue;
    if(cross?.level===3) return cross;
    try {
      const snapshot = unionSnapshot(store, config, { units, ancestorSnapshot: state.history[ancestor].snapshot,
        parentSnapshots: parents.map(id => state.history[id].snapshot) });
      const newModes = store.inputs().newModes;
      inspectChanges(config.scope, store.snapshot(config.baseline), store.snapshot(snapshot), id => store.blob(id),
        { version:config.version, newModes, patch: false });
      return cross ?? { parents, ancestor };
    } catch (error) {
      if (!(error instanceof EngineError) || error.exit === 3) throw error;
    }
  }
  return null;
}

function reviewAuthor(state,ticket) {
  return {...ticketArm(state,ticket),critic:ticket.critic,
    contributors:[...(ticket.exclusions ?? []),...(ticket.cross?.contributors ?? []),
      ...ticketResearchDispatches(state,ticket).map(d=>state.readiness.find(r=>r.epoch===d.epoch).arms.find(a=>a.id===d.arm).principal)]};
}

function repairExclusions(state,ticket) {
  const author=reviewAuthor(state,ticket);
  return sorted(new Set([author.principal,author.critic,...author.contributors].filter(Boolean)));
}

function currentProposer(state,ticket) {
  return currentArm(state,ticketArm(state,ticket));
}

function currentArm(state,previous) {
  const keys=["id","principal","family","transport","model","effort","serviceTier","billingPool","cliVersion"];
  return latest(state).arms.find(a=>keys.every(k=>a[k]===previous[k]) &&
    a.maxMoney<=previous.maxMoney && a.maxMs<=previous.maxMs);
}

function fundedPlan(config,state,author,room,initial) {
  return fundPanel(config,latest(state).reviewers,author,room,initial);
}

function dispatch(state, ticket, arm, seq = 0) {
  const id = seq === 0 ? hash("dispatch", [ticket.id, arm.id]) : hash("dispatch", [ticket.id, arm.id, seq]);
  const item = { id, ticket: ticket.id, ordinal: ticket.ordinal,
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
    if (value.gradients) return {artifact:parent.artifact,evidence:retrieve(value.gradients.filter(x=>
      x.artifact===parent.artifact && x.participant==="candidate").map(x=>({...x,participant:"parent"})),1536)};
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
  requireThat(!ticket.requiresPreflight,"PREFLIGHT_REQUIRED","Resume with current readiness before dispatching",3);
  const { snapshot, permitted } = startingPoint(store, config, state, ticket);
  const arm = ticketArm(state, ticket);
  const repair = ticket.repairOf ? state.history[ticket.repairOf] : null;
  const researchList = ticketResearchDispatches(state, ticket);
  const prior = researchList.findLast(item => item.status === "pending") ?? researchList.at(-1) ?? null;
  const settledCards = researchList.filter(item => item.card).map(item => ({ receipt: item.card, ...store.json(item.card) }));
  const proposer = state.dispatches.findLast(item => item.ticket === ticket.id && item.arm === ticket.arm);
  if(config.version===3 && proposer.status==="pending" && prior?.status!=="pending") proposer.handedOff=true;
  const parents = ticket.parents.map(id => state.history[id]);
  const primary = primaryOf(state, ticket);
  const focus = permitted ?? sorted(new Set(parents.flatMap(parent =>
    config.version >= 2 ? (parent.parentUnits ?? parent.units) : parent.units)));
  const isV2 = config.version >= 2;
  const incumbent = isV2 ? endpointIncumbent(state.archive, state.history, config) : null;
  const distillRecommended = isV2 && ticket.intent === "exploit" &&
    primary.changedBytes > config.profile.exploitMaxPatchBytes;
  return {
    ticket: { ...ticket },
    workspaceSeed: store.workspace(ticket.id, snapshot),
    ...(config.version===3 ? {permissions:{codexSandbox:"workspace-write",codingMode:"edit"}} : {}),
    ...(config.version===3 ? {gradients:retrieve(state.gradients ?? [],1536),cross:ticket.cross ?? null,
      prediction:ticket.predictedGain,critique:ticket.critique ?? null} : {}),
    workerBrief: workerBrief(config,ticket,arm,config.scope.filter(u=>!permitted || permitted.includes(u.id))),
    roster: config.version===3 ? roster(latest(state)) : latest(state).arms.map(({provider,model,role,id})=>({provider,model,role,id,state:"READY"})),
    brief: { goal: config.goal, arm, operation: proposer.id, target: ticket.target, parents: ticket.parents,
      ancestor: ticket.ancestor, startingSnapshot: snapshot, scope: config.scope.filter(unit => !permitted || permitted.includes(unit.id)),
      invariants: config.evaluation.invariants, lessons: scratchpad(state.lessons, focus),
      publicEvidence: isV2 ? compactPublicEvidence(store, parents) : parents.map(parent => parent.eval ? { artifact: parent.artifact,
        evidence: publicContext(store, parent.eval) } : { artifact: parent.artifact, evidence: [] }),
      repair: repair ? { artifact: repair.artifact, bundle: repair.bundle,
        findings: state.ledger.filter(vote => vote.bundle === repair.bundle && vote.verdict === "VETO")
          .flatMap(vote => vote.findings.filter(item => item.kind === "hard")) } : null,
      research: settledCards.length ? store.json(settledCards.at(-1).receipt) : null,
      ...(isV2 ? {
        researchCards: settledCards,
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

function portfolio(store,config,state,count) {
  const room=available(config,state);
  const arms=latest(state).arms;
  const pair=arms.some(a=>a.role==="combine") ? bestPair(store,config,state,count) : null;
  const judges=latest(state).reviewers;
  return schedule(config,state,arms,count,(arm,pair)=>fundProposal(config,judges,arm,pair,room),
    needs=>fits(addNeeds(needs),room),pair);
}

function selectTransition(store, config, state, tx, { parallel = false, action = null } = {}) {
  const inFlightIds = activeTicketIds(state);
  if (!parallel && inFlightIds.length) {
    const ticket = state.tickets[inFlightIds[0]];
    return ticket.status === "SELECTED" && ["ACTIVE", "WAITING_VERIFIER"].includes(state.phase) ? proposalBrief(store, config, state, ticket) :
      ticketResult(ticket, { seat: expectedSeat(state, ticket), phase: state.phase });
  }
  requireThat(["ACTIVE", "WAITING_VERIFIER"].includes(state.phase), "RUN_NOT_ACTIVE", state.phase, 3);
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
  const exclusions=pending && config.version===3 ? repairExclusions(state,pending) : [];
  const affordable = batch => fundedPlan(config, state, {...batch[0],contributors:exclusions}, remaining,
    addNeeds([publicNeed(config), ...batch.map(armNeed)])) !== null;
  let choice = null;
  if (pending) {
    const prior = ticketArm(state, pending);
    const eligible=arm=>repairAllowed(config,state,arm) && affordable([arm]);
    const arm = arms.find(arm => arm.id === prior.id && eligible(arm)) ??
      arms.find(arm => arm.role === prior.role && eligible(arm));
    if (arm) choice = { arm, research: null, pair: null,
      escape:config.version===3 && config.mode==="optimize" && arm.role!=="reflective_diff" };
    else {
      pending.status = "REJECTED";
      pending.reason = "REPAIR_UNAVAILABLE";
    }
  }
  const repairing = Boolean(choice);
  const isV2 = config.version >= 2;
  const incumbent = isV2 ? endpointIncumbent(state.archive, state.history, config) : null;
  let forceExploit = false;
  if (!choice && config.version===3) {
    if(action?.escape && !escapeAllowance(config,state,1)) action=null;
    choice=action ?? portfolio(store,config,state,1)[0];
  }
  if (!choice && config.version===2) {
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
        weightedDraw({ explore: exploreFrac, exploit: SCALE - exploreFrac }, config.seed, upcomingId, "intent", config.version);
      forceExploit = draw === "exploit";
    }
  }
  if (!choice && config.version!==3) {
    const historicalArms = state.readiness.flatMap(ready => ready.arms);
    const inFlightTickets = inFlightIds.map(id => state.tickets[id]).filter(Boolean);
    const inFlightArms = inFlightTickets.map(t => t.arm);
    const inFlightFamilies = inFlightTickets.map(t => ticketArm(state, t)?.family).filter(Boolean);
    choice = chooseOperators({ arms, historicalArms, dispatches: state.dispatches, tickets: state.tickets,
      rounds: state.rounds, ordinal: state.nextAttempt, round: state.round, profile: config.profile,
      pair: bestPair(store, config, state), affordable, version: config.version, forceExploit,
      inFlightArms, inFlightFamilies });
  }
  if (!choice) return { phase: state.phase, reason: arms.some(arm => !["research", "combine"].includes(arm.role))
    ? "UNFUNDED_PATH" : "NO_READY_PROPOSER", closeRound: config.version===3 || arms.some(arm => !["research", "combine"].includes(arm.role)) };
  const { arm, research, pair } = choice;
  const contributors=repairing ? exclusions : research && config.version===3 ? [research.principal] : pair?.contributors;
  const plan = fundedPlan(config, state, {...arm,contributors}, remaining, addNeeds([publicNeed(config,pair), armNeed(arm),
    ...(pair?.level===1 ? [unionNeed(config)] : []),
    ...(research ? [armNeed(research)] : [])]));
  requireThat(plan,"UNFUNDED_PATH",undefined,5);
  const ordinal = state.nextAttempt++;
  const id = hash("ticket", [config.contractHash, ordinal]);
  const island = repairing ? pending.island : choice.island ?? ordinal % config.profile.islands;
  const intent = isV2
    ? (repairing ? pending.intent : pair ? "combine" : arm.role === "reflective_diff" ? "exploit" : "explore")
    : null;
  const parents = repairing ? pending.parents : pair?.parents ?? (choice.parent ? [choice.parent] : null) ??
    (isV2 && forceExploit ? [incumbent.artifact] :
      [weightedDraw(parentProbabilities(state.archive, state.history, config, island), config.experimentKey ?? config.seed, config.version>=3 ? ordinal : id, "parent", config.version)]);
  const parent = state.history[parents[0]];
  const target = repairing ? pending.target : choice.target ?? (isV2 && forceExploit ? config.release.endpoint :
    arm.role === "pareto_explore" ? paretoTarget(state.archive, state.history, config, parent) : combinedId(config));
  const ticket = { id, ordinal, label:"C"+(ordinal+1), round: state.round, island, root: repairing ? pending.root : id,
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
  if(config.version===3) {
    if(repairing) {
      ticket.exclusions=exclusions;
      ticket.repairLevel=pending.cross?.level ?? null;
    }
    if(state.rewardBase?.round!==state.round)
      state.rewardBase={round:state.round,...rewardReference(state.archive,state.history)};
    ticket.predictedGain=forecastGain(config,state,arm);
    ticket.fidelity="F0";
    ticket.blindPanel=true;
    ticket.calibration=(state.calibration ?? []).filter(row=>row.length===3).map(row=>row.slice(0,2));
    if (choice.escape) {
      requireThat(escapeAllowance(config,state,0)>0,"ESCAPE_QUOTA_EXCEEDED",undefined,3);
      ticket.escape=true;
      state.escapes=(state.escapes ?? 0)+1;
    }
    if(config.mode==="optimize" && !choice.escape)
      ticket.editBudget={maxUnits:config.profile.exploitMaxUnits,maxPatchBytes:state.trust?.radius ?? config.profile.exploitMaxPatchBytes};
    if (pair) {
      ticket.cross=pair;
      ticket.pairKey=pairKey(pair.parents);
      pairState(state.archive,pair.parents,"reserve");
    }
  }
  track(state, ticket, plan.need);
  if (repairing) {
    state.repairUsed.push(ticket.root);
    pending.status = "REJECTED";
  }
  if (pair && config.version!==3) state.archive.usedPairs.push(pair.parents);
  for (const parent of new Set(parents)) state.archive.offspring[parent] = (state.archive.offspring[parent] ?? 0) + 1;
  if (research) ticket.researchDispatch = dispatch(state, ticket, research).id;
  const issued=dispatch(state, ticket, arm);
  if(config.version===3) issued.handedOff=!research;
  state.tickets[id] = ticket;
  syncActive(state);
  const slotNum = current.filter(t => !t.repairOf).length + (repairing ? 0 : 1);
  logEvent(store, config, state, {
    event: "ticket_selected",
    ticketObj: ticket,
    parentLabels: parents.map(pid => shortCandidateTag(state, pid)),
    parentScoreDisplay: formatCoordValue(parent?.scalar, combinedCoordOf(config)),
    slotInfo: repairing ? "repair" : `${slotNum}/${config.profile.slots}`,
    researchScheduled: Boolean(research),
  });
  writeRoundProgress(store, config, state, {
    currentStepId: "propose",
    headline: `Round ${state.round + 1}: Proposers working (${activeTicketIds(state).length}/${config.profile.slots} slot${config.profile.slots === 1 ? "" : "s"})`,
    currentDetail: research
      ? `Slot ${slotNum}: awaiting @web-researcher before ${arm.model || arm.principal}`
      : `Slot ${slotNum}: ${arm.model || arm.principal} (${intent ?? arm.role}) editing isolated workspace`,
  });
  return proposalBrief(store, config, state, ticket);
}

// Assess the deterministic union before handing a workspace to an integrator.
function prepareCross(store,result) {
  const ticket=result.ticket;
  if(ticket?.cross?.level!==1) return result;
  const request=hash("union-screen",ticket.id);
  return store.mutate(request,["union",ticket.id],(config,state,tx)=>{
    const active=state.tickets[ticket.id];
    requireThat(active.status==="SELECTED","UNEXPECTED_TICKET");
    const {snapshot}=startingPoint(store,config,state,active);
    const union={artifact:artifactHash(config.baseline,snapshot),snapshot};
    const need=unionNeed(config);
    const ctx=evaluationContext(store,config,store.inputs(),tx,ticket.id);
    return tx.evaluate(active,need,()=>{
      const out=attributionBlock(ctx,union);
      if(out.error) return out;
      const reference=[];
      for(const id of [active.ancestor,...active.parents]) {
        const record=state.history[id];
        if(config.evaluation.tier==="deterministic") reference.push(record.scalar);
        else {
          const item=attributionBlock(ctx,record);
          if(item.error) return item;
          if(!item.correct) out.correct=false;
          reference.push(item.score);
          out.receipts.push(...item.receipts);
        }
      }
      return {...out,reference};
    },(out,state,active,_candidate,tx)=>{
        release(tx,active,need);
        if(out.error) return finish(config,state,tx,active,"INCOMPLETE",out.error);
        Object.assign(active.cross,{...out,score:out.correct ? out.score : null,union:snapshot,receipt:out.receipts[0],basis:"validation",
          level:out.correct && out.score>Math.max(...out.reference.slice(1))?1:2});
        return proposalBrief(store,config,state,active);
      });
  });
}

export function selectTicket(store, input) {
  const result=store.mutate(requestId(input), ["select", input],
    (config, state, tx) => selectTransition(store, config, state, tx, { parallel: input.parallel === true }));
  return prepareCross(store,result);
}

export function selectBatch(store, input) {
  const result=store.mutate(requestId(input), ["select-batch", input], (config, state, tx) => {
    const requested = input.count === undefined ? config.profile.slots : input.count;
    requireThat(Number.isSafeInteger(requested) && requested >= 1 && requested <= config.profile.slots,
      "INVALID_BATCH_COUNT");
    const selected = [];
    const slotsLeft=config.profile.slots-roundTickets(state).filter(t=>!t.repairOf).length;
    const actions=config.version===3 && !roundTickets(state).some(t=>t.status==="REPAIRABLE")
      ? portfolio(store,config,state,Math.min(requested,slotsLeft,config.limits.attempts-state.nextAttempt)) : [];
    let stopInfo = null;
    for (let i = 0; i < requested; i++) {
      const res = selectTransition(store, config, state, tx, { parallel: true,action:actions[i] });
      if (res.ticket) selected.push(res);
      else {
        stopInfo = res;
        break;
      }
    }
    return {
      round: state.round,
      slots: config.profile.slots,
      activeCount: activeTicketIds(state).length,
      selected,
      ...(stopInfo ? { stopped: stopInfo } : {}),
    };
  });
  result.selected=result.selected.map(x=>prepareCross(store,x));
  return result;
}

export function requestResearch(store, input) {
  return store.mutate(requestId(input), ["request-research", input], (config, state, tx) => {
    const ticket = state.tickets[input.ticket];
    requireThat(ticket && activeTicketIds(state).includes(ticket.id) && ticket.status === "SELECTED" &&
      ["ACTIVE", "WAITING_VERIFIER"].includes(state.phase), "UNEXPECTED_TICKET", undefined, 3);
    const query = typeof input.query === "string" ? input.query.trim() : "";
    requireThat(query.length > 0 && Buffer.byteLength(query) <= 2048, "INVALID_RESEARCH_QUERY");
    const existing = ticketResearchDispatches(state, ticket);
    requireThat(existing.length < MAX_RESEARCH_PER_TICKET, "RESEARCH_LIMIT_PER_TICKET", undefined, 3);
    const readyArms = latest(state).arms.filter(arm => arm.role === "research" && arm.transport === "native");
    requireThat(readyArms.length > 0, "NO_RESEARCH_ARM", "No native @web-researcher arm in current preflight", 3);
    const remaining = available(config, state);
    const chosen = (input.arm ? readyArms.find(arm => arm.id === input.arm) : null) ??
      readyArms.find(arm => fits(armNeed(arm), remaining));
    requireThat(chosen && fits(armNeed(chosen), remaining), "UNFUNDED_PATH", undefined, 5);
    const item = dispatch(state, ticket, chosen, existing.length);
    track(state, ticket, armNeed(chosen));
    if (!ticket.researchDispatch) ticket.researchDispatch = item.id;
    else {
      ticket.researchDispatches = [...new Set([...ticketResearchIds(ticket), item.id])];
    }
    if(config.version===3) requireThat(replanPending(config,state,tx,ticket),"UNFUNDED_PATH","Independent verification required",5);
    const bottleneck = typeof input.bottleneck === "string" && input.bottleneck.trim()
      ? input.bottleneck.trim() : ticket.target;
    logEvent(store, config, state, {
      event: "research_requested",
      ticketObj: ticket,
      query,
      bottleneck,
    });
    writeRoundProgress(store, config, state, {
      currentStepId: "propose",
      headline: `Round ${state.round + 1}: @web-researcher searching external references`,
      currentDetail: `Ticket #${ticket.ordinal + 1} lookup: "${query.slice(0, 80)}"`,
    });
    return {
      ticket: ticket.id,
      researchTask: { operation: item.id, arm: chosen, bottleneck, query },
      activeResearchCount: existing.length + 1,
    };
  });
}

function settle(tx, state, ticket, item, arm, receipt, response) {
  requireThat(item?.status === "pending", "CONFLICT", "Dispatch is already settled", 3);
  Object.assign(item, authenticateDispatch(tx.store.inputs().coordinatorKey, receipt, {
    operation: item.id, worker: arm, response,
  }));
  if (state.version===3) item.proof=tx.store.receipt({dispatch:receipt,response},true);
  release(tx, ticket, armNeed(arm));
  tx.charge({ dispatches: 1, money: item.money, activeMs: item.ms });
}

function credit(config, state, ticket, candidate, status = null) {
  const proposer = state.dispatches.findLast(d => d.ticket === ticket.id && d.arm === ticket.arm);
  const researchers = ticketResearchDispatches(state, ticket);
  const evaluated = ticket.artifact ? state.history[ticket.artifact] : null;
  if(config.version===3) {
    deriveRewards(config,state,true);
    if(config.mode==="optimize" && ticket.editBudget && ["ADMITTED","REJECTED"].includes(status)
        && evaluated?.ticket===ticket.id && Number.isSafeInteger(evaluated.scalar) && evaluated.eval) {
      const gain=status==="ADMITTED" && isReleaseEligible(candidate,config)
        ? observedGain(candidate,primaryOf(state,ticket),config) : 0;
      recordTrust(state,ticket,config,gain);
    }
    return;
  }
  const infraIncomplete = status === "INCOMPLETE" && (
    !evaluated || !Number.isSafeInteger(evaluated.scalar) ||
    /^(?:EVALUATOR_|RUNNER_|PROVIDER_|INTERRUPTED|INVALID_(?:JSON|EVALUATOR|RUBRIC)|MISSING_)/.test(ticket.reason ?? "")
  );
  if (config.version >= 2 && infraIncomplete) {
    if (proposer) proposer.reward = null;
    for (const r of researchers) r.reward = null;
    return;
  }
  const scored = status === "ADMITTED" ? candidate :
    (config.version >= 2 && status === "INCOMPLETE" && !infraIncomplete ? evaluated : null);
  const amount = reward(scored, ticket.parents.map(id => state.history[id]), baselineOf(state), config);
  const assistedList = researchers.filter(r => Boolean(r.card));
  const shares = assignCredit(amount, assistedList.length > 0);
  if (proposer && ["ok", "invalid"].includes(proposer.status)) proposer.reward = shares.proposer;
  const eligible = researchers.filter(r => ["ok", "invalid"].includes(r.status));
  if (eligible.length) {
    const perResearcher = assistedList.length > 0
      ? Math.floor(shares.research / assistedList.length)
      : 0;
    for (const r of eligible) {
      r.reward = r.card ? perResearcher : 0;
    }
  }
}

function finish(config, state, tx, ticket, status, reason, candidate = null, extra = {}) {
  abandonReviews(tx,ticket);
  release(tx, ticket);
  ticket.status = status;
  ticket.reason = reason;
  if (candidate) candidate.status = status;
  if (config.version===3 && candidate && status!=="ADMITTED") {
    state.archive.experimentalPopulation ??= [];
    if(!state.archive.experimentalPopulation.includes(candidate.artifact)) {
      state.archive.experimentalPopulation.push(candidate.artifact);
      state.archive.experimentalPopulation.sort(compare);
    }
  }
  if (ticket.pairKey) pairState(state.archive,ticket.parents,
    ["INCOMPLETE","CANCELLED"].includes(status)?"infra":candidate?.scalar!=null?"evaluated":"invalid");
  credit(config, state, ticket, status === "ADMITTED" ? candidate : null, status);
  syncActive(state);
  if (state.phase === "WAITING_VERIFIER" && !activeTicketIds(state).some(id => state.tickets[id]?.status === "VERIFYING")) {
    state.phase = "ACTIVE";
  }
  return ticketResult(ticket, extra);
}

function ticketResult(ticket, extra = {}) {
  return { ticket: ticket.id, status: ticket.status, artifact: ticket.artifact, bundle: ticket.bundle,
    reason: ticket.reason, panel: ticket.panel, planEpoch: ticket.planEpoch, tier: ticket.tier, ...extra };
}

function saveEvaluation(store, candidate, evaluation) {
  if(evaluation.attributionScore!=null) candidate.attributionScore=evaluation.attributionScore;
  if (evaluation.instances) candidate.instances=evaluation.instances;
  if (evaluation.bounds) {
    candidate.bounds=evaluation.bounds;
    candidate.samples=[...evaluation.samples];
    if (evaluation.pairedGain!=null) candidate.pairedGain=evaluation.pairedGain;
  }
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
  const imported = capture(workspace, config.inventory, { version:config.version, optional: optionalFiles(config.scope), strict: true });
  store.putSnapshot(imported.entries, imported.blobs);
  const candidate = candidateRecord(artifactHash(config.baseline, imported.hash), imported.hash, ticket);
  if (config.version===3) {
    candidate.ordinal=ticket.ordinal;
    candidate.author=ticketArm(state,ticket).principal;
    candidate.model=ticketArm(state,ticket).model;
  }
  ticket.artifact = candidate.artifact;
  if (imported.hash === start.snapshot && !ticket.ancestor ||
      ticket.parents.some(id => state.history[id].snapshot === imported.hash) ||
      candidate.artifact === ticket.repairOf) return { candidate, reason: candidate.artifact === ticket.repairOf
    ? "REPAIR_IDENTICAL" : "ANCESTOR_NO_OP" };
  try {
    const opts = { version:config.version, newModes: store.inputs().newModes };
    const parentInspection = inspectChanges(config.scope, store.snapshot(start.snapshot), imported.entries, id => store.blob(id),
      { ...opts, permitted: start.permitted, patch: config.version >= 2 });
    if (config.version >= 2) {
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

function noveltyHistory(config,state,ticket) {
  // Compare siblings with the same opening population, including prior
  // rounds' rejected probes, never with a faster sibling's live result.
  return historySorted(state).filter(x=>(config.version<3 || !x.ticket || x.round<ticket.round) &&
    x.artifact!==ticket.artifact && (x.scalar!==null || Object.keys(x.anchor).length));
}

// A higher ordinal may already have completed a speculative evaluation.
// Keep its receipts and actual costs, but revoke its provisional ownership.
// The winning ticket uses its own seed, author and independent panel.
function claimArtifact(config,state,tx,ticket,artifact) {
  const prior=state.history[artifact],other=state.tickets[prior?.ticket];
  if(config.version!==3 || !other || other.round!==ticket.round || other.ordinal<=ticket.ordinal ||
      other.repairOf || ticket.repairOf) return prior;
  // The history row binds the draft to its submitting ticket even while
  // the worker is editing a revision and no final artifact is assigned.
  const draft=other.original===artifact;
  const current=state.history[other.artifact];
  if(draft) other.duplicateDraft=artifact;
  requireThat(!state.leases?.[other.id],"BUSY","Retry submission after the sibling evaluation settles",3);
  other.superseded=current?.ticket===other.id ? current : prior;
  if(!other.artifact) other.artifact=artifact;
  if(["SELECTED","CRITIQUING"].includes(other.status)) cancelOutstanding(config,state,tx,other,"EXACT_DUPLICATE");
  if(other.status==="VERIFYING") {
    abandonReviews(tx,other);
    release(tx,other);
  }
  if(other.pairKey) state.archive.pairStates[other.pairKey]="INCOMPATIBLE";
  delete other.observedGain;
  if(config.mode==="optimize") recomputeTrust(state,config);
  delete other.contribution;
  delete other.credit;
  other.status="REJECTED";
  other.reason="EXACT_DUPLICATE";
  // If the draft lost the ordinal tie, a distinct revision derived
  // from it would never have run in canonical order.
  const revoked=new Set([artifact]);
  if(draft && current?.ticket===other.id) revoked.add(current.artifact);
  state.archive.admitted=state.archive.admitted.filter(id=>!revoked.has(id));
  state.calibration=state.calibration?.filter(row=>row[2]!==other.ordinal) ?? [];
  for(const id of revoked) delete state.history[id];
  rebuild(state.archive,state.history,config);
  syncActive(state);
  deriveRewards(config,state,true);
  return null;
}

export function submit(store, input) {
  return store.mutate(requestId(input), ["submit", input], (config, state, tx) => {
    const ticket = state.tickets[input.ticket];
    requireThat(!ticket?.requiresPreflight,"PREFLIGHT_REQUIRED","Resume with current readiness before dispatching",3);
    if(ticket?.status==="CRITIQUING") {
      const review=validateCritique(input.critique,config.scope);
      const task=state.dispatches.find(d=>d.id===ticket.criticOperation);
      const critic=state.readiness.find(r=>r.epoch===task.epoch).arms.find(a=>a.id===task.arm);
      settle(tx,state,ticket,task,critic,input.dispatchReceipt,{critique:review});
      if(task.status!=="ok") return finish(config,state,tx,ticket,"INCOMPLETE","CRITIC_FAILURE");
      const revision=currentProposer(state,ticket);
      if(!revision) return finish(config,state,tx,ticket,"CANCELLED","PROPOSER_UNAVAILABLE");
      ticket.critique=review;
      ticket.status="SELECTED";
      ticket.original=ticket.artifact;
      state.history[ticket.artifact].status="SCREENED";
      ticket.artifact=null;
      dispatch(state,ticket,revision,1);
      return proposalBrief(store,config,state,ticket);
    }
    requireThat(ticket && activeTicketIds(state).includes(ticket.id) && ticket.status === "SELECTED" && ["ACTIVE", "WAITING_VERIFIER"].includes(state.phase),
      "UNEXPECTED_TICKET", undefined, 3);
    const arm = ticketArm(state, ticket);
    const researchList = ticketResearchDispatches(state, ticket);
    if (Object.hasOwn(input, "card")) {
      const researcher = (input.operation
        ? researchList.find(item => item.id === input.operation)
        : researchList.findLast(item => item.status === "pending")) ?? researchList.at(-1);
      requireThat(researcher, "UNEXPECTED_RESEARCH", undefined, 3);
      const worker = state.readiness.find(x => x.epoch === researcher.epoch).arms.find(x => x.id === researcher.arm);
      settle(tx, state, ticket, researcher, worker, input.dispatchReceipt, { card: input.card });
      const card = researcher.status === "ok" ? researchCard(input.card) : null;
      if (card) researcher.card = store.putJSON(card);
      else if (researcher.status !== "infra") {
        researcher.status = "invalid";
        if(config.version===3) deriveRewards(config,state,true);
        else researcher.reward = 0;
      }
      logEvent(store, config, state, {
        event: "research_recorded",
        ticketObj: ticket,
        status: researcher.status,
        researchCard: card ? { receipt: researcher.card, ...card } : null,
      });
      writeRoundProgress(store, config, state, {
        currentStepId: "propose",
        headline: `Round ${state.round + 1}: Research card pinned — proposer resuming`,
        currentDetail: card?.technique ? `Pinned "${card.technique}" for Ticket #${ticket.ordinal + 1}` : `Research settled (${researcher.status})`,
      });
      const researchReceipts = researchList.map(item => item.card).filter(Boolean);
      return {
        ticket: ticket.id,
        researchReceipt: researcher.card,
        ...(researchReceipts.length > 1 ? { researchReceipts } : {}),
        ...proposalBrief(store, config, state, ticket),
      };
    }
    requireThat(!researchList.some(item => item.status === "pending"), "RESEARCH_NOT_FROZEN", undefined, 3);
    const settledReceipts = researchList.map(item => item.card).filter(Boolean);
    const latestReceipt = settledReceipts.at(-1) ?? null;
    if (input.researchReceipts !== undefined) {
      requireThat(Array.isArray(input.researchReceipts) &&
        canonical(input.researchReceipts) === canonical(settledReceipts), "RESEARCH_RECEIPT_MISMATCH", undefined, 3);
    } else if (settledReceipts.length <= 1) {
      requireThat((input.researchReceipt ?? null) === latestReceipt, "RESEARCH_RECEIPT_MISMATCH", undefined, 3);
    } else {
      requireThat(input.researchReceipt === undefined || input.researchReceipt === latestReceipt,
        "RESEARCH_RECEIPT_MISMATCH", undefined, 3);
    }
    requireThat(typeof input.hypothesis === "string" && Buffer.byteLength(input.hypothesis) <= 4096 &&
      (input.workspace === null || typeof input.workspace === "string"), "INVALID_SUBMISSION");
    const proposer = state.dispatches.findLast(item => item.ticket === ticket.id && item.arm === ticket.arm);
    const receiptField = input.researchReceipts !== undefined
      ? { researchReceipts: input.researchReceipts }
      : { researchReceipt: input.researchReceipt ?? null };
    const prediction={};
    if (input.predictedGain!==undefined) {
      requireThat(config.version===3 && config.mode==="optimize" && Number.isSafeInteger(input.predictedGain)
        && input.predictedGain>0 && input.predictedGain<=1e6,"INVALID_PREDICTION");
      prediction.predictedGain=input.predictedGain;
      ticket.predictedGain=input.predictedGain;
    }
    settle(tx, state, ticket, proposer, arm, input.dispatchReceipt, { workspace: input.workspace, hypothesis: input.hypothesis,
      ...receiptField,...prediction });
    ticket.hypothesis = input.hypothesis;
    if (proposer.status !== "ok") {
      const out = finish(config, state, tx, ticket,
        proposer.status === "infra" ? "INCOMPLETE" : "REJECTED", proposer.status === "infra" ? "PROVIDER_FAILURE" : "INVALID_PROPOSAL");
      logEvent(store, config, state, {
        event: "candidate_evaluated", ticketObj: ticket, status: out.status, reason: out.reason,
      });
      return out;
    }
    let guarded;
    try {
      const assigned = store.workspace(ticket.id, startingPoint(store, config, state, ticket).snapshot);
      requireThat(input.workspace === assigned && fs.realpathSync(input.workspace) === assigned, "WORKSPACE_MISMATCH", undefined, 3);
      guarded = candidateGuard(store, config, state, ticket, assigned);
    } catch (error) {
      if (!(error instanceof EngineError) && !error.code) throw error;
      store.receipt({ ticket: ticket.id, stage: "guard", decision: error.code });
      const out = finish(config, state, tx, ticket, "REJECTED", error.code);
      logEvent(store, config, state, {
        event: "candidate_evaluated", ticketObj: ticket, status: out.status, reason: out.reason,
      });
      return out;
    }
    const { candidate, inspection, start, units, reason } = guarded;
    const prior = reason ? state.history[candidate.artifact] : claimArtifact(config,state,tx,ticket,candidate.artifact);
    const ownDraft=prior?.ticket===ticket.id ? ticket.original : null;
    const rejection=duplicateReason(candidate.artifact,prior,ownDraft,reason);
    if(!rejection && config.version===3 && !prior) {
      const veto=state.ledger.some(v=>v.verdict==="VETO" && state.tickets[v.ticket].artifact===ticket.artifact);
      if(veto || hasContradiction(store,state,ticket)) {
        state.history[candidate.artifact]=candidate;
        return finish(config,state,tx,ticket,"REJECTED",veto?"HARD_VETO":"REPLAY_FAILED",candidate);
      }
    }
    if (rejection) {
      if (!prior) {
        state.history[candidate.artifact] = candidate;
        candidate.eval = store.receipt({ ticket: ticket.id, stage: "guard", decision: reason });
      }
      const out = finish(config, state, tx, ticket, "REJECTED", rejection, prior ? null : candidate);
      logEvent(store, config, state, {
        event: "candidate_evaluated", ticketObj: ticket, artifact: candidate.artifact, status: out.status, reason: out.reason,
      });
      return out;
    }
    const parent = primaryOf(state, ticket);
    const baselineUnits = unitMap(store, config, config.baseline);
    const previous = noveltyHistory(config,state,ticket)
      .map(item => ({ artifact: item.artifact, anchor: item.anchor, fingerprint: fingerprints(unitMap(store, config, item.snapshot), baselineUnits,config.version===3) }));
    const starting = unitMap(store, config, start.snapshot);
    const changed = [...units].filter(([id, bytes]) => !starting.get(id).equals(bytes)).map(([id]) => id);
    const small = smallEdit(units, starting, changed, config.version);
    const novelty = preNovelty(fingerprints(units, baselineUnits,config.version===3), previous, config.profile, config.version===3 ? parseInt(hash("audit",[config.experimentKey,ticket.ordinal]).slice(0,8),16) : ticket.ordinal, small);
    state.history[candidate.artifact] = candidate;
    if (!novelty.allowed) {
      candidate.eval = store.receipt({ ticket: ticket.id, stage: "novelty", decision: "STRUCTURAL_DUPLICATE" });
      const out = finish(config, state, tx, ticket, "REJECTED", "STRUCTURAL_DUPLICATE", candidate);
      logEvent(store, config, state, {
        event: "candidate_evaluated", ticketObj: ticket, artifact: candidate.artifact, status: out.status, reason: out.reason,
      });
      return out;
    }
    const control = config.version===3 ? baselineOf(state) : [baselineOf(state), ...ticket.parents.map(id => state.history[id])]
      .sort((a, b) => b.vector[ticket.target] - a.vector[ticket.target] || compare(a.artifact, b.artifact))[0];
    ticket.status = "EVALUATING";
    const prevBest = progress(state.archive, state.history, config).best;
    const context = evaluationContext(store, config, store.inputs(), tx, ticket.id);
    if(config.version===3) {
      const opening=state.rewardBase ? openingArchive(state.rewardBase,state.history,config) : state;
      context.archive=opening.archive;
      context.history=opening.history;
      if(config.profile.critique && !ticket.critique) {
        const plan=planCritique(config,state,ticket.round,latest(state).arms,ticketArm(state,ticket),
          ticket.panel,ticket.cross,need=>fits(need,available(config,state)));
        if(plan) {
          context.critic=plan.critic;
          track(state,ticket,plan.need);
        }
      }
    }
    const evalStarted = Date.now();
    const cCoord = combinedCoordOf(config);
    const candTag = shortCandidateTag(state, candidate.artifact);
    const onEvalProgress = makeEvalProgressWriter(store, config, state, ticket, arm, candTag, cCoord, evalStarted);
    return tx.evaluate(ticket,publicNeed(config,ticket.cross),()=>evaluateCandidate(context, candidate, parent, control, ticket, novelty, small, "", onEvalProgress),
      ({evaluation,asi,stages},state,ticket,candidate,tx)=>{
        if(config.version===3) {
          ticket.fidelity=evaluation.fidelity ?? "F1";
          candidate.gradients=evaluation.gradients ?? [];
          state.gradients=retrieve([...candidate.gradients,...(state.gradients ?? [])]);
          recordCalibration(state,ticket,stages);
        }
        release(tx, ticket, publicNeed(config,ticket.cross));
        if(evaluation.decision==="CRITIQUE_REQUESTED") {
          candidate.eval=store.receipt(evaluation);
          const critic=currentArm(state,context.critic);
          if(!critic || !currentProposer(state,ticket))
            return finish(config,state,tx,ticket,"CANCELLED","PROVIDER_UNAVAILABLE",candidate);
          ticket.status="CRITIQUING";
          ticket.critic=critic.principal;
          ticket.criticOperation=dispatch(state,ticket,critic,1).id;
          return ticketResult(ticket,{operation:ticket.criticOperation,critic,workspace:input.workspace,
            required:["suspected_failure","unit","counterexample","confidence","recommended_test"],stages});
        }
        const route = settleEvaluation(store,config,state,candidate,evaluation,parent);
        const scoreSummary = buildScoreSummary(config, state, candidate, parent, stages);
        if (evaluation.decision !== "PASS") {
          const incomplete = /^(EVALUATOR_|RUNNER_|INTERRUPTED|INVALID_(?:JSON|EVALUATOR|RUBRIC)|MISSING_)/.test(evaluation.decision);
          const extra = {
            ...(config.version >= 2 && evaluation.failure ? { failure: evaluation.failure } : {}),
            ...(config.version >= 2 ? { scoreSummary } : {}),
          };
          const out = finish(config, state, tx, ticket, incomplete ? "INCOMPLETE" : "REJECTED", evaluation.decision, candidate, extra);
          logEvent(store, config, state, {
            event: "candidate_evaluated",
            ticketObj: ticket,
            artifact: candidate.artifact,
            status: out.status,
            reason: out.reason,
            admissionRoute: route,
            scores: scoreSummary,
          });
          writeRoundProgress(store, config, state, {
            currentStepId: activeTicketIds(state).length ? "propose" : "close_round",
            headline: `Round ${state.round + 1}: ${candTag} ${out.status} (${out.reason})`,
            evalSubstep: `${candTag} ${out.status}: ${out.reason}${scoreSummary.minibatchAfterDisplay ? ` (Subsample ${scoreSummary.minibatchBeforeDisplay} -> ${scoreSummary.minibatchAfterDisplay})` : ""}`,
          });
          return out;
        }
        ticket.bundle = published(store, config, state, ticket, candidate, evaluation, inspection, asi);
        candidate.bundle = ticket.bundle;
        if(config.version===3) {
          ticket.fidelity="F5";
        }
        if(config.version===3 && !panelCurrent(state,ticket) && !replanPending(config,state,tx,ticket))
          return finish(config,state,tx,ticket,"INCOMPLETE","VERIFIER_UNAVAILABLE",candidate);
        ticket.status = "VERIFYING";
        candidate.status = "VERIFYING";
        if (!ticket.panel.length) {
          state.phase = "WAITING_VERIFIER";
          ticket.reason = "WAITING_VERIFIER";
        }
        logEvent(store, config, state, {
          event: "candidate_evaluated",
          ticketObj: ticket,
          artifact: candidate.artifact,
          status: ticket.status,
          admissionRoute: route,
          panelSize: ticket.panel.length,
          isBetterThanBest: config.version<3 ? candidate.scalar>prevBest : isReleaseEligible(candidate,config) && utility(candidate,config)>prevBest,
          scores: scoreSummary,
        });
        writeRoundProgress(store, config, state, {
          currentStepId: "verify",
          headline: `Round ${state.round + 1}: ${candTag} passed validation (${scoreSummary.validationDisplay}) — awaiting verifier panel`,
          evalSubstep: `${candTag} Valset ${scoreSummary.validationDisplay} (Δparent ${scoreSummary.deltaParentDisplay})`,
          verifyDetail: `Panel: ${ticket.panel.length} seat(s) · awaiting Stage 0 replay`,
        });
        return ticketResult(ticket, {
          seat: ticket.panel.length ? 0 : null,
          ...(config.version >= 2 ? { scoreSummary } : {}),
        });
      });
  });
}

export function retryEval(store, input) {
  return store.mutate(requestId(input), ["retry-eval", input], (config, state, tx) => {
    requireThat(config.version >= 2, "RETRY_UNSUPPORTED_VERSION", undefined, 3);
    requireThat(["ACTIVE", "WAITING_VERIFIER"].includes(state.phase), "RUN_NOT_ACTIVE", state.phase, 3);
    const ticket = state.tickets[input.ticket];
    requireThat(ticket && !activeTicketIds(state).includes(ticket.id) && ticket.round === state.round &&
      ticket.status === "INCOMPLETE" && /^EVALUATOR_/.test(ticket.reason ?? ""), "UNEXPECTED_TICKET", undefined, 3);
    const retries = ticket.evalRetries ?? 0;
    requireThat(retries < config.profile.maxEvalRetries, "EVAL_RETRY_EXHAUSTED", undefined, 3);
    const candidate = state.history[ticket.artifact];
    requireThat(candidate && !candidate.bundle, "UNEXPECTED_TICKET", undefined, 3);
    const arm = ticketArm(state, ticket);
    const plan = fundedPlan(config, state, reviewAuthor(state,ticket), available(config, state), publicNeed(config,ticket.cross));
    requireThat(plan !== null, "UNFUNDED_PATH", undefined, 5);
    if (ticket.pairKey) {
      requireThat(state.archive.pairStates[ticket.pairKey]==="ELIGIBLE","PAIR_UNAVAILABLE",undefined,3);
      pairState(state.archive,ticket.parents,"reserve");
    }
    ticket.evalRetries = retries + 1;
    ticket.planEpoch = state.readyEpoch;
    ticket.tier = plan.tier;
    ticket.panel = plan.panel.map(item => item.principal);
    ticket.reason = null;
    ticket.status = "EVALUATING";
    candidate.status = "PENDING";
    syncActive(state);
    track(state, ticket, plan.need);
    const start = startingPoint(store, config, state, ticket);
    const baselineUnits = unitMap(store, config, config.baseline);
    const units = unitMap(store, config, candidate.snapshot);
    const starting = unitMap(store, config, start.snapshot);
    const changed = [...units].filter(([id, bytes]) => !starting.get(id).equals(bytes)).map(([id]) => id);
    const small = smallEdit(units, starting, changed, config.version);
    const previous = noveltyHistory(config,state,ticket)
      .map(item => ({ artifact: item.artifact, anchor: item.anchor, fingerprint: fingerprints(unitMap(store, config, item.snapshot), baselineUnits,config.version===3) }));
    const novelty = preNovelty(fingerprints(units, baselineUnits,config.version===3), previous, config.profile, config.version===3 ? parseInt(hash("audit",[config.experimentKey,ticket.ordinal]).slice(0,8),16) : ticket.ordinal, small);
    const parent = primaryOf(state, ticket);
    const control = config.version===3 ? baselineOf(state) : [baselineOf(state), ...ticket.parents.map(id => state.history[id])]
      .sort((a, b) => b.vector[ticket.target] - a.vector[ticket.target] || compare(a.artifact, b.artifact))[0];
    const inspection = inspectChanges(config.scope, store.snapshot(config.baseline), store.snapshot(candidate.snapshot),
      id => store.blob(id), { version:config.version, newModes: store.inputs().newModes });
    const prevBest = progress(state.archive, state.history, config).best;
    const context = evaluationContext(store, config, store.inputs(), tx, ticket.id);
    if(config.version===3) {
      const opening=state.rewardBase ? openingArchive(state.rewardBase,state.history,config) : state;
      context.archive=opening.archive;
      context.history=opening.history;
    }
    const evalStarted = Date.now();
    const cCoord = combinedCoordOf(config);
    const candTag = shortCandidateTag(state, candidate.artifact);
    const onEvalProgress = makeEvalProgressWriter(store, config, state, ticket, arm, candTag, cCoord, evalStarted);
    return tx.evaluate(ticket,publicNeed(config,ticket.cross),()=>evaluateCandidate(context, candidate, parent, control, ticket, novelty, small, `retry-${ticket.evalRetries}`, onEvalProgress),
      ({evaluation,asi,stages},state,ticket,candidate,tx)=>{
        if(config.version===3) {
          ticket.fidelity=evaluation.fidelity ?? "F1";
          candidate.gradients=evaluation.gradients ?? [];
          state.gradients=retrieve([...candidate.gradients,...(state.gradients ?? [])]);
          recordCalibration(state,ticket,stages);
        }
        release(tx, ticket, publicNeed(config,ticket.cross));
        const route = settleEvaluation(store,config,state,candidate,evaluation,parent);
        const scoreSummary = buildScoreSummary(config, state, candidate, parent, stages);
        if (evaluation.decision !== "PASS") {
          const incomplete = /^(EVALUATOR_|RUNNER_|INTERRUPTED|INVALID_(?:JSON|EVALUATOR|RUBRIC)|MISSING_)/.test(evaluation.decision);
          const extra = { evalRetries: ticket.evalRetries, scoreSummary, ...(evaluation.failure ? { failure: evaluation.failure } : {}) };
          const out = finish(config, state, tx, ticket, incomplete ? "INCOMPLETE" : "REJECTED", evaluation.decision, candidate, extra);
          logEvent(store, config, state, {
            event: "candidate_evaluated",
            ticketObj: ticket,
            artifact: candidate.artifact,
            status: out.status,
            reason: out.reason,
            admissionRoute: route,
            scores: scoreSummary,
          });
          return out;
        }
        ticket.bundle = published(store, config, state, ticket, candidate, evaluation, inspection, asi);
        candidate.bundle = ticket.bundle;
        if(config.version===3) {
          ticket.fidelity="F5";
        }
        if(config.version===3 && !panelCurrent(state,ticket) && !replanPending(config,state,tx,ticket))
          return finish(config,state,tx,ticket,"INCOMPLETE","VERIFIER_UNAVAILABLE",candidate);
        ticket.status = "VERIFYING";
        candidate.status = "VERIFYING";
        if (!ticket.panel.length) {
          state.phase = "WAITING_VERIFIER";
          ticket.reason = "WAITING_VERIFIER";
        }
        logEvent(store, config, state, {
          event: "candidate_evaluated",
          ticketObj: ticket,
          artifact: candidate.artifact,
          status: ticket.status,
          admissionRoute: route,
          panelSize: ticket.panel.length,
          isBetterThanBest: config.version<3 ? candidate.scalar>prevBest : isReleaseEligible(candidate,config) && utility(candidate,config)>prevBest,
          scores: scoreSummary,
        });
        return ticketResult(ticket, { seat: ticket.panel.length ? 0 : null, evalRetries: ticket.evalRetries, scoreSummary });
      });
  });
}

function recordCalibration(state,ticket,stages) {
  const sample=calibrationSample(stages.promotion,stages.minibatch?.candidateEndpoint,
    stages.validation?.firstEndpoint,ticket.ordinal);
  if(!sample) return;
  // Old pairs have no sampling provenance. Do not fit to selectively
  // promoted observations or count a retried ticket twice.
  const prior=(state.calibration ?? []).filter(row=>row.length===3 && row[2]!==ticket.ordinal);
  state.calibration=[...prior,sample].sort((a,b)=>a[2]-b[2]).slice(-64);
}

function settleEvaluation(store,config,state,candidate,evaluation,parent) {
  // Both submit and retry settle against the current writer snapshot. Never
  // replace an incumbent's history with a copy from the execution lease.
  if (evaluation.resampled) {
    const {artifact,samples}=evaluation.resampled;
    mergeSamples(state.history[artifact],samples,config);
    rebuild(state.archive,state.history,config);
  }
  let route="none";
  if (evaluation.decision==="PASS") {
    const pending={...candidate,vector:evaluation.vector,scalar:evaluation.scalar,
      instances:evaluation.instances,correct:evaluation.correct,bounds:evaluation.bounds,
      pairedGain:evaluation.pairedGain};
    const opening=config.version===3 && state.rewardBase ? openingArchive(state.rewardBase,state.history,config) : state;
    route=qualificationRoute(opening.archive,opening.history,config,pending,parent);
    if (route==="none") evaluation.decision="NO_ADMISSION_ROUTE";
  }
  if (config.version>=2) {
    candidate.admissionRoute=route;
    candidate.evalFailure=evaluation.failure ?? null;
  }
  saveEvaluation(store,candidate,evaluation);
  return route;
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
  return { verifierCwd:root, evidenceDir: directory, receiptPath };
}

export function verifyEval(store, input) {
  return store.mutate(requestId(input), ["verify-eval", input], (config, state, tx) => {
    const ticket = verifyingTicket(state, input);
    if(config.version===3 && hasContradiction(store,state,ticket))
      return finish(config,state,tx,ticket,"INCOMPLETE","REPLAY_FAILED",state.history[ticket.artifact],{passed:false});
    const candidate = state.history[ticket.artifact];
    let found = state.replays.find(item => item.ticket === ticket.id && item.bundle === ticket.bundle &&
      item.planEpoch === ticket.planEpoch && item.seat === input.seat);
    if (!found) {
      const context = evaluationContext(store, config, store.inputs(), tx, ticket.id);
      const verifierRunner = config.evaluation.verifierRunner;
      const need = calls(1, verifierRunner);
      requireThat(fits(need, ticket.reservation), "REPLAY_RESERVATION_EXHAUSTED", undefined, 5);
      return tx.evaluate(ticket,need,()=>verifyEvaluation(context,candidate,ticket.bundle,ticket.planEpoch,input.seat),
        (response,state,ticket,candidate,tx)=>{
      release(tx, ticket, need);
      const replay = { ticket: ticket.id, bundle: ticket.bundle, planEpoch: ticket.planEpoch, seat: input.seat,
        runner: hash("runner", verifierRunner), environment: config.environment,
        evaluation: response.execution, passed: response.passed };
      const receipt = store.receipt({ ...replay, error: response.error });
      found = { ...replay, evaluation: receipt, ...(config.version===3 ? {error:response.error ?? null} : {}) };
      state.replays.push(found);
      if (!response.passed) {
        state.phase = "WAITING_VERIFIER";
        ticket.reason = response.error;
      }
      const seatReviewer = reviewers(state, ticket)[input.seat];
      logEvent(store, config, state, {
        event: "verifier_replay",
        ticketObj: ticket,
        verifier: {
          seat: input.seat,
          reviewer: seatReviewer?.model ?? seatReviewer?.principal ?? `seat-${input.seat}`,
          replayPassed: response.passed,
          error: response.error ?? null,
        },
      });
      writeRoundProgress(store, config, state, {
        currentStepId: "verify",
        headline: `Round ${state.round + 1}: Replay seat ${input.seat} ${response.passed ? "PASS" : "FAIL"}`,
        verifyDetail: `Seat ${input.seat} (${seatReviewer?.model ?? seatReviewer?.principal ?? "reviewer"}): replay ${response.passed ? "PASS — awaiting vote" : `FAIL (${response.error})`}`,
      });
      if(config.version===3 && response.error==="REPLAY_MISMATCH")
        return finish(config,state,tx,ticket,"INCOMPLETE","REPLAY_FAILED",candidate,{passed:false,receipt});
      if(config.version===3 && !panelCurrent(state,ticket)) {
        refreshPanel(config,state,tx,ticket);
        return ticketResult(ticket,{reason:"STALE_VERIFICATION"});
      }
      return replayResult(state,ticket,found);
      });
    }
    return replayResult(state,ticket,found);
    function replayResult(state,ticket,found) {
    const receipt = found.evaluation;
    if(config.version===3 && !found.passed) return {receipt,passed:false,reason:store.readReceipt(receipt).error};
    const retry = currentVotes(state, ticket).filter(vote => vote.seat === input.seat && vote.verdict === "INCOMPLETE").length;
    if(config.version===3) issueReview(state,found,retry,reviewers(state,ticket)[input.seat]);
    return { receipt, passed: found.passed, ...readonlyEvidence(store, ticket.bundle, receipt),
      permissions:{codexSandbox:"read-only",codingMode:"readonly"},
      brief: reviewBrief(ticket.bundle, input.seat, receipt), operation: verifierOperation(ticket, input.seat, retry),
      reviewer: reviewers(state, ticket)[input.seat], reason: store.readReceipt(receipt).error };
    }
  });
}

function verifyingTicket(state, input, forVote = false) {
  const ticket = state.tickets[input.ticket];
  requireThat(ticket && ticket.bundle === input.bundle && ticket.planEpoch === input.planEpoch &&
    isNatural(input.seat) && input.seat < ticket.panel.length, "STALE_VERIFICATION", undefined, 3);
  if(state.version===3) requireThat(panelCurrent(state,ticket),"STALE_VERIFICATION","Refresh verification with resume",3);
  const existing = currentVotes(state, ticket).filter(vote => vote.seat === input.seat);
  requireThat(!forVote || !existing.some(vote => vote.verdict !== "INCOMPLETE"), "CONFLICT", "Seat already voted", 3);
  requireThat(activeTicketIds(state).includes(ticket.id) && ticket.status === "VERIFYING" &&
    ["ACTIVE", "WAITING_VERIFIER"].includes(state.phase) && expectedSeat(state, ticket) === input.seat &&
    existing.length < 2, "UNEXPECTED_VERIFIER_SEAT", undefined, 3);
  return ticket;
}

function repairAllowed(config,state,arm) {
  return config.version!==3 || eligibleProposer(config,arm,escapeAllowance(config,state,1)>0);
}

function repairFunded(config, state, original) {
  const room = available(config, state);
  const author = ticketArm(state, original);
  return latest(state).arms.some(arm => (arm.id === author.id || arm.role === author.role) && repairAllowed(config,state,arm) &&
    fundedPlan(config, state, {...arm,contributors:config.version===3 ? repairExclusions(state,original) : []}, room, addNeeds([publicNeed(config), armNeed(arm)])));
}

export function vote(store, input) {
  return store.mutate(requestId(input), ["vote", input], (config, state, tx) => {
    const ticket = verifyingTicket(state, input, true);
    if(config.version===3 && hasContradiction(store,state,ticket))
      return finish(config,state,tx,ticket,"INCOMPLETE","REPLAY_FAILED",state.history[ticket.artifact]);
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
    if(config.version===3) {
      const op=state.reviewOperations?.[operation];
      requireThat(op?.status==="pending" && op.receipt===input.receipt,"STALE_VERIFICATION",undefined,3);
      op.status="settled";
    }
    release(tx, ticket, armNeed(reviewer));
    tx.charge({ dispatches: 1, activeMs: receipt.ms, money: receipt.money });
    const decision = validateVote(receipt.status === "ok" ? input.verdict : "INCOMPLETE",
      receipt.status === "ok" ? input.findings : [], config, input.receipt, store.bundle(ticket.bundle));
    const event = { ticket: ticket.id, bundle: ticket.bundle, planEpoch: ticket.planEpoch, seat: input.seat,
      principal: reviewer.principal, receipt: input.receipt, money:receipt.money, ms:receipt.ms, ...decision, seq: state.ledger.length };
    state.ledger.push(event);
    if (config.version===3) event.proof=store.receipt({response:payload,dispatch:input.dispatchReceipt},true);
    else store.receipt({ vote: event, dispatch: input.dispatchReceipt }, true);
    const candidate = state.history[ticket.artifact];
    if (decision.verdict === "INCOMPLETE") {
      if(previous.length && config.version===3) {
        const veto=state.ledger.some(v=>v.bundle===ticket.bundle && v.verdict==="VETO");
        return finish(config,state,tx,ticket,veto?"REJECTED":"INCOMPLETE",
          veto?"HARD_VETO":"VERIFIER_EXHAUSTED",candidate);
      }
      const reason = previous.length ? "WAITING_VERIFIER" : "VERIFIER_RETRY";
      ticket.reason = reason;
      if (previous.length) state.phase = "WAITING_VERIFIER";
      logEvent(store, config, state, {
        event: "verifier_vote",
        ticketObj: ticket,
        ticketStatus: ticket.status,
        reason,
        verifier: { seat: input.seat, reviewer: reviewer.model ?? reviewer.principal, verdict: decision.verdict, findingsCount: decision.findings.length },
      });
      return ticketResult(ticket, { seat: input.seat, phase: state.phase });
    }
    const outstanding=expectedSeat(state,ticket);
    if(config.version===3 && outstanding!==null && currentVotes(state,ticket).some(v=>v.verdict==="VETO")) {
      return ticketResult(ticket,{seat:outstanding});
    }
    if (decision.verdict === "VETO" || currentVotes(state,ticket).some(v=>v.verdict==="VETO")) {
      const result = finish(config, state, tx, ticket, "REJECTED", "HARD_VETO", candidate);
      if (!ticket.repairOf && !state.repairUsed.includes(ticket.root) && !stopReason(config, state) &&
          repairFunded(config, state, ticket)) {
        ticket.status = "REPAIRABLE";
        logEvent(store, config, state, {
          event: "verifier_vote",
          ticketObj: ticket,
          ticketStatus: "REPAIRABLE",
          reason: "HARD_VETO",
          verifier: { seat: input.seat, reviewer: reviewer.model ?? reviewer.principal, verdict: "VETO", findingsCount: decision.findings.length },
        });
        return ticketResult(ticket);
      }
      logEvent(store, config, state, {
        event: "verifier_vote",
        ticketObj: ticket,
        ticketStatus: "REJECTED",
        reason: "HARD_VETO",
        verifier: { seat: input.seat, reviewer: reviewer.model ?? reviewer.principal, verdict: "VETO", findingsCount: decision.findings.length },
      });
      return result;
    }
    const next = expectedSeat(state, ticket);
    if (next !== null) {
      logEvent(store, config, state, {
        event: "verifier_vote",
        ticketObj: ticket,
        ticketStatus: ticket.status,
        verifier: { seat: input.seat, reviewer: reviewer.model ?? reviewer.principal, verdict: "PASS", findingsCount: decision.findings.length },
      });
      return ticketResult(ticket, { seat: next, reason: null });
    }
    if (state.ledger.some(item => item.bundle === ticket.bundle && item.verdict === "VETO"))
      return finish(config,state,tx,ticket,"REJECTED","HARD_VETO",candidate);
    if (config.version<3 && hardStop(config, state)) {
      const out = finish(config, state, tx, ticket, "INCOMPLETE", hardStop(config, state), candidate);
      logEvent(store, config, state, {
        event: "verifier_vote",
        ticketObj: ticket,
        ticketStatus: out.status,
        reason: out.reason,
        verifier: { seat: input.seat, reviewer: reviewer.model ?? reviewer.principal, verdict: "PASS", findingsCount: decision.findings.length },
      });
      return out;
    }
    if(config.version===3) ticket.contribution=marginalContribution(
      state.rewardBase ?? rewardReference(state.archive,state.history),state.history,config,candidate);
    const prevFront = [...state.archive.front];
    const prevProg = progress(state.archive, state.history, config);
    admit(state.archive, state.history, config, candidate);
    const parent = primaryOf(state, ticket);
    const scoreSummary = buildScoreSummary(config, state, candidate, parent, null, prevProg.best);
    const pareto = paretoSnapshot(config, state, prevFront, prevProg.hv);
    const isNewBest = config.version<3 ? candidate.scalar > prevProg.best : selectIncumbent(state.archive,state.history,config)?.artifact === candidate.artifact && utility(candidate,config) > prevProg.best;
    const out = finish(config, state, tx, ticket, "ADMITTED", null, candidate,
      config.version >= 2 ? { scoreSummary, pareto, isNewBest } : {});
    logEvent(store, config, state, {
      event: "verifier_vote",
      ticketObj: ticket,
      artifact: candidate.artifact,
      ticketStatus: "ADMITTED",
      isNewBest,
      scores: scoreSummary,
      pareto,
      verifier: { seat: input.seat, reviewer: reviewer.model ?? reviewer.principal, verdict: "PASS", findingsCount: decision.findings.length },
    });
    writeRoundProgress(store, config, state, {
      currentStepId: activeTicketIds(state).length ? "propose" : "close_round",
      headline: `Round ${state.round + 1}: ${shortCandidateTag(state, candidate.artifact)} ADMITTED (${scoreSummary.validationDisplay}${isNewBest ? " ★ NEW BEST" : ""})`,
      verifyDetail: `All ${ticket.panel.length} seat(s) PASS -> ADMITTED`,
      lastScoreLine: `Best ${pareto.bestTag} ${pareto.bestDisplay} | Front [${pareto.frontier.join(", ")}] | HV ${pareto.hv}`,
    });
    return out;
  });
}

function lessonsFrom(store, config, state) {
  const events = [];
  const isV2 = config.version >= 2;
  for (const ticket of Object.values(state.tickets).sort((a, b) => a.ordinal - b.ordinal)) {
    const child = state.history[ticket.artifact];
    if (!child || child.ticket !== ticket.id || !child.eval) continue;
    const editedUnits = isV2 ? (child.parentUnits ?? child.units) : child.units;
    const unit = isV2
      ? (editedUnits.length === 1 ? editedUnits[0] : "joint")
      : (child.units[0] ?? config.scope[0].id);
    const attribution = isV2 ? (editedUnits.length === 1 ? "single" : "joint") : undefined;
    const diagnostics=config.version===3 ? (child.gradients ?? []).filter(x=>x.participant==="candidate")
      .map(x=>({...x,diagnosticCode:x.diagnostic})) : publicContext(store,child.eval);
    for (const item of diagnostics) {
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
    for (const r of ticketResearchDispatches(state, ticket)) {
      if (r.card) events.push({ kind: "research", unit, signal, action: store.json(r.card).hypothesis,
        evidence: r.card, round: child.round, impact, ...(attribution !== undefined ? { attribution } : {}) });
    }
  }
  return distill(events);
}

function hasFundedPath(store,config, state) {
  if(config.version===3) return portfolio(store,config,state,1).length>0;
  const room = available(config, state);
  return latest(state).arms.filter(arm => !["research", "combine"].includes(arm.role))
    .some(arm => fundedPlan(config, state, {...arm,contributors:config.version===3 ? repairExclusions(state,original) : []}, room, addNeeds([publicNeed(config), armNeed(arm)])));
}

function freezeFinalist(config, state, tx, reason) {
  state.reason = reason;
  const candidate = finalist(state.archive, state.history, config);
  if (!candidate) {
    state.phase = "NO_FINALIST";
    tx.release(hiddenContext(config, state));
  } else {
    state.phase = "FINALIZING";
    if(config.version===3) state.tickets[candidate.ticket].fidelity="F6";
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
    writeRoundProgress(store, config, state, {
      currentStepId: "hidden_release",
      stageGroup: "release",
      headline: "Finalizing: Running sealed release evaluation",
      releaseDetail: "Evaluating finalist on sealed holdout split",
    });
    return tx.evaluate(null,hidden,()=>evaluateRelease(evaluationContext(store,config,store.inputs(),tx),candidate,baselineOf(state)),
      (result,state,_ticket,candidate,tx)=>{
    state.hiddenReceipt = store.receipt({ version: 1, bundle: candidate.bundle, finalist: candidate.artifact,
      contract: config.contractHash, evaluation: result, passed: result.decision === "PASS" && result.correct }, true);
    tx.release(hidden);
    state.phase = result.decision === "PASS" && result.correct ? "RELEASE_READY" : "NO_RELEASE";
    if (state.phase === "NO_RELEASE") state.reason = result.decision === "EVALUATOR_BOUNDARY_UNAVAILABLE"
      ? result.decision : "HIDDEN_RELEASE_FAILED";
    const relPareto = paretoSnapshot(config, state);
    logEvent(store, config, state, {
      event: "release_evaluated",
      artifact: candidate.artifact,
      phase: state.phase,
      passed: state.phase === "RELEASE_READY",
      reason: state.reason,
      pareto: relPareto,
    });
    writeRoundProgress(store, config, state, {
      currentStepId: "done",
      stageGroup: "done",
      headline: state.phase === "RELEASE_READY" ? "Release Ready — awaiting apply confirmation" : `Release closed (${state.reason})`,
      releaseDetail: state.phase === "RELEASE_READY" ? "Sealed release PASS" : `Sealed release FAIL (${state.reason})`,
      lastScoreLine: `Finalist ${shortCandidateTag(state, candidate.artifact)} | Best ${relPareto.bestDisplay}`,
    });
    return statusOf(config, state);
    });
  });
}

export function closeRound(store, input) {
  const id = requestId(input);
  const result = store.mutate(id, ["close-round", input], (config, state, tx) => {
    if (state.phase === "FINALIZING") return statusOf(config, state);
    requireThat(["ACTIVE", "WAITING_VERIFIER"].includes(state.phase), "RUN_NOT_ACTIVE", state.phase, 3);
    requireThat(activeTicketIds(state).length === 0, "ROUND_UNRESOLVED", undefined, 3);
    const tickets = roundTickets(state);
    const reason = stopReason(config, state);
    const funded = !reason && hasFundedPath(store,config, state);
    for (const ticket of tickets.filter(item => item.status === "REPAIRABLE")) {
      requireThat(reason || !repairFunded(config, state, ticket), "ROUND_UNRESOLVED", "A repair is still available", 3);
      ticket.status = "REJECTED";
    }
    requireThat(tickets.every(ticket => terminalTicket.has(ticket.status)), "ROUND_UNRESOLVED", undefined, 3);
    const full = tickets.filter(ticket => !ticket.repairOf).length >= config.profile.slots;
    const ready = config.version===3 || latest(state).arms.some(arm => !["research", "combine"].includes(arm.role));
    requireThat(full || reason || ready && !funded, "ROUND_HAS_AVAILABLE_SLOTS", undefined, 3);
    if (tickets.length) {
      const baseline=baselineOf(state);
      const baseScalar=config.version<3 ? baseline.scalar : utility(baseline,config);
      const prevRoundBest=state.rounds.length ? state.rounds.at(-1).best :
        config.version<3 || isReleaseEligible(baseline,config) ? baseScalar : null;
      const number = state.rounds.length + 1;
      rebuild(state.archive, state.history, config, number % config.profile.migration === 0);
      state.lessons = lessonsFrom(store, config, state);
      const summary = progress(state.archive, state.history, config);
      const material=materialProgress(config,state.history,state.lastCheckpoint,summary);
      if (material) state.lastCheckpoint = { round: number, ...summary };
      const ids = tickets.map(ticket => ticket.id);
      const split = splitRound(state.ledger, ids).length > 0;
      state.splitStreak = split ? state.splitStreak + 1 : 0;
      state.rounds.push({ number: state.round, tickets: ids, ...summary, material, split });
      const cCoord = config.version<3 ? combinedCoordOf(config) : config.evaluation.coords.find(c=>c.id===config.release.endpoint);
      logEvent(store, config, state, {
        event: "round_closed",
        round: state.round,
        pareto: paretoSnapshot(config, state),
        roundSummary: {
          number,
          prevBest: prevRoundBest,
          prevBestDisplay: formatCoordValue(prevRoundBest, cCoord),
          best: summary.best,
          bestDisplay: formatCoordValue(summary.best, cCoord),
          deltaRoundDisplay: formatCoordDelta(summary.best==null || prevRoundBest==null ? null : summary.best - prevRoundBest, cCoord),
          deltaBaseDisplay: formatCoordDelta(summary.best==null ? null : summary.best - baseScalar, cCoord),
          hv: summary.hv,
          material,
          split,
          ticketCount: tickets.length,
          admitted: tickets.filter(t => t.status === "ADMITTED").length,
          rejected: tickets.filter(t => t.status === "REJECTED").length,
          vetoed: tickets.filter(t => t.reason === "HARD_VETO").length,
        },
      });
      writeRoundProgress(store, config, state, {
        currentStepId: "done",
        headline: `Round ${number} closed — Best ${formatCoordValue(summary.best, cCoord)} (${formatCoordDelta(summary.best==null ? null : summary.best - baseScalar, cCoord)} vs base)`,
        closeDetail: `${tickets.filter(t => t.status === "ADMITTED").length} admitted · ${tickets.filter(t => t.status === "REJECTED").length} rejected · HV ${summary.hv}`,
      });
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

function cancelOutstanding(config, state, tx, ticket, reason="USER_STOP") {
  const researchIds = new Set(ticketResearchIds(ticket));
  const pendingResearch = state.dispatches.some(d => researchIds.has(d.id) && d.status === "pending");
  for (const item of state.dispatches.filter(item => item.ticket === ticket.id && item.status === "pending")) {
    const arm = state.readiness.find(ready => ready.epoch === item.epoch).arms.find(arm => arm.id === item.arm);
    // On-demand research can overlap an already issued proposal. Waive a
    // v3 charge only for an explicitly withheld initial handoff.
    const isResearch = researchIds.has(item.id);
    const charge = isResearch || !pendingResearch || config.version===3 && item.handedOff!==false;
    if (charge) {
      const { dispatches, activeMs, money } = armNeed(arm);
      if(config.version===3) item.cancelledCharge=true;
      item.ms = activeMs;
      item.money = money;
      tx.charge({ dispatches, activeMs, money });
    }
    item.status = "infra";
  }
  finish(config, state, tx, ticket, "CANCELLED", reason);
}

export function stop(store, input) {
  return store.mutate(requestId(input), ["stop", input], (config, state, tx) => {
    if (finished.has(state.phase)) return statusOf(config, state);
    requireThat(state.phase !== "FINALIZING", "RELEASE_FINALIZING", undefined, 3);
    for (const id of [...activeTicketIds(state)]) {
      const ticket = state.tickets[id];
      if(config.version===3 && ticket.status==="VERIFYING" &&
          Object.values(state.reviewOperations ?? {}).some(op=>op.ticket===id && op.status==="pending")) {
        abandonReviews(tx,ticket);
        release(tx,ticket);
        ticket.panel=[];
        ticket.reason="WAITING_VERIFIER";
      }
      if (["SELECTED","CRITIQUING"].includes(ticket?.status) && !state.leases?.[id]) cancelOutstanding(config, state, tx, ticket);
    }
    state.reason = state.phase === "PAUSED_DEADLOCK" ? "SPLIT_GENERATIONS" : "USER_STOP";
    state.phase = "STOPPED";
    logEvent(store, config, state, {
      event: "run_stopped",
      phase: state.phase,
      reason: state.reason,
      pareto: paretoSnapshot(config, state),
    });
    return statusOf(config, state);
  });
}

// Before a public result there have been no replay/vote charges. Replace
// only the panel portion, leaving proposer, critic and evaluator funds alone.
function replanPending(config,state,tx,ticket) {
  release(tx,ticket,panelBudget(reviewers(state,ticket),config.evaluation.verifierRunner.timeoutMs));
  const plan=fundedPlan(config,state,reviewAuthor(state,ticket),available(config,state));
  if(!plan) return false;
  ticket.planEpoch=state.readyEpoch;
  ticket.panel=plan.panel.map(x=>x.principal);
  ticket.tier=plan.tier;
  delete ticket.requiresPreflight;
  track(state,ticket,plan.need);
  return true;
}

function panelCurrent(state,ticket) {
  const old=reviewers(state,ticket);
  const ready=latest(state).reviewers;
  const author=reviewAuthor(state,ticket);
  return old.length>0 && old.every(worker=>worker && ready.some(item=>canonical(item)===canonical(worker))) &&
    selectPanel(ready,author,panel=>panel.length===old.length && panel.every(w=>ticket.panel.includes(w.principal))).panel.length>0;
}

function refreshPanel(config, state, tx, ticket) {
  if(config.version===3 && hasContradiction(tx.store,state,ticket)) {
    finish(config,state,tx,ticket,"INCOMPLETE","REPLAY_FAILED",state.history[ticket.artifact]);
    return;
  }
  const veto=state.ledger.find(v=>v.bundle===ticket.bundle && v.verdict==="VETO");
  if (ticket.blindPanel && veto) {
    finish(config,state,tx,ticket,"REJECTED","HARD_VETO",state.history[ticket.artifact]);
    logEvent(tx.store,config,state,{event:"verifier_vote",ticketObj:ticket,ticketStatus:"REJECTED",reason:"HARD_VETO",
      verifier:{seat:veto.seat,reviewer:veto.principal,verdict:veto.verdict,findingsCount:veto.findings.length}});
    return;
  }
  const nextReady = latest(state);
  const seat = expectedSeat(state, ticket);
  const old = reviewers(state, ticket);
  const available = config.version===3 ? panelCurrent(state,ticket) : old.length && seat !== null && old.slice(seat).every(worker => nextReady.reviewers.some(item =>
    item.principal === worker.principal && item.family === worker.family && item.model === worker.model && item.transport === worker.transport));
  const replay = state.replays.find(item => item.ticket === ticket.id && item.planEpoch === ticket.planEpoch && item.seat === seat);
  // Transient replay errors require a fresh invocation and a newly
  // funded epoch whether or not the reviewers changed.
  if (available && !(config.version===3 && replay && !replay.passed)) {
    const retries = currentVotes(state, ticket).filter(item => item.seat === seat && item.verdict === "INCOMPLETE").length;
    if(config.version===3 && retries>=2) {
      finish(config,state,tx,ticket,"INCOMPLETE","VERIFIER_EXHAUSTED",state.history[ticket.artifact]);
      return;
    }
    state.phase = retries >= 2 || replay && !replay.passed ? "WAITING_VERIFIER" : "ACTIVE";
    return;
  }
  abandonReviews(tx,ticket);
  release(tx, ticket);
  const author=reviewAuthor(state,ticket);
  const plan = fundedPlan(config,state,author,availableBudget(config,state));
  ticket.planEpoch = nextReady.epoch;
  ticket.panel = plan?.panel.map(item => item.principal) ?? [];
  ticket.tier = plan?.tier ?? selectPanel(nextReady.reviewers,author).tier;
  state.phase = ticket.panel.length ? "ACTIVE" : "WAITING_VERIFIER";
  ticket.reason = ticket.panel.length ? null : "WAITING_VERIFIER";
  if (plan) track(state, ticket, plan.need);
}

function hasContradiction(store,state,ticket) {
  return state.replays.some(r=>state.tickets[r.ticket].artifact===ticket.artifact && !r.passed &&
    (r.error==="REPLAY_MISMATCH" || store.readReceipt(r.evaluation).error==="REPLAY_MISMATCH"));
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
    const ready = readiness(input.preflight, state.readyEpoch + 1, config.version);
    validateFocus(ready.arms,config);
    state.readyEpoch = ready.epoch;
    state.readiness.push(ready);
    state.phase = "ACTIVE";
    state.reason = null;
    for (const tid of [...activeTicketIds(state)]) {
      const ticket = state.tickets[tid];
      if (state.leases?.[tid]) continue;
      if (ticket?.status === "VERIFYING") refreshPanel(config, state, tx, ticket);
      else if (config.version===3 && ["SELECTED","CRITIQUING"].includes(ticket?.status) && !currentProposer(state,ticket))
        cancelOutstanding(config,state,tx,ticket,"PROPOSER_UNAVAILABLE");
      else if(config.version===3 && ["SELECTED","CRITIQUING"].includes(ticket?.status)) {
        if(!replanPending(config,state,tx,ticket)) cancelOutstanding(config,state,tx,ticket,"VERIFIER_UNAVAILABLE");
      }
      else if (ticket?.status === "SELECTED" && !ready.arms.some(item => item.id === ticket.arm &&
          item.principal === ticketArm(state, ticket).principal)) cancelOutstanding(config, state, tx, ticket);
    }
    return statusOf(config, state);
  });
  return result.phase === "FINALIZING" ? completeRelease(store, id) : result;
}

function disputedRules(state) {
  return sorted(new Set(state.rounds.slice(-2).flatMap(round => splitRound(state.ledger, round.tickets))));
}

export function compatibility(state) {
  return state.version===3 && !state.authentication ? {inspectOnly:true,
    warning:"Inspect-only. This v3 snapshot has no authentication. Preserve it and start a new run."} : {};
}

export function verificationStep(state,ticket) {
  if(ticket?.status!=="VERIFYING") return null;
  if(state.phase==="STOPPED") return {action:"resume",seat:null,reason:"run-stopped"};
  const seat=expectedSeat(state,ticket);
  if(state.leases?.[ticket.id]) return {action:"wait",seat};
  if(seat===null || state.version===3 && !panelCurrent(state,ticket))
    return {action:"resume",seat:null,reason:"verifier-panel"};
  const replay=state.replays.find(r=>r.ticket===ticket.id && r.bundle===ticket.bundle &&
    r.planEpoch===ticket.planEpoch && r.seat===seat);
  const retries=currentVotes(state,ticket).filter(v=>v.seat===seat && v.verdict==="INCOMPLETE").length;
  if(retries>=2 || replay && !replay.passed)
    return {action:"resume",seat,reason:retries>=2?"verifier-exhausted":"replay-failed"};
  const issued=state.version!==3 || state.reviewOperations?.[verifierOperation(ticket,seat,retries)]?.status==="pending";
  return {action:replay && issued ? "vote" : "verify-eval",seat};
}

function statusOf(config, state) {
  const activeIds = activeTicketIds(state);
  const ticket = state.tickets[activeIds[0]];
  return { run: config.runId, contract: config.contractHash, mode: config.mode, phase: state.phase,
    ...compatibility(state),...spending(state),currency:config.limits.currency,
    ...(config.version===3 ? {schema_version:3,trust:state.trust ?? null,qd:state.archive.qd ?? 0,
      operations:state.operations?.length ?? 0,wallMs:state.clock.wallMs ?? 0} : {}),
    reason: state.reason, round: state.round, attempts: state.nextAttempt, ...progress(state.archive, state.history, config),
    frontierCount: state.archive.front.length, currentTicket: ticket?.id ?? null,
    ...(activeIds.length > 1 ? { activeTickets: activeIds } : {}),
    tier: ticket?.tier ?? null, verification:verificationStep(state,ticket),
    missingEvidence: ticket?.status === "VERIFYING" ? ticket.panel.length ? expectedSeat(state, ticket) : "verifier-panel" : null,
    disputedRules: state.splitStreak >= 2 ? disputedRules(state) : [], usage: state.usage, remaining: available(config, state),
    reserved: state.reserved, release: { phase: state.phase, bundle: state.history[state.finalist]?.bundle ?? null },
  };
}

export function status(store) {
  const config=store.config(),state=store.state();
  if(config.version===3 && state.finalist && state.authentication) store.verifyState(config,state);
  return statusOf(config,state);
}

export function runLog(store, { tail = 0 } = {}) {
  const config = store.config();
  const state = store.state();
  const data = readRunLog(store, { tail, state });
  return {
    run: config.runId,
    mode: config.mode,
    phase: state.phase,
    round: state.round,
    pareto: paretoSnapshot(config, state),
    ...data,
  };
}

export function exportReport(store) {
  const config = store.config();
  const state = store.state();
  if(config.version===3 && state.finalist && state.authentication) store.verifyState(config,state);
  const { archive } = state;
  const endpoint = config.release.endpoint;
  const currentIncumbent = (config.version>=3 ? selectIncumbent : endpointIncumbent)(archive, state.history, config);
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
        : ["REJECTED", "INCOMPLETE", "CANCELLED"].includes(ticket.status) ? "none" : "pending"
    );
    let archiveContribution = "none";
    if (ticket.status === "ADMITTED" && candidate?.vector && Number.isSafeInteger(candidate.vector[endpoint])) {
      if ((config.version<3 || isReleaseEligible(candidate,config)) && utility(candidate,config) > utility(runningIncumbent,config)) {
        archiveContribution = "endpoint_gain";
        runningIncumbent = candidate;
      } else if (route === "cell_new" || route === "cell_better") {
        archiveContribution = "cell_improvement";
      } else {
        archiveContribution = "pareto_specialist";
      }
    }
    const derived = {
      verification:verificationStep(state,ticket),
      intent,
      selectedParent,
      endpointIncumbent: incumbentId,
      endpointDelta,
      archiveContribution,
      admissionRoute: route,
    };
    const cCoord=config.evaluation.coords.find(c=>c.id===endpoint);
    const parentDisplay=parent ? formatCoordValue(parent.vector?.[endpoint],cCoord) : null;
    const candidateDisplay=candidate ? formatCoordValue(candidate.vector?.[endpoint],cCoord) : null;
    const deltaDisplay=endpointDelta===null ? null : formatCoordDelta(endpointDelta,cCoord);
    const researchCards = researchCardsForTicket(store, state, ticket);
    enrichedTickets.push({ ...ticket, ...derived });
    ticketSummary.push({
      ticket: ticket.id,
      ordinal: ticket.ordinal,
      round: ticket.round,
      status: ticket.status,
      reason: ticket.reason,
      arm: ticket.arm,
      proposer: arm ? { principal: arm.principal, provider: arm.provider, model: arm.model, role: arm.role } : null,
      ...derived,
      parentDisplay,
      candidateDisplay,
      deltaDisplay,
      objectives: candidate?.vector ? objectiveBreakdown(config, candidate.vector, parent?.vector) : [],
      researchCards,
      parentUnits: candidate?.parentUnits ?? null,
      parentPatchBytes: candidate?.parentPatchBytes ?? null,
      evalRetries: ticket.evalRetries ?? 0,
      evalFailure: candidate?.evalFailure ?? null,
    });
  }
  const gepaLog = readRunLog(store, { tail: 40 });
  return { ...statusOf(config, state), profile: config.profile, baseline: baselineOf(state),
    endpointIncumbent: currentIncumbent && {
      artifact: currentIncumbent.artifact,
      scalar: currentIncumbent.scalar,
      endpointScore: utility(currentIncumbent,config),
    },
    pareto: paretoSnapshot(config, state),
    gepaLog: {
      logPath: gepaLog.logPath,
      jsonlPath: gepaLog.jsonlPath,
      totalEvents: gepaLog.totalEvents,
      progressText: gepaLog.progressText,
    },
    finalist: state.history[state.finalist] ?? null, frontier: archive.front.map(id => state.history[id]),
    islands: archive.islands, lineage: historySorted(state), rounds: state.rounds,
    tickets: enrichedTickets, ticketSummary,
    votes: state.ledger, replays: state.replays, lessons: state.lessons, dispatches: state.dispatches,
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
