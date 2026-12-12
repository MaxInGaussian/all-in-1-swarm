import { observedGain,isHardFeasible,isReleaseEligible } from "./objectives.mjs";
import { behaviorCell, migrateScore, replacement } from "./descriptors.mjs";
import { pairKey } from "./crossover.mjs";
import { measureProgress, selectIncumbent, compareIncumbents, utility } from "./objectives.mjs";
import { MILLION, SCALE, canonical, clamp, compare, div, divide, exp, fromQ, hash, ln, mul, record, requireThat, sorted, toQ } from "./canonical.mjs";
import { combinedId, coordinateWeights } from "./contract.mjs";

export const eliteOrder = (a, b) => b.scalar - a.scalar || a.changedBytes - b.changedBytes || compare(a.artifact, b.artifact);

export function isAdmittable(candidate, config) {
  if (config.version===3) return isHardFeasible(candidate,config);
  if (!candidate || !Number.isSafeInteger(candidate.scalar) || !candidate.vector) return false;
  return config.evaluation.coords.every(({ id }) => Number.isSafeInteger(candidate.vector[id]));
}

export function dominates(a, b, ids) {
  return ids.every(id => a[id] >= b[id]) && ids.some(id => a[id] > b[id]);
}

export function frontier(candidates, ids) {
  const vectors = new Map();
  for (const candidate of [...candidates].sort(eliteOrder)) {
    const key = canonical(ids.map(id => candidate.vector[id]));
    if (!vectors.has(key)) vectors.set(key, candidate);
  }
  const pool = [...vectors.values()];
  const front = pool.filter(a => !pool.some(b => dominates(b.vector, a.vector, ids)));
  return { front: sorted(front.map(x => x.artifact)), winners: record(ids.map(id => {
    const max = Math.max(...front.map(x => x.vector[id]));
    return [id, sorted(front.filter(x => x.vector[id] === max).map(x => x.artifact))];
  })) };
}

export function cell(candidate, baseline, config) {
  if (config.version===3) return behaviorCell(candidate,baseline,config);
  const { bins } = config.profile;
  if (config.version === 2) {
    const edited = candidate.parentUnits ?? candidate.units ?? [];
    const patchSize = candidate.parentPatchBytes ?? candidate.changedBytes ?? 0;
    const maxUnits = Math.max(1, config.profile.exploitMaxUnits ?? 2);
    let localityBin = 0;
    if (edited.length > 0) {
      if (bins <= 2) {
        localityBin = edited.length <= maxUnits ? 0 : bins - 1;
      } else if (edited.length === 1 && patchSize <= 1024) {
        localityBin = 0;
      } else if (edited.length <= maxUnits) {
        localityBin = 1;
      } else if (edited.length <= Math.max(maxUnits + 1, Math.ceil(config.scope.length / 2))) {
        localityBin = Math.min(bins - 1, 2);
      } else {
        localityBin = bins - 1;
      }
    }
    const metrics = config.evaluation.coords.filter(coord => coord.source === "metric")
      .sort((a, b) => compare(a.id, b.id));
    let profileBin;
    if (metrics.length >= 2) {
      const even = metrics.filter((_, i) => i % 2 === 0);
      const odd = metrics.filter((_, i) => i % 2 === 1);
      const avgDelta = group => group.reduce((sum, coord) =>
        sum + (candidate.vector[coord.id] - baseline.vector[coord.id]), 0) / group.length;
      const balance = Math.round(avgDelta(even) - avgDelta(odd));
      const shifted = clamp(balance + 100000, 0, 199999);
      profileBin = Math.min(bins - 1, Math.floor(shifted * bins / 200000));
    } else {
      const delta = metrics.length === 1
        ? candidate.vector[metrics[0].id] - baseline.vector[metrics[0].id]
        : candidate.scalar - baseline.scalar;
      const shifted = clamp(delta + 50000, 0, 199999);
      profileBin = Math.min(bins - 1, Math.floor(shifted * bins / 200000));
    }
    return `${localityBin}:${profileBin}`;
  }
  const axis = (numerator, denominator) => Math.min(bins - 1,
    Number(BigInt(bins) * BigInt(numerator) / BigInt(denominator)));
  const metrics = config.evaluation.coords.filter(coord => coord.source === "metric");
  const displacement = metrics.length
    ? metrics.reduce((sum, coord) => sum + Math.abs(candidate.vector[coord.id] - baseline.vector[coord.id]), 0)
    : Math.abs(candidate.scalar - baseline.scalar);
  return `${axis(candidate.units.length, Math.max(1, config.scope.length))}:${axis(displacement, Math.max(1, metrics.length) * 1000000)}`;
}

export function emptyArchive(baseline, config) {
  return { baseline, admitted: [baseline], front: [], winners: {}, offspring: {}, usedPairs: [],
    islands: Array.from({ length: config.profile.islands }, (_, id) => ({
      id, residents: [baseline], cells: {}, front: [], winners: {},
    })) };
}

export function rebuild(archive, history, config, migrate = false) {
  const ids = config.evaluation.coords.map(coord => coord.id);
  const baseline = history[archive.baseline];
  // Settlement order cannot break an uncertainty tie. Reconstruct each
  // island from native admissions and explicit migrants in experiment order.
  if(config.version===3) archive.admitted.sort((a,b)=>a===b ? 0 : a===archive.baseline ? -1 : b===archive.baseline ? 1 :
    (history[a].ordinal ?? -1)-(history[b].ordinal ?? -1) || history[a].round-history[b].round || compare(a,b));
  const admitted = archive.admitted.map(id => history[id]);
  Object.assign(archive, frontier(admitted, ids));
  const frozen = archive.islands.map(island => [...new Set(island.residents)]);
  if (config.version===3) {
    for(const island of archive.islands) {
      island.migrants ??= island.residents.filter(id=>id!==archive.baseline && history[id].island!==island.id);
      frozen[island.id]=admitted.filter(x=>x===baseline || x.island===island.id || island.migrants.includes(x.artifact)).map(x=>x.artifact);
    }
    archive.releaseCandidates=admitted.filter(x=>isReleaseEligible(x,config)).map(x=>x.artifact);
    archive.globalPareto=[...archive.front];
    archive.experimentalPopulation=sorted(Object.keys(history).filter(id=>!archive.admitted.includes(id)));
    const cells=new Map();
    for(const x of admitted) {
      const key=cell(x,baseline,config);
      if(!cells.has(key)) cells.set(key,[]);
      cells.get(key).push(x);
    }
    archive.behavioralArchive=record([...cells].map(([key,rows])=>{
      const front=frontier(rows,ids).front.slice(0,4);
      const winner=rows.reduce((a,x)=>x.bounds && a.bounds ?
        (replacement(x.bounds,a.bounds)==="replace"?x:a) : eliteOrder(a,x)>0?x:a);
      return [key,{front,winner:winner.artifact}];
    }));
    archive.qd=Object.values(archive.behavioralArchive).reduce((sum,c)=>sum+
      (history[c.winner].bounds?.lcb ?? history[c.winner].scalar),0);
    if(migrate) for(const [index,residents] of frozen.entries()) {
      const score=x=>migrateScore(x,residents.map(id=>history[id]),baseline,config);
      const best=admitted.filter(x=>!residents.includes(x.artifact)).sort((a,b)=>score(b)-score(a))[0];
      if(best && score(best)>0) {
        archive.islands[index].migrants.push(best.artifact);
        residents.push(best.artifact);
      }
    }
  } else if (migrate) {
    const migrants = frozen.map(residents => residents.filter(id => id !== baseline.artifact)
      .map(id => history[id]).sort(eliteOrder)[0]?.artifact);
    migrants.forEach((id, i) => {
      if (id) frozen[(i + 1) % frozen.length].push(id);
    });
  }
  for (const island of archive.islands) {
    const residents = config.version===3 ? admitted.filter(x=>frozen[island.id].includes(x.artifact)) :
      [...new Set(frozen[island.id])].map(id => history[id]);
    Object.assign(island, frontier(residents, ids));
    const winners = new Map();
    for (const candidate of residents) {
      const location = cell(candidate, baseline, config);
      const local=history[winners.get(location)];
      if (!local || (config.version===3 && candidate.bounds && local.bounds ?
          replacement(candidate.bounds,local.bounds)==="replace" : eliteOrder(candidate,local)<0))
        winners.set(location,candidate.artifact);
    }
    island.cells = record(winners);
    island.residents = sorted(new Set([baseline.artifact, ...winners.values(), ...island.front]));
  }
  return archive;
}

// Freeze archive membership and uncertain estimates at the round boundary.
// Each sibling earns its standalone marginal against this same reference.
export function rewardReference(archive,history) {
  const {baseline,admitted,islands}=archive;
  const bounds=Object.fromEntries(admitted.filter(id=>history[id].bounds).map(id=>[id,history[id].bounds]));
  return structuredClone({archive:{baseline,admitted,islands},bounds});
}

export function openingArchive(reference,history,config) {
  const archive=structuredClone(reference.archive);
  const rows=Object.fromEntries(archive.admitted.map(id=>[id,history[id]]));
  for(const [id,bounds] of Object.entries(reference.bounds)) {
    // An overlapping evaluation may have appended samples already. Use
    // only the opening prefix for resampling decisions, then merge deltas.
    const row=history[id];
    rows[id]={...row,bounds,...(row.samples ? {samples:row.samples.slice(0,bounds.n)} : {})};
  }
  rebuild(archive,rows,config);
  return {archive,history:rows};
}

export function marginalContribution(reference,history,config,candidate) {
  const {archive,history:rows}=openingArchive(reference,history,config);
  rows[candidate.artifact]=candidate;
  const before=progress(archive,rows,config), qd=archive.qd;
  admit(archive,rows,config,candidate);
  const after=progress(archive,rows,config);
  return {hvQ:after.hv-before.hv,qdQ:archive.qd-qd,novelty:Number(after.coverage>before.coverage)};
}

export function admit(archive, history, config, candidate, tickets = null) {
  requireThat(isAdmittable(candidate, config), "NON_ADMITTABLE_CANDIDATE", undefined, 3);
  if (!archive.admitted.includes(candidate.artifact)) {
    archive.admitted.push(candidate.artifact);
    if (tickets) {
      // Keep non-baseline admissions in deterministic numeric ticket-ordinal order regardless of verifier completion or ticket hash order.
      const rest = archive.admitted.filter(id => id !== archive.baseline).sort((a, b) => {
        const ca = history[a];
        const cb = history[b];
        const oa = tickets[ca?.ticket]?.ordinal ?? Number.MAX_SAFE_INTEGER;
        const ob = tickets[cb?.ticket]?.ordinal ?? Number.MAX_SAFE_INTEGER;
        return (ca?.round ?? 0) - (cb?.round ?? 0) || oa - ob || compare(a, b);
      });
      archive.admitted = [archive.baseline, ...rest];
    }
    archive.islands[candidate.island].residents.push(candidate.artifact);
  }
  return rebuild(archive, history, config);
}

export function classifyAdmissionRoute(archive, history, config, candidate, parent) {
  if (!isAdmittable(candidate, config)) return "none";
  if (parent && Number.isSafeInteger(parent.scalar) && candidate.scalar > parent.scalar) return "scalar_gain";
  const incumbent = archive.islands[candidate.island].cells[cell(candidate, history[archive.baseline], config)];
  if (!incumbent) return "cell_new";
  if (eliteOrder(candidate, history[incumbent]) < 0) return "cell_better";
  if (frontier([...archive.admitted.map(id => history[id]), candidate], config.evaluation.coords.map(x => x.id))
    .front.includes(candidate.artifact)) return "pareto_frontier";
  return "none";
}

export function qualificationRoute(archive,history,config,candidate,parent) {
  const route=classifyAdmissionRoute(archive,history,config,candidate,parent);
  if(route!=="none" || config.version!==3 || !isReleaseEligible(candidate,config)) return route;
  // A matched gain can be significant even when an unpaired point
  // estimate or a clipped QD bound fails to improve.
  const best=selectIncumbent(archive,history,config);
  return !best || compareIncumbents(candidate,best,config)<0 ? "release_gain" : "none";
}

export function admissionRoute(archive, history, config, candidate, parent) {
  return qualificationRoute(archive, history, config, candidate, parent) !== "none";
}

export function endpointIncumbent(archive, history, config) {
  if (config.version >= 3) return selectIncumbent(archive,history,config) ?? history[archive.baseline];
  const endpoint = config.release?.endpoint ?? combinedId(config);
  const scalarId = combinedId(config);
  const ids = archive.front.length ? archive.front : [archive.baseline];
  const candidates = ids.map(id => history[id]).filter(item => isAdmittable(item, config));
  if (!candidates.length) return history[archive.baseline];
  const scalarFloor = endpoint === scalarId ? 0 : (config.release?.floors?.[scalarId] ?? 0);
  const eligible = candidates.filter(item => item.scalar >= scalarFloor);
  const pool = eligible.length ? eligible : candidates;
  return [...pool].sort((a, b) =>
    (b.vector[endpoint] - a.vector[endpoint]) || eliteOrder(a, b))[0];
}

export function paretoTarget(archive, history, config, parent) {
  const coords = config.evaluation.coords;
  const maxAdmitted = id => Math.max(...archive.admitted.map(key => history[key].vector[id]));
  const gap = id => maxAdmitted(id) - parent.vector[id];
  if (!(config.version >= 2)) {
    return [...coords].sort((a, b) => gap(b.id) - gap(a.id) || compare(a.id, b.id))[0].id;
  }
  const positive = coords.filter(coord => gap(coord.id) > 0);
  if (positive.length) {
    return [...positive].sort((a, b) =>
      gap(b.id) - gap(a.id) || (MILLION - parent.vector[b.id]) - (MILLION - parent.vector[a.id]) ||
      compare(a.id, b.id))[0].id;
  }
  const floorDeficit = coord => Math.max(coord.hardFloor ?? 0, config.release?.floors?.[coord.id] ?? 0) - parent.vector[coord.id];
  const deficits = coords.filter(coord => floorDeficit(coord) > 0);
  if (deficits.length) {
    return [...deficits].sort((a, b) => floorDeficit(b) - floorDeficit(a) || compare(a.id, b.id))[0].id;
  }
  const endpoint = config.release?.endpoint ?? combinedId(config);
  if ((parent.vector[endpoint] ?? 0) < MILLION) return endpoint;
  return [...coords].sort((a, b) =>
    (MILLION - parent.vector[b.id]) - (MILLION - parent.vector[a.id]) || compare(a.id, b.id))[0].id;
}

function normalizeWeights(values) {
  const sum = values.reduce((total, value) => total + value, 0n);
  return values.map(value => div(value, sum));
}

export function parentProbabilities(archive, history, config, islandId) {
  const island = archive.islands[islandId];
  const pool = sorted(new Set([archive.baseline, ...Object.values(island.cells), ...island.front])).map(id => history[id]);
  const values = pool.map(x => x.scalar).sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  const median = values.length % 2 ? fromQ(values[middle]) :
    divide(fromQ(values[middle - 1]) + fromQ(values[middle]), 2n);
  const profile = config.profile;
  const discount = pool.map(x => divide(SCALE, 1n + BigInt(archive.offspring[x.artifact] ?? 0)));
  const rank = normalizeWeights(pool.map((x, i) => {
    const position = 1 + pool.filter(y => y.scalar > x.scalar).length;
    return mul(discount[i], exp(-mul(fromQ(profile.rankAlpha), ln(BigInt(position) * SCALE))));
  }));
  const sigmoid = normalizeWeights(pool.map((x, i) =>
    div(discount[i], SCALE + exp(-mul(fromQ(profile.sigmoidLambda), fromQ(x.scalar) - median)))));
  const weights = coordinateWeights(config.evaluation.coords);
  const endpoint = config.release?.endpoint ?? combinedId(config);
  if (config.version===3) {
    const selected=selectIncumbent(archive,history,config);
    const slices=sorted(new Set(pool.flatMap(x=>Object.keys(x.instances ?? {}))));
    const winners=slices.map(id=>{
      const high=Math.max(...pool.map(x=>x.instances?.[id] ?? -1));
      return pool.filter(x=>x.instances?.[id]===high);
    });
    const probs=pool.map((x,i)=>{
      const shares=winners.length ? winners.reduce((s,w)=>s+(w.includes(x)?1/w.length:0),0)/winners.length :
        Object.values(island.winners).reduce((s,w)=>s+(w.includes(x.artifact)?1/w.length:0),0)/config.evaluation.coords.length;
      const curiosity=1/pool.filter(y=>cell(y,history[archive.baseline],config)===cell(x,history[archive.baseline],config)).length;
      const anchor=x===selected ? profile.incumbentAnchor/1e6 : 0;
      return (rank[i]+sigmoid[i])/4n + mul(discount[i],fromQ(Math.round(1e6*(.25*shares+.12*curiosity+anchor))));
    });
    const norm=normalizeWeights(probs);
    return record(pool.map((x,i)=>[x.artifact,norm[i]]));
  }
  const islandBest = config.version === 2
    ? [...pool].sort((a, b) => (b.vector[endpoint] - a.vector[endpoint]) || eliteOrder(a, b))[0]
    : null;
  const anchor = config.version === 2 ? fromQ(profile.incumbentAnchor ?? 300000) : 0n;
  return record(pool.map((x, i) => {
    const coverage = Object.entries(island.winners).reduce((sum, [id, winners]) =>
      sum + (winners.includes(x.artifact) ? divide(weights[id], BigInt(winners.length)) : 0n), 0n);
    const mixture = mul(SCALE - fromQ(profile.coverage), divide(rank[i] + sigmoid[i], 2n)) +
      mul(fromQ(profile.coverage), coverage);
    const anchored = config.version === 2
      ? (x.artifact === islandBest.artifact ? anchor : 0n) + mul(SCALE - anchor, mixture)
      : mixture;
    return [x.artifact, divide(fromQ(profile.uniform), BigInt(pool.length)) +
      mul(SCALE - fromQ(profile.uniform), anchored)];
  }));
}

function ancestors(history, artifact) {
  const distance = new Map([[artifact, 0]]);
  const queue = [artifact];
  for (const id of queue) {
    for (const parent of history[id].parents) {
      if (distance.has(parent)) continue;
      distance.set(parent, distance.get(id) + 1);
      queue.push(parent);
    }
  }
  return distance;
}

export function commonAncestor(history, a, b) {
  const x = ancestors(history, a);
  const y = ancestors(history, b);
  if (x.has(b) || y.has(a)) return null;
  return [...x.keys()].filter(id => y.has(id)).sort((p, q) =>
    Math.max(x.get(p), y.get(p)) - Math.max(x.get(q), y.get(q)) ||
    x.get(p) + y.get(p) - x.get(q) - y.get(q) || compare(p, q))[0] ?? null;
}

export function eligiblePairs(archive, history, config, changedUnits) {
  const weights = coordinateWeights(config.evaluation.coords);
  const used = new Set(archive.usedPairs.map(pair => canonical(pair)));
  const result = [];
  const front = sorted(config.version===3 ? archive.admitted.slice(-64) : archive.front);
  for (const [i, a] of front.entries()) {
    for (const b of front.slice(i + 1)) {
      const parents = [a, b];
      if (used.has(canonical(parents)) || (archive.pairStates?.[pairKey(parents)] ?? "ELIGIBLE")!=="ELIGIBLE") continue;
      const ancestor = commonAncestor(history, a, b);
      if (!ancestor) continue;
      const base = history[ancestor];
      const x = history[a];
      const y = history[b];
      if (x.scalar < base.scalar || y.scalar < base.scalar) continue;
      const gain = (p, q) => Object.keys(weights).filter(id =>
        p.vector[id] - base.vector[id] >= config.profile.coordGain && p.vector[id] > q.vector[id]);
      const gains = [gain(x, y), gain(y, x)];
      if (config.version!==3 && gains.some(set => !set.length)) continue;
      const units = [changedUnits(base, x), changedUnits(base, y)];
      if (units.some(set => !set.length) || config.version!==3 && units[0].some(id => units[1].includes(id))) continue;
      const masses = gains.map(ids => ids.reduce((sum, id) => sum + weights[id], 0n));
      result.push({ parents, ancestor, gains, units, complement: masses[0] < masses[1] ? masses[0] : masses[1],
        scalarSum: x.scalar + y.scalar });
    }
  }
  return result.sort((a, b) => (a.complement > b.complement ? -1 : a.complement < b.complement ? 1 : 0) ||
    b.scalarSum - a.scalarSum || compare(canonical(a.parents), canonical(b.parents)));
}

export function projected(candidate, config) {
  const weights = coordinateWeights(config.evaluation.coords);
  return Object.entries(weights).reduce((sum, [key, weight]) => sum + mul(weight, fromQ(candidate.vector[key])), 0n);
}

export function materialProgress(config,history,checkpoint,summary) {
  if(config.version<3) return summary.best>checkpoint.best && summary.best-checkpoint.best>=config.profile.scoreProgress ||
    summary.hv>checkpoint.hv && summary.hv-checkpoint.hv>=config.profile.hvProgress;
  if(config.mode==="optimize") return summary.incumbent!=null && (checkpoint.incumbent==null ||
    observedGain(history[summary.incumbent],history[checkpoint.incumbent],config)>config.profile.practicalGain);
  return summary.coverage>checkpoint.coverage || summary.hv>checkpoint.hv ||
    BigInt(summary.hvExact ?? 0)>BigInt(checkpoint.hvExact ?? 0) ||
    summary.best!=null && (checkpoint.best==null || summary.best>checkpoint.best);
}

export function progress(archive, history, config) {
  if (config.version >= 3) return measureProgress(archive,history,config);
  const points = archive.admitted.map(id => history[id]).map(candidate =>
    ({ score: candidate.scalar, quality: projected(candidate, config) }));
  points.sort((a, b) => b.score - a.score || (a.quality > b.quality ? -1 : a.quality < b.quality ? 1 : 0));
  let highest = -1n;
  const skyline = points.filter(point => {
    if (point.quality <= highest) return false;
    highest = point.quality;
    return true;
  });
  let previous = 0;
  let sum = 0n;
  for (const point of skyline.reverse()) {
    sum += mul(fromQ(point.score - previous), point.quality);
    previous = point.score;
  }
  return { best: points[0].score, hv: toQ(sum) };
}

export function finalist(archive, history, config) {
  if (config.version >= 3) {
    const x = selectIncumbent(archive,history,config);
    const base = history[archive.baseline];
    return x && x !== base && (x.pairedGain != null ? x.pairedGain > 0 : utility(x,config) > utility(base,config)) ? x : null;
  }
  const baseline = history[archive.baseline];
  const endpoint = config.release.endpoint;
  const scalarId = combinedId(config);
  return archive.admitted.filter(id => id !== baseline.artifact).map(id => history[id])
    .filter(candidate => candidate.vector[endpoint] > baseline.vector[endpoint] &&
      (endpoint === scalarId || candidate.scalar >= (config.release.floors[scalarId] ?? 0)))
    .sort((a, b) => b.vector[endpoint] - a.vector[endpoint] ||
      (projected(a, config) > projected(b, config) ? -1 : projected(a, config) < projected(b, config) ? 1 : 0) ||
      a.changedBytes - b.changedBytes || compare(a.artifact, b.artifact))[0] ?? null;
}

export function envelope(parents, baseline, coords) {
  return record(coords.map(({ id }) => [id, Math.max(baseline.vector[id], ...parents.map(parent => parent.vector[id]))]));
}

const priority = { failure: 1, veto: 3, gain: 2, research: 0 };
const retention = (a, b) => priority[a.kind] - priority[b.kind] || Math.min(a.support, 4) - Math.min(b.support, 4) ||
  a.impact - b.impact || a.lastRound - b.lastRound;
const byteLength = value => Buffer.byteLength(canonical(value));
function actionText(text) {
  let bytes = 0;
  let result = "";
  for (const char of text.trim().replace(/\s+/gu, " ")) {
    bytes += Buffer.byteLength(char);
    if (bytes > 240) break;
    result += char;
  }
  return result;
}

/** Rebuild from the durable evidence ledger so eviction never resets lifetime support. */
export function distill(events) {
  const index = new Map();
  for (const { kind, unit, signal, action: raw, evidence, round, impact, attribution } of events) {
    if (!Object.hasOwn(priority, kind) || typeof raw !== "string" || !raw.trim()) continue;
    const action = actionText(raw);
    const key = hash("lesson", [kind, unit, signal, action]);
    const item = index.get(key) ?? {
      key, kind, unit, signal, action, ids: new Set(), lastRound: 0, impact: 0,
      ...(attribution !== undefined ? { attribution } : {}),
    };
    item.ids.delete(evidence);
    item.ids.add(evidence);
    item.lastRound = Math.max(item.lastRound, round);
    item.impact = Math.max(item.impact, impact);
    if (attribution !== undefined) item.attribution = attribution;
    index.set(key, item);
  }
  const lessons = [...index.values()].map(({ ids, ...item }) => ({
    ...item, evidence: [...ids].slice(-3), support: ids.size,
  })).sort((a, b) => retention(b, a) || compare(a.key, b.key));
  while (lessons.length > 12 || byteLength(lessons) > 3072) lessons.pop();
  return lessons;
}

export function scratchpad(lessons, units) {
  const ordered = [...lessons].sort((a, b) => Number(units.includes(b.unit)) - Number(units.includes(a.unit)) ||
    retention(b, a) || compare(a.key, b.key));
  const selected = [];
  for (const item of ordered) {
    if (byteLength([...selected, item]) > 1536) break;
    selected.push(item);
  }
  return selected;
}
