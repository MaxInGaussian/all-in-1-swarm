// Utilities and probabilities are dimensionless. Repeating an action means
// sampling independently, so a homogeneous batch is always a competitor.
// Shrink each empirical success rate towards a uniform Beta prior.
// Joint outcomes count unique successes and gains on disjoint units, while
// correlated failures are negative evidence for repeating that pairing.
export function complementarity(state,arms) {
  const index=new Map([...state.readiness?.flatMap(r=>r.arms) ?? [], ...arms].map(a=>[a.id,a]));
  const groups=new Map(), rounds=new Map(), pairs=new Map();
  const familyKey=(a,b)=>JSON.stringify([a,b].sort());
  for(const d of state.dispatches) {
    const t=state.tickets[d.ticket], arm=index.get(d.arm);
    if(!arm || !t || t.arm!==d.arm || !Number.isInteger(d.reward)) continue;
    const won=t.status==="ADMITTED" && d.reward>0;
    for(const name of ["target/"+t.target,"role/"+arm.role]) {
      const key=JSON.stringify([arm.family,name]);
      const stats=groups.get(key) ?? {n:0,wins:0};
      stats.n++;
      stats.wins+=Number(won);
      groups.set(key,stats);
    }
    const batch=rounds.get(t.round) ?? [];
    const units=state.history[t.artifact]?.units ?? [];
    for(const other of batch) {
      const key=familyKey(arm.family,other.family);
      const stats=pairs.get(key) ?? {n:0,net:0};
      stats.n++;
      const distinct=units.length && other.units.length && !units.some(u=>other.units.includes(u));
      stats.net+=won!==other.won || won && distinct ? 1 : won ? 0 : -1;
      pairs.set(key,stats);
    }
    batch.push({family:arm.family,won,units});
    rounds.set(t.round,batch);
  }
  return (arm,target)=>{
    const probabilities={}, complements=new Map();
    for(const name of ["target/"+target,"role/"+arm.role]) {
      const {wins,n}=groups.get(JSON.stringify([arm.family,name])) ?? {wins:0,n:0};
      probabilities[name]=(wins+1)/(n+2);
    }
    for(const other of arms) {
      const stats=pairs.get(familyKey(arm.family,other.family));
      if(stats) complements.set(other.family,stats.net/(stats.n+2));
    }
    return {probabilities,complements};
  };
}

export function jointValue(actions,{coverage=.02,diversity=.008,overhead=.001}={}) {
  let value=actions.reduce((s,a)=>s+a.utility-(a.overhead ?? 0),0);
  const groups=new Set(actions.flatMap(a=>Object.keys(a.probabilities ?? {})));
  for(const g of groups) value+=coverage*(1-actions.reduce((p,a)=>p*(1-(a.probabilities?.[g] ?? 0)),1));
  for(const [i,a] of actions.entries()) for(const b of actions.slice(i+1)) {
    const same=(k)=>a[k]!=null && a[k]===b[k];
    const similar=.25*same("model")+.15*same("role")+.2*same("target")+
      .1*same("parent")+.2*same("failure")+.1*Number(a.units?.some(u=>b.units?.includes(u)) ?? false);
    if(same("island")) value-=.012;
    const learned=a.complements?.get(b.family) ?? 0;
    // A second identical draw supplies less information about the arm than
    // the first. Discount only that exploration bonus, never ban replication.
    if(same("model") && same("role") && same("parent"))
      value-=Math.min(a.uncertainty ?? 0,b.uncertainty ?? 0);
    value+=diversity*(learned-similar-.25*same("family"))-overhead*Number(!same("model"));
  }
  return value;
}
export function selectPortfolio(actions,size,feasible=()=>true,options={}) {
  const choices=actions.filter(a=>!a.blocked && !(a.attempts>=3 && a.marginal<=0 && !a.strongest));
  const score=batch=>feasible(batch)?jointValue(batch,options):-Infinity;
  const better=(best,next)=>score(next)>score(best) ? next : best;
  if (!size || !choices.length) return [];
  if (size===2) {
    let best=null;
    for(const [i,a] of choices.entries()) for(const b of choices.slice(i)) {
      if (!feasible([a,b])) continue;
      best=best ? better(best,[a,b]) : [a,b];
    }
    if(best) return best;
  }
  let batch=[];
  while(batch.length<size) {
    const possible=choices.map(x=>[...batch,x]).filter(feasible);
    if(!possible.length) break;
    batch=possible.reduce(better);
  }
  for(let i=0;i<batch.length;i++) for(const a of choices) batch=better(batch,batch.with(i,a));
  for(const a of choices) batch=better(batch,Array(batch.length).fill(a));
  return batch;
}
