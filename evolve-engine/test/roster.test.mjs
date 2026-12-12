import test from "node:test";
import assert from "node:assert/strict";
import { mean, runMatched, pairedGate, scenarios } from "./matched.mjs";

for(const {axis,mode,free} of scenarios) {
  test("unannotated production roster "+mode+" "+axis+(free?" free":""),t=>{
    const options={mode,focusMetric:false,...(free?{callTime:0,callCost:0}:{})};
    for(const offset of [400,800,1200]) {
      const rows=runMatched(axis,options,["full","twoFamily"],400,offset);
      const paired=pairedGate(rows.full,rows.twoFamily,"unannotated "+offset);
      const work=mean(rows.full,"specialistJobs");
      assert.ok(work>0,"backup roster was never exercised");
      assert.ok(paired.gain>=-.005,"unannotated specialist dilution "+paired.gain);
      const adverse=runMatched(axis,{...options,specialistFamily:"flex-1",reverseRoster:true,discount:1},["full"],400,offset);
      const perturbed=pairedGate(adverse.full,rows.twoFamily,"reordered roster "+offset);
      assert.ok(perturbed.gain>=-.005,"reordered roster dilution "+perturbed.gain);
      assert.ok(mean(adverse.full,"specialistJobs")>0);
      t.diagnostic(JSON.stringify({offset,work,...paired,perturbed}));
    }
  });
}
