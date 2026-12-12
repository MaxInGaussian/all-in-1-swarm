import test from "node:test";
import assert from "node:assert/strict";
import {fixture,proposer,reviewer} from "./fixtures.mjs";
import {resume,selectBatch,stop,submit} from "../lib/machine.mjs";
import {parseJSON} from "../lib/canonical.mjs";
import {POLICY_REVISION} from "../lib/audit.mjs";
import {schedule} from "../lib/policy.mjs";
import {readiness,budgetAdd} from "../lib/contract.mjs";
import {panelBudget} from "../lib/verify.mjs";

const refresh=(f,reviewers=f.preflight.reviewers)=>resume(f.store,{...f.request(),preflight:{...f.preflight,reviewers}});
const audit=f=>f.store.verifyState(f.store.config(),f.store.state());
function approve(f,x) {
  while(x.status==="VERIFYING") x=f.vote(f.verify(x),"PASS");
  assert.equal(x.status,"ADMITTED",x.reason);
}

test("integer JSON rejects signed zero, decimal evaluator spelling remains available",()=>{
  assert.throws(()=>parseJSON('{"n":-0}'),{code:"UNSAFE_NUMBER"});
  assert.equal(parseJSON("0"),0);
  assert.equal(parseJSON("-0",{decimals:true}).text,"-0");
});

test("descriptors retain instances first observed in later validation blocks",t=>{
  const f=fixture(t,{version:3,tier:"noisy-statistical"});
  const s=f.select();
  f.edit(s,"score 70\npartial-instances\n");
  const x=f.submit(s);
  approve(f,x);
  const candidate=f.store.state().history[x.artifact];
  assert.deepEqual({...candidate.instances},{"public-one":700000,"public-two":710000});
  audit(f);
});

test("85beb064 via 8155c399 invalidates mixed trust and records both prior revisions",t=>{
  const f=fixture(t,{version:3,mode:"optimize",tier:"noisy-statistical",initialScore:90});
  const s=f.select();
  f.edit(s,"score 30\n");
  approve(f,f.submit(s));
  f.close();
  const state=f.store.state();
  state.previousPolicyRevision=1;
  state.policyRevision=3;
  delete state.reviewOperations;
  for(const worker of [...state.readiness[0].arms,...state.readiness[0].reviewers]) delete worker.state;
  state.tickets[s.ticket.id].observedGain=-600000;
  state.trust={radius:4096,rhoQ:-300000000};
  f.store.commit(f.store.config(),state);
  refresh(f);
  const migrated=f.store.state();
  assert.deepEqual(migrated.policyHistory,[1,3]);
  assert.equal(migrated.policyRevision,POLICY_REVISION);
  assert.equal(migrated.trust,undefined);
  assert.equal(migrated.tickets[s.ticket.id].observedGain,undefined);
  assert.equal(f.select().ticket.editBudget.maxPatchBytes,8192);
  audit(f);
});

for(const action of ["resume","stop","overrun"]) test("historical issued handoff precedes replacement funding on "+action,t=>{
  const panel=[{...reviewer("one",1),maxMoney:5},reviewer("other",2)];
  const f=fixture(t,{version:3,reviewers:panel,limits:{money:10}});
  const s=f.select();
  f.edit(s,"score 60\n");
  const x=f.submit(s);
  const issued=f.verify(x);
  const replacement=[{...reviewer("red",1),maxMoney:5},reviewer("blue",2)];
  refresh(f,replacement);
  const c=f.store.config(),state=f.store.state(),ticket=state.tickets[x.ticket];
  // The old writer released the issued operation and fully reserved the new panel.
  state.policyRevision=3;
  delete state.reviewOperations;
  state.usage.money=0;
  state.usage.dispatches--;
  state.usage.activeMs-=issued.replay.reviewer.maxMs;
  state.clock.activeMs=state.usage.activeMs;
  ticket.panel=replacement.map(w=>w.principal);
  ticket.reservation=panelBudget(replacement,c.evaluation.verifierRunner.timeoutMs);
  state.reserved=budgetAdd(c.limits.hiddenReserve,ticket.reservation);
  state.phase="ACTIVE";
  if(action==="overrun") {
    ticket.panel=[];
    ticket.reservation={dispatches:0,money:0,activeMs:0,evalCalls:0};
    state.reserved=c.limits.hiddenReserve;
    state.directCharges.push({actual:{money:6}});
    state.usage.money=6;
  }
  f.store.commit(c,state);
  audit(f);
  if(action==="overrun") {
    assert.throws(()=>refresh(f),{code:"HISTORICAL_BUDGET_EXCEEDED"});
    assert.equal(f.store.state().policyRevision,3);
    return;
  }
  if(action==="stop") stop(f.store,f.request());
  else refresh(f,replacement);
  const recovered=f.store.state();
  assert.equal(recovered.usage.money,5);
  assert.equal(recovered.reserved.money,0);
  assert.equal(recovered.phase,action==="stop"?"STOPPED":"WAITING_VERIFIER");
  assert.equal(recovered.reviewOperations[issued.replay.operation].status,"charged");
  refresh(f,[reviewer("free",1),reviewer("other",2)]);
  approve(f,{...x,planEpoch:f.store.state().readyEpoch});
  assert.equal(f.store.state().usage.money,5);
  audit(f);
});

test("draft ownership survives critique, pending revision and a speculative admission",t=>{
  const f=fixture(t,{version:3,start:false,mode:"optimize",arms:[proposer(),proposer("reflective_diff","other")],
    profile:{slots:2,critique:true}});
  const critique={unit:"alpha",suspected_failure:"bounds",counterexample:"zero",confidence:800000,recommended_test:"boundary"};
  function run(order) {
    f.startRun(order);
    const [a,b]=selectBatch(f.store,f.request()).selected;
    function draft(job) { f.edit(job,"score 60\n"); return f.submit(job); }
    function revise(d) {
      assert.equal(d.status,"CRITIQUING");
      return submit(f.store,{...f.request(),ticket:d.ticket,critique,dispatchReceipt:f.signed(d.operation,d.critic,{critique})});
    }
    function finish(job,score) {
      f.edit(job,"score "+score+"\n");
      approve(f,f.submit(job));
    }
    if(order!=="forward") {
      const second=revise(draft(b));
      if(order==="admitted") finish(second,71);
    }
    const first=revise(draft(a));
    if(order==="forward") assert.equal(draft(b).reason,"EXACT_DUPLICATE");
    assert.equal(f.store.state().trust,undefined);
    finish(first,70);
    const s=f.store.state();
    assert.equal(s.tickets[b.ticket.id].reason,"EXACT_DUPLICATE");
    audit(f);
    return {best:s.history[s.archive.admitted.at(-1)].scalar,trust:s.trust,
      rewards:[a,b].map(j=>s.dispatches.filter(d=>d.ticket===j.ticket.id && d.reward!=null).map(d=>d.reward))};
  }
  const expected=run("forward");
  for(const order of ["pending","admitted"]) assert.deepEqual(run(order),expected);
});

test("affordable pilots survive quote boundaries and input reversal",t=>{
  const f=fixture(t,{version:3,mode:"optimize"});
  const config=f.store.config(),state=f.store.state();
  config.evaluation.coords.push({id:"extra",source:"metric"});
  state.history[state.archive.baseline].vector.extra=200000;
  const plan=a=>({panel:["independent"],need:a.maxMoney});
  function choices(ms,price,reverse=false) {
    const raw=["red","blue","flex-1"].map((family,i)=>proposer("reflective_diff",family,{
      estimateMs:i===2 ? ms : 1000,maxMs:1200,estimateMoney:i===2 ? price : 1000,maxMoney:1200}));
    const {arms}=readiness({...f.preflight,arms:reverse?raw.reverse():raw},1,3);
    return Array.from({length:128},(_,seed)=>{
      const selected=schedule({...config,experimentKey:String(seed)},state,arms,2,plan,
        batch=>batch.reduce((s,n)=>s+n,0)<=2400);
      assert.equal(new Set(selected.map(x=>x.family)).size,2);
      return selected.map(x=>x.family).sort().join();
    });
  }
  const base=choices(940,1000);
  for(const [ms,cost] of [[939,1000],[940,1000],[941,1000],[999,999],[1000,1000],[1001,1001]]) {
    const result=choices(ms,cost,true);
    for(const family of ["red","blue","flex-1"]) {
      const count=result.filter(x=>x.includes(family)).length;
      assert.ok(count>40 && count<120,family+" got "+count+" pilots");
    }
    if(Math.abs(ms-940)<=1) assert.ok(result.filter((x,i)=>x!==base[i]).length<=2);
  }
});
