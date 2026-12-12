import { addNeeds,armNeed,publicNeed } from "./planning.mjs";
import { requireThat } from "./canonical.mjs";

export function criticEV({probability,avoidedLoss,cost,revision}) {
  return probability*avoidedLoss-cost-revision;
}
export function selectCritic(arms,author,estimate) {
  return arms.filter(a=>a.family!==author.family && a.family!=="unknown" && a.principal!==author.principal &&
    a.model!==author.model).map(arm=>({arm,ev:criticEV(estimate(arm))})).filter(x=>x.ev>0)
    .sort((a,b)=>b.ev-a.ev)[0]?.arm ?? null;
}
// Use completed prior rounds only. Both the critic and the revision
// must be funded before asking for an independent critique.
export function planCritique(config,state,round,arms,author,panel,cross,canFund) {
  if(!config.profile.critique) return null;
  const stats=state.dispatches.filter(d=>d.arm===author.id && d.reward!==null &&
    state.tickets[d.ticket].round<round);
  const probability=(1+stats.filter(d=>d.reward<0).length)/(2+stats.length);
  const cost=a=>a.estimateMoney/config.profile.moneyScale+a.estimateMs/config.profile.latencyScaleMs;
  const need=a=>addNeeds([armNeed(a),armNeed(author),publicNeed(config,cross)]);
  const eligible=arms.filter(a=>a.role!=="research" && !panel.includes(a.principal) && canFund(need(a)));
  const critic=selectCritic(eligible,author,a=>({probability,avoidedLoss:publicNeed(config).evalCalls*.01,
    cost:cost(a),revision:cost(author)}));
  return critic && {critic,need:need(critic)};
}

export function validateCritique(value,scope) {
  requireThat(value && ["suspected_failure","unit","counterexample","recommended_test"].every(k=>
    typeof value[k]==="string" && value[k].trim() && Buffer.byteLength(value[k])<=1024) &&
    scope.some(u=>u.id===value.unit) && Number.isSafeInteger(value.confidence) &&
    value.confidence>=0 && value.confidence<=1e6,"INVALID_CRITIQUE");
  return value;
}
