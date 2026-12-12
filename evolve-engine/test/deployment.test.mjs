import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {uninstall} from "../bin/deployment.mjs";
import {temp} from "./fixtures.mjs";

for(const windows of [false,true]) {
  test("uninstall checks all parents before moving "+(windows?"Windows junction layout":"Bash layout"),t=>{
    const home=temp(t), config=path.join(home,".gemini","config");
    const external=path.join(home,"external");
    const admin=path.join(config,"evolve-engine","bin","admin.mjs");
    const launcher=path.join(home,".local","bin","all-in-1-swarm"+(windows?".cmd":""));
    for(const file of [admin,launcher,path.join(config,"plugins","codex-bridge","marker"),
        path.join(external,"coding-bridge","token"),path.join(external,"all-in-1-swarm","SKILL.md"),
        path.join(home,".config","coding-bridge.env"),path.join(home,"data","state","marker")]) {
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file,"preserved");
    }
    fs.mkdirSync(path.join(config,"skills"));
    for(const file of ["admin.mjs","deployment.mjs"])
      fs.copyFileSync(new URL("../bin/"+file,import.meta.url),path.join(path.dirname(admin),file));
    const run=()=>{
      if(windows!==(process.platform==="win32")) return uninstall(home,windows);
      const result=spawnSync(process.execPath,[admin,"uninstall","--keep-state"],{
        env:{...process.env,HOME:home,USERPROFILE:home,ALL_IN_1_SWARM_DIR:path.join(home,"data")},encoding:"utf8"});
      if(result.status!==0) throw Error(result.stderr);
    };
    for(const parent of [path.join(config,"plugins"),path.join(config,"skills"),path.dirname(launcher)]) {
      fs.renameSync(parent,parent+".safe");
      fs.symlinkSync(external,parent,windows?"junction":"dir");
      assert.throws(run,/Unsafe install directory/);
      fs.unlinkSync(parent);
      fs.renameSync(parent+".safe",parent);
      for(const file of [launcher,path.join(config,"plugins","codex-bridge","marker"),
          path.join(external,"coding-bridge","token"),path.join(external,"all-in-1-swarm","SKILL.md")])
        assert.equal(fs.readFileSync(file,"utf8"),"preserved");
    }
    fs.symlinkSync(path.join(external,"all-in-1-swarm"),path.join(config,"skills","all-in-1-swarm"),windows?"junction":"dir");
    run();
    assert.ok(!fs.existsSync(launcher));
    assert.ok(!fs.existsSync(admin));
    for(const file of [path.join(home,".config","coding-bridge.env"),path.join(home,"data","state","marker"),
        path.join(external,"all-in-1-swarm","SKILL.md")]) assert.equal(fs.readFileSync(file,"utf8"),"preserved");
  });
}
