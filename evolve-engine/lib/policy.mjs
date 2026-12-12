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

// Learn a distribution of edited coordinates. A declaration is a prior
// worth two observations, discounted just like an early trial. Failed edits
// inform targeting, but only verified admissions count as successes.
export function specialization(state,outcomes,incumbent,config,arm) {
  const metrics=config.evaluation.coords.filter(c=>c.source==="metric").map(c=>c.id);
  const discount=config.profile.discount/1e6;
  // Parallel siblings share a decision point. Decay per completed batch
  // so wider rosters do not age their own evidence faster.
  const weight=(ticket,ordinal)=>discount**Math.max(0,Number.isInteger(ticket.round)
    ? state.rounds.length-ticket.round : state.nextAttempt-ordinal);
  const mass=new Map(metrics.map(k=>[k,0]));
  const weakest=metrics.toSorted((a,b)=>incumbent.vector[a]-incumbent.vector[b])[0];
  const prior=arm.focusMetric==="bottleneck" ? weakest : arm.focusMetric;
  // Only observations of this arm can disprove its declared specialty.
  if(mass.has(prior)) mass.set(prior,2*discount**outcomes.length);
  let wins=0, trials=0, measured=0;
  for(const d of outcomes) {
    const t=state.tickets[d.ticket],x=state.history[t.artifact],p=state.history[t.parents[0]];
    const w=weight(t,d.ordinal);
    trials+=w;
    if(t.status==="ADMITTED" && effectiveReward(d)>0) wins+=w;
    if(!x?.vector || !p?.vector || x.ticket && x.ticket!==t.id) continue;
    if(!metrics.every(k=>Number.isInteger(x.vector[k]) && Number.isInteger(p.vector[k]))) continue;
    measured++;
    const changes=metrics.map(k=>Math.abs(x.vector[k]-p.vector[k]));
    const total=changes.reduce((a,b)=>a+b,0);
    if(total<config.profile.coordGain) continue;
    metrics.forEach((k,i)=>mass.set(k,mass.get(k)+w*changes[i]/total));
  }
  const count=[...mass.values()].reduce((s,v)=>s+v,0);
  const mean=metrics.reduce((s,k)=>s+incumbent.vector[k],0)/Math.max(1,metrics.length);
  const value=metrics.reduce((s,k)=>s+mass.get(k)*(mean-incumbent.vector[k])/1e6,0)/(3*(1+count));
  const best=metrics.toSorted((a,b)=>mass.get(b)-mass.get(a))[0];
  return {value,measured,focus:count && mass.get(best)>.6*count ? best : null,
    proven:wins>=.2 && wins/(1+trials)>.05};
}

export function canIntegrate(state,arm,pair) {
  return arm.role==="combine" && pair && !pair.contributors?.includes(arm.principal) &&
    !pair.parents.some(id=>state.history[id].model===arm.model);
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
  // Canonicalize the sampling order independently of roster arrival.
  // A seeded permutation balances indistinguishable cold arms over runs.
  arms=arms.map(arm=>({arm,rank:draw(seed,"pilot",arm.id)})).sort((a,b)=>a.rank-b.rank).map(x=>x.arm);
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
  for(const arm of arms) {
    const combine=arm.role==="combine";
    if(!eligibleProposer(config,arm,escape) ||
      (combine && !canIntegrate(state,arm,pair))) continue;
    const budget=plan(arm,combine?pair:null);
    if(!budget?.panel.length) continue;
    const past=state.dispatches.filter(d=>d.arm===arm.id);
    const outcomes=past.filter(x=>Number.isInteger(x.reward));
    const marginal=outcomes.reduce((s,d)=>s+effectiveReward(d),0)/Math.max(1,outcomes.length);
    const availability=(2+past.filter(d=>d.status!=="infra").length)/(2+past.length);
    const evidence=adaptive ? specialization(state,outcomes,incumbent,config,arm) : {value:0};
    const focus=evidence.value;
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
      // Quote noise below one utility mill should not decide a cold pilot.
      const penalty=(scores[arm.id]-costs[arm.id])/1e6;
      const cost=past.length ? penalty : Math.round(penalty*1000)/1000;
      const utility=expected + focus - cost - .04*(1-availability) - .002*past.filter(d=>d.status==="pending").length+
        (explore && preferred===arm.role ? .008 : 0)+(combine?.008:0);
      actions.push({arm,evidence,model:arm.model,role:arm.role,effort:arm.effort,fidelity:"F2",budget:budget.need,
        units:parent.units,utility,uncertainty:transfer ? uncertainty : 0,family:arm.family,...estimate(arm,target),attempts:outcomes.length,marginal,
        failure:state.tickets[past.at(-1)?.ticket]?.reason, island,parent:parent.artifact,target,
        pair:combine?pair:null,research:null,escape:isEscape});
    }
  }
  // Progressive widening. Fund a core covering the measured dimensions
  // first. Explore extra families after sustained, unproductive trials.
  // Never spend the only affordable slot waiting for a missing specialty.
  if(adaptive) {
    const metrics=config.evaluation.coords.filter(c=>c.source==="metric")
      .sort((a,b)=>incumbent.vector[a.id]-incumbent.vector[b.id]);
    const weakest=metrics[0]?.id;
    const ordinary=[...new Set(actions.filter(a=>!a.pair).map(a=>a.arm))];
    const priority=a=>p.rolePriors[a.role]-1000*Math.round((p.costPenalty*a.estimateMoney/p.moneyScale+
      p.latencyPenalty*a.estimateMs/p.latencyScaleMs)/1000);
    const core=ordinary.filter(a=>a.focusMetric!=="bottleneck").sort((a,b)=>
      Number(!!b.focusMetric)-Number(!!a.focusMetric) || priority(b)-priority(a))
      .slice(0,Math.max(p.slots,metrics.length));
    // Never exclude a tied, unannotated arm by its position at the cut.
    const tied=ordinary.filter(a=>!a.focusMetric && core.some(b=>!b.focusMetric && priority(a)===priority(b)));
    if(tied.length>=2 && metrics.length>1 && optimize) for(const a of actions.filter(a=>tied.includes(a.arm))) {
      // An unknown local worker gets one pilot opportunity (worth at
      // most one rejection). Prefer verified responders for exploitation,
      // allowing measured bottleneck coverage to outweigh weak evidence.
      const {focus}=a.evidence;
      const pressure=focus===weakest ? (1-incumbent.vector[focus]/1e6) : 0;
      a.utility+= a.attempts===0 ? .25 : pressure*.5;
      if(a.attempts && !a.evidence.proven) a.utility-=.2;
    }
    const main=actions.filter(a=>core.includes(a.arm));
    const focused=main.filter(a=>a.evidence.focus===weakest);
    const rivals=focused.length ? focused : main;
    const window=Math.max(1,p.patience-1);
    const stalled=state.rounds.length>=window && state.rounds.slice(-window).every(r=>!r.material);
    if(main.length && metrics.length>1) for(const a of actions) {
      if(a.pair || core.includes(a.arm)) continue;
      // Repeated duplicates are evidence of a stale search niche in Evolve.
      // Optimize needs actual local observations before widening its roster.
      const uncovered=stalled && rivals.every(x=>
        (optimize ? x.evidence.measured>=2 : x.attempts>=3) && !x.evidence.proven);
      // A backup can establish its own specialty. A lone historical win
      // cannot displace current coverage indefinitely.
      if(tied.includes(a.arm)) continue;
      a.blocked=!(uncovered && (a.attempts===0 || a.evidence.proven));
    }
  }
  const strongest=actions.filter(a=>!a.blocked).toSorted((a,b)=>b.utility-a.utility)[0]?.model;
  for(const a of actions) a.strongest=a.model===strongest;
  return selectPortfolio(actions,count,batch=>batch.filter(x=>x.pair).length<=1 &&
    batch.filter(x=>x.escape).length<=escapeAllowance(config,state,batch.length) &&
    feasible(batch.map(a=>a.budget))).sort((a,b)=>Number(a.escape)-Number(b.escape));
}
