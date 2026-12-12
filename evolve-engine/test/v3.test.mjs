import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { fixture,proposer,reviewer,veto } from "./fixtures.mjs";
import { hash,parseJSON,executionKey } from "../lib/canonical.mjs";
import { parseConfig } from "../lib/scope.mjs";
import { editScript,edits } from "../lib/diff.mjs";
import { init,selectBatch,submit,runLog,openRun,resume,retryEval } from "../lib/machine.mjs";
import { checkLedger } from "../lib/accounting.mjs";
import { formatCoordDelta,shortCandidateTag } from "../lib/logger.mjs";
import { sequential,criticalWins,tauB,promote } from "../lib/fidelity.mjs";
import { signTest } from "../lib/evaluate.mjs";
import { selectPanel,validateVote } from "../lib/verify.mjs";
import { selectPortfolio } from "../lib/portfolio.mjs";
import { bounds,replacement,behaviorCell } from "../lib/descriptors.mjs";
import { pairState,shapley } from "../lib/crossover.mjs";
import { relativeReward } from "../lib/bandit.mjs";
import { trustUpdate } from "../lib/policy.mjs";
import { measureProgress } from "../lib/objectives.mjs";
import { writeJSON } from "../lib/store.mjs";

test("lexical integers, TOML bases, large sparse diffs, minimization deltas",()=>{
  for(const token of ["1.0000000000000001","1e-400","1e0"]) assert.throws(()=>parseJSON(token),{code:"UNSAFE_NUMBER"});
  for(const token of ["0b2","0o8","0x_","0x0_"]) assert.throws(()=>parseConfig("x="+token,"toml"));
  const a=Array.from({length:6000},(_,i)=>String(i));
  const patch=editScript(Buffer.from(a.join("\n")),Buffer.from(a.with(3000,"edit").join("\n")));
  assert.equal(edits(patch).length,2);
  assert.match(formatCoordDelta(50000,{direction:"min",low:"0",high:"100"}),/^-5/);
});

test("all 256 paths preserve fixed decisions with exact futility",t=>{
  assert.equal(criticalWins(8,50000),7);
  let cost=0;
  for(let mask=0;mask<256;mask++){
    const diffs=Array.from({length:8},(_,i)=>mask&(1<<i)?2:0);
    let wins=0;
    for(const [i,d] of diffs.entries()){
      wins+=Number(d>1);
      cost++;
      const x=sequential(wins,i+1,8,50000);
      if(x.futile || x.pass) {
        assert.equal(x.pass,signTest(diffs,1,50000).passed);
        break;
      }
    }
  }
  t.diagnostic("null pair savings "+(100*(1-cost/2048)).toFixed(2)+"%");
  assert.ok(cost/2048<.50);
  assert.ok(sequential(8,8,8,50000,"savi").pass);
  assert.ok(sequential(0,4,8,50000,"savi").futile);
  const reversed=Array.from({length:12},(_,i)=>[i,-i]);
  assert.equal(tauB(reversed),-1);
  assert.ok(promote(reversed,0,{profile:{calibration:8,auditFraction:0},experimentKey:"x"},0).promote);
});

test("eligible endpoint, genuine volume, QD bounds, recovery of pairs and Self-MoA",()=>{
  const c={profile:{bins:4,exploitMaxPatchBytes:8192},release:{endpoint:"q",floors:{y:500000}},
    evaluation:{coords:[{id:"q"},{id:"y"}]},descriptorGroups:{case1:"g"}};
  const x=(artifact,q,y)=>({artifact,scalar:q,vector:{q,y},instances:{case1:q}});
  const base=x("b",700000,700000),special=x("s",950000,450000);
  const m=measureProgress({admitted:["b","s"],islands:[]},{s:special,b:base},c);
  assert.equal(m.incumbent,"b");
  assert.equal(m.hv,602500);
  assert.ok(relativeReward(x("bad",600000,400000),base,c)<0);
  assert.equal(behaviorCell(special,base,c),behaviorCell({...special,vector:{}},base,c));
  assert.equal(replacement(bounds([500000]),bounds([100000])),"resample");
  assert.equal(replacement(bounds(Array(500).fill(900000)),bounds(Array(500).fill(100000))),"replace");
  const archive={};
  pairState(archive,["a","b"],"reserve");
  assert.equal(pairState(archive,["a","b"],"infra"),"ELIGIBLE");
  assert.deepEqual(shapley(10,20,30,55,60),{synergy:15,integration:5,phiA:17.5,phiB:27.5});
  const best={model:"strong",utility:1};
  assert.deepEqual(selectPortfolio([best,{model:"weak",utility:.1}],2),[best,best]);
  assert.ok(trustUpdate(100,1,10,500).radius<100);
  assert.ok(trustUpdate(100,9,10,500).radius>100);
});

test("reproducible experiment, disjoint execution, pinned manifest, unfunded contracts",t=>{
  const f=fixture(t,{start:false});
  f.input.config.schema_version=3;
  fs.chmodSync(f.repo+"/alpha.txt",0o600);
  const run=id=>{
    const opts={...f.options,run:id};
    init(opts,{...f.input,requestId:id});
    return openRun(opts);
  };
  const a=run("one"),b=run("two");
  assert.equal(a.config().experimentKey,b.config().experimentKey);
  assert.notEqual(executionKey(a.config(),"x"),executionKey(b.config(),"x"));
  assert.equal(a.snapshot(a.config().baseline)[0][1],0o600);
  const inputs=a.inputs();
  inputs.coordinatorKey=hash("altered","key");
  writeJSON(a.file("private","inputs.json"),inputs);
  assert.throws(()=>a.inputs(),{code:"PRIVATE_MANIFEST_DRIFT"});
  assert.throws(()=>run("one"),{code:"PRIVATE_MANIFEST_DRIFT"});
  f.input.config.limits.dispatches=1;
  assert.throws(()=>run("three"),{code:"UNFUNDED_PATH"});
});

test("immutable labels, committed tails, signed critique, excluded principals and line evidence",t=>{
  const f=fixture(t,{version:3,profile:{slots:2,critique:true},arms:[proposer(),proposer("reflective_diff","other")]});
  const [a,b]=selectBatch(f.store,f.request()).selected;
  f.edit(b,"score 70\n");
  let result=f.submit(b);
  assert.equal(result.status,"CRITIQUING");
  const critique={unit:"alpha",suspected_failure:"range",counterexample:"zero",confidence:800000,recommended_test:"boundary"};
  const revision=submit(f.store,{...f.request(),ticket:b.ticket.id,critique,
    dispatchReceipt:f.signed(result.operation,result.critic,{critique})});
  f.edit(revision,"score 71\n");
  f.setEvalFailure({purpose:"validation",remaining:1});
  const failed=f.submit(revision);
  assert.equal(failed.status,"INCOMPLETE");
  const critic=result.critic.principal;
  resume(f.store,{...f.request(),preflight:{...f.preflight,
    reviewers:[reviewer("candidate",0,false,critic),...f.preflight.reviewers]}});
  result=retryEval(f.store,{...f.request(),ticket:failed.ticket});
  assert.ok(!f.store.state().tickets[failed.ticket].panel.includes(critic));
  assert.equal(result.status,"VERIFYING");
  assert.equal(shortCandidateTag(f.store.state(),result.artifact),"C2");
  assert.equal(a.workerBrief.split("\n").length,8);
  const bundle=f.store.bundle(result.bundle);
  const findings=veto({receipt:"files/alpha.txt:1"});
  assert.equal(validateVote("VETO",findings,f.store.config(),"r",bundle).verdict,"VETO");
  findings[0].evidence=["files/alpha.txt:99"];
  assert.equal(validateVote("VETO",findings,f.store.config(),"r",bundle).verdict,"INCOMPLETE");
  const reviewers=["a","b","c","d"].map(principal=>({principal,family:principal,estimateMoney:0,estimateMs:0}));
  assert.equal(selectPanel(reviewers,{principal:"a",critic:"b"}).tier,"B");
  while(result.status==="VERIFYING") result=f.vote(f.verify(result),"PASS");
  assert.equal(result.status,"ADMITTED");
  assert.equal(result.scoreSummary.deltaBestQ,510000);
  const log=runLog(f.store,{tail:2});
  assert.equal(log.progressText,log.events.map(e=>e.message).join("\n"));
  const before=f.store.state().outbox.length;
  assert.throws(()=>f.store.mutate("abort",{},(_,s)=>{s.outbox.push({event:"abort"});throw Error("abort");}));
  assert.equal(f.store.state().outbox.length,before);
  checkLedger(f.store.config(),f.store.state());
});

test("two stale operations reconcile from statuses even with singular pointer drift",t=>{
  const f=fixture(t,{version:2,profile:{slots:2}});
  const {selected}=selectBatch(f.store,f.request());
  const s=f.store.state();
  delete s.activeTickets;
  writeJSON(f.store.file("state.json"),s);
  for(const {ticket} of selected) writeJSON(f.store.file("transactions","operations",ticket.id+".json"),
    {rev:s.rev,request:"dead",ticket:ticket.id,need:{evalCalls:1},actual:null});
  resume(f.store,{...f.request(),preflight:f.preflight});
  const after=f.store.state();
  assert.equal(after.activeTicket,null);
  assert.ok(Object.values(after.tickets).every(t=>t.status==="INCOMPLETE"));
  assert.deepEqual({...after.reserved},{...f.store.config().limits.hiddenReserve});
});

test("independent CLI evaluators execute concurrently and settle against the newest revision",async t=>{
  const f=fixture(t,{version:3,tier:"noisy-statistical",profile:{slots:2}});
  const {selected}=selectBatch(f.store,f.request());
  const cli=fileURLToPath(new URL("../bin/all-in-1-swarm-evolve.mjs",import.meta.url));
  const done=selected.map((s,i)=>{
    f.edit(s,"score "+(51+i)+"\nnote pause-evaluation\n");
    const child=spawn(process.execPath,[cli,"submit","--json","--repo",f.repo,"--run","fixture","--state-dir",f.options.stateDir]);
    const end=once(child,"close");
    child.stdin.end(JSON.stringify(f.submission(s)));
    let text="";
    child.stdout.on("data",b=>text+=b);
    return end.then(()=>JSON.parse(text));
  });
  let overlap=false;
  for(let i=0;i<300;i++){
    if(Object.keys(f.store.state().leases ?? {}).length===2){overlap=true;break;}
    await delay(10);
  }
  const results=await Promise.all(done);
  assert.ok(overlap,JSON.stringify(results));
  assert.ok(results.every(x=>x.status==="VERIFYING"),JSON.stringify(results));
  const state=f.store.state();
  checkLedger(f.store.config(),state);
  assert.equal(state.operations.length,2);
  const baseline=state.history[state.archive.baseline];
  assert.deepEqual(baseline.samples,Array(5).fill(200000));
  assert.equal(baseline.bounds.n,5);
  f.store.verifyState(f.store.config(),state);
  assert.equal(Object.keys(state.leases).length,0);
});

test("disjoint specialists reach deterministic union before integration and verified attribution",t=>{
  const arms=[proposer(),proposer("combine","integrator")];
  const f=fixture(t,{version:3,arms,reflectionOffset:5,profile:{slots:2,rolePriors:{
    reflective_diff:1000,structural_rewrite:0,pareto_explore:0,combine:300000,research:0}}});
  const [left,right]=selectBatch(f.store,f.request()).selected;
  f.edit(left,"score 50\n");
  f.edit(right,undefined,"quality 80\n");
  function admit(x) {
    let result=f.submit(x);
    assert.equal(result.status,"VERIFYING",result.reason);
    while(result.status==="VERIFYING") result=f.vote(f.verify(result),"PASS");
    assert.equal(result.status,"ADMITTED");
    return result;
  }
  admit(left);
  admit(right);
  f.close();
  const joint=f.select();
  assert.equal(joint.brief.arm.role,"combine");
  assert.ok(joint.cross.receipt);
  assert.equal(joint.cross.score,500000);
  assert.match(fs.readFileSync(joint.workspaceSeed+"/beta.txt","utf8"),/80/);
  f.edit(joint,"score 60\n");
  assert.equal(joint.cross.basis,"validation");
  f.setEvalFailure({purpose:"validation",remaining:1});
  const failed=f.submit(joint);
  assert.equal(failed.status,"INCOMPLETE");
  assert.equal(f.store.state().archive.pairStates[joint.ticket.pairKey],"ELIGIBLE");
  const excluded=reviewer("openai",0,false,arms[0].principal);
  resume(f.store,{...f.request(),preflight:{...f.preflight,reviewers:[excluded,...f.preflight.reviewers]}});
  let result=retryEval(f.store,{...f.request(),ticket:failed.ticket});
  assert.ok(!result.panel.includes(excluded.principal));
  assert.equal(f.store.state().archive.pairStates[joint.ticket.pairKey],"RESERVED");
  while(result.status==="VERIFYING") result=f.vote(f.verify(result),"PASS");
  assert.equal(result.status,"ADMITTED");
  const state=f.store.state();
  const ticket=state.tickets[result.ticket];
  assert.equal(ticket.credit.integration,100000);
  for(const [i,id] of ticket.parents.entries()) {
    const source=state.dispatches.find(d=>d.ticket===state.history[id].ticket);
    assert.equal(source.attributions[0].phi,i===0 ? ticket.credit.phiA : ticket.credit.phiB);
  }
  f.store.verifyState(f.store.config(),state);
  assert.equal(state.archive.pairStates[ticket.pairKey],"EVALUATED");
  assert.ok(state.archive.releaseCandidates.includes(result.artifact));
});

test("production all-tie noisy comparison terminates after two pairs",t=>{
  const f=fixture(t,{version:3,mode:"optimize",tier:"noisy-statistical"});
  const s=f.select();
  f.edit(s,"score 20\nnote changed\n");
  const result=f.submit(s);
  assert.equal(result.reason,"SIGN_TEST_FAILED");
  const evidence=f.store.readReceipt(f.store.state().history[result.artifact].eval);
  assert.equal(evidence.trials.length,2);
  assert.equal(evidence.futile,true);
});
