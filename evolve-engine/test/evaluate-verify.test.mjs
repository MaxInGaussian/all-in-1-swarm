import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { canonical, parseJSON } from "../lib/canonical.mjs";
import { observations, redactStderr, reflectionCases, rubricBallots, signTest, verifyBundleSnapshot } from "../lib/evaluate.mjs";
import { retryEval, status, submit, vote } from "../lib/machine.mjs";
import { authenticateDispatch, currentVotes, expectedSeat, panelBudget, researchCard, reviewBrief, selectPanel,
  splitRound, validateVote } from "../lib/verify.mjs";
import { fixture, proposer, reviewer, veto } from "./fixtures.mjs";

const evaluation = (run, ticket) => run.store.readReceipt(run.store.state().history[ticket.artifact].eval);

test("the evaluator runs a guard and public minibatch before full validation", t => {
  const run = fixture(t);
  const config = run.store.config();
  const batch = reflectionCases(config, 0);
  assert.equal(batch.length, 3);
  assert.equal(batch[0], "anchor");
  assert.deepEqual(batch, reflectionCases(config, 0));

  const first = run.select();
  run.edit(first, "score 35\nminibatch-fail\n");
  const failed = run.submit(first);
  assert.equal(failed.reason, "MINIBATCH_INCORRECT");
  assert.deepEqual(run.calls().map(call => call.purpose), ["reflection", "validation", "guard", "reflection", "reflection"]);
  assert.deepEqual(run.calls().at(-1).cases, batch);
  assert.equal(evaluation(run, failed).trials.length, 0);
  run.close();

  const second = run.select();
  const before = run.calls().length;
  run.edit(second, "score 60\nnote stable\n");
  const passed = run.submit(second);
  assert.equal(passed.status, "VERIFYING");
  const secondBatch = reflectionCases(config, second.ticket.round);
  assert.deepEqual(run.calls().slice(before).map(({ purpose, cases, scores }) => [purpose, cases, scores]), [
    ["guard", ["anchor"], [60]],
    ["reflection", secondBatch, [20]],
    ["reflection", secondBatch, [60]],
    ["reflection", ["anchor"], [60]], // Metric coordinates need an anchor-only observation.
    ["validation", ["public-one", "public-two"], [60]],
  ]);
  const { expected, manifest } = verifyBundleSnapshot(run.store, config, passed.bundle);
  assert.equal(manifest.content_sha256, passed.bundle);
  assert.equal(expected.scalar, 600000);
  assert.equal(expected.anchor.quality, 200000);
  assert.ok(manifest.members.some(member => member.path === "asi/diagnostics.json"));
  assert.ok(run.calls().flatMap(call => call.workspaces).every(dir => !fs.existsSync(dir)));
  assert.equal(fs.readFileSync(path.join(run.repo, "alpha.txt"), "utf8"), "score 20\nnote stable\n");
});

test("large zero-gain minibatches stop before full evaluation outside the probe cadence", t => {
  const run = fixture(t);
  const first = run.select();
  run.edit(first, "score 35\nguard-fail\n");
  assert.equal(run.submit(first).reason, "GUARD_INVARIANT_FAILED");
  run.close();
  const selection = run.select();
  assert.equal(selection.ticket.ordinal, 1);
  run.edit(selection, "rating 20\nreplacement\nmore\nthird\n");
  assert.equal(run.submit(selection).reason, "MINIBATCH_NO_GAIN");
  assert.equal(run.calls().filter(call => call.purpose === "validation").length, 1);
});

test("exact one-sided paired sign test treats effects equal to the minimum as failures", () => {
  assert.deepEqual(signTest([2, 2, 2, 2, 2, 2, 1, 0], 1, 50000),
    { successes: 6, pNumerator: "37", pDenominator: "256", passed: false });
  assert.deepEqual(signTest([2, 2, 2, 2, 2, 2, 2, 1], 1, 50000),
    { successes: 7, pNumerator: "9", pDenominator: "256", passed: true });
  assert.equal(signTest([2, 2, 2, 2, 2, 2, 2, 2], 1, 3906).passed, false);
  assert.throws(() => signTest([], 1, 50000), { code: "INVALID_TRIAL_COUNT" });
});

for (const successes of [6, 7]) {
  test(`noisy-statistical pipeline pairs candidate and control with shared seeds for ${successes}/8 successes`, t => {
    const run = fixture(t, { tier: "noisy-statistical", pairedSuccesses: successes });
    const ticket = run.select();
    run.edit(ticket, "score 65\nnote stable\n");
    const result = run.submit(ticket);
    assert.equal(result.status, successes === 6 ? "REJECTED" : "VERIFYING");
    const evidence = evaluation(run, result);
    assert.equal(evidence.decision, successes === 6 ? "SIGN_TEST_FAILED" : "PASS");
    assert.equal(evidence.pNumerator, successes === 6 ? "37" : "9");
    assert.equal(evidence.pDenominator, "256");
    const paired = run.calls().filter(call => call.purpose === "validation").slice(1);
    assert.equal(paired.length, 16);
    for (const [i, trial] of evidence.trials.entries()) {
      const [left, right] = paired.slice(i * 2, i * 2 + 2);
      assert.equal(left.seed, right.seed);
      assert.equal(left.block, trial.block);
      assert.equal(right.block, trial.block);
      assert.equal(trial.controlScore, 200000);
      assert.equal(trial.candidateScore, i < successes ? 650000 : 210000);
      assert.equal(left.scores[0], trial.order === "candidate-first" ? trial.candidateScore / 10000 : 20);
    }
    assert.equal(new Set(evidence.trials.map(trial => trial.seed)).size, 8);
  });
}

test("rubric ballot aggregation reverses panel positions, takes a judge median, and validates integer ranges", () => {
  const config = { items: ["score"], judges: ["a", "b", "c"] };
  const rubric = { bounds: { score: [0, 10] } };
  const pair = parseJSON(JSON.stringify([
    { a: [{ score: 9 }, { score: 1 }], b: [{ score: 6 }, { score: 4 }], c: [{ score: 0 }, { score: 10 }] },
    { a: [{ score: 3 }, { score: 7 }], b: [{ score: 2 }, { score: 8 }], c: [{ score: 10 }, { score: 0 }] },
  ]), { decimals: true });
  assert.deepEqual(rubricBallots(config, rubric, pair, 2).scores, [700000, 300000]);
  assert.throws(() => rubricBallots(config, rubric, [pair[0], { a: [], b: [], c: [] }], 2),
    { code: "INVALID_RUBRIC_BALLOT" });
  pair[0].a[0].score = parseJSON("1.5", { decimals: true });
  assert.throws(() => rubricBallots(config, rubric, pair, 2), { code: "INVALID_RUBRIC_BALLOT" });
});

test("rubric-hybrid runs blind in both orders and replay audits its public ballots", t => {
  const run = fixture(t, { tier: "rubric-hybrid" });
  const ticket = run.select();
  run.edit(ticket, "score 65\nnote stable\n");
  const result = run.submit(ticket);
  assert.equal(result.status, "VERIFYING");
  const panel = run.calls().filter(call => call.panel && call.scores.length === 2);
  assert.deepEqual(panel.map(call => call.scores), [[65, 20], [20, 65]]);
  for (const call of panel) {
    assert.ok(call.requestKeys.includes("rubric"));
    assert.ok(["candidate", "control", "parents", "ticket", "artifact"].every(key => !call.requestKeys.includes(key)));
    assert.deepEqual(call.workspaces.map(dir => path.basename(dir)), ["0", "1"]);
  }
  const verification = run.verify(result);
  assert.equal(verification.replay.passed, true);
  assert.equal(evaluation(run, result).scalar, 650000);
  assert.equal(run.calls().at(-1).purpose, "replay");
});

test("evaluator output enforces invariants and keeps hidden ASI out of observations", t => {
  const run = fixture(t);
  const config = run.store.config();
  const parsed = text => parseJSON(text, { decimals: true });
  assert.throws(() => observations(config, parsed('{"combined_score":12,"correct":true}'), "guard", ["anchor"]),
    { code: "MISSING_INVARIANT" });
  const output = parsed('{"combined_score":12,"correct":true,"checks":{"schema":false},"metrics":{"quality":20},"asi_trace":[{"unit":"alpha","diagnosticCode":"one","suggestedAction":"private"}]}');
  const verdict = observations(config, output, "hidden", ["hidden"]);
  assert.equal(verdict.correct, false);
  assert.deepEqual(verdict.asi, []);
});

test("verifier tiers enforce distinct eligible reviewers and reserve replay and retry costs", () => {
  const author = proposer();
  const a = reviewer("anthropic", 10);
  const b = reviewer("xai", 20);
  const c = reviewer("deepseek", 30);
  const native1 = reviewer("gemini", 5, true, "native-1");
  const native2 = reviewer("gemini", 6, true, "native-2");
  for (const [rows, tier, expected] of [
    [[c, a, b, native1, native2], "A", [a, b, c]],
    [[b, a, native1, native2], "B", [a, b]],
    [[a, native1, native2], "B1", [native1, a]],
    [[native2, native1], "C", [native1, native2]],
    [[native1], "C", []],
  ]) {
    const result = selectPanel(rows, author);
    assert.equal(result.tier, tier);
    assert.deepEqual(result.panel, expected);
  }
  const sameFamily = reviewer("openai", 1);
  assert.equal(selectPanel([a, b, c, sameFamily], author).panel.includes(sameFamily), false);
  const samePrincipal = { ...a, principal: author.principal };
  assert.equal(selectPanel([samePrincipal, native1], author).panel.length, 0);
  assert.deepEqual(selectPanel([a, b, native1, native2], author, () => false).panel, []);
  assert.deepEqual({ ...panelBudget([a, b], 50) }, { dispatches: 4, evalCalls: 2, activeMs: 500, money: 0 });
});

test("verifiers reject unpinned vetoes and stale approvals scoped to another bundle or epoch", () => {
  const config = { evaluation: { invariants: [{ id: "schema" }] }, scope: [{ id: "alpha" }] };
  const pinned = veto({ receipt: "receipt" });
  assert.equal(validateVote("VETO", pinned, config, "receipt").verdict, "VETO");
  assert.equal(validateVote("VETO", [{ ...pinned[0], evidence: ["looks wrong"] }], config, "receipt").verdict, "INCOMPLETE");
  assert.equal(validateVote("PASS", pinned, config, "receipt").verdict, "INCOMPLETE");
  const ticket = { id: "ticket", bundle: "bundle", planEpoch: 1, panel: ["one", "two"] };
  const pass = { ticket: ticket.id, bundle: ticket.bundle, planEpoch: ticket.planEpoch, verdict: "PASS", seat: 0, findings: [] };
  const stale = { ...pass, bundle: "older", seat: 1 };
  const state = { ledger: [stale, pass, { ...pass, planEpoch: 0, seat: 1 }] };
  assert.deepEqual(currentVotes(state, ticket), [pass]);
  assert.equal(expectedSeat(state, ticket), 1);
  assert.deepEqual(splitRound([...state.ledger, { ...pass, verdict: "VETO", seat: 1, findings: pinned }], ["ticket"]), ["schema"]);
  assert.ok(Buffer.byteLength(reviewBrief("f".repeat(64), 2, "a".repeat(64))) < 4000);
});

test("Stage 0 replay and independent Stage 1/2 votes are ordered and unanimous", t => {
  const run = fixture(t, { reviewers: [reviewer("anthropic", 1), reviewer("xai", 2), reviewer("deepseek", 3)] });
  const selected = run.select();
  run.edit(selected, "score 47\nnote stable\n");
  let ticket = run.submit(selected);
  assert.equal(ticket.tier, "A");
  assert.equal(ticket.status, "VERIFYING");
  assert.throws(() => run.verify(ticket, 1), { code: "UNEXPECTED_VERIFIER_SEAT" });
  assert.throws(() => vote(run.store, { ...run.request(), ticket: ticket.ticket, bundle: ticket.bundle,
    planEpoch: ticket.planEpoch, seat: 0, receipt: "none" }), { code: "REPLAY_REQUIRED", exit: 4 });
  for (const seat of [0, 1, 2]) {
    assert.equal(ticket.seat, seat);
    const verification = run.verify(ticket);
    const { replay } = verification;
    assert.equal(replay.passed, true);
    assert.equal(run.calls().at(-1).purpose, "replay");
    assert.ok(!fs.existsSync(run.calls().at(-1).workspaces[0]));
    assert.equal(fs.statSync(replay.receiptPath).mode & 0o777, 0o444);
    assert.equal(fs.statSync(path.join(replay.evidenceDir, "diff.patch")).mode & 0o777, 0o444);
    const ballot = run.ballot(verification, "PASS");
    assert.deepEqual(authenticateDispatch(run.input.inputs.coordinatorKey, ballot.dispatchReceipt,
      { operation: replay.operation, worker: replay.reviewer, response: {
        ...verification.identity, receipt: replay.receipt, verdict: "PASS", findings: [],
      } }), { status: "ok", ms: 1, money: 0 });
    assert.throws(() => vote(run.store, { ...ballot, verdict: "VETO" }), { code: "UNAUTHENTICATED_DISPATCH" });
    ticket = vote(run.store, ballot);
    assert.equal(ticket.status, seat === 2 ? "ADMITTED" : "VERIFYING");
    assert.equal(status(run.store).best, seat === 2 ? 470000 : 200000);
  }
});

test("failed replay pauses the panel and cannot authorize a vote", t => {
  const run = fixture(t);
  const selection = run.select();
  run.edit(selection, "score 55\nreplay-drift\n");
  const ticket = run.submit(selection);
  const verification = run.verify(ticket);
  assert.equal(verification.replay.passed, false);
  assert.equal(verification.replay.reason, "REPLAY_MISMATCH");
  assert.equal(status(run.store).phase, "WAITING_VERIFIER");
  assert.throws(() => run.vote(verification, "PASS"), { code: "REPLAY_REQUIRED" });
});

test("native research cards require a pinned HTTP source, locator, bounded text, and exact fields", () => {
  const card = { technique: "Cache", source: "https://example.invalid/spec", locator: "section 3", hypothesis: "Reduce repeated work" };
  assert.equal(canonical(researchCard(card)), canonical(card));
  assert.equal(researchCard({ ...card, source: "file:///tmp/private" }), null);
  assert.equal(researchCard({ ...card, source: "https://user@example.invalid/spec" }), null);
  assert.equal(researchCard({ ...card, hypothesis: "漢".repeat(1400) }), null);
  assert.equal(researchCard({ ...card, extra: "field" }), null);
});

test("v2 EVALUATOR_PROCESS_FAILURE persists redacted capped diagnostics, charges once, sets quality=null, and supports bounded idempotent retry-eval", t => {
  const run = fixture(t);
  const selection = run.select();
  run.edit(selection, "score 65\nnote stable\n");
  const longStderr = "Judge 4 (GLM) failed: Bearer tok_supersecret999 api_key=sk-abcdef1234567890 " + "x".repeat(4000);
  run.setEvalFailure({ purpose: "validation", exitCode: 3, remaining: 1, stderr: longStderr });

  const submission = run.submission(selection);
  const failed = submit(run.store, submission);
  assert.equal(failed.status, "INCOMPLETE");
  assert.equal(failed.reason, "EVALUATOR_PROCESS_FAILURE");
  assert.equal(failed.failure.stage, "validation");
  assert.equal(failed.failure.exitCode, 3);
  assert.equal(failed.failure.signal, null);
  assert.match(failed.failure.invocationId, /^[a-f0-9]{64}$/);
  assert.ok(Buffer.byteLength(failed.failure.stderrSnippet) <= 2048);
  assert.equal(failed.failure.stderrSnippet.includes("tok_supersecret999"), false);
  assert.equal(failed.failure.stderrSnippet.includes("sk-abcdef1234567890"), false);
  assert.ok(failed.failure.stderrSnippet.includes("[REDACTED]"));

  const stateAfterFail = run.store.state();
  const candidate = stateAfterFail.history[failed.artifact];
  assert.equal(candidate.scalar, null);
  assert.deepEqual({ ...candidate.vector }, {});
  assert.equal(candidate.evalFailure.exitCode, 3);
  assert.equal(stateAfterFail.archive.admitted.includes(failed.artifact), false);
  const proposerDispatch = stateAfterFail.dispatches.find(d => d.ticket === failed.ticket && d.arm === selection.ticket.arm);
  assert.equal(proposerDispatch.reward, null, "Evaluator process failure must record quality=null, never 0");

  // Idempotent replay of the exact same submit requestId must NOT double-charge or re-run evaluator.
  const evalCallsAfterFail = stateAfterFail.usage.evalCalls;
  const dispatchesAfterFail = stateAfterFail.usage.dispatches;
  const replayed = submit(run.store, submission);
  assert.equal(canonical(replayed), canonical(failed));
  assert.equal(run.store.state().usage.evalCalls, evalCallsAfterFail);
  assert.equal(run.store.state().usage.dispatches, dispatchesAfterFail);

  // Bounded retry-eval reuses cached reflection receipts without re-charging proposer and recovers cleanly.
  const retryReq = { ...run.request(), ticket: failed.ticket };
  const callsBeforeRetry = run.calls().length;
  const retried = retryEval(run.store, retryReq);
  assert.equal(retried.status, "VERIFYING");
  assert.equal(retried.evalRetries, 1);
  assert.equal(run.store.state().usage.dispatches, dispatchesAfterFail, "retry-eval must not double-charge proposer dispatch");
  const retryCalls = run.calls().slice(callsBeforeRetry);
  assert.equal(retryCalls.filter(call => call.purpose === "reflection").length, 0, "valid reflection cache should be reused on retry");
  assert.equal(retryCalls.filter(call => call.purpose === "validation").length, 1);

  // Idempotent replay of retry-eval with same requestId does not double-charge.
  const evalCallsAfterRetry = run.store.state().usage.evalCalls;
  assert.equal(canonical(retryEval(run.store, retryReq)), canonical(retried));
  assert.equal(run.store.state().usage.evalCalls, evalCallsAfterRetry);

  // Verify panel admission succeeds after recovery and settles positive reward.
  let current = retried;
  for (let seat = 0; seat < retried.panel.length; seat++) {
    const v = run.verify(current);
    current = run.vote(v, "PASS");
  }
  assert.equal(current.status, "ADMITTED");
  const finalDispatch = run.store.state().dispatches.find(d => d.ticket === failed.ticket && d.arm === selection.ticket.arm);
  assert.ok(finalDispatch.reward > 0);
});

test("v2 retry-eval enforces maxEvalRetries bound and hidden failure never leaks stderr", t => {
  const run = fixture(t, { publicTarget: 600000 });
  const selection = run.select();
  run.edit(selection, "score 65\nnote stable\n");
  run.setEvalFailure({ purpose: "validation", exitCode: 1, stderr: "persistent crash secret=topsecret123" });
  const failed = run.submit(selection);
  assert.equal(failed.status, "INCOMPLETE");
  const firstRetry = retryEval(run.store, { ...run.request(), ticket: failed.ticket });
  assert.equal(firstRetry.status, "INCOMPLETE");
  assert.equal(firstRetry.evalRetries, 1);
  assert.throws(() => retryEval(run.store, { ...run.request(), ticket: failed.ticket }), { code: "EVAL_RETRY_EXHAUSTED" });

  // Stale closed-round INCOMPLETE tickets must NEVER be resurrected by retry-eval.
  const runClosed = fixture(t);
  const cs0 = runClosed.select();
  runClosed.edit(cs0, "score 65\nnote stable\n");
  runClosed.setEvalFailure({ purpose: "validation", exitCode: 1, stderr: "transient crash" });
  const cFailed = runClosed.submit(cs0);
  assert.equal(cFailed.status, "INCOMPLETE");
  runClosed.close();
  assert.throws(() => retryEval(runClosed.store, { ...runClosed.request(), ticket: cFailed.ticket }), { code: "UNEXPECTED_TICKET" });

  // Clear failure, admit a fresh candidate in round 1, then fail hidden evaluation and verify no stderr leaks.
  run.setEvalFailure(null);
  run.close();
  const s2 = run.select();
  run.edit(s2, "score 70\nnote stable\n");
  let ticket = run.submit(s2);
  for (let seat = 0; seat < ticket.panel.length; seat++) ticket = run.vote(run.verify(ticket), "PASS");
  assert.equal(ticket.status, "ADMITTED");
  run.setEvalFailure({ purpose: "hidden", exitCode: 9, stderr: "SEALED_SECRET_LEAK" });
  const closed = run.close();
  assert.equal(closed.phase, "NO_RELEASE");
  const hiddenReceipt = run.store.readReceipt(run.store.state().hiddenReceipt, true);
  assert.equal(JSON.stringify(hiddenReceipt).includes("SEALED_SECRET_LEAK"), false);
  assert.equal(hiddenReceipt.evaluation.failure, undefined);
});

test("v2 reflection and validation cache keys are strictly separated and redactStderr handles multibyte UTF-8 safely", t => {
  const run = fixture(t);
  const s1 = run.select();
  run.edit(s1, "score 60\nnote stable\n");
  const submitted = run.submit(s1);
  assert.equal(submitted.status, "VERIFYING");
  const evalCalls = run.calls();
  assert.ok(evalCalls.some(c => c.purpose === "reflection"));
  assert.ok(evalCalls.some(c => c.purpose === "validation"));
  const cacheFiles = fs.readdirSync(run.store.file("transactions")).filter(name => name.startsWith("cache-"));
  assert.ok(cacheFiles.length >= 1);
  for (const file of cacheFiles) {
    const receiptId = JSON.parse(fs.readFileSync(run.store.file("transactions", file), "utf8"));
    const receipt = run.store.readReceipt(receiptId);
    assert.ok(receipt.plan, "Cached entry must be a reflection plan");
  }
  const redacted = redactStderr("Error at /tmp/swarm-eval-abc123/0 Bearer mytoken12345 " + "漢".repeat(1000), 120);
  assert.ok(Buffer.byteLength(redacted) <= 120);
  assert.equal(redacted.includes("mytoken12345"), false);
  assert.ok(redacted.includes("<eval-tmp>"));
});
