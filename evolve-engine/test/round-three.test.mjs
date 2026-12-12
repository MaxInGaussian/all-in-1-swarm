import test from "node:test";
import assert from "node:assert/strict";
import { fixture,proposer,reviewer } from "./fixtures.mjs";
import { selectBatch,resume,vote,requestResearch,stop,bestPair } from "../lib/machine.mjs";
import { admit,emptyArchive,rebuild } from "../lib/archive.mjs";
import { budgetSub } from "../lib/contract.mjs";
import { checkLedger } from "../lib/accounting.mjs";
import { schedule,specialization } from "../lib/policy.mjs";
import { experimentKey,hash } from "../lib/canonical.mjs";
import { relativeReward } from "../lib/bandit.mjs";
import { writeJSON } from "../lib/store.mjs";
import { stateMac, POLICY_REVISION } from "../lib/audit.mjs";
import { complementarity } from "../lib/portfolio.mjs";
import { panelBudget,signDispatch } from "../lib/verify.mjs";

function approve(f,x) {
  while(x.status==="VERIFYING") x=f.vote(f.verify(x),"PASS");
  assert.equal(x.status,"ADMITTED",x.reason);
  return x;
}
const refresh=(f,reviewers=f.preflight.reviewers)=>resume(f.store,{...f.request(),preflight:{...f.preflight,reviewers}});
const audit=f=>f.store.verifyState(f.store.config(),f.store.state());

test("signed pre-attestation v3 snapshot verifies historical credit before migration and fresh preflight",t=>{
  const f=fixture(t,{version:3,tier:"noisy-statistical",initialScore:90});
  const s=f.select();
  f.edit(s,"score 30\n");
  approve(f,f.submit(s));
  f.close();
  const c=f.store.config(),state=f.store.state();
  const {coordinatorKey}=f.input.inputs;
  const ticket=state.tickets[s.ticket.id];
  const original=state.dispatches[0].reward;
  // Reproduce the 85beb064 schema, including the authenticated, unpaired
  // vector reward. Contract hash and preflight digest remain immutable on resume.
  for(const worker of [...c.initialArms,...state.readiness[0].arms,...state.readiness[0].reviewers]) delete worker.state;
  c.profile.latencyPenalty=c.profile.costPenalty=10000;
  c.experimentKey=experimentKey(c);
  delete c.contractHash;
  c.contractHash=hash("contract",c);
  state.config=c.contractHash;
  delete state.policyRevision;
  delete state.rewardBase;
  const x=state.history[ticket.artifact];
  delete x.ordinal;
  state.dispatches[0].reward=relativeReward({...x,pairedGain:null},state.history[ticket.parents[0]],c,ticket.contribution);
  assert.notEqual(original,state.dispatches[0].reward);
  writeJSON(f.store.file("config.json"),c);
  assert.throws(()=>f.store.verifyState(c,state),{code:"STATE_AUTHENTICATION_FAILED"});
  state.authentication=stateMac(coordinatorKey,state);
  writeJSON(f.store.file("state.json"),state);
  audit(f);
  assert.equal(refresh(f).phase,"ACTIVE");
  const migrated=f.store.state();
  assert.equal(migrated.policyRevision,POLICY_REVISION);
  assert.equal(migrated.previousPolicyRevision,1);
  assert.equal(migrated.dispatches[0].reward,original);
  assert.equal(f.store.config().contractHash,c.contractHash);
  assert.equal(f.select().ticket.status,"SELECTED");
  audit(f);
});

test("opposite evaluation and approval order use the same opening frontier, local cells and credit",t=>{
  const f=fixture(t,{version:3,mode:"optimize",profile:{slots:2},start:false});
  function run(reverse) {
    f.startRun(reverse?"backward":"forward");
    const {selected}=selectBatch(f.store,f.request());
    for(const i of reverse?[1,0]:[0,1]) {
      const s=selected[i];
      f.edit(s,"score 20\nnote "+i+"\n","quality "+(50+20*i)+"\n");
      approve(f,f.submit(s));
    }
    audit(f);
    const state=f.store.state();
    return {statuses:selected.map(s=>state.tickets[s.ticket.id].status),
      rewards:state.dispatches.map(d=>d.reward),cells:state.archive.islands[0].cells,front:state.archive.front};
  }
  assert.deepEqual(run(true),run(false));
});

test("overlapping bounds use the earliest experimental ordinal locally and globally on rebuild",t=>{
  const f=fixture(t,{version:3,mode:"optimize"});
  const c=f.store.config(),h=f.store.state().history,base=Object.values(h)[0];
  for(const [ordinal,artifact] of ["z","a"].entries()) h[artifact]={...base,ordinal,artifact,
    instances:Object.fromEntries(Object.keys(base.instances).map(k=>[k,700000])),
    scalar:700000+ordinal,bounds:{lcb:100,ucb:999999}};
  for(const order of [["a","z"],["z","a"]]) {
    const archive=emptyArchive(base.artifact,c);
    for(const id of order) admit(archive,h,c,h[id]);
    rebuild(archive,h,c);
    assert.ok(Object.values(archive.islands[0].cells).includes("z"));
    assert.ok(Object.values(archive.behavioralArchive).some(x=>x.winner==="z"));
  }
});

for(const drift of [true,false]) test("failed verification cannot train a win or be reversed on refresh, drift="+drift,t=>{
  const f=fixture(t,{version:3});
  const s=f.select();
  f.edit(s,"score 70\n"+(drift?"replay-drift\n":""));
  let x=f.submit(s);
  if(drift) assert.equal(f.verify(x).replay.passed,false);
  else for(let i=0;i<2;i++) x=f.vote(f.verify(x),"INCOMPLETE");
  refresh(f,[reviewer("new",1),reviewer("replacement",2)]);
  const state=f.store.state(),ticket=state.tickets[s.ticket.id];
  assert.equal(ticket.status,"INCOMPLETE");
  assert.equal(ticket.reason,drift?"REPLAY_FAILED":"VERIFIER_EXHAUSTED");
  assert.ok(state.dispatches[0].reward<=0);
  const [worker]=state.readiness[0].arms;
  assert.ok(complementarity(state,[worker])(worker,ticket.target).probabilities["target/"+ticket.target]<=.5);
  f.close();
  audit(f);
});

test("native on-demand researchers never verify their contribution and cannot erase a handed-off charge",t=>{
  const research=proposer("research","researcher",{maxMoney:1});
  const f=fixture(t,{version:3,arms:[proposer("reflective_diff","openai",{maxMoney:5}),research],
    reviewers:[reviewer("audit",1),reviewer("researcher",0,true,research.principal),reviewer("backup",4,true)]});
  const s=f.select(),ticket=s.ticket.id;
  assert.ok(s.ticket.panel.includes(research.principal));
  requestResearch(f.store,{...f.request(),ticket,query:"prior evidence"});
  assert.ok(!f.store.state().tickets[ticket].panel.includes(research.principal));
  refresh(f);
  assert.ok(!f.store.state().tickets[ticket].panel.includes(research.principal));
  stop(f.store,f.request());
  const state=f.store.state();
  assert.equal(state.usage.money,6);
  assert.equal(state.usage.dispatches,2);
  audit(f);
});

for(const price of [0,10]) test("pending and active panels reprice in both directions from "+price,t=>{
  const roster=cost=>[ {...reviewer("one",1),maxMoney:cost},reviewer("two",2)];
  const f=fixture(t,{version:3,reviewers:roster(price)});
  const s=f.select();
  refresh(f,roster(10-price));
  assert.equal(f.store.state().tickets[s.ticket.id].reservation.money,2*(10-price));
  f.edit(s,"score 60\n");
  const x=f.submit(s);
  const stale=f.verify(x);
  refresh(f,roster(price));
  assert.throws(()=>f.vote(stale,"PASS"),{code:"STALE_VERIFICATION"});
  const state=f.store.state(),ticket=state.tickets[s.ticket.id];
  assert.equal(ticket.reservation.money,2*price);
  assert.equal(ticket.planEpoch,3);
  const current=f.verify({...x,planEpoch:ticket.planEpoch});
  const input=f.ballot(current,"PASS");
  const {mac,...body}=input.dispatchReceipt;
  body.money=10;
  input.dispatchReceipt={...body,mac:signDispatch(f.input.inputs.coordinatorKey,body)};
  if(!price) assert.throws(()=>vote(f.store,input),{code:"DISPATCH_LIMIT_EXCEEDED"});
  approve(f,price?vote(f.store,input):f.vote(current,"PASS"));
  assert.equal(f.store.state().usage.money,10); // abandoned handoff plus actual vote
  checkLedger(f.store.config(),f.store.state());
  audit(f);
});

test("Optimize escape quota is enforced on every affordable prefix",t=>{
  const f=fixture(t,{version:3,mode:"optimize",arms:[proposer(),proposer("structural_rewrite","other")]});
  const c=f.store.config(),s=f.store.state();
  s.rounds=[{material:false},{material:false}];
  s.nextAttempt=6;
  c.profile.rolePriors.structural_rewrite=999999;
  const jobs=n=>schedule(c,s,c.initialArms,2,()=>({panel:[1],need:{}}),batch=>batch.length<=n);
  assert.deepEqual(jobs(1).map(x=>x.escape),[false]);
  assert.deepEqual(jobs(2).map(x=>x.escape),[false,true]);
  s.nextAttempt=7;
  assert.equal(jobs(1)[0].escape,true);
});

test("calibration measures the declared endpoint even when the combined score disagrees",t=>{
  const f=fixture(t,{version:3,start:false});
  f.input.config.release.endpoint="quality";
  f.startRun("calibration");
  const s=f.select();
  f.edit(s,"score 30\n","quality 70\n");
  approve(f,f.submit(s));
  assert.deepEqual(f.store.state().calibration,[[700000,700000,0]]);
});

test("a stale focus prior and an isolated early win yield to later measured edits",t=>{
  const f=fixture(t,{version:3});
  const c=f.store.config(),s=f.store.state(),parent=s.archive.baseline;
  c.evaluation.coords=[{source:"metric",id:"a"},{source:"metric",id:"b"}];
  const base=s.history[parent]={vector:{a:500000,b:500000}};
  const worker={focusMetric:"a"};
  for(let i=0;i<32;i++) {
    s.dispatches.push({ticket:i,ordinal:i,reward:i===0?10000:-5000});
    s.history[i]={vector:{a:500000,b:400000}};
    s.tickets[i]={parents:[parent],artifact:i,status:i===0?"ADMITTED":"REJECTED"};
    s.nextAttempt++;
  }
  const evidence=specialization(s,s.dispatches,base,c,worker);
  assert.equal(evidence.focus,"b");
  assert.equal(evidence.proven,false);
});

test("ranked crossover search skips an independent-model conflict at the top",t=>{
  const f=fixture(t,{version:3,profile:{slots:3},arms:[proposer(),proposer("combine","integrator")]});
  const jobs=selectBatch(f.store,f.request()).selected;
  const ids=jobs.map((job,i)=>{
    f.edit(job,...[["score 90\n"],[undefined,"quality 80\n"],["score 50\n"]][i]);
    return approve(f,f.submit(job)).artifact;
  });
  const state=f.store.state(),config=f.store.config();
  assert.deepEqual(bestPair(f.store,config,state).parents,ids.slice(0,2).sort());
  const integrator=config.initialArms.find(x=>x.role==="combine");
  state.history[ids[0]].model=integrator.model;
  assert.deepEqual(bestPair(f.store,config,state).parents,ids.slice(1).sort());
  state.history[ids[1]].author=integrator.principal;
  assert.equal(bestPair(f.store,config,state),null);
});

test("production batch reserves independent replay and vote retries, then rejects a duplicate without evaluation",t=>{
  const judges=[{...reviewer("alpha",1),maxMoney:2},{...reviewer("beta",2),maxMoney:2}];
  const f=fixture(t,{version:3,profile:{slots:2},reviewers:judges,limits:{money:16}});
  const [a,b]=selectBatch(f.store,f.request()).selected;
  assert.equal(f.store.state().reserved.money,16);
  f.edit(a,"score 61\n");
  f.edit(b,"score 61\n");
  let x=f.submit(a);
  const calls=f.calls().length;
  assert.equal(f.submit(b).reason,"EXACT_DUPLICATE");
  assert.equal(f.calls().length,calls);
  assert.equal(f.store.state().reserved.money,8);
  x=f.vote(f.verify(x),"INCOMPLETE");
  assert.equal(f.store.state().reserved.money,6);
  approve(f,x);
  const state=f.store.state();
  assert.equal(state.ledger.length,3);
  assert.equal(state.replays.length,2);
  assert.equal(state.reserved.money,0);
  audit(f);
});

test("resume restores a missing pending panel and funds it before replay",t=>{
  const f=fixture(t,{version:3});
  const s=f.select(),c=f.store.config(),state=f.store.state();
  const ticket=state.tickets[s.ticket.id];
  const old=panelBudget(state.readiness[0].reviewers,c.evaluation.verifierRunner.timeoutMs);
  ticket.panel=[];
  ticket.reservation=budgetSub(ticket.reservation,old);
  state.reserved=budgetSub(state.reserved,old);
  delete state.policyRevision;
  f.store.commit(c,state);
  refresh(f,[reviewer("new",1),reviewer("second",2)]);
  const current=f.store.state().tickets[ticket.id];
  assert.deepEqual(current.panel,["new-reviewer","second-reviewer"]);
  assert.equal(current.reservation.evalCalls,ticket.reservation.evalCalls+2);
  f.edit(s,"score 40\n");
  approve(f,f.submit(s));
  audit(f);
});

test("an older replay contradiction survives replacement of every seat",t=>{
  const f=fixture(t,{version:3});
  const s=f.select();
  f.edit(s,"score 60\nreplay-drift\n");
  const x=f.submit(s),before=f.store.state();
  f.verify(x);
  const state=f.store.state(),ticket=state.tickets[x.ticket],c=f.store.config();
  // The former writer kept the error in the replay receipt only and
  // left the ticket active until resume.
  delete state.policyRevision;
  delete state.replays[0].error;
  state.phase="WAITING_VERIFIER";
  state.activeTicket=ticket.id;
  ticket.status=state.history[ticket.artifact].status="VERIFYING";
  ticket.reason="REPLAY_MISMATCH";
  state.dispatches[0].reward=null;
  const consumed={evalCalls:1,activeMs:c.evaluation.verifierRunner.timeoutMs};
  ticket.reservation=budgetSub(before.tickets[x.ticket].reservation,consumed);
  state.reserved=budgetSub(before.reserved,consumed);
  f.store.commit(c,state);
  refresh(f,[reviewer("replacement",1),reviewer("second",2)]);
  assert.equal(f.store.state().tickets[ticket.id].reason,"REPLAY_FAILED");
  assert.ok(f.store.state().dispatches[0].reward<=0);
  audit(f);
});
