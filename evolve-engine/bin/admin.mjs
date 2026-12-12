import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { deploy,diagnose } from "./deployment.mjs";
import { fileURLToPath } from "node:url";

const [command,flag] = process.argv.slice(2);
const home = os.homedir();
const legacyHome=path.join(home,".local","share","all-in-1-swarm");
const base=path.resolve(process.env.ALL_IN_1_SWARM_DIR || (process.env.XDG_DATA_HOME ?
  path.join(process.env.XDG_DATA_HOME,"all-in-1-swarm") : legacyHome));
const config = path.join(home,".gemini","config");
const bin = path.join(home,".local","bin");
const windows = process.platform === "win32";
const tools = ["codex-bridge","coding-bridge","all-in-1-swarm-evolve","all-in-1-swarm-feishu","all-in-1-swarm"];
const installed = fs.existsSync(config) &&
  path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../..") === fs.realpathSync(config);

const state=path.join(base,"state");
const stat=file=>fs.lstatSync(file,{throwIfNoEntry:false});
const project=name=>/^[a-f0-9]{64}$/.test(name);
const excluded=name=>name==="__pycache__" || name.startsWith("hdw-blindtest-qingshen-v2");
function prepareMigration(changes,scratch) {
  const reserved=new Set();
  function directory(dir) {
    if(!stat(dir)) fs.mkdirSync(dir,{mode:0o700});
    if(!stat(dir).isDirectory()) throw Error("Unsafe migration destination "+dir);
  }
  if(!stat(base)) fs.mkdirSync(base,{recursive:true,mode:0o700});
  directory(base);
  directory(state);
  function add(original,target,workspace) {
    if(stat(original)?.isSymbolicLink()) return;
    if(stat(target) || reserved.has(target)) {
      console.warn("Migration collision. Kept",target,"and preserved",original);
      return;
    }
    reserved.add(target);
    const data=path.join(scratch(path.dirname(target)),"data");
    fs.cpSync(original,data,{recursive:true,verbatimSymlinks:true});
    if(workspace && stat(workspace)?.isDirectory() && stat(data).isDirectory()) {
      fs.writeFileSync(path.join(data,".workspace-root"),fs.realpathSync(workspace),{flag:"wx",mode:0o600});
    }
    changes.push([data,target,true]);
  }
  const roots=new Set([base,legacyHome,...[process.env.XDG_DATA_HOME,process.env.LOCALAPPDATA]
    .filter(Boolean).map(p=>path.resolve(p,"all-in-1-swarm"))]);
  for(const [old,name] of [["evolve","evolve"],["feishu-bridge","feishu"]]) {
    const dest=path.join(state,name);
    directory(dest);
    for(const root of roots) {
      const src=path.join(root,old);
      if(!stat(src)?.isDirectory()) continue;
      for(const item of fs.readdirSync(src)) {
        if(excluded(item) || name==="feishu" && ["bin","lib","test"].includes(item)) continue;
        const original=path.join(src,item), target=path.join(dest,item);
        if(name==="evolve" && project(item) && stat(original)?.isDirectory()) {
          directory(target);
          for(const run of fs.readdirSync(original)) {
            if(excluded(run) || run===".workspace-root") continue;
            add(path.join(original,run),path.join(target,run),path.join(src+".workspaces",item,run));
          }
        } else add(original,target);
      }
    }
  }
}

if(command==="install" || command==="install-source") {
  deploy({home,base,source:path.resolve(flag),publishSource:command==="install-source",prepare:prepareMigration});
} else if(command==="migrate") {
  const changes=[],temps=[];
  try {
    prepareMigration(changes,parent=>{
      const dir=fs.mkdtempSync(path.join(parent,".migration-"));
      temps.push(dir);
      return dir;
    });
    for(const [src,target] of changes) {
      if(stat(target)) throw Error("Concurrent migration at "+target);
      fs.renameSync(src,target);
    }
  } finally { for(const dir of temps) fs.rmSync(dir,{recursive:true,force:true}); }
} else if (command === "version") console.log("all-in-1-swarm · engine schema 3 · Node "+process.version);
else if (command === "doctor") {
  console.log("Node",process.version,"\nState",path.join(base,"state"));
  diagnose(home);
  const runs=path.join(state,"evolve");
  if(stat(runs)?.isDirectory()) for(const id of fs.readdirSync(runs).filter(project)) {
    const dir=path.join(runs,id);
    if(!stat(dir)?.isDirectory()) continue;
    for(const run of fs.readdirSync(dir)) {
      if(excluded(run) || !stat(path.join(dir,run))?.isDirectory()) continue;
      const file=path.join(dir,run,"state.json");
      if(!stat(file)?.isFile()) continue;
      const snapshot=JSON.parse(fs.readFileSync(file,"utf8"));
      if(snapshot.version===3 && !snapshot.authentication)
        console.warn(run,"is inspect-only. Preserve the unsigned v3 snapshot and start a new run.");
    }
  }
} else if (command === "refresh-binaries" && installed) {
  deploy({home,base,refresh:true});
} else if (command === "uninstall" && flag === "--keep-state" && installed) {
  // Quarantine installed files for rollback, including local modifications.
  const suffix = ".uninstalled-"+Date.now();
  for (const target of [...tools.map(t=>path.join(bin,t+(windows?".cmd":""))),
    ...["plugins/coding-bridge","plugins/codex-bridge","skills/all-in-1-swarm","skills/all-in-1-swarm-evolve",
      "skills/all-in-1-swarm-optimize","feishu-bridge","evolve-engine"].map(t=>path.join(config,t))]) {
    if (fs.lstatSync(target,{throwIfNoEntry:false})) fs.renameSync(target,target+suffix);
  }
} else {
  console.log("all-in-1-swarm doctor | version | refresh-binaries | uninstall --keep-state");
  if(!["--help","-h","help",undefined].includes(command)) process.exitCode=2;
}
