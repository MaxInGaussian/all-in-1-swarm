export function workerBrief(config,ticket,arm,scope) {
  return [
    "Ticket "+ticket.id+" / C"+(ticket.ordinal+1),
    "Goal "+config.goal,
    "Role "+arm.role+" / "+(ticket.intent ?? config.mode),
    "Target "+ticket.target+" / protect "+(ticket.protectedCoords ?? []).join(","),
    "Parents "+ticket.parents.join(","),
    "Edit only "+scope.map(u=>u.id).join(",")+" in workspaceSeed",
    "Preserve "+config.evaluation.invariants.map(x=>x.id).join(",")+" / no commits or extra files",
    "Return the workspace path, hypothesis and signed dispatch receipt",
  ].map(line=>line.replace(/\s+/g," ").slice(0,384)).join("\n");
}
