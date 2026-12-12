export function roster(ready) {
  return ready.arms.filter(a => !["STALE","UNKNOWN","LIMITED"].includes(a.state))
    .map(({provider,model,role,id,state}) => ({provider,model,role,id,state:state === "BLOCKED" ? state : "READY"}));
}
