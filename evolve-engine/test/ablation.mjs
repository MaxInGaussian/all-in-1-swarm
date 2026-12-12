// Paired synthetic workload. Only the proposal generator and judges know the
// two latent subsystem reliabilities. Scheduling and admission see measurements.
import { modeDefaults } from "../lib/contract.mjs";
import { schedule, recordTrust, forecastGain } from "../lib/policy.mjs";
import { admit, emptyArchive, rebuild, endpointIncumbent, parentProbabilities } from "../lib/archive.mjs";
import { reward, chooseOperators } from "../lib/bandit.mjs";
import { weightedDraw } from "../lib/canonical.mjs";
import { measureProgress } from "../lib/objectives.mjs";
import { draw, sequential, promote } from "../lib/fidelity.mjs";
import { shapley } from "../lib/crossover.mjs";
import { criticEV } from "../lib/critique.mjs";
import { proposer } from "./fixtures.mjs";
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
      measured:Math.round(median(scores)),gain:Math.round(median(gains)),wins};
  }
}

export function simulate(variant,axis,seed,{callTime=1/8,callCost=1/16,mode="evolve",critique=true,family="openai",includeSpecialist=true}={}) {
  const legacy=variant==="v2", version=legacy?2:3, level=legacy?3:variants.indexOf(variant);
  const optimize=mode==="optimize";
  const config={mode,version,limits:{diffBytes:96000},experimentKey:String(seed),seed:String(seed),goal:"Raise end-to-end reliability",
    profile:modeDefaults(mode,version).profile,scope:[{id:"left"},{id:"right"}],
    evaluation:{invariants:[],coords:[{id:"score",source:"combined"},{id:"left",source:"metric"},{id:"right",source:"metric"}]},
    release:{endpoint:"score",floors:{}},descriptorGroups:{left:"a",right:"b"}};
  const providers=[proposer(),proposer(optimize?"reflective_diff":"structural_rewrite","challenger"),
    proposer(optimize?"reflective_diff":"pareto_explore","specialist")];
  const arms=level<2 ? providers.filter(a=>a.family===family) :
    includeSpecialist ? providers : providers.slice(0,2);
  const point=(id,v,island,observed,parents,units)=>{
    const [left,right]=v.map((x,i)=>q(x+.06*(draw(seed,id,"metric",i)-.5)));
    return {artifact:id,scalar:observed,units,island,changedBytes:0,parents,
      instances:{left,right},vector:{score:observed,left,right}};
  };
  const history={base:point("base",base,0,250000,[],[])}, latent={base};
  const archive=emptyArchive("base",config);
  rebuild(archive,history,config);
  const state={history,archive,tickets:{},nextAttempt:0,dispatches:[],rounds:[]};
  const used={money:0,time:0,calls:0};
  const seen=new Set(), calibration=[], chains=new Map();
  let duplicate=0,eliminated=0,beneficial=0,regret=0,tokens=0,synergy=0,integration=0,merges=0,critiques=0;
  const plan=()=>({panel:["judge"],need:{}});
  const feasible=()=>true;
  const incumbent=()=>endpointIncumbent(archive,history,config);
  const charge=(money,time,calls)=>{
    const cost={money:money+calls*callCost,time,calls};
    if(used[axis]+cost[axis]>limits[axis]) return false;
    regret+=(1-score(latent[incumbent().artifact]))*cost[axis];
    for(const k of Object.keys(cost)) used[k]+=cost[k];
    return true;
  };
  // Reserve a full sealed comparison for every policy, including non-releases.
  charge(0,16*callTime,16);
  const install=(child,values,result)=>{
    if(!legacy) child.pairedGain=result.gain;
    history[child.artifact]=child;
    latent[child.artifact]=values;
    admit(archive,history,config,child);
  };
  for(let round=0;round<100;round++) {
    const width=level===0?1:2;
    const before=incumbent();
    const jobs=[];
    if(legacy) {
      for(let j=0;j<width;j++) {
        const ordinal=state.nextAttempt+j,island=ordinal%config.profile.islands;
        const forceExploit=optimize && draw(seed,ordinal,"intent")>=config.profile.exploreFraction/1e6;
        const {arm}=chooseOperators({...state,arms,historicalArms:arms,version,round,ordinal,profile:config.profile,
          inFlightArms:jobs.map(x=>x.arm.id),inFlightFamilies:jobs.map(x=>x.arm.family),forceExploit,affordable:feasible});
        const parent=forceExploit ? before.artifact : weightedDraw(parentProbabilities(archive,history,config,island),
          config.seed,ordinal,"parent",2);
        jobs.push({arm,parent,island});
      }
    } else if(level>=4) jobs.push(...schedule(config,state,arms,width,plan,feasible,null,{adaptive:level>=9}));
    else for(let j=0;j<width;j++) {
      const arm=arms[(state.nextAttempt+j)%arms.length];
      // An independent chain never inherits another family's solution.
      const parent=variant==="independent" ? (chains.get(arm.id) ?? "base") : before.artifact;
      jobs.push({arm,parent,island:j%archive.islands.length});
    }
    const maxPatchBytes=state.trust?.radius ?? config.profile.exploitMaxPatchBytes;
    const outputs=jobs.map(({arm,parent:id,island},slot)=>{
      const i=state.nextAttempt+slot,parent=history[id];
      const predictedGain=optimize ? forecastGain(config,state,arm) : null;
      // A local worker tends to edit the same subsystem. Structural workers
      // favor the other one. The third arm targets the observed bottleneck.
      const specialist=arm.family==="specialist";
      const side=specialist ? Number(parent.vector.right<parent.vector.left) :
        Number(draw(seed,i,"side")<(arm.family==="challenger"?.85:.15));
      const values=[...latent[id]];
      // Symmetric local experts specialize on opposite components. A
      // generalist can target either bottleneck, with a lower peak score.
      const domain=arm.family==="challenger"?1:0;
      const ceiling=specialist ? .9 : side===domain ? 1 : .8;
      const proposal=n=>Math.round(20*(.45+(ceiling-.45)*draw(seed,i,"proposal",n)))/20;
      // A unit reliability step models one 4 KiB replacement. Both versions
      // start with the same physical edit allowance.
      const radius=optimize ? maxPatchBytes/4096 : 1;
      const change=n=>Math.max(values[side]-radius,Math.min(values[side]+radius,proposal(n)));
      values[side]=change(0);
      const screen=(v,n)=>q(score(v)+.18*(draw(seed,i,"screen",n)-.5));
      let cheap=screen(values,0),money=1,calls=1,reviewed=false;
      // The critic sees only the noisy screen. Revisions are independent
      // draws from exactly the same worker and require a second screen.
      const risk=Math.min(1,Math.max(0,(parent.scalar-cheap)/180000));
      if(critique && level>=7 && criticEV({probability:risk,avoidedLoss:1+16*callCost,cost:.25,revision:1})>0) {
        const alternate=values.with(side,change(1));
        const check=screen(alternate,1);
        if(check>cheap) {values[side]=alternate[side];cheap=check;}
        money+=1.25; calls++; reviewed=true;
      }
      const promoted=level<8 || promote(calibration,cheap,config,i).promote;
      const control=legacy && parent.scalar>history.base.scalar ? latent[id] : base;
      const result=promoted ? pairedJudge(values,control,seed,i,{early:level>=8}) : null;
      calls+=result?.calls ?? 0;
      const child=point(String(i),values,island,result?.measured ?? 0,[id],[side===0?"left":"right"]);
      return {child,values,result,arm,parent,side,cheap,money,calls,reviewed,control,predictedGain};
    });
    if(!charge(outputs.reduce((s,x)=>s+x.money,0),Math.max(...outputs.map(x=>x.money+x.calls*callTime)),
      outputs.reduce((s,x)=>s+x.calls,0))) break;
    for(const {child,values,result,arm,parent,cheap,reviewed,control,predictedGain} of outputs) {
      const id=child.artifact;
      const ticket=state.tickets[id]={id,round,arm:arm.id,artifact:id,island:child.island,ordinal:state.nextAttempt++,
        target:"score",parents:child.parents,status:result?.pass?"ADMITTED":"REJECTED"};
      tokens+=Math.ceil(Buffer.byteLength(workerBrief(config,ticket,arm,config.scope))/4)+40*reviewed;
      critiques+=Number(reviewed);
      duplicate+=Number(seen.has(values.join()));
      seen.add(values.join());
      if(result?.calls===16) calibration.push([cheap,result.measured]);
      if(result?.pass) {
        install(child,values,result);
        if(child.scalar>history[chains.get(arm.id) ?? "base"].scalar) chains.set(arm.id,id);
      }
      // Ground truth is used for diagnostics only.
      if(score(values)>score(control)+.01) {beneficial++; eliminated+=Number(!result?.pass);}
      state.dispatches.push({ticket:id,ordinal:Number(id),status:"ok",arm:arm.id,ms:10,money:0,
        reward:reward(result?.pass?child:null,[parent],history.base,config)});
      archive.offspring[parent.artifact]=(archive.offspring[parent.artifact] ?? 0)+1;
      if(optimize && !legacy && level>=4) {
        const observed=result?.pass ? child.scalar-parent.scalar : 0;
        ticket.editBudget={maxPatchBytes};
        ticket.predictedGain=predictedGain;
        if (result) recordTrust(state,ticket,config,observed);
      }
    }
    if(level>=5 && outputs.length===2 && outputs.every(x=>x.result?.pass) && outputs[0].side!==outputs[1].side) {
      const [a,b]=outputs;
      const conflict=a.parent!==b.parent;
      const merged=a.values.with(b.side,b.values[b.side]);
      const proposed=a.child.vector[a.child.units[0]]*b.child.vector[b.child.units[0]]/1e6;
      if((!conflict || level>=6) && proposed>incumbent().scalar) {
        const result=pairedJudge(merged,base,seed,"merge"+round,{early:level>=8});
        if(charge(+conflict,+conflict+result.calls*callTime,result.calls)) {
          const m=result.measured;
          const credit=shapley(before.scalar,a.child.scalar,b.child.scalar,conflict?0:m,m);
          synergy+=credit.synergy;
          integration+=credit.integration;
          merges++;
          if(result.pass) install(point("merged"+round,merged,0,m,[a.child.artifact,b.child.artifact],["left","right"]),merged,result);
        }
      }
    }
    state.rounds.push({material:incumbent().scalar>before.scalar});
  }
  const best=incumbent(), hidden=pairedJudge(latent[best.artifact],base,seed,"release",{split:"hidden"});
  const metrics=measureProgress(archive,history,{...config,version:3});
  const utility=best.artifact!=="base" && hidden.pass ? hidden.measured/1e6 : .25;
  return {utility,efficiency:(utility-.25)/used.money,regret:(regret+(limits[axis]-used[axis])*(1-utility))/limits[axis],
    hiddenPass:Number(best.artifact!=="base" && hidden.pass),hv:metrics.hv,coverage:metrics.coverage,
    duplicate:duplicate/state.nextAttempt,falseElimination:eliminated/Math.max(1,beneficial),
    synergy:synergy/Math.max(1,merges),integration:integration/Math.max(1,merges),critiques,estimatedTokens:tokens,...used};
}
