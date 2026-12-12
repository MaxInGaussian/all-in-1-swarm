import { randomBytes } from "node:crypto";
import path from "node:path";
import { hash } from "./canonical.mjs";
import { armId, modeDefaults } from "./contract.mjs";

const object = (required, properties = {}) => ({ type: "object", required: required.split(" "), properties });
const array = items => ({ type: "array", items });
const digest = { type: "string", pattern: "^[0-9a-f]{64}$" };
const text = { type: "string", minLength: 1 };
const split = object("id cases inventoryHash groupsHash", {
  id: text, cases: array(text), inventoryHash: digest, groupsHash: digest,
});
const runner = object("argv executableHash assets boundary timeoutMs maxOutputBytes maxMemoryBytes", {
  argv: array(text), executableHash: digest, assets: array(digest), boundary: text,
});
const inputs = object("hidden groups assets newModes rubric coordinatorKey", {
  hidden: object("split", { split }), coordinatorKey: digest,
});
const config = object("goal inventory scope mode interview limits release evaluation environment", {
  version: { enum: [1,2,3] }, schema_version: { enum: [1,2,3] }, mode: { enum: ["evolve","optimize"] },
  inputs, goal: text, environment: digest, seed: digest, inventory: array(text),
  scope: array(object("id path kind media block key operations", { operations: array(text) })),
  interview: array(object("dimension item halfPoints evidence answer", {
    dimension: {enum:["G","S","E","I"]}, halfPoints:{enum:[0,1,2]}, evidence:array(text),
  })),
  limits: object("evalCalls dispatches money activeMs currency hiddenReserve", {
    hiddenReserve: object("evalCalls dispatches money activeMs"),
  }),
  release: object("endpoint minimumGain floors publicTarget hiddenPlanHash", {hiddenPlanHash:digest}),
  evaluation: object("runner verifierRunner coords aggregation reflection validation hiddenPrivateRef anchors invariants", {
    runner, verifierRunner:runner, reflection:split, validation:split, hiddenPrivateRef:digest, aggregation:digest,
    coords:array(object("id source field direction low high hardFloor", {direction:{enum:["min","max"]}})),
    invariants:array(object("id description evidenceRule")),
  }),
});
export const initSchema = {
  $schema:"https://json-schema.org/draft/2020-12/schema",
  ...object("requestId config preflight", {requestId:{...text,maxLength:200}, config, inputs,
    preflight:object("arms reviewers preflight", {preflight:digest,
      arms:array(object("id provider family model principal role transport estimateMs estimateMoney maxMs maxMoney", {state:{const:"READY"},billingPool:text,focusMetric:text})),
      reviewers:array(object("provider family model principal native transport estimateMs estimateMoney maxMs maxMoney", {state:{const:"READY"},billingPool:text})),
    }),
  }),
  allOf:[{
    if:{properties:{config:{anyOf:["schema_version","version"].map(key=>({
      required:[key],properties:{[key]:{const:3}}
    }))}}},
    then:{properties:{preflight:{properties:{arms:array({required:["state"]}),reviewers:array({required:["state"]})}}}}
  }],
  anyOf:[{required:["inputs"]},{properties:{config:{required:["inputs"]}}}],
};

// Never manufacture interview approval or working credentials for a template.
export function example(mode) {
  const {attempts,rounds,profile}=modeDefaults(mode,3);
  const groups={};
  const makeSplit=id=>{
    const cases=[id+"-case"];
    groups[id]={[cases[0]]:id+"-group"};
    return {id,cases,inventoryHash:hash("split-inventory",cases),groupsHash:hash("split-groups",groups[id])};
  };
  const hidden={split:makeSplit("hidden")};
  const runner={argv:[path.resolve("/replace/isolated-evaluator")],executableHash:"0".repeat(64),assets:[],
    boundary:"isolated:replace",timeoutMs:10000,maxOutputBytes:65536,maxMemoryBytes:null};
  const identity=family=>({state:"READY",provider:family,family,model:family+"-model",principal:family+"-principal",
    transport:"native",estimateMs:30000,maxMs:120000,estimateMoney:0,maxMoney:0});
  const arm={...identity("example"),role:"reflective_diff"};
  return {requestId:"init-"+randomBytes(12).toString("hex"),config:{schema_version:3,mode,goal:mode==="optimize"?"Reduce latency":"Discover a faster algorithm",
    inventory:["main.js"],scope:[{id:"main",path:"main.js",kind:"file",media:"code",block:null,key:null,operations:["replace"]}],
    interview:["G","S","E","I"].flatMap(dimension=>[0,1,2,3].map(item=>({dimension,item,halfPoints:0,evidence:[],answer:""}))),
    environment:hash("environment","replace"),profile,
    limits:{attempts,rounds,evalCalls:200,dispatches:80,money:10000,activeMs:12000000,currency:"USD",
      hiddenReserve:{evalCalls:2,activeMs:20000,dispatches:0,money:0}},
    evaluation:{tier:"deterministic",runner,verifierRunner:runner,aggregation:hash("aggregation","latency"),
      reflection:makeSplit("reflection"),validation:makeSplit("validation"),anchors:["reflection-case"],
      hiddenPrivateRef:hash("hidden",hidden),invariants:[{id:"correct",description:"Preserve results",evidenceRule:"Replay"}],
      coords:[{id:"latency",source:"combined",field:"combined_score",direction:"min",low:"0",high:"1000",hardFloor:null}]},
    release:{endpoint:"latency",minimumGain:10000,floors:{},publicTarget:null,hiddenPlanHash:hash("release-plan",hidden)}},
    inputs:{hidden,groups,assets:{},newModes:{},rubric:null,coordinatorKey:randomBytes(32).toString("hex")},
    preflight:{preflight:hash("preflight","replace"),arms:[{...arm,id:armId(arm)}],
      reviewers:["first","second"].map(name=>({...identity(name),native:true}))}};
}
