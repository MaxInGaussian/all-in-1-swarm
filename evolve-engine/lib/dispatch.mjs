export function roster(ready) {
  return ready.arms.filter(a => !a.disabled && !a.disabledByConfig && !a.disabled_by_config &&
    (a.state===undefined || a.state==="READY"))
    .map(({provider,model,role,id}) => ({provider,model,role,id,state:"READY"}));
}
