import { eligibleProposer } from "./contract.mjs";
import { weightedDraw,hash } from "./canonical.mjs";
import { draw } from "./fidelity.mjs";
import { indices,effectiveReward } from "./bandit.mjs";
import { parentProbabilities,endpointIncumbent,paretoTarget } from "./archive.mjs";
import { selectPortfolio,complementarity } from "./portfolio.mjs";

export function forecastGain(config,state,arm) {
  const gains = Object.values(state.tickets).filter(t=>t.arm===arm.id && Number.isInteger(t.observedGain))
    .sort((a,b)=>a.ordinal-b.ordinal).slice(-8).map(t=>t.observedGain).sort((a,b)=>a-b);
  return Math.max(1,config.profile.practicalGain,gains[Math.floor(gains.length/2)] ?? 0);
}

export function trustUpdate(radius,observed,predicted,maximum,minimum=1) {
  const rho=observed/Math.max(1,predicted);
  return {rhoQ:Math.round(rho*1e6),radius:Math.min(maximum,Math.max(minimum,
    Math.round(radius*(rho<.25?.5:rho>.75?1.5:1))))};
}
// Batch proposals share one trust region. Compare the best observed step
// to its own prediction and adjust the opening radius once, even if a
// speculative sibling finishes later. Break ties by experimental ordinal.
export function recordTrust(state,ticket,config,observedGain) {
  ticket.observedGain=observedGain;
  const steps=Object.values(state.tickets).filter(t=>t.round===ticket.round &&
    t.editBudget && Number.isSafeInteger(t.observedGain)).sort((a,b)=>a.ordinal-b.ordinal);
  const best=steps.reduce((a,b)=>b.observedGain>a.observedGain ? b : a);
  state.trust=trustUpdate(steps[0].editBudget.maxPatchBytes,best.observedGain,
    best.predictedGain,config.limits.diffBytes,Math.ceil(config.profile.exploitMaxPatchBytes/8));
}

export function chooseIsland(config,state,ordinal) {
  const weights=state.archive.islands.map(i=>{
    const tickets=Object.values(state.tickets).filter(t=>t.island===i.id);
    const yieldRate=tickets.filter(t=>t.status==="ADMITTED").length/(1+tickets.length);
    return BigInt(Math.round(1e6*Math.exp(2*yieldRate-0.3*Math.log1p(tickets.length))));
  });
  return Number(weightedDraw(weights,config.experimentKey,ordinal,"islands"));
}
// Learn which unsolved coordinates an arm can improve. A gain from an
// obsolete parent has little value once the incumbent exceeds that score.
export function residualValue(state,outcomes,incumbent) {
  let value=0;
  for (const d of outcomes) {
    const ticket=state.tickets[d.ticket];
    const child=state.history[ticket.artifact], parent=state.history[ticket.parents[0]];
    if(ticket.status!=="ADMITTED" || !child?.vector || !parent?.vector) continue;
    let best=0;
    for(const [id,current] of Object.entries(incumbent.vector)) {
      const gain=(child.vector[id] ?? 0)-(parent.vector[id] ?? 0);
      // Transfer the observed fraction of remaining headroom closed to
      // the current parent. A saturated dimension contributes nothing.
      if(gain>0) best=Math.max(best,gain/Math.max(50000,1e6-parent.vector[id])*(1-current/1e6));
    }
    value+=best;
  }
  return (value+.25)/(outcomes.length+2);
}

export function schedule(config,state,arms,count,plan,feasible,pair=null,{adaptive=true}={}) {
  const p=config.profile, seed=config.experimentKey, ordinal=state.nextAttempt;
  const incumbent=endpointIncumbent(state.archive,state.history,config);
  const scores=indices(arms,state.dispatches,ordinal,p);
  const optimize=config.mode==="optimize";
  const remainingEscapes=optimize && state.rounds.length>=2 && state.rounds.slice(-2).every(r=>!r.material)
    ? Math.floor((ordinal+count)*p.escapeFraction/1e6)-(state.escapes ?? 0) : 0;
  const escape=remainingEscapes>0;
  const explore=escape || (!optimize && draw(seed,ordinal,"explore")<p.exploreFraction/1e6);
  const actions=[];
  const estimate=complementarity(state,arms);
  const contributors=pair?.contributors ?? [];
  for(const arm of arms) {
    const combine=arm.role==="combine";
    if(!eligibleProposer(config,arm,escape) ||
      (combine && (!pair || contributors.includes(arm.principal) || pair.parents.some(id=>state.history[id].model===arm.model)))) continue;
    const budget=plan(arm,combine?pair:null);
    if(!budget?.panel.length) continue;
    const past=state.dispatches.filter(d=>d.arm===arm.id);
    const outcomes=past.filter(x=>Number.isInteger(x.reward));
    const marginal=outcomes.reduce((s,d)=>s+effectiveReward(d),0)/Math.max(1,outcomes.length);
    const availability=(2+past.filter(d=>d.status!=="infra").length)/(2+past.length);
    const residual=residualValue(state,outcomes,incumbent);
    for(let i=0;i<Math.min(count,4);i++) {
      const island=chooseIsland(config,state,ordinal+i);
      const isEscape=escape && arm.role!=="reflective_diff";
      const parent=explore && (!adaptive || count===1 || i>0) && (!optimize || isEscape) ? state.history[weightedDraw(parentProbabilities(state.archive,state.history,config,island),
        seed,hash("sample",[ordinal+i,arm.id]),"parent")] : incumbent;
      const target=explore && arm.role!=="reflective_diff" ? paretoTarget(state.archive,state.history,config,parent) : config.release.endpoint;
      const preferred=["structural_rewrite","pareto_explore","reflective_diff","combine"][island];
      const index=scores[arm.id]/1e6;
      const lag=Math.max(0,incumbent.vector[config.release.endpoint]-parent.vector[config.release.endpoint])/1e6;
      // Discount uncertainty on repeated draws of the same arm in one batch.
      const uncertainty=adaptive && !combine ? Math.sqrt(p.ucb/1e6/(2+outcomes.length)) : 0;
      // In a local trust region every arm edits the same incumbent. Use
      // signed local rewards there and reserve transfer estimates for
      // exploratory parents.
      const transfer=adaptive && !combine && (!optimize || isEscape);
      const expected=transfer ? .3*index+.7*(residual-.125)-lag+uncertainty : index;
      const utility=expected - .04*(1-availability) - .002*past.filter(d=>d.status==="pending").length+
        (explore && preferred===arm.role ? .008 : 0)+(combine?.008:0);
      actions.push({arm,model:arm.model,role:arm.role,effort:arm.effort,fidelity:"F2",budget:budget.need,
        units:parent.units,utility,uncertainty:transfer ? uncertainty : 0,family:arm.family,...estimate(arm,target),attempts:outcomes.length,marginal,
        failure:state.tickets[past.at(-1)?.ticket]?.reason, island,parent:parent.artifact,target,
        pair:combine?pair:null,research:null,escape:isEscape});
    }
  }
  const strongest=actions.toSorted((a,b)=>b.utility-a.utility)[0]?.model;
  for(const a of actions) a.strongest=a.model===strongest;
  return selectPortfolio(actions,count,batch=>batch.filter(x=>x.pair).length<=1 &&
    batch.filter(x=>x.escape).length<=Math.max(0,remainingEscapes) && feasible(batch.map(a=>a.budget)));
}
