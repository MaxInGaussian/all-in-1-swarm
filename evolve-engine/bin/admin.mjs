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

if (command === "install" || command === "migrate") {
  const state=path.join(base,"state");
  const stat=file=>fs.lstatSync(file,{throwIfNoEntry:false});
  if(stat(state)?.isSymbolicLink()) throw Error("Unsafe state path");
  fs.mkdirSync(state,{recursive:true,mode:0o700});
  const roots=[...new Set([base,legacyHome,...[process.env.XDG_DATA_HOME,process.env.LOCALAPPDATA]
    .filter(Boolean).map(p=>path.resolve(p,"all-in-1-swarm"))])];
  for(const [old,name] of [["evolve","evolve"],["feishu-bridge","feishu"]]) {
    const dest=path.join(state,name);
    if(stat(dest) && !stat(dest).isDirectory()) throw Error("Unsafe migration destination");
    fs.mkdirSync(dest,{recursive:true,mode:0o700});
    for(const root of roots) {
      const src=path.join(root,old);
      if(!stat(src)?.isDirectory()) continue;
      for(const entry of fs.readdirSync(src)) {
        if(name==="feishu" && ["bin","lib","test"].includes(entry)) continue;
        if(entry==="__pycache__" || entry.startsWith("hdw-blindtest-qingshen-v2")) continue;
        const original=path.join(src,entry), target=path.join(dest,entry);
        if(stat(original).isSymbolicLink() || stat(target)) continue;
        const tmp=fs.mkdtempSync(path.join(state,".migration-"));
        fs.cpSync(original,path.join(tmp,"data"),{recursive:true,verbatimSymlinks:true});
        // Publish the workspace pointer and run data together. Issued
        // workspaceSeed paths remain valid without rewriting signed state.
        if(name==="evolve" && /^[a-f0-9]{64}$/.test(entry) && stat(original).isDirectory() &&
            stat(src+".workspaces")?.isDirectory())
          fs.writeFileSync(path.join(tmp,"data",".workspace-root"),fs.realpathSync(src+".workspaces"),{flag:"wx",mode:0o600});
        fs.renameSync(path.join(tmp,"data"),target);
        fs.rmdirSync(tmp);
      }
    }
  }
  if(command==="install") deploy({home,base,source:path.resolve(flag)});
} else if (command === "version") console.log("all-in-1-swarm · engine schema 3 · Node "+process.version);
else if (command === "doctor") {
  console.log("Node",process.version,"\nState",path.join(base,"state"));
  diagnose(home);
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
