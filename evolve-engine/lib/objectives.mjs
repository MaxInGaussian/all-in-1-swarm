import { MILLION, compare } from "./canonical.mjs";
import { combinedId } from "./contract.mjs";

export const endpointOf = config => config.release?.endpoint ?? combinedId(config);
export function isHardFeasible(x, config) {
  return Boolean(x?.vector && x.correct !== false && config.evaluation.coords.every(({id,hardFloor}) =>
    Number.isSafeInteger(x.vector[id]) && x.vector[id] >= (hardFloor ?? 0) && x.vector[id] <= MILLION));
}
export function isReleaseEligible(x, config) {
  return isHardFeasible(x, config) && Object.entries(config.release?.floors ?? {}).every(([id,f]) => x.vector[id] >= f);
}
// Archive bounds estimate a mean. Release comparisons use the paired sign
// decision and median endpoint, never the difference of two clipped bounds.
export const utility = (x,c) => x?.vector?.[endpointOf(c)] ?? 0;
// v3 paired effects all use the same frozen baseline as control.
export function observedGain(child,parent,config) {
  if (config.version===3 && child.pairedGain!=null)
    return child.pairedGain-(parent.pairedGain ?? 0);
  return utility(child,config)-utility(parent,config);
}
export function compareIncumbents(a,b,c) {
  // A single noisy baseline observation cannot veto a matched comparison.
  const paired = a.pairedGain != null || b.pairedGain != null;
  return Number(isReleaseEligible(b,c))-Number(isReleaseEligible(a,c)) ||
    (paired ? (b.pairedGain ?? 0)-(a.pairedGain ?? 0) : 0) || utility(b,c)-utility(a,c) ||
    b.scalar-a.scalar || a.changedBytes-b.changedBytes || compare(a.artifact,b.artifact);
}
export function selectIncumbent(archive,history,config) {
  return archive.admitted.map(id => history[id]).filter(x => isReleaseEligible(x,config))
    .sort((a,b) => compareIncumbents(a,b,config))[0] ?? null;
}

// Slice the union of origin-anchored boxes at each distinct coordinate.
function volume(points,d) {
  if (!points.length) return 0n;
  if (d === 1) return BigInt(Math.max(...points.map(p => p[0])));
  if (points.length===1) return points[0].slice(0,d).reduce((v,q)=>v*BigInt(q),1n);
  // Remove dominated projections before each slice, retaining one copy of ties.
  points=points.filter((p,i)=>!points.some((q,j)=>{
    if(i===j) return false;
    let strict=false;
    for(let k=0;k<d;k++) {
      if(q[k]<p[k]) return false;
      strict ||= q[k]>p[k];
    }
    return strict || j<i;
  }));
  let last = 0, sum = 0n;
  for (const edge of [...new Set(points.map(p => p[d-1]))].sort((a,b) => a-b)) {
    sum += BigInt(edge-last)*volume(points.filter(p => p[d-1] >= edge),d-1);
    last = edge;
  }
  return sum;
}
// Integrate the last dimension analytically over a fixed Halton grid.
// Using the same grid for every archive preserves monotonicity. Work is
// bounded by O(4096 * points * dimensions), even for wide objectives.
function sampledVolume(points,d) {
  const bases=[];
  for(let p=2;bases.length<d-1;p++) if(bases.every(x=>p%x)) bases.push(p);
  const samples=4096;
  let total=0;
  for(let i=1;i<=samples;i++) {
    const sample=bases.map(base=>{
      let x=0, weight=1;
      for(let n=i;n;n=Math.floor(n/base)) x+=(n%base)*(weight/=base);
      return x*MILLION;
    });
    let height=0;
    for(const p of points) if(p[d-1]>height && sample.every((x,k)=>x<p[k])) height=p[d-1];
    total+=height;
  }
  return Math.floor(total/samples);
}
export function measureProgress(archive,history,config) {
  const incumbent = selectIncumbent(archive,history,config);
  const points = archive.admitted.map(id => history[id]).filter(x => isHardFeasible(x,config))
    .map(x => config.evaluation.coords.map(({id}) => x.vector[id]));
  const d = config.evaluation.coords.length;
  // Measure the union, including the region covered by superseded cells.
  const exact=d<=6 ? volume(points,d) : null;
  const hv=exact===null ? sampledVolume(points,d) : Number(exact/(1000000n ** BigInt(d-1)));
  return { best: incumbent ? utility(incumbent,config) : null, hv, ...(d>6 ? {hvMethod:"halton-4096"} : d>4 ? {hvExact:String(exact)} : {}), incumbent: incumbent?.artifact ?? null,
    coverage: new Set(archive.islands.flatMap(i => Object.keys(i.cells))).size };
}
