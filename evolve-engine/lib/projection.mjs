import { hash } from "./canonical.mjs";
import { progress } from "./archive.mjs";
import { activeTicketIds, spending } from "./accounting.mjs";

export function projection(c,s) {
  const summary = progress(s.archive,s.history,c);
  if (c.version < 3) summary.incumbent = s.archive.admitted.find(id=>s.history[id].scalar===summary.best) ?? null;
  const x = s.history[summary.incumbent];
  const label = record => record.ticket
    ? "C" + (record.displaySeq ?? (s.tickets[record.ticket].ordinal + 1)) : "C0";
  return {schema_version:3, runKey:hash("run",[c.repo,c.runId]), runId:c.runId,
    contract:c.contractHash, mode:c.mode,rev:s.rev,phase:s.phase,reason:s.reason,round:s.round,
    endpoint:c.release.endpoint, ...summary, attempts:s.nextAttempt,
    baseline:s.archive.baseline,frontier:s.archive.front.map(id=>({id,tag:label(s.history[id])})),
    admitted:s.archive.admitted.length, tickets:Object.keys(s.tickets).length,
    vetoed:Object.values(s.tickets).filter(t=>t.reason==="HARD_VETO").length,
    candidate:x ? {artifact:x.artifact, scalar:x.scalar,vector:x.vector,tag:label(x)} : null,
    active:activeTicketIds(s).map(id => ({id,status:s.tickets[id].status,reason:s.tickets[id].reason})),
    ...spending(s),usage:s.usage,reserved:s.reserved,limits:c.limits,finalist:s.finalist,
    events:(s.outbox ?? []).slice(-100).map(({event,iteration,status,round,reason,ticket,verifier}) =>
      ({event,iteration,status,round,reason,ticket:ticket ?? null,seat:verifier?.seat ?? null,verdict:verifier?.verdict ?? null}))};
}
