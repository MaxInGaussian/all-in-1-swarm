import test from "node:test";
import assert from "node:assert/strict";
import { parseEvolveCommand } from "../lib/commands.mjs";
import { redactSecrets } from "../lib/activity.mjs";
import { mergeAgyHeadlessSettings } from "../lib/setup-helpers.mjs";
import { StateStore } from "../lib/state.mjs";
import { engineHash,readEvolveRunPublic } from "../lib/evolve-watcher.mjs";
import { fixture,temp } from "../../evolve-engine/test/fixtures.mjs";
import { evolutionDetail, groupSnapshot } from "../lib/cards.mjs";
import { writeFileSync } from "node:fs";

test("short aliases and long commands never turn a log request into a goal",()=>{
  for(const cmd of ["evolve","optimize","all-in-1-swarm:evolve","all-in-1-swarm:optimize","all-in-1-swarm-evolve","all-in-1-swarm-optimize"]) {
    for(const sub of ["status","log","report","why","budget","stop","resume","apply"]) {
      const result=parseEvolveCommand("/"+cmd+" "+sub+" --run R"+(sub==="log"?" --tail 5":""));
      assert.equal(result.subcommand,sub);
      assert.equal(result.runId,"R");
      if(sub==="log") assert.equal(result.tail,5);
    }
  }
  assert.ok(parseEvolveCommand("/evolve log --tail -1").error);
  assert.equal(parseEvolveCommand("/optimize apply caching").subcommand,"start");
  assert.doesNotMatch(redactSecrets('tool --token fakeABC --api-key "two words"'),/fakeABC|two words/);
  assert.deepEqual(mergeAgyHeadlessSettings({}),{});
});

test("projection is bound to repo, contract, revision and public state hash",t=>{
  const f=fixture(t,{version:3});
  f.select();
  const read=()=>readEvolveRunPublic(f.options.stateDir,f.repo,"fixture");
  const result=read();
  assert.ok(result.ok,result.integrityError);
  const snap=result.snapshot;
  assert.equal(snap.runKey,engineHash("run",[f.repo,"fixture"]));
  assert.equal(snap.best.artifact,snap.projection.incumbent);
  assert.match(evolutionDetail(snap,"budget"),/reserved/);
  assert.match(evolutionDetail(snap,"log",1),/ticket_selected/);
  writeFileSync(f.store.file("projection.json"),"{}");
  assert.equal(read().ok,false);
});

test("same ID in different repositories keeps separate owners and watermarks",t=>{
  const state=new StateStore(temp(t));
  const a=temp(t), b=temp(t);
  state.commitEvolveReservationAtomic("one","common",{repo:a});
  state.updateEvolveWatermark("one","common",{lastRev:21});
  state.commitEvolveReservationAtomic("two","common",{repo:b});
  state.updateEvolveWatermark("two","common",{lastRev:3});
  assert.equal(state.getEvolveRun("common",a).ownerScopeKey,"one");
  assert.equal(state.getEvolveRun("common",b).ownerScopeKey,"two");
  assert.equal(state.getEvolveMinRev("one","common"),21);
  assert.equal(state.getEvolveMinRev("two","common"),3);
});

test("group scores hide paths and free text until an explicit path preview",()=>{
  const t={hypothesis:"secret",units:["secret"],proposer:"secret"};
  const snap={mode:"evolve",goal:"secret",repoLabel:"secret",activeTicket:t,activeTickets:[t],
    rounds:[{topAdmitted:t,ticketDetails:[t],vetoReasons:["secret"]}],
    finalist:{...t,files:[{path:"secret/file"}]}};
  assert.doesNotMatch(JSON.stringify(groupSnapshot(snap)),/secret/);
  assert.equal(groupSnapshot(snap,true).finalist.files[0].path,"secret/file");
  assert.equal(snap.finalist.hypothesis,"secret");
});
