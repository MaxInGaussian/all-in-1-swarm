import test from "node:test";
import assert from "node:assert/strict";
import {fixture,proposer,reviewer,veto} from "./fixtures.mjs";
import {selectBatch,submit,requestResearch,retryEval,resume,stop} from "../lib/machine.mjs";
import {signDispatch} from "../lib/verify.mjs";
import {measureProgress} from "../lib/objectives.mjs";
import {editScript,unified} from "../lib/diff.mjs";
import {calibrationSample,promote} from "../lib/fidelity.mjs";
import {schedule} from "../lib/policy.mjs";

function approve(f,x) {
  while(x.status==="VERIFYING") x=f.vote(f.verify(x),"PASS");
  assert.equal(x.status,"ADMITTED",x.reason);
  return x;
}
const audit=f=>f.store.verifyState(f.store.config(),f.store.state());
const refresh=(f,changes={})=>resume(f.store,{...f.request(),preflight:{...f.preflight,...changes}});
const arms=[proposer(),proposer("reflective_diff","other")];
const critique={unit:"alpha",suspected_failure:"range",counterexample:"zero",confidence:800000,recommended_test:"boundary"};

for(const failure of ["provider","evaluator","cancel"]) test("invalid research survives "+failure+" and audit",t=>{
  const f=fixture(t,{version:3,arms:[proposer(),proposer("research","researcher")]});
  const s=f.select(),ticket=s.ticket.id;
  const {researchTask:r}=requestResearch(f.store,{...f.request(),ticket,query:"source"});
  const card={technique:"no evidence"};
  submit(f.store,{...f.request(),ticket,card,dispatchReceipt:f.signed(r.operation,r.arm,{card})});
  if(failure==="cancel") stop(f.store,f.request());
  else {
    f.edit(s,"score 50\n");
    const input=f.submission(s);
    if(failure==="provider") {
      const {workspace,hypothesis,researchReceipt}=input;
      input.dispatchReceipt=f.signed(s.brief.operation,s.brief.arm,{workspace,hypothesis,researchReceipt},"infra");
    } else f.setEvalFailure({purpose:"validation",remaining:1});
    assert.equal(submit(f.store,input).status,"INCOMPLETE");
    audit(f);
    if(failure==="evaluator") approve(f,retryEval(f.store,{...f.request(),ticket}));
  }
  assert.equal(f.store.state().dispatches.find(d=>d.id===r.operation).reward,0);
  audit(f);
  refresh(f);
});

for(const change of ["removed","repriced","available"]) test("critique refresh with proposer "+change,t=>{
  const f=fixture(t,{version:3,arms,profile:{critique:true}});
  const s=f.select();
  f.edit(s,"score 50\n");
  const x=f.submit(s);
  assert.equal(x.status,"CRITIQUING");
  const remaining=arms.flatMap(a=>a.principal!==s.brief.arm.principal ? [a] :
    change==="removed"?[]:[change==="repriced"?{...a,maxMoney:5}:a]);
  refresh(f,{arms:remaining});
  const input={...f.request(),ticket:x.ticket,critique,dispatchReceipt:f.signed(x.operation,x.critic,{critique})};
  if(change==="available") {
    const revision=submit(f.store,input);
    assert.equal(f.store.state().dispatches.at(-1).epoch,2);
    f.edit(revision,"score 51\n");
    approve(f,f.submit(revision));
  } else {
    assert.equal(f.store.state().tickets[x.ticket].status,"CANCELLED");
    assert.throws(()=>submit(f.store,input),{code:"UNEXPECTED_TICKET"});
    f.close();
  }
  audit(f);
});

test("opposite approval orders produce identical rewards and next route",t=>{
  // Fresh fixture paths change the pinned evaluator and its experiment key.
  const f=fixture(t,{version:3,arms,profile:{slots:2},start:false});
  function run(reverse) {
    f.startRun(reverse?"reverse":"forward");
    const pending=selectBatch(f.store,f.request()).selected.map((s,i)=>{
      f.edit(s,"score 60\nnote "+i+"\n");
      return f.submit(s);
    });
    for(const result of reverse?pending.reverse():pending) approve(f,result);
    f.close();
    audit(f);
    const next=f.select();
    return {experiment:f.store.config().experimentKey,rewards:f.store.state().dispatches.slice(0,2).map(d=>d.reward),family:next.brief.arm.family};
  }
  assert.deepEqual(run(true),run(false));
});

test("fully funded panel admits at exact money limit",t=>{
  const f=fixture(t,{version:3,arms:[proposer("reflective_diff","worker",{maxMoney:5})],limits:{money:5}});
  const s=f.select();
  f.edit(s,"score 60\n");
  const input=f.submission(s),{mac,...body}=input.dispatchReceipt;
  body.money=5;
  input.dispatchReceipt={...body,mac:signDispatch(f.input.inputs.coordinatorKey,body)};
  approve(f,submit(f.store,input));
  assert.equal(f.store.state().usage.money,5);
  assert.equal(f.select().reason,"MONEY_LIMIT");
  audit(f);
});

test("matched gains govern noisy Optimize trust and proposer credit",t=>{
  const f=fixture(t,{version:3,mode:"optimize",tier:"noisy-statistical",initialScore:90});
  const s=f.select();
  f.edit(s,"score 30\n");
  const x=approve(f,f.submit(s)),state=f.store.state();
  assert.equal(state.history[state.archive.baseline].scalar,900000);
  assert.equal(state.tickets[x.ticket].observedGain,100000);
  assert.ok(state.dispatches[0].reward>0);
  assert.ok(state.trust.radius>=8192);
  f.close();
  assert.equal(f.store.state().rounds[0].material,true);
  assert.equal(f.store.state().lastCheckpoint.incumbent,x.artifact);
  audit(f);
});

test("repair keeps prior critic excluded from retry and refresh",t=>{
  const f=fixture(t,{version:3,arms,profile:{critique:true}});
  const s=f.select();
  f.edit(s,"score 50\n");
  const x=f.submit(s);
  const revision=submit(f.store,{...f.request(),ticket:x.ticket,critique,dispatchReceipt:f.signed(x.operation,x.critic,{critique})});
  f.edit(revision,"score 51\n");
  let result=f.submit(revision);
  const first=f.verify(result);
  result=f.vote(first,"VETO",veto(first.replay));
  result=f.vote(f.verify(result),"PASS");
  assert.equal(result.status,"REPAIRABLE");
  const prior=x.critic.principal;
  const reviewers=[reviewer("former",0,false,prior),...f.preflight.reviewers];
  refresh(f,{reviewers,arms:arms.filter(a=>a.principal!==prior)});
  const repair=f.select();
  assert.ok(!repair.ticket.panel.includes(prior));
  f.edit(repair,"score 55\n");
  f.setEvalFailure({purpose:"validation",remaining:1});
  const failure=f.submit(repair);
  result=retryEval(f.store,{...f.request(),ticket:failure.ticket});
  assert.ok(!result.panel.includes(prior));
  refresh(f,{reviewers:[reviewers[0],reviewer("green",1),reviewer("blue",2)]});
  const ticket=f.store.state().tickets[result.ticket];
  assert.ok(ticket.exclusions.includes(prior));
  assert.ok(!ticket.panel.includes(prior));
  approve(f,{...result,...ticket,ticket:ticket.id,seat:0});
  audit(f);
});

test("exhausted blind seat terminates and releases reserved work",t=>{
  const f=fixture(t,{version:3});
  const s=f.select();
  f.edit(s,"score 41\n");
  let x=f.submit(s);
  for(let i=0;i<2;i++) x=f.vote(f.verify(x),"INCOMPLETE");
  assert.equal(x.reason,"VERIFIER_EXHAUSTED");
  assert.equal(x.status,"INCOMPLETE");
  refresh(f);
  f.close();
  audit(f);
});

test("ancestor no-op cannot borrow the baseline evaluation for trust",t=>{
  const f=fixture(t,{version:3,mode:"optimize"});
  const x=f.submit(f.select());
  assert.equal(x.reason,"ANCESTOR_NO_OP");
  assert.equal(f.store.state().trust,undefined);
  audit(f);
});

test("legacy LCS deletion ties retain patch bytes",()=>{
  const before=Buffer.from("1\n0\n1\n0\n0\n0\n"),after=Buffer.from("1\n1\n1\n0\n0\n0\n");
  const patch=version=>unified([{path:"a",before,after,script:editScript(before,after,version)}]);
  assert.equal(patch(1),patch(2));
  assert.equal(patch(2).length,53);
  assert.equal(patch(3).length,50);
});

test("12-dimensional hypervolume uses a bounded reproducible grid",()=>{
  const coords=Array.from({length:12},(_,i)=>({id:"x"+i}));
  const history=Object.fromEntries(Array.from({length:32},(_,i)=>[i,{artifact:String(i),scalar:0,changedBytes:0,
    vector:Object.fromEntries(coords.map(({id},j)=>[id,400000+(i*57421+j*90787)%600000]))}]));
  const measure=()=>measureProgress({admitted:Object.keys(history),islands:[]},history,{evaluation:{coords},release:{endpoint:"x0"}});
  const first=measure();
  assert.equal(first.hvMethod,"halton-4096");
  assert.deepEqual(measure(),first);
  for(const c of coords) history[0].vector[c.id]=1000000;
  assert.equal(measure().hv,1000000);
});

test("promotion calibration rejects selectively observed high scores but keeps independent audits",()=>{
  const pairs=Array.from({length:8},(_,i)=>[i,i]);
  const c={experimentKey:"audit",profile:{calibration:8,auditFraction:0}};
  const high=promote(pairs,100,c,10);
  assert.equal(high.promote,true);
  assert.equal(calibrationSample(high,100,100,10),null);
  assert.equal(promote(pairs,0,c,10).promote,false);
  c.profile.auditFraction=1000000;
  const audit=promote(pairs,0,c,11);
  assert.deepEqual(calibrationSample(audit,0,99,11),[0,99,11]);
});

test("cold-start equal-role siblings spread across islands and price both resource axes",t=>{
  const f=fixture(t,{version:3,arms}),c=f.store.config(),state=f.store.state();
  const choose=(workers,size)=>schedule(c,state,workers,size,()=>({panel:[1],need:{}}),()=>true);
  for(let i=0;i<256;i++) {
    c.experimentKey=String(i);
    assert.equal(new Set(choose(c.initialArms,2).map(x=>x.island)).size,2);
  }
  const [cheap,expensive]=c.initialArms;
  for(const cost of [{estimateMoney:1e6},{estimateMs:60000}]) {
    const batch=choose([cheap,{...expensive,...cost}],2);
    assert.ok(batch.every(a=>a.arm.id===cheap.id));
  }
});

test("incorrect crossover union cannot earn Shapley credit, and a repair inherits all contributors",t=>{
  const f=fixture(t,{version:3,arms:[proposer(),proposer("combine","integrator")],
    profile:{slots:2,rolePriors:{reflective_diff:1000,structural_rewrite:0,pareto_explore:0,combine:300000,research:0}}});
  const [a,b]=selectBatch(f.store,f.request()).selected;
  f.edit(a,"score 60\nbad-union\n");
  f.edit(b,undefined,"quality 70\n");
  approve(f,f.submit(a));
  approve(f,f.submit(b));
  f.close();
  const joint=f.select();
  assert.equal(joint.cross.correct,false);
  assert.equal(joint.cross.score,null);
  f.edit(joint,"score 71\n");
  const first=f.verify(f.submit(joint));
  const vetoed=f.vote(first,"VETO",veto(first.replay));
  const pending=f.vote(f.verify(vetoed),"PASS");
  assert.equal(pending.status,"REPAIRABLE");
  const author=joint.cross.contributors[0];
  refresh(f,{reviewers:[reviewer("contributor",0,false,author),...f.preflight.reviewers]});
  const repair=f.select();
  assert.ok(repair.ticket.exclusions.includes(author));
  assert.ok(!repair.ticket.panel.includes(author));
  f.edit(repair,"score 72\n");
  approve(f,f.submit(repair));
  assert.ok(f.store.state().dispatches.every(d=>!d.attributions));
  audit(f);
});

test("declared metric coverage is validated on both init and refresh",t=>{
  const f=fixture(t,{version:3,arms:[proposer("reflective_diff","one",{focusMetric:"quality"})]});
  const invalid=proposer("reflective_diff","one",{focusMetric:"unknown"});
  assert.throws(()=>refresh(f,{arms:[invalid]}),{code:"INVALID_FOCUS_METRIC"});
  assert.throws(()=>fixture(t,{version:3,arms:[invalid]}),{code:"INVALID_FOCUS_METRIC"});
});
