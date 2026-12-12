import fs from "node:fs";
import path from "node:path";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  canonical, compare, hash, isHash, isId, isNatural, isRecord, requireThat, shape,
} from "./canonical.mjs";
import { budgetAdd, zeroBudget } from "./contract.mjs";

function combinations(values, count, index = 0, chosen = []) {
  if (!count) return [chosen];
  return values.slice(index, values.length - count + 1).flatMap((value, offset) =>
    combinations(values, count - 1, index + offset + 1, [...chosen, value]));
}

const seatOrder = (a, b) => a.estimateMs - b.estimateMs || a.estimateMoney - b.estimateMoney || compare(a.principal, b.principal);
const related = (reviewer, author) => reviewer.family === "unknown" || author.family === "unknown" ||
  reviewer.family === author.family;

export function selectPanel(reviewers, author, affordable = () => true) {
  const excluded = new Set([author.principal, author.critic, author.integrator, ...(author.contributors ?? [])]
    .map(x => x?.principal ?? x));
  reviewers = reviewers.filter(x => !excluded.has(x.principal));
  const external = reviewers.filter(item => !item.native && item.family !== "unknown");
  const native = reviewers.filter(item => item.native && item.principal !== author.principal);
  const families = new Set(external.map(item => item.family)).size;
  const tier = families >= 3 ? "A" : families === 2 ? "B" : families === 1 ? "B1" : "C";
  const available = external.filter(item => item.principal !== author.principal);
  const pool = tier === "B1" ? available.flatMap(item => native.map(worker => [item, worker])) :
    combinations(tier === "C" ? native : available, tier === "A" ? 3 : 2)
      .filter(panel => tier === "C" || new Set(panel.map(item => item.family)).size === panel.length);
  const plans = pool.filter(panel => new Set(panel.map(item => item.principal)).size === panel.length && affordable(panel))
    .map(panel => ({
      panel: [...panel].sort(seatOrder),
      overlaps: panel.filter(item => related(item, author)).length,
      cost: panel.reduce((sum, item) => sum + BigInt(item.estimateMoney), 0n),
      latency: panel.reduce((sum, item) => sum + BigInt(item.estimateMs), 0n),
      ids: panel.map(item => item.principal).sort(compare),
    }));
  const order = (a, b) => a === b ? 0 : a < b ? -1 : 1;
  plans.sort((a, b) => a.overlaps - b.overlaps || order(a.cost, b.cost) || order(a.latency, b.latency) ||
    compare(canonical(a.ids), canonical(b.ids)));
  return { tier, panel: plans[0]?.panel ?? [], overlaps: plans[0]?.overlaps ?? 0 };
}

export function panelBudget(panel, timeoutMs) {
  return panel.reduce((sum, item) => budgetAdd(sum, {
    evalCalls: 1, dispatches: 2, money: BigInt(item.maxMoney) * 2n,
    activeMs: BigInt(item.maxMs) * 2n + BigInt(timeoutMs),
  }), zeroBudget());
}

const briefs = [
  "Independently reproduce correctness and inspect boundary cases using the shell worker's replay receipt.",
  "Audit immutable scope, declared invariants, and evaluator and receipt integrity against the full bundle.",
  "Audit claimed improvements and trade-offs alongside immutable scope, invariants, and evidence integrity.",
];

export function reviewBrief(bundle, seat, receipt) {
  const prompt = [
    `Review bundle ${bundle} with your own fresh session.`,
    briefs[Math.min(seat, briefs.length - 1)],
    "Use verifierCwd in read-only mode. Inspect bundle/manifest.json, diff.patch, eval.json, asi/ and files/ under bundle/ and the sibling replay.json. Never open a proposer workspace.",
    `A shell worker executed Stage 0. Its separate replay receipt is ${receipt}.`,
    "Return a JSON verdict PASS, VETO, or INCOMPLETE and findings with kind, rule, unit, evidence, statement, and remedy.",
    "Use hard findings for frozen rules with reproducible evidence. Use advisory findings for style or speculative risk.",
    "Return INCOMPLETE if you cannot inspect all required evidence. Keep independent votes blind.",
  ].join("\n");
  requireThat(Buffer.byteLength(prompt) < 4000, "VERIFIER_PROMPT_LIMIT");
  return prompt;
}

export function currentVotes(state, ticket) {
  return state.ledger.filter(vote => vote.ticket === ticket.id && vote.bundle === ticket.bundle &&
    vote.planEpoch === ticket.planEpoch);
}

export function expectedSeat(state, ticket) {
  const votes = currentVotes(state, ticket);
  if (!ticket.blindPanel && votes.some(vote => vote.verdict === "VETO")) return null;
  const seat = ticket.panel.findIndex((_, index) => !votes.some(vote => vote.seat === index && (vote.verdict === "PASS" || ticket.blindPanel && vote.verdict==="VETO")));
  return seat < 0 ? null : seat;
}

export function splitRound(ledger, tickets) {
  const ids = new Set(tickets);
  const splits = new Map();
  for (const vote of ledger) {
    if (!ids.has(vote.ticket)) continue;
    const key = canonical([vote.bundle, vote.planEpoch]);
    if (!splits.has(key)) splits.set(key, []);
    splits.get(key).push(vote);
  }
  return [...splits.values()].flatMap(votes => votes.some(v => v.verdict === "PASS") && votes.some(v => v.verdict === "VETO")
    ? votes.flatMap(v => v.findings.filter(item => item.kind === "hard").map(item => item.rule)) : []);
}

const builtInRules = ["correctness", "scope", "evidence-integrity", "regression", "resource"];
export function validateVote(verdict, findings, config, replay, bundle) {
  requireThat(["PASS", "VETO", "INCOMPLETE"].includes(verdict) && Array.isArray(findings), "INVALID_VOTE");
  const rules = new Set([...builtInRules, ...config.evaluation.invariants.map(x => x.id)]);
  const unitIds = new Set(config.scope.map(x => x.id));
  const checked = findings.map(finding => {
    shape(finding, "kind rule unit evidence statement remedy", "INVALID_FINDING");
    requireThat(["hard", "advisory", "missing"].includes(finding.kind) &&
      (finding.rule === null || isId(finding.rule)) && (finding.unit === null || unitIds.has(finding.unit)) &&
      Array.isArray(finding.evidence) && finding.evidence.every(item => typeof item === "string") &&
      typeof finding.statement === "string" && typeof finding.remedy === "string", "INVALID_FINDING");
    return finding;
  });
  const hard = checked.filter(item => item.kind === "hard");
  const evidencePinned = item => item.evidence.length > 0 && item.evidence.every(ref => {
    if (ref === replay || /^counterexample:\s*\S/.test(ref)) return true;
    const m = /^(.+):([1-9]\d*)(?:-([1-9]\d*))?$/.exec(ref);
    if (!m || !bundle?.manifest.members.some(x => x.path === m[1])) return false;
    const contents = fs.readFileSync(path.join(bundle.directory, m[1]), "utf8");
    if (!contents.length) return false;
    const lines = contents.replace(/\n$/, "").split("\n");
    return +m[2] <= +(m[3] ?? m[2]) && +(m[3] ?? m[2]) <= lines.length;
  });
  const blocking = hard.every(item => rules.has(item.rule) && item.statement.trim() && evidencePinned(item));
  if (verdict === "VETO" && (!hard.length || !blocking) ||
      verdict === "PASS" && (hard.length || checked.some(item => item.kind === "missing"))) {
    return { verdict: "INCOMPLETE", findings: checked };
  }
  return { verdict, findings: checked };
}

export const responseHash = value => hash("worker-response", value);
export function signDispatch(key, receipt) {
  return createHmac("sha256", Buffer.from(key, "hex")).update(canonical(receipt)).digest("hex");
}

export function authenticateDispatch(key, envelope, expectation) {
  requireThat(isRecord(envelope), "MISSING_DISPATCH_RECEIPT", undefined, 4);
  shape(envelope, "operation principal model startMs endMs money status response mac", "INVALID_DISPATCH_RECEIPT");
  const { mac, ...receipt } = envelope;
  requireThat(isHash(mac) && timingSafeEqual(Buffer.from(mac, "hex"), Buffer.from(signDispatch(key, receipt), "hex")) &&
    receipt.operation === expectation.operation && receipt.principal === expectation.worker.principal &&
    receipt.model === expectation.worker.model && receipt.response === responseHash(expectation.response) &&
    isNatural(receipt.startMs) && isNatural(receipt.endMs) && receipt.endMs >= receipt.startMs &&
    isNatural(receipt.money) && ["ok", "invalid", "infra"].includes(receipt.status),
  "UNAUTHENTICATED_DISPATCH", undefined, 4);
  const elapsed = receipt.endMs - receipt.startMs;
  requireThat(elapsed <= expectation.worker.maxMs && receipt.money <= expectation.worker.maxMoney,
    "DISPATCH_LIMIT_EXCEEDED", undefined, 5);
  return { status: receipt.status, ms: elapsed, money: receipt.money };
}

export const verifierOperation = (ticket, seat, retry) =>
  hash("verifier-dispatch", [ticket.id, ticket.bundle, ticket.planEpoch, seat, retry]);

// A successful replay is the handoff boundary. Reserve against the
// original readiness epoch even when a later preflight changes prices.
export function issueReview(state,replay,retry,worker) {
  const {ticket,bundle,planEpoch,seat,evaluation:receipt}=replay;
  const id=verifierOperation({id:ticket,bundle,planEpoch},seat,retry);
  const operations=state.reviewOperations ??= {};
  return operations[id] ??= {id,ticket,bundle,planEpoch,seat,retry,receipt,principal:worker.principal,
    reserved:{money:worker.maxMoney,activeMs:worker.maxMs,dispatches:1},status:"pending"};
}

export function researchCard(card) {
  if (!isRecord(card) || Object.keys(card).length !== 4 ||
    !["technique", "source", "locator", "hypothesis"].every(key => typeof card[key] === "string" && card[key].trim()) ||
    Buffer.byteLength(canonical(card)) > 4096) return null;
  try {
    const source = new URL(card.source);
    return ["https:", "http:"].includes(source.protocol) && !source.username && !source.password ? card : null;
  } catch {
    return null;
  }
}
