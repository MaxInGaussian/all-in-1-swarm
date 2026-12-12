import { SCALE, compare, div, exp, fromQ, ln, mul, record, sqrt, toQ } from "./canonical.mjs";
import { combinedId, coordinateWeights } from "./contract.mjs";
import { observedGain } from "./objectives.mjs";
import { envelope } from "./archive.mjs";

export function effectiveReward(dispatch) {
  if(!dispatch.attributions?.length || dispatch.reward==null) return dispatch.reward;
  const contribution=dispatch.attributions.reduce((s,x)=>s+x.phi,0)/dispatch.attributions.length;
  return Math.max(-1e6,Math.min(1e6,Math.round((dispatch.reward+contribution)/2)));
}

function estimate(arm, history, ordinal, profile) {
  let count = 0n;
  let quality = 0n;
  let observations = 0n;
  let time = BigInt(arm.estimateMs) * SCALE;
  let money = BigInt(arm.estimateMoney) * SCALE;
  const ages = [SCALE];
  for (const dispatch of history) {
    if (dispatch.arm !== arm.id || dispatch.status === "pending") continue;
    const age = ordinal - dispatch.ordinal;
    while (ages.length <= age) ages.push(mul(ages.at(-1), fromQ(profile.discount)));
    const weight = ages[age];
    observations += weight;
    time += weight * BigInt(dispatch.ms);
    money += weight * BigInt(dispatch.money);
    if (dispatch.reward !== null && Number.isSafeInteger(dispatch.reward)) {
      count += weight;
      quality += mul(weight, fromQ(effectiveReward(dispatch)));
    }
  }
  return {
    count, quality, latency: div(time, SCALE + observations), cost: div(money, SCALE + observations),
  };
}

export function indices(pool, history, ordinal, profile) {
  const estimates = pool.map(arm => estimate(arm, history, ordinal, profile));
  const total = estimates.reduce((sum, item) => sum + item.count, 0n);
  const log = ln(2n * SCALE + total);
  const penalty = (weight, amount, scale) => mul(fromQ(weight),
    amount >= BigInt(scale) * SCALE ? SCALE : div(amount, BigInt(scale) * SCALE));
  return record(pool.map((arm, i) => {
    const { count, quality, latency, cost } = estimates[i];
    const mean = div(quality + 2n * fromQ(profile.rolePriors[arm.role]), count + 2n * SCALE);
    const exploration = mul(fromQ(profile.ucb), sqrt(div(log, SCALE + count)));
    return [arm.id, toQ(mean + exploration -
      penalty(profile.latencyPenalty, latency, profile.latencyScaleMs) -
      penalty(profile.costPenalty, cost, profile.moneyScale))];
  }));
}

export const ordinaryRole = role => !["research", "combine"].includes(role);

export function chooseOperators({ arms, historicalArms, dispatches, tickets, rounds, ordinal, round, profile, pair, affordable,
  version = 1, forceExploit = false, inFlightArms = [], inFlightFamilies = [], roleCadence = false }) {
  const ordinary = arms.filter(arm => ordinaryRole(arm.role) && affordable([arm]));
  const armMap = new Map(historicalArms.map(arm => [arm.id, arm]));
  const previous = dispatches.filter(d => ordinaryRole(armMap.get(d.arm)?.role) && armMap.has(d.arm) &&
    !tickets[d.ticket]?.repairOf);
  const family = dispatch => armMap.get(dispatch.arm).family;
  const last = previous.slice(-3);
  const recentFamilies = new Set(last.map(family));
  const known = new Set(ordinary.map(arm => arm.family).filter(id => id !== "unknown"));
  let allowed = ordinary;
  const busyFamilies = new Set(inFlightFamilies.filter(id => id && id !== "unknown"));
  const busyArms = new Set(inFlightArms);
  if (busyFamilies.size > 0) {
    const distinctFamily = ordinary.filter(arm => arm.family !== "unknown" && !busyFamilies.has(arm.family));
    if (distinctFamily.length) {
      allowed = distinctFamily;
    } else if (busyArms.size > 0) {
      const distinctArm = ordinary.filter(arm => !busyArms.has(arm.id));
      if (distinctArm.length) allowed = distinctArm;
    }
  } else if (busyArms.size > 0) {
    const distinctArm = ordinary.filter(arm => !busyArms.has(arm.id));
    if (distinctArm.length) allowed = distinctArm;
  }
  if (allowed === ordinary && known.size >= 2 && last.length >= 2 && family(last.at(-1)) === family(last.at(-2))) {
    const others = ordinary.filter(arm => arm.family !== "unknown" && arm.family !== family(last.at(-1)));
    const absent = others.filter(arm => !recentFamilies.has(arm.family));
    allowed = absent.length ? absent : others;
  }
  if (!allowed.length) return null;
  const scorer = pool => {
    const scores = indices(pool, dispatches, ordinal, profile);
    return { scores, best: choices => [...choices].sort((a, b) => scores[b.id] - scores[a.id] || compare(a.id, b.id))[0] };
  };
  const isExplore = role => role === "structural_rewrite" || role === "pareto_explore";
  const isExploit = role => role === "reflective_diff";
  let cadenceForced = null;
  let ordinaryPool = allowed;
  if (version === 2 && roleCadence && previous.length >= 2) {
    const recentTwo = previous.slice(-2).map(d => armMap.get(d.arm)?.role);
    if (recentTwo.every(isExploit)) {
      const exploratory = allowed.filter(arm => isExplore(arm.role));
      const pool = exploratory.length ? exploratory : ordinary.filter(arm => isExplore(arm.role));
      if (pool.length) {
        ordinaryPool = pool;
        cadenceForced = "explore";
      }
    } else if (recentTwo.every(isExplore)) {
      const reflective = allowed.filter(arm => isExploit(arm.role));
      const pool = reflective.length ? reflective : ordinary.filter(arm => isExploit(arm.role));
      if (pool.length) {
        ordinaryPool = pool;
        cadenceForced = "exploit";
      }
    }
  }
  if (version === 2 && forceExploit && cadenceForced !== "explore") {
    const reflective = allowed.filter(arm => isExploit(arm.role));
    const exploitPool = reflective.length
      ? reflective
      : (roleCadence ? ordinary.filter(arm => isExploit(arm.role)) : []);
    const finalPool = exploitPool.length ? exploitPool : ordinaryPool;
    const chosen = scorer(finalPool).best(finalPool);
    return { arm: chosen, research: null, pair: null };
  }
  const lastMerge = dispatches.findLast(d => armMap.get(d.arm)?.role === "combine");
  const sinceMerge = previous.filter(d => !lastMerge || d.ordinal > lastMerge.ordinal).length;
  const mergeEligible = version === 2
    ? Boolean(pair && previous.length >= (profile.combineCooldown ?? 2) &&
      sinceMerge >= (profile.combineCooldown ?? 2) &&
      !dispatches.some(d => tickets[d.ticket]?.round === round && armMap.get(d.arm)?.role === "combine"))
    : Boolean(pair && sinceMerge >= 2 && previous.some(d => tickets[d.ticket]?.round === round));
  const merge = mergeEligible ? arms.filter(arm => arm.role === "combine" && affordable([arm])) : [];
  const comparison = scorer([...ordinaryPool, ...merge]);
  const ordinaryArm = comparison.best(ordinaryPool);
  const mergeArm = comparison.best(merge);
  if (mergeArm && comparison.scores[mergeArm.id] > comparison.scores[ordinaryArm.id]) {
    return { arm: mergeArm, research: null, pair };
  }
  const alreadyResearched = dispatches.some(d => tickets[d.ticket]?.round === round && armMap.get(d.arm)?.role === "research");
  const research = profile.research && profile.researchMode !== "on-demand" && previous.length >= 2 && !alreadyResearched
    ? arms.filter(arm => arm.role === "research" && affordable([ordinaryArm, arm])) : [];
  if (!research.length) return { arm: ordinaryArm, research: null, pair: null };
  const researchComparison = scorer([...ordinaryPool, ...research]);
  const researcher = researchComparison.best(research);
  const stagnationResearchWindow = version === 2 ? (profile.stagnationExploitRounds ?? 2) + 1 : 2;
  const stagnated = rounds.length >= stagnationResearchWindow &&
    rounds.slice(-stagnationResearchWindow).every(item => !item.material);
  const noveltyFailures = last.length === 3 && last.every(d =>
    ["STRUCTURAL_DUPLICATE", "BEHAVIORAL_DUPLICATE", "EXACT_DUPLICATE"].includes(tickets[d.ticket]?.reason));
  return { arm: ordinaryArm, pair: null, research: stagnated || noveltyFailures ||
    researchComparison.scores[researcher.id] > researchComparison.scores[ordinaryArm.id] ? researcher : null };
}

export function reward(child, parents, baseline, config) {
  if (config.version===3) return relativeReward(child,parents[0] ?? baseline,config);
  if (!child || !Number.isSafeInteger(child.scalar) || !child.vector) return 0;
  const weights = coordinateWeights(config.evaluation.coords);
  const ceiling = envelope(parents, baseline, config.evaluation.coords);
  const scalar = combinedId(config);
  const share = fromQ(config.profile.rewardCoverage);
  const aggregate = fromQ(Math.max(0, child.vector[scalar] - ceiling[scalar]));
  const coverage = Object.entries(weights).reduce((sum, [key, weight]) =>
    sum + mul(weight, fromQ(Math.max(0, child.vector[key] - ceiling[key]))), 0n);
  return toQ(div(exp(mul(SCALE - share, aggregate) + mul(share, coverage)) - SCALE, exp(SCALE) - SCALE));
}

export function assignCredit(amount, assisted) {
  const proposer = assisted ? toQ(mul(fromQ(amount), fromQ(750000))) : amount;
  return { proposer, research: assisted ? amount - proposer : 0 };
}

export function relativeReward(child,parent,config,{hvQ=0,qdQ=0,hv=hvQ/1e6,qd=qdQ/1e6,novelty=0}={},{paired:useMatched=true}={}) {
  if (!child?.vector || child.correct===false) return -250000;
  const paired=useMatched && config.version===3 && child.pairedGain!=null;
  const relative=id=>{
    if(!paired) return (child.vector[id]-parent.vector[id])/Math.max(50000,1e6-parent.vector[id]);
    // Other dimensions have no paired estimate. Their hard floors still apply.
    if(id!==config.release.endpoint) return 0;
    const gain=observedGain(child,parent,config);
    return gain/Math.max(50000,1e6-child.vector[id]+gain);
  };
  const dimensions=config.evaluation.coords;
  const regression=dimensions.reduce((s,{id})=>s+Math.max(0,-relative(id)-.002),0)/dimensions.length;
  const endpoint=Math.tanh(relative(config.release.endpoint));
  return Math.round(1e6*Math.max(-1,Math.min(1,.7*endpoint+.15*hv+.1*qd+.05*novelty-.25*regression)));
}
