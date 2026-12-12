import { budgetAdd, budgetSub, fits, product, publicCalls, zeroBudget } from "./contract.mjs";
import { panelBudget, selectPanel } from "./verify.mjs";

export const armNeed = arm => ({ dispatches: 1, money: arm.maxMoney, activeMs: arm.maxMs });
export const addNeeds = needs => needs.reduce(budgetAdd, zeroBudget());
export const calls = (number, runner) => ({ evalCalls: number, activeMs: product(number, runner.timeoutMs) });
const attributionCalls = config => config.evaluation.rubric ? 2 : 1;
const extraMeasurement = (config,cross) => cross && cross.level!==3 && config.evaluation.tier!=="deterministic";
export const publicNeed = (config,cross) => calls(publicCalls(config) +
  (extraMeasurement(config,cross) ? attributionCalls(config) : 0), config.evaluation.runner);
export const unionNeed = config => calls(attributionCalls(config)*(config.evaluation.tier==="deterministic" ? 1 : 4),
  config.evaluation.runner);
export const track = (state, ticket, amount) => {
  state.reserved = budgetAdd(state.reserved, amount);
  ticket.reservation = budgetAdd(ticket.reservation, amount);
};
export function release(tx, ticket, amount = ticket.reservation) {
  tx.release(amount);
  ticket.reservation = budgetSub(ticket.reservation, amount);
}
export function fundPanel(config, reviewers, author, room, initial = zeroBudget()) {
  const timeout = config.evaluation.verifierRunner.timeoutMs;
  if (!fits(initial, room)) return null;
  const possible = selectPanel(reviewers, author);
  if (!possible.panel.length) return config.version===3 ? null : { ...possible, need: initial };
  const allowed = selectPanel(reviewers, author,
    panel => fits(budgetAdd(initial, panelBudget(panel, timeout)), room));
  return allowed.panel.length ? { ...allowed, need: budgetAdd(initial, panelBudget(allowed.panel, timeout)) } : null;
}

export function fundProposal(config,reviewers,arm,pair,room) {
  const need=addNeeds([publicNeed(config,pair),armNeed(arm),...(pair?.level===1?[unionNeed(config)]:[])]);
  return fundPanel(config,reviewers,{...arm,contributors:pair?.contributors},room,need);
}

export function duplicateReason(artifact,prior,original,reason) {
  return reason ?? (prior && original!==artifact ? "EXACT_DUPLICATE" : null);
}
