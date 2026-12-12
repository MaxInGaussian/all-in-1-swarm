import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const [command,flag] = process.argv.slice(2);
const home = os.homedir();
const base = process.env.ALL_IN_1_SWARM_DIR || path.join(home,".local","share","all-in-1-swarm");
const config = path.join(home,".gemini","config");
const bin = path.join(home,".local","bin");
const windows = process.platform === "win32";
const tools = ["codex-bridge","coding-bridge","all-in-1-swarm-evolve","all-in-1-swarm-feishu","all-in-1-swarm"];
const installed = fs.existsSync(config) &&
  path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../..") === fs.realpathSync(config);

if (command === "migrate") {
  const state = path.join(base,"state");
  if (fs.lstatSync(state,{throwIfNoEntry:false})?.isSymbolicLink()) throw new Error("Unsafe state path");
  fs.mkdirSync(state,{recursive:true,mode:0o700});
  for (const [old,name] of [["evolve","evolve"],["evolve.workspaces","evolve.workspaces"],["feishu-bridge","feishu"]]) {
    const dest = path.join(state,name);
    if (fs.lstatSync(dest,{throwIfNoEntry:false})) continue;
    const legacy = path.join(base,old);
    const stage = fs.mkdtempSync(path.join(state,".migration-"));
    if (fs.lstatSync(legacy,{throwIfNoEntry:false})?.isDirectory()) {
      fs.cpSync(legacy,stage,{recursive:true,force:false,filter:file =>
        !/^(?:__pycache__|hdw-blindtest-qingshen-v2.*)$/.test(path.basename(file)) &&
        !fs.lstatSync(file).isSymbolicLink() && !(name==="feishu" && /^(?:bin|test|lib)$/.test(path.basename(file)))});
    }
    fs.renameSync(stage,dest);
  }
} else if (command === "version") console.log("all-in-1-swarm · engine schema 3 · Node "+process.version);
else if (command === "doctor") {
  console.log("Node",process.version,"\nState",path.join(base,"state"));
  for (const name of tools) console.log(name,fs.existsSync(path.join(bin,name+(windows?".cmd":"")))?"installed":"missing");
} else if (command === "refresh-binaries" && installed) {
  for (const [name,key] of [["codex-bridge","codex"],["coding-bridge","models"]]) {
    const file = path.join(config,"plugins",name,"mcp_config.json");
    const data = JSON.parse(fs.readFileSync(file));
    const server = data.mcpServers[key];
    server.command = process.execPath;
    server.env ??= {};
    for (const tool of key==="codex"?["codex"]:["claude","cursor-agent","grok","devin"]) {
      const proc=spawnSync(windows?"where":"which",[tool],{encoding:"utf8"});
      if (!proc.status && proc.stdout) server.env[tool.split("-")[0].toUpperCase()+"_BIN"]=proc.stdout.split(/\r?\n/)[0];
    }
    fs.writeFileSync(file,JSON.stringify(data,null,2)+"\n");
  }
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
  process.exitCode=2;
}
