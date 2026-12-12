import { sorted } from "./canonical.mjs";

export function behavior(x,base,c) {
  const groups=new Map();
  for (const [id,group] of Object.entries(c.descriptorGroups ?? {})) {
    if(!groups.has(group)) groups.set(group,[]);
    const delta=x.instances?.[id]-base.instances?.[id];
    if(!Number.isFinite(delta)) continue;
    groups.get(group).push(Math.max(-1,Math.min(1,delta/100000)));
  }
  if (!groups.size) return [(x.scalar-base.scalar)/1e6,
    Math.min(1,(x.parentPatchBytes ?? x.changedBytes ?? 0)/c.profile.exploitMaxPatchBytes)];
  return sorted(groups.keys()).map(k=>groups.get(k).length ? groups.get(k).reduce((a,b)=>a+b,0)/groups.get(k).length : null);
}
export function behaviorCell(x,b,c) {
  const bins=c.profile.bins;
  return behavior(x,b,c).map(v=>v===null ? "missing" : Math.min(bins-1,Math.floor((1+v)*bins/2))).join(":");
}
export function bounds(samples,delta=.05) {
  if (!samples?.length || !(delta>0 && delta<1)) throw new RangeError("Invalid confidence sample or alpha");
  // Two-sided Hoeffding sequence. Sum of 1/(n(n+1)) over all looks is one.
  const n=samples.length;
  const mean=samples.reduce((a,b)=>a+b,0)/samples.length;
  const width=Math.ceil(1e6*Math.sqrt(Math.log(2*n*(n+1)/delta)/(2*n)));
  return {lcb:Math.max(0,Math.floor(mean-width)),ucb:Math.min(1e6,Math.ceil(mean+width)),n:samples.length};
}
// Divide the public error budget across the baseline and all possible challengers.
export const qdBounds=(samples,config)=>bounds(samples,config.evaluation.alphaPublic/1e6/(config.limits.attempts+1));

export function mergeSamples(record,extra,config) {
  record.samples=[...record.samples,...extra];
  record.bounds=qdBounds(record.samples,config);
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
