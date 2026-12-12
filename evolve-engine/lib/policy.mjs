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
  recomputeTrust(state,config);
}

export function recomputeTrust(state,config) {
  const observed=Object.values(state.tickets).filter(t=>t.editBudget && Number.isSafeInteger(t.observedGain))
    .sort((a,b)=>a.ordinal-b.ordinal);
  if(!observed.length) {
    delete state.trust;
    return;
  }
  const steps=observed.filter(t=>t.round===observed.at(-1).round);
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
  let wins=0, trials=0, measured=0, hits=0, misses=0, independent=0;
  for(const d of outcomes) {
    const t=state.tickets[d.ticket],x=state.history[t.artifact],p=state.history[t.parents[0]];
    const w=weight(t,d.ordinal);
    trials+=w;
    if(t.status==="ADMITTED" && effectiveReward(d)>0) wins+=w;
    if(!x?.vector || !p?.vector || x.ticket && x.ticket!==t.id) continue;
    if(!metrics.every(k=>Number.isInteger(x.vector[k]) && Number.isInteger(p.vector[k]))) continue;
    measured++;
    const changes=metrics.map(k=>Math.abs(x.vector[k]-p.vector[k]));
    // A single edited unit aligned with a metric is direct scope
    // evidence. Otherwise infer the dominant movement from the vector.
    const units=x.parentUnits ?? x.units;
    const largest=Math.max(...changes);
    const moved=units?.length===1 && mass.has(units[0]) ? units[0] :
      largest>=config.profile.coordGain ? metrics[changes.indexOf(largest)] : null;
    if(moved && moved===weakest) {
      hits+=w;
      // Independent evidence of specialization: the arm targeted this
      // dimension even when another dimension was the bottleneck.
      if(metrics.some(k=>p.vector[k]<p.vector[moved])) independent+=w;
    } else if(moved) misses+=w;
    const total=changes.reduce((a,b)=>a+b,0);
    if(!total) continue;
    metrics.forEach((k,i)=>mass.set(k,mass.get(k)+w*changes[i]/total));
  }
  const count=[...mass.values()].reduce((s,v)=>s+v,0);
  const mean=metrics.reduce((s,k)=>s+incumbent.vector[k],0)/Math.max(1,metrics.length);
  const value=metrics.reduce((s,k)=>s+mass.get(k)*(mean-incumbent.vector[k])/1e6,0)/(3*(1+count));
  const best=metrics.toSorted((a,b)=>mass.get(b)-mass.get(a))[0];
  return {value,measured,hits,misses,independent,focus:count && mass.get(best)>.6*count ? best : null,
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
    // Integration consumes an ordinary slot. Compare the parents' measured
    // envelope to the incumbent, discounting conflicting edits which have
    // no independently testable union.
    let combination=.008;
    if(combine && adaptive) {
      const parents=pair.parents.map(id=>state.history[id]);
      const upside=config.evaluation.coords.map(({id})=>
        (Math.max(...parents.map(x=>x.vector[id]))-incumbent.vector[id])/1e6);
      const margin=Math.max(0,...upside);
      combination=margin+Math.min(0,...upside)-(pair.level===3 ? .15 : 0);
      // With no material headroom, budget for a rejected proposal.
      // Optimize also protects its scarce escape slots from unmeasurable unions.
      if(margin<=p.practicalGain/1e6 || (optimize && pair.level===3)) combination-=.25;
    }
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
        (explore && preferred===arm.role ? .008 : 0)+(combine?combination:0);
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
    const priority=a=>p.rolePriors[a.role];
    const core=ordinary.filter(a=>a.focusMetric!=="bottleneck").sort((a,b)=>
      Number(!!b.focusMetric)-Number(!!a.focusMetric) || priority(b)-priority(a))
      .slice(0,Math.max(p.slots,metrics.length));
    const tied=ordinary.filter(a=>!a.focusMetric && core.some(b=>!b.focusMetric && b.role===a.role));
    // Pilot each funded alternative before spending a second slot on
    // the same unknown model. Keep prices continuous in the utility.
    const pilotRoster=optimize && metrics.length>1 && tied.length>p.slots;
    if(pilotRoster) for(const a of actions.filter(a=>tied.includes(a.arm))) {
      const {hits,misses,independent}=a.evidence;
      if(!a.attempts) {
        // One rejection's worth of exploration. The joint objective
        // cancels this bonus and charges the same opportunity cost if
        // the batch repeats a pilot before observing its first result.
        const opportunity=.25;
        const pilot=opportunity+.01*draw(seed,"pilot",a.arm.id);
        a.utility+=pilot;
        a.uncertainty+=pilot+opportunity;
        continue;
      }
      // Route a demonstrated specialist back to its measured bottleneck.
      // This steers edits only. Paired validation still uses the endpoint.
      if(hits>misses) {
        a.target=weakest;
        // Consistent single-coordinate edits are stronger evidence
        // than a plurality of edits across several coordinates.
        a.utility+=misses ? .15 : .30;
        Object.assign(a,estimate(a.arm,a.target));
      }
      a.utility+=.14*Math.min(1,independent*2)-.10*Math.min(1,2*Math.min(hits,misses));
    }
    if(optimize) for(const a of actions) {
      if(weakest && a.arm.focusMetric===weakest && a.evidence.focus===weakest) {
        a.target=weakest;
        Object.assign(a,estimate(a.arm,a.target));
      }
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
      const stale=!optimize || main.every(x=>!x.evidence.proven);
      a.blocked=!(stale && uncovered && (a.attempts===0 || a.evidence.proven));
    }
  }
  const strongest=actions.filter(a=>!a.blocked).toSorted((a,b)=>b.utility-a.utility)[0]?.model;
  for(const a of actions) a.strongest=a.model===strongest;
  return selectPortfolio(actions,count,batch=>batch.filter(x=>x.pair).length<=1 &&
    batch.filter(x=>x.escape).length<=escapeAllowance(config,state,batch.length) &&
    feasible(batch.map(a=>a.budget))).sort((a,b)=>Number(a.escape)-Number(b.escape));
}
