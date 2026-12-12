import assert from "node:assert/strict";
import test from "node:test";
import { simulate, variants, pairedJudge, limits } from "./ablation.mjs";
import {
  admit, classifyAdmissionRoute, eligiblePairs, emptyArchive, endpointIncumbent, parentProbabilities,
  paretoTarget, progress, rebuild,
} from "../lib/archive.mjs";
import { assignCredit, chooseOperators, indices, reward } from "../lib/bandit.mjs";
import { compare, hash, weightedDraw } from "../lib/canonical.mjs";
import { modeDefaults } from "../lib/contract.mjs";
import { fixture, proposer } from "./fixtures.mjs";
import { retryEval, submit } from "../lib/machine.mjs";

/**
 * Deterministic paired equal-budget policy simulator comparing v1 vs v2 selection/archive/bandit
 * dynamics on synthetic evolutionary landscapes over identical seeds and round budgets.
 */
function runSimulation({ version, mode = "evolve", seedTag, rounds = 10, slots = 1, islands = 1, scenario }) {
  const coords = [
    { id: "total", source: "combined" },
    { id: "outline", source: "metric" },
    { id: "prose", source: "metric" },
    { id: "voice", source: "metric" },
  ];
  const profile = { ...modeDefaults(mode, version).profile, slots, islands, migration: 4 };
  const config = {
    version,
    mode,
    seed: hash("sim-seed", seedTag),
    scope: [{ id: "u1" }, { id: "u2" }, { id: "u3" }, { id: "u4" }],
    evaluation: { coords },
    release: { endpoint: "total", floors: {} },
    profile,
  };
  const arms = [
    proposer("reflective_diff", "openai", { model: "m-diff" }),
    proposer("structural_rewrite", "openai", { model: "m-rewrite" }),
    proposer("pareto_explore", "openai", { model: "m-pareto" }),
    proposer("combine", "combiner", { model: "m-combine" }),
  ];

  const base = {
    artifact: "base", scalar: 720000,
    vector: { total: 720000, outline: 720000, prose: 720000, voice: 720000 },
    units: [], parentUnits: [], changedBytes: 0, parentPatchBytes: 0, parents: [], island: 0,
  };
  const history = { base };
  const archive = emptyArchive("base", config);
  rebuild(archive, history, config);

  const dispatches = [];
  const tickets = {};
  const closedRounds = [];
  let lastCheckpoint = { round: 0, ...progress(archive, history, config) };
  let ordinal = 0;
  let evalCalls = 0;

  const nonmaterialStreak = () => {
    let s = 0;
    for (let i = closedRounds.length - 1; i >= 0; i--) {
      if (closedRounds[i].material) break;
      s++;
    }
    return s;
  };

  for (let round = 0; round < rounds; round++) {
    const roundTicketIds = [];
    for (let slot = 0; slot < slots; slot++) {
      const id = hash("sim-ticket", [version, seedTag, ordinal]);
      const incumbent = endpointIncumbent(archive, history, config);
      const streak = nonmaterialStreak();
      const forceExploit = version === 2 && (
        (streak >= profile.stagnationExploitRounds && !roundTicketIds.some(tid =>
          tickets[tid].parents[0] === incumbent.artifact &&
          (tickets[tid].intent === "exploit" || tickets[tid].target === config.release.endpoint))) ||
        (mode === "optimize" && (ordinal % 4 !== 3))
      );

      const pairs = eligiblePairs(archive, history, config, (a, b) =>
        b.units.filter(u => !a.units.includes(u)));
      const pair = pairs[0] ? { parents: pairs[0].parents, ancestor: pairs[0].ancestor } : null;

      const choice = chooseOperators({
        arms, historicalArms: arms, dispatches, tickets, rounds: closedRounds,
        ordinal, round, profile, pair, affordable: () => true, version, forceExploit,
      });
      const { arm } = choice;
      const intent = version === 2
        ? (choice.pair ? "combine" : arm.role === "reflective_diff" ? "exploit" : "explore")
        : null;
      const island = ordinal % islands;
      const parents = choice.pair ? choice.pair.parents :
        forceExploit ? [incumbent.artifact] :
        [weightedDraw(parentProbabilities(archive, history, config, island), config.seed, id, "parent", version)];
      const parent = history[parents[0]];
      const target = forceExploit ? config.release.endpoint :
        arm.role === "pareto_explore" ? paretoTarget(archive, history, config, parent) : "total";

      const ticket = { id, ordinal, round, parents, ancestor: choice.pair?.ancestor ?? null, arm: arm.id, intent, target, repairOf: null };
      tickets[id] = ticket;
      roundTicketIds.push(id);

      const outcome = scenario({ round, ordinal, arm, intent, parents, parent, target, history, version, incumbent });
      const dispatch = { arm: arm.id, ticket: id, ordinal, status: "ok", reward: null, ms: 100, money: 0 };
      dispatches.push(dispatch);

      // Simulate v2 pre-eval parent-relative edit budget guard: reject oversized exploit before spending evalCalls.
      if (version === 2 && intent === "exploit" &&
          (outcome.parentUnits.length > profile.exploitMaxUnits || outcome.parentPatchBytes > profile.exploitMaxPatchBytes)) {
        dispatch.reward = 0;
        ordinal++;
        continue;
      }

      evalCalls++;
      if (outcome.infraFailure) {
        // v1 bug: settled reward=0 on infra failure; v2 sets reward=null!
        dispatch.reward = version === 2 ? null : 0;
        ordinal++;
        continue;
      }

      const artifact = `cand-${ordinal}`;
      const candidate = {
        artifact,
        scalar: outcome.vector.total,
        vector: outcome.vector,
        units: outcome.units,
        parentUnits: outcome.parentUnits,
        changedBytes: outcome.changedBytes,
        parentPatchBytes: outcome.parentPatchBytes,
        parents,
        island,
      };
      history[artifact] = candidate;
      const route = classifyAdmissionRoute(archive, history, config, candidate, parent);
      if (route !== "none") {
        admit(archive, history, config, candidate);
        const amt = reward(candidate, parents.map(pid => history[pid]), base, config);
        dispatch.reward = assignCredit(amt, false).proposer;
      } else {
        dispatch.reward = 0;
      }
      ordinal++;
    }
    const summary = progress(archive, history, config);
    const material = summary.best - lastCheckpoint.best >= profile.scoreProgress ||
      summary.hv - lastCheckpoint.hv >= profile.hvProgress;
    if (material) lastCheckpoint = { round: round + 1, ...summary };
    closedRounds.push({ number: round, tickets: roundTicketIds, ...summary, material });
  }

  return {
    ...progress(archive, history, config),
    incumbent: endpointIncumbent(archive, history, config),
    evalCalls,
    dispatches,
    tickets,
    archive,
  };
}

test("paired simulation 1 (early plateau + specialist dilution): v2 converges higher than v1 on equal budget", () => {
  // Landscape: R0 produces a strong incumbent (760k). Unfocused rewrites or mutations from weaker specialists
  // create noisy sub-metric specialists (745k-752k) that hurt total score, while bounded exploit refinement
  // directly on the incumbent steadily climbs (+8k per focused step).
  const scenario = ({ round, arm, intent, parent, version, incumbent }) => {
    if (round === 0) {
      return {
        vector: { total: 760000, outline: 760000, prose: 760000, voice: 760000 },
        units: ["u1"], parentUnits: ["u1"], changedBytes: 2000, parentPatchBytes: 2000,
      };
    }
    if (arm.role === "reflective_diff" && parent.artifact === incumbent.artifact) {
      const gain = version === 2 && intent === "exploit" ? 8000 : 8000;
      return {
        vector: {
          total: Math.min(950000, parent.vector.total + gain),
          outline: Math.min(950000, parent.vector.outline + gain),
          prose: Math.min(950000, parent.vector.prose + gain),
          voice: Math.min(950000, parent.vector.voice + gain),
        },
        units: ["u1"], parentUnits: ["u1"], changedBytes: parent.changedBytes + 1200, parentPatchBytes: 1200,
      };
    }
    // Explore/pareto or mutating a non-incumbent creates a weaker specialist with a single high sub-metric
    const bumpMetric = round % 2 === 0 ? "prose" : "voice";
    return {
      vector: {
        total: 748000 + (round % 3) * 1500,
        outline: 710000,
        prose: bumpMetric === "prose" ? 840000 + round * 3000 : 730000,
        voice: bumpMetric === "voice" ? 840000 + round * 3000 : 730000,
      },
      units: ["u1", "u2", "u3", "u4"], parentUnits: ["u1", "u2", "u3", "u4"],
      changedBytes: 25000, parentPatchBytes: 25000,
    };
  };

  let v1BestSum = 0;
  let v2BestSum = 0;
  for (const seedTag of ["plateau-s1", "plateau-s2", "plateau-s3", "plateau-s4"]) {
    const r1 = runSimulation({ version: 1, seedTag, rounds: 10, slots: 1, scenario });
    const r2 = runSimulation({ version: 2, seedTag, rounds: 10, slots: 1, scenario });
    v1BestSum += r1.best;
    v2BestSum += r2.best;
    assert.ok(r2.best >= r1.best, `Seed ${seedTag}: expected v2 (${r2.best}) >= v1 (${r1.best})`);
  }
  assert.ok(v2BestSum > v1BestSum, `Expected v2 mean best (${v2BestSum / 4}) > v1 (${v1BestSum / 4})`);
});

test("paired simulation 2 (conflicting outline/prose trade-offs at slots=1): v2 cross-round combine beats v1", () => {
  // R0 improves outline on u1; R1 improves prose on u2; combining both disjoint branches unlocks synergy (820k)!
  const scenario = ({ round, arm, parents, parent }) => {
    if (arm.role === "combine" && parents.length === 2) {
      return {
        vector: { total: 820000, outline: 810000, prose: 830000, voice: 750000 },
        units: ["u1", "u2"], parentUnits: ["u1", "u2"], changedBytes: 3000, parentPatchBytes: 1500,
      };
    }
    if (round === 0) {
      return {
        vector: { total: 750000, outline: 800000, prose: 720000, voice: 720000 },
        units: ["u1"], parentUnits: ["u1"], changedBytes: 1500, parentPatchBytes: 1500,
      };
    }
    if (round === 1) {
      return {
        vector: { total: 750000, outline: 720000, prose: 800000, voice: 720000 },
        units: ["u2"], parentUnits: ["u2"], changedBytes: 1500, parentPatchBytes: 1500,
      };
    }
    // Later single-branch edits suffer trade-offs and cannot exceed 760k without combining
    return {
      vector: {
        total: Math.min(760000, parent.vector.total + 2000),
        outline: parent.vector.outline,
        prose: parent.vector.prose,
        voice: 720000,
      },
      units: ["u3"], parentUnits: ["u3"], changedBytes: 2000, parentPatchBytes: 2000,
    };
  };

  const r1 = runSimulation({ version: 1, seedTag: "tradeoff-s1", rounds: 6, slots: 1, islands: 2, scenario });
  const r2 = runSimulation({ version: 2, seedTag: "tradeoff-s1", rounds: 6, slots: 1, islands: 2, scenario });
  const r1Combines = Object.values(r1.tickets).filter(t => t.ancestor !== null).length;
  const r2Combines = Object.values(r2.tickets).filter(t => t.ancestor !== null).length;
  assert.equal(r1Combines, 0, "v1 cannot reach combine at slots=1");
  assert.ok(r2Combines >= 1, "v2 reaches cross-round combine at slots=1");
  assert.ok(r2.best > r1.best, `Expected v2 best (${r2.best}) > v1 (${r1.best})`);
  assert.ok(r2.hv > r1.hv, `Expected v2 HV (${r2.hv}) > v1 (${r1.hv})`);
});

test("paired simulation 3 (injected evaluator failures): v2 preserves null quality and recovers via bounded retry", t => {
  // Compare bandit score distortion when a productive arm suffers a transient evaluator crash:
  const goodArm = proposer("reflective_diff", "openai", { model: "good" });
  const weakArm = proposer("structural_rewrite", "openai", { model: "weak" });
  const profile = modeDefaults("evolve", 2).profile;
  const v1History = [
    { arm: goodArm.id, ordinal: 0, status: "ok", reward: 800000, ms: 100, money: 0 },
    { arm: goodArm.id, ordinal: 1, status: "ok", reward: 0, ms: 100, money: 0 }, // v1 settled 0 on eval crash!
  ];
  const v2History = [
    { arm: goodArm.id, ordinal: 0, status: "ok", reward: 800000, ms: 100, money: 0 },
    { arm: goodArm.id, ordinal: 1, status: "ok", reward: null, ms: 100, money: 0 }, // v2 preserves null quality!
  ];
  const v1Scores = indices([goodArm, weakArm], v1History, 2, profile);
  const v2Scores = indices([goodArm, weakArm], v2History, 2, profile);
  assert.ok(v2Scores[goodArm.id] > v1Scores[goodArm.id],
    `v2 null-quality handling must keep good arm UCB higher (${v2Scores[goodArm.id]} > ${v1Scores[goodArm.id]})`);

  // End-to-end recovery comparison on equal 1-round fixture with transient validation crash:
  const v1Run = fixture(t, { version: 1, profile: { slots: 1 } });
  const v2Run = fixture(t, { version: 2, profile: { slots: 1 } });

  const s1 = v1Run.select();
  v1Run.edit(s1, "score 70\nnote stable\n");
  v1Run.setEvalFailure({ purpose: "validation", exitCode: 2, remaining: 1, stderr: "transient crash" });
  const f1 = submit(v1Run.store, v1Run.submission(s1));
  assert.equal(f1.status, "INCOMPLETE");
  assert.equal(v1Run.store.state().dispatches.find(d => d.ticket === f1.ticket).reward, 0, "v1 settled reward=0");

  const s2 = v2Run.select();
  v2Run.edit(s2, "score 70\nnote stable\n");
  v2Run.setEvalFailure({ purpose: "validation", exitCode: 2, remaining: 1, stderr: "transient crash" });
  const f2 = submit(v2Run.store, v2Run.submission(s2));
  assert.equal(f2.status, "INCOMPLETE");
  assert.equal(v2Run.store.state().dispatches.find(d => d.ticket === f2.ticket).reward, null, "v2 keeps quality=null");
  let recovered = retryEval(v2Run.store, { ...v2Run.request(), ticket: f2.ticket });
  for (let seat = 0; seat < recovered.panel.length; seat++) recovered = v2Run.vote(v2Run.verify(recovered), "PASS");
  assert.equal(recovered.status, "ADMITTED");
  assert.ok(v2Run.store.state().history[recovered.artifact].scalar > v1Run.store.state().history[v1Run.store.state().archive.baseline].scalar);
});


test("noisy observed sign decisions have measurable errors and exact futility never changes the fixed decision",()=>{
  let misses=0, falsePass=0, splitDisagreements=0;
  for(let seed=0;seed<512;seed++) {
    const base=[.5,.5], better=[.62,.5];
    const full=pairedJudge(better,base,seed,"trial");
    const early=pairedJudge(better,base,seed,"trial",{early:true});
    assert.equal(early.pass,full.pass);
    assert.ok(early.calls<=full.calls);
    misses+=Number(!full.pass);
    falsePass+=Number(pairedJudge(base,base,seed,"trial").pass);
    splitDisagreements+=Number(full.pass!==pairedJudge(better,base,seed,"trial",{split:"hidden"}).pass);
  }
  assert.ok(misses>0 && misses<512);
  assert.ok(falsePass>0 && falsePass<512*.05);
  assert.ok(splitDisagreements>0);
});

function mean(rows,key="utility") {
  return rows.reduce((sum,row)=>sum+row[key],0)/rows.length;
}

function runMatched(axis,options,names,seeds=200,offset=0) {
  const samples={};
  for(const name of names) {
    const family=["challenger","specialist"].includes(name) ? name : "openai";
    const variant=name==="twoFidelity" ? "fidelity" : ["noCritic","twoFamily"].includes(name) ? "full" : family==="openai" ? name : "self";
    samples[name]=Array.from({length:seeds},(_,seed)=>{
      const result=simulate(variant,axis,seed+offset,{...options,family,critique:name!=="noCritic",includeSpecialist:!["twoFamily","twoFidelity"].includes(name)});
      assert.ok(result[axis]<=limits[axis],name+" exceeds "+axis);
      assert.ok(Object.values(result).every(Number.isFinite));
      assert.equal(result.duplicateCalls,0);
      const cap=modeDefaults(options.mode ?? "evolve",variant==="v2"?2:3);
      assert.ok(result.rounds<=cap.rounds && result.attempts<=cap.attempts);
      assert.ok(result.attempts<=result.rounds*cap.profile.slots);
      assert.equal(result.money,result.dispatchMoney+result.verifierMoney+result.calls*(options.callCost ?? 1/16));
      assert.equal(result.time,result.dispatchMs/1000+result.verifierMoney+result.calls*(options.callTime ?? 1/8));
      assert.equal(result.votes,result.verified*2);
      assert.equal(result.verifierMoney,result.votes*.125);
      if(options.mode==="optimize") assert.equal(result.merges,result.escapes);
      return result;
    });
  }
  return samples;
}

// One-sided paired non-inferiority check at the workload's declared
// minimum meaningful difference (one percentage point). Preserve seed
// alignment, including ties, instead of treating the arms as independent.
function pairedGate(a,b,label) {
  assert.equal(a.length,b.length);
  const differences=a.map((row,i)=>row.utility-b[i].utility);
  const n=differences.length;
  const gain=differences.reduce((s,x)=>s+x,0)/n;
  const se=Math.sqrt(differences.reduce((s,x)=>s+(x-gain)**2,0)/(n*(n-1)));
  const lower=gain-1.645*se;
  assert.ok(lower>=-.01,label+" paired lower bound "+lower);
  return {gain,se,lower};
}

const reference=["self","challenger","specialist","independent","sequential"];
const scenarios=[
  ...["money","time","calls"].flatMap(axis=>["evolve","optimize"].map(mode=>({axis,mode}))),
  {axis:"time",mode:"evolve",free:true},
];
for (const {axis,mode,free} of scenarios) {
  test("production scheduler matched "+mode+" "+axis+(free?" with free evaluation":""),t=>{
    const options=free ? {mode,callTime:0,callCost:0} : {mode};
    const names=[...reference,"v2","fidelity","twoFidelity","twoFamily","full","roles","noCritic"];
    const samples=runMatched(axis,options,names);
    const means=Object.fromEntries(names.map(name=>[name,mean(samples[name])]));
    const comparisons=[];
    for(const start of [0,24]) {
      const value=name=>mean(samples[name].slice(start));
      const bestIndependent=Math.max(...reference.map(value));
      const gain=value("full")-bestIndependent;
      const delta=value("full")-value("fidelity");
      const vsV2=value("full")-value("v2");
      // Separate changing the roster from changing the island policy.
      const vsTwo=value("full")-value("twoFamily");
      comparisons.push({start,n:200-start,gain,delta,vsV2,vsTwo});
      assert.ok(gain>0,"best independent regression "+gain);
      assert.ok(delta>=0,"fidelity regression "+delta);
      if(mode==="evolve" && !free) assert.ok(value("full")>=value("twoFidelity"),"two-family fidelity regression");
      assert.ok(vsTwo>=-.005,"same-policy specialist dilution "+vsTwo);
      assert.ok(value("full")-value("noCritic")>=-.005,"critique regression");
      assert.ok(vsV2>=0,"v2 regression "+vsV2);
      if(!free) assert.ok(value("noCritic")>=bestIndependent,"gain depends on critique");
    }
    assert.ok(mean(samples.full,"falseElimination")>0);
    assert.ok(mean(samples.full,"verified")>0 && mean(samples.full,"rejectedDuplicates")>0);
    assert.ok(mean(samples.full,"specialistJobs")>0 && mean(samples.twoFamily,"specialistJobs")===0);
    // A separate cohort measures the marginal change in held-out score
    // against the production practical gain threshold (0.002).
    const extra=runMatched(axis,options,["full","twoFamily","noCritic","fidelity","self","challenger","specialist"],400,400);
    for(const name of ["twoFamily","noCritic","fidelity","self","challenger","specialist"])
      pairedGate(extra.full,extra[name],name);
    const vsTwo=mean(extra.full)-mean(extra.twoFamily);
    const vsNoCritic=mean(extra.full)-mean(extra.noCritic);
    const vsFidelity=mean(extra.full)-mean(extra.fidelity);
    const vsSelf=mean(extra.full)-Math.max(...["self","challenger","specialist"].map(k=>mean(extra[k])));
    t.diagnostic(JSON.stringify({axis,mode,free:!!free,start:400,n:400,vsTwo,vsNoCritic,vsFidelity,vsSelf}));
    assert.ok(vsFidelity>=0 && vsSelf>0,"additional-seed fidelity or Self-MoA regression");
    const tolerance=modeDefaults(mode,3).profile.practicalGain/1e6;
    assert.ok(vsTwo>=-tolerance,"specialist dilution "+vsTwo);
    assert.ok(vsNoCritic>=-tolerance,"critique regression "+vsNoCritic);
    if(!free) assert.ok(mean(samples.full,"critiques")>0);
    t.diagnostic(JSON.stringify({axis,mode,free:!!free,means,comparisons}));
  });
}

for(const {axis,mode,free} of scenarios) {
  test("unannotated production roster "+mode+" "+axis+(free?" free":""),t=>{
    const options={mode,focusMetric:false,...(free?{callTime:0,callCost:0}:{})};
    for(const offset of [400,800,1200]) {
      const rows=runMatched(axis,options,["full","twoFamily"],400,offset);
      const paired=pairedGate(rows.full,rows.twoFamily,"unannotated "+offset);
      const work=mean(rows.full,"specialistJobs");
      assert.ok(work>0,"backup roster was never exercised");
      assert.ok(paired.gain>=-.005,"unannotated specialist dilution "+paired.gain);
      const adverse=runMatched(axis,{...options,specialistFamily:"flex-1",reverseRoster:true,discount:1},["full"],400,offset);
      const perturbed=pairedGate(adverse.full,rows.twoFamily,"reordered roster "+offset);
      assert.ok(perturbed.gain>=-.005,"reordered roster dilution "+perturbed.gain);
      assert.ok(mean(adverse.full,"specialistJobs")>0);
      t.diagnostic(JSON.stringify({offset,work,...paired,perturbed}));
    }
  });
}

test("component ablations report paired costs, coverage, held-out utility and elimination",t=>{
  for(const axis of ["money","time","calls"]) {
    const rows=runMatched(axis,{mode:"evolve"},variants,24);
    const means={};
    for(const [name,samples] of Object.entries(rows)) {
      means[name]=Object.fromEntries(Object.keys(samples[0]).map(k=>[k,mean(samples,k)]));
    }
    t.diagnostic(JSON.stringify({axis,means}));
  }
});

test("unavailable synthetic reviewers consume a retry but cannot admit a candidate",()=>{
  const seen=[];
  const x=simulate("full","money",0,{review:({id,seat,retry})=>{
    seen.push([id,seat,retry]);
    return "INCOMPLETE";
  }});
  assert.ok(seen.length>0);
  assert.equal(x.votes,seen.length);
  assert.equal(x.verifierMoney,.125*x.votes);
  assert.equal(x.verified,0);
  assert.equal(x.utility,.25);
  assert.ok(x.money<=limits.money);
  for(let i=0;i<seen.length;i+=2) assert.deepEqual(seen.slice(i,i+2),[[seen[i][0],0,0],[seen[i][0],0,1]]);
});

test("blind vetoes have reproducible findings and are not retried as incomplete",()=>{
  const x=simulate("full","money",0,{review:({seat})=>seat===0?"VETO":"PASS"});
  assert.ok(x.vetoes>0);
  assert.equal(x.votes,2*x.vetoes);
  assert.equal(x.verified,0);
  assert.equal(x.utility,.25);
});

test("a crossover competes for normal slots and requires a registered integrator",()=>{
  let exercised=false;
  for(let seed=0;seed<64;seed++) {
    const result=simulate("full","money",seed);
    if(!result.merges) continue;
    assert.ok(result.attempts<=2*result.rounds);
    assert.equal(simulate("full","money",seed,{registerIntegrators:false}).merges,0);
    exercised=true;
    break;
  }
  assert.ok(exercised);
});
