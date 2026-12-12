import fs from "node:fs";
import path from "node:path";
import { compare, record } from "./canonical.mjs";
import { combinedId } from "./contract.mjs";
import { progress } from "./archive.mjs";
import { atomicWrite } from "./store.mjs";

const SCALE_NUM = 1_000_000;

function coordMap(config) {
  const map = new Map();
  for (const coord of config?.evaluation?.coords ?? []) {
    map.set(coord.id, coord);
  }
  return map;
}

function formatNum(value, decimals = 2) {
  if (!Number.isFinite(value)) return "n/a";
  return Number(value).toFixed(decimals);
}

export function denormalizeCoord(q, coord) {
  if (!Number.isSafeInteger(q)) return null;
  const lo = Number(coord?.low);
  const hi = Number(coord?.high);
  if (!coord || !Number.isFinite(lo) || !Number.isFinite(hi) || hi === lo) {
    return { value: q / SCALE_NUM, lo: 0, hi: 1, unitScale: true };
  }
  const frac = q / SCALE_NUM;
  const value = coord.direction === "min" ? hi - frac * (hi - lo) : lo + frac * (hi - lo);
  const unitScale = lo === 0 && hi === 1;
  return { value, lo, hi, unitScale };
}

export function formatCoordValue(q, coord) {
  const d = denormalizeCoord(q, coord);
  if (!d) return "n/a";
  if (d.unitScale) return formatNum(d.value, 4);
  return `${formatNum(d.value, 2)}/${Number.isInteger(d.hi) ? d.hi : formatNum(d.hi, 2)}`;
}

export function formatCoordDelta(deltaQ, coord) {
  if (!Number.isSafeInteger(deltaQ)) return "n/a";
  if (coord?.direction === "min") deltaQ *= -1;
  const lo = Number(coord?.low);
  const hi = Number(coord?.high);
  const unitScale = !coord || !Number.isFinite(lo) || !Number.isFinite(hi) || hi === lo || (lo === 0 && hi === 1);
  if (unitScale) {
    const val = deltaQ / SCALE_NUM;
    return `${val >= 0 ? "+" : ""}${formatNum(val, 4)}`;
  }
  const span = Math.abs(hi - lo);
  const val = (deltaQ / SCALE_NUM) * span;
  return `${val >= 0 ? "+" : ""}${formatNum(val, 2)}`;
}

export function candidateIndices(state) {
  const map = new Map();
  const baseline = state?.archive?.baseline;
  if (baseline) map.set(baseline, 0);
  if (state?.version === 3 || Object.values(state?.tickets ?? {}).some(t => t.original)) {
    for (const [id,record] of Object.entries(state?.history ?? {})) {
      const ordinal=state.tickets?.[record.ticket]?.ordinal;
      if(!map.has(id) && Number.isInteger(ordinal)) map.set(id,ordinal+1);
    }
    for (const ticket of Object.values(state?.tickets ?? {}).sort((a,b)=>a.ordinal-b.ordinal)) {
      for(const id of [ticket.original,ticket.artifact])
        if(id && !map.has(id)) map.set(id,ticket.ordinal+1);
    }
    return map;
  }
  const used = new Set([0]);
  for (const [id, rec] of Object.entries(state?.history ?? {})) {
    if (Number.isSafeInteger(rec?.displaySeq) && rec.displaySeq > 0) {
      map.set(id, rec.displaySeq);
      used.add(rec.displaySeq);
    }
  }
  const ordered = Object.values(state?.tickets ?? {}).sort((a, b) => a.ordinal - b.ordinal);
  let next = 1;
  const alloc = () => {
    while (used.has(next)) next++;
    used.add(next);
    return next++;
  };
  for (const ticket of ordered) {
    if (ticket.artifact && !map.has(ticket.artifact)) {
      map.set(ticket.artifact, alloc());
    }
  }
  for (const id of Object.keys(state?.history ?? {}).sort(compare)) {
    if (!map.has(id)) map.set(id, alloc());
  }
  return map;
}

export function candidateLabel(state, artifact) {
  if (!artifact) return "none";
  const idx = candidateIndices(state).get(artifact);
  const short = String(artifact).slice(0, 8);
  return idx !== undefined ? `C${idx}(${short})` : short;
}

export function shortCandidateTag(state, artifact) {
  if (!artifact) return "none";
  const idx = candidateIndices(state).get(artifact);
  return idx !== undefined ? `C${idx}` : String(artifact).slice(0, 8);
}

export function objectiveBreakdown(config, vector, refVector = null) {
  if (!vector || typeof vector !== "object") return [];
  const coords = config?.evaluation?.coords ?? [];
  const rows = [];
  for (const coord of coords) {
    const q = vector[coord.id];
    if (!Number.isSafeInteger(q)) continue;
    const refQ = refVector && Number.isSafeInteger(refVector[coord.id]) ? refVector[coord.id] : null;
    const deltaQ = refQ !== null ? q - refQ : null;
    rows.push({
      id: coord.id,
      q,
      display: formatCoordValue(q, coord),
      deltaQ,
      deltaDisplay: deltaQ !== null ? formatCoordDelta(deltaQ, coord) : null,
    });
  }
  return rows;
}

export function formatObjectiveLine(rows) {
  if (!rows?.length) return "";
  return rows
    .map(r => (r.deltaDisplay ? `${r.id}=${r.display} (${r.deltaDisplay})` : `${r.id}=${r.display}`))
    .join(", ");
}

export function formatCasesLine(instances, config) {
  if (!instances || typeof instances !== "object") return "";
  const entries = Object.entries(instances).sort(([a], [b]) => compare(a, b));
  if (!entries.length) return "";
  const coords = coordMap(config);
  const defaultCoord = coords.get(combinedId(config));
  return entries
    .map(([caseId, q]) => {
      const c = [...coords.values()].find(x => x.source === "instance" && x.field === caseId) ?? defaultCoord;
      return `${caseId}=${formatCoordValue(q, c)}`;
    })
    .join(", ");
}

export function paretoSnapshot(config, state, prevFront = null, prevHv = null) {
  const coords = config?.evaluation?.coords ?? [];
  const frontIds = [...(state?.archive?.front ?? [])];
  const admitted = (state?.archive?.admitted ?? []).map(id => state.history[id]).filter(Boolean);
  const cId = combinedId(config);
  const cCoord = coordMap(config).get(cId);
  const summary = progress(state.archive, state.history, config);

  const bestRec = config.version>=3 ? state.history[summary.incumbent] : admitted.find(x=>x.scalar===summary.best);
  const objectiveFront = record();
  for (const coord of coords) {
    let topQ = null;
    let holders = [];
    for (const rec of admitted) {
      const q = rec?.vector?.[coord.id];
      if (!Number.isSafeInteger(q)) continue;
      if (topQ === null || q > topQ) {
        topQ = q;
        holders = [rec.artifact];
      } else if (q === topQ) {
        holders.push(rec.artifact);
      }
    }
    if (topQ !== null) {
      objectiveFront[coord.id] = {
        bestQ: topQ,
        bestDisplay: formatCoordValue(topQ, coord),
        programs: holders.map(id => shortCandidateTag(state, id)),
      };
    }
  }

  const frontSet = new Set(frontIds);
  const displaced = Array.isArray(prevFront)
    ? prevFront.filter(id => !frontSet.has(id)).map(id => shortCandidateTag(state, id))
    : [];

  return {
    bestArtifact: bestRec?.artifact ?? null,
    bestTag: shortCandidateTag(state, bestRec?.artifact),
    bestScalar: summary.best,
    bestDisplay: bestRec ? formatCoordValue(summary.best, config.version>=3 ? coordMap(config).get(config.release.endpoint) : cCoord) : "none",
    hv: summary.hv,
    hvDelta: Number.isSafeInteger(prevHv) ? summary.hv - prevHv : null,
    frontierCount: frontIds.length,
    frontier: frontIds.map(id => shortCandidateTag(state, id)),
    displaced,
    objectiveFront,
  };
}

function proposerMeta(state, ticket) {
  if (!ticket) return null;
  const dispatch = state.dispatches?.find(item => item.ticket === ticket.id && item.arm === ticket.arm);
  const arm = dispatch
    ? state.readiness?.find(r => r.epoch === dispatch.epoch)?.arms?.find(a => a.id === dispatch.arm)
    : null;
  if (!arm) return { arm: ticket.arm ?? null };
  return {
    arm: arm.id,
    principal: arm.principal,
    provider: arm.provider,
    model: arm.model,
    family: arm.family,
    role: arm.role,
  };
}

export function researchCardsForTicket(store, state, ticket) {
  if (!ticket) return [];
  const ids = new Set();
  if (ticket.researchDispatch) ids.add(ticket.researchDispatch);
  for (const id of ticket.researchDispatches ?? []) ids.add(id);
  const cards = [];
  for (const id of ids) {
    const item = state.dispatches?.find(d => d.id === id);
    if (!item?.card) continue;
    try {
      const card = store.json(item.card);
      cards.push({ receipt: item.card, ...card });
    } catch {
      cards.push({ receipt: item.card });
    }
  }
  return cards;
}

function budgetSummary(config, state) {
  return {
    evalCalls: state.usage?.evalCalls ?? 0,
    evalLimit: config.limits?.evalCalls ?? 0,
    dispatches: state.usage?.dispatches ?? 0,
    dispatchLimit: config.limits?.dispatches ?? 0,
    money: state.usage?.money ?? 0,
    activeMs: state.usage?.activeMs ?? 0,
  };
}

function formatEventLines(entry) {
  const lines = [];
  const evalPart = `Evals: ${entry.budget.evalCalls}/${entry.budget.evalLimit}`;
  const tag = entry.round !== null && entry.round !== undefined
    ? `[Round ${entry.round + 1} | Iter ${entry.iteration}`
    : `[Iter ${entry.iteration}`;

  if (entry.event === "baseline_evaluated") {
    const objStr = formatObjectiveLine(entry.scores?.objectives);
    const caseStr = formatCasesLine(entry.scores?.perCase, entry._config);
    lines.push(
      `[Iter 0 | Baseline] Base program ${entry.candidateLabel} full valset score: ${entry.scores.validationDisplay} (Q=${entry.scores.validationScalar}) | ${evalPart}`
    );
    if (objStr) lines.push(`  Objectives: ${objStr}`);
    if (caseStr) lines.push(`  Per-case: ${caseStr}`);
    lines.push(
      `  Pareto front: [${entry.pareto.frontier.join(", ")}] | HV: ${entry.pareto.hv}`
    );
    return lines;
  }

  if (entry.event === "ticket_selected") {
    const p = entry.proposer;
    const who = p?.principal ? `${p.principal} (${p.provider}/${p.model} · ${p.role})` : (p?.arm ?? "proposer");
    const parentStr = entry.parentLabels?.length ? entry.parentLabels.join(" + ") : "none";
    const slotStr = entry.slotInfo ? ` | Slot ${entry.slotInfo}` : "";
    const resStr = entry.researchScheduled ? " | Auto-research scheduled" : "";
    lines.push(
      `${tag} | Select] Ticket ${entry.ticketShort} | Proposer: ${who} | Intent: ${entry.intent ?? "evolve"} | Parent: ${parentStr} (${entry.parentScoreDisplay ?? "n/a"}) | Target: ${entry.target}${slotStr}${resStr}`
    );
    return lines;
  }

  if (entry.event === "research_requested") {
    lines.push(
      `${tag} | Research Request] Ticket ${entry.ticketShort} requested @web-researcher lookup: "${entry.query || entry.bottleneck}"`
    );
    return lines;
  }

  if (entry.event === "research_recorded") {
    const c = entry.researchCard;
    if (c?.technique) {
      lines.push(
        `${tag} | Research Card] Ticket ${entry.ticketShort} pinned "${c.technique}" (${c.source}#${c.locator}) | receipt=${String(c.receipt).slice(0, 10)}`
      );
    } else {
      lines.push(`${tag} | Research Card] Ticket ${entry.ticketShort} research dispatch settled (${entry.status})`);
    }
    return lines;
  }

  if (entry.event === "candidate_evaluated") {
    const p = entry.proposer;
    const who = p?.principal ? `${p.principal}/${p.model}` : (p?.arm ?? "proposer");
    const s = entry.scores;
    const mbPart = s?.minibatchBeforeDisplay && s?.minibatchAfterDisplay
      ? `Subsample: ${s.minibatchBeforeDisplay} -> ${s.minibatchAfterDisplay} (${s.minibatchDeltaDisplay})`
      : null;
    if (entry.status === "VERIFYING") {
      const bestMark = entry.isBetterThanBest ? " ★ NEW BEST CANDIDATE" : "";
      lines.push(
        `${tag} | Submit -> VERIFYING] ${entry.candidateLabel} by ${who} | ${mbPart ? `${mbPart} [PASS] | ` : ""}Valset: ${s.validationDisplay} (Δparent ${s.deltaParentDisplay}, Δbest ${s.deltaBestDisplay ?? "n/a"}, Δbase ${s.deltaBaseDisplay}${bestMark}) | Route: ${entry.admissionRoute ?? "pass"} | Panel: ${entry.panelSize} | ${evalPart}`
      );
      const objStr = formatObjectiveLine(s?.objectives);
      if (objStr) lines.push(`  Objectives: ${objStr}`);
      const caseStr = formatCasesLine(s?.perCase, entry._config);
      if (caseStr) lines.push(`  Per-case: ${caseStr}`);
    } else {
      const valPart = s?.validationDisplay ? ` | Valset: ${s.validationDisplay} (Δparent ${s.deltaParentDisplay})` : "";
      lines.push(
        `${tag} | ${entry.status}] ${entry.candidateLabel} by ${who} | Reason: ${entry.reason}${mbPart ? ` (${mbPart})` : ""}${valPart} | ${evalPart}`
      );
    }
    if (entry.researchCards?.length) {
      lines.push(
        `  Research refs (${entry.researchCards.length}): ${entry.researchCards.map(c => `"${c.technique || c.receipt?.slice(0, 8)}" <${c.source || ""}>`).join("; ")}`
      );
    }
    return lines;
  }

  if (entry.event === "verifier_replay") {
    lines.push(
      `${tag} | Replay] Ticket ${entry.ticketShort} | Seat ${entry.verifier.seat} (${entry.verifier.reviewer}): ${entry.verifier.replayPassed ? "PASS" : `FAIL (${entry.verifier.error})`}`
    );
    return lines;
  }

  if (entry.event === "verifier_vote") {
    const outcome = entry.ticketStatus === "ADMITTED"
      ? " -> ADMITTED"
      : entry.ticketStatus === "REPAIRABLE"
        ? " -> VETO (REPAIRABLE)"
        : entry.ticketStatus === "REJECTED"
          ? ` -> REJECTED (${entry.reason})`
          : "";
    lines.push(
      `${tag} | Vote] Ticket ${entry.ticketShort} | Seat ${entry.verifier.seat} (${entry.verifier.reviewer}): ${entry.verifier.verdict}${outcome}`
    );
    if (entry.pareto) {
      const bestBanner = entry.isNewBest
        ? `★ Found a better program ${entry.candidateLabel} (${entry.scores?.validationDisplay}, ${entry.scores?.deltaBaseDisplay} vs base) | `
        : "";
      const disp = entry.pareto.displaced.length ? ` (displaced: [${entry.pareto.displaced.join(", ")}])` : "";
      const hvPart = entry.pareto.hvDelta !== null ? ` (${entry.pareto.hvDelta >= 0 ? "+" : ""}${entry.pareto.hvDelta})` : "";
      lines.push(
        `  Pareto: ${bestBanner}Front=[${entry.pareto.frontier.join(", ")}]${disp} | Best=${entry.pareto.bestTag} (${entry.pareto.bestDisplay}) | HV=${entry.pareto.hv}${hvPart} | ${evalPart}`
      );
      const objFront = Object.entries(entry.pareto.objectiveFront ?? {})
        .map(([k, v]) => `${k}=${v.bestDisplay}[${v.programs.join(",")}]`)
        .join(", ");
      if (objFront) lines.push(`  Objective front: ${objFront}`);
    }
    return lines;
  }

  if (entry.event === "round_closed") {
    const r = entry.roundSummary;
    lines.push(
      `[Round ${r.number} | Closed] Best: ${r.prevBestDisplay} -> ${r.bestDisplay} (${r.deltaRoundDisplay} round, ${r.deltaBaseDisplay} vs base, material=${r.material}) | Tickets: ${r.ticketCount} (${r.admitted} admitted, ${r.rejected} rejected, ${r.vetoed} vetoed) | Front: [${entry.pareto.frontier.join(", ")}] | HV: ${r.hv} | ${evalPart}`
    );
    return lines;
  }

  if (entry.event === "release_evaluated") {
    lines.push(
      `[Release | ${entry.phase}] Finalist ${entry.candidateLabel} | Public best: ${entry.pareto?.bestDisplay ?? "n/a"} | Hidden release: ${entry.passed ? "PASS" : `FAIL (${entry.reason})`} | ${evalPart}`
    );
    return lines;
  }

  if (entry.event === "run_stopped") {
    lines.push(
      `[Run | ${entry.phase}] Reason: ${entry.reason ?? "USER_STOP"} | Best: ${entry.pareto?.bestTag} (${entry.pareto?.bestDisplay}) | ${evalPart}`
    );
    return lines;
  }

  lines.push(`${tag} | ${entry.event}] ${entry.reason ?? ""}`);
  return lines;
}

export function buildScoreSummary(config, state, candidate, parent = null, stages = null, previous = undefined) {
  const cId = combinedId(config);
  const cCoord = coordMap(config).get(cId);
  const baseline = state.history?.[state.archive?.baseline];
  const prevBest = previous===undefined ? progress(state.archive, state.history, config).best : previous;

  const bestId=config.version>=3 ? config.release.endpoint : cId;
  const score=x=>x?.vector?.[bestId] ?? (bestId===cId ? x?.scalar : null) ?? null;
  const valScalar=score(candidate),parentScalar=score(parent),baseScalar=score(baseline);
  const metric=coordMap(config).get(bestId);

  const mbBefore = Number.isSafeInteger(stages?.minibatch?.parentScalar) ? stages.minibatch.parentScalar : null;
  const mbAfter = Number.isSafeInteger(stages?.minibatch?.candidateScalar) ? stages.minibatch.candidateScalar : null;
  const mbDelta = mbBefore !== null && mbAfter !== null ? mbAfter - mbBefore : null;

  const deltaParent = valScalar !== null && parentScalar !== null ? valScalar - parentScalar : null;
  const deltaBest = valScalar !== null && prevBest!=null ? valScalar - prevBest : null;
  const deltaBase = valScalar !== null && baseScalar !== null ? valScalar - baseScalar : null;

  return {
    minibatchBeforeQ: mbBefore,
    minibatchBeforeDisplay: mbBefore !== null ? formatCoordValue(mbBefore, cCoord) : null,
    minibatchAfterQ: mbAfter,
    minibatchAfterDisplay: mbAfter !== null ? formatCoordValue(mbAfter, cCoord) : null,
    minibatchDeltaQ: mbDelta,
    minibatchDeltaDisplay: mbDelta !== null ? formatCoordDelta(mbDelta, cCoord) : null,
    coordinate:bestId, validationScalar: valScalar,
    validationDisplay: valScalar !== null ? formatCoordValue(valScalar, metric) : null,
    parentScalar,
    parentDisplay: parentScalar !== null ? formatCoordValue(parentScalar, metric) : null,
    deltaParentQ: deltaParent,
    deltaParentDisplay: deltaParent !== null ? formatCoordDelta(deltaParent, metric) : null,
    deltaBestQ: deltaBest, delta_previous_best: deltaBest,
    deltaBestDisplay: formatCoordDelta(deltaBest, metric),
    deltaBaseQ: deltaBase,
    deltaBaseDisplay: deltaBase !== null ? formatCoordDelta(deltaBase, metric) : null,
    objectives: objectiveBreakdown(config, candidate?.vector, parent?.vector ?? baseline?.vector),
    perCase: stages?.validation?.instances ?? null,
  };
}

export function logEvent(store, config, state, payload) {
  const ticket = payload.ticketObj ?? (payload.ticket ? state.tickets?.[payload.ticket] : null);
  const recordObj = {
    ts: new Date().toISOString(),
    rev: state.rev,
    event: payload.event,
    round: payload.round ?? ticket?.round ?? state.round ?? 0,
    iteration: payload.iteration ?? (ticket ? ticket.ordinal + 1 : state.nextAttempt ?? 0),
    ticket: ticket?.id ?? payload.ticket ?? null,
    ticketShort: (ticket?.id ?? payload.ticket) ? String(ticket?.id ?? payload.ticket).slice(0, 10) : null,
    proposer: payload.proposer ?? proposerMeta(state, ticket),
    intent: payload.intent ?? ticket?.intent ?? null,
    target: payload.target ?? ticket?.target ?? null,
    artifact: payload.artifact ?? ticket?.artifact ?? null,
    candidateLabel: (payload.artifact ?? ticket?.artifact)
      ? candidateLabel(state, payload.artifact ?? ticket?.artifact)
      : null,
    parentLabels: payload.parentLabels ?? (ticket?.parents?.map(id => shortCandidateTag(state, id)) ?? null),
    parentScoreDisplay: payload.parentScoreDisplay ?? null,
    slotInfo: payload.slotInfo ?? null,
    researchScheduled: payload.researchScheduled ?? false,
    query: payload.query ?? null,
    bottleneck: payload.bottleneck ?? null,
    researchCard: payload.researchCard ?? null,
    researchCards: payload.researchCards ?? (ticket ? researchCardsForTicket(store, state, ticket) : []),
    status: payload.status ?? ticket?.status ?? null,
    ticketStatus: payload.ticketStatus ?? ticket?.status ?? null,
    phase: payload.phase ?? state.phase,
    reason: payload.reason ?? null,
    admissionRoute: payload.admissionRoute ?? null,
    panelSize: payload.panelSize ?? (ticket?.panel?.length ?? null),
    isBetterThanBest: payload.isBetterThanBest ?? false,
    isNewBest: payload.isNewBest ?? false,
    passed: payload.passed ?? null,
    scores: payload.scores ?? null,
    verifier: payload.verifier ?? null,
    pareto: payload.pareto ?? null,
    roundSummary: payload.roundSummary ?? null,
    budget: budgetSummary(config, state),
  };

  const lines = formatEventLines({ ...recordObj, _config: config });
  recordObj.message = lines.join("\n");

  (state.outbox ??= []).push(JSON.parse(JSON.stringify(recordObj)));
  return recordObj;
}

function appendFileSafe(filePath, text) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.appendFileSync(filePath, text, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Logging must never crash a committed state transition.
  }
}

export function logPerformance(store, payload) {
  const safeInt = value => (Number.isSafeInteger(value) ? value : null);
  const safeStr = value => (typeof value === "string" && value.length <= 256 ? value : null);
  const entry = {
    ts: new Date().toISOString(),
    event: safeStr(payload?.event) ?? "performance",
    ticket: safeStr(payload?.ticket),
    artifact: safeStr(payload?.artifact),
    job: safeStr(payload?.job),
    stage: safeStr(payload?.stage),
    plan: safeStr(payload?.plan),
    receipt: safeStr(payload?.receipt),
    cacheHit: typeof payload?.cacheHit === "boolean" ? payload.cacheHit : null,
    cacheSource: safeStr(payload?.cacheSource),
    lockWaitMs: safeInt(payload?.lockWaitMs),
    ordinalWaitMs: safeInt(payload?.ordinalWaitMs),
    lockHeldMs: safeInt(payload?.lockHeldMs),
    queueMs: safeInt(payload?.queueMs),
    processMs: safeInt(payload?.processMs),
    elapsedMs: safeInt(payload?.elapsedMs),
    chargedEvalCalls: safeInt(payload?.chargedEvalCalls),
    seat: safeInt(payload?.seat),
    model: safeStr(payload?.model),
    role: safeStr(payload?.role),
  };
  appendFileSafe(store.file("performance.jsonl"), `${JSON.stringify(entry)}\n`);
  return entry;
}

export function readRunLog(store, { tail = 0, state=store.state() } = {}) {
  const jsonlPath = store.file("run_log.jsonl");
  const textPath = store.file("progress.log");
  let slicedEvents, totalEvents;
  if (state.outbox) {
    totalEvents=state.outbox.length;
    slicedEvents=tail>0 ? state.outbox.slice(-tail) : state.outbox;
  } else {
    // Legacy logs have no committed outbox. Scan complete records from the
    // end, decoding only the requested suffix. A torn final line is ignored.
    slicedEvents=[];
    totalEvents=0;
    if (fs.existsSync(jsonlPath)) {
      const fd=fs.openSync(jsonlPath,"r");
      try {
        const chunk=Buffer.alloc(65536);
        let end=fs.fstatSync(fd).size, suffix=Buffer.alloc(0);
        function consume(line) {
          if(!line.length || line.length===1 && line[0]===13) return;
          if(!tail || slicedEvents.length<tail) {
            try { slicedEvents.push(JSON.parse(line.toString("utf8"))); }
            catch { return; }
          }
          totalEvents++;
        }
        while(end>0) {
          const start=Math.max(0,end-chunk.length);
          const length=fs.readSync(fd,chunk,0,end-start,start);
          const bytes=Buffer.concat([chunk.subarray(0,length),suffix]);
          let boundary=bytes.length;
          for(let i=bytes.length-1;i>=0;i--) if(bytes[i]===10) {
            consume(bytes.subarray(i+1,boundary));
            boundary=i;
          }
          suffix=bytes.subarray(0,boundary);
          end=start;
        }
        consume(suffix);
        slicedEvents.reverse();
      } finally { fs.closeSync(fd); }
    }
  }
  const slicedLines = slicedEvents.map(e => e.message);
  return {
    logPath: textPath,
    jsonlPath,
    totalEvents,
    events: slicedEvents,
    progressText: slicedLines.join("\n"),
  };
}

/**
 * Atomically writes public-only live stage progress to `<runDir>/live_progress.json`
 * so Feishu Live Dashboard cards and CLI observers can render structured real-time
 * pipeline steps even during long-running `init`, `submit`, and `verify-eval` calls.
 * NEVER includes private holdout inputs, secrets, or host paths.
 */
export function writeLiveProgress(store, payload) {
  try {
    const clean = {
      version: 1,
      runId: String(payload.runId || ""),
      mode: String(payload.mode || "evolve"),
      stageGroup: String(payload.stageGroup || "round"),
      phase: String(payload.phase || "ACTIVE"),
      round: Number.isSafeInteger(payload.round) ? payload.round : 0,
      maxRounds: Number.isSafeInteger(payload.maxRounds) ? payload.maxRounds : 0,
      updatedAtMs: Date.now(),
      headline: String(payload.headline || ""),
      currentStepId: String(payload.currentStepId || ""),
      currentDetail: String(payload.currentDetail || ""),
      currentStartedAtMs: Number.isFinite(payload.currentStartedAtMs) ? Math.floor(payload.currentStartedAtMs) : Date.now(),
      steps: Array.isArray(payload.steps)
        ? payload.steps.map(s => ({
            id: String(s.id || ""),
            label: String(s.label || ""),
            status: String(s.status || "pending"),
            ...(Number.isFinite(s.startedAtMs) ? { startedAtMs: Math.floor(s.startedAtMs) } : {}),
            ...(Number.isFinite(s.durationMs) ? { durationMs: Math.max(0, Math.floor(s.durationMs)) } : {}),
            detail: String(s.detail || ""),
          }))
        : [],
      activeProposers: Array.isArray(payload.activeProposers) ? payload.activeProposers : [],
      lastScoreLine: String(payload.lastScoreLine || ""),
    };
    atomicWrite(store.file("live_progress.json"), `${JSON.stringify(clean, null, 2)}\n`, 0o600);
    return clean;
  } catch {
    return null;
  }
}

export function createInitProgressTracker(store, config) {
  const now = () => Date.now();
  const steps = [
    { id: "freeze_baseline", label: "Freeze Baseline Snapshot", status: "in_progress", startedAtMs: now(), detail: "" },
    { id: "baseline_screen", label: "Guard & Anchor Screen", status: "pending", detail: "" },
    { id: "baseline_validation", label: "Full Public Validation", status: "pending", detail: "" },
    { id: "baseline_ready", label: "Publish Baseline C0", status: "pending", detail: "" },
  ];
  const find = id => steps.find(s => s.id === id);
  const emit = (currentStepId, headline, currentDetail = "", { phase = "INITIALIZING", stageGroup = "init", lastScoreLine = "" } = {}) => {
    const cur = find(currentStepId);
    writeLiveProgress(store, {
      runId: config.runId,
      mode: config.mode,
      stageGroup,
      phase,
      round: 0,
      maxRounds: config.limits?.rounds ?? 0,
      headline,
      currentStepId,
      currentDetail,
      currentStartedAtMs: cur?.startedAtMs ?? now(),
      steps,
      activeProposers: [],
      lastScoreLine,
    });
  };
  return {
    start(id, detail = "") {
      const s = find(id);
      if (s) {
        s.status = "in_progress";
        s.startedAtMs = now();
        if (detail) s.detail = detail;
      }
      emit(id, s ? s.label : id, detail);
    },
    complete(id, detail = "") {
      const s = find(id);
      if (s) {
        s.status = "done";
        if (s.startedAtMs) s.durationMs = Math.max(0, now() - s.startedAtMs);
        if (detail) s.detail = detail;
      }
      emit(id, s ? `${s.label} done` : id, detail);
    },
    fail(id, detail = "") {
      const s = find(id);
      if (s) {
        s.status = "failed";
        if (s.startedAtMs) s.durationMs = Math.max(0, now() - s.startedAtMs);
        if (detail) s.detail = detail;
      }
      emit(id, s ? `${s.label} failed` : id, detail, { phase: "FAILED" });
    },
    finish(lastScoreLine = "") {
      for (const s of steps) {
        if (s.status !== "done") {
          s.status = "done";
          if (s.startedAtMs && s.durationMs === undefined) s.durationMs = Math.max(0, now() - s.startedAtMs);
        }
      }
      emit("baseline_ready", "Baseline C0 frozen — ready for Round 1", lastScoreLine, {
        phase: "ACTIVE",
        stageGroup: "init",
        lastScoreLine,
      });
    },
  };
}

export function writeRoundProgress(store, config, state, {
  currentStepId,
  headline,
  currentDetail = "",
  evalSubstep = "",
  verifyDetail = "",
  closeDetail = "",
  releaseDetail = "",
  stageGroup = "round",
  lastScoreLine = "",
  stepStartedAtMs = Date.now(),
} = {}) {
  const ticketsInRound = Object.values(state.tickets ?? {})
    .filter(t => t.round === state.round)
    .sort((a, b) => a.ordinal - b.ordinal);
  const activeIds = Array.isArray(state.activeTickets) && state.activeTickets.length
    ? state.activeTickets
    : state.activeTicket ? [state.activeTicket] : [];

  const activeProposers = activeIds
    .map(id => state.tickets?.[id])
    .filter(Boolean)
    .map(t => {
      const p = proposerMeta(state, t);
      return {
        ticket: t.id.slice(0, 8),
        ordinal: t.ordinal + 1,
        proposer: p?.model || p?.principal || p?.provider || "proposer",
        intent: t.intent || (t.ancestor ? "combine" : "evolve"),
        status: t.status,
        substep: t.status === "EVALUATING" && evalSubstep ? evalSubstep : "",
      };
    });

  const order = ["select", "propose", "evaluate", "verify", "close_round"];
  const curIdx = order.indexOf(currentStepId);
  const statusFor = (id, defaultStatus) => {
    if (defaultStatus) return defaultStatus;
    const idx = order.indexOf(id);
    if (curIdx < 0) return "done";
    if (idx < curIdx) return "done";
    if (idx === curIdx) return "in_progress";
    return "pending";
  };

  const slotCount = ticketsInRound.filter(t => !t.repairOf).length;
  const maxSlots = config.profile?.slots ?? 1;
  const submittedCount = ticketsInRound.filter(t => t.status !== "SELECTED").length;
  const admittedCount = ticketsInRound.filter(t => t.status === "ADMITTED").length;
  const rejectedCount = ticketsInRound.filter(t => t.status === "REJECTED").length;
  const proposerNames = [...new Set(ticketsInRound.map(t => {
    const p = proposerMeta(state, t);
    return p?.model || p?.principal || "";
  }).filter(Boolean))].slice(0, 3);

  const steps = [
    {
      id: "select",
      label: "Select Slots & Parents",
      status: statusFor("select", slotCount > 0 && curIdx > 0 ? "done" : null),
      ...(currentStepId === "select" ? { startedAtMs: stepStartedAtMs } : {}),
      detail: slotCount > 0
        ? `${slotCount}/${maxSlots} slot(s)${proposerNames.length ? ` · ${proposerNames.join(", ")}` : ""}`
        : "",
    },
    {
      id: "propose",
      label: "Propose & Web Research",
      status: statusFor("propose"),
      ...(currentStepId === "propose" ? { startedAtMs: stepStartedAtMs } : {}),
      detail: currentStepId === "propose" && currentDetail
        ? currentDetail
        : ticketsInRound.length > 0
          ? `${submittedCount}/${ticketsInRound.length} submitted`
          : "",
    },
    {
      id: "evaluate",
      label: "Evaluate Candidate(s)",
      status: statusFor("evaluate"),
      ...(currentStepId === "evaluate" ? { startedAtMs: stepStartedAtMs } : {}),
      detail: evalSubstep || (currentStepId === "evaluate" ? currentDetail : ""),
    },
    {
      id: "verify",
      label: "Replay & Verifier Votes",
      status: statusFor("verify"),
      ...(currentStepId === "verify" ? { startedAtMs: stepStartedAtMs } : {}),
      detail: verifyDetail || (currentStepId === "verify" ? currentDetail : ""),
    },
    {
      id: "close_round",
      label: "Close Round & Pareto Update",
      status: statusFor("close_round", currentStepId === "done" || currentStepId === "hidden_release" ? "done" : null),
      ...(currentStepId === "close_round" ? { startedAtMs: stepStartedAtMs } : {}),
      detail: closeDetail || (admittedCount || rejectedCount ? `${admittedCount} admitted, ${rejectedCount} rejected` : ""),
    },
  ];

  if (currentStepId === "hidden_release" || state.phase === "FINALIZING" || releaseDetail) {
    steps.push({
      id: "hidden_release",
      label: "Sealed Release Evaluation",
      status: currentStepId === "hidden_release" ? "in_progress" : "done",
      ...(currentStepId === "hidden_release" ? { startedAtMs: stepStartedAtMs } : {}),
      detail: releaseDetail || (currentStepId === "hidden_release" ? "Running final holdout verification" : ""),
    });
  }

  let scoreLine = lastScoreLine;
  if (!scoreLine) {
    const p = paretoSnapshot(config, state);
    scoreLine = `Best ${p.bestTag} ${p.bestDisplay} | Front [${p.frontier.join(", ")}] | HV ${p.hv}`;
  }

  return writeLiveProgress(store, {
    runId: config.runId,
    mode: config.mode,
    stageGroup,
    phase: state.phase,
    round: state.round,
    maxRounds: config.limits?.rounds ?? 0,
    headline: headline || currentDetail || `Round ${state.round + 1}`,
    currentStepId,
    currentDetail,
    currentStartedAtMs: stepStartedAtMs,
    steps,
    activeProposers,
    lastScoreLine: scoreLine,
  });
}
