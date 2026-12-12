// Utilities and probabilities are dimensionless. Repeating an action means
// sampling independently, so a homogeneous batch is always a competitor.
export function jointValue(actions,{coverage=.02,diversity=.004,overhead=.001}={}) {
  let value=actions.reduce((s,a)=>s+a.utility-(a.overhead ?? 0),0);
  const groups=new Set(actions.flatMap(a=>Object.keys(a.probabilities ?? {})));
  for(const g of groups) value+=coverage*(1-actions.reduce((p,a)=>p*(1-(a.probabilities?.[g] ?? 0)),1));
  for(const [i,a] of actions.entries()) for(const b of actions.slice(i+1)) {
    const same=(k)=>a[k]!=null && a[k]===b[k];
    const similar=.25*same("model")+.15*same("role")+.2*same("target")+
      .1*same("parent")+.2*same("failure")+.1*Number(a.units?.some(u=>b.units?.includes(u)) ?? false);
    value-=diversity*similar+overhead*Number(!same("model"));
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
