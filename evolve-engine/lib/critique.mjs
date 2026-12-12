import { requireThat } from "./canonical.mjs";

export function criticEV({probability,avoidedLoss,cost,revision}) {
  return probability*avoidedLoss-cost-revision;
}
export function selectCritic(arms,author,estimate) {
  return arms.filter(a=>a.family!==author.family && a.family!=="unknown" && a.principal!==author.principal &&
    a.model!==author.model).map(arm=>({arm,ev:criticEV(estimate(arm))})).filter(x=>x.ev>0)
    .sort((a,b)=>b.ev-a.ev)[0]?.arm ?? null;
}
export function validateCritique(value,scope) {
  requireThat(value && ["suspected_failure","unit","counterexample","recommended_test"].every(k=>
    typeof value[k]==="string" && value[k].trim() && Buffer.byteLength(value[k])<=1024) &&
    scope.some(u=>u.id===value.unit) && Number.isSafeInteger(value.confidence) &&
    value.confidence>=0 && value.confidence<=1e6,"INVALID_CRITIQUE");
  return value;
}
