import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import {fixture,proposer,reviewer} from "./fixtures.mjs";
import {exportReport,init,planInit,requestResearch,submit,vote} from "../lib/machine.mjs";
import {signDispatch} from "../lib/verify.mjs";
import {workerBrief} from "../lib/brief.mjs";
import {example} from "../lib/init-spec.mjs";
import {main} from "../lib/cli.mjs";
import {readRunLog,buildScoreSummary} from "../lib/logger.mjs";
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
    reviewers:["b","c"].map((name,i)=>({...reviewer(name,i+1),maxMoney:5}))});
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
    assert.equal(table.b.money+table.c.money,6);
    assert.equal(Object.values(table).reduce((s,r)=>s+r.money,0),report.usage.money);
  }
});
