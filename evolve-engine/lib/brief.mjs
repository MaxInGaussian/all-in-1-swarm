export function workerBrief(config,ticket,arm,scope) {
  return [
    "Ticket "+ticket.id+" / C"+(ticket.ordinal+1),
    "Goal "+config.goal,
    "Role "+arm.role+" / "+(ticket.intent ?? config.mode),
    "Target "+ticket.target+" / protect "+(ticket.protectedCoords ?? []).join(","),
    "Parents "+ticket.parents.join(","),
    "Edit only "+scope.map(u=>u.id).join(",")+" in workspaceSeed",
    "Preserve "+config.evaluation.invariants.map(x=>x.id).join(",")+" / no commits or extra files",
    "Return workspace and hypothesis"+((config.version ?? config.schema_version)===3 && config.mode==="optimize" ?
      ", predictedGain (positive normalized millionths)" : "")+" and evidence unsigned. Coordinator signs.",
  ].map(line=>line.replace(/\s+/g," ")).join("\n");
}
