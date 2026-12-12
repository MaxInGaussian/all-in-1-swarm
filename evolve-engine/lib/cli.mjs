import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EngineError, canonical, isHash, isRecord, parseJSON, requireThat } from "./canonical.mjs";
import { checkLedger } from "./accounting.mjs";
import { example, initSchema } from "./init-spec.mjs";
import { formatCoordValue } from "./logger.mjs";
import { ambiguity,combinedId } from "./contract.mjs";
import {
  apply, closeRound, compatibility, planInit, exportReport, init, openRun, requestResearch, resume, retryEval, runLog, verificationStep,
  selectBatch, selectTicket, status, stop, submit, verifyEval, vote,
} from "./machine.mjs";
import { materialize, outsideRepo } from "./snapshot.mjs";

const transitions = new Map(Object.entries({
  select: selectTicket, "select-batch": selectBatch, "request-research": requestResearch,
  submit, "retry-eval": retryEval, "verify-eval": verifyEval, vote, "close-round": closeRound, resume, stop, apply,
  "record-research": (store, input) => {
    requireThat(Object.hasOwn(input, "card"), "MISSING_RESEARCH_CARD");
    return submit(store, input);
  },
}));
const commands = new Set(["doctor","schema","example","plan","explain","audit","compare","init", "status", "log", ...transitions.keys(), "report", "materialize", "ambiguity"]);
const options = new Map([["--mode","mode"],["--ticket","ticket"],["--artifacts","artifacts"],["--repo", "repo"], ["--run", "run"], ["--state-dir", "stateDir"], ["--input", "input"], ["--tail", "tail"]]);

const help = `Usage: all-in-1-swarm-evolve <command> [options]

Commands
  doctor           Check local runtime and repository
  schema init      Print the init request schema
  example --mode optimize   Print a v3 policy template
  plan --input FILE         Validate a frozen contract without executing evaluators
  status --compact|--brief  Print a one-line summary
  explain C2|TICKET_ID      Explain a candidate by label or full ticket ID
  audit                     Verify receipts, reservations, bundles and private manifest
  compare --artifacts A,B   Compare normalized scores
  init             Freeze the baseline and evaluate it
  status           Show phase, budgets and outstanding evidence
  log              Show GEPA-style per-step score and Pareto trajectory log
  select           Select the next ticket and seed its workspace (pass parallel:true for concurrent slots)
  select-batch     Select multiple parallel tickets (up to profile.slots) for heterogeneous proposers
  request-research Attach an on-demand native @web-researcher dispatch to any selected ticket
  record-research  Record a signed research card for a selected ticket
  submit           Import a proposal and run public evaluation
  retry-eval       Retry a current-round v2/v3 INCOMPLETE EVALUATOR_* or fenced PID_TRACKING_* failure
                   before bundling, up to profile.maxEvalRetries, with funding
  verify-eval      Replay evaluation for a verifier seat
  vote             Record a signed verifier verdict
  close-round      Close the round and finalize a release if due
  resume           Refresh readiness and resume a run
  stop             Pause a run
  apply            Apply a release-ready bundle to the repository
  report           Show lineage, evidence and release state
  materialize      Export a frozen snapshot to a new directory
  ambiguity        Score interview answers and show the next question

Options
  --repo PATH       Repository directory (defaults to the working directory)
  --state-dir PATH  State root outside the repository
  --run ID          Select or name a run
  --input FILE      Read a JSON file. Use - for stdin. Input commands also accept piped JSON.
  --tail N          Show only the last N events for the log command
  --json            Emit one JSON result or error on stdout
  --help, -h        Show this help

Mutations require a JSON object with a unique requestId. Reuse it to retry the same request.
ambiguity accepts an answer array or {"interview": [...]}. materialize accepts optional
artifact, bundle, or snapshot (at most one) and destination. It defaults to the baseline
in a new temporary directory. status and report take no input.

Exit codes: 0 result, 1 runtime error, 2 usage or contract, 3 state or conflict,
4 evidence or evaluation, 5 resource limit.`;

function argumentsFor(argv) {
  const flags = { repo: process.cwd() };
  const seen = new Set();
  let command;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--compact" || arg==="--brief") {
      requireThat(!flags.compact,"USAGE","Use only one of --brief or --compact");
      flags.compact = true;
    }
    else if (command==="explain" && (isHash(arg) || /^C(?:0|[1-9][0-9]*)$/i.test(arg)) && !seen.has("ticket")) {
      seen.add("ticket");
      flags.ticket=arg;
    }
    else if (command === "schema" && arg === "init") flags.schema = arg;
    else if (arg === "--json" || arg === "--help" || arg === "-h") {
      flags[arg === "--json" ? "json" : "help"] = true;
    } else if (arg.startsWith("--")) {
      const [key] = arg.split("=", 1);
      const field = options.get(key);
      requireThat(field && !seen.has(field), "USAGE", `Unknown or repeated option ${key}`);
      seen.add(field);
      const value = arg === key ? argv[++i] : arg.slice(key.length + 1);
      requireThat(value && !value.startsWith("--"), "USAGE", `Missing value for ${key}`);
      flags[field] = value;
    } else {
      requireThat(!command && commands.has(arg), "USAGE", `Unexpected argument ${arg}`);
      command = arg;
    }
  }
  if(!flags.help) {
    if(["schema","example","ambiguity"].includes(command)) {
      for(const [option,field] of options) if(["run","repo","stateDir"].includes(field) && seen.has(field))
        throw new EngineError("USAGE",option+" is not supported by "+command);
    }
    const allowed={
      mode:["example","plan","init"], tail:["log"], ticket:["explain"],
      artifacts:["compare"], compact:["status"], input:["plan","init","ambiguity","materialize",...transitions.keys()],
    };
    for(const [field,commands] of Object.entries(allowed)) {
      if(flags[field]===undefined || commands.includes(command)) continue;
      const option=field==="compact" ? "--compact/--brief" : "--"+field;
      throw new EngineError("USAGE",option+" is not supported by "+command);
    }
  }
  return { ...flags, command };
}

function readInput(source, stdin, optional) {
  if (source === undefined && stdin.isTTY) return optional ? {} : null;
  const bytes = fs.readFileSync(source === undefined || source === "-" ? stdin.fd : source);
  if (bytes.length === 0 && source === undefined) return optional ? {} : null;
  return parseJSON(bytes);
}

function exportSnapshot(store, input) {
  const { artifact, bundle, snapshot, destination } = input;
  const selectors = Object.entries({ artifact, bundle, snapshot }).filter(([, value]) => value !== undefined);
  requireThat(Object.keys(input).every(key => ["artifact", "bundle", "snapshot", "destination"].includes(key)) &&
    selectors.length <= 1 && selectors.every(([, value]) => isHash(value)) &&
    (destination === undefined || typeof destination === "string" && destination.length), "INVALID_MATERIALIZE_INPUT");
  const config = store.config();
  const [key, value] = selectors[0] ?? [];
  const candidate = key ? Object.values(store.state().history).find(item => item[key] === value) : null;
  requireThat(!key || candidate, "SNAPSHOT_NOT_FOUND", value, 3);
  const id = candidate?.snapshot ?? config.baseline;
  const entries = store.snapshot(id);
  const stateRoot = path.dirname(path.dirname(store.directory));
  const target = outsideRepo(config.repo, destination ?? os.tmpdir());
  for (const root of [stateRoot, stateRoot + ".workspaces"]) outsideRepo(root, target);
  const root = destination === undefined ? fs.mkdtempSync(path.join(target, "swarm-export-")) : target;
  if (destination !== undefined) {
    try {
      fs.mkdirSync(root, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      throw new EngineError("MATERIALIZE_DESTINATION_EXISTS", root, 3);
    }
  }
  try {
    materialize(root, entries, digest => store.blob(digest));
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return { snapshot: id, destination: root, files: entries.length };
}

function execute(flags, stdin) {
  const { command, input: source } = flags;
  if (command === "doctor") {
    let inspection={};
    try { inspection=compatibility(openRun(flags).state()); }
    catch(error) {
      if(flags.run || !["RUN_NOT_FOUND","AMBIGUOUS_RUN"].includes(error.code)) throw error;
      if(error.code==="AMBIGUOUS_RUN") inspection.warning="Use doctor --run ID to check snapshot compatibility.";
    }
    return {...inspection,node:process.versions.node, supported:Number(process.versions.node.split(".")[0])>=20,
    repo:fs.realpathSync(flags.repo),schema_versions:[1,2,3]};
  }
  if (command === "schema") {
    requireThat(flags.schema === "init","USAGE","Use schema init");
    return initSchema;
  }
  if (command === "example") return example(flags.mode ?? "evolve");
  if (["audit","explain","compare"].includes(command)) {
    const store=openRun(flags), config=store.config(), state=store.state();
    if (command === "audit") {
      store.inputs(); store.verifyState(config,state); checkLedger(config,state);
      store.verifyProjection(state);
      return {verified:true,rev:state.rev,artifacts:Object.keys(state.history).length};
    }
    if (command === "explain") {
      const label=/^C(0|[1-9][0-9]*)$/i.exec(flags.ticket ?? "");
      const displayed = label && Object.values(state.history).find(x=>x.displaySeq===Number(label[1]));
      const ticket=label ? state.tickets[displayed?.ticket] ?? Object.values(state.tickets).find(t=>t.ordinal+1===Number(label[1])) :
        Object.hasOwn(state.tickets,flags.ticket) ? state.tickets[flags.ticket] : null;
      if(label?.[1]==="0") return {label:"C0",baseline:state.archive.baseline,
        events:runLog(store).events.filter(e=>!e.ticket && e.iteration===0)};
      requireThat(ticket,"TICKET_NOT_FOUND","Use a candidate label such as C2 or a ticket ID");
      const record = state.history[ticket.artifact];
      const index = record?.ticket === ticket.id ? record.displaySeq : null;
      return {label:"C"+(index ?? ticket.ordinal+1),ticket,verification:verificationStep(state,ticket),events:runLog(store).events.filter(e=>e.ticket===ticket.id)};
    }
    const pair=flags.artifacts?.split(",").map(id=>state.history[id]);
    requireThat(pair?.length===2 && pair.every(x=>x?.scalar!=null),"ARTIFACT_NOT_FOUND");
    return {coordinates:config.evaluation.coords.map(({id})=>({id,a:pair[0].vector[id],b:pair[1].vector[id],
      gain:pair[1].vector[id]-pair[0].vector[id]}))};
  }
  if (command === "status" || command === "report") {
    requireThat(source === undefined, "USAGE", `${command} takes no input`);
    const store=openRun(flags), config=store.config();
    const result=(command==="status" ? status : exportReport)(store);
    const metric=config.version>=3 ? config.release.endpoint : combinedId(config);
    return {...result,metric,bestDisplay:formatCoordValue(result.best,config.evaluation.coords.find(c=>c.id===metric))};
  }
  if (command === "log") {
    requireThat(source === undefined, "USAGE", "log takes no input");
    const tail = flags.tail !== undefined ? Number(flags.tail) : 0;
    requireThat(Number.isSafeInteger(tail) && tail >= 0, "USAGE", "Invalid --tail value");
    return runLog(openRun(flags), { tail });
  }
  const input = readInput(source, stdin, command === "materialize");
  if (command === "ambiguity") return ambiguity(Array.isArray(input) ? input : input?.interview);
  requireThat(isRecord(input), "INPUT_REQUIRED", `${command} requires a JSON object`);
  if (command === "init" || command === "plan") {
    requireThat(flags.mode===undefined || flags.mode===input.config?.mode,"USAGE",
      "--mode must match the input contract. Generate a new example to change modes.");
    if(command==="init") return init(flags,input);
    const {config}=planInit(flags,input);
    return {valid:true,version:config.version,mode:config.mode,baseline:config.baseline,limits:config.limits};
  }
  const store = openRun(flags);
  return (command === "materialize" ? exportSnapshot : transitions.get(command))(store, input);
}

function verificationDetail(step) {
  if(!step) return null;
  if(step.action==="wait") return "Replay in progress · check status";
  if(step.action==="resume") {
    if(step.reason==="run-stopped") return "Run stopped · run resume with fresh preflight";
    const reason={"verifier-panel":"Verifier panel unavailable","replay-failed":"Replay failed",
      "verifier-exhausted":"Verifier retries exhausted"}[step.reason];
    return reason+" · restore reviewer readiness and run resume with fresh preflight";
  }
  return "Seat "+step.seat+(step.action==="vote" ? " · replay passed · run vote" : " · replay needed · run verify-eval");
}

function ticketDetail(ticket,verification=ticket.verification) {
  const step={
    SELECTED:"Awaiting proposal · submit the worker result",
    CRITIQUING:"Awaiting critique · submit the critic result",
    EVALUATING:"Evaluation in progress · check status",
    VERIFYING:verificationDetail(verification),
    REPAIRABLE:"Repair available · run select",
  }[ticket.status];
  return step ?? ticket.reason ?? ticket.admissionRoute;
}

function human(result) {
  if (typeof result?.progressText === "string" && Array.isArray(result?.events)) {
    return result.progressText || "(no log events yet)";
  }
  return Object.entries(result).map(([key, field]) =>
    `${key}: ${typeof field === "object" && field !== null ? JSON.stringify(field, null, 2) : field}`).join("\n");
}

export function main(argv = process.argv.slice(2), { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const flags = argumentsFor(argv);
    if (flags.help || argv.length === 0) {
      stdout.write(`${flags.json ? canonical({ help }) : help}\n`);
      return 0;
    }
    requireThat(flags.command, "USAGE", "Specify a command. See --help.");
    const result = execute(flags, stdin);
    if(flags.json || ["schema","example"].includes(flags.command)) stdout.write(canonical(result)+"\n");
    else if(flags.command==="explain") {
      const ticket=result.ticket;
      const title=ticket ? [result.label,ticket.status,ticketDetail(ticket,result.verification),
        ticket.intent,ticket.target].filter(Boolean).join(" · ") : "C0 · Frozen baseline";
      const events=result.events.slice(-6).map(e=>[e.event,e.status,e.reason,e.verifier?.verdict].filter(Boolean).join(" · "));
      stdout.write([title,ticket?.hypothesis,...events,"Use --json for complete evidence."].filter(Boolean).join("\n")+"\n");
    }
    else if(flags.command==="report" || flags.command==="status" && flags.compact) {
      const summary=[result.run,result.phase,"round "+result.round,"best "+result.metric+" "+result.bestDisplay,
        "HV "+(result.hv/1e6).toFixed(4),"calls "+result.usage.evalCalls,result.usage.money+" "+result.currency].join("  |  ");
      const details=flags.command==="report" ? [
        "Stop reason "+(result.reason ?? "—")+" · Frontier "+result.frontierCount+" · Attempts "+result.attempts,
        "Finalist "+(result.finalist?.artifact ?? "none"),
        ...result.ticketSummary.slice(-8).map(x=>"C"+(x.displaySeq ?? x.ordinal+1)+" "+x.status+" "+ticketDetail(x)),
        ...Object.entries(result.byProvider).map(([name,row])=>name+"  "+row.dispatches+" dispatches  "+row.money+" "+result.currency),
        "Use report --json for full evidence and lineage."] : [];
      const headline=flags.command==="status" && result.verification ?
        summary+"  |  "+verificationDetail(result.verification) : summary;
      stdout.write([...(result.warning ? [result.warning] : []),headline,...details].join("\n")+"\n");
    } else if(flags.command==="status" && result.verification) {
      stdout.write(human({...result,verification:verificationDetail(result.verification)})+"\n");
    } else stdout.write(human(result)+"\n");
    return 0;
  } catch (error) {
    const code = error.code ?? "INTERNAL_ERROR";
    const result = { error: { code, message: error.message, details: error.details ?? null, recovery: ({MISSING_AUDIT_EVIDENCE:"Preserve the original state and initialize a new v3 run",UNFUNDED_PATH:"Fund one complete ticket and its panel", BUSY:"Retry the same requestId", RUN_NOT_FOUND:"Check --repo and --run"})[code] ?? "Check the contract and request arguments" } };
    if (argv.includes("--json")) stdout.write(`${canonical(result)}\n`);
    else stderr.write(code+(error.message!==code ? " — "+error.message : "")+"\n"+
      result.error.recovery+(error.details ? "\n"+human(error.details) : "")+"\n");
    return error instanceof EngineError ? error.exit : 1;
  }
}
