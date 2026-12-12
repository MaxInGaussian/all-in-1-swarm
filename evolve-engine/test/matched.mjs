import assert from "node:assert/strict";
import { modeDefaults } from "../lib/contract.mjs";
import { simulate, limits } from "./ablation.mjs";

export function mean(rows,key="utility") {
  return rows.reduce((sum,row)=>sum+row[key],0)/rows.length;
}

export function runMatched(axis,options,names,seeds=200,offset=0) {
  const samples={};
  for(const name of names) {
    const family=["challenger","specialist"].includes(name) ? name : "openai";
    const variant=name==="twoFidelity" ? "fidelity" : ["noCritic","twoFamily"].includes(name) ? "full" : family==="openai" ? name : "self";
    samples[name]=Array.from({length:seeds},(_,seed)=>{
      const result=simulate(variant,axis,seed+offset,{...options,family,critique:name!=="noCritic",includeSpecialist:!["twoFamily","twoFidelity"].includes(name)});
      assert.ok(result[axis]<=limits[axis],name+" exceeds "+axis);
      assert.ok(Object.values(result).every(Number.isFinite));
      assert.equal(result.duplicateCalls,0);
      const cap=modeDefaults(options.mode ?? "evolve",variant==="v2"?2:3);
      assert.ok(result.rounds<=cap.rounds && result.attempts<=cap.attempts);
      assert.ok(result.attempts<=result.rounds*cap.profile.slots);
      assert.equal(result.money,result.dispatchMoney+result.verifierMoney+result.calls*(options.callCost ?? 1/16));
      assert.equal(result.time,result.dispatchMs/1000+result.verifierMoney+result.calls*(options.callTime ?? 1/8));
      assert.equal(result.votes,result.verified*2);
      assert.equal(result.verifierMoney,result.votes*.125);
      if(options.mode==="optimize") assert.equal(result.merges,result.escapes);
      return result;
    });
  }
  return samples;
}

// One-sided paired non-inferiority check at the workload's declared
// minimum meaningful difference (one percentage point). Preserve seed
// alignment, including ties, instead of treating the arms as independent.
export function pairedGate(a,b,label) {
  assert.equal(a.length,b.length);
  const differences=a.map((row,i)=>row.utility-b[i].utility);
  const n=differences.length;
  const gain=differences.reduce((s,x)=>s+x,0)/n;
  const se=Math.sqrt(differences.reduce((s,x)=>s+(x-gain)**2,0)/(n*(n-1)));
  const lower=gain-1.645*se;
  assert.ok(lower>=-.01,label+" paired lower bound "+lower);
  return {gain,se,lower};
}

export const reference=["self","challenger","specialist","independent","sequential"];
export const scenarios=[
  ...["money","time","calls"].flatMap(axis=>["evolve","optimize"].map(mode=>({axis,mode}))),
  {axis:"time",mode:"evolve",free:true},
];
