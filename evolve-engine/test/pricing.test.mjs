import test from "node:test";
import assert from "node:assert/strict";
import { mean, pairedGate, runMatched } from "./matched.mjs";

// Matched two-family means. Import schedule from an isolated archive of
// 8155c399 and pass it as options.scheduler to simulate("full", axis, seed,
// {mode:"optimize", focusMetric:false, includeSpecialist:false, scheduler}).
// Keep the judge, verifier costs, stopping limits and budgets identical.
const reference={
  money:[0.7978660175,0.8061505025,0.7997267575,0.8037058925,0.800542035],
  time:[0.7411742675,0.746628375,0.7360908975,0.745316965,0.7376192025],
  calls:[0.7794731525,0.7853784625,0.7757876725,0.783502785,0.7841171825],
};

for(const [axis,baseline] of Object.entries(reference)) {
  test("Optimize pilot price sensitivity and matched 8155c399 control under "+axis,t=>{
    const options={mode:"optimize",focusMetric:false};
    const controls=[], discounted=[];
    for(const [i,prior] of baseline.entries()) {
      const offset=400*(i+1);
      const {full,twoFamily}=runMatched(axis,options,["full","twoFamily"],400,offset);
      const control=mean(twoFamily);
      assert.ok(control>=prior-1e-12,"two-family regression against 8155c399 at "+offset);
      const ordinary=pairedGate(full,twoFamily,"ordinary "+offset);
      assert.ok(ordinary.gain>=-.005);
      const quote=estimateMs=>runMatched(axis,{...options,specialistFamily:"flex-1",
        reverseRoster:true,discount:1,estimateMs},["full"],400,offset).full;
      const low=quote(939), high=quote(940);
      for(const arm of [low,high]) {
        assert.ok(mean(arm,"specialistJobs")>0);
        assert.ok(mean(arm)>=prior && mean(arm)>=control-.005,"discounted roster dilution at "+offset);
      }
      // Isolate the price effect by changing just one millisecond. Keep
      // the seed as the sampling unit when comparing against two families.
      const price=pairedGate(low,high,"939 vs 940 at "+offset);
      pairedGate(high,low,"940 vs 939 at "+offset);
      assert.ok(Math.abs(price.gain)<=.002,"discontinuous utility at "+offset);
      controls.push(...twoFamily);
      discounted.push(...low.map((x,j)=>({utility:(x.utility+high[j].utility)/2})));
      t.diagnostic(JSON.stringify({offset,prior,control,ordinary,low:mean(low),high:mean(high),price}));
    }
    t.diagnostic(JSON.stringify(pairedGate(discounted,controls,"discounted vs two families")));
  });
}
