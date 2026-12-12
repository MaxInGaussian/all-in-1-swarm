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
export const utility = (x,c) => x?.endpointLCB ?? x?.vector?.[endpointOf(c)] ?? 0;
export function compareIncumbents(a,b,c) {
  return Number(isReleaseEligible(b,c))-Number(isReleaseEligible(a,c)) || utility(b,c)-utility(a,c) ||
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
  let last = 0, sum = 0n;
  for (const edge of [...new Set(points.map(p => p[d-1]))].sort((a,b) => a-b)) {
    sum += BigInt(edge-last)*volume(points.filter(p => p[d-1] >= edge),d-1);
    last = edge;
  }
  return sum;
}
export function measureProgress(archive,history,config) {
  const incumbent = selectIncumbent(archive,history,config);
  const points = archive.admitted.map(id => history[id]).filter(x => isHardFeasible(x,config))
    .map(x => config.evaluation.coords.map(({id}) => x.vector[id]));
  const d = config.evaluation.coords.length;
  const grid = points.map(row => row.map(v => Math.floor(v/10000)));
  const hv = d <= 4 ? Number(volume(points,d) / (1000000n ** BigInt(d-1))) :
    new Set(grid.filter(p => !grid.some(q => q.every((v,i) => v >= p[i]) && q.some((v,i) => v > p[i]))).map(String)).size;
  return { best: utility(incumbent,config), hv, incumbent: incumbent?.artifact ?? null,
    coverage: new Set(archive.islands.flatMap(i => Object.keys(i.cells))).size };
}
