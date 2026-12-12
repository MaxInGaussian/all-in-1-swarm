import assert from "node:assert/strict";
import test from "node:test";
import { admit, admissionRoute, cell, classifyAdmissionRoute, commonAncestor, distill, eligiblePairs, emptyArchive,
  endpointIncumbent, finalist, frontier, isAdmittable, parentProbabilities, paretoTarget, progress, rebuild,
  scratchpad } from "../lib/archive.mjs";
import { assignCredit, chooseOperators, indices, reward } from "../lib/bandit.mjs";
import { SCALE, canonical, fixed, fromQ, toQ } from "../lib/canonical.mjs";
import { familyOf, modeDefaults, normalizeArm } from "../lib/contract.mjs";
import { anchorVector, behavioralDistance, fingerprints, jaccard, postNovelty, preNovelty, smallEdit,
  structuralDistance } from "../lib/novelty.mjs";
import { proposer } from "./fixtures.mjs";

const contents = text => new Map([["unit", Buffer.from(text)]]);

test("novelty fingerprints tokenize k=5 shingles and compare weighted structural and behavioral distances", () => {
  const base = contents("a b c d e f");
  const first = fingerprints(base, base);
  const second = fingerprints(contents("a b c d e g"), base);
  assert.deepEqual([...first.shingles], ['["unit",["a","b","c","d","e"]]', '["unit",["b","c","d","e","f"]]']);
  assert.equal(fingerprints(contents("short!"), base).shingles.size, 1);
  assert.equal(second.changes.size, 2);
  assert.equal(toQ(jaccard(first.shingles, second.shingles)), 666667);
  assert.equal(jaccard(new Set(), new Set()), 0n);
  assert.equal(toQ(structuralDistance(first, second)), 766667);
  assert.equal(behavioralDistance({ a: 100000, b: 500000 }, { a: 300000, b: 400000 }), fromQ(150000));
  assert.equal(behavioralDistance({ a: 1 }, { b: 1 }), null);
  const anchors = anchorVector({ instances: { a: 1, b: 2 }, vector: { speed: 3 } }, ["b", "a"], []);
  assert.deepEqual({ ...anchors }, { a: 1, b: 2 });
  assert.deepEqual({ ...anchorVector({ instances: {}, vector: { speed: 3, score: 4 } }, ["a"],
    [{ id: "speed", source: "metric" }, { id: "score", source: "combined" }]) }, { speed: 3 });
});

test("novelty probes every fourth attempt and retains the small one-line exception", () => {
  const original = contents("a\nb\nc\nd\n");
  const tiny = contents("a\nnew\nc\nd\n");
  const larger = contents("x\ny\nz\nd\n");
  assert.equal(smallEdit(tiny, original, ["unit"]), true);
  assert.equal(smallEdit(larger, original, ["unit"]), false);
  assert.equal(smallEdit(tiny, original, ["unit", "other"]), false);
  const fp = fingerprints(tiny, original);
  const previous = [{ artifact: "prior", anchor: { score: 500000 }, fingerprint: fp }];
  const profile = { structMin: 100000 };
  assert.deepEqual(Array.from({ length: 9 }, (_, ordinal) => preNovelty(fp, previous, profile, ordinal, false).allowed),
    [true, false, false, false, true, false, false, false, true]);
  const probe = preNovelty(fp, previous, profile, 4, false);
  assert.equal(probe.close.length, 1);
  assert.equal(postNovelty({ score: 539999 }, probe.close, 40000, false), false);
  assert.equal(postNovelty({ score: 540000 }, probe.close, 40000, false), true);
  assert.equal(postNovelty({}, probe.close, 40000, false), false);
  assert.equal(preNovelty(fp, previous, profile, 1, true).allowed, true);
  assert.equal(postNovelty({}, probe.close, 40000, true), true);
});

const candidate = (artifact, score, quality, options = {}) => ({
  artifact, scalar: score, vector: { score, quality }, changedBytes: 4, units: [], parents: [],
  island: 0, ...options,
});

function landscape(profile = {}) {
  const config = {
    scope: [{ id: "a" }, { id: "b" }],
    evaluation: { coords: [{ id: "score", source: "combined" }, { id: "quality", source: "metric" }] },
    release: { endpoint: "quality", floors: { score: 450000 } },
    profile: { ...modeDefaults("evolve").profile, ...profile },
  };
  const base = candidate("base", 200000, 200000);
  const a = candidate("a", 800000, 300000, { units: ["a"], parents: ["base"] });
  const b = candidate("b", 500000, 900000, { units: ["b"], parents: ["base"], island: 1 });
  const weak = candidate("weak", 250000, 550000, { units: ["a", "b"], parents: ["a"], island: 0 });
  const history = { base, a, b, weak };
  const archive = emptyArchive(base.artifact, config);
  for (const row of [a, b, weak]) admit(archive, history, config, row);
  return { archive, config, history, base, a, b, weak };
}

test("GEPA Pareto frontier, cell coverage, progress, and finalist preserve multiple objectives", () => {
  const { archive, config, history, base, a, b, weak } = landscape();
  assert.deepEqual(archive.front, ["a", "b"]);
  assert.deepEqual({ ...archive.winners }, { score: ["a"], quality: ["b"] });
  assert.equal(cell(a, base, config), "2:0");
  assert.equal(cell(b, base, config), "2:2");
  assert.equal(archive.islands[0].cells["3:1"], "weak");
  assert.equal(admissionRoute(archive, history, config, candidate("extra", 210000, 530000, { units: ["a", "b"] }), weak), false);
  assert.equal(admissionRoute(archive, history, config, candidate("coverage", 210000, 700000, { units: ["a", "b"] }), weak), true);
  assert.deepEqual(progress(archive, history, config), { best: 900000, hv: 540000, incumbent: "b", coverage: 4 });
  assert.equal(finalist(archive, history, config), b);
  const equal = candidate("tie", 800000, 300000, { changedBytes: 1 });
  assert.deepEqual(frontier([a, equal, b], ["score", "quality"]).front, ["b", "tie"]);
});

test("ShinkaEvolve parent weighting mixes rank power law, sigmoid, coverage, and offspring discount", () => {
  const { archive, history, config } = landscape();
  const islandId = 0;
  const ids = archive.islands[islandId].residents;
  const actual = parentProbabilities(archive, history, config, islandId);
  const { rankAlpha, sigmoidLambda, uniform, coverage } = config.profile;
  const values = ids.map(id => history[id].scalar / 1e6);
  const median = [...values].sort((a, b) => a - b)[1];
  const ratio = array => array.map(value => value / array.reduce((a, b) => a + b, 0));
  const expected = counts => {
    const rank = ratio(values.map((value, i) => (1 + values.filter(other => other > value).length) ** (-rankAlpha / 1e6) /
      (1 + (counts[ids[i]] ?? 0))));
    const sigmoid = ratio(values.map((value, i) => 1 / (1 + Math.exp(-sigmoidLambda / 1e6 * (value - median))) /
      (1 + (counts[ids[i]] ?? 0))));
    return ids.map((id, i) => {
      const mass = (Number(id === "a") + Number(id === "weak")) / 2;
      return uniform / 1e6 / ids.length + (1 - uniform / 1e6) *
        ((1 - coverage / 1e6) * (rank[i] + sigmoid[i]) / 2 + coverage / 1e6 * mass);
    });
  };
  assert.deepEqual(ids.map(id => toQ(actual[id])), expected({}).map(x => Math.round(x * 1e6)));
  assert.ok(actual.a > actual.weak && actual.weak > actual.base);
  assert.ok(ids.every(id => actual[id] >= fixed("0.04")));
  archive.offspring.a = 10;
  const discounted = parentProbabilities(archive, history, config, islandId);
  assert.ok(discounted.a < actual.a);
  assert.deepEqual(ids.map(id => toQ(discounted[id])), expected({ a: 10 }).map(x => Math.round(x * 1e6)));
  assert.equal(toQ(Object.values(discounted).reduce((a, b) => a + b, 0n)), 1000000);
});

test("ring migration freezes outgoing elites and recombination needs a common ancestor plus disjoint gains", () => {
  const { archive, history, config } = landscape({ islands: 3 });
  rebuild(archive, history, config, true);
  assert.ok(archive.islands[1].residents.includes("a"));
  assert.ok(archive.islands[2].residents.includes("b"));
  assert.equal(archive.islands[2].residents.includes("a"), false);
  assert.equal(commonAncestor(history, "a", "b"), "base");
  assert.equal(commonAncestor(history, "a", "weak"), null);
  const changed = (_, child) => child.units;
  const [pair] = eligiblePairs(archive, history, config, changed);
  assert.deepEqual(pair, { parents: ["a", "b"], ancestor: "base", units: [["a"], ["b"]],
    gains: [["score"], ["quality"]], complement: SCALE / 2n, scalarSum: 1300000 });
  assert.deepEqual(eligiblePairs(archive, history, config, () => ["a"]), []);
  assert.deepEqual(eligiblePairs(archive, history, { ...config, profile: { ...config.profile, coordGain: 800000 } }, changed), []);
  archive.usedPairs.push(pair.parents);
  assert.deepEqual(eligiblePairs(archive, history, config, changed), []);
});

test("discounted UCB accounts for age, policy priors, latency, cost and infrastructure failures", () => {
  const profile = { ...modeDefaults("evolve").profile, discount: 500000 };
  const a = proposer("reflective_diff", "a");
  const b = proposer("reflective_diff", "b");
  const history = [
    { arm: a.id, ordinal: 0, status: "ok", reward: 1000000, ms: 10, money: 0 },
    { arm: b.id, ordinal: 2, status: "ok", reward: 1000000, ms: 10, money: 0 },
  ];
  const observed = indices([a, b], history, 2, profile);
  const expected = count => Math.round(1e6 * ((count + 0.9) / (count + 2) +
    0.3 * Math.sqrt(Math.log(3.25) / (1 + count)) - 0.08 * 10 / 60000));
  assert.equal(observed[a.id], expected(0.25));
  assert.equal(observed[b.id], expected(1));
  assert.equal(observed[b.id] > observed[a.id], true);
  const pending = [...history, { arm: b.id, ordinal: 2, status: "pending", reward: 0, ms: 60000, money: 1000000 }];
  assert.deepEqual(indices([a, b], pending, 2, profile), observed);
  const failed = [...history, { arm: b.id, ordinal: 2, status: "infra", reward: null, ms: 60000, money: 1000000 }];
  assert.equal(indices([a, b], failed, 2, profile)[b.id], Math.round(1e6 *
    (1.9 / 3 + 0.3 * Math.sqrt(Math.log(3.25) / 2) - 0.08 * 60020 / 3 / 60000 - 0.1 / 3)));
});

test("family floor treats Grok OAuth and xAI API as one family and excludes unknown identities", () => {
  const grok = normalizeArm(proposer("reflective_diff", "other", { provider: "grok-oauth" }));
  const xai = normalizeArm(proposer("reflective_diff", "xai", { model: "grok-test" }));
  const fallback = proposer("structural_rewrite", "anthropic");
  const unknown = proposer("pareto_explore", "unknown");
  assert.equal(grok.family, "xai");
  assert.equal(xai.family, "xai");
  assert.equal(familyOf("openrouter", "x-ai/grok-test", "unresolved"), "xai");
  assert.equal(familyOf("unknown", "test", "unresolved"), "unknown");
  const arms = [grok, xai, fallback, unknown];
  const dispatches = [grok, xai].map((arm, ordinal) =>
    ({ arm: arm.id, ticket: `t${ordinal}`, ordinal, status: "ok", reward: 1000000, ms: 10, money: 0 }));
  const choose = options => chooseOperators({ arms, historicalArms: arms, dispatches, tickets: {}, rounds: [],
    ordinal: 2, round: 1, profile: modeDefaults("evolve").profile, pair: null, affordable: () => true, ...options });
  assert.equal(choose().arm, fallback);
  assert.notEqual(choose({ affordable: ([arm]) => arm !== fallback }).arm, fallback);
});

test("combine and native research dispatch obey cadence, eligibility, budget and mode gates", () => {
  const ordinary = proposer();
  const combine = proposer("combine", "combiner");
  const research = proposer("research", "search");
  const arms = [ordinary, combine, research];
  const dispatches = [0, 1].map(ordinal => ({ arm: ordinary.id, ticket: `t${ordinal}`, ordinal,
    status: "ok", reward: 0, ms: 10, money: 0 }));
  const tickets = { t0: { round: 0 }, t1: { round: 1 } };
  const pair = { parents: ["a", "b"] };
  const profile = modeDefaults("evolve").profile;
  const choose = options => chooseOperators({ arms, historicalArms: arms, dispatches, tickets, rounds: [],
    ordinal: 2, round: 1, profile, pair, affordable: () => true, ...options });
  assert.deepEqual(choose(), { arm: combine, pair, research: null });
  assert.equal(choose({ pair: null }).research, research);
  assert.equal(choose({ dispatches: dispatches.slice(0, 1) }).research, null);
  assert.equal(choose({ pair: null, profile: { ...profile, research: false } }).research, null);
  assert.equal(choose({ round: 2 }).arm, ordinary);
  assert.equal(choose({ affordable: batch => batch.length === 1 && !batch.includes(combine) }).research, null);
  const merged = [...dispatches, { arm: combine.id, ticket: "m", ordinal: 2, status: "pending" }];
  assert.equal(choose({ dispatches: merged, ordinal: 3 }).arm, ordinary);
  const researched = [...dispatches, { arm: research.id, ticket: "t1", ordinal: 2, status: "pending" }];
  assert.equal(choose({ dispatches: researched, ordinal: 3, pair: null }).research, null);
  const stagnation = { ...profile, rolePriors: { ...profile.rolePriors, research: 0 } };
  assert.equal(choose({ pair: null, profile: stagnation }).research, null);
  assert.equal(choose({ pair: null, profile: stagnation, rounds: [{ material: false }, { material: false }] }).research, research);
});

test("credit measures positive gain above the parent envelope and splits assisted rewards", () => {
  const { config, base, a, b } = landscape();
  const child = candidate("child", 900000, 950000);
  const amount = reward(child, [a, b], base, config);
  assert.equal(amount, Math.round((Math.exp(0.55 * 0.1 + 0.45 * 0.075) - 1) / (Math.E - 1) * 1e6));
  assert.equal(reward(a, [a, b], base, config), 0);
  assert.equal(reward(null, [a, b], base, config), 0);
  assert.deepEqual(assignCredit(100001, true), { proposer: 75001, research: 25000 });
  assert.deepEqual(assignCredit(amount, false), { proposer: amount, research: 0 });
});

test("reflective lessons coalesce evidence, prioritize vetoes, and enforce both eviction limits", () => {
  const event = (i, options = {}) => ({ kind: "gain", unit: "alpha", signal: `s${i}`, action: "  Try   a check ",
    evidence: `r${i}`, round: i, impact: i, ...options });
  const input = Array.from({ length: 20 }, (_, i) => event(i));
  const hard = event(0, { kind: "veto", unit: "beta", signal: "scope" });
  const lessons = distill([...input, hard]);
  assert.equal(lessons.length, 12);
  assert.equal(lessons[0].kind, "veto");
  assert.equal(lessons[1].signal, "s19");
  assert.equal(lessons.at(-1).signal, "s9");
  const reinforced = distill(Array.from({ length: 5 }, (_, i) =>
    ({ ...hard, evidence: `r${i}`, round: i })).concat(hard))[0];
  assert.deepEqual(reinforced.evidence, ["r3", "r4", "r0"]);
  assert.equal(reinforced.support, 5);
  assert.equal(reinforced.lastRound, 4);
  assert.equal(reinforced.action, "Try a check");
  const long = distill(input.map(e => ({ ...e, action: "漢".repeat(100), evidence: e.evidence.repeat(32) })));
  assert.ok(long.length < 12);
  assert.ok(Buffer.byteLength(canonical(long)) <= 3072);
  assert.ok(Buffer.byteLength(canonical([...long, distill([{ ...input[0], action: "漢".repeat(100),
    evidence: "r0".repeat(32) }])[0]])) > 3072);
  assert.equal(Buffer.byteLength(long[0].action), 240);
  const focused = scratchpad(lessons, ["alpha"]);
  assert.equal(focused[0].unit, "alpha");
  assert.ok(Buffer.byteLength(canonical(focused)) <= 1536);
});

test("v2 parentProbabilities anchors the endpoint incumbent above weaker specialists while preserving offspring decay", () => {
  const coords = [
    { id: "total", source: "combined" },
    { id: "m1", source: "metric" },
    { id: "m2", source: "metric" },
    { id: "m3", source: "metric" },
    { id: "m4", source: "metric" },
  ];
  const config = {
    version: 2,
    scope: [{ id: "u1" }, { id: "u2" }, { id: "u3" }, { id: "u4" }],
    evaluation: { coords },
    release: { endpoint: "total", floors: {} },
    profile: { ...modeDefaults("evolve", 2).profile, islands: 1 },
  };
  const make = (artifact, total, m1, m2, m3, m4, extra = {}) => ({
    artifact, scalar: total, vector: { total, m1, m2, m3, m4 }, changedBytes: 100, units: ["u1"], parents: ["base"],
    island: 0, ...extra,
  });
  const base = make("base", 722500, 700000, 700000, 700000, 700000, { parents: [], units: [] });
  const r2 = make("r2", 752500, 760000, 740000, 740000, 750000);
  const r3 = make("r3", 760000, 750000, 780000, 760000, 750000);
  const r6 = make("r6", 747500, 710000, 720000, 790000, 720000);
  const r7 = make("r7", 752500, 720000, 730000, 750000, 810000);
  const history = { base, r2, r3, r6, r7 };
  const archive = emptyArchive("base", config);
  for (const row of [r2, r3, r6, r7]) admit(archive, history, config, row);
  assert.equal(endpointIncumbent(archive, history, config).artifact, "r3");

  archive.offspring.r3 = 3;
  archive.offspring.r2 = 2;
  archive.offspring.r7 = 0;
  const probs = parentProbabilities(archive, history, config, 0);
  assert.equal(toQ(Object.values(probs).reduce((a, b) => a + b, 0n)), 1000000);
  assert.ok(probs.r3 > probs.r7, `Expected incumbent r3 (${toQ(probs.r3)}) > weaker specialist r7 (${toQ(probs.r7)})`);
  assert.ok(probs.r3 > probs.r2);
  assert.ok(probs.r3 > probs.r6);

  archive.offspring.r3 = 12;
  const decayed = parentProbabilities(archive, history, config, 0);
  assert.ok(decayed.r3 < probs.r3, "Offspring decay must still reduce incumbent draw share as offspring grow");
  assert.ok(decayed.r3 > decayed.r6, "Incumbent anchor keeps r3 ahead of much weaker specialist r6");
});

test("v2 paretoTarget falls back from tied-0 gaps to declared floor deficit or endpoint instead of lexicographic first", () => {
  const coords = [
    { id: "a_lex_first", source: "metric", hardFloor: null },
    { id: "z_endpoint", source: "combined", hardFloor: null },
    { id: "m_floored", source: "metric", hardFloor: 600000 },
  ];
  const base = { artifact: "base", scalar: 750000, vector: { a_lex_first: 800000, z_endpoint: 750000, m_floored: 700000 },
    changedBytes: 0, units: [], parents: [], island: 0 };
  const history = { base };
  const archive = { baseline: "base", admitted: ["base"], front: ["base"] };

  const v1Config = { version: 1, evaluation: { coords }, release: { endpoint: "z_endpoint", floors: {} } };
  assert.equal(paretoTarget(archive, history, v1Config, base), "a_lex_first");

  const v2Config = { version: 2, evaluation: { coords }, release: { endpoint: "z_endpoint", floors: {} } };
  assert.equal(paretoTarget(archive, history, v2Config, base), "z_endpoint");

  const deficient = { ...base, artifact: "def", vector: { a_lex_first: 800000, z_endpoint: 750000, m_floored: 500000 } };
  assert.equal(paretoTarget({ baseline: "def", admitted: ["def"], front: ["def"] }, { def: deficient }, v2Config, deficient), "m_floored");
});

test("v2 chooseOperators enables cross-round combine at slots=1 with cooldown fairness guard and forceExploit", () => {
  const diff = proposer("reflective_diff", "openai");
  const rewrite = proposer("structural_rewrite", "openai", { model: "openai-rewrite" });
  const combine = proposer("combine", "combiner");
  const research = proposer("research", "search");
  const arms = [diff, rewrite, combine, research];
  const dispatches = [
    { arm: rewrite.id, ticket: "t0", ordinal: 0, status: "ok", reward: 0, ms: 10, money: 0 },
    { arm: diff.id, ticket: "t1", ordinal: 1, status: "ok", reward: 0, ms: 10, money: 0 },
  ];
  const tickets = { t0: { round: 0 }, t1: { round: 1 } };
  const pair = { parents: ["a", "b"] };
  const profile = modeDefaults("evolve", 2).profile;
  const choose = options => chooseOperators({
    arms, historicalArms: arms, dispatches, tickets, rounds: [], ordinal: 2, round: 2,
    profile, pair, affordable: () => true, version: 2, ...options,
  });

  // Cross-round combine is eligible in round 2 even with zero dispatches in round 2 (slots=1)!
  const selected = choose();
  assert.equal(selected.arm, combine);
  assert.equal(selected.pair, pair);

  // Immediately after combine, fairness cooldown blocks back-to-back combines so ordinary arms are not starved.
  const afterCombine = [...dispatches, { arm: combine.id, ticket: "t2", ordinal: 2, status: "ok", reward: 1000000, ms: 10, money: 0 }];
  assert.notEqual(choose({ dispatches: afterCombine, tickets: { ...tickets, t2: { round: 2 } }, ordinal: 3, round: 3 }).arm, combine);

  // forceExploit prioritizes reflective_diff and skips combine/research.
  const forced = choose({ forceExploit: true });
  assert.equal(forced.arm, diff);
  assert.equal(forced.pair, null);
  assert.equal(forced.research, null);
});

test("v2 behavioral cells spread localized vs broad edits and opposing metric trade-offs instead of collapsing to 3:0", () => {
  const config = {
    version: 2,
    scope: [{ id: "u1" }, { id: "u2" }, { id: "u3" }, { id: "u4" }, { id: "u5" }, { id: "u6" }],
    evaluation: {
      coords: [
        { id: "total", source: "combined" },
        { id: "outline", source: "metric" },
        { id: "prose", source: "metric" },
      ],
    },
    profile: modeDefaults("evolve", 2).profile,
  };
  const base = { artifact: "b", scalar: 720000, vector: { total: 720000, outline: 720000, prose: 720000 }, units: [], changedBytes: 0 };
  const outlineFocused = { artifact: "c1", scalar: 745000, vector: { total: 745000, outline: 790000, prose: 700000 },
    units: ["u1", "u2", "u3", "u4", "u5"], parentUnits: ["u1"], parentPatchBytes: 400, changedBytes: 5000 };
  const proseFocused = { artifact: "c2", scalar: 745000, vector: { total: 745000, outline: 700000, prose: 790000 },
    units: ["u1", "u2", "u3", "u4", "u5"], parentUnits: ["u1", "u2"], parentPatchBytes: 3000, changedBytes: 5000 };
  const broadBalanced = { artifact: "c3", scalar: 760000, vector: { total: 760000, outline: 760000, prose: 760000 },
    units: ["u1", "u2", "u3", "u4", "u5", "u6"], parentUnits: ["u1", "u2", "u3", "u4", "u5", "u6"], parentPatchBytes: 20000, changedBytes: 20000 };
  const cells = new Set([cell(outlineFocused, base, config), cell(proseFocused, base, config), cell(broadBalanced, base, config)]);
  assert.equal(cells.size, 3, `Expected 3 distinct v2 cells, got ${[...cells].join(", ")}`);
});

test("null/NaN scalar candidates are fail-closed non-admittable across archive and bandit", () => {
  const { archive, config, history, a } = landscape();
  const broken = { artifact: "broken", scalar: null, vector: {}, changedBytes: 4, units: ["a"], parents: ["a"], island: 0 };
  const nanCandidate = { artifact: "nan", scalar: Number.NaN, vector: { score: Number.NaN, quality: 200000 }, changedBytes: 4, units: ["a"], parents: ["a"], island: 0 };
  assert.equal(isAdmittable(broken, config), false);
  assert.equal(isAdmittable(nanCandidate, config), false);
  assert.equal(admissionRoute(archive, history, config, broken, a), false);
  assert.equal(classifyAdmissionRoute(archive, history, config, broken, a), "none");
  assert.throws(() => admit(archive, history, config, broken), { code: "NON_ADMITTABLE_CANDIDATE" });
  assert.equal(reward(broken, [a], history.base, config), 0);
  assert.equal(reward(nanCandidate, [a], history.base, config), 0);
});
