import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {fixture, proposer, reviewer, veto} from "./fixtures.mjs";
import {init,openRun,selectBatch,selectTicket,submit,verifyEval,vote,closeRound,apply,stop,resume} from "../lib/machine.mjs";
import {modeDefaults} from "../lib/contract.mjs";
import {finalist,paretoTarget,cell,classifyAdmissionRoute,rebuild,emptyArchive} from "../lib/archive.mjs";
import {smallEdit} from "../lib/novelty.mjs";
import {behaviorCell,qdBounds} from "../lib/descriptors.mjs";
import {measureProgress} from "../lib/objectives.mjs";
import {schedule,chooseIsland,recordTrust} from "../lib/policy.mjs";
import {complementarity} from "../lib/portfolio.mjs";
import {effectiveReward} from "../lib/bandit.mjs";
import {paretoSnapshot} from "../lib/logger.mjs";
import {stateMac} from "../lib/audit.mjs";

function pass(f,result) {
  while(result.status==="VERIFYING") result=f.vote(f.verify(result),"PASS");
  assert.equal(result.status,"ADMITTED",result.reason);
  return result;
}

test("T1/T2 public pairs, blind replay and sealed release use stable experimental coordinates",t=>{
  const f=fixture(t,{version:3,tier:"noisy-statistical",limits:{rounds:1},start:false});
  function run(run) {
    const offset=f.calls().length, options={...f.options,run};
    init(options,{...f.input,requestId:run});
    const store=openRun(options),config=store.config();
    const proposal=selectTicket(store,f.request());
    f.edit(proposal,"score 30\n");
    let result=submit(store,f.submission(proposal));
    assert.equal(result.status,"VERIFYING",result.reason);
    while(result.status==="VERIFYING") {
      const identity={ticket:result.ticket,bundle:result.bundle,planEpoch:result.planEpoch,seat:result.seat};
      const replay=verifyEval(store,{...f.request(),...identity});
      result=vote(store,f.ballot({identity,replay},"PASS"));
    }
    const s=store.state();
    const candidate=s.history[result.artifact], baseline=s.history[s.archive.baseline];
    assert.equal(baseline.bounds.n,3);
    assert.equal(candidate.bounds.n,10);
    assert.equal(baseline.bounds.lcb,0);
    assert.equal(candidate.bounds.lcb,0);
    assert.equal(candidate.pairedGain,100000);
    assert.equal(finalist(s.archive,s.history,config).artifact,candidate.artifact);
    assert.equal(closeRound(store,f.request()).phase,"RELEASE_READY");
    store.verifyState(config,store.state());
    const calls=f.calls().slice(offset).map(({purpose,block,seed,scores})=>({purpose,block,seed,scores}));
    assert.equal(calls.filter(x=>x.purpose==="hidden").length,16);
    return {ticket:result.ticket,calls};
  }
  const a=run("first"), b=run("second");
  assert.notEqual(a.ticket,b.ticket);
  assert.deepEqual(a.calls,b.calls);
});

test("T2/T3 cumulative sampling uses configured alpha and merges repeated challenges",t=>{
  const f=fixture(t,{version:3,tier:"noisy-statistical",profile:{slots:2}});
  const {selected}=selectBatch(f.store,f.request());
  const results=[];
  // Both challenge the same cell before either blind panel admits a successor.
  for(const [i,score] of [30,31].entries()) {
    const x=selected[i];
    f.edit(x,"score "+score+"\n");
    const result=f.submit(x);
    assert.equal(result.status,"VERIFYING");
    const s=f.store.state();
    const count=s.history[s.archive.baseline].samples.length;
    assert.equal(count,3+2*i);
    results.push(result);
  }
  for (const result of results) pass(f,result);
  const c=f.store.config(),samples=Array(500).fill(500000);
  const a=qdBounds(samples,c);
  c.evaluation.alphaPublic=1000;
  const b=qdBounds(samples,c);
  assert.ok(b.lcb<a.lcb && b.ucb>a.ucb);
});

test("T5 veto blocks an unavailable seat from being replanned across epochs",t=>{
  const f=fixture(t,{version:3});
  const x=f.select();
  f.edit(x,"score 48\n");
  const submitted=f.submit(x);
  const first=f.verify(submitted);
  assert.equal(f.vote(first,"VETO",veto(first.replay)).status,"VERIFYING");
  const preflight={...f.preflight,reviewers:[reviewer("new",1),reviewer("other",2)]};
  resume(f.store,{...f.request(),preflight});
  const s=f.store.state();
  assert.equal(s.tickets[x.ticket.id].status,"REJECTED");
  assert.equal(s.tickets[x.ticket.id].reason,"HARD_VETO");
  assert.equal(s.activeTicket,null);
  assert.equal(f.close().round,1);
});

test("T6/UX-M8 optimize never offers a round that only an ineligible arm could fund",t=>{
  const f=fixture(t,{version:3,mode:"optimize"});
  const onlyStructural={...f.preflight,arms:[proposer("structural_rewrite")]};
  resume(f.store,{...f.request(),preflight:onlyStructural});
  assert.equal(f.select().closeRound,true);
  assert.equal(f.close().reason,"UNFUNDED_PATH");
  const unstarted=fixture(t,{start:false,version:3,mode:"optimize"});
  assert.throws(()=>init(unstarted.options,{...unstarted.input,preflight:onlyStructural}),{code:"UNFUNDED_PATH"});
});

for(const version of [1,2]) test("T7 pinned legacy "+version+" normalizes private file modes through replay/apply",t=>{
  const f=fixture(t,{version,start:false,limits:{rounds:1}});
  fs.chmodSync(f.repo+"/alpha.txt",0o600);
  init(f.options,f.input);
  const store=openRun(f.options);
  assert.equal(store.snapshot(store.config().baseline)[0][1],0o644);
  const selection=selectTicket(store,f.request());
  f.edit(selection,"score 70\n");
  let r=submit(store,f.submission(selection));
  while(r.status==="VERIFYING") {
    const identity={ticket:r.ticket,bundle:r.bundle,planEpoch:r.planEpoch,seat:r.seat};
    const replay=verifyEval(store,{...f.request(),...identity});
    r=vote(store,f.ballot({identity,replay},"PASS"));
  }
  assert.equal(closeRound(store,f.request()).phase,"RELEASE_READY");
  assert.equal(paretoSnapshot(store.config(),store.state()).bestArtifact,r.artifact);
  assert.equal(apply(store,{...f.request(),bundle:r.bundle}).phase,"APPLIED");
  const old=new Map([["u",Buffer.from("x")]]),next=new Map([["u",Buffer.alloc(2000,65)]]);
  assert.ok(smallEdit(next,old,["u"],version));
  assert.ok(!smallEdit(next,old,["u"],3));
});

test("T8 exact high-dimensional dominated volume increases when two specialists are dominated",()=>{
  const ids=["a","b","c","d","e"];
  const config={evaluation:{coords:ids.map(id=>({id}))},release:{endpoint:"a",floors:{}}};
  const history={};
  const volume=(id,x,y)=>{
    history[id]={artifact:id,scalar:x,vector:{a:x,b:y,c:700000,d:700000,e:700000}};
    return measureProgress({admitted:Object.keys(history),islands:[]},history,config);
  };
  const one=volume("first",800000,400000);
  const two=volume("second",400000,800000);
  const three=volume("third",800000,800000);
  assert.ok(three.hv>two.hv && two.hv>one.hv);
  assert.ok(BigInt(volume("fourth",800001,800000).hvExact)>BigInt(three.hvExact));
});

test("T9/T14/T15 frozen group order, admission cell and floor-aware fallback",()=>{
  const c={version:3,profile:modeDefaults("evolve",3).profile,descriptorGroups:{a:"first",b:"second"},
    evaluation:{coords:[{id:"score",source:"combined"},{id:"y",source:"metric"}]},release:{endpoint:"score",floors:{y:800000}}};
  const base={artifact:"base",scalar:500000,vector:{score:500000,y:500000},instances:{a:500000,b:500000},changedBytes:0,island:0};
  const x={...base,artifact:"x",instances:{a:600000}},y={...x,artifact:"y",instances:{b:600000}};
  assert.notEqual(behaviorCell(x,base,c),behaviorCell(y,base,c));
  const a=emptyArchive("base",c),h={base,x,y};
  rebuild(a,h,c);
  assert.equal(paretoTarget(a,h,c,base),"y");
  assert.equal(classifyAdmissionRoute(a,h,c,x,base),"cell_new");
  a.admitted.push("x");
  a.islands[0].residents.push("x");
  rebuild(a,h,c);
  assert.equal(a.islands[0].cells[cell(x,base,c)],"x");
});

test("T9 a quality-only edit stays in the same behavior cell at admission and rebuild",t=>{
  const f=fixture(t,{version:3});
  const x=f.select();
  f.edit(x,undefined,"quality 80\\nnote stable\\n");
  const result=pass(f,f.submit(x));
  const s=f.store.state(), c=f.store.config();
  const candidate=s.history[result.artifact],base=s.history[s.archive.baseline];
  assert.equal(candidate.admissionRoute,"pareto_frontier");
  assert.equal(cell(candidate,base,c),cell(base,base,c));
  assert.equal(Object.keys(s.archive.islands[x.ticket.island].cells).length,1);
});

test("T11/M6 optimize binds a signed gain prediction and skips unevaluated cancellations",t=>{
  const f=fixture(t,{version:3,mode:"optimize",profile:{slots:2}});
  const x=f.select();
  assert.match(x.workerBrief,/predictedGain/);
  f.edit(x,"score 30\n");
  const input=f.submission(x);
  input.predictedGain=200000;
  assert.throws(()=>submit(f.store,input),{code:"UNAUTHENTICATED_DISPATCH"});
  const {workspace,hypothesis,researchReceipt,predictedGain}=input;
  input.dispatchReceipt=f.signed(x.brief.operation,x.brief.arm,{workspace,hypothesis,researchReceipt,predictedGain});
  pass(f,submit(f.store,input));
  const trust=f.store.state().trust;
  assert.equal(trust.rhoQ,500000);
  assert.equal(f.select().prediction,100000);
  stop(f.store,f.request());
  assert.deepEqual(f.store.state().trust,trust);
  f.store.verifyState(f.store.config(),f.store.state());
});

test("T11 apply one trust adjustment for the best observed step, independent of settlement order",()=>{
  const config={limits:{diffBytes:96000},profile:{exploitMaxPatchBytes:8192}};
  for(const order of [[0,1],[1,0]]) {
    const state={tickets:[0,1].map(ordinal=>({ordinal,round:1,editBudget:{maxPatchBytes:8192},predictedGain:100000}))};
    for(const index of order) recordTrust(state,state.tickets[index],config,index*100000);
    assert.deepEqual(state.trust,{rhoQ:1000000,radius:12288});
  }
});

test("T13 noisy baseline infrastructure failure reports the evaluator error",t=>{
  const f=fixture(t,{version:3,tier:"noisy-statistical",start:false});
  f.setEvalFailure({purpose:"validation",remaining:1});
  assert.throws(()=>init(f.options,f.input),e=>e.code?.startsWith("EVALUATOR_"));
});

test("T16 audit reconstructs worker, vote and evaluation charges and reward",t=>{
  const f=fixture(t,{version:3});
  const x=f.select();
  f.edit(x,"score 60\n");
  pass(f,f.submit(x));
  const c=f.store.config();
  const state=f.store.state();
  f.store.verifyState(c,state);
  assert.throws(()=>f.store.verifyState(c,{...state,authentication:null}),{code:"MISSING_AUDIT_EVIDENCE"});
  for(const [code,corrupt] of [
    ["SCHEMA_DRIFT",s=>s.schema_version=2],
    ["USAGE_DRIFT",s=>s.usage.money++],
    ["REWARD_DRIFT",s=>s.dispatches[0].reward++],
    ["DISPATCH_DRIFT",s=>s.dispatches[0].ms++],
    ["UNAUTHENTICATED_DISPATCH",s=>s.dispatches[0].proof=s.ledger[0].proof],
  ]) {
    const copy=structuredClone(state);
    corrupt(copy);
    // Exercise independent reconstruction even if the snapshot is re-signed.
    copy.authentication=stateMac(f.input.inputs.coordinatorKey,copy);
    assert.throws(()=>f.store.verifyState(c,copy),{code});
  }
});

test("M1–M4 cold-start diversification, island allocation and learned pair credit",t=>{
  const f=fixture(t,{version:3,arms:[proposer(),proposer("reflective_diff","other")]});
  const c=f.store.config(),s=f.store.state(),arms=c.initialArms;
  for(let i=0;i<256;i++) {
    const actions=schedule({...c,experimentKey:String(i)},s,arms,2,()=>({panel:[1],need:{}}),()=>true);
    assert.equal(new Set(actions.map(x=>x.family)).size,2);
  }
  for(let i=0;i<32;i++) s.tickets[i]={island:0,status:"REJECTED"};
  const counts=[0,0,0,0];
  for(let i=0;i<1024;i++) counts[chooseIsland(c,s,i)]++;
  assert.ok(counts.slice(1).every(n=>n>counts[0]*2),String(counts));
  const cold=complementarity(s,arms)(arms[0],"score");
  s.dispatches=arms.map((arm,i)=>({ticket:String(i),arm:arm.id,reward:i===0?100000:-100000}));
  for(const [i,arm] of arms.entries()) Object.assign(s.tickets[i],{target:"score",arm:arm.id,round:0,status:i===0?"ADMITTED":"REJECTED"});
  const warm=complementarity(s,arms)(arms[0],"score");
  assert.ok(warm.probabilities["target/score"]>cold.probabilities["target/score"]);
  assert.ok(warm.complements.get(arms[1].family)>0);
  assert.equal(effectiveReward({reward:100000,attributions:[{phi:300000}]}),200000);
});
