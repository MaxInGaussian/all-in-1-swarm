import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { canonical, hash } from "../lib/canonical.mjs";
import {
  apply, closeRound, defaultStateRoot, exportReport, openRun, requestResearch, resume,
  runLog, selectBatch, selectTicket, status, stop, submit, vote,
} from "../lib/machine.mjs";
import { currentVotes, signDispatch } from "../lib/verify.mjs";
import { fixture, proposer, reviewer, unit, veto } from "./fixtures.mjs";

const bin = fileURLToPath(new URL("../bin/all-in-1-swarm-evolve.mjs", import.meta.url));
const engine = new URL("../lib/machine.mjs", import.meta.url).href;
const baselineAlpha = "score 20\nnote stable\n";
const baselineBeta = "quality 20\nnote stable\n";
const candidateAlpha = "score 60\nnote stable\n";
const candidateBeta = "quality 45\nnote stable\n";
const file = (run, name) => path.join(run.repo, name);
const read = (run, name) => fs.readFileSync(file(run, name), "utf8");

function propose(run, alpha = candidateAlpha, beta) {
  const selection = run.select();
  run.edit(selection, alpha, beta);
  return run.submit(selection);
}

function passPanel(run, candidate) {
  let current = candidate;
  for (let seat = 0; seat < candidate.panel.length; seat++) {
    assert.equal(current.seat, seat);
    const verification = run.verify(current);
    assert.equal(verification.replay.passed, true);
    current = run.vote(verification, "PASS");
  }
  assert.equal(current.status, "ADMITTED");
  return current;
}

function releaseFiles(run) {
  const finalist = passPanel(run, propose(run, candidateAlpha, candidateBeta));
  assert.equal(run.close().phase, "RELEASE_READY");
  return { ...run.request(), bundle: finalist.bundle };
}

function interruptAfterRename(run, command, input, checkpoint) {
  // Interrupt a separate writer after a real journal or repository rename, leaving its lock behind.
  const script = `
    import fs from "node:fs";
    import path from "node:path";
    const [engine, serializedOptions, command, serializedInput, checkpoint] = process.argv.slice(1);
    const options = JSON.parse(serializedOptions);
    const machine = await import(engine);
    const store = machine.openRun(options);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      const afterFirstFile = checkpoint === "first-file" && to === path.join(options.repo, "alpha.txt");
      const afterEvalReceipt = checkpoint === "eval-receipt" &&
        path.dirname(to) === store.file("transactions", "operations") && JSON.parse(fs.readFileSync(to)).receipt;
      if (afterFirstFile || afterEvalReceipt) process.kill(process.pid, "SIGKILL");
    };
    machine[command](store, JSON.parse(serializedInput));
  `;
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "--eval", script,
    engine, JSON.stringify(run.options), command, JSON.stringify(input), checkpoint], { timeout: 10000 }),
  { signal: "SIGKILL" });
}

test("a run admits a candidate only after unanimous replay-backed review, then releases and reports it", t => {
  const run = fixture(t, { publicTarget: 600000 });
  assert.equal(run.result.phase, "ACTIVE");
  assert.equal(status(run.store).best, 200000);
  assert.equal(exportReport(run.store).baseline.snapshot, run.result.baseline);
  const selection = run.select();
  assert.equal(selection.ticket.round, 0);
  assert.equal(selection.ticket.status, "SELECTED");
  assert.equal(selection.brief.startingSnapshot, run.result.baseline);
  assert.equal(fs.readFileSync(path.join(selection.workspaceSeed, "alpha.txt"), "utf8"), baselineAlpha);
  run.edit(selection, candidateAlpha);

  const candidate = run.submit(selection);
  assert.equal(candidate.status, "VERIFYING");
  assert.equal(status(run.store).missingEvidence, 0);
  assert.throws(() => run.verify(candidate, 1), { code: "UNEXPECTED_VERIFIER_SEAT" });
  assert.throws(() => run.close(), { code: "ROUND_UNRESOLVED" });
  assert.throws(() => apply(run.store, { ...run.request(), bundle: candidate.bundle }), { code: "RELEASE_NOT_READY" });

  const first = run.verify(candidate);
  assert.equal(first.replay.passed, true);
  const next = run.vote(first, "PASS");
  assert.equal(next.status, "VERIFYING");
  assert.equal(next.seat, 1);
  assert.equal(status(run.store).best, 200000);
  const second = run.verify(next);
  assert.equal(second.replay.passed, true);
  const admitted = run.vote(second, "PASS");
  assert.equal(admitted.status, "ADMITTED");
  assert.equal(status(run.store).best, 600000);

  const close = run.request();
  const released = closeRound(run.store, close);
  assert.equal(released.phase, "RELEASE_READY");
  assert.equal(released.reason, "PUBLIC_TARGET");
  assert.equal(released.release.bundle, candidate.bundle);
  const calls = run.calls().length;
  assert.equal(canonical(closeRound(run.store, close)), canonical(released));
  assert.equal(run.calls().length, calls);

  const report = exportReport(openRun(run.options));
  assert.equal(report.finalist.artifact, candidate.artifact);
  assert.deepEqual(report.finalist.parents, [report.baseline.artifact]);
  assert.deepEqual(report.votes.map(({ verdict, bundle }) => [verdict, bundle]), [
    ["PASS", candidate.bundle], ["PASS", candidate.bundle],
  ]);
  assert.deepEqual({ ...report.hidden }, { passed: true });
  assert.equal(JSON.stringify(report).includes("sealed-case-marker"), false);
  assert.equal(read(run, "alpha.txt"), baselineAlpha);
});

test("a hard veto permits one repair and the new content hash requires a fresh unanimous vote", t => {
  const run = fixture(t);
  const original = propose(run, "score 45\nnote stable\n");
  const first = run.verify(original);
  const originalPass = run.ballot(first, "PASS");
  const second = run.verify(vote(run.store, originalPass));
  assert.equal(run.vote(second, "VETO", veto(second.replay)).status, "REPAIRABLE");
  assert.throws(() => run.close(), { code: "ROUND_UNRESOLVED" });

  const repair = run.select();
  assert.equal(repair.ticket.repairOf, original.artifact);
  assert.equal(repair.ticket.root, original.ticket);
  assert.equal(repair.brief.repair.bundle, original.bundle);
  run.edit(repair, candidateAlpha);
  const revised = run.submit(repair);
  assert.equal(revised.status, "VERIFYING");
  assert.equal(run.store.bundle(original.bundle).manifest.content_sha256, original.bundle);
  assert.equal(run.store.bundle(revised.bundle).manifest.content_sha256, revised.bundle);
  assert.notEqual(revised.bundle, original.bundle);
  assert.deepEqual(currentVotes(run.store.state(), run.store.state().tickets[revised.ticket]), []);
  assert.equal(revised.seat, 0);
  assert.throws(() => vote(run.store, { ...originalPass, ...run.request(), ticket: revised.ticket }),
    { code: "STALE_VERIFICATION" });
  assert.throws(() => run.verify(revised, 1), { code: "UNEXPECTED_VERIFIER_SEAT" });

  const fresh = run.verify(revised);
  assert.notEqual(fresh.replay.receipt, first.replay.receipt);
  const last = run.verify(run.vote(fresh, "PASS"));
  assert.equal(run.vote(last, "VETO", veto(last.replay)).status, "REJECTED");
  assert.equal(run.select().reason, "ROUND_FULL");
  assert.equal(run.close().phase, "ACTIVE");
  const report = exportReport(run.store);
  assert.equal(report.rounds[0].tickets.length, 2);
  assert.deepEqual(report.repairs, [original.ticket]);
  assert.equal(report.best, 200000);
});

test("two consecutive split generations pause until resume records a same-contract adjudication", t => {
  const run = fixture(t);
  for (const [index, score] of [40, 55].entries()) {
    const candidate = propose(run, `score ${score}\nnote stable\n`);
    const next = run.vote(run.verify(candidate), "PASS");
    const objection = run.verify(next);
    assert.equal(run.vote(objection, "VETO", veto(objection.replay)).status, "REPAIRABLE");
    const repair = run.select();
    run.edit(repair, `score ${score + 1}\nguard-fail\n`);
    assert.equal(run.submit(repair).reason, "GUARD_INVARIANT_FAILED");
    assert.equal(run.close().phase, index === 0 ? "ACTIVE" : "PAUSED_DEADLOCK");
  }
  const paused = status(run.store);
  assert.equal(paused.reason, "SPLIT_GENERATIONS");
  assert.deepEqual(paused.disputedRules, ["schema"]);
  assert.deepEqual(exportReport(run.store).rounds.map(round => round.split), [true, true]);
  assert.throws(() => run.select(), { code: "RUN_NOT_ACTIVE" });

  const request = { ...run.request(), preflight: run.preflight };
  const adjudication = { contract: paused.contract, rules: paused.disputedRules,
    clarification: "Apply the frozen schema invariant at the serialization boundary." };
  assert.throws(() => resume(run.store, request), { code: "ADJUDICATION_REQUIRED" });
  assert.throws(() => resume(run.store, { ...request, adjudication: { ...adjudication, rules: [] } }),
    { code: "INVALID_ADJUDICATION" });
  assert.throws(() => resume(run.store, { ...request, adjudication: { ...adjudication, contract: hash("test", "other") } }),
    { code: "NEW_RUN" });
  const revision = run.store.state().rev;
  const resumed = resume(run.store, { ...request, adjudication });
  assert.equal(resumed.phase, "ACTIVE");
  assert.deepEqual(resumed.disputedRules, []);
  assert.equal(resumed.round, 2);
  assert.equal(resumed.contract, paused.contract);
  const entry = JSON.parse(fs.readFileSync(run.store.file("transactions", `adjudication-${revision}.json`)));
  assert.equal(canonical(run.store.json(entry.evidence)), canonical(adjudication));
  assert.equal(run.select().ticket.round, 2);
});

test("a missing reviewer refreshes the plan epoch and restarts the same bundle at seat zero", t => {
  const run = fixture(t);
  const candidate = propose(run);
  const first = run.verify(candidate);
  const next = run.vote(first, "PASS");
  const stale = run.ballot(run.verify(next), "PASS");
  assert.deepEqual(candidate.panel, ["anthropic-reviewer", "xai-reviewer"]);
  const preflight = { ...run.preflight, preflight: hash("preflight", "replacement"),
    reviewers: [run.preflight.reviewers[0], reviewer("google", 3)] };
  assert.equal(resume(run.store, { ...run.request(), preflight }).missingEvidence, 0);
  const refreshed = run.select();
  assert.equal(refreshed.ticket, candidate.ticket);
  assert.equal(refreshed.bundle, candidate.bundle);
  assert.equal(refreshed.planEpoch, candidate.planEpoch + 1);
  assert.deepEqual(refreshed.panel, ["anthropic-reviewer", "google-reviewer"]);
  assert.deepEqual(currentVotes(run.store.state(), run.store.state().tickets[candidate.ticket]), []);
  assert.throws(() => vote(run.store, stale), { code: "STALE_VERIFICATION" });
  assert.throws(() => run.verify(refreshed, 1), { code: "UNEXPECTED_VERIFIER_SEAT" });
  passPanel(run, refreshed);
  assert.deepEqual(exportReport(run.store).votes.map(({ planEpoch, seat }) => [planEpoch, seat]), [
    [candidate.planEpoch, 0], [refreshed.planEpoch, 0], [refreshed.planEpoch, 1],
  ]);
});

for (const [limit, reason] of [["rounds", "ROUND_LIMIT"], ["attempts", "ATTEMPT_LIMIT"]]) {
  test(`the ${limit} limit closes a run without a finalist`, t => {
    const run = fixture(t, { limits: { [limit]: 1 } });
    assert.equal(propose(run, "score 50\nguard-fail\n").reason, "GUARD_INVARIANT_FAILED");
    const closed = run.close();
    assert.equal(closed.phase, "NO_FINALIST");
    assert.equal(closed.reason, reason);
    assert.equal(closed.round, 1);
    assert.equal(closed.attempts, 1);
    assert.equal(closed.reserved.evalCalls, 0);
    assert.equal(run.calls().some(({ purpose }) => purpose === "hidden"), false);
  });
}

test("a material improvement restarts the stagnation window", t => {
  const run = fixture(t, { profile: { minRounds: 2, patience: 2 } });
  passPanel(run, propose(run));
  assert.equal(run.close().phase, "ACTIVE");
  assert.equal(propose(run, "score 70\nguard-fail\n").status, "REJECTED");
  assert.equal(run.close().phase, "ACTIVE");
  assert.equal(propose(run, "score 80\nguard-fail\n").status, "REJECTED");
  const closed = run.close();
  assert.equal(closed.phase, "RELEASE_READY");
  assert.equal(closed.reason, "STAGNATION");
  assert.deepEqual(exportReport(run.store).rounds.map(round => round.material), [true, false, false]);
});

test("explicit stop cancels a selected ticket, releases its reservation and permits resume", t => {
  const run = fixture(t);
  const selection = run.select();
  const stopped = stop(run.store, run.request());
  assert.equal(stopped.phase, "STOPPED");
  assert.equal(stopped.reason, "USER_STOP");
  assert.equal(stopped.currentTicket, null);
  assert.equal(canonical(stopped.reserved), canonical(run.store.config().limits.hiddenReserve));
  assert.equal(exportReport(run.store).tickets[0].status, "CANCELLED");
  assert.throws(() => run.submit(selection), { code: "UNEXPECTED_TICKET" });
  assert.throws(() => run.select(), { code: "RUN_NOT_ACTIVE" });
  assert.equal(resume(run.store, { ...run.request(), preflight: run.preflight }).phase, "ACTIVE");
  assert.equal(run.close().round, 1);
  assert.notEqual(run.select().ticket.id, selection.ticket.id);
});

test("retrying a crashed submit reuses durable work and idempotent replay never bills twice", t => {
  const run = fixture(t);
  const request = run.request();
  const selection = selectTicket(run.store, request);
  assert.equal(canonical(selectTicket(run.store, request)), canonical(selection));
  run.edit(selection, candidateAlpha);
  const submission = run.submission(selection);
  const before = run.store.state();
  const baselineCalls = run.calls().length;
  interruptAfterRename(run, "submit", submission, "eval-receipt");
  const inFlight = run.store.file("transactions", "operations");
  assert.equal(fs.readdirSync(inFlight).length, 1);
  assert.equal(run.store.state().rev, before.rev);
  assert.equal(run.calls().length, baselineCalls + 1);

  const reopened = openRun(run.options);
  const recovered = submit(reopened, submission);
  assert.equal(recovered.status, "VERIFYING");
  assert.deepEqual(fs.readdirSync(inFlight), []);
  assert.equal(run.calls().filter(call => call.purpose === "guard").length, 1);
  const committed = reopened.state();
  assert.equal(committed.usage.evalCalls, run.calls().length);
  assert.equal(committed.usage.dispatches, before.usage.dispatches + 1);
  assert.equal(canonical(submit(reopened, submission)), canonical(recovered));
  assert.equal(reopened.state().rev, committed.rev);
  assert.equal(canonical(reopened.state().usage), canonical(committed.usage));
  assert.throws(() => submit(reopened, { ...submission, hypothesis: "Different contents" }), { code: "CONFLICT" });
});

test("multi-file apply completes after an interruption and replays the original result", t => {
  const run = fixture(t, { publicTarget: 600000 });
  const request = releaseFiles(run);
  interruptAfterRename(run, "apply", request, "first-file");
  assert.equal(read(run, "alpha.txt"), candidateAlpha);
  assert.equal(read(run, "beta.txt"), baselineBeta);
  assert.equal(status(run.store).phase, "RELEASE_READY");

  const reopened = openRun(run.options);
  const result = apply(reopened, request);
  assert.equal(result.phase, "APPLIED");
  assert.deepEqual(result.changedPaths, ["alpha.txt", "beta.txt"]);
  assert.equal(read(run, "alpha.txt"), candidateAlpha);
  assert.equal(read(run, "beta.txt"), candidateBeta);
  const report = exportReport(reopened);
  assert.equal(report.applied.after, report.finalist.snapshot);
  assert.equal(report.applied.before, run.result.baseline);
  assert.equal(canonical(apply(reopened, request)), canonical(result));
});

test("apply refuses a mid-apply user edit and preserves the remaining baseline file", t => {
  const run = fixture(t, { publicTarget: 600000 });
  const request = releaseFiles(run);
  interruptAfterRename(run, "apply", request, "first-file");
  fs.writeFileSync(file(run, "alpha.txt"), "user edit\n");

  assert.throws(() => apply(openRun(run.options), request), { code: "APPLY_CONFLICT", message: "alpha.txt" });
  assert.equal(read(run, "alpha.txt"), "user edit\n");
  assert.equal(read(run, "beta.txt"), baselineBeta);
  assert.equal(status(run.store).phase, "RELEASE_READY");
  assert.equal(exportReport(run.store).applied, null);
});

test("apply protects frozen baseline files before and after creating its journal", t => {
  const run = fixture(t, { publicTarget: 600000 });
  const candidate = passPanel(run, propose(run));
  assert.equal(run.close().phase, "RELEASE_READY");
  assert.deepEqual(run.store.bundle(candidate.bundle).manifest.files.map(({ path }) => path), ["alpha.txt"]);
  const request = { ...run.request(), bundle: candidate.bundle };

  fs.writeFileSync(file(run, "beta.txt"), "before apply edit\n");
  assert.throws(() => apply(run.store, request), { code: "BASELINE_DRIFT" });
  assert.equal(fs.existsSync(run.store.file("transactions", "apply.json")), false);
  assert.equal(read(run, "alpha.txt"), baselineAlpha);
  assert.equal(read(run, "beta.txt"), "before apply edit\n");

  fs.writeFileSync(file(run, "beta.txt"), baselineBeta);
  interruptAfterRename(run, "apply", request, "first-file");
  fs.writeFileSync(file(run, "beta.txt"), "mid-apply edit\n");
  assert.throws(() => apply(openRun(run.options), request), { code: "APPLY_CONFLICT" });
  assert.equal(read(run, "beta.txt"), "mid-apply edit\n");
  assert.equal(read(run, "alpha.txt"), candidateAlpha);
});

test("CLI handles JSON over stdin and files, explicit run selection, and ambiguous runs", t => {
  const run = fixture(t, { start: false, mode: "optimize" });
  const state = ["--state-dir", run.options.stateDir];
  const selected = [...state, "--run", run.options.run];
  const invoke = (args, input) => execFileSync(process.execPath, [bin, ...args], {
    cwd: run.repo, encoding: "utf8", input, timeout: 10000,
  });
  const json = (args, input) => JSON.parse(invoke([...args, "--json"], input));
  const cliError = (args, status, code, input) => assert.throws(() => json(args, input), error => {
    assert.equal(error.status, status);
    assert.equal(JSON.parse(error.stdout).error.code, code);
    assert.equal(error.stderr, "");
    return true;
  });

  const gate = json(["ambiguity", "--input", "-"], "[]\n");
  assert.equal(gate.passed, false);
  assert.equal(gate.next.prerequisite, "baseline");
  assert.equal(json(["ambiguity"], JSON.stringify({ interview: run.input.config.interview })).passed, true);
  cliError(["status", ...selected], 3, "RUN_NOT_FOUND");
  cliError(["init", ...selected, "--input", "-"], 2, "INTERVIEW_REQUIRED",
    JSON.stringify({ ...run.input, config: { ...run.input.config, interview: [] } }));

  const input = path.join(run.root, "init.json");
  fs.writeFileSync(input, JSON.stringify(run.input));
  assert.ok(json(["schema","init"]).properties.config.properties.evaluation);
  assert.equal(json(["example","--mode","optimize"]).config.profile.islands,1);
  const plan=json(["plan",...selected,"--input",input]);
  assert.equal(plan.valid,true);
  assert.deepEqual(run.calls(),[]);
  const launched = json(["init", ...selected, "--input", input]);
  assert.equal(plan.baseline,launched.baseline);
  assert.ok(json(["audit",...selected]).verified);
  assert.match(invoke(["status",...selected,"--compact"]),/round 0/);
  assert.equal(launched.run, run.options.run);
  assert.equal(launched.phase, "ACTIVE");
  assert.equal(json(["status", ...state]).contract, launched.contract);
  assert.match(invoke(["status", ...selected]), /^run: fixture$/m);
  const report = json(["report", ...selected, "--repo", run.repo]);
  assert.equal(report.mode, "optimize");
  assert.equal(report.baseline.snapshot, launched.baseline);
  assert.equal(report.baseline.scalar, 200000);
  assert.equal(report.lineage.length, 1);
  assert.deepEqual(report.votes, []);
  assert.equal(report.hidden, null);

  json(["init", ...state, "--run=other", "--input=-"], JSON.stringify({ ...run.input, requestId: "init-other" }));
  cliError(["status", ...state], 3, "AMBIGUOUS_RUN");
  assert.equal(json(["status", ...selected]).run, run.options.run);
});

test("defaultStateRoot respects EVOLVE_STATE_DIR and expands leading tilde", () => {
  const prev = process.env.EVOLVE_STATE_DIR;
  try {
    const customDir = path.join(os.tmpdir(), "custom-evolve-state-root");
    process.env.EVOLVE_STATE_DIR = customDir;
    assert.equal(defaultStateRoot(), path.resolve(customDir));
    process.env.EVOLVE_STATE_DIR = "~/custom-evolve-tilde";
    assert.equal(defaultStateRoot(), path.resolve(path.join(os.homedir(), "custom-evolve-tilde")));
    delete process.env.EVOLVE_STATE_DIR;
    assert.ok(defaultStateRoot().endsWith(path.join(".local", "share", "all-in-1-swarm", "state", "evolve")));
  } finally {
    if (prev === undefined) delete process.env.EVOLVE_STATE_DIR;
    else process.env.EVOLVE_STATE_DIR = prev;
  }
});

test("engine enforces Feishu apply-block, digest-binding, and no-apply-recovery env guards", () => {
  const prevBlock = process.env.EVOLVE_FEISHU_BLOCK_APPLY;
  const prevApproved = process.env.EVOLVE_FEISHU_APPROVED_BUNDLE;
  try {
    const fakeBundle = "a".repeat(64);
    const otherBundle = "b".repeat(64);
    process.env.EVOLVE_FEISHU_BLOCK_APPLY = "1";
    delete process.env.EVOLVE_FEISHU_APPROVED_BUNDLE;
    assert.throws(
      () => apply({}, { requestId: "req-block", bundle: fakeBundle }),
      (err) => err?.code === "APPLY_CONFIRMATION_REQUIRED"
    );

    process.env.EVOLVE_FEISHU_BLOCK_APPLY = "0";
    process.env.EVOLVE_FEISHU_APPROVED_BUNDLE = fakeBundle;
    assert.throws(
      () => apply({}, { requestId: "req-mismatch", bundle: otherBundle }),
      (err) => err?.code === "BUNDLE_APPROVAL_MISMATCH"
    );
  } finally {
    if (prevBlock === undefined) delete process.env.EVOLVE_FEISHU_BLOCK_APPLY;
    else process.env.EVOLVE_FEISHU_BLOCK_APPLY = prevBlock;
    if (prevApproved === undefined) delete process.env.EVOLVE_FEISHU_APPROVED_BUNDLE;
    else process.env.EVOLVE_FEISHU_APPROVED_BUNDLE = prevApproved;
  }
});

test("v2 enforces parent-relative edit budget pre-eval while allowing parent-small / baseline-large children", t => {
  const rewrite = proposer("structural_rewrite", "openai", { model: "openai-rewrite" });
  const diff = proposer("reflective_diff", "openai", { model: "openai-diff" });
  const run = fixture(t, {
    arms: [rewrite, diff],
    extraFiles: { "gamma.txt": "gamma 1\n" },
    extraUnits: [unit("gamma", "gamma.txt")],
    profile: { slots: 1, exploitMaxUnits: 2, exploitMaxPatchBytes: 8192 },
  });

  // Round 0: structural_rewrite (explore) creates a >10KB baseline-relative admitted parent.
  const s0 = run.select();
  assert.equal(s0.brief.intent, "explore");
  assert.equal(s0.brief.editBudget, null);
  const largePayload = "score 55\n" + "line-padding-content-0123456789\n".repeat(350); // ~11KB vs baseline
  run.edit(s0, largePayload);
  const c0 = passPanel(run, run.submit(s0));
  run.close();

  // Round 1: reflective_diff (exploit) with >8192B parent-relative patch fails PRE-EVAL (0 evaluator calls).
  const s1 = run.select();
  assert.equal(s1.brief.intent, "exploit");
  assert.deepEqual(s1.brief.editBudget, { maxUnits: 2, maxPatchBytes: 8192 });
  const callsBeforeOversize = run.calls().length;
  run.edit(s1, "score 70\n" + "completely-rewritten-oversize-body-abcdefghij\n".repeat(250));
  const rejectedDiff = run.submit(s1);
  assert.equal(rejectedDiff.status, "REJECTED");
  assert.equal(rejectedDiff.reason, "PARENT_DIFF_LIMIT");
  assert.equal(run.calls().length, callsBeforeOversize, "Oversized parent-relative exploit diff must fail before evaluator spend");
  run.close();

  // Round 2: another exploit ticket touching 3 units (> exploitMaxUnits=2) fails pre-eval with PARENT_UNIT_LIMIT.
  // Force exploit via reflective_diff-only run to test PARENT_UNIT_LIMIT & parent-small/baseline-large pass cleanly.
  const run2 = fixture(t, {
    arms: [diff],
    extraFiles: { "gamma.txt": "gamma 1\n" },
    extraUnits: [unit("gamma", "gamma.txt")],
    profile: { slots: 1, exploitMaxUnits: 2, exploitMaxPatchBytes: 8192 },
  });
  const a0 = run2.select();
  const callsBeforeUnits = run2.calls().length;
  run2.edit(a0, "score 40\nnote a\n", "quality 30\nnote b\n");
  fs.writeFileSync(path.join(a0.workspaceSeed, "gamma.txt"), "gamma 2\n");
  const rejectedUnits = run2.submit(a0);
  assert.equal(rejectedUnits.status, "REJECTED");
  assert.equal(rejectedUnits.reason, "PARENT_UNIT_LIMIT");
  assert.equal(run2.calls().length, callsBeforeUnits);
  run2.close();

  // Parent-small / baseline-large child: use optimize mode with exploreFraction=0 so selection deterministically
  // anchors on the endpoint incumbent across steps (~5KB each from baseline -> ~10KB cumulative, <=8192B parent-relative).
  const run3 = fixture(t, {
    mode: "optimize",
    arms: [diff],
    profile: { slots: 1, islands: 1, exploreFraction: 0, exploitMaxUnits: 2, exploitMaxPatchBytes: 8192 },
  });
  const b0 = run3.select();
  const step1Body = "score 45\n" + "step1-block-0123456789abcdef\n".repeat(180); // ~5.2KB
  run3.edit(b0, step1Body);
  const p1 = passPanel(run3, run3.submit(b0));
  run3.close();

  const b1 = run3.select();
  assert.equal(b1.brief.parentId, p1.artifact);
  // Add ~5KB on top of step1Body -> ~10.4KB cumulative baseline diff (>8192B), but ~5.2KB parent-relative diff (<=8192B)!
  const step2Body = step1Body.replace("score 45", "score 70") + "step2-block-0123456789abcdef\n".repeat(170);
  run3.edit(b1, step2Body);
  const p2 = passPanel(run3, run3.submit(b1));
  const c2 = run3.store.state().history[p2.artifact];
  assert.ok(c2.changedBytes > 8192, `Expected baseline-relative changedBytes > 8192, got ${c2.changedBytes}`);
  assert.ok(c2.parentPatchBytes <= 8192, `Expected parent-relative patchBytes <= 8192, got ${c2.parentPatchBytes}`);
  assert.deepEqual(c2.parentUnits, ["alpha"]);
  run3.close();

  // Next selection on bloated parent (>8192 baseline diff) flags distillRecommended + parentComparison + deduplicated ASI!
  const b2 = run3.select();
  assert.equal(b2.brief.distillRecommended, true);
  assert.ok(typeof b2.brief.distillGuidance === "string" && b2.brief.distillGuidance.length > 0);
  assert.equal(b2.brief.parentComparison.parent, p2.artifact);
  assert.equal(b2.brief.parentComparison.endpointDelta, 250000);
  assert.equal(b2.brief.publicEvidence[0].evidence.length, 1, "Repeated reflection ASI traces must be deduplicated");
});

test("v2 2 consecutive closed nonmaterial rounds trigger bounded endpoint-incumbent exploit refinement at slots=1", t => {
  const diff = proposer("reflective_diff", "openai", { model: "openai-diff" });
  const pareto = proposer("pareto_explore", "openai", { model: "openai-pareto" });
  const rewrite = proposer("structural_rewrite", "openai", { model: "openai-rewrite" });
  const run = fixture(t, {
    arms: [pareto, rewrite, diff],
    profile: { slots: 1, islands: 1, minRounds: 6, patience: 6, stagnationExploitRounds: 2 },
  });

  // R0: material improvement -> incumbent peaks at score 75.
  const s0 = run.select();
  run.edit(s0, "score 75\nnote stable\n");
  const champion = passPanel(run, run.submit(s0));
  run.close();

  // R1: nonmaterial (guard fail).
  const s1 = run.select();
  run.edit(s1, "score 60\nguard-fail\n");
  assert.equal(run.submit(s1).status, "REJECTED");
  run.close();

  // R2: nonmaterial (guard fail).
  const s2 = run.select();
  run.edit(s2, "score 62\nguard-fail\n");
  assert.equal(run.submit(s2).status, "REJECTED");
  run.close();

  // R3: after 2 closed nonmaterial rounds, v2 MUST reserve this slot for bounded exploit on endpointIncumbent (champion)!
  const s3 = run.select();
  assert.equal(s3.brief.intent, "exploit");
  assert.equal(s3.brief.arm.role, "reflective_diff");
  assert.deepEqual(s3.ticket.parents, [champion.artifact]);
  assert.equal(s3.ticket.target, "score");
  assert.deepEqual(s3.ticket.editBudget, { maxUnits: 2, maxPatchBytes: 8192 });
  assert.equal(s3.researchTask, null);

  // Fallback when no reflective_diff arm is ready: anchors on incumbent/endpoint while exempting non-reflective arm from editBudget.
  const rewriteOnly = fixture(t, {
    arms: [rewrite],
    profile: { slots: 1, islands: 1, minRounds: 6, patience: 6, stagnationExploitRounds: 2 },
  });
  const w0 = rewriteOnly.select();
  rewriteOnly.edit(w0, "score 70\nnote stable\n");
  const wChamp = passPanel(rewriteOnly, rewriteOnly.submit(w0));
  rewriteOnly.close();
  for (const sc of [61, 62]) {
    const ws = rewriteOnly.select();
    rewriteOnly.edit(ws, `score ${sc}\nguard-fail\n`);
    rewriteOnly.submit(ws);
    rewriteOnly.close();
  }
  const w3 = rewriteOnly.select();
  assert.deepEqual(w3.ticket.parents, [wChamp.artifact]);
  assert.equal(w3.ticket.target, "score");
  assert.equal(w3.brief.intent, "explore");
  assert.equal(w3.ticket.editBudget, null);
});

test("v2 cross-round combine works at slots=1 and multi-unit lessons are marked joint", t => {
  const diff = proposer("reflective_diff", "openai", { model: "openai-diff" });
  const combine = proposer("combine", "combiner", { model: "combiner-model" });
  const run = fixture(t, {
    arms: [diff, combine],
    profile: { slots: 1, islands: 1, combineCooldown: 2, rolePriors: {
      reflective_diff: 450000, structural_rewrite: 450000, pareto_explore: 450000, research: 200000, combine: 900000,
    } },
  });

  // R0: improve alpha only (score=60, quality=20).
  const s0 = run.select();
  run.edit(s0, "score 60\nnote stable\n");
  const cAlpha = passPanel(run, run.submit(s0));
  run.close();

  // R1: improve beta only from baseline (score=20, quality=80) — wait, force parent=baseline via direct edit or separate branch:
  // Admit a sibling on beta by selecting and editing beta while keeping alpha at baseline? Wait: if parent is cAlpha, editing beta creates descendant.
  // So let's use 2 islands so island 1 starts at baseline!
  const run2 = fixture(t, {
    arms: [diff, combine],
    profile: { slots: 1, islands: 2, migration: 4, combineCooldown: 2, rolePriors: {
      reflective_diff: 450000, structural_rewrite: 450000, pareto_explore: 450000, research: 200000, combine: 900000,
    } },
  });
  // R0 (island 0, parent=baseline): improve alpha -> (60, 20)
  const r0 = run2.select();
  run2.edit(r0, "score 60\nnote stable\n");
  const aBranch = passPanel(run2, run2.submit(r0));
  run2.close();
  // R1 (island 1, parent=baseline): improve beta -> (20, 80)
  const r1 = run2.select();
  assert.deepEqual(r1.ticket.parents, [run2.store.state().archive.baseline]);
  run2.edit(r1, undefined, "quality 80\nnote stable\n");
  const bBranch = passPanel(run2, run2.submit(r1));
  run2.close();

  // R2 (slots=1!): cross-round disjoint pair (aBranch, bBranch) exists -> combine is selected!
  const r2 = run2.select();
  assert.equal(r2.brief.arm.role, "combine");
  assert.equal(r2.brief.intent, "combine");
  assert.equal(r2.ticket.ancestor, run2.store.state().archive.baseline);
  assert.deepEqual([...r2.ticket.parents].sort(), [aBranch.artifact, bBranch.artifact].sort());
  // Combined workspace has both alpha=60 and beta=80; tweak slightly to avoid ANCESTOR_NO_OP and admit.
  run2.edit(r2, "score 65\nnote combined\n", "quality 85\nnote combined\n");
  passPanel(run2, run2.submit(r2));
  run2.close();

  const report = exportReport(run2.store);
  const jointLesson = report.lessons.find(item => item.kind === "gain" && item.unit === "joint");
  assert.ok(jointLesson, "Multi-unit combined gain must be attributed to 'joint' instead of units[0]");
  assert.equal(jointLesson.attribution, "joint");
  const singleLesson = report.lessons.find(item => item.kind === "gain" && item.unit === "alpha");
  assert.ok(singleLesson);
  assert.equal(singleLesson.attribution, "single");
});

test("v1 legacy run preserves v1 state/status semantics without silent migration while report derives new columns", t => {
  const run = fixture(t, { version: 1, profile: { slots: 1 } });
  assert.equal(run.store.config().version, 1);
  assert.equal(run.store.state().version, 1);
  assert.equal(Object.hasOwn(run.store.config().profile, "exploitMaxUnits"), false);

  const s0 = run.select();
  assert.equal(Object.hasOwn(s0.ticket, "intent"), false, "v1 ticket must not add v2 fields");
  assert.equal(Object.hasOwn(s0.brief, "editBudget"), false, "v1 brief must not add v2 fields");
  // Even a >8192B edit is accepted under v1 (no silent v2 parent-relative cap applied to v1 runs).
  run.edit(s0, "score 60\n" + "legacy-v1-body-0123456789\n".repeat(360));
  const c0 = passPanel(run, run.submit(s0));
  run.close();

  const stateSnapshotBeforeResume = canonical(run.store.state());
  assert.equal(run.store.state().version, 1);
  const st = status(run.store);
  assert.equal(st.best, 600000);
  assert.equal(Object.hasOwn(st, "endpointIncumbent"), false, "v1 status shape remains unchanged");

  // Resume keeps v1 version and contract untouched.
  const resumed = resume(run.store, { ...run.request(), preflight: run.preflight });
  assert.equal(resumed.phase, "ACTIVE");
  assert.equal(run.store.state().version, 1);
  assert.notEqual(canonical(run.store.state()), stateSnapshotBeforeResume); // rev/readiness incremented cleanly

  // Report derives new provenance columns in memory for v1 without mutating state.
  const report = exportReport(run.store);
  assert.equal(report.endpointIncumbent.artifact, c0.artifact);
  assert.equal(report.ticketSummary.length, 1);
  assert.equal(report.ticketSummary[0].intent, "exploit");
  assert.equal(report.ticketSummary[0].selectedParent, report.baseline.artifact);
  assert.equal(report.ticketSummary[0].endpointDelta, 400000);
  assert.equal(report.ticketSummary[0].archiveContribution, "endpoint_gain");
  assert.equal(report.ticketSummary[0].admissionRoute, "scalar_gain");
  assert.equal(run.store.state().tickets[s0.ticket.id].intent, undefined, "report must derive v1 columns in memory only");
});

test("v2 credit() awards evaluated reward on non-infra INCOMPLETE (WALL_LIMIT/MONEY_LIMIT) instead of zeroing", t => {
  const arm = proposer("reflective_diff", "openai", { maxMoney: 5, estimateMoney: 0 });
  const revA = { ...reviewer("anthropic", 1), maxMoney: 5, estimateMoney: 0 };
  const revB = { ...reviewer("xai", 2), maxMoney: 5, estimateMoney: 0 };
  const run = fixture(t, {
    arms: [arm],
    reviewers: [revA, revB],
    limits: { money: 25 },
    profile: { slots: 1 },
  });
  const sel = run.select();
  run.edit(sel, "score 80\nnote stable\n");
  const cand = run.submit(sel);
  assert.equal(cand.status, "VERIFYING");
  const next = vote(run.store, run.ballot(run.verify(cand), "PASS"));
  const v1 = run.verify(next);
  // Set usage.money=20 so charging money=5 on seat 1 triggers MONEY_LIMIT after passing eval.
  const statePath = run.store.file("state.json");
  const rawState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  rawState.usage.money = 20;
  fs.writeFileSync(statePath, canonical(rawState));
  const payload = { ...v1.identity, receipt: v1.replay.receipt, verdict: "PASS", findings: [] };
  const body = { operation: v1.replay.operation, principal: v1.replay.reviewer.principal, model: v1.replay.reviewer.model,
    startMs: 100, endMs: 101, money: 5, status: "ok", response: run.ballot(v1, "PASS").dispatchReceipt.response };
  const finished = vote(run.store, {
    ...run.request(), ...payload,
    dispatchReceipt: { ...body, mac: signDispatch(run.input.inputs.coordinatorKey, body) },
  });
  assert.equal(finished.status, "INCOMPLETE");
  assert.equal(finished.reason, "MONEY_LIMIT");
  const proposerDispatch = run.store.state().dispatches.find(d => d.ticket === sel.ticket.id && d.arm === sel.ticket.arm);
  assert.ok(Number.isSafeInteger(proposerDispatch.reward) && proposerDispatch.reward > 0,
    `Expected positive evaluated reward on post-eval MONEY_LIMIT, got ${proposerDispatch.reward}`);
});

test("multi-proposer select-batch dispatches diverse parallel slots with isolated workspaces and out-of-order resolution", t => {
  const armCodex = proposer("reflective_diff", "openai", { model: "gpt-6.2-sol", principal: "codex-worker" });
  const armGlm = proposer("structural_rewrite", "zhipu", { model: "glm-5.4", principal: "glm-worker" });
  const armGrok = proposer("pareto_explore", "xai", { model: "grok-4.7", principal: "grok-oauth-worker" });
  const revA = reviewer("anthropic", 1);
  const revB = reviewer("google", 2);
  const run = fixture(t, {
    arms: [armCodex, armGlm, armGrok],
    reviewers: [revA, revB],
    profile: { slots: 3 },
  });

  const batch = selectBatch(run.store, { ...run.request(), count: 3 });
  assert.equal(batch.selected.length, 3);
  assert.equal(batch.activeCount, 3);

  // All 3 slots must get distinct isolated workspaceSeeds and distinct model families.
  const seeds = new Set(batch.selected.map(s => s.workspaceSeed));
  const families = new Set(batch.selected.map(s => s.brief.arm.family));
  assert.equal(seeds.size, 3);
  assert.equal(families.size, 3);
  assert.equal(status(run.store).activeTickets.length, 3);

  // close-round must refuse while any active ticket remains unresolved.
  assert.throws(() => run.close(), /ROUND_UNRESOLVED/);

  // Resolve tickets out of order: slot 2 first (admitted), slot 0 second (rejected on minibatch), slot 1 third (admitted).
  const [s0, s1, s2] = batch.selected;
  run.edit(s2, "score 70\nnote slot2\n");
  const c2 = passPanel(run, run.submit(s2));
  assert.equal(c2.status, "ADMITTED");
  assert.equal(c2.isNewBest, true);
  assert.equal(c2.scoreSummary.validationScalar, 700000);

  run.edit(s0, "score 10\nnote slot0-regress\n");
  const c0 = run.submit(s0);
  assert.equal(c0.status, "REJECTED");
  assert.equal(c0.scoreSummary.minibatchBeforeQ, 200000);
  assert.equal(c0.scoreSummary.minibatchAfterQ, 100000);

  run.edit(s1, "score 85\nnote slot1-best\n");
  const c1 = passPanel(run, run.submit(s1));
  assert.equal(c1.status, "ADMITTED");
  assert.equal(c1.isNewBest, true);

  const closed = run.close();
  assert.equal(closed.best, 850000);
  assert.equal(closed.round, 1);
  assert.equal(closed.currentTicket, null);
});

test("any proposer can request on-demand @web-researcher lookups (even in optimize mode) and GEPA logs record full score trajectory", t => {
  const armCodex = proposer("reflective_diff", "openai", { model: "gpt-6.2-sol", principal: "codex-worker" });
  const armGlm = proposer("pareto_explore", "zhipu", { model: "glm-5.4", principal: "glm-worker" });
  const researcher = proposer("research", "google", {
    provider: "native", model: "gemini-4-hydrogen", principal: "web-researcher", transport: "native",
  });
  const revA = reviewer("anthropic", 1);
  const revB = reviewer("xai", 2);
  const run = fixture(t, {
    mode: "optimize",
    arms: [armCodex, armGlm, researcher],
    reviewers: [revA, revB],
    profile: { slots: 2, research: false },
  });

  // Select 2 parallel proposers in optimize mode (where auto-research is disabled by default).
  const batch = selectBatch(run.store, { ...run.request(), count: 2 });
  assert.equal(batch.selected.length, 2);
  assert.equal(batch.selected[0].researchTask, null);
  assert.equal(batch.selected[1].researchTask, null);

  // Proposer 0 requests 2 external references on demand from @web-researcher.
  const req1 = requestResearch(run.store, {
    ...run.request(), ticket: batch.selected[0].ticket.id, query: "GEPA reflective mutation prompt structure",
  });
  assert.equal(req1.activeResearchCount, 1);
  assert.equal(req1.researchTask.arm.principal, "web-researcher");

  // Submitting before settling pending research must fail closed with RESEARCH_NOT_FROZEN.
  run.edit(batch.selected[0], "score 75\nnote researched\n");
  assert.throws(() => run.submit(batch.selected[0]), /RESEARCH_NOT_FROZEN/);

  const card1 = {
    technique: "Reflective ASI trace compression",
    source: "https://github.com/gepa-ai/gepa",
    locator: "src/gepa/core/engine.py",
    hypothesis: "Include structured per-case failure traces in reflection to raise score",
  };
  const rec1 = submit(run.store, {
    ...run.request(), ticket: batch.selected[0].ticket.id, operation: req1.researchTask.operation, card: card1,
    dispatchReceipt: run.signed(req1.researchTask.operation, researcher, { card: card1 }),
  });
  assert.ok(rec1.researchReceipt);

  // Request a second reference on the same ticket!
  const req2 = requestResearch(run.store, {
    ...run.request(), ticket: batch.selected[0].ticket.id, query: "ShinkaEvolve island archive diversity",
  });
  assert.equal(req2.activeResearchCount, 2);
  const card2 = {
    technique: "Island parent diversity decay",
    source: "https://arxiv.org/abs/2501.00001",
    locator: "section-3",
    hypothesis: "Balance incumbent exploitation with novelty islands",
  };
  const rec2 = submit(run.store, {
    ...run.request(), ticket: batch.selected[0].ticket.id, operation: req2.researchTask.operation, card: card2,
    dispatchReceipt: run.signed(req2.researchTask.operation, researcher, { card: card2 }),
  });
  assert.equal(rec2.researchReceipts.length, 2);
  assert.equal(rec2.brief.researchCards.length, 2);

  // Proposer 0 submits citing both researchReceipts.
  const sub0 = submit(run.store, {
    ...run.request(), ticket: batch.selected[0].ticket.id, workspace: batch.selected[0].workspaceSeed,
    hypothesis: "Apply GEPA + ShinkaEvolve cards", researchReceipts: rec2.researchReceipts,
    dispatchReceipt: run.signed(batch.selected[0].brief.operation, batch.selected[0].brief.arm, {
      workspace: batch.selected[0].workspaceSeed, hypothesis: "Apply GEPA + ShinkaEvolve cards", researchReceipts: rec2.researchReceipts,
    }),
  });
  assert.equal(sub0.status, "VERIFYING");
  assert.equal(sub0.scoreSummary.validationScalar, 750000);
  const admitted0 = passPanel(run, sub0);
  assert.equal(admitted0.status, "ADMITTED");

  // Proposer 1 also requests its own research card in the same round!
  const reqP1 = requestResearch(run.store, {
    ...run.request(), ticket: batch.selected[1].ticket.id, query: "Pareto frontier tie-breaking",
  });
  const card3 = {
    technique: "Pareto floor-first tie breaking",
    source: "https://example.org/pareto",
    locator: "sec-2",
    hypothesis: "Focus weak floor metric when gaps tie",
  };
  const rec3 = submit(run.store, {
    ...run.request(), ticket: batch.selected[1].ticket.id, operation: reqP1.researchTask.operation, card: card3,
    dispatchReceipt: run.signed(reqP1.researchTask.operation, researcher, { card: card3 }),
  });
  run.edit(batch.selected[1], "score 55\nnote p1\n");
  const sub1 = submit(run.store, {
    ...run.request(), ticket: batch.selected[1].ticket.id, workspace: batch.selected[1].workspaceSeed,
    hypothesis: "Focus floor metric", researchReceipt: rec3.researchReceipt,
    dispatchReceipt: run.signed(batch.selected[1].brief.operation, batch.selected[1].brief.arm, {
      workspace: batch.selected[1].workspaceSeed, hypothesis: "Focus floor metric", researchReceipt: rec3.researchReceipt,
    }),
  });
  passPanel(run, sub1);
  run.close();

  // Verify GEPA-style run_log.jsonl, progress.log, `log` CLI command, and report enrichment!
  const logData = runLog(run.store);
  assert.ok(fs.existsSync(logData.logPath));
  assert.ok(fs.existsSync(logData.jsonlPath));
  assert.ok(logData.events.some(e => e.event === "baseline_evaluated"));
  assert.ok(logData.events.some(e => e.event === "research_requested"));
  assert.ok(logData.events.some(e => e.event === "research_recorded"));
  assert.ok(logData.events.some(e => e.event === "candidate_evaluated" && e.scores?.validationScalar === 750000));
  assert.ok(logData.events.some(e => e.event === "verifier_vote" && e.isNewBest === true));
  assert.ok(logData.events.some(e => e.event === "round_closed"));
  assert.match(logData.progressText, /\[Iter 0 \| Baseline\]/);
  assert.match(logData.progressText, /Subsample:/);
  assert.match(logData.progressText, /Found a better program/);
  assert.match(logData.progressText, /\[Round 1 \| Closed\]/);

  // CLI `log --tail 5 --json` works end-to-end.
  const cliOut = execFileSync(process.execPath, [
    bin, "log", "--repo", run.repo, "--state-dir", run.options.stateDir, "--run", run.options.run, "--tail", "5", "--json",
  ], { encoding: "utf8" });
  const parsedLog = JSON.parse(cliOut);
  assert.equal(parsedLog.events.length, 5);
  assert.ok(parsedLog.pareto.bestScalar === 750000);

  const rep = exportReport(run.store);
  assert.equal(rep.ticketSummary[0].researchCards.length, 2);
  assert.equal(rep.ticketSummary[1].researchCards.length, 1);
  assert.ok(rep.gepaLog.totalEvents >= 10);
  assert.ok(rep.pareto.objectiveFront);

  // Verify live_progress.json structured pipeline state is written cleanly.
  const liveProgressPath = run.store.file("live_progress.json");
  assert.ok(fs.existsSync(liveProgressPath));
  const lp = JSON.parse(fs.readFileSync(liveProgressPath, "utf8"));
  assert.equal(lp.runId, run.options.run);
  assert.equal(lp.currentStepId, "done");
  assert.ok(Array.isArray(lp.steps) && lp.steps.length >= 5);
  assert.ok(lp.steps.every(s => s.status === "done"));
});
