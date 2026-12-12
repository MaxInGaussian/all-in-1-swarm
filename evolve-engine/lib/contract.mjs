import { sequential } from "./fidelity.mjs";
import { selectPanel, panelBudget } from "./verify.mjs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  experimentKey, EngineError, MILLION, canonical, compare, fromQ, hash, isHash, isId, isNatural,
  isRecord, normalize, record, requireThat, shape, sorted,
} from "./canonical.mjs";
import { inventoryPaths } from "./snapshot.mjs";
import { validateScope } from "./scope.mjs";

export const ROLES = ["reflective_diff", "structural_rewrite", "pareto_explore", "research", "combine"];
export const BUDGET_KEYS = ["evalCalls", "dispatches", "money", "activeMs"];
export const zeroBudget = () => ({ evalCalls: 0, dispatches: 0, money: 0, activeMs: 0 });
const q = value => Number.isSafeInteger(value) && value >= 0 && value <= MILLION;
const positive = value => isNatural(value) && value > 0;
const str = value => typeof value === "string";
const bool = value => typeof value === "boolean";
const nullable = predicate => value => value === null || predicate(value);
const member = values => value => values.includes(value);
const array = predicate => value => Array.isArray(value) && value.every(predicate);
const map = predicate => value => isRecord(value) && Object.keys(value).every(isId) &&
  Object.values(value).every(predicate);
const unique = values => new Set(values).size === values.length;

export function fields(value, schema, code) {
  shape(value, Object.keys(schema).join(" "), code);
  for (const [field, predicate] of Object.entries(schema)) {
    requireThat(predicate(value[field]), code ?? "INVALID_SCHEMA", `Invalid ${field}`);
  }
  return value;
}

const dim = ["G", "S", "E", "I"];
const weights = [30, 25, 30, 15];
const ceilings = [3, 2, 2, 2];
const prerequisites = [
  ["S", 0, "baseline"], ["S", 1, "writable boundary"], ["S", 2, "mutable boundaries"],
  ["E", 0, "executable evaluator"], ["E", 2, "fidelity and feasible budget"], ["I", 0, "hard invariants"],
];

export function ambiguity(interview) {
  requireThat(Array.isArray(interview), "INVALID_INTERVIEW");
  const answers = new Map();
  for (const item of interview) {
    fields(item, { dimension: member(dim), item: member([0, 1, 2, 3]), halfPoints: member([0, 1, 2]),
      evidence: array(str), answer: str });
    const key = `${item.dimension}${item.item}`;
    requireThat(!answers.has(key) && (!item.halfPoints ||
      (item.evidence.some(id => id.trim()) && item.answer.trim())), "INVALID_INTERVIEW", key);
    answers.set(key, item);
  }
  const score = (dimension, i) => answers.get(`${dimension}${i}`)?.halfPoints ?? 0;
  const deficits = dim.map(dimension => 8 - [0, 1, 2, 3].reduce((sum, i) => sum + score(dimension, i), 0));
  const total = deficits.reduce((sum, value, i) => sum + value * weights[i], 0);
  const missing = prerequisites.filter(([dimension, i]) => score(dimension, i) !== 2);
  const passed = total <= 160 && deficits.every((value, i) => value <= ceilings[i]) && missing.length === 0;
  const rank = [0, 1, 2, 3].sort((a, b) => (deficits[b] - ceilings[b]) - (deficits[a] - ceilings[a]) ||
    deficits[b] * weights[b] - deficits[a] * weights[a] || a - b);
  const nextDimension = dim[rank[0]];
  const nextItem = [0, 1, 2, 3].sort((a, b) => score(nextDimension, a) - score(nextDimension, b))[0];
  return { passed, total: total * 1250, dimensions: record(dim.map((d, i) => [d, deficits[i] * 125000])),
    deficits: dim.flatMap(d => [0, 1, 2, 3].filter(i => score(d, i) < 2).map(item => ({
      dimension: d, item, halfPoints: score(d, item),
    }))),
    next: passed ? null : missing.length ? { dimension: missing[0][0], item: missing[0][1], prerequisite: missing[0][2] } :
      { dimension: nextDimension, item: nextItem, prerequisite: null } };
}

export function modeDefaults(mode, version = 2) {
  requireThat(["evolve", "optimize"].includes(mode), "INVALID_MODE");
  requireThat([1, 2, 3].includes(version), "INVALID_VERSION");
  const discovery = mode === "evolve";
  const pick = (a, b) => discovery ? a : b;
  const v1Profile = {
    islands: 2, bins: pick(4, 2), slots: 2, migration: pick(4, 2),
    rankAlpha: pick(700000, 1500000), sigmoidLambda: pick(4000000, 8000000),
    uniform: pick(120000, 60000), coverage: pick(450000, 200000),
    structMin: pick(120000, 50000), behaviorMin: pick(40000, 20000), batch: pick(4, 8),
    coordGain: pick(10000, 5000), rewardCoverage: pick(450000, 150000),
    discount: pick(940000, 880000), ucb: pick(300000, 180000),
    rolePriors: record(ROLES.map((role, i) => [role,
      pick([450000, 550000, 600000, 450000, 500000], [700000, 250000, 350000, 200000, 450000])[i]])),
    research: discovery, latencyPenalty: pick(80000, 150000), costPenalty: pick(100000, 150000),
    latencyScaleMs: 60000, moneyScale: 1000000, patience: pick(4, 3), minRounds: pick(4, 3),
    scoreProgress: pick(5000, 2000), hvProgress: pick(5000, 2000),
  };
  const profile = version >= 2 ? {
    ...v1Profile,
    exploitMaxUnits: 2,
    exploitMaxPatchBytes: 8192,
    stagnationExploitRounds: 2,
    exploreFraction: pick(600000, 250000),
    incumbentAnchor: pick(300000, 500000),
    combineCooldown: 2,
    maxEvalRetries: 1,
  } : v1Profile;
  if (version === 3) Object.assign(profile,{
    islands:pick(4,1),rolePriors:record(ROLES.map((role,i)=>[role,[20000,12000,10000,0,24000][i]])),
    ucb:18000,latencyPenalty:150000,costPenalty:150000,
    auditFraction:100000,escapeFraction:pick(0,125000),practicalGain:2000,critique:false,
    criterion:"fixed",resamples:2,calibration:8,
  });
  return { attempts: pick(32, 16), rounds: pick(16, 8), profile };
}

export function budget(value) {
  return fields(value, { evalCalls: isNatural, dispatches: isNatural, money: isNatural, activeMs: isNatural });
}
export function budgetAdd(a, b) {
  return record(BUDGET_KEYS.map(key => {
    const total = BigInt(a[key] ?? 0) + BigInt(b[key] ?? 0);
    requireThat(total >= 0n && total <= BigInt(Number.MAX_SAFE_INTEGER), "BUDGET_OVERFLOW");
    return [key, Number(total)];
  }));
}
export const budgetSub = (a, b) => budgetAdd(a, record(BUDGET_KEYS.map(key => [key, -(b[key] ?? 0)])));
export const fits = (need, have) => BUDGET_KEYS.every(key => BigInt(need[key] ?? 0) <= BigInt(have[key] ?? 0));

function profile(value, version = 1) {
  const baseSchema = {
    islands: positive, bins: positive, slots: positive, migration: positive,
    rankAlpha: isNatural, sigmoidLambda: isNatural, uniform: q, coverage: q, structMin: q, behaviorMin: q,
    batch: isNatural, coordGain: value => q(value) && value > 0, rewardCoverage: q, discount: q, ucb: q,
    rolePriors: map(q), research: bool, latencyPenalty: q, costPenalty: q, latencyScaleMs: positive,
    moneyScale: positive, patience: positive, minRounds: positive, scoreProgress: q, hvProgress: q,
  };
  const v2Schema = version >= 2 ? {
    exploitMaxUnits: positive, exploitMaxPatchBytes: positive, stagnationExploitRounds: positive,
    exploreFraction: q, incumbentAnchor: q, combineCooldown: positive, maxEvalRetries: isNatural,
    ...(Object.hasOwn(value, "researchMode") ? { researchMode: member(["auto", "on-demand"]) } : {}),
  } : {};
  fields(value, { ...baseSchema, ...v2Schema, ...(version === 3 ? {
    auditFraction:q,escapeFraction:q,practicalGain:q,critique:bool,criterion:member(["fixed","savi"]),
    resamples:member([0,1,2]),calibration:positive} : {}) });
  shape(value.rolePriors, ROLES.join(" "));
  requireThat(value.uniform > 0 && value.discount > 0 && value.islands <= 40 && value.bins <= 40 &&
    value.rankAlpha <= 10 * MILLION && value.sigmoidLambda <= 40 * MILLION, "INVALID_PROFILE");
  if (version >= 2) {
    requireThat(value.exploitMaxPatchBytes <= 96000 && value.maxEvalRetries <= 3, "INVALID_PROFILE");
  }
}
export function coordinate(value) {
  fields(value, { id: isId, source: member(["combined", "metric", "instance"]), field: str,
    direction: member(["max", "min"]), low: str, high: str, hardFloor: nullable(q) });
  normalize(value.low, value.low, value.high);
  requireThat(value.field.length > 0 && (value.source !== "combined" || value.field === "combined_score"), "INVALID_COORDINATE");
  return value;
}
function runner(value) {
  fields(value, { argv: array(str), executableHash: isHash, assets: array(isHash), boundary: isId,
    timeoutMs: positive, maxOutputBytes: positive, maxMemoryBytes: nullable(positive) });
  requireThat(value.argv.length && path.isAbsolute(value.argv[0]) && value.argv.every(x => !x.includes("\0")) &&
    unique(value.assets) && value.maxOutputBytes <= 16_000_000 && value.timeoutMs <= 2_147_483_647,
    "INVALID_RUNNER");
}
export function validateSplit(value) {
  fields(value, { id: isId, inventoryHash: isHash, groupsHash: isHash, cases: array(isId) });
  requireThat(value.cases.length && unique(value.cases), "INVALID_SPLIT");
  return value;
}
const rule = value => fields(value, { id: isId, description: str, evidenceRule: str });
function evaluation(value) {
  fields(value, { tier: member(["deterministic", "noisy-statistical", "rubric-hybrid"]),
    runner: isRecord, verifierRunner: isRecord, coords: array(isRecord), aggregation: isHash,
    reflection: isRecord, validation: isRecord, hiddenPrivateRef: isHash, anchors: array(isId),
    invariants: array(isRecord), trialCount: positive, alphaPublic: q, alphaHidden: q, minEffect: q,
    rubric: nullable(isRecord), parserContracts: map(isHash) });
  runner(value.runner);
  runner(value.verifierRunner);
  value.coords.forEach(coordinate);
  value.invariants.forEach(rule);
  requireThat(unique(value.coords.map(x => x.id)) && unique(value.invariants.map(x => x.id)) &&
    value.coords.filter(x => x.source === "combined").length === 1, "INVALID_COORDINATES");
  for (const split of [value.reflection, value.validation]) validateSplit(split);
  requireThat(value.reflection.id !== value.validation.id &&
    !value.reflection.cases.some(id => value.validation.cases.includes(id)) &&
    value.anchors.length && unique(value.anchors) && value.anchors.every(id => value.reflection.cases.includes(id)),
    "INVALID_SPLITS");
  requireThat((value.tier === "rubric-hybrid") === Boolean(value.rubric), "INVALID_RUBRIC");
  if (value.rubric) {
    fields(value.rubric, { textHash: isHash, judges: array(isId), items: array(isId),
      anchorsHash: isHash, aggregationHash: isHash, pairedStatistical: bool });
    requireThat(value.rubric.judges.length && unique(value.rubric.judges) &&
      value.rubric.items.length && unique(value.rubric.items), "INVALID_RUBRIC");
  }
  if (statistical(value)) {
    requireThat(value.trialCount <= 128 && value.minEffect > 0 &&
      [value.alphaPublic, value.alphaHidden].every(level => 1_000_000n <= BigInt(level) * (1n << BigInt(value.trialCount))),
    "INTERVIEW_REQUIRED", "The paired trial count cannot achieve the declared significance level", 2,
    { dimension: "E", item: 2 });
  }
}
export const statistical = value => value.tier === "noisy-statistical" || value.rubric?.pairedStatistical === true;
export const fullCalls = value => statistical(value) ? 2 * value.trialCount : value.rubric ? 2 : 1;
export const hiddenCalls = value => statistical(value) ? 2 * value.trialCount : value.rubric ? 4 : 2;

export function familyOf(provider, model, attested) {
  if (["grok-oauth", "grok-build", "xai-oauth"].includes(provider) || /(?:^|[/:])grok[-_.]/i.test(model)) return "xai";
  if (!attested || attested === "unresolved") return "unknown";
  return attested.toLowerCase();
}
const armExtra = {effort:str,serviceTier:str,billingPool:str,cliVersion:str,capabilityDigest:isHash,policyDigest:isHash};
export function armId(value,version = value.capabilityDigest ? 3 : 2) {
  if (version === 3) return hash("arm-v3",["provider","model","family","role","principal",...Object.keys(armExtra),...(value.focusMetric ? ["focusMetric"] : [])]
    .map(key=>value[key] ?? null));
  return hash("arm", [value.provider, value.model, value.role]);
}
export function normalizeArm(value) {
  const extras=Object.fromEntries(Object.entries(armExtra).filter(([key])=>Object.hasOwn(value,key)));
  fields(value, { ...extras,...(Object.hasOwn(value,"focusMetric") ? {focusMetric:isId} : {}),...(Object.hasOwn(value,"state") ? {state:member(["READY"])} : {}),id: isId, provider: isId, model: str, family: isId, role: member(ROLES),
    principal: isId, transport: member(["native", "coding-bridge", "codex-bridge"]),
    estimateMs: isNatural, estimateMoney: isNatural, maxMs: positive, maxMoney: isNatural });
  requireThat(value.model.length && value.id === armId(value) && value.estimateMs <= value.maxMs &&
    value.estimateMoney <= value.maxMoney && (value.role !== "research" || value.transport === "native"),
  "INVALID_ARM");
  return { ...value, family: familyOf(value.provider, value.model, value.family) };
}
export function validateFocus(arms,config) {
  const metrics=new Set(config.evaluation.coords.filter(c=>c.source==="metric").map(c=>c.id));
  for(const arm of arms) if(arm.focusMetric!==undefined)
    requireThat(config.version===3 && (metrics.has(arm.focusMetric) ||
      arm.focusMetric==="bottleneck" && metrics.size>0),"INVALID_FOCUS_METRIC");
}

export function readiness(input, epoch, version = 2) {
  fields(input, { preflight: isHash, arms: array(isRecord), reviewers: array(isRecord) });
  // The coordinator attests the current preflight epoch. Do not infer
  // readiness from the presence of a model, credential or cost estimate.
  function attested({state,...worker}) {
    requireThat(state==="READY" || (version<3 && state===undefined),"PROVIDER_NOT_READY",
      "Run provider preflight and include only READY workers");
    return version===3 ? {...worker,state} : worker;
  }
  if(version<3) requireThat(input.arms.every(a=>!Object.hasOwn(a,"focusMetric")),"INVALID_ARM");
  const arms = input.arms.map(attested).map(normalizeArm).sort((a, b) => compare(a.id, b.id));
  if (version === 3) for (const arm of arms) {
    Object.assign(arm,{effort:arm.effort ?? "default",serviceTier:arm.serviceTier ?? "standard",
      cliVersion:arm.cliVersion ?? "unknown",billingPool:arm.billingPool ?? arm.provider,
      capabilityDigest:arm.capabilityDigest ?? input.preflight,policyDigest:arm.policyDigest ?? hash("policy",arm.transport)});
    arm.id=armId(arm,3);
  }
  const reviewers = input.reviewers.map(attested).map(value => {
    fields(value, { ...(version===3 ? {state:member(["READY"])} : {}),
      ...(version===3 && Object.hasOwn(value,"billingPool") ? {billingPool:isId} : {}),
      principal: isId, family: isId, provider: isId, model: str,
      transport: member(["native", "coding-bridge", "codex-bridge"]), estimateMs: isNatural,
      estimateMoney: isNatural, maxMs: positive, maxMoney: isNatural, native: bool });
    requireThat(value.model.length && value.native === (value.transport === "native") &&
      value.estimateMs <= value.maxMs && value.estimateMoney <= value.maxMoney, "INVALID_REVIEWER");
    return { ...value, family: familyOf(value.provider, value.model, value.family) };
  }).sort((a, b) => compare(a.principal, b.principal));
  requireThat(unique(arms.map(x => x.id)) && unique(reviewers.map(x => x.principal)), "DUPLICATE_PRINCIPAL_OR_ARM");
  return { epoch, preflight: input.preflight, arms, reviewers };
}

function validateUnit(value) {
  fields(value, { id: isId, path: str, kind: member(["file", "key", "block"]),
    media: member(["code", "prompt", "json", "yaml", "toml"]), block: nullable(isNatural),
    key: nullable(array(str)), operations: array(member(["replace", "create", "delete"])) });
  requireThat(value.operations.length && unique(value.operations), "INVALID_OPERATIONS");
}

function evaluationPolicy(value, evaluationConfig) {
  fields(value, {
    version: member([1]),
    reflectionSeed: member(["round", "case-set"]),
    parentReuse: member(["cache-only", "exact-plan"]),
    promotion: member(["coord-gain", "gain-or-rescue"]),
    publicGeneration: member(["independent-v1", "shared-prefix-v1"]),
  }, "INVALID_EVALUATION_POLICY");
  if (
    value.reflectionSeed === "case-set" ||
    value.parentReuse === "exact-plan" ||
    value.promotion === "gain-or-rescue" ||
    value.publicGeneration === "shared-prefix-v1"
  ) {
    requireThat(evaluationConfig.tier === "deterministic", "INVALID_EVALUATION_POLICY",
      "Opt-in case-set seeds, exact-plan parent reuse, rescue promotion, and shared-prefix generation require deterministic tier");
  }
}

export function publicGenerationFamily(config) {
  if (config?.evaluationPolicy?.publicGeneration !== "shared-prefix-v1") return null;
  return hash("public-generation-family-v1", [
    config.contractHash,
    config.seed,
    config.environment,
    config.evaluation.runner,
    "shared-prefix-v1",
  ]);
}

export function validateConfig(config) {
  const hasPolicy = isRecord(config) && Object.hasOwn(config, "evaluationPolicy");
  fields(config, { ...(config?.version===3 ? {schema_version:member([3]),inputsHash:isHash,experimentKey:isHash,
    reflectionGroups:isRecord,descriptorGroups:isRecord} : {}),version: member([1, 2, 3]), runId: isId, repo: str, repoHash: isHash,
    mode: member(["evolve", "optimize"]), seed: isHash, goal: str, baseline: isHash,
    inventory: array(str), environment: isHash, interview: array(isRecord), scope: array(isRecord),
    evaluation: isRecord, release: isRecord, limits: isRecord, profile: isRecord,
    initialArms: array(isRecord), contractHash: isHash,
    ...(hasPolicy ? { evaluationPolicy: isRecord } : {}) });
  const { contractHash, ...body } = config;
  requireThat(hash("contract", body) === contractHash && config.repoHash === hash("repo", config.repo), "CONTRACT_DRIFT", undefined, 3);
  if (config.version===3) {
    requireThat(config.experimentKey===experimentKey(config),"EXPERIMENT_DRIFT");
    requireThat(config.interview.every(i=>!i.halfPoints || i.evidence.some(x=>isHash(x) || /^[\w./:-]{3,}$/.test(x) && /[.:/-]/.test(x))),"UNPINNED_EVIDENCE");
    requireThat([config.evaluation.alphaPublic,config.evaluation.alphaHidden].every(a=>a>0 && a<1000000),"INVALID_ALPHA");
    requireThat(config.mode==="optimize" ? config.profile.islands===1 :
      config.profile.islands>=2 && config.profile.islands<=4,"INVALID_ISLAND_COUNT");
  }
  const gate = ambiguity(config.interview);
  requireThat(gate.passed, "INTERVIEW_REQUIRED", "Resolve the crystallization checklist before initialization", 2, gate);
  requireThat(path.isAbsolute(config.repo) && config.goal.trim() && config.scope.length, "INVALID_CONTRACT");
  const inventory = inventoryPaths(config.inventory);
  requireThat(canonical(inventory) === canonical(config.inventory), "INVALID_INVENTORY_ORDER");
  config.scope.forEach(validateUnit);
  requireThat(unique(config.scope.map(x => x.id)) && config.scope.every(unit => inventory.includes(unit.path)), "INVALID_SCOPE");
  validateScope(config.scope);
  evaluation(config.evaluation);
  if (hasPolicy) {
    requireThat(config.version === 2, "INVALID_EVALUATION_POLICY", "evaluationPolicy requires version 2");
    evaluationPolicy(config.evaluationPolicy, config.evaluation);
  }
  fields(config.release, { endpoint: isId, minimumGain: q, floors: map(q), publicTarget: nullable(q), hiddenPlanHash: isHash });
  const ids = new Set(config.evaluation.coords.map(x => x.id));
  requireThat(ids.has(config.release.endpoint) && Object.keys(config.release.floors).every(id => ids.has(id)), "INVALID_RELEASE");
  fields(config.limits, { attempts: positive, rounds: positive, evalCalls: positive, dispatches: isNatural,
    money: isNatural, activeMs: positive, currency: isId, diffBytes: positive, hiddenReserve: isRecord });
  budget(config.limits.hiddenReserve);
  profile(config.profile, config.version);
  config.initialArms.forEach(normalizeArm);
  validateFocus(config.initialArms,config);
  const { limits, evaluation: eva } = config;
  if (config.version===3 && config.profile.criterion==="savi" && statistical(eva)) {
    const n=eva.trialCount;
    requireThat([eva.alphaPublic,eva.alphaHidden].every(alpha=>sequential(n,n,n,alpha,"savi").pass),
      "UNFUNDED_PATH","The SAVI mixture cannot reach the evidence threshold within trialCount",5);
  }
  const needed = { evalCalls: hiddenCalls(eva), activeMs: product(hiddenCalls(eva), eva.runner.timeoutMs) };
  requireThat(limits.diffBytes <= 96000 && fits(needed, limits.hiddenReserve) && fits(limits.hiddenReserve, limits),
    "INVALID_HIDDEN_RESERVE");
  const baselineCalls = eva.rubric ? 3 : 2;
  requireThat(limits.evalCalls >= limits.hiddenReserve.evalCalls + baselineCalls &&
    limits.activeMs >= limits.hiddenReserve.activeMs + product(baselineCalls, eva.runner.timeoutMs),
  "INTERVIEW_REQUIRED", "The baseline and hidden reservation exceed the physical budget", 2, { dimension: "E", item: 2 });
  return config;
}

export function product(a, b) {
  const value = BigInt(a) * BigInt(b);
  requireThat(value <= BigInt(Number.MAX_SAFE_INTEGER), "BUDGET_OVERFLOW");
  return Number(value);
}

export function crystallize(input, { repo, baseline, ready, runId }) {
  const version = input.schema_version ?? input.version ?? 2;
  requireThat(input.version===undefined || input.version===version,"INVALID_VERSION");
  requireThat([1, 2, 3].includes(version), "INVALID_VERSION");
  const defaults = modeDefaults(input.mode, version);
  const body = {
    version, repo, repoHash: hash("repo", repo), baseline, runId: runId ?? input.runId ?? randomBytes(16).toString("hex"),
    mode: input.mode, seed: input.seed ?? randomBytes(32).toString("hex"), goal: input.goal,
    inventory: inventoryPaths(input.inventory), environment: input.environment,
    interview: [...input.interview].sort((a, b) => dim.indexOf(a.dimension) - dim.indexOf(b.dimension) || a.item - b.item),
    scope: [...input.scope].sort((a, b) => compare(a.id, b.id)),
    evaluation: { tier: "deterministic", trialCount: 8, alphaPublic: 50000, alphaHidden: 50000,
      minEffect: 10000, rubric: null, parserContracts: {}, ...input.evaluation },
    release: input.release,
    limits: { attempts: defaults.attempts, rounds: defaults.rounds, diffBytes: 96000, ...input.limits },
    profile: { ...defaults.profile, ...input.profile }, initialArms: ready.arms,
    ...(input.evaluationPolicy !== undefined ? { evaluationPolicy: input.evaluationPolicy } : {}),
  };
  body.evaluation.coords = [...body.evaluation.coords].sort((a, b) => compare(a.id, b.id));
  body.evaluation.invariants = [...body.evaluation.invariants].sort((a, b) => compare(a.id, b.id));
  body.evaluation.anchors = sorted(body.evaluation.anchors);
  if (version === 3) {
    requireThat(isRecord(input.inputs?.groups),"INVALID_PRIVATE_INPUTS");
    Object.assign(body,{schema_version:3,inputsHash:hash("private-inputs",input.inputs),
      reflectionGroups:input.inputs.groups[body.evaluation.reflection.id],descriptorGroups:input.inputs.groups[body.evaluation.validation.id],experimentKey:experimentKey(body)});
  }
  const config = validateConfig({ ...body, contractHash: hash("contract", body) });
  if (version===3) checkFunding(config,ready);
  return config;
}

export function validateInputs(config, inputs) {
  const { evaluation: e, release } = config;
  if (config.inputsHash) requireThat(hash("private-inputs", inputs) === config.inputsHash, "PRIVATE_MANIFEST_DRIFT", undefined, 3);
  fields(inputs, { hidden: isRecord, groups: isRecord, assets: isRecord, newModes: isRecord,
    rubric: nullable(isRecord), coordinatorKey: isHash });
  const { hidden, groups, assets, newModes, rubric } = inputs;
  shape(hidden, "split");
  validateSplit(hidden.split);
  requireThat(hash("hidden", hidden) === e.hiddenPrivateRef && hash("release-plan", hidden) === release.hiddenPlanHash,
    "HIDDEN_PLAN_MISMATCH");
  const instances = new Set();
  const groupOwners = new Map();
  for (const split of [e.reflection, e.validation, hidden.split]) {
    const groupMap = groups[split.id];
    requireThat(isRecord(groupMap) && Object.keys(groupMap).length === split.cases.length &&
      split.cases.every(id => isId(groupMap[id])) && hash("split-groups", groupMap) === split.groupsHash &&
      hash("split-inventory", split.cases) === split.inventoryHash, "SPLIT_EVIDENCE_MISMATCH");
    for (const id of split.cases) {
      requireThat(!instances.has(id) && (!groupOwners.has(groupMap[id]) || groupOwners.get(groupMap[id]) === split.id),
        "SPLIT_LEAKAGE", undefined, 2);
      instances.add(id);
      groupOwners.set(groupMap[id], split.id);
    }
  }
  requireThat(new Set([e.reflection.id, e.validation.id, hidden.split.id]).size === 3, "INVALID_SPLITS");
  requireThat(Object.entries(assets).every(([id, file]) => isHash(id) && str(file) && path.isAbsolute(file)) &&
    [...e.runner.assets, ...e.verifierRunner.assets].every(id => ownsAsset(assets, id)), "INVALID_ASSETS");
  requireThat(Object.entries(newModes).every(([file, mode]) => isNatural(mode) && mode <= 0o777 &&
    config.scope.some(unit => unit.path === file && unit.kind === "file" && unit.operations.includes("create"))) &&
    (!Object.keys(newModes).length || hash("new-modes", newModes) === e.parserContracts["new-modes"]), "INVALID_NEW_MODES");
  if (e.rubric) {
    fields(rubric, { text: str, anchors: isRecord, bounds: isRecord, aggregation: member(["sum", "mean"]) });
    requireThat(hash("rubric-text", rubric.text) === e.rubric.textHash &&
      hash("rubric-anchors", rubric.anchors) === e.rubric.anchorsHash &&
      hash("rubric-aggregation", [rubric.aggregation, rubric.bounds]) === e.rubric.aggregationHash &&
      e.rubric.items.every(id => Array.isArray(rubric.bounds[id]) && rubric.bounds[id].length === 2 &&
        rubric.bounds[id].every(Number.isSafeInteger) && rubric.bounds[id][0] < rubric.bounds[id][1]) &&
      Object.keys(rubric.bounds).length === e.rubric.items.length, "RUBRIC_EVIDENCE_MISMATCH");
  } else requireThat(rubric === null, "INVALID_RUBRIC");
  return inputs;
}
const ownsAsset = (assets, id) => Object.hasOwn(assets, id);

export function combinedId(config) {
  return config.evaluation.coords.find(coord => coord.source === "combined").id;
}
export function coordinateWeights(coords) {
  const groups = [coords.filter(x => x.source !== "instance"), coords.filter(x => x.source === "instance")]
    .filter(group => group.length);
  const unit = 10n ** 18n;
  const count = BigInt(groups.length);
  return record(groups.flatMap(group => group.map(coord => [coord.id,
    (unit + count * BigInt(group.length) / 2n) / (count * BigInt(group.length))])));
}
export const qFixed = value => fromQ(value);

export function assertRunnerBoundary(value, privateRun = false) {
  if (value.boundary === "local-trusted" && !privateRun && value.maxMemoryBytes === null) return;
  if (value.boundary.startsWith("isolated:") && value.boundary.length > "isolated:".length) return;
  throw new EngineError("EVALUATOR_BOUNDARY_UNAVAILABLE", undefined, 4);
}

export function publicCalls(config) {
  const e=config.evaluation;
  return 4+fullCalls(e)+(config.version===3 ? 1+(statistical(e)?2*config.profile.resamples:0) : 0);
}

export function eligibleProposer(config,arm,escape=false) {
  return arm.role!=="research" && (config.mode!=="optimize" || escape || arm.role==="reflective_diff");
}

function checkFunding(c,ready) {
  const e=c.evaluation;
  const calls=(e.rubric ? 3 : 2)+publicCalls(c);
  const fixed=budgetAdd(c.limits.hiddenReserve,{evalCalls:calls,activeMs:product(calls,e.runner.timeoutMs)});
  const feasible=ready.arms.some(arm=>{
    if (arm.role==="combine" || !eligibleProposer(c,arm)) return false;
    const initial=budgetAdd(fixed,{dispatches:1,activeMs:arm.maxMs,money:arm.maxMoney});
    return selectPanel(ready.reviewers,arm,panel=>fits(budgetAdd(initial,panelBudget(panel,e.verifierRunner.timeoutMs)),c.limits)).panel.length>0;
  });
  requireThat(feasible,"UNFUNDED_PATH","Budget or readiness cannot support one complete proposal, independent panel and holdout",5,{fixed});
}
