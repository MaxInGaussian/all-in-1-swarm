import { eligibleProposer } from "./contract.mjs";
import { weightedDraw,hash } from "./canonical.mjs";
import { observedGain } from "./objectives.mjs";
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

export function chooseIsland(config,state,ordinal,excluded=new Set()) {
  const weights=state.archive.islands.map(i=>{
    if(excluded.has(i.id)) return 0n;
    const tickets=Object.values(state.tickets).filter(t=>t.island===i.id);
    const yieldRate=tickets.filter(t=>t.status==="ADMITTED").length/(1+tickets.length);
    return BigInt(Math.round(1e6*Math.exp(2*yieldRate-0.3*Math.log1p(tickets.length))));
  });
  return Number(weightedDraw(weights,config.experimentKey,ordinal,"islands"));
}
// Learn which unsolved coordinates an arm can improve. A gain from an
// obsolete parent has little value once the incumbent exceeds that score.
export function residualValue(state,outcomes,incumbent,config) {
  let value=0;
  for (const d of outcomes) {
    const ticket=state.tickets[d.ticket];
    const child=state.history[ticket.artifact], parent=state.history[ticket.parents[0]];
    if(ticket.status!=="ADMITTED" || !child?.vector || !parent?.vector) continue;
    let best=0;
    for(const [id,current] of Object.entries(incumbent.vector)) {
      const paired=child.pairedGain!=null && id===config?.release.endpoint;
      const gain=paired ? observedGain(child,parent,config) : (child.vector[id] ?? 0)-(parent.vector[id] ?? 0);
      // Transfer the observed fraction of remaining headroom closed to
      // the current parent. A saturated dimension contributes nothing.
      if(gain>0) best=Math.max(best,gain/Math.max(50000,1e6-(paired ? child.vector[id]-gain : parent.vector[id]))*(1-current/1e6));
    }
    value+=best;
  }
  return (value+.25)/(outcomes.length+2);
}

// Estimate which coordinates an arm actually moves, including failed edits.
// Weight its opportunity by remaining headroom, shrinking sparse histories
// toward uniform coverage. This also works for local, single-island runs.
function opportunity(state,outcomes,incumbent,config,arm) {
  const metrics=config.evaluation.coords.filter(c=>c.source==="metric").map(c=>c.id);
  if(metrics.length<2) return 0;
  const mean=metrics.reduce((s,k)=>s+incumbent.vector[k],0)/metrics.length;
  // A declared specialty provides an initial routing prior, never a
  // success label. Uncommitted workers can fill large coverage gaps, but
  // must earn a place over established specialists on saturated targets.
  let sum=0, count=0;
  if(metrics.includes(arm.focusMetric)) {
    sum=2*(mean-incumbent.vector[arm.focusMetric])/1e6;
    count=2;
  } else if(arm.focusMetric==="bottleneck") {
    const weakest=Math.min(...metrics.map(k=>incumbent.vector[k]));
    sum=2*(mean-weakest)/1e6;
    count=2;
  }
  for(const d of outcomes) {
    const t=state.tickets[d.ticket],x=state.history[t.artifact],p=state.history[t.parents[0]];
    if(!x?.vector || !p?.vector || x.ticket && x.ticket!==t.id) continue;
    const changes=metrics.map(k=>Math.abs(x.vector[k]-p.vector[k]));
    const total=changes.reduce((a,b)=>a+b,0);
    if(!total) continue;
    sum+=changes.reduce((s,v,i)=>s+v/total*(mean-incumbent.vector[metrics[i]])/1e6,0);
    count++;
  }
  return sum/(3*(1+count));
}

export function escapeAllowance(config,state,count) {
  return config.mode==="optimize" && state.rounds.length>=2 && state.rounds.slice(-2).every(r=>!r.material)
    ? Math.max(0,Math.floor((state.nextAttempt+count)*config.profile.escapeFraction/1e6)-(state.escapes ?? 0)) : 0;
}

export function schedule(config,state,arms,count,plan,feasible,pair=null,{adaptive=true}={}) {
  const p=config.profile, seed=config.experimentKey, ordinal=state.nextAttempt;
  const incumbent=endpointIncumbent(state.archive,state.history,config);
  // Apply resource costs after mixing transfer and local estimates so
  // switching estimators cannot discount the cost of the same dispatch.
  const scores=indices(arms,state.dispatches,ordinal,{...p,latencyPenalty:0,costPenalty:0});
  const costs=indices(arms,state.dispatches,ordinal,p);
  const islands=[];
  const sampled=new Set();
  for(let i=0;i<Math.min(count,4);i++) {
    if(sampled.size===state.archive.islands.length) sampled.clear();
    const island=chooseIsland(config,state,ordinal+i,sampled);
    islands.push(island);
    sampled.add(island);
  }
  const optimize=config.mode==="optimize";
  const remainingEscapes=escapeAllowance(config,state,count);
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
    const focus=adaptive ? opportunity(state,outcomes,incumbent,config,arm) : 0;
    const residual=residualValue(state,outcomes,incumbent,config);
    for(let i=0;i<Math.min(count,4);i++) {
      const island=islands[i];
      const isEscape=escape && arm.role!=="reflective_diff";
      const parent=explore && (!adaptive || count===1 || i>0) && (!optimize || isEscape) ? state.history[weightedDraw(parentProbabilities(state.archive,state.history,config,island),
        seed,hash("sample",[ordinal+i,arm.id]),"parent")] : incumbent;
      const target=explore && arm.role!=="reflective_diff" ? paretoTarget(state.archive,state.history,config,parent) : config.release.endpoint;
      const preferred=["structural_rewrite","pareto_explore","reflective_diff","combine"][island];
      const index=scores[arm.id]/1e6;
      const lag=Math.max(0,observedGain(incumbent,parent,config))/1e6;
      // Discount uncertainty on repeated draws of the same arm in one batch.
      const uncertainty=adaptive && !combine ? Math.sqrt(p.ucb/1e6/(2+outcomes.length)) : 0;
      // Transfer gains only to the extent that their target still has headroom.
      const transfer=adaptive && !combine;
      const expected=transfer ? .3*index+.7*(residual-.125)-lag+uncertainty : index;
      const cost=(scores[arm.id]-costs[arm.id])/1e6;
      const utility=expected + focus - cost - .04*(1-availability) - .002*past.filter(d=>d.status==="pending").length+
        (explore && preferred===arm.role ? .008 : 0)+(combine?.008:0);
      actions.push({arm,model:arm.model,role:arm.role,effort:arm.effort,fidelity:"F2",budget:budget.need,
        units:parent.units,utility,uncertainty:transfer ? uncertainty : 0,family:arm.family,...estimate(arm,target),attempts:outcomes.length,marginal,
        failure:state.tickets[past.at(-1)?.ticket]?.reason, island,parent:parent.artifact,target,
        pair:combine?pair:null,research:null,escape:isEscape});
    }
  }
  // A flexible arm backs up a missing specialty. With full coverage,
  // give the focused arm a fair trial before an exploratory replacement.
  // A failed backup must earn its next slot rather than drawing another
  // cold-start bonus every time the same bottleneck is observed.
  if(adaptive) {
    const weakest=config.evaluation.coords.filter(c=>c.source==="metric")
      .sort((a,b)=>incumbent.vector[a.id]-incumbent.vector[b.id])[0]?.id;
    const focused=weakest ? actions.filter(a=>a.arm.focusMetric===weakest) : [];
    const window=Math.max(1,p.patience-1);
    const stalled=state.rounds.length>=window && state.rounds.slice(-window).every(r=>!r.material);
    const proven=a=>state.dispatches.some(d=>d.arm===a.arm.id && d.reward>0);
    if(focused.length) for(const a of actions) if(a.arm.focusMetric==="bottleneck") {
      a.blocked=!stalled || focused.some(x=>x.attempts<3 || proven(x)) || a.attempts>0 && !proven(a);
    }
  }
  const strongest=actions.filter(a=>!a.blocked).toSorted((a,b)=>b.utility-a.utility)[0]?.model;
  for(const a of actions) a.strongest=a.model===strongest;
  return selectPortfolio(actions,count,batch=>batch.filter(x=>x.pair).length<=1 &&
    batch.filter(x=>x.escape).length<=Math.max(0,remainingEscapes) && feasible(batch.map(a=>a.budget)));
}
