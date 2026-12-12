import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const join=path.join;
const windows=process.platform==="win32";
const stat=file=>fs.lstatSync(file,{throwIfNoEntry:false});
const routes={
  "codex-bridge":"plugins/codex-bridge/scripts/codex-mcp-server.mjs",
  "coding-bridge":"plugins/coding-bridge/scripts/coding-mcp-server.mjs",
  "all-in-1-swarm-feishu":"feishu-bridge/bin/all-in-1-swarm-feishu.mjs",
  "all-in-1-swarm-evolve":"evolve-engine/bin/all-in-1-swarm-evolve.mjs",
  "all-in-1-swarm":"evolve-engine/bin/admin.mjs",
};
const pins={CODEX_BIN:"codex",CLAUDE_BIN:"claude",GROK_BIN:"grok",CURSOR_BIN:"cursor-agent",DEVIN_BIN:"devin",
  FEISHU_DEFAULT_AGY_BIN:"agy",FEISHU_DEFAULT_LARK_BIN:"lark-cli"};
function resolveTool(name) {
  const result=spawnSync(windows?"where":"which",[name],{encoding:"utf8"});
  return result.status===0 ? result.stdout.split(/\r?\n/)[0] : "";
}

function shim(name,entry,env) {
  const cli=name.endsWith("-bridge") ? " --cli" : "";
  const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
  const batch=value=>value.replaceAll("%","%%");
  if(windows) return ["@echo off","setlocal DisableDelayedExpansion",
    ...Object.entries(env).map(([key,value])=>(key==="ALL_IN_1_SWARM_DIR"?"":"if not defined "+key+" ")+'set "'+key+'='+batch(value)+'"'),
    '"'+batch(process.execPath)+'" "'+batch(entry)+'"'+cli+" %*","exit /b %ERRORLEVEL%",""].join("\r\n");
  return ["#!/usr/bin/env bash","set -eu",
    ...Object.entries(env).map(([key,value])=>(key==="ALL_IN_1_SWARM_DIR"?"":"[[ -n \"\${"+key+":-}\" ]] || ")+"export "+key+"="+quote(value)),
    "exec "+quote(process.execPath)+" "+quote(entry)+cli+' "$@"',""].join("\n");
}

function check(command,args) {
  const result=spawnSync(command,args,{stdio:"inherit",shell:windows && /\.cmd$/i.test(command)});
  if(result.status!==0) throw Error("Validation failed for "+args.at(-1));
}

// Stage on the destination volumes. A manual symlink is renamed as a
// directory entry. No writer ever opens its target for modification.
export function deploy({home,base,source,refresh=false}) {
  const config=join(home,".gemini","config"), bin=join(home,".local","bin");
  for(const dir of [config,bin,join(config,"plugins"),join(config,"skills")]) {
    fs.mkdirSync(dir,{recursive:true});
    if(!stat(dir).isDirectory()) throw Error("Unsafe install directory "+dir);
  }
  const stage=fs.mkdtempSync(join(config,".stage-")), scripts=fs.mkdtempSync(join(bin,".stage-"));
  const suffix=".previous-"+randomUUID(), changes=[], done=[];
  const tools=Object.fromEntries(Object.entries(pins).map(([key,name])=>[key,
    (!refresh && process.env[key]) || resolveTool(name) || (key==="CURSOR_BIN" && resolveTool("agent")) || ""]));
  try {
    if(!refresh) {
      for(const name of ["plugins/codex-bridge","plugins/coding-bridge","evolve-engine","feishu-bridge"]) {
        const dest=join(stage,name);
        for(const dir of ["bin","lib","scripts","skills"]) {
          const src=join(source,name,dir);
          if(stat(src)?.isDirectory()) fs.cpSync(src,join(dest,dir),{recursive:true});
        }
        if(name.startsWith("plugins/")) {
          for(const item of fs.readdirSync(join(source,name))) {
            if(!stat(join(dest,item))) fs.cpSync(join(source,name,item),join(dest,item),{recursive:true});
          }
        }
        if(name==="feishu-bridge") for(const file of ["setup_feishu.sh","feishu-bridge.env.example"])
          fs.copyFileSync(join(source,file),join(dest,file));
        changes.push([dest,join(config,name)]);
      }
      for(const name of ["all-in-1-swarm","all-in-1-swarm-evolve","all-in-1-swarm-optimize"]) {
        const src=join(source,"skills",name), dest=join(stage,name);
        fs.accessSync(join(src,"SKILL.md"));
        fs.symlinkSync(src,dest,windows?"junction":"dir");
        changes.push([dest,join(config,"skills",name)]);
      }
    }
    const envs={"all-in-1-swarm":{ALL_IN_1_SWARM_DIR:base},"all-in-1-swarm-evolve":{ALL_IN_1_SWARM_DIR:base},
      "all-in-1-swarm-feishu":{ALL_IN_1_SWARM_DIR:base,FEISHU_BRIDGE_ENV:join(home,".config","feishu-bridge.env"),
        FEISHU_DEFAULT_AGY_BIN:tools.FEISHU_DEFAULT_AGY_BIN||"agy",FEISHU_DEFAULT_LARK_BIN:tools.FEISHU_DEFAULT_LARK_BIN||"lark-cli"}};
    for(const [name,key] of [["codex-bridge","codex"],["coding-bridge","models"]]) {
      const rel=join("plugins",name,"mcp_config.json");
      const input=join(refresh?config:stage,rel);
      if(!stat(input)?.isFile()) throw Error("Unsafe plugin configuration "+input);
      const data=JSON.parse(fs.readFileSync(input));
      const server=data.mcpServers[key];
      server.command=process.execPath;
      const env=envs[name]={};
      if(key==="models") env.CODING_BRIDGE_ENV=join(home,".config","coding-bridge.env");
      server.env??={};
      for(const k of key==="codex"?["CODEX_BIN"]:["CLAUDE_BIN","GROK_BIN","CURSOR_BIN","DEVIN_BIN"]) {
        delete server.env[k];
        if(tools[k]) env[k]=tools[k];
      }
      Object.assign(server.env,env);
      const output=join(stage,rel);
      fs.mkdirSync(path.dirname(output),{recursive:true});
      fs.writeFileSync(output,JSON.stringify(data,null,2)+"\n");
      if(refresh) changes.push([output,join(config,rel)]);
      else if(tools.FEISHU_DEFAULT_AGY_BIN) check(tools.FEISHU_DEFAULT_AGY_BIN,["plugin","validate","--strict",path.dirname(output)]);
    }
    for(const [name,rel] of Object.entries(routes)) {
      const entry=join(refresh?config:stage,rel);
      if(!stat(entry)?.isFile()) throw Error("Unsafe entrypoint "+entry);
      check(process.execPath,["--check",entry]);
      if(!refresh) fs.chmodSync(entry,0o755);
      const file=name+(windows?".cmd":""), dest=join(scripts,file);
      fs.writeFileSync(dest,shim(name,join(config,rel),envs[name]),{flag:"wx",mode:0o755});
      if(!windows) check("bash",["-n",dest]);
      changes.push([dest,join(bin,file)]);
    }
    for(const name of Object.keys(routes))
      check(process.execPath,[join(refresh?config:stage,routes[name]),"--help"]);
    for(const [src,target] of changes) {
      const backup=stat(target)?target+suffix:null;
      if(backup) fs.renameSync(target,backup);
      done.push({src,target,backup});
      fs.renameSync(src,target);
    }
  } catch(error) {
    for(const {src,target,backup} of done.reverse()) {
      if(stat(target)) fs.renameSync(target,src);
      if(backup) fs.renameSync(backup,target);
    }
    throw error;
  } finally {
    for(const dir of [stage,scripts]) fs.rmSync(dir,{recursive:true,force:true});
  }
}

export function diagnose(home) {
  const config=join(home,".gemini","config");
  for(const [name,rel] of Object.entries(routes)) {
    const file=join(home,".local","bin",name+(windows?".cmd":""));
    try {
      const entry=join(config,rel);
      fs.accessSync(file,windows?fs.constants.R_OK:fs.constants.X_OK);
      const content=fs.readFileSync(file,"utf8");
      if(!content.includes(entry) || !content.includes(process.execPath)) throw Error("stale shim");
      check(process.execPath,["--check",entry]);
      if(!windows) check("bash",["-n",file]);
      if(name.endsWith("-bridge")) {
        const data=JSON.parse(fs.readFileSync(join(config,"plugins",name,"mcp_config.json")));
        const server=data.mcpServers[name==="codex-bridge"?"codex":"models"];
        if(server.command!==process.execPath) throw Error("stale Node command");
        for(const [key,value] of Object.entries(server.env??{})) if(key.endsWith("_BIN")) {
          if(!content.includes(value)) throw Error("stale "+key);
          fs.accessSync(value,fs.constants.X_OK);
        }
      }
      console.log(name,"ok");
    } catch(error) {console.error(name,error.message);process.exitCode=1;}
  }
}
