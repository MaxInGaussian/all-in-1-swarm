import { weightedDraw,hash } from "./canonical.mjs";
import { draw } from "./fidelity.mjs";
import { indices } from "./bandit.mjs";
import { parentProbabilities,endpointIncumbent,paretoTarget } from "./archive.mjs";
import { selectPortfolio } from "./portfolio.mjs";

export function trustUpdate(radius,observed,predicted,maximum) {
  const rho=observed/Math.max(1,predicted);
  return {rhoQ:Math.round(rho*1e6),radius:Math.min(maximum,Math.max(1,
    Math.round(radius*(rho<.25?.5:rho>.75?1.5:1))))};
}
export function chooseIsland(config,state,ordinal) {
  const weights=state.archive.islands.map(i=>{
    const tickets=Object.values(state.tickets).filter(t=>t.island===i.id);
    const yieldRate=tickets.filter(t=>t.status==="ADMITTED").length/(1+tickets.length);
    return BigInt(Math.round(1e6*Math.exp(2*yieldRate-0.3*Math.log1p(tickets.length))));
  });
  return Number(weightedDraw(weights,config.experimentKey,ordinal,"islands"));
}
export function schedule(config,state,arms,count,plan,feasible,pair=null) {
  const p=config.profile, seed=config.experimentKey, ordinal=state.nextAttempt;
  const incumbent=endpointIncumbent(state.archive,state.history,config);
  const scores=indices(arms,state.dispatches,ordinal,p);
  const optimize=config.mode==="optimize";
  const remainingEscapes=optimize && state.rounds.length>=2 && state.rounds.slice(-2).every(r=>!r.material)
    ? Math.floor((ordinal+count)*p.escapeFraction/1e6)-(state.escapes ?? 0) : 0;
  const escape=remainingEscapes>0;
  const explore=escape || (!optimize && draw(seed,ordinal,"explore")<p.exploreFraction/1e6);
  const actions=[];
  const contributors=pair?.contributors ?? [];
  for(const arm of arms) {
    const combine=arm.role==="combine";
    if(arm.role==="research" || (optimize && !escape && arm.role!=="reflective_diff") ||
      (combine && (!pair || contributors.includes(arm.principal) || pair.parents.some(id=>state.history[id].model===arm.model)))) continue;
    const budget=plan(arm,combine?pair:null);
    if(!budget?.panel.length) continue;
    const past=state.dispatches.filter(d=>d.arm===arm.id);
    const outcomes=past.filter(x=>Number.isInteger(x.reward));
    const marginal=outcomes.reduce((s,d)=>s+d.reward,0)/Math.max(1,outcomes.length);
    const availability=(2+past.filter(d=>d.status!=="infra").length)/(2+past.length);
    for(let i=0;i<Math.min(count,4);i++) {
      const island=chooseIsland(config,state,ordinal+i);
      const isEscape=escape && arm.role!=="reflective_diff";
      const parent=explore && (!optimize || isEscape) ? state.history[weightedDraw(parentProbabilities(state.archive,state.history,config,island),
        seed,hash("sample",[ordinal+i,arm.id]),"parent")] : incumbent;
      const target=explore && arm.role!=="reflective_diff" ? paretoTarget(state.archive,state.history,config,parent) : config.release.endpoint;
      const preferred=["structural_rewrite","pareto_explore","reflective_diff","combine"][island];
      const utility=scores[arm.id]/1e6 - .04*(1-availability) - .002*past.filter(d=>d.status==="pending").length+
        (explore && preferred===arm.role ? .008 : 0)+(combine?.008:0);
      actions.push({arm,model:arm.model,role:arm.role,effort:arm.effort,fidelity:"F2",budget:budget.need,
        units:parent.units,utility,probabilities:{[target]:.5,[arm.role]:.25},attempts:outcomes.length,marginal,
        failure:state.tickets[past.at(-1)?.ticket]?.reason, island,parent:parent.artifact,target,
        pair:combine?pair:null,research:null,escape:isEscape});
    }
  }
  const strongest=actions.toSorted((a,b)=>b.utility-a.utility)[0]?.model;
  for(const a of actions) a.strongest=a.model===strongest;
  return selectPortfolio(actions,count,batch=>batch.filter(x=>x.pair).length<=1 &&
    batch.filter(x=>x.escape).length<=Math.max(0,remainingEscapes) && feasible(batch.map(a=>a.budget)));
}
