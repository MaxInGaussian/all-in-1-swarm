import { SCALE, canonical, divide, fromQ, mul, record, utf8 } from "./canonical.mjs";
import { edits, changedBytes, editRecords, editScript, tokenize } from "./diff.mjs";

export function fingerprints(contents, baseline, local = false) {
  const shingles = new Set();
  const changes = new Set();
  for (const [id, bytes] of contents) {
    const original = baseline.get(id);
    if (local && original.equals(bytes)) continue;
    const tokens = local ? edits(editScript(original,bytes)).flatMap(row=>[row.sign,...tokenize(utf8(row.bytes))]) : tokenize(utf8(bytes));
    const count = Math.max(1, tokens.length - 4);
    for (let i = 0; i < count; i++) shingles.add(canonical([id, tokens.slice(i, i + 5)]));
    if (!original.equals(bytes)) {
      for (const item of editRecords(id, editScript(original, bytes, local ? 3 : 2))) changes.add(item);
    }
  }
  return { shingles, changes };
}

export function jaccard(a, b) {
  let overlap = 0;
  for (const item of a) if (b.has(item)) overlap++;
  const union = a.size + b.size - overlap;
  return union ? divide(BigInt(union - overlap) * SCALE, BigInt(union)) : 0n;
}
export const structuralDistance = (a, b) =>
  mul(fromQ(700000), jaccard(a.shingles, b.shingles)) + mul(fromQ(300000), jaccard(a.changes, b.changes));

export function smallEdit(contents, parent, changedUnits, version = 2) {
  if (changedUnits.length !== 1) return false;
  const id = changedUnits[0];
  const script = editScript(parent.get(id), contents.get(id), version);
  return (version < 3 || changedBytes(script) <= 1024) && script.filter(row => row.sign === "-").length <= 2 &&
    script.filter(row => row.sign === "+").length <= 2;
}

export function preNovelty(candidate, previous, profile, ordinal, small) {
  const close = previous.map(ref => ({ ...ref, distance: structuralDistance(candidate, ref.fingerprint) }))
    .filter(ref => ref.distance < fromQ(profile.structMin));
  return { close, allowed: !close.length || small || ordinal % 4 === 0 };
}

export function behavioralDistance(a, b) {
  const keys = Object.keys(a);
  if (!keys.length || keys.length !== Object.keys(b).length || !keys.every(id => Object.hasOwn(b, id))) return null;
  return divide(keys.reduce((sum, id) => sum + fromQ(Math.abs(a[id] - b[id])), 0n), BigInt(keys.length));
}
export const postNovelty = (anchor, close, threshold, small) => small || close.every(ref => {
  const distance = behavioralDistance(anchor, ref.anchor);
  return distance !== null && distance >= fromQ(threshold);
});

export function anchorVector(observations, anchors, coords) {
  const entries = anchors.map(id => [id, observations.instances[id]]);
  if (entries.every(([, value]) => Number.isSafeInteger(value))) return record(entries);
  return record(coords.filter(coord => coord.source === "metric" && Number.isSafeInteger(observations.vector[coord.id]))
    .map(coord => [coord.id, observations.vector[coord.id]]));
}
