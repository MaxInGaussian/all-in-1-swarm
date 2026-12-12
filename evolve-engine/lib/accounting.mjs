import { requireThat } from "./canonical.mjs";
import { BUDGET_KEYS, budgetAdd, fits, zeroBudget } from "./contract.mjs";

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
