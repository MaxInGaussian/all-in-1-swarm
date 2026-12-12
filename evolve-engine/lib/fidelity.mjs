import { hash } from "./canonical.mjs";

export const stages = ["F0","F1","F2","F3","F4","F5","F6"];
const thresholds = new Map();
export function criticalWins(n,alpha) {
  const key = n+":"+alpha;
  if (!thresholds.has(key)) {
    let tail=0n,term=1n,k=n+1;
    for(let i=n;i>=0;i--) {
      tail+=term;
      if(tail*1000000n > BigInt(alpha)*(1n<<BigInt(n))) break;
      k=i;
      term=term*BigInt(i)/BigInt(n-i+1);
    }
    thresholds.set(key,k);
  }
  return thresholds.get(key);
}

// Discrete uniform betting prior. E-values are never used as fixed-horizon p-values.
export function sequential(wins,t,n,alpha,criterion="fixed") {
  if(criterion==="savi") {
    const e=[.55,.65,.75,.85,.95].reduce((a,p)=>a+(2*p)**wins*(2-2*p)**(t-wins),0)/5;
    const threshold=1e6/alpha;
    return {pass:e>=threshold,futile:e*2**(n-t)<threshold,e};
  }
  const k=criticalWins(n,alpha);
  return {pass:t===n && wins>=k,futile:wins+n-t<k,k};
}

export function tauB(pairs) {
  let signs=0,x=0,y=0;
  for(let i=0;i<pairs.length;i++) for(let j=0;j<i;j++) {
    const a=Math.sign(pairs[i][0]-pairs[j][0]),b=Math.sign(pairs[i][1]-pairs[j][1]);
    signs+=a*b;
    x+=Math.abs(a);
    y+=Math.abs(b);
  }
  return x*y ? signs/Math.sqrt(x*y) : 0;
}
export const draw = (key,...parts)=>parseInt(hash("draw",[key,...parts]).slice(0,12),16)/2**48;

export function promote(pairs,score,config,ordinal) {
  // Reflection may omit a metric or an instance required only at F4.
  // A different coordinate cannot stand in for the calibrated endpoint.
  if(!Number.isSafeInteger(score)) return {promote:true,calibrated:false,audit:false,tauQ:0,reason:"MISSING_ENDPOINT"};
  const {calibration,auditFraction}=config.profile;
  const audit=draw(config.experimentKey,"audit",ordinal)<auditFraction/1e6;
  const tau=tauB(pairs);
  const calibrated=pairs.length>=calibration && tau>=.4;
  const floor=pairs.map(x=>x[0]).sort((a,b)=>a-b)[Math.floor(pairs.length/2)];
  return {promote:!calibrated || audit || score>=floor,audit,calibrated,tauQ:Math.round(tau*1e6)};
}

// Only unconditional warm-up and independently sampled audits represent
// the unscreened population. Use the first full-validation observation so
// early stopping cannot change the calibration response or censor failures.
export function calibrationSample(decision,cheap,first,ordinal) {
  if(!decision || (decision.calibrated && !decision.audit) ||
      !Number.isSafeInteger(cheap) || !Number.isSafeInteger(first)) return null;
  return [cheap,first,ordinal];
}
