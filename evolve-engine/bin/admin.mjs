import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { deploy,diagnose,uninstall } from "./deployment.mjs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const [command,flag] = process.argv.slice(2);
const home = os.homedir();
const legacyHome=path.join(home,".local","share","all-in-1-swarm");
const base=path.resolve(process.env.ALL_IN_1_SWARM_DIR || (process.env.XDG_DATA_HOME ?
  path.join(process.env.XDG_DATA_HOME,"all-in-1-swarm") : legacyHome));
const config = path.join(home,".gemini","config");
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

async function rolecast(action, args) {
  const { RolecastStore, parseRolecast } = await import("../lib/rolecasts.mjs");
  const { parseJSON, requireThat } = await import("../lib/canonical.mjs");
  const store = new RolecastStore(state);
  const options = { json: { type: "boolean" } };
  if (action === "allocate" || action === "edit" || action === "match") {
    options.args = options["args-file"] = { type: "string" };
  }
  if (action === "allocate" || action === "edit") {
    options.slot = { type: "string" };
    options.force = { type: "boolean" };
  }
  if (["allocate", "edit", "get", "list", "recent", "match"].includes(action)) {
    options.scope = { type: "string" };
  }
  if (action === "recent") {
    options.limit = { type: "string" };
  }
  // Keep flags embedded in a task as literal text.
  if (action === "parse") {
    if (args.at(-1) === "--json") args = ["--json", "--", ...args.slice(0, -1)];
    else if (args[0] === "--json") args = ["--json", "--", ...args.slice(1)];
    else args = ["--", ...args];
  }
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  function input(optional = false) {
    const file = values["args-file"];
    requireThat(file === undefined || values.args === undefined, "CONFLICTING_INPUTS");
    if (values.args !== undefined) return parseJSON(values.args);
    if (file !== undefined) return parseJSON(fs.readFileSync(file));
    if (!process.stdin.isTTY) {
      const raw = fs.readFileSync(0, "utf8");
      if (raw.trim()) return parseJSON(raw);
      if (optional) return {};
      requireThat(false, "MISSING_INPUT");
    }
    if (optional) return {};
    requireThat(false, "MISSING_INPUT");
  }
  function formatEntry(r) {
    const scopeTag = r.scope && r.scope !== "swarm" ? ` [${r.scope}]` : "";
    return `#${r.slot}${r.alias ? " (" + r.alias + ")" : ""}${scopeTag} · ${r.name} · ${r.summary}`;
  }
  function formatSaved(r, verb = "Saved") {
    const scope = r.scope || "swarm";
    if (scope === "evolve" || scope === "optimize") {
      return `${verb} Rolecast #${r.slot} [${scope}] · ${r.name}\n/all-in-1-swarm:${scope}:${r.slot} <goal>\n/all-in-1-swarm:${scope}:rolecast${r.slot} <goal>`;
    }
    if (scope === "all") {
      return `${verb} Rolecast #${r.slot} [all] · ${r.name}\n/all-in-1-swarm:${r.slot} <task>\n/all-in-1-swarm:evolve:${r.slot} <goal>\n/all-in-1-swarm:optimize:${r.slot} <goal>`;
    }
    return `${verb} Rolecast #${r.slot} · ${r.name}\n/all-in-1-swarm:${r.slot} <task>\n/all-in-1-swarm:rolecast${r.slot} <task>`;
  }
  const expected = action === "deallocate" || action === "get" || action === "use" || action === "edit" ? 1 : 0;
  requireThat(action === "parse" ? positionals.length > 0 : positionals.length === expected, "INVALID_ARGUMENTS");
  let result, display;
  switch (action) {
    case "next-slot":
      result = { next_slot: store.nextSlot() };
      display = result.next_slot ?? "No free slots";
      break;
    case "allocate":
      result = store.allocate(input(), values);
      display = formatSaved(result);
      break;
    case "edit":
      result = store.edit(positionals[0], input(values.slot !== undefined || values.scope !== undefined), values);
      display = formatSaved(result, "Updated");
      break;
    case "deallocate":
      result = store.deallocate(positionals[0]);
      display = `Removed Rolecast #${result.slot}`;
      break;
    case "get":
      result = store.get(positionals[0], { scope: values.scope });
      break;
    case "list": {
      result = store.list({ scope: values.scope });
      const next = store.nextSlot();
      const lines = result.map(formatEntry);
      display = lines.length
        ? `${lines.join("\n")}\n(${lines.length} occupied · next free slot: ${next ? "#" + next : "none"})`
        : "No saved Rolecasts";
      break;
    }
    case "use":
      result = store.markUsed(positionals[0]);
      display = `Marked Rolecast #${result.slot} as used`;
      break;
    case "recent": {
      const rawLimit = values.limit;
      const limit = rawLimit === undefined ? 3 : (/^[1-9]\d{0,2}$/.test(rawLimit) ? Number(rawLimit) : -1);
      result = store.recent(limit, { scope: values.scope });
      display = result.recent.map(formatEntry).join("\n") || "No saved Rolecasts";
      break;
    }
    case "parse":
      result = parseRolecast(positionals.join(" "));
      break;
    case "match": {
      result = store.findMatchingRolecast(input(), { scope: values.scope });
      break;
    }
    default:
      console.log("all-in-1-swarm rolecast next-slot | allocate [--slot N] [--force] [--scope swarm|evolve|optimize|all] | edit <slot|alias> [--slot N] [--force] [--scope ...] | deallocate <slot|alias> | get <slot|alias> [--scope ...] | use <slot|alias> | recent [--scope ...] [--limit N] | list [--scope ...] | parse <text...> | match [--scope ...]");
      console.log("Use --json for machine output. Supply allocate, edit or match with --args <json>, --args-file <path> or stdin.");
      if (!["--help", "-h", "help", undefined].includes(action)) process.exitCode = 2;
      return;
  }
  console.log(values.json ? JSON.stringify(result) : display ?? JSON.stringify(result, null, 2));
}

if (command === "rolecast") {
  try {
    await rolecast(flag, process.argv.slice(4));
  } catch (error) {
    // Do not echo rejected input or a JSON parser's source excerpt.
    const code = error.code || "ROLECAST_ERROR";
    console.error(process.argv.slice(4).includes("--json") ? JSON.stringify({ error: code }) : code);
    process.exitCode = error.exit ?? 2;
  }
} else if(command==="install" || command==="install-source") {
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
  await diagnose(home);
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
  uninstall(home);
} else {
  console.log("all-in-1-swarm doctor | version | refresh-binaries | uninstall --keep-state | rolecast");
  if(!["--help","-h","help",undefined].includes(command)) process.exitCode=2;
}
