import { executionKey, hash, requireThat } from "./canonical.mjs";
import { budgetAdd, fits, zeroBudget } from "./contract.mjs";
import { abandonReviews, syncActive } from "./accounting.mjs";

export class EvaluationLease {
  constructor(tx,ticket,need,execute,settle,owner) {
    const s = tx.state, c = tx.store.config();
    const key = ticket?.id ?? "hidden";
    const leases = s.leases ??= {};
    requireThat(!leases[key] && !Object.values(leases).some(x=>x.request===tx.requestId),"BUSY",undefined,3);
    requireThat(fits(need,ticket?.reservation ?? c.limits.hiddenReserve),"UNFUNDED_PATH",undefined,5);
    const id = executionKey(c,tx.requestId);
    const lease = leases[key] = {id,owner,need,request:tx.requestId,inputHash:tx.inputHash,started:Date.now(),
      binding:hash("binding",[s.config,key,ticket?.artifact ?? s.finalist,ticket?.planEpoch ?? null])};
    Object.assign(this,{tx,key,lease,execute,settle,actual:zeroBudget(),receipts:[]});
  }

  invoke(need,isPrivate,run) {
    requireThat(fits(budgetAdd(this.actual,need),this.lease.need),"LEASE_LIMIT",undefined,5);
    const {actual,result} = run();
    requireThat(fits(actual,need),"LEASE_OVERRUN",undefined,5);
    this.actual=budgetAdd(this.actual,actual);
    const receipt=this.tx.store.receipt(result,isPrivate);
    this.receipts.push(receipt);
    return {receipt,result};
  }

  run() {
    this.tx.running=this;
    const output=this.execute();
    this.receipt=this.tx.store.receipt({lease:this.lease.id,actual:this.actual,receipts:this.receipts,
      output:JSON.parse(JSON.stringify(output))},this.key==="hidden");
  }

  finish(tx) {
    const state=tx.state, ticket=state.tickets[this.key];
    const live=state.leases?.[this.key];
    requireThat(live?.id===this.lease.id && live.inputHash===tx.inputHash &&
      live.binding===hash("binding",[state.config,this.key,ticket?.artifact ?? state.finalist,ticket?.planEpoch ?? null]),
      "STALE_LEASE",undefined,3);
    const record=tx.store.readReceipt(this.receipt,this.key==="hidden");
    requireThat(record.lease===live.id && fits(record.actual,live.need),"LEASE_OVERRUN",undefined,5);
    delete state.leases[this.key];
    tx.charge(record.actual);
    const now=Date.now();
    const elapsed=now-live.started;
    state.clock.wallMs=(state.clock.wallMs ?? 0)+Math.max(0,now-Math.max(state.clock.observedUtcMs,live.started));
    state.clock.observedUtcMs=Math.max(state.clock.observedUtcMs,now);
    (state.operations ??= []).push({id:live.id,actual:record.actual,wallMs:Math.max(0,elapsed),receipt:this.receipt,private:this.key==="hidden"});
    tx.cache=this.tx.cache;
    return this.settle(record.output,state,ticket,state.history[ticket?.artifact ?? state.finalist],tx);
  }
}

export function recoverLeases(tx,exited) {
  const s=tx.state;
  let recovered=false;
  for (const [id,lease] of Object.entries(s.leases ?? {})) {
    if (!exited(lease.owner)) continue;
    recovered=true;
    const ticket=s.tickets[id];
    tx.directCharge(lease.need);
    if (ticket) {
      abandonReviews(tx,ticket);
      tx.release(ticket.reservation);
      Object.assign(ticket,{reservation:zeroBudget(),status:"INCOMPLETE",reason:"INTERRUPTED_OPERATION"});
      if (ticket.artifact) s.history[ticket.artifact].status="INCOMPLETE";
      for(const d of s.dispatches.filter(x=>x.ticket===id && x.status==="pending")) d.status="infra";
      if (ticket.pairKey) s.archive.pairStates[ticket.pairKey]="ELIGIBLE";
    } else {
      tx.release(lease.need);
      s.phase="NO_RELEASE";
      s.reason="INTERRUPTED_HIDDEN_RELEASE";
    }
    delete s.leases[id];
    syncActive(s);
  }
  return recovered;
}
