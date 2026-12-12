import { sorted } from "./canonical.mjs";

export function behavior(x,base,c) {
  const groups=new Map();
  for (const [id,group] of Object.entries(c.descriptorGroups ?? {})) {
    const delta=x.instances?.[id]-base.instances?.[id];
    if(!Number.isFinite(delta)) continue;
    if(!groups.has(group)) groups.set(group,[]);
    groups.get(group).push(Math.max(-1,Math.min(1,delta/100000)));
  }
  if (!groups.size) return [(x.scalar-base.scalar)/1e6,
    Math.min(1,(x.parentPatchBytes ?? x.changedBytes ?? 0)/c.profile.exploitMaxPatchBytes)];
  return sorted(groups.keys()).map(k=>groups.get(k).reduce((a,b)=>a+b,0)/groups.get(k).length);
}
export function behaviorCell(x,b,c) {
  const bins=c.profile.bins;
  return behavior(x,b,c).map(v=>Math.min(bins-1,Math.floor((1+v)*bins/2))).join(":");
}
export function bounds(samples,delta=.05) {
  const mean=samples.reduce((a,b)=>a+b,0)/samples.length;
  const width=Math.ceil(1e6*Math.sqrt(Math.log(1/delta)/(2*samples.length)));
  return {lcb:Math.max(0,Math.floor(mean-width)),ucb:Math.min(1e6,Math.ceil(mean+width)),n:samples.length};
}
export function replacement(x,y,tolerance=0) {
  if(!y || x.lcb>y.ucb+tolerance) return "replace";
  return x.ucb<y.lcb ? "reject" : "resample";
}
export function migrateScore(x,residents,base,c) {
  const here=residents.filter(y=>behaviorCell(y,base,c)===behaviorCell(x,base,c));
  const q=z=>z.bounds?.lcb ?? z.scalar;
  const gain=Math.max(0,q(x)-Math.max(0,...here.map(q)));
  const complement=c.evaluation.coords.reduce((s,{id})=>s+Math.max(0,x.vector[id]-Math.max(...residents.map(y=>y.vector[id]))),0);
  return gain+Number(!here.length)*200000+complement;
}
