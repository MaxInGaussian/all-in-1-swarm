import { hash, requireThat } from "./canonical.mjs";

export const pairKey=parents=>hash("pair",[...parents].sort());
export function pairState(archive,parents,event) {
  const states=archive.pairStates ??= {};
  const id=pairKey(parents);
  const current=states[id] ?? "ELIGIBLE";
  const transitions={ELIGIBLE:{reserve:"RESERVED",incompatible:"INCOMPATIBLE"},
    RESERVED:{infra:"ELIGIBLE",evaluated:"EVALUATED",invalid:"INCOMPATIBLE"},
    EVALUATED:{exhaust:"EXHAUSTED",retry:"ELIGIBLE"}};
  const next=transitions[current]?.[event];
  requireThat(next,"INVALID_PAIR_TRANSITION");
  return states[id]=next;
}
export function shapley(o,a,b,u,m=u) {
  return {synergy:u-a-b+o,integration:m-u,phiA:(a-o+u-b)/2,phiB:(b-o+u-a)/2};
}
export function mechanism(pair,parents,units) {
  const overlap=units[0].filter(x=>units[1].includes(x));
  return {...pair,level:overlap.length ? 3 : 1,overlap,units,
    contributors:parents.map(p=>p.author).filter(Boolean)};
}
