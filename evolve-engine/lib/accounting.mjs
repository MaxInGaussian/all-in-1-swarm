import { requireThat, record } from "./canonical.mjs";
import { BUDGET_KEYS, budgetAdd, budgetSub, fits, zeroBudget } from "./contract.mjs";

export function activeTicketIds(state) {
  return Object.values(state.tickets).filter(t => ["SELECTED","EVALUATING","VERIFYING","CRITIQUING"].includes(t.status))
    .sort((a,b) => a.ordinal - b.ordinal).map(t => t.id);
}

export function syncActive(state) {
  const ids = activeTicketIds(state);
  state.activeTicket = ids[0] ?? null;
  if (ids.length > 1) state.activeTickets = ids;
  else delete state.activeTickets;
  if (state.phase === "WAITING_VERIFIER" && ids.some(id => state.tickets[id].status === "SELECTED")) state.phase = "ACTIVE";
}

export function checkLedger(config, state) {
  syncActive(state);
  const hidden = ["NO_RELEASE","NO_FINALIST","RELEASE_READY","APPLIED"].includes(state.phase)
    ? zeroBudget() : config.limits.hiddenReserve;
  const reserved = activeTicketIds(state).reduce((acc,id) => budgetAdd(acc,state.tickets[id].reservation), hidden);
  requireThat(BUDGET_KEYS.every(k => reserved[k] === state.reserved[k] && state.usage[k] >= 0)
    && fits(budgetAdd(reserved,state.usage), config.limits), "RESERVATION_DRIFT", undefined, 3);
}

// Once handed off, a missing response is not evidence of zero spend.
// Call before releasing the rest of this ticket's reservation.
export function abandonReviews(tx,ticket) {
  for(const op of Object.values(tx.state.reviewOperations ?? {})) {
    if(op.ticket!==ticket.id || op.status!=="pending") continue;
    tx.charge(op.reserved);
    op.status="charged";
  }
}

// A legacy writer could release an issued handoff when refreshing a
// panel, then reserve its replacement against the same funds. After
// reconstructing spending, relinquish only revocable plans, newest first.
// Resume can fund them again against current readiness and actual room.
export function reconcileReviewBudget(config,state) {
  const funded=()=>fits(budgetAdd(state.usage,state.reserved),config.limits);
  if(funded()) return;
  const checkSpend=()=>requireThat(fits(state.usage,config.limits),"HISTORICAL_BUDGET_EXCEEDED",
    "Recorded spending exceeds the frozen budget. Preserve this run for inspection.",3);
  checkSpend();
  const tx={state,charge(amount){state.usage=budgetAdd(state.usage,amount);}};
  for(const id of activeTicketIds(state).reverse()) {
    const ticket=state.tickets[id];
    if(ticket.status!=="VERIFYING" || state.leases?.[id]) continue;
    abandonReviews(tx,ticket);
    state.clock.activeMs=state.usage.activeMs;
    checkSpend();
    state.reserved=budgetSub(state.reserved,ticket.reservation);
    ticket.reservation=zeroBudget();
    ticket.panel=[];
    ticket.reason="WAITING_VERIFIER";
    if(state.phase==="ACTIVE") state.phase="WAITING_VERIFIER";
    if(funded()) break;
  }
}

export function spending(state) {
  const byProvider=record(),byBillingPool=record();
  function add(worker,charge) {
    for(const [table,key] of [[byProvider,worker.provider],[byBillingPool,worker.billingPool || worker.provider]]) {
      const row=table[key] ??= {dispatches:0,money:0,activeMs:0};
      row.dispatches++;
      row.money+=charge.money ?? 0;
      row.activeMs+=charge.ms ?? 0;
    }
  }
  for(const d of state.dispatches) {
    if(d.status==="pending" || state.version===3 && !d.proof && !d.cancelledCharge) continue;
    add(state.readiness.find(r=>r.epoch===d.epoch).arms.find(a=>a.id===d.arm),d);
  }
  for(const vote of state.ledger) {
    const worker=state.readiness.find(r=>r.epoch===vote.planEpoch)?.reviewers.find(w=>w.principal===vote.principal);
    if(worker && vote.money!=null) add(worker,vote);
  }
  for(const op of Object.values(state.reviewOperations ?? {})) if(op.status==="charged") {
    const worker=state.readiness.find(r=>r.epoch===op.planEpoch).reviewers.find(w=>w.principal===op.principal);
    add(worker,{money:op.reserved.money,ms:op.reserved.activeMs});
  }
  // Older receipts didn't persist per-seat spending.
  const rows=Object.values(byProvider);
  const money=state.usage.money-rows.reduce((s,x)=>s+x.money,0);
  const dispatches=state.usage.dispatches-rows.reduce((s,x)=>s+x.dispatches,0);
  if(money>0 || dispatches>0) byProvider.unattributed=byBillingPool.unattributed={money,dispatches,activeMs:0};
  return {byProvider,byBillingPool};
}
