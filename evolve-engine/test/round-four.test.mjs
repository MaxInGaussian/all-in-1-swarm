import test from "node:test";
import assert from "node:assert/strict";
import { fixture,proposer,reviewer } from "./fixtures.mjs";
import { selectBatch,resume,vote,stop,status,verifyEval } from "../lib/machine.mjs";
import { signDispatch } from "../lib/verify.mjs";
import { spending } from "../lib/accounting.mjs";

function approve(f,x) {
  while(x.status==="VERIFYING") x=f.vote(f.verify(x),"PASS");
  assert.equal(x.status,"ADMITTED",x.reason);
}
const refresh=(f,reviewers=f.preflight.reviewers)=>resume(f.store,{...f.request(),preflight:{...f.preflight,reviewers}});
const audit=f=>f.store.verifyState(f.store.config(),f.store.state());
function propose(f) {
  const s=f.select();
  f.edit(s,"score 60\n");
  return f.submit(s);
}

test("a signed historical admission cannot override an earlier replay contradiction",t=>{
  const f=fixture(t,{version:3,publicTarget:500000});
  const x=propose(f);
  const passed=f.verify(x);
  refresh(f,[reviewer("red",1),reviewer("blue",2)]);
  approve(f,{...x,planEpoch:2});
  const c=f.store.config(),s=f.store.state();
  const r=s.replays[0],receipt=f.store.readReceipt(passed.replay.receipt);
  const execution=f.store.readReceipt(receipt.evaluation);
  execution.results[0].vector.score++;
  r.passed=receipt.passed=false;
  receipt.evaluation=f.store.receipt(execution);
  receipt.error="REPLAY_MISMATCH";
  r.evaluation=f.store.receipt(receipt);
  delete r.error;
  delete s.policyRevision;
  delete s.reviewOperations;
  // Undo the conservative charge the older writer did not perform.
  s.usage.dispatches--;
  s.usage.activeMs-=passed.replay.reviewer.maxMs;
  s.clock.activeMs=s.usage.activeMs;
  f.store.commit(c,s);
  for(const run of [()=>audit(f),()=>refresh(f),()=>f.close()])
    assert.throws(run,{code:"REPLAY_CONTRADICTION"});
  s.phase="RELEASE_READY";
  s.finalist=x.artifact;
  f.store.commit(c,s);
  assert.throws(()=>status(f.store),{code:"REPLAY_CONTRADICTION"});
});

test("migration invalidates historical trust and rejects an unsigned quorum change",t=>{
  const f=fixture(t,{version:3,mode:"optimize"});
  const x=propose(f);
  approve(f,x);
  const c=f.store.config(),s=f.store.state();
  delete s.policyRevision;
  delete s.reviewOperations;
  s.tickets[x.ticket].observedGain=-600000;
  s.trust={radius:4096,rhoQ:-1000000};
  f.store.commit(c,s);
  refresh(f);
  audit(f);
  const current=f.store.state();
  assert.equal(current.trust,undefined);
  assert.equal(current.tickets[x.ticket].observedGain,undefined);
  current.ledger[0].verdict="VETO";
  f.store.commit(c,current);
  assert.throws(()=>audit(f),{code:"VOTE_DRIFT"});
});

for(const replace of [true,false]) test("transient replay can be re-funded with changed panel="+replace,t=>{
  const f=fixture(t,{version:3});
  const x=propose(f);
  f.setEvalFailure({purpose:"replay",remaining:1});
  const {replay}=f.verify(x);
  assert.equal(replay.reason,"EVALUATOR_PROCESS_FAILURE");
  assert.equal(replay.operation,undefined);
  refresh(f,replace?[reviewer("red",1),reviewer("blue",2)]:undefined);
  approve(f,{...x,planEpoch:2});
  audit(f);
});

for(const cancel of [true,false]) test("issued review survives stale response and cancellation="+cancel,t=>{
  const roster=[{...reviewer("one",1),maxMoney:5},reviewer("two",2)];
  const f=fixture(t,{version:3,reviewers:roster,limits:{money:10}});
  const x=propose(f);
  const identity={ticket:x.ticket,bundle:x.bundle,planEpoch:1,seat:0};
  const request={...identity,...f.request()};
  const replay=verifyEval(f.store,request);
  assert.equal(verifyEval(f.store,request).operation,replay.operation);
  const input=f.ballot({identity,replay},"PASS");
  const {mac,...body}=input.dispatchReceipt;
  body.money=5;
  input.dispatchReceipt={...body,mac:signDispatch(f.input.inputs.coordinatorKey,body)};
  if(cancel) stop(f.store,f.request());
  refresh(f,[{...reviewer("red",1),maxMoney:5},reviewer("blue",2)]);
  const state=f.store.state();
  assert.equal(state.usage.money,5);
  assert.equal(state.reviewOperations[replay.operation].status,"charged");
  assert.equal(state.phase,"WAITING_VERIFIER");
  assert.equal(spending(state).byProvider.one.money,5);
  assert.throws(()=>vote(f.store,input),{code:"STALE_VERIFICATION"});
  assert.throws(()=>verifyEval(f.store,request),{code:"STALE_VERIFICATION"});
  refresh(f,[reviewer("free",1),reviewer("other",2)]);
  approve(f,{...x,planEpoch:3});
  assert.equal(f.store.state().usage.money,5);
  audit(f);
});

for(const exact of [false,true]) test("arrival-independent novelty and routing, exact="+exact,t=>{
  const f=fixture(t,{version:3,start:false,profile:{slots:2},
    arms:[proposer(),proposer("reflective_diff","other")]});
  function run(reverse) {
    f.startRun(reverse?"backward":"forward");
    const {selected}=selectBatch(f.store,f.request());
    for(const i of reverse?[1,0]:[0,1]) {
      f.edit(selected[i],"score "+(60+(exact?0:i))+"\n"+Array.from({length:150},(_,j)=>"new line "+j).join("\n")+"\n");
      const x=f.submit(selected[i]);
      if(x.status==="VERIFYING") approve(f,x);
    }
    f.close();
    audit(f);
    const state=f.store.state();
    const tickets=selected.map(s=>state.tickets[s.ticket.id]);
    assert.equal(tickets[0].status,"ADMITTED");
    assert.equal(tickets[1].reason,exact?"EXACT_DUPLICATE":null);
    return {results:tickets.map(t=>[t.status,t.reason]),rewards:state.dispatches.map(d=>d.reward),
      best:state.rounds[0].best,family:f.select().brief.arm.family};
  }
  assert.deepEqual(run(true),run(false));
});

test("missing cheap endpoint cannot be replaced by combined score for pruning or calibration",t=>{
  const f=fixture(t,{version:3,start:false,profile:{auditFraction:0}});
  f.input.config.release.endpoint="quality";
  f.startRun("missing");
  const state=f.store.state();
  state.calibration=Array.from({length:8},(_,i)=>[500000+i,500000+i,100+i]);
  f.store.commit(f.store.config(),state);
  const s=f.select();
  f.edit(s,"score 10\nomit-quality\n","quality 90\n");
  approve(f,f.submit(s));
  assert.deepEqual(f.store.state().calibration,state.calibration);
});
