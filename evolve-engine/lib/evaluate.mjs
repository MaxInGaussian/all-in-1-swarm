import { sequential,promote } from "./fidelity.mjs";
import { behaviorCell,qdBounds,replacement } from "./descriptors.mjs";
import { gradients,retrieve } from "./evidence.mjs";
import { validateInputs } from "./contract.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import {
  Decimal, EngineError, canonical, compare, divide, hash, isId, isRecord, normalize, owns,
  parseJSON, record, requireThat, sha256, shape,
} from "./canonical.mjs";
import { assertRunnerBoundary, combinedId, statistical } from "./contract.mjs";
import { anchorVector, postNovelty } from "./novelty.mjs";
import { artifactHash, capture, entriesByPath, localPath, materialize, snapshotHash } from "./snapshot.mjs";
import { optionalFiles } from "./scope.mjs";

export function signTest(differences, minimum, alpha) {
  const count = differences.length;
  requireThat(count > 0 && count <= 128, "INVALID_TRIAL_COUNT");
  const successes = differences.filter(delta => delta > minimum).length;
  let numerator = 0n;
  let combinations = 1n;
  for (let i = 0; i <= count; i++) {
    if (i >= successes) numerator += combinations;
    combinations = combinations * BigInt(count - i) / BigInt(i + 1);
  }
  const denominator = 1n << BigInt(count);
  return { successes, pNumerator: String(numerator), pDenominator: String(denominator),
    passed: numerator * 1000000n <= BigInt(alpha) * denominator };
}

export function reflectionCases(config, round) {
  const { reflection, anchors } = config.evaluation;
  const ranked = reflection.cases.filter(id => !anchors.includes(id))
    .map(id => [id, hash("reflection-order", [(config.experimentKey ?? config.seed), round, id])])
    .sort((a, b) => compare(a[1], b[1]) || compare(a[0], b[0]));
  if (config.version===3 && config.reflectionGroups) {
    const counts=new Map();
    const rows=ranked.map(([id,seed])=>{
      const group=config.reflectionGroups[id];
      const count=counts.get(group) ?? 0;
      counts.set(group,count+1);
      return {id,seed,count};
    });
    return [...anchors,...rows.sort((a,b)=>a.count-b.count || compare(a.seed,b.seed)).slice(0,config.profile.batch).map(x=>x.id)];
  }
  return [...anchors, ...ranked.slice(0, config.profile.batch).map(([id]) => id)];
}

const median = values => {
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : Number(divide(BigInt(ordered[middle - 1]) + BigInt(ordered[middle]), 2n));
};

function integer(value) {
  requireThat(value instanceof Decimal && /^-?(?:0|[1-9]\d*)$/.test(value.text) &&
    Number.isSafeInteger(Number(value.text)), "INVALID_RUBRIC_BALLOT");
  return Number(value.text);
}

export function rubricBallots(config, rubric, ballots, count) {
  requireThat(ballots.length === 2, "INVALID_RUBRIC_BALLOT");
  const orders = ballots.map(order => {
    requireThat(isRecord(order) && Object.keys(order).length === config.judges.length, "INVALID_RUBRIC_BALLOT");
    return config.judges.map(judge => {
      const scores = order[judge];
      requireThat(Array.isArray(scores) && scores.length === count, "INVALID_RUBRIC_BALLOT");
      return scores.map(items => {
        requireThat(isRecord(items) && Object.keys(items).length === config.items.length, "INVALID_RUBRIC_BALLOT");
        return config.items.map(id => {
          const number = integer(items[id]);
          const [low, high] = rubric.bounds[id];
          requireThat(number >= low && number <= high, "INVALID_RUBRIC_BALLOT");
          return [number, low, high];
        });
      });
    });
  });
  const scores = Array.from({ length: count }, (_, position) => median(orders[0].map((judge, index) => {
    const paired = [judge[position], orders[1][index][count - position - 1]];
    const [sum, low, high] = paired.flat().reduce((totals, item) =>
      totals.map((total, i) => total + BigInt(item[i])), [0n, 0n, 0n]);
    return Number(divide((sum - low) * 1000000n, high - low));
  })));
  return { scores, ballots: orders.map(order => order.map(judge => judge.map(items => items.map(([score]) => score)))) };
}

function rawNumber(value) {
  requireThat(value instanceof Decimal, "INVALID_EVALUATOR_NUMBER");
  return value;
}

export function redactStderr(raw, maxBytes = 2048) {
  const text = typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: false }).decode(raw ?? Buffer.alloc(0));
  const cleaned = text
    .replace(/\r\n/g, "\n")
    .replace(/(?:\/private)?\/(?:tmp|var\/folders\/[^\s/]+\/[^\s/]+\/T)\/swarm-eval-[A-Za-z0-9_-]+/g, "<eval-tmp>")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]")
    .replace(/(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|authorization|coordinatorKey)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|xai-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g, "[REDACTED]")
    .trim();
  if (Buffer.byteLength(cleaned) <= maxBytes) return cleaned;
  const suffix = "...";
  const limit = Math.max(0, maxBytes - Buffer.byteLength(suffix));
  let bytes = 0;
  let out = "";
  for (const ch of cleaned) {
    const len = Buffer.byteLength(ch);
    if (bytes + len > limit) break;
    bytes += len;
    out += ch;
  }
  return out + suffix;
}

function safeASI(value, version = 1) {
  if (value === undefined) return [];
  requireThat(Array.isArray(value), "INVALID_ASI");
  return value.map(item => {
    if (version >= 2) {
      requireThat(isRecord(item), "INVALID_ASI");
      const allowed = new Set(["unit", "diagnosticCode", "suggestedAction", "caseId", "judge"]);
      requireThat(Object.keys(item).every(key => allowed.has(key)) &&
        ["unit", "diagnosticCode", "suggestedAction"].every(key => owns(item, key)), "INVALID_ASI");
      requireThat(isId(item.unit) && isId(item.diagnosticCode) && typeof item.suggestedAction === "string" &&
        (item.caseId === undefined || typeof item.caseId === "string") &&
        (item.judge === undefined || typeof item.judge === "string"), "INVALID_ASI");
      return item;
    }
    shape(item, "unit diagnosticCode suggestedAction", "INVALID_ASI");
    requireThat(isId(item.unit) && isId(item.diagnosticCode) && typeof item.suggestedAction === "string", "INVALID_ASI");
    return item;
  });
}

export function observations(config, output, purpose, cases) {
  requireThat(isRecord(output) && Object.keys(output).every(key =>
    ["combined_score", "correct", "metrics", "instance_scores", "asi_trace", "checks"].includes(key)) &&
    typeof output.correct === "boolean", "INVALID_EVALUATOR_OUTPUT");
  rawNumber(output.combined_score);
  const checks = output.checks ?? {};
  const rules = config.evaluation.invariants;
  requireThat(isRecord(checks) && Object.keys(checks).length === rules.length &&
    rules.every(({ id }) => typeof checks[id] === "boolean"), "MISSING_INVARIANT");
  const locations = { metric: output.metrics ?? {}, instance: output.instance_scores ?? {} };
  for (const location of Object.values(locations)) {
    requireThat(isRecord(location), "INVALID_EVALUATOR_OUTPUT");
    Object.values(location).forEach(rawNumber);
  }
  const vector = record();
  const instances = record();
  const full = purpose === "validation" || purpose === "replay";
  for (const coord of config.evaluation.coords) {
    const value = coord.source === "combined" ? output.combined_score : locations[coord.source][coord.field];
    if (value === undefined && (coord.source === "instance" && !full ||
      coord.source === "metric" && ["guard", "reflection"].includes(purpose))) continue;
    vector[coord.id] = normalize(rawNumber(value), coord.low, coord.high, coord.direction);
    if (coord.source === "instance" && cases.includes(coord.field)) instances[coord.field] = vector[coord.id];
  }
  const instanceScale = config.evaluation.coords.filter(coord => coord.source === "instance");
  if(config.version===3 && !instanceScale.length) {
    const scale=config.evaluation.coords.find(c=>c.source==="combined");
    for(const id of cases) if(owns(locations.instance,id)) {
      try {instances[id]=normalize(locations.instance[id],scale.low,scale.high,scale.direction);}
      catch(error) { if(error.code!=="OUT_OF_BOUNDS") throw error; }
    }
  }
  if (instanceScale.length && instanceScale.every(coord => coord.low === instanceScale[0].low &&
      coord.high === instanceScale[0].high && coord.direction === instanceScale[0].direction)) {
    const { low, high, direction } = instanceScale[0];
    for (const id of cases) if (!owns(instances, id) && owns(locations.instance, id)) {
      instances[id] = normalize(locations.instance[id], low, high, direction);
    }
  }
  return { correct: output.correct && Object.values(checks).every(Boolean), checks,
    vector, instances, asi: purpose === "hidden" ? [] : safeASI(output.asi_trace, config.version) };
}

function checkedFile(file, digest) {
  const resolved = fs.realpathSync(file);
  requireThat(fs.statSync(resolved).isFile() && sha256(fs.readFileSync(resolved)) === digest,
    "RUNNER_ASSET_DRIFT", undefined, 4);
  return resolved;
}

function runProcess(store, config, inputs, runner, invocation) {
  const { candidates, purpose, cases, split, seed, block, panel, boundary: _boundary } = invocation;
  assertRunnerBoundary(runner, purpose === "hidden");
  let temporary;
  try {
    const executable = checkedFile(runner.argv[0], runner.executableHash);
    const assets = record(runner.assets.map(id => [id, checkedFile(inputs.assets[id], id)]));
    // Absolute file arguments must also be pinned. An isolated adapter owns its sandbox.
    const argv = runner.argv.slice(1).map(arg => {
      if (!path.isAbsolute(arg)) return arg;
      const pinned = Object.values(assets).find(file => file === fs.realpathSync(arg));
      requireThat(pinned, "UNPINNED_RUNNER_ARGUMENT", undefined, 4);
      return pinned;
    });
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-eval-"));
    const workspaces = candidates.map(({ artifact, snapshot }, i) => {
      const cwd = path.join(temporary, String(i));
      fs.mkdirSync(cwd, { mode: 0o700 });
      const entries = store.snapshot(snapshot);
      materialize(cwd, entries, digest => store.blob(digest));
      requireThat(capture(cwd, entries.map(([file]) => file), { strict: true, version:config.version }).hash === snapshot &&
        artifactHash(config.baseline, snapshot) === artifact, "RECONSTRUCTION_MISMATCH", undefined, 3);
      return cwd;
    });
    const request = { version: 1, purpose, split, cases, seed, block, panel, boundary: runner.boundary,
      maxMemoryBytes: runner.maxMemoryBytes, workspaces, assets,
      rubric: panel ? { ...inputs.rubric, judges: config.evaluation.rubric.judges,
        items: config.evaluation.rubric.items, textHash: config.evaluation.rubric.textHash } : null };
    const child = spawnSync(executable, argv, { cwd: workspaces[0], input: canonical(request),
      env: { PATH: "/usr/bin:/bin", LANG: "C", TZ: "UTC", TMPDIR: temporary },
      maxBuffer: runner.maxOutputBytes, timeout: runner.timeoutMs, killSignal: "SIGKILL" });
    if (child.error || child.status !== 0) {
      const code = child.error?.code === "ETIMEDOUT" ? "EVALUATOR_TIMEOUT" :
        child.error?.code === "ENOBUFS" ? "EVALUATOR_OUTPUT_LIMIT" : "EVALUATOR_PROCESS_FAILURE";
      if (config.version >= 2 && purpose !== "hidden") {
        const stderrSnippet = redactStderr(child.stderr, 2048);
        const failure = {
          stage: purpose,
          invocationId: invocation.invocationId ?? null,
          exitCode: typeof child.status === "number" ? child.status : null,
          signal: typeof child.signal === "string" ? child.signal : null,
          stderrSnippet,
        };
        const log = child.stderr?.length ? store.put(Buffer.from(redactStderr(child.stderr, 8192))) : null;
        return { error: code, failure, log };
      }
      return { error: code };
    }
    let output = parseJSON(child.stdout, { decimals: true });
    if (runner.boundary !== "local-trusted") {
      requireThat(isRecord(output) && Object.keys(output).length === 2 &&
        output.boundary === runner.boundary && owns(output, "result"), "EVALUATOR_BOUNDARY_UNAVAILABLE", undefined, 4);
      output = output.result;
    }
    const log = child.stderr.length && purpose !== "hidden" ? store.put(Buffer.from(redactStderr(child.stderr,8192))) : null;
    if (!panel) return { results: [observations(config, output, purpose, cases)], log };
    shape(output, "observations ballots", "INVALID_RUBRIC_BALLOT");
    requireThat(Array.isArray(output.observations) && output.observations.length === candidates.length, "INVALID_RUBRIC_BALLOT");
    const results = output.observations.map(value => observations(config, value, purpose, cases));
    if (results.some(value => !value.correct)) return { results, ballots: null, log };
    const rubric = config.evaluation.rubric;
    // Validate each ordered ballot before persisting it.
    const validated = rubricBallots(rubric, inputs.rubric, [output.ballots, output.ballots], candidates.length);
    const ballots = record(rubric.judges.map((id, i) => [id, record([])]));
    for (const [i, judge] of rubric.judges.entries()) {
      ballots[judge] = validated.ballots[0][i].map(items => record(rubric.items.map((id, j) => [id, items[j]])));
    }
    return { results, ballots, log };
  } catch (error) {
    if (error instanceof EngineError) return { error: error.code };
    if (typeof error.code === "string") return { error: "EVALUATOR_BOUNDARY_UNAVAILABLE" };
    throw error;
  } finally {
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  }
}

export function evaluationContext(store, config, inputs, tx, ticket = null) {
  const evaluation = config.evaluation;
  const privateCache = new Map();
  return {
    config, inputs, store,
    ordinal: id => config.version === 3 ? tx.state.tickets[id].ordinal : id,
    invoke(candidates, { purpose, split, cases, seed, block = null, panel = false, runner = evaluation.runner,
      slot = "", fresh = false }) {
      const isPrivate = purpose === "hidden";
      if (isPrivate) validateInputs(config,store.inputs());
      const descriptor = { candidates: candidates.map(({ artifact, snapshot }) => ({ artifact, snapshot })),
        purpose, split, cases, seed, block, panel, environment: config.environment, runner,
        ...(config.version >= 2 ? { caseGroups: cases.map(id => inputs.groups?.[split]?.[id] ?? null) } : {}) };
      const key = hash("evaluation-cache", [config.contractHash, descriptor]);
      const cache = store.file("transactions", `cache-${key}.json`);
      const reusable = !fresh && !panel && !isPrivate && purpose === "reflection";
      if (reusable && fs.existsSync(cache)) {
        const id = parseJSON(fs.readFileSync(cache));
        return { ...store.readReceipt(id), receipt: id };
      }
      const id = hash("invocation", [key, slot]);
      if (privateCache.has(id)) return privateCache.get(id);
      const need = { evalCalls: 1, activeMs: runner.timeoutMs };
      const { result, receipt } = tx.run(id, need, ticket, isPrivate, () => {
        const start = performance.now();
        const output = runProcess(store, config, inputs, runner, { ...descriptor, invocationId: id });
        return { result: { ...output, plan: key }, actual: { evalCalls: 1,
          activeMs: Math.min(runner.timeoutMs, Math.ceil(performance.now() - start)) } };
      });
      // Publish reusable cache entries only after the request state commits.
      if (reusable && !result.error) tx.cache?.set(cache, receipt);
      const observation = { ...result, receipt };
      privateCache.set(id, observation);
      return observation;
    },
  };
}

function options(ctx, purpose, split, cases, seed, extra = {}) {
  return { purpose, split: split.id, cases, seed, ...extra };
}

function floorsPass(observation, config, floors = {}) {
  return observation.correct && config.evaluation.coords.every(({ id, hardFloor }) => {
    const minimum = Math.max(hardFloor ?? 0, floors[id] ?? 0);
    return minimum === 0 || (observation.vector[id] ?? -1) >= minimum;
  });
}

function resultFor(ctx, candidate, extra = {}) {
  const { config } = ctx;
  return { version: 1, artifact: candidate.artifact, contract: config.contractHash, environment: config.environment,
    tier: config.evaluation.tier, correct: false, scalar: null, vector: {}, anchor: {}, checks: {}, trials: [],
    receipts: [], endpoint: null, control: null, effect: null, pNumerator: null, pDenominator: null,
    decision: "INCOMPLETE", ...extra };
}

function screen(ctx, candidate, cases, seed, extra = {}) {
  const reflection = ctx.config.evaluation.reflection;
  return ctx.invoke([candidate], options(ctx, "reflection", reflection, cases, seed, extra));
}

function anchor(ctx, candidate, observation, cases, seed, receipts, slot = "") {
  const { anchors, coords } = ctx.config.evaluation;
  if (anchors.every(id => owns(observation.instances, id)) || cases.length === anchors.length) {
    return anchorVector(observation, anchors, coords);
  }
  if (!coords.some(coord => coord.source === "metric")) return {};
  const attempt = screen(ctx, candidate, anchors, seed, slot ? { slot } : {});
  receipts.push(attempt.receipt);
  return attempt.results?.[0].correct ? anchorVector(attempt.results[0], anchors, coords) : {};
}

function pairPanel(ctx, left, right, plan, reversed, receipts) {
  const first = reversed && right ? [right, left] : right ? [left, right] : [left];
  const slotPrefix = plan.slot ? `${plan.slot}-` : "";
  const a = ctx.invoke(first, { ...plan, panel: true, slot: `${slotPrefix}order-0` });
  receipts.push(a.receipt);
  if (a.error || !a.ballots) return { error: a.error ?? "PUBLIC_INVARIANT_FAILED", ...(a.failure ? { failure: a.failure } : {}) };
  const b = ctx.invoke([...first].reverse(), { ...plan, panel: true, slot: `${slotPrefix}order-1` });
  receipts.push(b.receipt);
  if (b.error || !b.ballots) return { error: b.error ?? "PUBLIC_INVARIANT_FAILED", ...(b.failure ? { failure: b.failure } : {}) };
  const { rubric } = ctx.config.evaluation;
  const reparse = ballots => parseJSON(canonical(ballots), { decimals: true });
  const { scores } = rubricBallots(rubric, ctx.inputs.rubric, [reparse(a.ballots), reparse(b.ballots)], first.length);
  const combined = combinedId(ctx.config);
  const mapped = a.results.map((item, i) => ({ ...item,
    vector: { ...item.vector, [combined]: scores[i] },
    correct: item.correct && b.results[first.length - i - 1].correct,
    asi: [...item.asi, ...b.results[first.length - i - 1].asi],
  }));
  if (reversed && right) mapped.reverse();
  const ids = [...receipts.slice(-2)];
  return { candidate: mapped[0], control: mapped[1] ?? null, candidateReceipt: ids[0], controlReceipt: ids[1] };
}

function trial(ctx, candidate, control, plan, reversed, receipts) {
  if (ctx.config.evaluation.rubric) return pairPanel(ctx, candidate, control, plan, reversed, receipts);
  const entries = reversed && control ? [control, candidate] : control ? [candidate, control] : [candidate];
  const outcomes = entries.map(entry => {
    const result = ctx.invoke([entry], plan);
    receipts.push(result.receipt);
    return result;
  });
  if (reversed && control) outcomes.reverse();
  const [a, b] = outcomes;
  if (a.error || b?.error) {
    const failure = a.failure ?? b?.failure;
    return { error: a.error ?? b.error, ...(failure ? { failure } : {}) };
  }
  return { candidate: a.results[0], control: b?.results[0] ?? null, candidateReceipt: a.receipt,
    controlReceipt: b?.receipt ?? null };
}

function confirm(ctx, candidate, control, { ticket, purpose, split, endpoint, paired, releaseFloors = {}, slot = "" }) {
  const { config } = ctx;
  const e = config.evaluation;
  const receipts = [];
  const trials = [];
  const observations = [];
  const differences = [];
  let checks = {};
  let gates = true;
  let stopping=null;
  const diagnostics=[];
  const minimum=purpose==="hidden"?Math.max(e.minEffect,config.release.minimumGain):e.minEffect;
  const alpha=purpose==="hidden"?e.alphaHidden:e.alphaPublic;
  for (let index = 0; index < (paired ? e.trialCount : 1); index++) {
    const block = `block-${index}`;
    const seed = paired ? hash("trial-seed", [(config.experimentKey ?? config.seed), purpose, ticket, block]) :
      hash("public-seed", [(config.experimentKey ?? config.seed), purpose]);
    const reversed = paired && (parseInt(hash("trial-order", config.version===3 ? [config.experimentKey,purpose,ticket,block] : [config.seed,ticket,block]).at(-1), 16) & 1) === 1;
    const plan = options(ctx, purpose, split, split.cases, seed, { block, fresh: paired, ...(slot ? { slot } : {}) });
    const outcome = trial(ctx, candidate, control, plan, reversed, receipts);
    if (outcome.error) {
      return {
        decision: outcome.error, receipts, trials, checks, asi: observations.flatMap(x => x.asi),
        ...(outcome.failure ? { failure: outcome.failure } : {}),
      };
    }
    const a = outcome.candidate;
    const b = outcome.control;
    const score = a.vector[endpoint];
    const controlScore = b?.vector[endpoint] ?? null;
    if (!Number.isSafeInteger(score) || b && !Number.isSafeInteger(controlScore)) {
      return { decision: "MISSING_ENDPOINT", receipts, trials, checks, asi: [] };
    }
    if (b) differences.push(score - controlScore);
    observations.push(a);
    checks = record(Object.keys(a.checks).map(id => [id, (checks[id] ?? true) && a.checks[id]]));
    const hard = purpose === "hidden" ? releaseFloors : {};
    gates &&= floorsPass(a, config, hard) && (!b || b.correct);
    trials.push({ block, seed, order: reversed ? "control-first" : "candidate-first",
      candidate: outcome.candidateReceipt, control: outcome.controlReceipt, candidateScore: score, controlScore });
    if(config.version===3 && purpose!=="hidden") {
      diagnostics.push(...gradients(candidate.artifact,"candidate",a.asi,config.descriptorGroups));
      if(b) diagnostics.push(...gradients(control.artifact,"control",b.asi,config.descriptorGroups));
    }
    if(config.version===3 && paired) {
      stopping=sequential(differences.filter(d=>d>minimum).length,index+1,e.trialCount,alpha,config.profile.criterion);
      if(stopping.futile || stopping.pass) break;
    }
  }
  const vector = record(Object.keys(observations[0].vector).map(id => [id, median(observations.map(x => x.vector[id]))]));
  const instanceKeys = config.version>=3
    ? [...new Set(observations.flatMap(row=>Object.keys(row.instances ?? {})))]
    : Object.keys(observations[0]?.instances ?? {});
  const instances = instanceKeys.length
    ? record(instanceKeys
      .map(id => [id, observations.map(x => x.instances?.[id]).filter(Number.isSafeInteger)])
      .filter(([, vals]) => vals.length > 0)
      .map(([id, vals]) => [id, median(vals)]))
    : null;
  const effect = differences.length ? median(differences) : null;
  const significant = stopping ? {passed:stopping.pass,...(trials.length===e.trialCount && config.profile.criterion==="fixed" ? signTest(differences,minimum,alpha) : {})} : paired ? signTest(differences,
    purpose === "hidden" ? Math.max(e.minEffect, config.release.minimumGain) : e.minEffect,
    purpose === "hidden" ? e.alphaHidden : e.alphaPublic) : null;
  const released = purpose !== "hidden" || (effect > 0 && effect >= config.release.minimumGain);
  const decision = !gates ? "PUBLIC_INVARIANT_FAILED" :
    significant && !significant.passed ? "SIGN_TEST_FAILED" : !released ? "RELEASE_GAIN_FAILED" : "PASS";
  return { ...(config.version===3 ? {gradients:retrieve(diagnostics),futile:stopping?.futile ?? false,
    criterion:config.profile.criterion,eValue:stopping?.e?.toString() ?? null,
    firstEndpoint:observations[0].vector[config.release.endpoint],samples:observations.map(x=>x.vector[config.release.endpoint])} : {}),vector, instances, effect, pNumerator: significant?.pNumerator ?? null, pDenominator: significant?.pDenominator ?? null,
    correct: gates, scalar: vector[combinedId(config)], checks, trials, receipts, decision,
    asi: observations.flatMap(item => item.asi) };
}

// One fixed public validation block shared by O, A, B, U and M. For
// deterministic contracts this is exactly the normal validation score.
export function attributionBlock(ctx, candidate) {
  const e=ctx.config.evaluation;
  const receipts=[];
  const plan=options(ctx,"validation",e.validation,e.validation.cases,
    hash("public-seed",[ctx.config.experimentKey,"validation"]),{block:"block-0",fresh:true,slot:"attribution"});
  const out=trial(ctx,candidate,null,plan,false,receipts);
  if (out.error) return {error:out.error,receipts};
  const row=out.candidate;
  const correct=floorsPass(row,ctx.config);
  return {score:correct ? row.vector[combinedId(ctx.config)] : null,correct,
    checks:row.checks, failures:row.asi, receipts};
}

export function evaluateBaseline(ctx, candidate, onProgress = null) {
  const { config } = ctx;
  const e = config.evaluation;
  const seed = hash("screen-seed", [(config.experimentKey ?? config.seed), 0]);
  onProgress?.("baseline_screen_start", { cases: e.anchors, split: e.reflection.id });
  const early = screen(ctx, candidate, e.anchors, seed);
  const receipt = early.receipt;
  if (early.error || !early.results[0].correct) {
    onProgress?.("baseline_screen_fail", { error: early.error ?? "BASELINE_INCORRECT" });
    return resultFor(ctx, candidate, {
      decision: early.error ?? "BASELINE_INCORRECT", receipts: [receipt],
    });
  }
  onProgress?.("baseline_screen_done", { vector: early.results[0].vector, cases: e.anchors });
  onProgress?.("baseline_validation_start", { cases: e.validation.cases, split: e.validation.id });
  const { asi, instances, ...full } = confirm(ctx, candidate, null, { ticket: "baseline", purpose: "validation",
    split: e.validation, endpoint: combinedId(config), paired: false });
  onProgress?.("baseline_validation_done", { decision: full.decision, scalar: full.scalar, vector: full.vector, cases: e.validation.cases });
  return resultFor(ctx, candidate, { ...full, ...(config.version===3 ? {instances:instances ?? {},
    ...(statistical(e) && full.samples?.length ? {bounds:qdBounds(full.samples,config)} : {})}:{}),anchor: anchorVector(early.results[0], e.anchors, e.coords),
    receipts: [receipt, ...full.receipts] });
}

export function evaluateCandidate(ctx, candidate, parent, control, ticket, novelty, small, retrySlot = "", onProgress = null) {
  const { config } = ctx;
  const e = config.evaluation;
  const seed = hash("screen-seed", [(config.experimentKey ?? config.seed), ticket.round]);
  const cases = reflectionCases(config, ticket.round);
  const receipts = [];
  const slotOpt = retrySlot ? { slot: retrySlot } : {};
  const stages = { guard: null, minibatch: null, validation: null };
  onProgress?.("guard_start", { cases: e.anchors });
  const guard = ctx.invoke([candidate], options(ctx, "guard", e.reflection, e.anchors, seed, slotOpt));
  receipts.push(guard.receipt);
  let asi = guard.results?.[0].asi ?? [];
  let fidelity="F1";
  const diagnostics=gradients(candidate.artifact,"candidate",asi,config.reflectionGroups);
  stages.guard = { passed: !guard.error && Boolean(guard.results?.[0]?.correct), checks: guard.results?.[0]?.checks ?? {}, error: guard.error ?? null };
  const fail = (decision, fields = {}) => {
    onProgress?.("eval_fail", { decision, stages });
    return { evaluation: resultFor(ctx, candidate, { decision, receipts, ...(config.version===3 ? {gradients:retrieve(diagnostics),fidelity}:{}),...fields }), asi, stages };
  };
  if (guard.error || !guard.results[0].correct) {
    return fail(guard.error ?? "GUARD_INVARIANT_FAILED", guard.failure ? { failure: guard.failure } : {});
  }
  onProgress?.("parent_screen_start", { cases });
  const reference = screen(ctx, parent, cases, seed, slotOpt);
  receipts.push(reference.receipt);
  fidelity="F2";
  diagnostics.push(...gradients(parent.artifact,"parent",reference.results?.[0].asi ?? [],config.reflectionGroups));
  if (reference.error || !reference.results[0].correct) {
    return fail(reference.error ?? "PARENT_SCREEN_FAILED", reference.failure ? { failure: reference.failure } : {});
  }
  const previous = reference.results[0];
  const cId = combinedId(config);
  onProgress?.("candidate_screen_start", {
    cases,
    parentScalar: Number.isSafeInteger(previous.vector?.[cId]) ? previous.vector[cId] : null,
  });
  const tested = screen(ctx, candidate, cases, seed, slotOpt);
  receipts.push(tested.receipt);
  if (tested.error) return fail(tested.error, tested.failure ? { failure: tested.failure } : {});
  const observation = tested.results[0];
  stages.minibatch = {
    cases,
    parentVector: previous.vector ?? null,
    parentScalar: Number.isSafeInteger(previous.vector?.[cId]) ? previous.vector[cId] : null,
    parentInstances: previous.instances ?? null,
    candidateVector: observation.vector ?? null,
    ...(config.version===3 ? {candidateEndpoint:observation.vector?.[config.release.endpoint] ?? null} : {}),
    candidateScalar: Number.isSafeInteger(observation.vector?.[cId]) ? observation.vector[cId] : null,
    candidateInstances: observation.instances ?? null,
    improved: false,
  };
  asi = [...asi, ...observation.asi];
  diagnostics.push(...gradients(candidate.artifact,"candidate",observation.asi,config.reflectionGroups));
  if (!observation.correct) return fail("MINIBATCH_INCORRECT");
  const anchorScores = anchor(ctx, candidate, observation, cases, seed, receipts, retrySlot);
  const fields = { anchor: anchorScores, correct: true, checks: observation.checks };
  if (!postNovelty(anchorScores, novelty.close, config.profile.behaviorMin, small)) return fail("BEHAVIORAL_DUPLICATE", fields);
  const improved = Object.entries(observation.vector).some(([id, score]) =>
    owns(previous.vector, id) && score - previous.vector[id] >= config.profile.coordGain);
  stages.minibatch.improved = improved;
  if (config.version===3) {
    const decision=promote(ticket.calibration ?? [],observation.vector[config.release.endpoint],config,ticket.ordinal);
    stages.promotion=decision;
    if(!decision.promote) return fail("F2_PRUNED",fields);
    fidelity="F3";
    const expanded=screen(ctx,candidate,e.reflection.cases,seed,slotOpt);
    receipts.push(expanded.receipt);
    if(expanded.error || !expanded.results[0].correct) return fail(expanded.error ?? "EXPANDED_INCORRECT",fields);
    diagnostics.push(...gradients(candidate.artifact,"candidate",expanded.results[0].asi,config.reflectionGroups));
    if(ctx.critic) return fail("CRITIQUE_REQUESTED",fields);
    fidelity="F4";
  } else if (!improved && !small && ticket.ordinal % 4 !== 0) return fail("MINIBATCH_NO_GAIN", fields);
  onProgress?.("validation_start", { cases: e.validation.cases, minibatch: stages.minibatch });
  const paired = statistical(e);
  // Freeze the estimand before screening. The arm target steers proposals only.
  const endpoint = config.version===3 && paired ? config.release.endpoint : ticket.target;
  const { asi: fullASI, instances: fullInstances, ...full } = confirm(ctx, candidate, paired ? control : e.rubric ? parent : null, {
    ticket: config.version===3 ? ticket.ordinal : ticket.id, purpose: "validation", split: e.validation, endpoint, paired, slot: retrySlot,
  });
  if(config.version===3) {
    if (ticket.cross?.union && full.decision==="PASS" && e.tier!=="deterministic") {
      const measured=attributionBlock(ctx,candidate);
      full.receipts.push(...measured.receipts);
      if(measured.error) full.decision=measured.error;
      else if(!measured.correct) full.decision="ATTRIBUTION_INCORRECT";
      else full.attributionScore=measured.score;
    }
    full.instances=fullInstances ?? {};
    full.gradients=retrieve([...diagnostics,...(full.gradients ?? [])]);
    full.fidelity=fidelity;
    if(paired && full.decision==="PASS") {
      full.bounds=qdBounds(full.samples,config);
      full.pairedGain=full.effect;
      const archive=ctx.archive;
      const base=ctx.history[archive.baseline];
      const key=behaviorCell({...candidate,...full},base,config);
      const incumbent=ctx.history[archive.behavioralArchive[key]?.winner ?? archive.front[0]];
      if(incumbent?.bounds && (archive.behavioralArchive[key] || full.scalar>=incumbent.scalar)) {
        const other=[...incumbent.samples];
        const extraSamples=[];
        for(let i=0;i<config.profile.resamples && replacement(full.bounds,qdBounds(other,config))==="resample";i++) {
          const block="qd-"+i;
          const plan=options(ctx,"validation",e.validation,e.validation.cases,hash("qd",[config.experimentKey,ticket.ordinal,retrySlot,i]),{block,fresh:true});
          const extra=trial(ctx,candidate,incumbent,plan,i%2===1,full.receipts);
          if(extra.error || !floorsPass(extra.candidate,config) || !extra.control.correct) {
            full.decision=extra.error ?? "PUBLIC_INVARIANT_FAILED";
            break;
          }
          full.samples.push(extra.candidate.vector[config.release.endpoint]);
          other.push(extra.control.vector[config.release.endpoint]);
          extraSamples.push(other.at(-1));
          full.bounds=qdBounds(full.samples,config);
          full.resampled={artifact:incumbent.artifact,samples:extraSamples};
        }
      }
    }
  }
  stages.validation = {
    cases: e.validation.cases,
    vector: full.vector ?? null,
    ...(config.version===3 ? {firstEndpoint:full.firstEndpoint ?? null} : {}),
    scalar: Number.isSafeInteger(full.scalar) ? full.scalar : null,
    instances: fullInstances ?? null,
    checks: full.checks ?? {},
    effect: full.effect ?? null,
  };
  onProgress?.("validation_done", { decision: full.decision, stages });
  return { evaluation: resultFor(ctx, candidate, { ...full, anchor: anchorScores, endpoint,
    control: (paired ? control : e.rubric ? parent : null)?.artifact ?? null, receipts: [...receipts, ...full.receipts] }),
  asi: [...asi, ...fullASI], stages };
}

export function evaluateRelease(ctx, candidate, baseline) {
  validateInputs(ctx.config,ctx.inputs);
  validateRunners(ctx.config.repo,ctx.config,ctx.inputs);
  const { config } = ctx;
  const { asi, instances, ...full } = confirm(ctx, candidate, baseline, { ticket: ctx.ordinal(candidate.ticket), purpose: "hidden",
    split: ctx.inputs.hidden.split, endpoint: config.release.endpoint, paired: statistical(config.evaluation),
    releaseFloors: config.release.floors });
  return resultFor(ctx, candidate, { ...full, endpoint: config.release.endpoint, control: baseline.artifact });
}

export function verifyBundleSnapshot(store, config, id) {
  const bundle = store.bundle(id);
  const { directory, manifest } = bundle;
  requireThat(manifest.version === 1 && manifest.baseline === config.baseline &&
    manifest.contract === config.contractHash && manifest.environment === config.environment,
  "BUNDLE_CONTRACT_MISMATCH", undefined, 3);
  const entries = entriesByPath(store.snapshot(config.baseline));
  const seen = new Set();
  for (const delta of manifest.files) {
    const previous = entries.get(delta.path);
    requireThat(config.inventory.includes(delta.path) && !seen.has(delta.path) &&
      (previous?.[3] ?? null) === delta.before && (previous?.[1] ?? null) === delta.modeBefore &&
      delta.op === (!previous ? "create" : delta.after === null ? "delete" : "replace"),
    "BUNDLE_FILE_MAP_MISMATCH", delta.path, 3);
    seen.add(delta.path);
    if (delta.after === null) {
      requireThat(previous && delta.modeAfter === null, "BUNDLE_FILE_MAP_MISMATCH", delta.path, 3);
      entries.delete(delta.path);
    } else {
      const data = fs.readFileSync(localPath(directory, `files/${delta.path}`));
      requireThat(sha256(data) === delta.after && Number.isSafeInteger(delta.modeAfter) && delta.modeAfter>=0 && delta.modeAfter<=0o777,
        "BUNDLE_FILE_MAP_MISMATCH", delta.path, 3);
      entries.set(delta.path, [delta.path, delta.modeAfter, data.length, delta.after]);
    }
  }
  const reconstructed = [...entries.values()].sort(([a], [b]) => compare(a, b));
  requireThat(snapshotHash(reconstructed) === manifest.snapshot &&
    artifactHash(config.baseline, manifest.snapshot) === manifest.artifact,
  "RECONSTRUCTION_MISMATCH", undefined, 3);
  const expected = store.readReceipt(manifest.eval);
  requireThat(canonical(expected) === fs.readFileSync(localPath(directory, "eval.json"), "utf8") &&
    expected.artifact === manifest.artifact && expected.contract === config.contractHash &&
    expected.environment === config.environment && expected.decision === "PASS", "BUNDLE_EVAL_MISMATCH", undefined, 3);
  return { ...bundle, expected };
}

function auditPanels(ctx, candidate, expected) {
  if (!ctx.config.evaluation.rubric) return true;
  const { rubric } = ctx.config.evaluation;
  const scores = expected.trials.map(trial => {
    const a = ctx.store.readReceipt(trial.candidate);
    const b = ctx.store.readReceipt(trial.control);
    const parse = value => parseJSON(canonical(value), { decimals: true });
    const { scores: ordered } = rubricBallots(rubric, ctx.inputs.rubric, [parse(a.ballots), parse(b.ballots)], a.results.length);
    const index = trial.order === "control-first" ? 1 : 0;
    return ordered[index] === (expected.endpoint === combinedId(ctx.config) ? trial.candidateScore : ordered[index])
      ? ordered[index] : -1;
  });
  return candidate.artifact === expected.artifact && scores.every(score => score >= 0) && median(scores) === expected.scalar;
}

export function verifyEvaluation(ctx, candidate, bundle, planEpoch, seat) {
  const { config } = ctx;
  const { expected } = verifyBundleSnapshot(ctx.store, config, bundle);
  const e = config.evaluation;
  const deterministic = e.tier === "deterministic";
  const seed = deterministic ? hash("public-seed", [(config.experimentKey ?? config.seed), "validation"]) :
    hash("replay-seed", [(config.experimentKey ?? config.seed), ctx.ordinal(candidate.ticket), planEpoch, seat]);
  const execution = ctx.invoke([candidate], options(ctx, "replay", e.validation, e.validation.cases, seed, {
    runner: e.verifierRunner, block: deterministic ? "block-0" : `replay-${seat}`, fresh: true,
  }));
  const passed=replayPassed(ctx,candidate,expected,execution);
  return { passed, execution: execution.receipt, error: execution.error ?? (passed ? null : "REPLAY_MISMATCH") };
}

export function replayPassed(ctx,candidate,expected,execution) {
  const {config}=ctx;
  const deterministic=config.evaluation.tier==="deterministic";
  const observed=execution.results?.[0];
  return Boolean(!execution.error && observed && floorsPass(observed, config) && (deterministic
    ? canonical(observed.vector) === canonical(expected.vector) && canonical(observed.checks) === canonical(expected.checks)
    : auditPanels(ctx, candidate, expected)));
}

export function validateRunners(repo, config, inputs) {
  for (const runner of [config.evaluation.runner, config.evaluation.verifierRunner]) {
    assertRunnerBoundary(runner, runner === config.evaluation.runner);
    checkedFile(runner.argv[0], runner.executableHash);
    for (const id of runner.assets) {
      const asset = checkedFile(inputs.assets[id], id);
      const relative = path.relative(repo, asset);
      requireThat(relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative),
        "EVALUATOR_ASSET_IN_PROJECT", undefined, 4);
    }
  }
}
