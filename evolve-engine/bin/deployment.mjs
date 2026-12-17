import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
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

function realDirectory(dir,create=false) {
  if(create && !stat(dir)) fs.mkdirSync(dir,{mode:0o700});
  if(!stat(dir)?.isDirectory()) throw Error("Unsafe install directory "+dir);
}

function validateParents(root,file,{allowMissing=false}={}) {
  realDirectory(root);
  let dir=root;
  for(const segment of path.relative(root,path.dirname(file)).split(path.sep).filter(Boolean)) {
    if(segment==="..") throw Error("Unsafe target "+file);
    dir=join(dir,segment);
    if(allowMissing && !stat(dir)) return;
    realDirectory(dir);
  }
}

function isScannedConfigTarget(config, target) {
  return target.startsWith(join(config, "plugins") + path.sep) ||
    target.startsWith(join(config, "skills") + path.sep);
}

function makeBackupTarget(config, target, bucket, suffix) {
  if (!isScannedConfigTarget(config, target)) return target + suffix;
  const rel = path.relative(config, target);
  const dest = join(config, ".backups", bucket, rel);
  let dir = config;
  for (const segment of path.relative(config, path.dirname(dest)).split(path.sep).filter(Boolean)) {
    if (segment === "..") throw Error("Unsafe backup target " + dest);
    dir = join(dir, segment);
    realDirectory(dir, true);
  }
  return dest;
}

function relocateLegacyScannedBackups(config, bucket) {
  const managed = [
    ["plugins", /^(?:codex-bridge|coding-bridge)\.(?:previous|uninstalled)-/],
    ["skills", /^all-in-1-swarm(?:-evolve|-optimize)?\.(?:previous|uninstalled)-/],
  ];
  for (const [sub, pattern] of managed) {
    const parent = join(config, sub);
    if (!stat(parent)?.isDirectory()) continue;
    for (const entry of fs.readdirSync(parent)) {
      if (!pattern.test(entry)) continue;
      const src = join(parent, entry);
      const dest = makeBackupTarget(config, join(parent, "legacy", entry), bucket, "");
      if (!stat(dest)) {
        try { fs.renameSync(src, dest); } catch {}
      }
    }
  }
}

// Installed skills may themselves be links. Only move their directory
// entries, and never traverse a linked parent (including NTFS junctions).
export function uninstall(home,windowsLayout=windows) {
  const bin=join(home,".local","bin"), config=join(home,".gemini","config");
  const targets=[
    ...Object.keys(routes).map(name=>join(bin,name+(windowsLayout?".cmd":""))),
    ...["plugins/coding-bridge","plugins/codex-bridge","skills/all-in-1-swarm",
      "skills/all-in-1-swarm-evolve","skills/all-in-1-swarm-optimize",
      "feishu-bridge","evolve-engine"].map(name=>join(config,name)),
  ];
  for(const target of targets) validateParents(home,target,{allowMissing:true});
  const id=randomUUID();
  const suffix=".uninstalled-"+id;
  const bucket="uninstalled-"+id;
  const moved=[];
  try {
    for(const target of targets) {
      validateParents(home,target,{allowMissing:true});
      if(!stat(target)) continue;
      const backup=makeBackupTarget(config,target,bucket,suffix);
      fs.renameSync(target,backup);
      moved.push({target,backup});
    }
  } catch(error) {
    for(const {target,backup} of moved.reverse()) {
      validateParents(home,target);
      if(!stat(target)) fs.renameSync(backup,target);
    }
    throw error;
  }
}

const pluginArgument=name=>"${PLUGIN_ROOT}/scripts/"+path.basename(routes[name]);
function usablePin(value) {
  if(typeof value!=="string" || !path.isAbsolute(value)) return false;
  try {
    fs.accessSync(value,fs.constants.X_OK);
    return fs.statSync(value).isFile();
  } catch { return false; }
}

const feishuPins=["FEISHU_DEFAULT_AGY_BIN","FEISHU_DEFAULT_LARK_BIN"];

// Decode only the literal assignments generated by shim(). Never source a
// user-editable launcher to discover previously installed defaults.
function launcherPin(content,key) {
  const marker=(windows ? 'set "' : 'export ')+key+"=";
  const lines=content.split(/\r?\n/).filter(line=>line.includes(marker));
  if(lines.length!==1) throw Error("Missing or ambiguous "+key);
  const encoded=lines[0].slice(lines[0].indexOf(marker)+marker.length);
  if(windows) {
    if(!encoded.endsWith('"')) throw Error("Invalid "+key);
    return encoded.slice(0,-1).replaceAll("%%","%");
  }
  if(!encoded.startsWith("'") || !encoded.endsWith("'")) throw Error("Invalid "+key);
  return encoded.slice(1,-1).replaceAll("'\\''","'");
}

function retainFeishuPins(bin,tools) {
  const file=join(bin,"all-in-1-swarm-feishu"+(windows?".cmd":""));
  if(!stat(file)) return;
  if(!stat(file).isFile()) throw Error("Unsafe Feishu launcher "+file);
  const content=fs.readFileSync(file,"utf8");
  for(const key of feishuPins) {
    if(tools[key]) continue;
    const prior=launcherPin(content,key);
    if(prior===pins[key]) continue;
    if(!usablePin(prior)) throw Error("Broken "+key+" "+prior+". Restore the executable or add "+pins[key]+" to PATH before refresh-binaries.");
    tools[key]=prior;
  }
}

function check(command,args) {
  const result=spawnSync(command,args,{stdio:args.includes("--help")?"pipe":"inherit",timeout:15000,shell:windows && /\.cmd$/i.test(command)});
  if(result.status!==0) throw Error("Validation failed for "+args.join(" ")+" "+(result.error?.message ?? result.stderr?.toString().slice(0,500) ?? ""));
}

// Stage on the destination volumes. A manual symlink is renamed as a
// directory entry. No writer ever opens its target for modification.
export function deploy({home,base,source,refresh=false,publishSource=false,prepare}) {
  const config=join(home,".gemini","config"), bin=join(home,".local","bin");
  const live=publishSource ? join(base,"source") : source;
  if(publishSource) {
    if(path.dirname(source)!==base || !/^\.(source|swarm)-[a-zA-Z0-9]+$/.test(path.basename(source)) ||
        !stat(source)?.isDirectory() || stat(live)?.isSymbolicLink()) throw Error("Unsafe staged source");
  }
  for(const dir of [join(home,".gemini"),config,join(home,".local"),bin,join(config,"plugins"),join(config,"skills")])
    realDirectory(dir,!refresh);
  if(refresh) for(const rel of Object.values(routes)) validateParents(config,join(config,rel));
  const stage=fs.mkdtempSync(join(config,".stage-")), scripts=fs.mkdtempSync(join(bin,".stage-"));
  const id=randomUUID();
  const suffix=".previous-"+id, bucket="previous-"+id, changes=[], done=[];
  const temporary=[stage,scripts];
  const scratch=parent=>{
    const dir=fs.mkdtempSync(join(parent,".stage-"));
    temporary.push(dir);
    return dir;
  };
  const tools=Object.fromEntries(Object.entries(pins).map(([key,name])=>[key,
    (!refresh && process.env[key]) || resolveTool(name) || (key==="CURSOR_BIN" && resolveTool("agent")) || ""]));
  try {
    if(refresh) retainFeishuPins(bin,tools);
    if(publishSource) changes.push([source,live]);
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
        fs.symlinkSync(join(live,"skills",name),dest,windows?"junction":"dir");
        changes.push([dest,join(config,"skills",name)]);
      }
    }
    const envs={"all-in-1-swarm":{ALL_IN_1_SWARM_DIR:base},"all-in-1-swarm-evolve":{ALL_IN_1_SWARM_DIR:base},
      "all-in-1-swarm-feishu":{ALL_IN_1_SWARM_DIR:base,FEISHU_BRIDGE_ENV:join(home,".config","feishu-bridge.env"),
        FEISHU_DEFAULT_AGY_BIN:tools.FEISHU_DEFAULT_AGY_BIN||"agy",FEISHU_DEFAULT_LARK_BIN:tools.FEISHU_DEFAULT_LARK_BIN||"lark-cli"}};
    for(const [name,key] of [["codex-bridge","codex"],["coding-bridge","models"]]) {
      const rel=join("plugins",name,"mcp_config.json");
      const input=join(refresh?config:stage,rel);
      validateParents(refresh?config:stage,input);
      if(!stat(input)?.isFile()) throw Error("Unsafe plugin configuration "+input);
      const data=JSON.parse(fs.readFileSync(input));
      const server=data.mcpServers[key];
      server.command=process.execPath;
      if(refresh) server.args=[pluginArgument(name)];
      if(!Array.isArray(server.args) || server.args.length!==1 || server.args[0]!==pluginArgument(name))
        throw Error("Invalid MCP entrypoint for "+name);
      const env=envs[name]={};
      if(key==="models") env.CODING_BRIDGE_ENV=join(home,".config","coding-bridge.env");
      server.env??={};
      for(const k of key==="codex"?["CODEX_BIN"]:["CLAUDE_BIN","GROK_BIN","CURSOR_BIN","DEVIN_BIN"]) {
        const pin=tools[k] || (refresh && usablePin(server.env[k]) ? server.env[k] : "");
        delete server.env[k];
        if(pin) env[k]=pin;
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
      validateParents(refresh?config:stage,entry);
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
    if(!refresh) {
      const credentials=join(home,".config");
      realDirectory(credentials,true);
      for(const name of ["coding-bridge.env","feishu-bridge.env"]) {
        const target=join(credentials,name);
        if(stat(target)) {
          if(!stat(target).isFile()) throw Error("Unsafe credential path "+target);
          continue;
        }
        const file=join(scratch(credentials),name);
        fs.copyFileSync(join(source,name+".example"),file,fs.constants.COPYFILE_EXCL);
        fs.chmodSync(file,0o600);
        changes.push([file,target,true]);
      }
      prepare?.(changes,scratch);
    }
    for(const [src,target,createOnly] of changes) {
      if(target.startsWith(config+path.sep)) validateParents(config,target);
      if(createOnly && stat(target)) throw Error("Concurrent installation at "+target);
      const backup=stat(target)?makeBackupTarget(config,target,bucket,suffix):null;
      if(backup) fs.renameSync(target,backup);
      done.push({src,target,backup});
      fs.renameSync(src,target);
    }
    relocateLegacyScannedBackups(config,bucket);
  } catch(error) {
    for(const {src,target,backup} of done.reverse()) {
      if(stat(target)) fs.renameSync(target,src);
      if(backup) fs.renameSync(backup,target);
    }
    throw error;
  } finally {
    for(const dir of temporary.reverse()) fs.rmSync(dir,{recursive:true,force:true});
  }
}

function verifyPin(key,value) {
  if(!path.isAbsolute(value)) throw Error("Invalid "+key+" path");
  fs.accessSync(value,fs.constants.X_OK);
  if(!fs.statSync(value).isFile()) throw Error("Invalid executable "+value);
  const current=pins[key] && resolveTool(pins[key]);
  if(current && fs.realpathSync(current)!==fs.realpathSync(value)) throw Error("stale "+key+" "+value);
}

export async function diagnose(home) {
  const config=join(home,".gemini","config");
  for(const [name,rel] of Object.entries(routes)) {
    const file=join(home,".local","bin",name+(windows?".cmd":""));
    try {
      const entry=join(config,rel);
      validateParents(home,entry);
      validateParents(home,file);
      if(!stat(file)?.isFile() || !stat(entry)?.isFile()) throw Error("Missing launcher or entrypoint");
      fs.accessSync(file,windows?fs.constants.R_OK:fs.constants.X_OK);
      const content=fs.readFileSync(file,"utf8");
      if(!content.includes(entry) || !content.includes(process.execPath)) throw Error("stale shim");
      check(process.execPath,[entry,"--help"]);
      if(!windows) check("bash",["-n",file]);
      if(name.endsWith("-bridge")) {
        const data=JSON.parse(fs.readFileSync(join(config,"plugins",name,"mcp_config.json")));
        const server=data.mcpServers[name==="codex-bridge"?"codex":"models"];
        if(server.command!==process.execPath || !usablePin(server.command)) throw Error("stale Node command");
        if(!Array.isArray(server.args) || server.args.length!==1 ||
            ![pluginArgument(name),entry].includes(server.args[0]))
          throw Error("stale MCP entrypoint for "+name);
        for(const [key,value] of Object.entries(server.env??{})) if(key.endsWith("_BIN")) {
          if(!content.includes(value)) throw Error("stale "+key);
          verifyPin(key,value);
        }
      }
      if(name==="all-in-1-swarm-feishu") {
        const defaults=Object.fromEntries(feishuPins.map(key=>[key,launcherPin(content,key)]));
        for(const [key,value] of Object.entries(defaults)) {
          if(value!==pins[key]) {
            if(!usablePin(value)) throw Error("Broken "+key+" "+value);
            verifyPin(key,value);
          }
        }
        // Also check the actual runtime selection, including .env overrides.
        const module=join(config,"feishu-bridge","lib","config.mjs");
        validateParents(home,module);
        const {loadConfig}=await import(pathToFileURL(module).href);
        const effective=loadConfig({homeDir:home,env:{...defaults,...process.env},requireAllowlist:false});
        const missing=[];
        for(const [key,value] of [[feishuPins[0],effective.agyBin],[feishuPins[1],effective.larkBin]]) {
          // An unconfigured optional bridge may keep its bare fallback names.
          if(!effective.allowedOpenIds.length && value===pins[key] && defaults[key]===value) continue;
          if(!usablePin(path.isAbsolute(value) ? value : resolveTool(value)))
            missing.push(key.replace("FEISHU_DEFAULT_","")+"="+value);
        }
        if(missing.length) throw Error("Missing Feishu executables "+missing.join(", ")+
          ". Install them on PATH or set absolute executable paths in "+effective.envFile+".");
      }
      console.log(name,"ok");
    } catch(error) {console.error(name,error.message,"Run all-in-1-swarm refresh-binaries for stale paths or reinstall for missing modules.");process.exitCode=1;}
  }
}
