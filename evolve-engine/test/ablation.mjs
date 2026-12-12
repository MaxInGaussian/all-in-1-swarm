// Paired simulation. The scheduler, reward, archive, critique gate, stopping and
// attribution are production functions. Workers and public/hidden judges are synthetic.
import { modeDefaults } from "../lib/contract.mjs";
import { schedule } from "../lib/policy.mjs";
import { admit, emptyArchive, rebuild } from "../lib/archive.mjs";
import { relativeReward } from "../lib/bandit.mjs";
import { measureProgress } from "../lib/objectives.mjs";
import { draw, sequential } from "../lib/fidelity.mjs";
import { shapley } from "../lib/crossover.mjs";
import { criticEV } from "../lib/critique.mjs";
import { proposer } from "./fixtures.mjs";
import { workerBrief } from "../lib/brief.mjs";

export const variants=["sequential","self","independent","roles","joint","union","integration","critique","fidelity","full"];

// Two subsystems have independent reliability. A request needs both. Edits
// replace a subsystem, with some chance of breaking its interface.
export function simulate(variant,axis,seed,{callTime=1/8,callCost=1/16}={}) {
  const level=variants.indexOf(variant);
  // One proposal costs one unit and takes one tick. Each evaluator invocation
  // costs 1/16 unit and takes 1/8 tick. Concurrent seats share wall time.
  const budget={money:32,time:32,calls:216};
  const config={mode:"evolve",version:3,experimentKey:String(seed),goal:"Raise end-to-end reliability",
    profile:modeDefaults("evolve",3).profile,scope:[{id:"left"},{id:"right"}],
    evaluation:{invariants:[],coords:[{id:"score",source:"combined"},{id:"left",source:"metric"},{id:"right",source:"metric"}]},
    release:{endpoint:"score",floors:{}},descriptorGroups:{left:"a",right:"b"}};
  const arms=[proposer()];
  if(level>=2) arms.push(proposer(level>=3?"structural_rewrite":"reflective_diff","challenger"));
  if(level>=9) arms.push(proposer("pareto_explore","specialist"));
  const score=([a,b])=>Math.round(a*b/1e6);
  const point=(id,values,island)=>({artifact:id,scalar:score(values),units:[],island,changedBytes:0,parents:[],
    instances:{left:values[0],right:values[1]},vector:{score:score(values),left:values[0],right:values[1]}});
  const base=[500000,500000],history={base:point("base",base,0)};
  const archive=emptyArchive("base",config);
  rebuild(archive,history,config);
  const state={history,archive,tickets:{},nextAttempt:0,dispatches:[],rounds:[]};
  const used={money:0,time:0,calls:0};
  const seen=new Set();
  let best=base,duplicate=0,eliminated=0,regret=0,tokens=0,synergy=0,integration=0,merges=0;
  const plan=()=>({panel:["judge"],need:{}});
  const feasible=()=>true;
  for(let batch=0;batch<100;batch++) {
    const width=level===0?1:2;
    const jobs=level>=4 ? schedule(config,state,arms,width,plan,feasible) :
      Array.from({length:width},(_,i)=>schedule(config,state,[arms[i%arms.length]],1,plan,feasible)[0]);
    const outputs=[];
    let elapsed=0;
    for(const [slot,action] of jobs.entries()) {
      const i=state.nextAttempt++, arm=action.arm;
      const side=arm.role==="reflective_diff"?Number(draw(seed,i,"side")>=.65):Number(arm.role==="structural_rewrite");
      const capability=arm.family==="openai"?1:.94;
      const quality=Math.round(10*capability*(.55+.45*draw(seed,i,"quality")))*100000;
      const parent=history[action.parent];
      const values=[parent.vector.left,parent.vector.right];
      values[side]=quality;
      let broken=draw(seed,i,"break")<.4;
      const key=values.join();
      duplicate+=Number(seen.has(key));
      seen.add(key);
      let money=1;
      const warning=draw(seed,i,"warning")<(broken?.85:.10);
      if(level>=7 && warning && criticEV({probability:.8,avoidedLoss:1,cost:.25,revision:.25})>0) {
        money+=.5;

        tokens+=40;
        broken=broken && draw(seed,i,"revision")<.2;
      }
      const valid=!broken && score(values)>parent.scalar;
      let calls=0;
      for(let t=1,w=0;t<=8;t++) {
        calls+=2;
        w+=Number(valid || draw(seed,i,"pair",t)>.5);
        if(level>=8 && sequential(w,t,8,50000).futile) {eliminated+=Number(valid);break;}
      }
      elapsed=Math.max(elapsed,money+calls*callTime);
      const child=point(String(i),values,action.island);
      child.parents=[parent.artifact];
      child.units=[side===0?"left":"right"];
      outputs.push({values,child,valid,side,money,calls,arm,parent,slot});
    }
    const cost={money:outputs.reduce((s,x)=>s+x.money,0),time:elapsed,calls:outputs.reduce((s,x)=>s+x.calls,0)};
    const merging=level>=5 && outputs.every(x=>x.valid) && outputs[0].parent===outputs[1].parent && outputs[0].side!==outputs[1].side;
    const conflict=merging && draw(seed,batch,"interface")<.5;
    if(merging) {
      cost.calls+=2; cost.time+=2*callTime;
      if(conflict && level>=6) {cost.money++;cost.time+=1+2*callTime;cost.calls+=2;}
    }
    cost.money+=cost.calls*callCost;
    if(used[axis]+cost[axis]>budget[axis]) {state.nextAttempt-=width;break;}
    for(const key in used) used[key]+=cost[key];
    for(const {values,valid,child,parent,arm} of outputs) {
      const id=child.artifact;
      const ticket=state.tickets[id]={id,island:child.island,ordinal:Number(id),target:"score",parents:child.parents,status:valid?"ADMITTED":"REJECTED"};
      tokens+=Math.ceil(Buffer.byteLength(workerBrief(config,ticket,arm,config.scope))/4);
      state.dispatches.push({ticket:id,ordinal:Number(id),status:"ok",arm:arm.id,ms:10,money:0,
        reward:relativeReward(valid?child:null,parent,config)});
      if(valid) {
        history[id]=child;
        admit(archive,history,config,child);
        if(score(values)>score(best)) best=values;
      }
    }
    if(merging) {
      const [a,b]=outputs;
      const union=a.values.map((x,i)=>Math.max(x,b.values[i]));
      const u=conflict?0:score(union);
      const m=conflict && level>=6 ? score(union):u;
      const credit=shapley(a.parent.scalar,a.child.scalar,b.child.scalar,u,m);
      synergy+=credit.synergy;
      integration+=credit.integration;
      merges++;
      if(m>score(best)) {
        best=union;
        const child=point("merged"+batch,union,0);
        child.parents=[a.child.artifact,b.child.artifact];
        child.units=["left","right"];
        history[child.artifact]=child;
        admit(archive,history,config,child);
      }
    }
    regret+=(1-score(best)/1e6)*cost[axis];
  }
  const metrics=measureProgress(archive,history,config);
  const utility=metrics.best/1e6;
  return {utility,efficiency:(utility-.25)/used.money,regret:(regret+(budget[axis]-used[axis])*(1-utility))/budget[axis],
    hiddenPass:Number(best.every(v=>v>=800000)),hv:metrics.hv,coverage:metrics.coverage,duplicate:duplicate/state.nextAttempt,
    falseElimination:eliminated/state.nextAttempt,synergy:synergy/Math.max(1,merges),integration:integration/Math.max(1,merges),
    estimatedTokens:tokens,...used};
}
