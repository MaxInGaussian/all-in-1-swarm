import { canonical, compare, requireThat } from "./canonical.mjs";
import { budgetAdd, zeroBudget } from "./contract.mjs";
import { authenticateDispatch, researchCard, signDispatch, verifierOperation } from "./verify.mjs";
import { relativeReward } from "./bandit.mjs";
import { shapley } from "./crossover.mjs";
import { checkLedger } from "./accounting.mjs";

// The MAC also binds cancellations, reservation changes and interrupted
// evaluator charges, for which there is no completed worker response.
export function stateMac(key, state) {
  const {authentication, ...body}=state;
  return signDispatch(key,["engine-state-v3",body]);
}

// Unversioned authenticated snapshots came from two different v3 writers.
// Only the earlier one predates explicit readiness attestations.
export const POLICY_REVISION=3;
function rewardRevision(state) {
  return state.policyRevision ?? (state.readiness[0].arms.every(a=>a.state===undefined) ? 1 : 2);
}

// Called only inside the writer lock after the original MAC, receipts,
// accounting and revision-specific rewards have passed verification.
export function migratePolicy(config,state) {
  if(config.version!==3 || state.policyRevision!=null) return;
  state.previousPolicyRevision=rewardRevision(state);
  state.policyRevision=POLICY_REVISION;
  state.calibration=[];
  for(const ticket of Object.values(state.tickets)) {
    ticket.calibration=[];
    if(state.previousPolicyRevision===1 && (ticket.status==="SELECTED" || ticket.status==="CRITIQUING"))
      ticket.requiresPreflight=true;
  }
  for(const x of Object.values(state.history)) if(x.ticket && state.tickets[x.ticket])
    x.ordinal=state.tickets[x.ticket].ordinal;
  deriveRewards(config,state,true);
}

export function deriveRewards(config,state,settle=false) {
  const revision=rewardRevision(state);
  const rewards=new Map();
  const attributions=new Map();
  const proposer=t=>state.dispatches.findLast(d=>d.ticket===t.id && d.arm===t.arm);
  for (const t of Object.values(state.tickets)) {
    const worker=proposer(t);
    if (!worker?.proof || worker.status==="infra") continue;
    const finished=["ADMITTED","REJECTED","REPAIRABLE","INCOMPLETE"].includes(t.status);
    if (!finished) continue;
    const x=state.history[t.artifact];
    if (t.status==="INCOMPLETE" && (!Number.isSafeInteger(x?.scalar) ||
        /^(EVALUATOR_|RUNNER_|PROVIDER_|INTERRUPTED|INVALID_(JSON|EVALUATOR|RUBRIC)|MISSING_)/.test(t.reason))) continue;
    const parent=t.parents.map(id=>state.history[id]).sort((a,b)=>b.scalar-a.scalar || compare(a.artifact,b.artifact))[0];
    const scored=t.status==="ADMITTED" || revision<3 && t.status==="INCOMPLETE" ? x : null;
    const amount=relativeReward(scored,parent,config,t.contribution,{paired:revision!==1});
    rewards.set(worker.id,amount);
    const researchers=state.dispatches.filter(d=>d.ticket===t.id &&
      (t.researchDispatch===d.id || t.researchDispatches?.includes(d.id)));
    for(const r of researchers) if (r.card) rewards.set(r.id,amount>0 ? Math.round(amount/(researchers.length+1)) : 0);
    if (t.status==="ADMITTED" && t.cross?.score!=null && (revision===1 || t.cross.correct!==false)) {
      const credit=shapley(...t.cross.reference,t.cross.score,x.attributionScore ?? x.scalar);
      for(const k of ["phiA","phiB"]) credit[k]=Math.round(credit[k]);
      if(settle) t.credit=credit;
      else requireThat(canonical(credit)===canonical(t.credit),"REWARD_DRIFT",undefined,3);
      rewards.set(worker.id,Math.max(-1e6,Math.min(1e6,credit.integration)));
      for(const [i,id] of t.parents.entries()) {
        const source=state.tickets[state.history[id].ticket];
        if (!source) continue;
        const original=proposer(source);
        if(!attributions.has(original.id)) attributions.set(original.id,[]);
        attributions.get(original.id).push({ticket:t.id,phi:i===0?credit.phiA:credit.phiB});
      }
    }
  }
  const ordered=rows=>[...(rows ?? [])].sort((a,b)=>compare(a.ticket,b.ticket));
  for(const d of state.dispatches) {
    const expected=rewards.get(d.id) ?? (d.status==="invalid" && d.id!==state.tickets[d.ticket].criticOperation && d.arm!==state.tickets[d.ticket].arm ? 0 : null);
    if(settle) {
      d.reward=expected;
      if(attributions.has(d.id)) d.attributions=ordered(attributions.get(d.id));
      else delete d.attributions;
      continue;
    }
    requireThat(d.reward===expected && canonical(ordered(d.attributions))===canonical(ordered(attributions.get(d.id))),
      "REWARD_DRIFT",d.id,3);
  }
}

export function auditState(store,config,state,key) {
  requireThat(state.schema_version===3 && config.schema_version===3,"SCHEMA_DRIFT",undefined,3);
  requireThat(state.authentication,"MISSING_AUDIT_EVIDENCE","No authenticated v3 snapshot. Preserve this run for inspection and start a new run.",3);
  requireThat(state.policyRevision===undefined || state.policyRevision===POLICY_REVISION,"UNKNOWN_POLICY_REVISION",undefined,3);
  let usage=zeroBudget();
  const charge=amount=>{ usage=budgetAdd(usage,amount); };
  const workerCost=d=>charge({dispatches:1,money:d.money,activeMs:d.ms});
  const epoch=n=>state.readiness.find(r=>r.epoch===n);
  for (const item of state.dispatches) {
    const worker=epoch(item.epoch)?.arms.find(a=>a.id===item.arm);
    requireThat(worker,"UNKNOWN_ARM",undefined,3);
    if (!item.proof) {
      requireThat(["pending","infra"].includes(item.status),"MISSING_DISPATCH_RECEIPT",undefined,3);
      if (item.cancelledCharge) workerCost({money:worker.maxMoney,ms:worker.maxMs});
      continue;
    }
    const {dispatch,response}=store.readReceipt(item.proof,true);
    const measured=authenticateDispatch(key,dispatch,{operation:item.id,worker,response});
    if(worker.role==="research" && measured.status==="ok" && !researchCard(response.card)) measured.status="invalid";
    requireThat(item.money===measured.money && item.ms===measured.ms && item.status===measured.status,
      "DISPATCH_DRIFT",item.id,3);
    workerCost(measured);
  }
  const attempts=new Map();
  for(const vote of state.ledger) {
    const {dispatch,response}=store.readReceipt(vote.proof,true);
    const worker=epoch(vote.planEpoch)?.reviewers.find(w=>w.principal===vote.principal);
    const seat=canonical([vote.ticket,vote.planEpoch,vote.seat]);
    const retry=attempts.get(seat) ?? 0;
    const operation=verifierOperation({id:vote.ticket,bundle:vote.bundle,planEpoch:vote.planEpoch},vote.seat,retry);
    requireThat(worker,"UNKNOWN_REVIEWER",undefined,3);
    const cost=authenticateDispatch(key,dispatch,{operation,worker,response});
    requireThat(cost.money===vote.money && cost.ms===vote.ms,"DISPATCH_DRIFT",undefined,3);
    workerCost(cost);
    attempts.set(seat,retry+1);
  }
  for (const record of state.directCharges ?? []) {
    if(record.receipt) store.readReceipt(record.receipt,record.private);
    charge(record.actual);
  }
  for (const op of state.operations ?? []) {
    const evidence=store.readReceipt(op.receipt,op.private);
    requireThat(evidence.lease===op.id && canonical(op.actual)===canonical(evidence.actual) &&
      evidence.receipts.length===op.actual.evalCalls,"OPERATION_DRIFT",undefined,3);
    for(const id of evidence.receipts) store.readReceipt(id,op.private);
    charge(evidence.actual);
  }
  requireThat(canonical(usage)===canonical(state.usage) && usage.activeMs===state.clock.activeMs,"USAGE_DRIFT",undefined,3);
  deriveRewards(config,state);
  requireThat(stateMac(key,state)===state.authentication,"STATE_AUTHENTICATION_FAILED",undefined,3);
  checkLedger(config,state);
}
