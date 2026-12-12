// Paired synthetic workload. Only the proposal generator and judges know the
// two latent subsystem reliabilities. Scheduling and admission see measurements.
import { readiness,modeDefaults,publicCalls,eligibleProposer,fits,budgetAdd,budgetSub,zeroBudget } from "../lib/contract.mjs";
import { canIntegrate,escapeAllowance,schedule, recordTrust, forecastGain } from "../lib/policy.mjs";
import { expectedSeat,validateVote } from "../lib/verify.mjs";
import { duplicateReason, fundProposal, track, release } from "../lib/planning.mjs";
import { progress,materialProgress,admit, commonAncestor, rewardReference,openingArchive,marginalContribution, qualificationRoute, emptyArchive, rebuild, endpointIncumbent, parentProbabilities } from "../lib/archive.mjs";
import { relativeReward,reward, chooseOperators } from "../lib/bandit.mjs";
import { hash,weightedDraw } from "../lib/canonical.mjs";
import { measureProgress,observedGain } from "../lib/objectives.mjs";
import { calibrationSample,draw, sequential, promote } from "../lib/fidelity.mjs";
import { shapley } from "../lib/crossover.mjs";
import { criticEV } from "../lib/critique.mjs";
import { proposer,reviewer } from "./fixtures.mjs";
import { workerBrief } from "../lib/brief.mjs";

export const variants=["sequential","self","independent","roles","joint","union","integration","critique","fidelity","full","v2"];
export const limits={money:32,time:32,calls:216};
const base=[.5,.5];
const score=([a,b])=>a*b;
const q=v=>Math.round(1e6*Math.max(0,Math.min(1,v)));
const median=xs=>{const a=xs.toSorted((a,b)=>a-b);return (a[(a.length-1)>>1]+a[a.length>>1])/2;};

// The public and sealed populations have distinct case noise and a persistent
// split-specific effect. Neither is sampled by the scheduler. Ties are losses.
export function pairedJudge(values,control,seed,key,{split="public",early=false,noise=.09}={}) {
  const bias=split==="hidden" ? (draw(seed,split,values.map(q))-.5)*.16 : 0;
  const scores=[], gains=[];
  let wins=0;
  for(let i=1;i<=8;i++) {
    const observation=(v,tag)=>q(score(v)+(tag==="candidate"?bias:0)+noise*(2*draw(seed,split,key,i,tag)-1));
    const candidate=observation(values,"candidate");
    const delta=candidate-observation(control,"control");
    scores.push(candidate);
    gains.push(delta);
    wins+=Number(delta>10000);
    const decision=sequential(wins,i,8,50000);
    if(i===8 || early && decision.futile) return {pass:decision.pass,calls:2*i,
      first:scores[0],measured:Math.round(median(scores)),gain:Math.round(median(gains)),wins};
  }
}

export function simulate(variant,axis,seed,{callTime=1/8,callCost=1/16,mode="evolve",critique=true,family="openai",includeSpecialist=true,focusMetric=true,specialistFamily="specialist",reverseRoster=false,discount=0,registerIntegrators=true,review=()=>"PASS"}={}) {
  const legacy=variant==="v2", version=legacy?2:3, level=legacy?3:variants.indexOf(variant);
  const optimize=mode==="optimize";
  const {rounds,attempts,profile}=modeDefaults(mode,version);
  const config={mode,version,limits:{diffBytes:96000,rounds,attempts},experimentKey:String(seed),seed:String(seed),goal:"Raise end-to-end reliability",
    profile,scope:[{id:"left"},{id:"right"}],
    evaluation:{runner:{timeoutMs:0},verifierRunner:{timeoutMs:0},tier:"noisy-statistical",trialCount:8,invariants:[],coords:[{id:"score",source:"combined"},{id:"left",source:"metric"},{id:"right",source:"metric"}]},
    release:{endpoint:"score",floors:{}},descriptorGroups:{left:"a",right:"b"}};
  // Use integer thousandths for production reservations. This workload
  // has no optional archive resampling, and reviewers pass on first replay.
  config.profile.resamples=0;
  const scale=1000;
  const priced=(a)=>({...a,maxMoney:scale,maxMs:scale,estimateMs:scale,estimateMoney:scale-(a.family===specialistFamily?discount:0)});
  const providers=[proposer(),proposer(optimize?"reflective_diff":"structural_rewrite","challenger"),
    proposer(optimize?"reflective_diff":"pareto_explore",specialistFamily)].map(priced);
  if(!legacy && focusMetric) providers.forEach((arm,i)=>{arm.focusMetric=["left","right","bottleneck"][i];});
  const workers=level<2 ? providers.filter(a=>a.family===family) :
    includeSpecialist ? providers : providers.slice(0,2);
  const roster=registerIntegrators ? [...workers,...workers.map(a=>priced(proposer("combine",a.family)))] : workers;
  const ready=readiness({preflight:hash("simulation","ready"),arms:reverseRoster?roster.reverse():roster,
    reviewers:["audit","replay"].map((name,i)=>({...reviewer(name,i+1),maxMoney:125,maxMs:125}))},1,version);
  const judges=ready.reviewers;
  const arms=ready.arms.filter(a=>a.role!=="combine");
  const integrators=ready.arms.filter(a=>a.role==="combine");
  const point=(id,v,island,observed,parents,units)=>{
    const [left,right]=v.map((x,i)=>q(x+.06*(draw(seed,id,"metric",i)-.5)));
    return {artifact:id,scalar:observed,units,island,changedBytes:0,parents,
      instances:{left,right},vector:{score:observed,left,right}};
  };
  const history={base:point("base",base,0,250000,[],[])}, latent={base};
  const archive=emptyArchive("base",config);
  rebuild(archive,history,config);
  const state={history,archive,tickets:{},nextAttempt:0,dispatches:[],rounds:[],ledger:[],reserved:zeroBudget()};
  const used={money:0,time:0,calls:0};
  const contributors=[];
  const seen=new Set([base.join()]), calibration=[], chains=new Map();
  let duplicate=0,eliminated=0,beneficial=0,regret=0,tokens=0,synergy=0,integration=0,merges=0,critiques=0;
  let vetoes=0,verified=0, specialistJobs=0, rejectedDuplicates=0, duplicateCalls=0,escapes=0;
  const room=()=>{
    const left=Math.floor(scale*(limits[axis]-used[axis]));
    return {money:axis==="money"?left:1e9,activeMs:axis==="time"?left:1e9,
      evalCalls:axis==="calls"?Math.floor(left/scale):1e9,dispatches:1e9};
  };
  const plan=(arm,pair=null)=>fundProposal(config,judges,arm,pair,room());
  const feasible=needs=>{
    if(needs.some(x=>!x)) return false;
    const total=needs.reduce(budgetAdd,zeroBudget());
    return fits({...total,money:total.money+Math.ceil(total.evalCalls*callCost*scale),
      activeMs:total.activeMs+Math.ceil(total.evalCalls*callTime*scale)},room());
  };
  const repeated=key=>duplicateReason(key,seen.has(key))!==null;
  // Reserve the entire batch before any evaluations. The simulator models
  // reproducible replays and accepts an injectable reviewer for fault tests.
  const begin=(id,funding)=>{
    const ticket={id,bundle:id,planEpoch:1,blindPanel:!legacy,reservation:zeroBudget(),
      panel:funding.panel.map(w=>w.principal),workers:funding.panel};
    track(state,ticket,funding.need);
    if(!feasible([state.reserved])) throw Error("unfunded batch");
    return ticket;
  };
  const settle=(ticket,qualified,money,calls,revised=false)=>{
    const {id}=ticket;
    let dispatches=revised?3:1;
    let admitted=Boolean(qualified);
    if(admitted) {
      let seat;
      while((seat=expectedSeat(state,ticket))!==null) {
        const reviewer=ticket.workers[seat];
        calls++; // one replay per seat, reused on retry
        for(let retry=0;retry<2;retry++) {
          const verdict=review({id,seat,retry,reviewer});
          const findings=verdict==="VETO" ? [{kind:"hard",rule:"correctness",unit:"left",evidence:[id],
            statement:"Replay demonstrates an invariant violation",remedy:"Restore the invariant"}] : [];
          const vote=validateVote(verdict,findings,config,id);
          state.ledger.push({ticket:id,bundle:id,planEpoch:1,seat,principal:reviewer.principal,...vote});
          money+=reviewer.maxMoney/scale;
          dispatches++;
          if(vote.verdict==="VETO") {vetoes++;break;}
          if(vote.verdict==="PASS") break;
          if(retry===1) admitted=false;
        }
        if(!admitted) break;
      }
      if(state.ledger.some(v=>v.ticket===id && v.verdict==="VETO")) admitted=false;
      if(admitted) verified++;
    }
    if(!fits({dispatches,money:money*scale,activeMs:money*scale,evalCalls:calls},ticket.reservation))
      throw Error("ticket reservation overrun");
    release({release:amount=>state.reserved=budgetSub(state.reserved,amount)},ticket);
    return {money,calls,admitted};
  };
  const extra=(money,evalCalls)=>({money:money*scale,activeMs:money*scale,evalCalls,dispatches:2});
  const reserve=arm=>plan(arm)?.need;
  const incumbent=()=>endpointIncumbent(archive,history,config);
  const charge=(money,time,calls)=>{
    const cost={money:money+calls*callCost,time,calls};
    if(used[axis]+cost[axis]>limits[axis]) return false;
    regret+=(1-score(latent[incumbent().artifact]))*cost[axis];
    for(const k of Object.keys(cost)) used[k]+=cost[k];
    return true;
  };
  // Reserve a full sealed comparison for every policy, including non-releases.
  charge(0,18*callTime,18);
  const install=(child,values,result)=>{
    if(!legacy) child.pairedGain=result.gain;
    history[child.artifact]=child;
    latent[child.artifact]=values;
    admit(archive,history,config,child);
  };
  let checkpoint={round:0,...progress(archive,history,config)};
  for(let round=0;round<rounds && state.nextAttempt<attempts;round++) {
    if(round>=profile.minRounds && round-checkpoint.round>=profile.patience) break;
    const width=Math.min(level===0?1:profile.slots,attempts-state.nextAttempt);
    const before=incumbent();
    const opening=level>=4 ? rewardReference(archive,history) : null;
    const reference=opening ? openingArchive(opening,history,config) : state;
    const jobs=[];
    const funded=batch=>feasible([...jobs.map(j=>reserve(j.arm)),...batch.map(reserve)]);
    if(!funded([arms[0]])) break;
    if(legacy) {
      for(let j=0;j<width;j++) {
        const ordinal=state.nextAttempt+j,island=ordinal%config.profile.islands;
        const forceExploit=optimize && draw(seed,ordinal,"intent")>=config.profile.exploreFraction/1e6;
        if(!funded([arms[0]])) break;
        const {arm}=chooseOperators({...state,arms,historicalArms:arms,version,round,ordinal,profile:config.profile,
          inFlightArms:jobs.map(x=>x.arm.id),inFlightFamilies:jobs.map(x=>x.arm.family),forceExploit,affordable:funded});
        const parent=forceExploit ? before.artifact : weightedDraw(parentProbabilities(archive,history,config,island),
          config.seed,ordinal,"parent",2);
        jobs.push({arm,parent,island});
      }
    } else if(level>=4) {
      const escape=escapeAllowance(config,state,width)>0;
      let best=null;
      if(level>=5 && (!optimize || escape)) {
        for(const a of contributors.filter(x=>x.child.units[0]==="left")) {
          for(const b of contributors.filter(x=>x.child.units[0]==="right")) {
            const conflict=a.parent!==b.parent;
            if(conflict && level<6) continue;
            const proposed=a.child.vector.left*b.child.vector.right/1e6;
            if(proposed<=(best?.proposed ?? before.scalar+profile.coordGain)) continue;
            const parents=[a.child.artifact,b.child.artifact];
            const ancestor=commonAncestor(history,...parents);
            const merged=[a.values[0],b.values[1]];
            if(!ancestor || repeated(merged.join())) continue;
            const pair={level:1,parents,contributors:[a.arm.principal,b.arm.principal],a,b,proposed,merged,conflict,ancestor};
            if(integrators.some(arm=>eligibleProposer(config,arm,escape) && canIntegrate(state,arm,pair)
                && feasible([plan(arm,pair)?.need]))) best=pair;
          }
        }
      }
      jobs.push(...schedule(config,state,ready.arms,width,plan,feasible,best,{adaptive:level>=9}));
    }
    else for(let j=0;j<width;j++) {
      const arm=arms[(state.nextAttempt+j)%arms.length];
      if(!funded([arm])) break;
      // An independent chain never inherits another family's solution.
      const parent=variant==="independent" ? (chains.get(arm.id) ?? "base") : before.artifact;
      jobs.push({arm,parent,island:j%archive.islands.length});
    }
    if(!jobs.length) break;
    const pending=jobs.map((job,slot)=>begin(String(state.nextAttempt+slot),plan(job.arm,job.pair)));
    const reservations=pending.map(job=>job.reservation);
    const maxPatchBytes=state.trust?.radius ?? config.profile.exploitMaxPatchBytes;
    const outputs=jobs.map(({arm,parent:id,island,pair,escape},slot)=>{
      if(escape) state.escapes=++escapes;
      if(pair) id=pair.a.child.scalar>=pair.b.child.scalar ? pair.parents[0] : pair.parents[1];
      const i=state.nextAttempt+slot,parent=history[id];
      const predictedGain=optimize ? forecastGain(config,state,arm) : null;
      // A local worker tends to edit the same subsystem. Structural workers
      // favor the other one. The third arm targets the observed bottleneck.
      const specialist=arm.family===specialistFamily;
      const side=specialist ? Number(parent.vector.right<parent.vector.left) :
        Number(draw(seed,i,"side")<(arm.family==="challenger"?.85:.15));
      const values=[...(pair?.merged ?? latent[id])];
      // Symmetric local experts specialize on opposite components. A
      // generalist can target either bottleneck, with a lower peak score.
      const domain=arm.family==="challenger"?1:0;
      const ceiling=specialist ? .9 : side===domain ? 1 : .8;
      const proposal=n=>Math.round(20*(.45+(ceiling-.45)*draw(seed,i,"proposal",n)))/20;
      // A unit reliability step models one 4 KiB replacement. Both versions
      // start with the same physical edit allowance.
      const radius=optimize ? maxPatchBytes/4096 : 1;
      const change=n=>Math.max(values[side]-radius,Math.min(values[side]+radius,proposal(n)));
      if(!pair) values[side]=change(0);
      const screen=(v,n)=>q(score(v)+.18*(draw(seed,i,"screen",n)-.5));
      const duplicate=repeated(values.join());
      seen.add(values.join());
      let cheap=duplicate ? null : screen(values,0),money=1,calls=duplicate?0:pair?7:3,reviewed=false;
      // The critic sees only the noisy screen. Revisions are independent
      // draws from exactly the same worker and require a second screen.
      const risk=Math.min(1,Math.max(0,(parent.scalar-cheap)/180000));
      const headroom=1-parent.vector[side===0?"left":"right"]/1e6;
      const revision=extra(1.25,publicCalls(config));
      if(!pair && !duplicate && critique && level>=7 && arms.some(a=>a.family!==arm.family) &&
          feasible([...reservations,revision]) && criticEV({probability:risk,avoidedLoss:1+16*callCost*headroom,cost:.25,revision:1})>0) {
        const alternate=values.with(side,change(1));
        reservations.push(revision);
        track(state,pending[slot],revision);
        if(!repeated(alternate.join())) {
          seen.add(alternate.join());
          const check=screen(alternate,1);
          if(check>cheap) {values[side]=alternate[side];cheap=check;}
          calls+=3;
        } else rejectedDuplicates++;
        money+=1.25; reviewed=true;
      }
      const decision=level>=8 && !duplicate ? promote(calibration,cheap,config,i) : null;
      const promoted=!duplicate && (decision?.promote ?? true);
      if(promoted && !legacy) calls+=pair?2:1;
      const control=legacy && parent.scalar>history.base.scalar ? latent[id] : base;
      const result=promoted ? pairedJudge(values,control,seed,i,{early:level>=8}) : null;
      calls+=result?.calls ?? 0;
      if(duplicate) duplicateCalls+=calls;
      const child=point(String(i),values,island,result?.measured ?? 0,pair?.parents ?? [id],pair?["left","right"]:[side===0?"left":"right"]);
      child.model=arm.model;
      child.author=arm.principal;
      child.round=round;
      child.ordinal=i;
      if(result?.pass && !legacy) child.pairedGain=result.gain;
      const qualified=result?.pass && qualificationRoute(reference.archive,reference.history,config,child,parent)!=="none";
      let admitted;
      ({money,calls,admitted}=settle(pending[slot],qualified,money,calls,reviewed));
      return {child,pair,values,result,arm,parent,side,cheap,admitted,money,calls,reviewed,control,predictedGain,decision,duplicate};
    });
    if(!charge(outputs.reduce((s,x)=>s+x.money,0),outputs.reduce((sum,x)=>sum+x.money+x.calls*callTime,0),
      outputs.reduce((s,x)=>s+x.calls,0))) throw Error("reservation overrun");
    for(const {child,pair,values,result,arm,parent,cheap,reviewed,control,predictedGain,decision,admitted,duplicate:repeated} of outputs) {
      const id=child.artifact;
      const ticket=state.tickets[id]={id,round,arm:arm.id,artifact:id,island:child.island,ordinal:state.nextAttempt++,
        target:"score",parents:child.parents,status:admitted?"ADMITTED":"REJECTED"};
      tokens+=Math.ceil(Buffer.byteLength(workerBrief(config,ticket,arm,config.scope))/4)+40*reviewed;
      critiques+=Number(reviewed);
      specialistJobs+=Number(!pair && arm.family===specialistFamily);
      duplicate+=Number(repeated);
      const sample=calibrationSample(decision,cheap,result?.first,Number(id));
      if(sample) calibration.push(sample);
      if(!repeated) history[id]=child;
      if(admitted) {
        if(opening) ticket.contribution=marginalContribution(opening,history,config,child);
        install(child,values,result);
        if(!pair) contributors.push({child,arm,values,parent});
        if(child.scalar>history[chains.get(arm.id) ?? "base"].scalar) chains.set(arm.id,id);
      }
      // Ground truth is used for diagnostics only.
      if(!repeated && score(values)>score(control)+.01) {beneficial++; eliminated+=Number(!result?.pass);}
      let amount=legacy ? reward(admitted?child:null,[parent],history.base,config) :
        relativeReward(admitted?child:null,parent,config,ticket.contribution);
      if(pair) {
        merges++;
        const {ancestor,a,b,conflict}=pair;
        const block=v=>q(score(v)+.18*(draw(seed,Number(id),"attribution")-.5));
        const credit=shapley(block(latent[ancestor]),block(a.values),block(b.values),
          conflict?0:block(values),block(values));
        synergy+=credit.synergy;
        integration+=credit.integration;
        if(admitted) {
          amount=credit.integration;
          for(const [i,source] of pair.parents.entries()) {
            const d=state.dispatches.findLast(x=>x.ticket===source);
            (d.attributions ??= []).push({ticket:id,phi:Math.round(i===0?credit.phiA:credit.phiB)});
          }
        }
      }
      const dispatch={ticket:id,ordinal:Number(id),status:"ok",arm:arm.id,ms:scale,money:scale};
      if(reviewed) {
        state.dispatches.push({...dispatch,reward:null},
          {...dispatch,arm:arms.find(a=>a.family!==arm.family).id,ms:250,money:250,reward:null});
      }
      state.dispatches.push({...dispatch,reward:amount});
      archive.offspring[parent.artifact]=(archive.offspring[parent.artifact] ?? 0)+1;
      if(!pair && optimize && !legacy && level>=4) {
        const observed=admitted ? observedGain(child,parent,config) : 0;
        ticket.editBudget={maxPatchBytes};
        ticket.predictedGain=predictedGain;
        if (result) recordTrust(state,ticket,config,observed);
      }
    }
    rebuild(archive,history,config,(round+1)%profile.migration===0);
    const summary=progress(archive,history,config);
    const material=materialProgress(config,history,checkpoint,summary);
    if(material) checkpoint={round:round+1,...summary};
    state.rounds.push({material});
  }
  const best=incumbent(), hidden=pairedJudge(latent[best.artifact],base,seed,"release",{split:"hidden"});
  const metrics=measureProgress(archive,history,{...config,version:3});
  const utility=best.artifact!=="base" && hidden.pass ? hidden.measured/1e6 : .25;
  if(Object.values(state.reserved).some(Boolean)) throw Error("unreleased reservation");
  const dispatchMoney=state.dispatches.reduce((s,d)=>s+d.money,0)/scale;
  const dispatchMs=state.dispatches.reduce((s,d)=>s+d.ms,0);
  return {utility,dispatchMoney,dispatchMs,vetoes,rounds:state.rounds.length,attempts:state.nextAttempt,votes:state.ledger.length,efficiency:(utility-.25)/used.money,regret:(regret+(limits[axis]-used[axis])*(1-utility))/limits[axis],
    hiddenPass:Number(best.artifact!=="base" && hidden.pass),hv:metrics.hv,coverage:metrics.coverage,
    verified,verifierMoney:state.ledger.length*.125,duplicateCalls,escapes,specialistJobs,merges,rejectedDuplicates:duplicate+rejectedDuplicates,duplicate:duplicate/state.nextAttempt,falseElimination:eliminated/Math.max(1,beneficial),
    synergy:synergy/Math.max(1,merges),integration:integration/Math.max(1,merges),critiques,estimatedTokens:tokens,...used};
}
