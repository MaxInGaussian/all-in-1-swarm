import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import {fixture,proposer,reviewer} from "./fixtures.mjs";
import {exportReport,init,planInit,requestResearch,resume,stop,submit,vote} from "../lib/machine.mjs";
import {signDispatch} from "../lib/verify.mjs";
import {workerBrief} from "../lib/brief.mjs";
import {example} from "../lib/init-spec.mjs";
import {main} from "../lib/cli.mjs";
import {readRunLog,buildScoreSummary,shortCandidateTag} from "../lib/logger.mjs";
import {readiness} from "../lib/contract.mjs";
import {roster} from "../lib/dispatch.mjs";

test("M2/M5 only ready arms and complete unsigned handoffs",()=>{
  const arms=["READY","LIMITED","CONFIGURED","BLOCKED","UNKNOWN","STALE"].map(state=>({state}));
  assert.deepEqual(roster({arms}).map(x=>x.state),["READY"]);
  const config=example("optimize").config;
  config.goal="a".repeat(500)+"last constraint";
  const text=workerBrief(config,{ordinal:0,parents:[]},proposer(),Array.from({length:200},(_,id)=>({id})));
  assert.match(text,/last constraint/);
  assert.match(text,/199 in workspaceSeed/);
  assert.match(text,/unsigned.*Coordinator signs/);
  assert.match(text,/predictedGain/);
});

test("M9 plan shares init validation, accepts pinned SHA256 and has fresh request IDs",t=>{
  const f=fixture(t,{start:false,version:3});
  const {input,options}=f;
  assert.notEqual(example("evolve").requestId,example("evolve").requestId);
  for(const [opts,req] of [[options,{...input,requestId:undefined}],[{...options,run:"invalid:run"},input],
    [{...options,stateDir:f.repo},input]]) {
    let code;
    assert.throws(()=>init(opts,req),e=>Boolean(code=e.code));
    assert.throws(()=>planInit(opts,req),{code});
  }
  input.config.interview[0].evidence=["a".repeat(64)];
  assert.equal(planInit(options,input).config.version,3);
  assert.equal(f.calls().length,0);
  init(options,input);
  assert.throws(()=>planInit(options,{...input,requestId:"collision"}),{code:"CONFLICT"});
});

test("M11 validation reports latency in original units independently of combined score",()=>{
  const coord={id:"latency",source:"metric",direction:"min",low:"0",high:"1000"};
  const c={version:3,evaluation:{coords:[{id:"value",source:"combined"},coord]},release:{endpoint:"latency"}};
  const parent={scalar:100000,vector:{value:100000,latency:600000}};
  const child={scalar:120000,vector:{value:120000,latency:700000}};
  const summary=buildScoreSummary(c,{archive:{baseline:"base"},history:{base:parent}},child,parent,null,600000);
  assert.match(summary.validationDisplay,/^300.00/);
  assert.match(summary.parentDisplay,/^400.00/);
  assert.equal(summary.deltaBestDisplay,"-100.00");
  assert.equal(summary.deltaParentDisplay,"-100.00");
});

test("M14 scannable human summaries, recovery and committed outbox tail",t=>{
  const f=fixture(t,{version:3});
  function cli(command,...args) {
    let data="";
    const sink={write:x=>{data+=x;}};
    main([command,"--repo",f.repo,"--state-dir",f.options.stateDir,...args],{stdout:sink,stderr:sink});
    return data;
  }
  const brief=cli("status","--run","fixture","--brief");
  assert.equal(brief,cli("status","--run","fixture","--compact"));
  assert.match(brief,/score 20.00/);
  assert.ok(cli("report","--run","fixture").split("\n").length<20);
  assert.match(cli("status","--run","absent"),/Check --repo and --run/);
  const file=f.store.file("run_log.jsonl");
  fs.writeFileSync(file,["older","文".repeat(40000),"newest"].map(message=>JSON.stringify({message})).join("\n")+"\n{torn");
  const legacy=readRunLog(f.store,{state:{},tail:2});
  assert.equal(legacy.totalEvents,3);
  assert.deepEqual(legacy.events.map(e=>e.message),["文".repeat(40000),"newest"]);
  fs.renameSync(file,file+".saved");
  fs.mkdirSync(file);
  assert.equal(readRunLog(f.store,{tail:1}).events.length,1);
});

test("M15 signed reviewer retries and research charges reconcile to usage and billing pools",t=>{
  const f=fixture(t,{version:3,arms:[proposer("reflective_diff","alpha",{maxMoney:5}),proposer("research","researcher",{maxMoney:5})],
    reviewers:["b","c"].map((name,i)=>({...reviewer(name,i+1),maxMoney:5,billingPool:"review"}))});
  const charge=input=>{
    const {mac,...body}=input.dispatchReceipt;
    body.money=2;
    input.dispatchReceipt={...body,mac:signDispatch(f.input.inputs.coordinatorKey,body)};
    return input;
  };
  const s=f.select();
  const {researchTask:r}=requestResearch(f.store,{...f.request(),ticket:s.ticket.id,query:"local source"});
  const card={technique:"edit",source:"https://example.org/reference",locator:"section 1",hypothesis:"faster"};
  const research=submit(f.store,charge({...f.request(),ticket:s.ticket.id,operation:r.operation,card,
    dispatchReceipt:f.signed(r.operation,r.arm,{card})}));
  f.edit(s,"score 60\n");
  let result=submit(f.store,charge(f.submission(s,"improve",research.researchReceipt)));
  result=vote(f.store,charge(f.ballot(f.verify(result),"INCOMPLETE")));
  while(result.status==="VERIFYING") result=vote(f.store,charge(f.ballot(f.verify(result),"PASS")));
  const report=exportReport(f.store);
  assert.equal(report.usage.money,10);
  for(const table of [report.byProvider,report.byBillingPool]) {
    assert.equal(table.researcher.money,2);
    if(table===report.byProvider) assert.equal(table.b.money+table.c.money,6);
    else assert.equal(table.review.money,6);
    assert.equal(Object.values(table).reduce((s,r)=>s+r.money,0),report.usage.money);
  }
});

test("M2 only explicitly verified v3 workers are eligible in a preflight epoch",()=>{
  const input=example("optimize").preflight;
  assert.equal(roster(readiness(input,1,3)).length,1);
  assert.deepEqual(roster({arms:[{}]}),[]);
  for(const kind of ["arms","reviewers"]) for(const state of ["LIMITED","CONFIGURED","BLOCKED","STALE",undefined]) {
    const bad=structuredClone(input);
    bad[kind][0].state=state;
    assert.throws(()=>readiness(bad,1,3),{code:"PROVIDER_NOT_READY"});
    if(state===undefined) assert.doesNotThrow(()=>readiness(bad,1,2));
  }
});

function invoke(f,command,...args) {
  let data="";
  const sink={write:x=>{data+=x;}};
  const code=main([command,"--repo",f.repo,"--state-dir",f.options.stateDir,"--run",f.options.run,...args],
    {stdout:sink,stderr:sink});
  return {data,code};
}

test("M9 plan rejects conflicting mode and retry help covers both versions",t=>{
  const f=fixture(t,{version:3,start:false});
  const file=f.repo+"/plan.json";
  fs.writeFileSync(file,JSON.stringify(f.input));
  const result=invoke(f,"plan","--input",file,"--mode",f.input.config.mode==="evolve"?"optimize":"evolve");
  assert.equal(result.code,2);
  assert.match(result.data,/--mode must match/);
  assert.match(invoke(f,"retry-eval","--help").data,/v2\/v3.*EVALUATOR_.*\n.*maxEvalRetries/);
  assert.equal(f.calls().length,0);
});

test("M10/M11 unsigned snapshots warn and an ineligible baseline is never the best",t=>{
  const f=fixture(t,{version:3,start:false});
  f.input.config.release.floors.quality=990000;
  f.input.config.evaluation.coords[0].direction="min";
  f.input.config.evaluation.coords[0].high="1000";
  init(f.options,f.input);
  const out=invoke(f,"status","--json");
  assert.equal(out.code,0,out.data);
  assert.equal(JSON.parse(out.data).best,null);
  assert.match(invoke(f,"status","--brief").data,/best score n\/a/);
  const dir=f.options.stateDir+"/"+fs.readdirSync(f.options.stateDir).find(x=>x.length===64)+"/fixture";
  assert.equal(JSON.parse(fs.readFileSync(dir+"/projection.json")).best,null);
  const state=JSON.parse(fs.readFileSync(dir+"/state.json"));
  delete state.authentication;
  fs.writeFileSync(dir+"/state.json",JSON.stringify(state));
  for(const cmd of ["doctor","status","report"]) {
    const result=invoke(f,cmd,...(cmd==="status" ? ["--brief"] : []));
    assert.match(result.data,/inspect-only/i);
  }
});

test("M12 critique revisions keep the original label after more tickets are issued",()=>{
  const state={archive:{baseline:"base"},tickets:{a:{ordinal:0,original:"before",artifact:"after"}},
    history:{before:{ticket:"a"},after:{ticket:"a"}}};
  for(const id of ["before","after"]) assert.equal(shortCandidateTag(state,id),"C1");
  state.tickets.b={ordinal:1,artifact:"before"};
  assert.equal(shortCandidateTag(state,"before"),"C1");
});

test("M5/M14 explain labels and isolate read-only verifier evidence from proposal workspaces",t=>{
  const f=fixture(t,{version:3});
  const choice=f.select();
  assert.deepEqual(choice.permissions,{codexSandbox:"workspace-write",codingMode:"edit"});
  f.edit(choice,"score 60\n");
  const result=f.submit(choice);
  const {replay}=f.verify(result);
  assert.ok(!replay.verifierCwd.startsWith(choice.workspaceSeed));
  assert.equal(replay.receiptPath,replay.verifierCwd+"/replay.json");
  assert.equal(replay.evidenceDir,replay.verifierCwd+"/bundle");
  assert.equal(replay.permissions.codexSandbox,"read-only");
  assert.equal(replay.permissions.codingMode,"readonly");
  const label=invoke(f,"explain","--ticket","C1");
  assert.equal(label.code,0,label.data);
  assert.equal(invoke(f,"explain","C1").data,label.data);
  assert.match(label.data,/C1.*VERIFYING/);
  assert.doesNotMatch(label.data,/\{|reservation|workspaceSeed/);
  assert.equal(label.data,invoke(f,"explain","--ticket",choice.ticket.id).data);
  assert.match(invoke(f,"explain","--ticket","C0").data,/Frozen baseline/);
  assert.equal(JSON.parse(invoke(f,"explain","--ticket","C1","--json").data).ticket.id,choice.ticket.id);
});

test("round 3 rejects irrelevant flags and mode mismatches before evaluation",t=>{
  const f=fixture(t,{version:3,start:false});
  const file=f.root+"/init.json";
  fs.writeFileSync(file,JSON.stringify(f.input));
  for(const cmd of ["plan","init"]) {
    for(const flags of [["--mode","optimize"],["--mode","bad"],["--brief"],["--ticket","C1"],
        ["--artifacts","A,B"],["--tail","2"]]) {
      const out=invoke(f,cmd,"--input",file,...flags);
      assert.equal(out.code,2,out.data);
      assert.match(out.data,/USAGE/);
    }
  }
  for(const flags of [["--mode","evolve"],["--input",file],["--tail","2"],["--ticket","C1"],
      ["--artifacts","A,B"],["--brief","--compact"]]) {
    const out=invoke(f,"status",...flags);
    assert.equal(out.code,2,out.data);
    assert.match(out.data,/USAGE/);
  }
  assert.equal(f.calls().length,0);
  for(const cmd of ["plan","init"]) {
    const out=invoke(f,cmd,"--input",file,"--mode","evolve","--json");
    assert.equal(out.code,0,out.data);
  }
});

test("pending reports and both positional explain identifiers give actionable steps",t=>{
  const f=fixture(t,{version:3});
  const {ticket}=f.select();
  const label=invoke(f,"explain","C1");
  assert.equal(label.code,0,label.data);
  for(const args of [[ticket.id],["--ticket",ticket.id],["--ticket","C1"]])
    assert.deepEqual(invoke(f,"explain",...args),label);
  for(const text of [label.data,invoke(f,"report").data]) {
    assert.match(text,/C1.*SELECTED.*submit/);
    assert.doesNotMatch(text,/SELECTED.*unknown|workspaceSeed/);
  }
});

test("an ineligible opening baseline supplies no previous best or round delta",t=>{
  const f=fixture(t,{version:3,start:false});
  f.input.config.release.floors.quality=500000;
  f.startRun("eligible");
  const selection=f.select();
  f.edit(selection,"score 50\n","quality 70\n");
  let result=f.submit(selection);
  assert.equal(result.status,"VERIFYING",result.reason);
  while(result.status==="VERIFYING") result=f.vote(f.verify(result),"PASS");
  assert.equal(result.status,"ADMITTED");
  f.close();
  const events=readRunLog(f.store).events;
  const summary=events.find(e=>e.event==="round_closed").roundSummary;
  assert.equal(summary.prevBest,null);
  assert.equal(summary.prevBestDisplay,"n/a");
  assert.equal(summary.deltaRoundDisplay,"n/a");
  assert.equal(summary.best,500000);
  const log=events.map(e=>e.message).join("\n");
  assert.match(log,/Δbest n\/a/);
  assert.doesNotMatch(log,/Δbest null/);
});

test("schema, example and ambiguity reject irrelevant run location options",()=>{
  for(const args of [["schema","init"],["example","--mode","optimize"],["ambiguity"]]) {
    for(const flag of ["--run","--repo","--state-dir"]) {
      let text="";
      const sink={write:x=>text+=x};
      const result=main([...args,flag,"irrelevant"],{stdout:sink,stderr:sink});
      assert.equal(result,2);
      assert.match(text,/USAGE/);
      assert.ok(text.includes(flag));
    }
  }
});

test("verification guidance follows the current seat, replay, panel loss and recovery",t=>{
  const f=fixture(t,{version:3});
  const selection=f.select();
  f.edit(selection,"score 60\n");
  const x=f.submit(selection);
  function check(action,expected,forbidden) {
    const status=JSON.parse(invoke(f,"status","--json").data);
    assert.equal(status.verification.action,action);
    for(const args of [["explain","C1"],["report"],["status"],["status","--brief"]]) {
      const result=invoke(f,...args);
      assert.equal(result.code,0,result.data);
      assert.match(result.data,expected);
      assert.doesNotMatch(result.data,forbidden);
    }
    return status;
  }
  check("verify-eval",/Seat 0 .*run verify-eval/,/run vote/);
  stop(f.store,f.request());
  const stopped=check("resume",/Run stopped .*run resume/,/run (verify-eval|vote)/);
  assert.equal(stopped.phase,"STOPPED");
  assert.deepEqual(stopped.verification,{action:"resume",reason:"run-stopped",seat:null});
  assert.deepEqual(JSON.parse(invoke(f,"report","--json").data).ticketSummary[0].verification,stopped.verification);
  assert.deepEqual(JSON.parse(invoke(f,"explain","C1","--json").data).verification,stopped.verification);
  resume(f.store,{...f.request(),preflight:f.preflight});
  check("verify-eval",/Seat 0 .*run verify-eval/,/run vote/);
  const replay=f.verify(x);
  check("vote",/Seat 0 .*run vote/,/run verify-eval/);
  f.vote(replay,"PASS");
  check("verify-eval",/Seat 1 .*run verify-eval/,/run vote/);
  resume(f.store,{...f.request(),preflight:{...f.preflight,reviewers:[]}});
  const waiting=check("resume",/restore reviewer readiness.*resume/,/run (verify-eval|vote)/);
  assert.equal(waiting.phase,"WAITING_VERIFIER");
  assert.equal(waiting.missingEvidence,"verifier-panel");
  resume(f.store,{...f.request(),preflight:f.preflight});
  check("verify-eval",/Seat 0 .*run verify-eval/,/run vote/);
});
