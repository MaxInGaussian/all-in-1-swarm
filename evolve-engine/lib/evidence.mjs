import { canonical } from "./canonical.mjs";

export function gradients(artifact,participant,asi,groups={}) {
  return asi.map(item=>({artifact,participant,caseGroup:groups[item.caseId ?? item.instanceId] ?? item.caseGroup ?? "public",
    unit:item.unit ?? "joint", diagnostic:item.diagnosticCode ?? item.diagnostic ?? "failure",
    mechanism:item.mechanism ?? item.signal ?? "",suggestedAction:item.suggestedAction ?? ""}));
}
export function retrieve(items,limit=3072) {
  const rows=[],seen=new Set();
  for(const x of items) {
    const key=canonical([x.unit,x.caseGroup,x.diagnostic,x.participant]);
    if(seen.has(key) || Buffer.byteLength(canonical([...rows,x]))>limit) continue;
    seen.add(key);
    rows.push(x);
    if(rows.length===12) break;
  }
  return rows;
}
