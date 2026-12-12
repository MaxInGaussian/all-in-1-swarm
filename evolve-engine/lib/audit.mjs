import { canonical, compare, hash, requireThat } from "./canonical.mjs";
import { budgetAdd, fits, zeroBudget } from "./contract.mjs";
import { authenticateDispatch, issueReview, researchCard, selectPanel, validateVote, signDispatch, verifierOperation } from "./verify.mjs";
import { replayPassed } from "./evaluate.mjs";
import { relativeReward } from "./bandit.mjs";
import { shapley } from "./crossover.mjs";
import { checkLedger, reconcileReviewBudget } from "./accounting.mjs";

// The MAC also binds cancellations, reservation changes and interrupted
// evaluator charges, for which there is no completed worker response.
export function stateMac(key, state) {
  const {authentication, ...body}=state;
  return signDispatch(key,["engine-state-v3",body]);
}

// Unversioned authenticated snapshots came from two different v3 writers.
// Only the earlier one predates explicit readiness attestations.
export const POLICY_REVISION=5;
function rewardRevision(state) {
  return state.policyRevision ?? (state.readiness[0].arms.every(a=>a.state===undefined) ? 1 : 2);
}

// Called only inside the writer lock after the original MAC, receipts,
// accounting and revision-specific rewards have passed verification.
export function migratePolicy(store,config,state) {
  if(config.version!==3 || state.policyRevision===POLICY_REVISION) return;
  const source=rewardRevision(state);
  const history=state.policyHistory ?? [state.previousPolicyRevision].filter(Number.isInteger);
  state.policyHistory=[...history,source];
  state.previousPolicyRevision=source;
  state.policyRevision=POLICY_REVISION;
  // A revision-4 writer could already have truncated the original hop.
  // Discard mixed estimates when their provenance is incomplete.
  const resetTrust=state.policyHistory.some(rev=>rev<3) ||
    (source===4 && history.includes(3));
  if(resetTrust) delete state.trust;
  if(source<4) {
    state.calibration=[];
    recoverReviewOperations(store,state);
    reconcileReviewBudget(config,state);
  }
  for(const ticket of Object.values(state.tickets)) {
    if(resetTrust) delete ticket.observedGain;
    if(source<4) ticket.calibration=[];
    if(source===1 && (ticket.status==="SELECTED" || ticket.status==="CRITIQUING"))
      ticket.requiresPreflight=true;
  }
  for(const x of Object.values(state.history)) if(x.ticket && state.tickets[x.ticket])
    x.ordinal=state.tickets[x.ticket].ordinal;
  checkLedger(config,state);
  deriveRewards(config,state,true);
}

function recoverReviewOperations(store,state) {
  // Old writers cached each dispatched brief by request ID. Those
  // authenticated result hashes retain the original reviewer and retry
  // even when the ticket now references a replacement panel.
  const issued=new Map();
  for(const request of Object.values(state.requests)) {
    const result=store.json(request.resultHash);
    if(result?.operation && result.reviewer && result.passed) issued.set(result.operation,result);
  }
  for(const r of state.replays.filter(r=>r.passed)) {
    const votes=state.ledger.filter(v=>v.receipt===r.evaluation);
    const t=state.tickets[r.ticket];
    for(let retry=0;retry<2;retry++) {
      const id=verifierOperation({id:r.ticket,bundle:r.bundle,planEpoch:r.planEpoch},r.seat,retry);
      const handoff=issued.get(id);
      if(!votes[retry] && !handoff && retry>0) continue;
      const current=t.status==="VERIFYING" && r.planEpoch===t.planEpoch;
      const principal=votes[retry]?.principal ?? handoff?.reviewer.principal ?? (current ? t.panel[r.seat] : null);
      const worker=state.readiness.find(e=>e.epoch===r.planEpoch).reviewers.find(w=>w.principal===principal);
      requireThat(worker && (!handoff || handoff.receipt===r.evaluation),"UNKNOWN_HISTORICAL_HANDOFF",
        "Cannot recover the original reviewer price. Preserve this run for inspection.",3);
      const op=issueReview(state,r,retry,worker);
      if(votes[retry]) op.status="settled";
      else if(!current && op.status==="pending") {
        op.status="charged";
        state.usage=budgetAdd(state.usage,op.reserved);
        state.clock.activeMs=state.usage.activeMs;
      }
    }
  }
}

export function deriveRewards(config,state,settle=false) {
  const revision=rewardRevision(state);
  const rewards=new Map();
  const attributions=new Map();
  const proposer=t=>{
    const own=d=>d.ticket===t.id && d.arm===t.arm;
    // A superseded draft lost at the original proposal, even if its
    // speculative revision had already been handed off.
    return t.duplicateDraft ? state.dispatches.find(own) : state.dispatches.findLast(own);
  };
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

function checkReplays(store,config,state) {
  const evidence=new Map();
  for(const r of state.replays) {
    const record=store.readReceipt(r.evaluation);
    requireThat(["ticket","bundle","planEpoch","seat","environment","runner","passed"].every(k=>record[k]===r[k]) &&
      record.environment===config.environment && record.runner===hash("runner",config.evaluation.verifierRunner) &&
      (r.error===undefined || r.error===record.error),"REPLAY_DRIFT",undefined,3);
    const t=state.tickets[r.ticket],x=t?.superseded ?? state.history[t?.artifact];
    requireThat(t?.bundle===r.bundle && x?.bundle===r.bundle,"REPLAY_DRIFT",undefined,3);
    const {manifest}=store.bundle(r.bundle);
    requireThat(manifest.ticket===t.id && manifest.artifact===x.artifact && manifest.eval===x.eval &&
      manifest.snapshot===x.snapshot,"BUNDLE_EVAL_MISMATCH",undefined,3);
    const execution=store.readReceipt(record.evaluation);
    const passed=replayPassed({store,config,inputs:config.evaluation.rubric?store.inputs():null},x,store.readReceipt(x.eval),execution);
    requireThat(record.passed===passed && record.error===(execution.error ?? (passed?null:"REPLAY_MISMATCH")),
      "REPLAY_DRIFT",undefined,3);
    if(record.error==="REPLAY_MISMATCH") requireThat(t.status!=="ADMITTED" && !state.archive.admitted.includes(t.artifact),"REPLAY_CONTRADICTION",
      "An earlier replay contradicted this admission. Preserve the evidence and start a new run.",3);
    evidence.set(r.evaluation,r);
  }
  return evidence;
}

// An authentic state can still contain decisions made by an obsolete
// writer. Reconstruct the quorum instead of trusting its terminal label.
function checkAdmissions(state) {
  for(const t of Object.values(state.tickets)) {
    if(t.status!=="ADMITTED") continue;
    const x=state.history[t.artifact];
    const votes=state.ledger.filter(v=>v.bundle===t.bundle);
    const epoch=n=>state.readiness.find(r=>r.epoch===n);
    const principals=state.dispatches.filter(d=>d.ticket===t.id)
      .map(d=>epoch(d.epoch).arms.find(a=>a.id===d.arm).principal);
    const author={principal:x.author,critic:t.critic,contributors:[...principals,...t.exclusions ?? [],...t.cross?.contributors ?? []]};
    const panel=selectPanel(epoch(t.planEpoch).reviewers,author,p=>p.length===t.panel.length &&
      p.every(w=>t.panel.includes(w.principal)));
    requireThat(x.ticket===t.id && x.bundle===t.bundle && x.status==="ADMITTED" && panel.panel.length &&
      !votes.some(v=>v.verdict==="VETO") && t.panel.every((principal,seat)=>
        votes.filter(v=>v.ticket===t.id && v.planEpoch===t.planEpoch && v.seat===seat &&
          v.principal===principal && v.verdict==="PASS").length===1),"UNVERIFIED_ADMISSION",t.id,3);
  }
  if(state.finalist) requireThat(state.finalist!==state.archive.baseline &&
    state.archive.admitted.includes(state.finalist),"UNVERIFIED_ADMISSION",state.finalist,3);
  for(const id of state.archive.admitted)
    requireThat(id===state.archive.baseline || state.tickets[state.history[id]?.ticket]?.status==="ADMITTED",
      "UNVERIFIED_ADMISSION",id,3);
}

export function auditState(store,config,state,key) {
  requireThat(state.schema_version===3 && config.schema_version===3,"SCHEMA_DRIFT",undefined,3);
  requireThat(state.authentication,"MISSING_AUDIT_EVIDENCE","No authenticated v3 snapshot. Preserve this run for inspection and start a new run.",3);
  requireThat([undefined,3,4,POLICY_REVISION].includes(state.policyRevision),"UNKNOWN_POLICY_REVISION",undefined,3);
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
  const evidence=checkReplays(store,config,state);
  const attempts=new Map(),settled=new Set();
  for(const vote of state.ledger) {
    const {dispatch,response}=store.readReceipt(vote.proof,true);
    const worker=epoch(vote.planEpoch)?.reviewers.find(w=>w.principal===vote.principal);
    const seat=canonical([vote.ticket,vote.planEpoch,vote.seat]);
    const retry=attempts.get(seat) ?? 0;
    const operation=verifierOperation({id:vote.ticket,bundle:vote.bundle,planEpoch:vote.planEpoch},vote.seat,retry);
    requireThat(worker,"UNKNOWN_REVIEWER",undefined,3);
    const cost=authenticateDispatch(key,dispatch,{operation,worker,response});
    requireThat(cost.money===vote.money && cost.ms===vote.ms,"DISPATCH_DRIFT",undefined,3);
    const replay=evidence.get(vote.receipt);
    const decision=validateVote(cost.status==="ok"?response.verdict:"INCOMPLETE",
      cost.status==="ok"?response.findings:[],config,vote.receipt,store.bundle(vote.bundle));
    requireThat(replay?.passed && ["ticket","bundle","planEpoch","seat"].every(k=>vote[k]===replay[k] && vote[k]===response[k]) &&
      response.receipt===vote.receipt && decision.verdict===vote.verdict && canonical(decision.findings)===canonical(vote.findings),
      "VOTE_DRIFT",undefined,3);
    if(state.policyRevision>=4 || state.reviewOperations) {
      const op=state.reviewOperations?.[operation];
      requireThat(op?.status==="settled" && op.principal===vote.principal && op.receipt===vote.receipt,"REVIEW_DRIFT",undefined,3);
      settled.add(operation);
    }
    workerCost(cost);
    attempts.set(seat,retry+1);
  }
  checkAdmissions(state);
  for(const [id,op] of Object.entries(state.reviewOperations ?? {})) {
    const t=state.tickets[op.ticket],r=evidence.get(op.receipt);
    const worker=epoch(op.planEpoch)?.reviewers.find(w=>w.principal===op.principal);
    requireThat(worker && r?.passed && ["ticket","bundle","planEpoch","seat"].every(k=>op[k]===r[k]) &&
      id===op.id && id===verifierOperation({id:t.id,bundle:op.bundle,planEpoch:op.planEpoch},op.seat,op.retry) &&
      canonical(op.reserved)===canonical({dispatches:1,money:worker.maxMoney,activeMs:worker.maxMs}),"REVIEW_DRIFT",id,3);
    if(op.status==="charged") charge(op.reserved);
    else if(op.status==="pending") requireThat(t.status==="VERIFYING" && t.planEpoch===op.planEpoch &&
      t.panel[op.seat]===op.principal && fits(op.reserved,t.reservation),"REVIEW_RESERVATION_DRIFT",id,3);
    else requireThat(op.status==="settled" && settled.has(id),"REVIEW_DRIFT",id,3);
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
