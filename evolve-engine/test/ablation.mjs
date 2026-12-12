// Paired synthetic workload. Only the proposal generator and judges know the
// two latent subsystem reliabilities. Scheduling and admission see measurements.
import { readiness,modeDefaults,publicCalls,eligibleProposer,fits,budgetAdd,budgetSub,zeroBudget } from "../lib/contract.mjs";
import { canIntegrate,escapeAllowance,schedule, recordTrust, forecastGain } from "../lib/policy.mjs";
import { expectedSeat,validateVote } from "../lib/verify.mjs";
import { duplicateReason, fundProposal, track, release } from "../lib/planning.mjs";
import { progress,materialProgress,admit, eligiblePairs, rewardReference,openingArchive,marginalContribution, qualificationRoute, emptyArchive, rebuild, endpointIncumbent, parentProbabilities } from "../lib/archive.mjs";
import { relativeReward,reward, chooseOperators } from "../lib/bandit.mjs";
import { hash,weightedDraw } from "../lib/canonical.mjs";
import { measureProgress,observedGain } from "../lib/objectives.mjs";
import { calibrationSample,draw, sequential, promote } from "../lib/fidelity.mjs";
import { qdBounds } from "../lib/descriptors.mjs";
import { mechanism,pairState,shapley } from "../lib/crossover.mjs";
import { planCritique,validateCritique } from "../lib/critique.mjs";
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
      samples:scores,first:scores[0],measured:Math.round(median(scores)),gain:Math.round(median(gains)),wins};
  }
}

export function simulate(variant,axis,seed,{callTime=1/8,callCost=1/16,mode="evolve",critique=true,family="openai",includeSpecialist=true,focusMetric=true,specialistFamily="specialist",reverseRoster=false,discount=0,estimateMs=1000,scheduler=schedule,registerIntegrators=true,review=()=>"PASS"}={}) {
  const legacy=variant==="v2", version=legacy?2:3, level=legacy?3:variants.indexOf(variant);
  const optimize=mode==="optimize";
  const {rounds,attempts,profile}=modeDefaults(mode,version);
  const config={mode,version,limits:{diffBytes:96000,rounds,attempts},experimentKey:String(seed),seed:String(seed),goal:"Raise end-to-end reliability",
    profile,scope:[{id:"left"},{id:"right"}],
    evaluation:{runner:{timeoutMs:0},verifierRunner:{timeoutMs:0},tier:"noisy-statistical",trialCount:8,alphaPublic:50000,invariants:[],coords:[{id:"score",source:"combined"},{id:"left",source:"metric"},{id:"right",source:"metric"}]},
    release:{endpoint:"score",floors:{}},descriptorGroups:{left:"a",right:"b"}};
  // Use integer thousandths for production reservations. This workload
  // has no optional archive resampling, and reviewers pass on first replay.
  config.profile.resamples=0;
  const scale=1000;
  // Price expected loss in the same units as a half-run worker budget.
  profile.moneyScale=limits.money*scale/2;
  profile.critique=critique && level>=7;
  const priced=(a)=>({...a,maxMoney:scale,maxMs:scale,estimateMs:a.family===specialistFamily ? estimateMs : scale,estimateMoney:scale-(a.family===specialistFamily?discount:0)});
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
  if(!legacy) {
    history.base.samples=[history.base.scalar];
    history.base.bounds=qdBounds(history.base.samples,config);
  }
  const archive=emptyArchive("base",config);
  rebuild(archive,history,config);
  const state={history,archive,tickets:{},nextAttempt:0,dispatches:[],rounds:[],ledger:[],reserved:zeroBudget()};
  const used={money:0,time:0,calls:0};
  let unions=0,overlaps=0,attributions=0;
  const seen=new Set([base.join()]), calibration=[], chains=new Map();
  let duplicate=0,eliminated=0,beneficial=0,regret=0,tokens=0,synergy=0,integration=0,merges=0,critiques=0;
  let vetoes=0,verified=0, specialistJobs=0, duplicateCalls=0,escapes=0;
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
        const changed=(base,child)=>["left","right"].filter((_,j)=>latent[base.artifact][j]!==latent[child.artifact][j]);
        for(const {parents,ancestor,units} of eligiblePairs(archive,history,config,changed)) {
          const rows=parents.map(id=>history[id]);
          const pair=mechanism({parents,ancestor},rows,units);
          pair.contributors=[...new Set([...pair.contributors,...parents.flatMap(id=>{
            const t=state.tickets[id];
            return [t.critic,...(t.cross?.contributors ?? [])].filter(Boolean);
          })])];
          if(pair.level===3 && level<6) continue;
          if(!integrators.some(arm=>eligibleProposer(config,arm,escape) && canIntegrate(state,arm,pair)
              && feasible([plan(arm,pair)?.need]))) continue;
          // Apply the disjoint edits to the common ancestor. On overlapping
          // units the integrator follows the stronger public measurement.
          const merged=["left","right"].map((unit,j)=>{
            const [a,b]=units.map(ids=>ids.includes(unit));
            if(!a && !b) return latent[ancestor][j];
            const source=a && (!b || rows[0].vector[unit]>=rows[1].vector[unit]) ? 0 : 1;
            return latent[parents[source]][j];
          });
          best={...pair,merged};
          break;
        }
      }
      jobs.push(...scheduler(config,state,ready.arms,width,plan,feasible,best,{adaptive:level>=9}));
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
    const outputs=jobs.map(({arm,parent:id,island,pair,escape,target},slot)=>{
      if(escape) state.escapes=++escapes;
      if(pair) {
        pairState(archive,pair.parents,"reserve");
        id=pair.parents.toSorted((a,b)=>history[b].scalar-history[a].scalar)[0];
      }
      const i=state.nextAttempt+slot,parent=history[id];
      const predictedGain=optimize ? forecastGain(config,state,arm) : null;
      // A local worker tends to edit the same subsystem. Structural workers
      // favor the other one. The third arm targets the observed bottleneck.
      const specialist=arm.family===specialistFamily;
      // An explicit subsystem brief determines the edit, even for a
      // worker outside its domain. The same off-domain ceiling applies.
      const side=pair?.level===3 ? Number(pair.overlap.includes("right") &&
        (!pair.overlap.includes("left") || parent.vector.right<parent.vector.left)) :
        ["left","right"].includes(target) ? Number(target==="right") : specialist ? Number(parent.vector.right<parent.vector.left) :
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
      // Level 3 has no executable union. The integrator makes an
      // original edit to a conflicting unit under its own capabilities.
      if(!pair || pair.level===3) values[side]=change(0);
      const screen=(v,n)=>q(score(v)+.18*(draw(seed,i,"screen",n)-.5));
      // The same validation block measures the ancestor, both parents,
      // the unedited union and (only on a pass) the final integration.
      // An overlapping pair has no independently runnable union.
      const block=v=>q(score(v)+.18*(draw(seed,i,"attribution")-.5));
      let union=null;
      if(pair?.level===1) {
        const reference=[pair.ancestor,...pair.parents].map(id=>block(latent[id]));
        union={reference,score:block(pair.merged)};
        pair.level=union.score>Math.max(...reference.slice(1)) ? 1 : 2;
      }
      let duplicate=repeated(values.join());
      seen.add(values.join());
      let money=1,calls=union?4:0,critic=null,decision=null,cheap=null;
      const screenDraft=n=>{
        if(duplicate) return false;
        calls+=3;
        cheap=screen(values,n);
        decision=level>=8 ? promote(calibration,cheap,config,i) : null;
        if(decision && !decision.promote) return false;
        if(!legacy) calls++;
        return true;
      };
      let beforeScreen=calls;
      let promoted=screenDraft(0);
      const reviewPlan=promoted && planCritique(config,state,round,ready.arms,arm,pending[slot].panel,pair,
        need=>feasible([...reservations,need]));
      if(reviewPlan) {
        critic=reviewPlan.critic;
        reservations.push(reviewPlan.need);
        track(state,pending[slot],reviewPlan.need);
        validateCritique({unit:side?"right":"left",suspected_failure:"Measured regression",
          confidence:q(Math.max(0,(parent.scalar-cheap)/180000)),counterexample:"Screen "+cheap,
          recommended_test:"Repeat public screening"},config.scope);
        const draft=values.join();
        // The reviser sees the first public screen only. No best-of-two
        // selection using a future measurement or a hidden validity flag.
        if(cheap<parent.scalar) values[side]=change(1);
        duplicate=draft!==values.join() && repeated(values.join());
        seen.add(values.join());
        beforeScreen=calls;
        promoted=screenDraft(1);
        money+=1.25;
      }
      const reviewed=Boolean(critic);
      const control=legacy && parent.scalar>history.base.scalar ? latent[id] : base;
      const result=promoted ? pairedJudge(values,control,seed,i,{early:level>=8}) : null;
      calls+=result?.calls ?? 0;
      if(union && result?.pass) {
        calls++;
        union.integrated=block(values);
      }
      if(duplicate) duplicateCalls+=calls-beforeScreen;
      const child=point(String(i),values,island,result?.measured ?? 0,pair?.parents ?? [id],pair?["left","right"]:[side===0?"left":"right"]);
      child.model=arm.model;
      child.ticket=child.artifact;
      child.author=arm.principal;
      child.round=round;
      child.ordinal=i;
      if(!result) child.vector={};
      if(result?.pass && !legacy) {
        child.samples=result.samples;
        child.bounds=qdBounds(result.samples,config);
        child.pairedGain=result.gain;
      }
      const qualified=result?.pass && qualificationRoute(reference.archive,reference.history,config,child,parent)!=="none";
      let admitted;
      ({money,calls,admitted}=settle(pending[slot],qualified,money,calls,reviewed));
      return {child,target,pair,union,critic,values,result,arm,parent,side,cheap,admitted,money,calls,reviewed,control,predictedGain,decision,duplicate};
    });
    if(!charge(outputs.reduce((s,x)=>s+x.money,0),outputs.reduce((sum,x)=>sum+x.money+x.calls*callTime,0),
      outputs.reduce((s,x)=>s+x.calls,0))) throw Error("reservation overrun");
    for(const {child,target,pair,union,critic,values,result,arm,parent,cheap,reviewed,control,predictedGain,decision,admitted,duplicate:repeated} of outputs) {
      const id=child.artifact;
      const ticket=state.tickets[id]={id,round,arm:arm.id,artifact:id,island:child.island,ordinal:state.nextAttempt++,
        target:target ?? "score",cross:pair,critic:critic?.principal,parents:child.parents,status:admitted?"ADMITTED":"REJECTED"};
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
        if(child.scalar>history[chains.get(arm.id) ?? "base"].scalar) chains.set(arm.id,id);
      }
      // Ground truth is used for diagnostics only.
      if(!repeated && score(values)>score(control)+.01) {beneficial++; eliminated+=Number(!result?.pass);}
      let amount=legacy ? reward(admitted?child:null,[parent],history.base,config) :
        relativeReward(admitted?child:null,parent,config,ticket.contribution);
      if(pair) {
        merges++;
        pairState(archive,pair.parents,result?"evaluated":"invalid");
        if(union) unions++;
        else overlaps++;
      }
      if(union && admitted) {
        attributions++;
        const credit=shapley(...union.reference,union.score,union.integrated);
        synergy+=credit.synergy;
        integration+=credit.integration;
        amount=credit.integration;
        for(const [i,source] of pair.parents.entries()) {
          const d=state.dispatches.findLast(x=>x.ticket===source);
          (d.attributions ??= []).push({ticket:id,phi:Math.round(i===0?credit.phiA:credit.phiB)});
        }
      }
      const dispatch={ticket:id,ordinal:Number(id),status:"ok",arm:arm.id,ms:scale,money:scale};
      if(reviewed) {
        state.dispatches.push({...dispatch,reward:null},
          {...dispatch,arm:critic.id,ms:250,money:250,reward:null});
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
  return {utility,unions,overlaps,attributions,dispatchMoney,dispatchMs,vetoes,rounds:state.rounds.length,attempts:state.nextAttempt,votes:state.ledger.length,efficiency:(utility-.25)/used.money,regret:(regret+(limits[axis]-used[axis])*(1-utility))/limits[axis],
    hiddenPass:Number(best.artifact!=="base" && hidden.pass),hv:metrics.hv,coverage:metrics.coverage,
    verified,verifierMoney:state.ledger.length*.125,duplicateCalls,escapes,specialistJobs,merges,rejectedDuplicates:duplicate,duplicate:duplicate/state.nextAttempt,falseElimination:eliminated/Math.max(1,beneficial),
    synergy:synergy/Math.max(1,attributions),integration:integration/Math.max(1,attributions),critiques,estimatedTokens:tokens,...used};
}
