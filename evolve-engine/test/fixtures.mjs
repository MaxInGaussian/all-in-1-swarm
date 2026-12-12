import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hash, sha256 } from "../lib/canonical.mjs";
import { armId } from "../lib/contract.mjs";
import { responseHash, signDispatch } from "../lib/verify.mjs";
import * as machine from "../lib/machine.mjs";

export const temp = t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-engine-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};

export const answers = () => ["G", "S", "E", "I"].flatMap(dimension =>
  Array.from({ length: 4 }, (_, item) => ({ dimension, item, halfPoints: 2,
    evidence: [`${dimension}${item}-anchor`], answer: "Agreed and pinned" })));

export const unit = (id, file, options = {}) =>
  ({ id, path: file, kind: "file", media: "code", key: null, block: null, operations: ["replace"], ...options });

export function proposer(role = "reflective_diff", family = "openai", options = {}) {
  const value = { state:"READY", provider: family, model: `${family}-proposer`, family, principal: `${family}-author`, role,
    transport: "native", estimateMs: 10, estimateMoney: 0, maxMs: 100, maxMoney: 0, ...options };
  return { ...value, id: armId(value) };
}

export function reviewer(family, estimateMs, native = false, principal = `${family}-reviewer`) {
  return { state:"READY", provider: family, family, model: `${family}-review-model`, principal,
    transport: native ? "native" : "coding-bridge", native, estimateMs, estimateMoney: 0, maxMs: 100, maxMoney: 0 };
}

const runnerSource = (log, variant, failMarker, sleepMarker, reflectionOffset, initialScore) => `
import fs from "node:fs";
import path from "node:path";
const request = JSON.parse(fs.readFileSync(0, "utf8"));
const { purpose, cases, block, panel, workspaces } = request;
const startedAt = Date.now();
const read = (root, file) => fs.readFileSync(path.join(root, file), "utf8");
const sleepMarkerPath = ${JSON.stringify(sleepMarker)};
if (sleepMarkerPath && fs.existsSync(sleepMarkerPath)) {
  const rule = JSON.parse(fs.readFileSync(sleepMarkerPath, "utf8"));
  if (!rule.purpose || rule.purpose === purpose) {
    const ms = Number(rule.ms || 0);
    if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }
}
const failMarkerPath = ${JSON.stringify(failMarker)};
if (failMarkerPath && fs.existsSync(failMarkerPath)) {
  const rule = JSON.parse(fs.readFileSync(failMarkerPath, "utf8"));
  if (!rule.purpose || rule.purpose === purpose) {
    if (rule.remaining !== undefined) {
      if (rule.remaining > 1) fs.writeFileSync(failMarkerPath, JSON.stringify({ ...rule, remaining: rule.remaining - 1 }));
      else fs.unlinkSync(failMarkerPath);
    }
    process.stderr.write(rule.stderr ?? "Judge failure: Authorization: Bearer secret_tok_12345 api_key=sk-testsecret987654321 at " + workspaces[0] + "\\n");
    process.exit(rule.exitCode ?? 2);
  }
}
const rows = workspaces.map(root => {
  const alpha = read(root, "alpha.txt");
  const beta = read(root, "beta.txt");
  if (purpose==="guard" && alpha.includes("pause-evaluation")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,700);
  let score = Number(alpha.match(/\\d+/)[0]);
  if (purpose==="validation" && ${initialScore!=null} &&
      !fs.readFileSync(${JSON.stringify(log)},"utf8").includes('"purpose":"validation"')) score=${initialScore};
  const quality = Number(beta.match(/\\d+/)[0]);
  if (purpose === "validation" && block && score > 20 && ${variant !== null} &&
      Number(block.split("-")[1]) >= ${variant}) score = 21;
  if (purpose === "reflection") score += ${reflectionOffset};
  if (purpose === "replay" && alpha.includes("replay-drift")) score++;
  const correct = !(alpha.includes("bad-union") && quality>50 || alpha.includes("guard-fail") || purpose === "hidden" && alpha.includes("hidden-fail") ||
    purpose === "reflection" && alpha.includes("minibatch-fail"));
  const observation = { combined_score: score, correct, checks: { schema: true },
    metrics: purpose==="reflection" && alpha.includes("omit-quality") ? {} : { quality }, instance_scores: Object.fromEntries(cases.map(id => [id, score])),
    ...(request.publicGeneration === "shared-prefix-v1" && (purpose === "validation" || purpose === "replay")
      ? { evidence_digest: "a".repeat(64) } : {}),
    asi_trace: purpose === "reflection" ? [{ unit: "alpha", diagnosticCode: "trace", suggestedAction: "Recheck the public score" }] : [] };
  if (purpose==="validation" && alpha.includes("partial-instances")) {
    observation.instance_scores=block==="block-0" ? {"public-one":score} : {"public-two":score+1};
  }
  return { score, observation };
});
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  purpose, cases, block, panel, workspaces, scores: rows.map(row => row.score), requestKeys: Object.keys(request),
  seed: request.seed, publicGeneration: request.publicGeneration ?? null, generationFamily: request.generationFamily ?? null,
  pid: process.pid, startedAt, endedAt: Date.now()
}) + "\\n");
const result = panel ? {
  observations: rows.map(row => row.observation),
  ballots: Object.fromEntries(request.rubric.judges.map(id => [id, rows.map(row => ({ value: row.score }))])),
} : rows[0].observation;
process.stdout.write(JSON.stringify({ boundary: request.boundary, result }));
`;

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function fixture(t, { mode = "evolve", version, tier = "deterministic", pairedSuccesses = null, reflectionOffset=0, initialScore=null,
  arms = [proposer()], reviewers = [reviewer("anthropic", 1), reviewer("xai", 2)], profile = {},
  limits = {}, publicTarget = null, extraFiles = {}, extraUnits = [], evaluationPolicy, start = true } = {}) {
  const root = temp(t);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "alpha.txt"), "score 20\nnote stable\n");
  fs.writeFileSync(path.join(repo, "beta.txt"), "quality 20\nnote stable\n");
  for (const [name, content] of Object.entries(extraFiles)) {
    fs.writeFileSync(path.join(repo, name), content);
  }

  const log = path.join(root, "calls.jsonl");
  const failMarker = path.join(root, "eval-fail.json");
  const sleepMarker = path.join(root, "eval-sleep.json");
  const script = path.join(root, "evaluate.mjs");
  const launcher = path.join(root, "runner");
  fs.writeFileSync(script, runnerSource(log, pairedSuccesses, failMarker, sleepMarker, reflectionOffset, initialScore));
  fs.writeFileSync(launcher, `#!/bin/sh\nexec ${quote(process.execPath)} "$@"\n`, { mode: 0o700 });
  const asset = sha256(fs.readFileSync(script));
  const runner = { argv: [launcher, script], executableHash: sha256(fs.readFileSync(launcher)),
    assets: [asset], boundary: "isolated:fixture", timeoutMs: 10000, maxOutputBytes: 65536, maxMemoryBytes: null };
  const groups = {};
  const split = (id, cases) => {
    groups[id] = Object.fromEntries(cases.map((item, i) => [item, `${id}-group-${i}`]));
    return { id, cases, inventoryHash: hash("split-inventory", cases), groupsHash: hash("split-groups", groups[id]) };
  };
  const reflection = split("reflection", ["anchor", "reflect-one", "reflect-two", "reflect-three"]);
  const validation = split("validation", ["public-one", "public-two"]);
  const hidden = { split: split("hidden", ["sealed-case-marker"]) };
  const preflight = { preflight: hash("preflight", "initial"), arms, reviewers };
  const rubric = tier === "rubric-hybrid" ? { text: "Rate value", anchors: { low: 0, high: 100 },
    bounds: { value: [0, 100] }, aggregation: "mean" } : null;
  const inputs = { hidden, groups, assets: { [asset]: script }, newModes: {}, rubric,
    coordinatorKey: hash("fixture", "coordinator") };
  const options = { repo, stateDir: path.join(root, "state"), run: "fixture" };
  const input = { requestId: "init", preflight, inputs, config: {
    ...(version !== undefined ? { version } : {}),
    mode, goal: "Raise score and preserve quality", inventory: ["beta.txt", "alpha.txt", ...Object.keys(extraFiles)],
    environment: hash("environment", "fixture"), interview: answers(), seed: hash("seed", "fixture"),
    scope: [unit("alpha", "alpha.txt"), unit("beta", "beta.txt"), ...extraUnits],
    evaluation: { tier, runner, verifierRunner: runner, aggregation: hash("aggregation", "fixture"),
      reflection, validation, anchors: ["anchor"], hiddenPrivateRef: hash("hidden", hidden),
      coords: [
        { id: "score", source: "combined", field: "combined_score", direction: "max", low: "0", high: "100", hardFloor: null },
        { id: "quality", source: "metric", field: "quality", direction: "max", low: "0", high: "100", hardFloor: null },
      ],
      invariants: [{ id: "schema", description: "Preserve the output contract", evidenceRule: "Replay it" }],
      rubric: rubric ? { textHash: hash("rubric-text", rubric.text), anchorsHash: hash("rubric-anchors", rubric.anchors),
        aggregationHash: hash("rubric-aggregation", [rubric.aggregation, rubric.bounds]),
        judges: ["judge-one", "judge-two"], items: ["value"], pairedStatistical: false } : null,
    },
    release: { endpoint: "score", minimumGain: 10000, floors: { quality: 100000 }, publicTarget,
      hiddenPlanHash: hash("release-plan", hidden) },
    limits: { evalCalls: 150, dispatches: 80, activeMs: 1500000, money: 10000, currency: "USD",
      hiddenReserve: { evalCalls: 16, dispatches: 0, money: 0, activeMs: 160000 }, ...limits },
    profile: { slots: 1, batch: 2, ...profile },
    ...(evaluationPolicy !== undefined ? { evaluationPolicy } : {}),
  } };
  const result = start ? machine.init(options, input) : null;
  let store = start ? machine.openRun(options) : null;
  let id = 0;
  const request = () => ({ requestId: `test-${++id}` });
  function signed(operation, worker, response, status = "ok") {
    const body = { operation, principal: worker.principal, model: worker.model,
      startMs: 100, endMs: 101, money: 0, status, response: responseHash(response) };
    return { ...body, mac: signDispatch(inputs.coordinatorKey, body) };
  }
  return {
    root, repo, options, input, preflight, get store() { return store; }, result, request, signed, failMarker, sleepMarker,
    startRun(run) {
      const target={...options,run};
      machine.init(target,{...input,...request()});
      store=machine.openRun(target);
    },
    setEvalFailure(rule) {
      if (rule === null) fs.rmSync(failMarker, { force: true });
      else fs.writeFileSync(failMarker, JSON.stringify(rule));
    },
    setEvalSleep(rule) {
      if (rule === null) fs.rmSync(sleepMarker, { force: true });
      else fs.writeFileSync(sleepMarker, JSON.stringify(rule));
    },
    calls: () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [],
    select: () => machine.selectTicket(store, request()),
    close: () => machine.closeRound(store, request()),
    edit(selection, alpha, beta) {
      if (alpha !== undefined) fs.writeFileSync(path.join(selection.workspaceSeed, "alpha.txt"), alpha);
      if (beta !== undefined) fs.writeFileSync(path.join(selection.workspaceSeed, "beta.txt"), beta);
    },
    submission(selection, hypothesis = "Increase the public score", researchReceipt = null) {
      const response = { workspace: selection.workspaceSeed, hypothesis, researchReceipt };
      return { ...request(), ticket: selection.ticket.id, ...response,
        dispatchReceipt: signed(selection.brief.operation, selection.brief.arm, response) };
    },
    submit(selection, hypothesis) {
      return machine.submit(store, this.submission(selection, hypothesis));
    },
    verify(ticket, seat = ticket.seat) {
      const identity = { ticket: ticket.ticket, bundle: ticket.bundle, planEpoch: ticket.planEpoch, seat };
      return { identity, replay: machine.verifyEval(store, { ...request(), ...identity }) };
    },
    ballot({ identity, replay }, verdict, findings = []) {
      const response = { ...identity, receipt: replay.receipt, verdict, findings };
      return { ...request(), ...response, dispatchReceipt: signed(replay.operation, replay.reviewer, response) };
    },
    vote(verification, verdict, findings) {
      return machine.vote(store, this.ballot(verification, verdict, findings));
    },
  };
}

export const veto = replay => [{ kind: "hard", rule: "schema", unit: "alpha", evidence: [replay.receipt],
  statement: "Schema handling needs a boundary check", remedy: "Add the boundary check" }];
